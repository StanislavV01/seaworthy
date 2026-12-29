// @ts-check
import { existsSync } from 'node:fs'
import { readdir, readFile } from 'node:fs/promises'
import { join, relative } from 'node:path'
import { git } from './git.js'

/** @typedef {'npm' | 'pnpm' | 'yarn' | 'bun' | 'none'} PackageManager */
/** @typedef {'lint' | 'typecheck' | 'test' | 'build'} CheckId */
/** @typedef {{ id: CheckId, cmd: string, script: string, perFile?: string }} Check */
/** @typedef {{ fast: CheckId[], commit: CheckId[], push: CheckId[] }} Tiers */
/** @typedef {{ packageManager: PackageManager, checks: Check[], tiers: Tiers, skipped?: string[] }} ProjectConfig */

/** @type {[string, PackageManager][]} */
const LOCKFILES = [
  ['pnpm-lock.yaml', 'pnpm'],
  ['yarn.lock', 'yarn'],
  ['bun.lock', 'bun'],
  ['bun.lockb', 'bun'],
  ['package-lock.json', 'npm'],
  ['npm-shrinkwrap.json', 'npm'],
]

/** Script names that map to each check, in priority order. */
/** @type {Record<CheckId, string[]>} */
const SCRIPT_NAMES = {
  lint: ['lint'],
  typecheck: ['typecheck', 'type-check', 'types', 'tsc', 'check-types'],
  test: ['test'],
  build: ['build'],
}

const NPM_PLACEHOLDER = /no test specified/

/**
 * @param {unknown} pkg
 * @param {string} root
 * @returns {PackageManager}
 */
export function detectPackageManager(pkg, root) {
  const field = pkg && typeof pkg === 'object' && 'packageManager' in pkg ? String(pkg.packageManager) : ''
  const name = field.split('@')[0]
  if (name === 'npm' || name === 'pnpm' || name === 'yarn' || name === 'bun') return name
  for (const [file, pm] of LOCKFILES) if (existsSync(join(root, file))) return pm
  return 'npm'
}

/**
 * @param {PackageManager} pm
 * @param {string} script
 */
export function runCommand(pm, script) {
  return `${pm} run ${script}`
}

/** @type {Record<PackageManager, string>} */
const EXEC = { npm: 'npx', pnpm: 'pnpm exec', yarn: 'yarn', bun: 'bunx', none: '' }

/**
 * A per-file lint command for well-known linters, with `{files}` as the placeholder.
 * @param {PackageManager} pm
 * @param {string} script the script body, e.g. "eslint ."
 * @returns {string | undefined}
 */
export function perFileLint(pm, script) {
  const m = script.trim().match(/^(eslint|oxlint|biome lint|biome check)\b/)
  if (!m) return undefined
  return `${EXEC[pm]} ${m[1]} {files}`
}

/**
 * @param {Check[]} checks
 * @returns {Tiers}
 */
export function tiersFor(checks) {
  const have = new Set(checks.map((c) => c.id))
  /** @param {CheckId[]} ids */
  const pick = (ids) => ids.filter((id) => have.has(id))
  const commit = pick(['lint', 'typecheck', 'test'])
  return {
    fast: pick(['lint', 'typecheck']),
    // With only a build to go by, run it before commits too: an empty tier proves nothing.
    commit: commit.length ? commit : pick(['build']),
    push: pick(['lint', 'typecheck', 'test', 'build']),
  }
}

/**
 * Detects a project's package manager, checks and tiers. Next to a root package.json, nested Go
 * modules are always added; nested Node packages only for checks the root has no script for,
 * because a root script (turbo, nx, `pnpm -r`) usually covers them already.
 * @param {string} root
 * @returns {Promise<ProjectConfig>}
 */
export async function detectProject(root) {
  const pkgPath = join(root, 'package.json')
  if (!existsSync(pkgPath)) return detectGeneric(root)
  /** @type {{ scripts?: Record<string, string>, packageManager?: string }} */
  const pkg = JSON.parse(await readFile(pkgPath, 'utf8'))
  const pm = detectPackageManager(pkg, root)
  const scripts = pkg.scripts ?? {}
  /** @type {Check[]} */
  const checks = []
  for (const id of /** @type {CheckId[]} */ (['lint', 'typecheck', 'test', 'build'])) {
    const script = SCRIPT_NAMES[id].find((s) => typeof scripts[s] === 'string' && scripts[s].trim() !== '')
    if (!script) continue
    if (id === 'test' && NPM_PLACEHOLDER.test(scripts[script])) continue
    /** @type {Check} */
    const check = { id, cmd: runCommand(pm, script), script }
    if (id === 'lint') {
      const pf = perFileLint(pm, scripts[script])
      if (pf) check.perFile = pf
    }
    checks.push(check)
  }
  // Scripts say nothing about a Go module next to them; other kinds fill in only what is missing.
  const isGo = existsSync(join(root, 'go.mod'))
  const beside = isGo ? GO_CHECKS : await componentChecks(root)
  /** @type {Check[]} */
  const own = CHECK_ORDER.flatMap((id) => {
    const c = checks.find((x) => x.id === id)
    const cmd = [c?.cmd, isGo || !c ? beside?.[id] : null].filter(Boolean).join(' && ')
    return cmd ? [{ script: id, ...c, id, cmd }] : []
  })
  const { found, skipped } = await nestedProjects(root, pm)
  const all = addNested(own, found, (id) => checks.some((c) => c.id === id))
  return { packageManager: pm, checks: all, tiers: tiersFor(all), skipped }
}

const CHECK_ORDER = /** @type {CheckId[]} */ (['lint', 'typecheck', 'test', 'build'])
const NESTED_SKIP = /^(\.|node_modules$|build(-seaworthy)?$|dist$|out$|target$|vendor$|venv$|__pycache__$|tests?$|__tests__$|(__)?fixtures(__)?$|testdata$|examples?$|templates?$)/
const NESTED_DEPTH = 4

/** @typedef {{ dir: string, kind: 'go' | 'node', cmds: Partial<Record<CheckId, string>> }} Nested */

/**
 * Folders below the root that hold a go.mod or package.json. In a git repository git lists them,
 * so ignored folders (other checkouts, build output) stay out.
 * @param {string} root
 * @returns {Promise<string[]>}
 */
async function manifestDirs(root) {
  const listed = await git(root, ['ls-files', '-z', '-co', '--exclude-standard'])
  /** @type {Set<string>} */
  const dirs = new Set()
  if (listed.code === 0) {
    for (const f of listed.stdout.split('\0')) {
      const m = f.match(/^(.+)\/(go\.mod|package\.json)$/)
      if (!m) continue
      const parts = m[1].split('/')
      if (parts.length <= NESTED_DEPTH && !parts.some((p) => NESTED_SKIP.test(p))) dirs.add(m[1])
    }
    return [...dirs].sort()
  }
  /** @param {string} dir @param {number} depth */
  const walk = async (dir, depth) => {
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => [])
    for (const e of entries) {
      if (!e.isDirectory() || NESTED_SKIP.test(e.name)) continue
      const sub = join(dir, e.name)
      if (existsSync(join(sub, 'go.mod')) || existsSync(join(sub, 'package.json'))) dirs.add(relative(root, sub).replace(/\\/g, '/'))
      if (depth < NESTED_DEPTH) await walk(sub, depth + 1)
    }
  }
  await walk(root, 1)
  return [...dirs].sort()
}

/**
 * Go modules and Node packages below the root, in path order. A package.json that cannot be read
 * is reported in `skipped`, never fatal: templates and generators keep invalid ones on purpose.
 * @param {string} root
 * @param {PackageManager | null} pm the root's package manager, or null to detect it per package
 * @returns {Promise<{ found: Nested[], skipped: string[] }>}
 */
async function nestedProjects(root, pm) {
  /** @type {Nested[]} */
  const found = []
  /** @type {string[]} */
  const skipped = []
  for (const dir of await manifestDirs(root)) {
    const abs = join(root, dir)
    if (existsSync(join(abs, 'go.mod'))) found.push({ dir, kind: 'go', cmds: { ...GO_CHECKS } })
    if (!existsSync(join(abs, 'package.json'))) continue
    const cmds = await nodeChecks(abs, pm).catch(() => null)
    if (!cmds) skipped.push(`${dir}/package.json`)
    else if (Object.keys(cmds).length) found.push({ dir, kind: 'node', cmds })
  }
  return { found, skipped }
}

/** @param {string} dir @param {PackageManager | null} pm */
async function nodeChecks(dir, pm) {
  /** @type {Partial<Record<CheckId, string>>} */
  const cmds = {}
  const pkg = JSON.parse(await readFile(join(dir, 'package.json'), 'utf8'))
  if (!pkg || typeof pkg !== 'object') throw new Error('not a package')
  const scripts = pkg.scripts ?? {}
  for (const id of CHECK_ORDER) {
    const s = SCRIPT_NAMES[id].find((n) => typeof scripts[n] === 'string' && scripts[n].trim() !== '')
    if (s && !(id === 'test' && NPM_PLACEHOLDER.test(scripts[s]))) cmds[id] = runCommand(pm ?? detectPackageManager(pkg, dir), s)
  }
  return cmds
}

/**
 * Chains nested projects' commands onto the root's checks.
 * @param {Check[]} checks
 * @param {Nested[]} nested
 * @param {(id: CheckId) => boolean} coversNode does the root's own check already cover Node packages?
 * @returns {Check[]}
 */
function addNested(checks, nested, coversNode) {
  return CHECK_ORDER.flatMap((id) => {
    const own = checks.find((c) => c.id === id)
    const extra = nested
      .filter((n) => n.cmds[id] && !(n.kind === 'node' && coversNode(id)))
      .map((n) => `(cd ${q(n.dir)} && ${n.cmds[id]})`)
    if (!own && !extra.length) return []
    const cmd = [...(own ? [own.cmd] : []), ...extra].join(' && ')
    return [own ? { ...own, cmd } : { id, cmd, script: id }]
  })
}

/** @param {string} p */
const q = (p) => (/^[\w./-]+$/.test(p) ? p : `'${p.replace(/'/g, `'\\''`)}'`)

/** @type {Partial<Record<CheckId, string>>} */
const GO_CHECKS = { typecheck: 'go vet ./...', test: 'go test ./...', build: 'go build ./...' }

/**
 * Checks for one non-JS component directory (C/C++, Python, Go), or null.
 * @param {string} dir absolute
 * @returns {Promise<Partial<Record<CheckId, string>> | null>}
 */
async function componentChecks(dir) {
  /** @type {Partial<Record<CheckId, string>>} */
  const c = {}
  // Go
  if (existsSync(join(dir, 'go.mod'))) {
    return { ...GO_CHECKS }
  }
  // C / C++: a build script that produces a test binary, else CMake + CTest, else make test
  if (existsSync(join(dir, 'build.sh'))) {
    const sh = await readFile(join(dir, 'build.sh'), 'utf8')
    const outs = [...sh.matchAll(/-o\s+(\S*test\S*)/g)].map((m) => m[1].replace(/^["']|["']$/g, ''))
    if (outs.length) c.test = `./build.sh && ${outs.map((o) => (o.startsWith('/') || o.startsWith('.') ? o : `./${o}`)).join(' && ')}`
    else c.build = './build.sh'
  } else if (existsSync(join(dir, 'CMakeLists.txt'))) {
    const cm = await readFile(join(dir, 'CMakeLists.txt'), 'utf8')
    c.build = 'cmake -S . -B build-seaworthy && cmake --build build-seaworthy'
    if (/enable_testing|add_test/.test(cm)) c.test = `${c.build} && ctest --test-dir build-seaworthy --output-on-failure`
  } else if (existsSync(join(dir, 'Makefile'))) {
    const mk = await readFile(join(dir, 'Makefile'), 'utf8')
    if (/^test\s*:/m.test(mk)) c.test = 'make test'
    if (/^lint\s*:/m.test(mk)) c.lint = 'make lint'
    if (/^all\s*:/m.test(mk) || /^build\s*:/m.test(mk)) c.build = /^build\s*:/m.test(mk) ? 'make build' : 'make'
  }
  if (Object.keys(c).length) return c
  // Python
  const testsDir = ['tests', 'test'].find((t) => existsSync(join(dir, t)))
  const hasPy = existsSync(join(dir, 'pyproject.toml')) || existsSync(join(dir, 'setup.py')) || existsSync(join(dir, 'pytest.ini'))
  if (testsDir || hasPy) {
    const files = testsDir ? await readdir(join(dir, testsDir)).catch(() => []) : []
    const pyTests = files.filter((f) => /^test_.*\.py$|_test\.py$/.test(f))
    if (!pyTests.length && !hasPy) return null
    let usesPytest = existsSync(join(dir, 'pytest.ini')) || existsSync(join(dir, 'conftest.py'))
    for (const f of pyTests.slice(0, 20)) if (/^\s*import pytest|^\s*from pytest/m.test(await readFile(join(dir, testsDir ?? '', f), 'utf8'))) usesPytest = true
    if (existsSync(join(dir, 'pyproject.toml')) && /\[tool\.pytest/.test(await readFile(join(dir, 'pyproject.toml'), 'utf8'))) usesPytest = true
    c.test = usesPytest ? 'python3 -m pytest -q' : `python3 -m unittest discover -s ${testsDir ?? '.'}`
    const pyproject = existsSync(join(dir, 'pyproject.toml')) ? await readFile(join(dir, 'pyproject.toml'), 'utf8') : ''
    // ruff: its own config file, a [tool.ruff] table, or ruff listed as a (dev) dependency
    if (existsSync(join(dir, 'ruff.toml')) || existsSync(join(dir, '.ruff.toml')) || /\[tool\.ruff|["'\s]ruff\b/.test(pyproject)) c.lint = 'ruff check .'
    if (existsSync(join(dir, 'mypy.ini')) || existsSync(join(dir, '.mypy.ini')) || /\[tool\.mypy/.test(pyproject)) c.typecheck = 'mypy .'
    return c
  }
  return null
}

/**
 * Non-JS projects: the root and its first-level component directories (C/C++ via build.sh,
 * CMake or make; Python via pytest or unittest; Go), plus Go modules and Node packages further
 * down. Commands of the same kind are chained. A make,
 * CMake or build.sh target at the root is taken to cover the whole repository; `go` commands are not.
 * @param {string} root
 * @returns {Promise<ProjectConfig>}
 */
export async function detectGeneric(root) {
  const skip = /^(\.|node_modules$|build(-seaworthy)?$|dist$|out$|target$|vendor$|venv$|__pycache__$)/
  const dirs = ['.']
  for (const e of await readdir(root, { withFileTypes: true })) if (e.isDirectory() && !skip.test(e.name)) dirs.push(e.name)
  /** @type {Record<CheckId, string[]>} */
  const parts = { lint: [], typecheck: [], test: [], build: [] }
  /** @type {Set<string>} */
  const goDirs = new Set()
  let rootDrives = false
  for (const d of dirs) {
    const c = await componentChecks(join(root, d))
    if (!c) continue
    if (existsSync(join(root, d, 'go.mod'))) goDirs.add(d)
    else if (d === '.') rootDrives = Object.values(c).some((cmd) => /^(make|cmake|\.\/build\.sh)\b/.test(cmd))
    for (const id of /** @type {CheckId[]} */ (['lint', 'typecheck', 'test', 'build'])) {
      const cmd = c[id]
      if (cmd) parts[id].push(d === '.' ? cmd : `(cd ${q(d)} && ${cmd})`)
    }
    if (d === '.' && !goDirs.has('.')) break
  }
  const { found, skipped } = await nestedProjects(root, null)
  /** @type {Check[]} */
  const own = []
  for (const id of CHECK_ORDER) if (parts[id].length) own.push({ id, cmd: parts[id].join(' && '), script: id })
  const nested = found
    .filter((n) => !(n.kind === 'go' && goDirs.has(n.dir)))
    .map((n) => (rootDrives ? { ...n, cmds: Object.fromEntries(Object.entries(n.cmds).filter(([id]) => !parts[/** @type {CheckId} */ (id)].length)) } : n))
  const checks = addNested(own, nested, () => false)
  if (!checks.length) throw new Error(`no checks found in ${root}: no package.json, build.sh, CMakeLists.txt, Makefile, Python tests or go.mod (write .seaworthy.json by hand)`)
  return { packageManager: 'none', checks, tiers: tiersFor(checks), skipped }
}
