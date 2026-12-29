// @ts-check
import { posix } from 'node:path'
import { analyzeCommand } from './bash-analyzer.js'
import { expand, parseMakefile, recipesFor } from './makefile.js'

const MAX_DEPTH = 6
const DEFAULT_MAKEFILES = ['GNUmakefile', 'makefile', 'Makefile']

/** @param {string} dir @param {string} p */
const join = (dir, p) => posix.normalize(posix.join(dir, p))
/** @param {string} s */
const unquote = (s) => s.trim().replace(/^(['"])(.*)\1$/, '$2')

/**
 * Splits shell text into simple commands, each with the directory it runs in. A `cd` holds until
 * its subshell ends.
 * @param {string} text
 * @param {string} start
 * @returns {{ cmd: string, dir: string }[]}
 */
export function segments(text, start) {
  /** @type {{ cmd: string, dir: string }[]} */
  const out = []
  /** @type {string[]} */
  const stack = []
  let dir = start
  let cur = ''
  let quote = ''
  const end = () => {
    const cmd = cur.trim().replace(/^(?:(?:\{|!|if|then|else|elif|do|while|until)\s+)+/, '')
    cur = ''
    if (!cmd) return
    const cd = cmd.match(/^cd\s+(?:--\s+)?(.+)$/)
    if (!cd) out.push({ cmd, dir })
    else if (!/[$`]|^[-/~]/.test(unquote(cd[1]))) dir = join(dir, unquote(cd[1]))
  }
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (ch === '\\' && quote !== "'") {
      if (text[i + 1] !== '\n') cur += ch + (text[i + 1] ?? '')
      i++
    } else if (quote) {
      if (ch === quote) quote = ''
      cur += ch
    } else if (ch === "'" || ch === '"') {
      quote = ch
      cur += ch
    } else if (ch === '#' && /^$|\s$/.test(cur)) {
      while (i + 1 < text.length && text[i + 1] !== '\n') i++
    } else if (ch === '(') {
      end()
      stack.push(dir)
    } else if (ch === ')') {
      end()
      dir = stack.pop() ?? dir
    } else if (ch === ';' || ch === '&' || ch === '|' || ch === '\n') end()
    else cur += ch
  }
  end()
  return out
}

/**
 * The files the project's checks run: scripts named in the check commands, directly, through a
 * package.json script or a make target, or from another of those scripts.
 * @param {string[]} commands
 * @param {(path: string) => Promise<string | null>} read a repository file, or null
 * @returns {Promise<Set<string>>}
 */
export async function findCheckScripts(commands, read) {
  /** @type {Set<string>} */
  const found = new Set()
  const visited = new Set()

  /** @param {string} path @returns {Promise<string | null>} its text the first time it is found */
  const add = async (path) => {
    if (path.startsWith('..') || found.has(path)) return null
    const text = await read(path)
    if (text !== null) found.add(path)
    return text
  }

  /** @param {string} args @param {string} from @param {number} depth */
  const make = async (args, from, depth) => {
    let dir = from
    /** @type {string[]} */
    const files = []
    /** @type {string[]} */
    const targets = []
    const words = args.split(/\s+/).filter(Boolean).map(unquote)
    for (let i = 0; i < words.length; i++) {
      const opt = words[i].match(/^(-C|--directory|-f|--file|--makefile)=?(.*)$/)
      if (opt) {
        const value = opt[2] || words[++i] || '.'
        if (/^(-C|--directory)$/.test(opt[1])) dir = join(dir, value)
        else files.push(value)
      } else if (!words[i].startsWith('-') && !words[i].includes('=')) targets.push(words[i])
    }
    const mk = parseMakefile('')
    const queue = files.length ? files : [...DEFAULT_MAKEFILES]
    const seen = new Set()
    while (queue.length) {
      const file = expand(/** @type {string} */ (queue.shift()), mk.vars)
      const path = join(dir, file)
      if (seen.has(path) || path.startsWith('..')) continue
      seen.add(path)
      const text = await read(path)
      if (text === null) continue
      found.add(path)
      const part = parseMakefile(text)
      for (const [k, v] of part.vars) mk.vars.set(k, v)
      for (const [k, r] of part.rules) {
        const have = mk.rules.get(k)
        mk.rules.set(k, have ? { deps: [...have.deps, ...r.deps], lines: [...have.lines, ...r.lines] } : r)
      }
      queue.push(...part.includes)
    }
    for (const line of recipesFor(mk, targets)) await visit(line, dir, depth + 1)
  }

  /** @param {string} text @param {string} start @param {number} depth */
  const visit = async (text, start, depth) => {
    const key = `${start}\0${text}`
    if (depth > MAX_DEPTH || visited.has(key)) return
    visited.add(key)
    for (const { cmd, dir } of segments(text, start)) {
      const inner = cmd.match(/\b(?:ba|z|da|k)?sh\s+-\w*c\s+(['"])([\s\S]*)\1/)
      if (inner) await visit(inner[2], dir, depth + 1)
      const mk = cmd.match(/(?:^|\s)[gb]?make(?=\s|$)(.*)$/s)
      if (mk) {
        await make(mk[1], dir, depth)
        continue
      }
      const a = analyzeCommand(cmd)
      for (const s of a.scripts) {
        const path = join(dir, s)
        const body = await add(path)
        if (body === null || !(/\.(ba|z|da|k)?sh$/.test(path) || /^#!.*sh\b/.test(body))) continue
        // A script often moves to its own folder or the repository root in a way that cannot be read.
        for (const d of new Set([dir, '.', posix.dirname(path)])) await visit(body, d, depth + 1)
      }
      if (!a.packageScripts.length) continue
      const scripts = packageScripts(await read(join(dir, 'package.json')))
      for (const n of a.packageScripts.flatMap((s) => [`pre${s}`, s, `post${s}`]))
        if (typeof scripts[n] === 'string') await visit(scripts[n], dir, depth + 1)
    }
  }

  for (const c of commands) await visit(c, '.', 0)
  return found
}

/** @param {string | null} json @returns {Record<string, unknown>} */
function packageScripts(json) {
  try {
    const s = JSON.parse(json ?? '{}').scripts
    return s && typeof s === 'object' ? s : {}
  } catch {
    return {}
  }
}
