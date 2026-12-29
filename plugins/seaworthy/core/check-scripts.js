// @ts-check
import { posix } from 'node:path'
import { analyzeCommand } from './bash-analyzer.js'
import { emptyMakefile, expand, readMakefile, recipesFor } from './makefile.js'

const MAX_DEPTH = 6
const MAX_NESTED = 20
/** Shell text followed in one scan. Real checks stay far below it; makefiles that call themselves with ever longer arguments do not. */
const MAX_TEXT = 1_000_000
const DEFAULT_MAKEFILES = ['GNUmakefile', 'makefile', 'Makefile']

/** @param {string} dir @param {string} p */
const join = (dir, p) => posix.normalize(posix.join(dir, p))
/** @param {string} s */
const unquote = (s) => s.trim().replace(/^(['"])(.*)\1$/, '$2')
/** @param {string} s */
const withoutRedirects = (s) => s.replace(/(^|\s)(?:\d+|&)?[<>]+[&|]?\s*\S*/g, '$1')
/** @param {string} glob */
const globToRegExp = (glob) => new RegExp(`^${glob.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]')}$`)

/**
 * Splits shell text into simple commands, each with the directory it runs in. A `cd` holds until
 * its subshell ends. The commands inside `$( )` are listed too.
 * @param {string} text
 * @param {string} start
 * @param {number} [nested]
 * @returns {{ cmd: string, dir: string }[]}
 */
export function segments(text, start, nested = 0) {
  /** @type {{ cmd: string, dir: string }[]} */
  const out = []
  /** @type {string[]} */
  const stack = []
  let dir = start
  let cur = ''
  let quote = ''
  /** @type {{ word: string, shell: boolean }[]} */
  let heredocs = []
  const end = () => {
    const cmd = cur.trim().replace(/^(?:(?:\{|!|if|then|else|elif|do|while|until)\s+)+/, '')
    cur = ''
    if (!cmd) return
    const cd = cmd.match(/^cd\s+(?:--\s+)?(.+)$/)
    if (!cd) {
      out.push({ cmd, dir })
      return
    }
    const to = unquote(withoutRedirects(cd[1]))
    if (to && !/[$`]|^[-/~]/.test(to)) dir = join(dir, to)
  }
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (ch === '\\' && quote !== "'") {
      if (text[i + 1] !== '\n') cur += ch + (text[i + 1] ?? '')
      i++
    } else if (ch === '$' && text[i + 1] === '(' && quote !== "'") {
      const close = closingParen(text, i + 1)
      if (nested < MAX_NESTED) out.push(...segments(text.slice(i + 2, close), dir, nested + 1))
      cur += text.slice(i, close + 1)
      i = close
    } else if (quote) {
      if (ch === quote) quote = ''
      cur += ch
    } else if (ch === "'" || ch === '"') {
      quote = ch
      cur += ch
    } else if (ch === '#' && /^$|\s$/.test(cur)) {
      while (i + 1 < text.length && text[i + 1] !== '\n') i++
    } else if (ch === '<' && text[i + 1] === '<') {
      const doc = text.slice(i, i + 200).match(/^<<-?\s*(['"]?)([\w.-]+)\1/)
      if (doc) heredocs.push({ word: doc[2], shell: /(^|[\s/])(ba|z|da|k)?sh(\s|$)/.test(cur) })
      const skip = doc ? doc[0].length : text[i + 2] === '<' ? 3 : 2
      cur += text.slice(i, i + skip)
      i += skip - 1
    } else if (ch === '&' && (/[<>]$/.test(cur) || text[i + 1] === '>')) {
      cur += ch
    } else if (ch === '\n' && heredocs.length) {
      end()
      for (const { word, shell } of heredocs) {
        const body = heredocBody(text, i + 1, word)
        if (!body) break
        if (shell && nested < MAX_NESTED) out.push(...segments(body.text, dir, nested + 1))
        i = body.end
      }
      heredocs = []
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

/** Index of the `)` that closes the `(` at `open`, or the end of the text. @param {string} text @param {number} open */
function closingParen(text, open) {
  let depth = 0
  for (let i = open; i < text.length; i++) {
    if (text[i] === '\\') i++
    else if (text[i] === '(') depth++
    else if (text[i] === ')' && --depth === 0) return i
  }
  return text.length
}

/** @param {string} text @param {number} from @param {string} word @returns {{ text: string, end: number } | null} null when it never ends */
function heredocBody(text, from, word) {
  for (let at = from; at <= text.length; ) {
    const nl = text.indexOf('\n', at)
    const stop = nl < 0 ? text.length : nl
    if (text.slice(at, stop).trim() === word) return { text: text.slice(from, at), end: stop }
    at = stop + 1
  }
  return null
}

/**
 * The files the project's checks run: scripts named in the check commands, directly, through a
 * package.json script or a make target, or from another of those scripts.
 * @param {string[]} commands
 * @param {(path: string) => Promise<string | null>} read a repository file, or null
 * @param {Set<string>} all every path in the repository
 * @returns {Promise<Set<string>>}
 */
export async function findCheckScripts(commands, read, all) {
  /** @type {Set<string>} */
  const found = new Set()
  const visited = new Set()
  let followed = 0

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
    /** @type {Set<string>} */
    const targets = new Set()
    const words = withoutRedirects(args.replace(/\$\([^()]*\)|`[^`]*`/g, '1')).split(/\s+/).filter(Boolean).map(unquote)
    for (let i = 0; i < words.length; i++) {
      const opt = words[i].match(/^(-C|--directory|-f|--file|--makefile)=?(.*)$/)
      if (opt) {
        const value = opt[2] || words[++i] || '.'
        if (/^(-C|--directory)$/.test(opt[1])) dir = join(dir, value)
        else files.push(value)
      } else if (/^(-[IoW]|--(include-dir|old-file|assume-old|what-if|assume-new|new-file))$/.test(words[i])) i++
      // A bare number belongs to an option before it, as in `-j 4`.
      else if (!/^-|=|^[\d.]+$/.test(words[i])) targets.add(words[i])
    }
    const key = JSON.stringify([dir, files, [...targets].sort()])
    if (visited.has(key)) return
    visited.add(key)
    const mk = emptyMakefile()
    const queue = files.length ? files : [...DEFAULT_MAKEFILES]
    const seen = new Set()
    while (queue.length) {
      const path = join(dir, /** @type {string} */ (queue.shift()))
      if (seen.has(path) || path.startsWith('..')) continue
      seen.add(path)
      const text = await read(path)
      if (text === null) continue
      found.add(path)
      readMakefile(text, mk)
      for (const name of mk.includes.splice(0).flatMap((n) => expand(n, mk.vars).split(/\s+/)).filter(Boolean)) {
        if (!/[*?]/.test(name)) queue.push(name)
        else {
          const match = globToRegExp(join(dir, name))
          for (const f of [...all].filter((p) => match.test(p)).sort()) queue.push(posix.relative(dir, f))
        }
      }
    }
    for (const line of recipesFor(mk, [...targets])) await visit(line, dir, depth + 1)
  }

  /** @param {string} text @param {string} start @param {number} depth */
  const visit = async (text, start, depth) => {
    const key = `${start}\0${text}`
    if (depth > MAX_DEPTH || visited.has(key)) return
    visited.add(key)
    followed += text.length
    if (followed > MAX_TEXT) return
    for (const { cmd, dir } of segments(text, start)) {
      const inner = cmd.match(/\b(?:ba|z|da|k)?sh\s+-\w*c\s+(['"])([\s\S]*)\1/)
      if (inner) await visit(inner[2], dir, depth + 1)
      const mk = cmd.match(/(?:^|\s)[gb]?make(?=\s|$)(.*)$/s)
      const a = analyzeCommand(cmd)
      // `npm run make` names a package script; anywhere else the word may be a wrapped make.
      if (mk && !a.packageScripts.length) await make(mk[1], dir, depth)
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
