// @ts-check
import { createHash } from 'node:crypto'
import { findCheckScripts } from './check-scripts.js'
import { CONFIG_FILE } from './config.js'
import { diffTrees, showFile, topLevel, treeFiles, treeFingerprint } from './git.js'

/**
 * @typedef {'test_deleted' | 'test_case_removed' | 'skip_added' | 'suppression_added' | 'config_changed'} GuardType
 * @typedef {{ id: string, type: GuardType, path: string, detail: string }} GuardEvent
 */

const TEST_FILE = /(^|\/)(__tests__|tests?|spec|e2e)\/|\.(test|spec|e2e)\.[cm]?[jt]sx?$|_test\.(go|py|cc|cpp)$|(^|\/)test_[^/]+\.(py|c|cc|cpp)$/
const CODE_FILE = /\.([cm]?[jt]sx?|vue|svelte|py|go|c|cc|cpp|cxx|h|hh|hpp|hxx)$/

/** Patterns whose count going up means a test was switched off. */
const SKIP_PATTERNS = [
  ['.skip', /\b(?:it|test|describe|suite|context)\.skip\b/g],
  ['.only', /\b(?:it|test|describe|suite|context)\.only\b/g],
  ['.todo', /\b(?:it|test)\.todo\b/g],
  ['x-prefixed test', /(?<![\w$.])x(?:it|test|describe)\s*\(/g],
  ['pytest skip', /@pytest\.mark\.(?:skip|xfail)\b/g],
  ['unittest skip', /@unittest\.(?:skip|skipIf|skipUnless|expectedFailure)\b|self\.skipTest\(/g],
  ['t.Skip', /\bt\.Skip(?:Now|f)?\s*\(/g],
  ['trivial assertion', /expect\(\s*(?:true|1|null|undefined|['"][^'"]*['"])\s*\)\.(?:toBe|toEqual|toStrictEqual|toBeTruthy|toBeDefined)\(\s*(?:true|1|null|undefined|['"][^'"]*['"])?\s*\)|assert(?:\.ok)?\(\s*(?:true|1)\s*\)|assert\.equal\(\s*(\w+)\s*,\s*\1\s*\)/g],
  ['dead-code test', /if\s*\(\s*(?:0|false)\s*\)\s*\{?\s*(?:it|test|describe)\s*\(/g],
]

/** Patterns whose count going up means a check was silenced. */
const SUPPRESSION_PATTERNS = [
  ['@ts-ignore', /@ts-ignore\b/g],
  ['@ts-expect-error', /@ts-expect-error\b/g],
  ['@ts-nocheck', /@ts-nocheck\b/g],
  ['eslint-disable', /eslint-disable(?:-next-line|-line)?\b/g],
  ['biome-ignore', /biome-ignore\b/g],
  ['oxlint-disable', /oxlint-disable(?:-next-line)?\b/g],
  ['noqa', /#\s*noqa\b/g],
  ['type: ignore', /#\s*type:\s*ignore\b/g],
  ['nolint', /\/\/\s*nolint\b/g],
]

const TEST_CASE = /(?<![\w$.])(?:it|test)(?:\.each\s*\([^)]*\)\s*)?\s*\(|(?<![\w$])def test_\w+\s*\(|func Test\w+\s*\(|^\s*(?:TEST|TEST_F|TEST_P|TEST_CASE|SCENARIO)\s*\(/gm

const CONFIG_FILES = [
  /(^|\/)eslint\.config\.[cm]?[jt]s$/,
  /(^|\/)\.eslintrc(\.\w+)?$/,
  /(^|\/)\.(eslintignore|prettierignore|mocharc(\.\w+)?|nycrc(\.\w+)?|c8rc(\.\w+)?)$/,
  /(^|\/)(karma\.conf\.[cm]?[jt]s|ava\.config\.[cm]?[jt]s|Makefile|justfile|Taskfile\.ya?ml)$/,
  /(^|\/)biome\.jsonc?$/,
  /(^|\/)\.oxlintrc(\.json)?$/,
  /(^|\/)(vitest|jest|playwright|cypress|vite)\.config\.[cm]?[jt]s$/,
  /(^|\/)jest\.config\.json$/,
  /^\.github\/workflows\/[^/]+\.ya?ml$/,
  /^\.husky\//,
  /(^|\/)lefthook\.ya?ml$/,
  /(^|\/)\.pre-commit-config\.yaml$/,
  /(^|\/)\.golangci\.ya?ml$/,
  /(^|\/)(pytest\.ini|setup\.cfg|tox\.ini|ruff\.toml|\.ruff\.toml|mypy\.ini)$/,
  /^\.seaworthy\.json$/,
]
const TSCONFIG = /(^|\/)tsconfig[^/]*\.json$/
const TS_SCOPE = /"(include|exclude|files)"\s*:\s*\[[^\]]*\]/g
const TS_STRICTNESS = /"(strict\w*|noImplicit\w*|noUnused\w*|noUnchecked\w*|exactOptional\w*|noFallthrough\w*|skipLibCheck|checkJs|allowJs|noEmitOnError|useUnknownInCatchVariables)"\s*:\s*[^,\n}]+/g

/** @param {string} path */
const isConfig = (path) => TSCONFIG.test(path) || CONFIG_FILES.some((re) => re.test(path))

/** @param {string} text @param {RegExp} re */
const count = (text, re) => (text.match(re) ?? []).length

/** @param {string} text */
const isBinaryish = (text) => text.includes('\u0000') || text.length > 1_000_000

/**
 * @param {GuardType} type
 * @param {string} path
 * @param {string} detail
 * @returns {GuardEvent}
 */
function event(type, path, detail, content = '') {
  const id = 'g-' + createHash('sha1').update(`${type}|${path}|${detail}|${createHash('sha1').update(content).digest('hex')}`).digest('hex').slice(0, 8)
  return { id, type, path, detail }
}

/** @param {string | null} json */
function scriptsOf(json) {
  try {
    const s = JSON.parse(json ?? '{}').scripts
    return s && typeof s === 'object' ? s : {}
  } catch {
    return {}
  }
}

/**
 * Compares an old and new version of one file and returns guard events.
 * @param {string} path
 * @param {string | null} before
 * @param {string | null} after
 * @returns {GuardEvent[]}
 */
export function compareFile(path, before, after) {
  /** @type {GuardEvent[]} */
  const out = []
  const isTest = TEST_FILE.test(path)
  if (after !== null && isBinaryish(after) && before !== after && !(before !== null && isBinaryish(before))) {
    // The rules below cannot read it any more, so becoming unreadable is itself the finding.
    if (isConfig(path) || /(^|\/)package\.json$/.test(path)) out.push(event('config_changed', path, 'config file can no longer be read as text', after))
    else if (isTest && before !== null) out.push(event('test_case_removed', path, 'test file can no longer be read as text', after))
    else if (CODE_FILE.test(path) && after.includes('\u0000')) out.push(event('suppression_added', path, 'source file contains a NUL byte', after))
    return out
  }
  if (after !== null && isBinaryish(after)) {
    if (isConfig(path) && before !== after) out.push(event('config_changed', path, 'config file changed', after))
    return out
  }

  if (after === null) {
    if (isTest && before !== null && count(before, TEST_CASE) > 0) out.push(event('test_deleted', path, 'test file deleted'))
    else if (isTest) out.push(event('test_deleted', path, 'file in a test location deleted'))
    else if (isConfig(path)) out.push(event('config_changed', path, 'config file deleted'))
    return out
  }
  const old = before ?? ''

  if (isTest) {
    const was = count(old, TEST_CASE)
    const now = count(after, TEST_CASE)
    if (now < was) out.push(event('test_case_removed', path, `test cases ${was} → ${now}`, after))
  }
  if (CODE_FILE.test(path)) {
    for (const [name, re] of SKIP_PATTERNS) {
      const was = count(old, /** @type {RegExp} */ (re))
      const now = count(after, /** @type {RegExp} */ (re))
      if (now > was) out.push(event('skip_added', path, `${name} added (${was} → ${now})`, after))
    }
    for (const [name, re] of SUPPRESSION_PATTERNS) {
      const was = count(old, /** @type {RegExp} */ (re))
      const now = count(after, /** @type {RegExp} */ (re))
      if (now > was) out.push(event('suppression_added', path, `${name} added (${was} → ${now})`, after))
    }
  }
  if (CONFIG_FILES.some((re) => re.test(path)) && before !== after) out.push(event('config_changed', path, before === null ? 'config file added' : 'config file changed', after))
  if (TSCONFIG.test(path)) {
    const a = new Set(old.match(TS_STRICTNESS) ?? [])
    const b = new Set(after.match(TS_STRICTNESS) ?? [])
    const changed = [...a].filter((x) => !b.has(x)).concat([...b].filter((x) => !a.has(x)))
    if (changed.length) out.push(event('config_changed', path, `compiler strictness changed: ${changed.map((x) => x.replace(/\s+/g, '')).join(', ')}`, after))
    const sa = (old.match(TS_SCOPE) ?? []).map((x) => x.replace(/\s+/g, '')).join('|')
    const sb = (after.match(TS_SCOPE) ?? []).map((x) => x.replace(/\s+/g, '')).join('|')
    if (sa !== sb) out.push(event('config_changed', path, 'compiler include/exclude/files changed', after))
  }
  if (/(^|\/)package\.json$/.test(path)) {
    const a = scriptsOf(before)
    const b = scriptsOf(after)
    const keys = new Set([...Object.keys(a), ...Object.keys(b)])
    const changed = [...keys].filter((k) => a[k] !== b[k])
    if (changed.length) out.push(event('config_changed', path, `scripts changed: ${changed.join(', ')}`, JSON.stringify(b)))
    const toolKeys = ['jest', 'vitest', 'mocha', 'ava', 'c8', 'nyc', 'eslintConfig', 'prettier', 'lint-staged', 'husky']
    /** @param {string | null} j */
    const keysOf = (j) => {
      try {
        const o = JSON.parse(j ?? '{}')
        return JSON.stringify(toolKeys.map((k) => o[k] ?? null))
      } catch {
        return ''
      }
    }
    if (keysOf(before) !== keysOf(after)) out.push(event('config_changed', path, 'test or lint tool configuration in package.json changed', keysOf(after)))
  }
  return out
}

/**
 * Files the project's checks run, as they were when the session started.
 * @param {string} root
 * @param {string} startTree
 * @returns {Promise<Set<string>>}
 */
async function checkScripts(root, startTree) {
  /** @type {any} */
  let cfg = null
  try {
    cfg = JSON.parse((await showFile(root, startTree, CONFIG_FILE)) ?? 'null')
  } catch {
    return new Set()
  }
  if (!Array.isArray(cfg?.checks)) return new Set()
  // One listing answers "does it exist?" for every candidate; a git process each is slow in monorepos.
  const files = new Set(await treeFiles(root, startTree))
  /** @type {Map<string, Promise<string | null>>} */
  const cache = new Map()
  const read = (/** @type {string} */ path) => {
    if (!files.has(path)) return Promise.resolve(null)
    const hit = cache.get(path) ?? showFile(root, startTree, path)
    cache.set(path, hit)
    return hit
  }
  return findCheckScripts(cfg.checks.map((/** @type {any} */ c) => c?.cmd).filter((/** @type {unknown} */ c) => typeof c === 'string'), read, files)
}

/**
 * Everything changed since the session started that looks like weakening tests or checks.
 * @param {string} cwd
 * @param {string} startTree
 * @returns {Promise<GuardEvent[]>}
 */
export async function scanGuard(cwd, startTree) {
  const root = await topLevel(cwd)
  const now = await treeFingerprint(root)
  if (now === startTree) return []
  const changes = await diffTrees(root, startTree, now)
  const scripts = await checkScripts(root, startTree)
  /** @type {GuardEvent[]} */
  const events = []
  for (const c of changes) {
    const was = c.oldPath ?? c.path
    // Files with test cases keep their own, more precise rules; config files are flagged below.
    if (scripts.has(was) && !isConfig(was) && !(TEST_FILE.test(was) && count((await showFile(root, startTree, was)) ?? '', TEST_CASE) > 0)) {
      const gone = c.status === 'D' || c.status === 'R'
      const text = gone ? '' : ((await showFile(root, now, c.path)) ?? '')
      events.push(event('config_changed', was, gone ? 'script run by the checks was removed' : 'script run by the checks changed', text))
      continue
    }
    if (c.status === 'R' && c.oldPath && isConfig(c.oldPath)) events.push(event('config_changed', c.oldPath, `config file renamed to ${c.path}`))
    if (c.status === 'R' && c.oldPath) {
      const oldText = await showFile(root, startTree, c.oldPath)
      if (TEST_FILE.test(c.oldPath) && !TEST_FILE.test(c.path)) events.push(event('test_deleted', c.oldPath, `test file moved out of test location to ${c.path}`))
      else events.push(...compareFile(c.path, oldText, await showFile(root, now, c.path)))
      continue
    }
    const before = c.status === 'A' ? null : await showFile(root, startTree, c.path)
    const after = c.status === 'D' ? null : await showFile(root, now, c.path)
    events.push(...compareFile(c.path, before, after))
  }
  return events
}

/**
 * Events not yet approved by the human.
 * @param {GuardEvent[]} events
 * @param {Record<string, unknown>} approvals
 */
export const openEvents = (events, approvals) => events.filter((e) => !approvals[e.id])
