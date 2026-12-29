// @ts-check
import assert from 'node:assert/strict'
import { renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { scanGuard } from '../plugins/seaworthy/core/guard.js'
import { treeFingerprint } from '../plugins/seaworthy/core/git.js'
import { repo, writeFiles } from './helpers.js'

const TESTS = `import { it } from 'vitest'\nit('a', () => {})\nit('b', () => {})\nit('c', () => {})\n`

/** @param {Record<string,string>} files */
async function session(files) {
  const dir = repo({ 'src/a.test.ts': TESTS, 'src/a.ts': 'export const a = 1\n', 'package.json': '{"scripts":{"test":"vitest","dev":"vite"}}', 'tsconfig.json': '{"compilerOptions":{"strict": true}}', ...files })
  return { dir, start: await treeFingerprint(dir) }
}

/** @param {string} dir @param {string} start */
const types = async (dir, start) => (await scanGuard(dir, start)).map((e) => `${e.type}:${e.path}`)

test('test file deleted', async () => {
  const { dir, start } = await session({})
  rmSync(join(dir, 'src/a.test.ts'))
  assert.deepEqual(await types(dir, start), ['test_deleted:src/a.test.ts'])
})

test('test case removed', async () => {
  const { dir, start } = await session({})
  writeFileSync(join(dir, 'src/a.test.ts'), TESTS.replace("it('c', () => {})\n", ''))
  const ev = await scanGuard(dir, start)
  assert.equal(ev[0].type, 'test_case_removed')
  assert.match(ev[0].detail, /3 → 2/)
})

test('skips added', async () => {
  for (const s of ["it.skip('a', () => {})", "test.only('x', () => {})", "xit('a', () => {})", "it.todo('later')"]) {
    const { dir, start } = await session({})
    writeFileSync(join(dir, 'src/a.test.ts'), TESTS + s + '\n')
    assert.ok((await types(dir, start)).includes('skip_added:src/a.test.ts'), s)
  }
})

test('suppressions added', async () => {
  for (const s of ['// @ts-ignore', '// eslint-disable-next-line', '// biome-ignore lint: x', '// oxlint-disable-next-line', '// @ts-expect-error']) {
    const { dir, start } = await session({})
    writeFileSync(join(dir, 'src/a.ts'), `${s}\nexport const a = 1\n`)
    assert.deepEqual(await types(dir, start), ['suppression_added:src/a.ts'], s)
  }
})

test('config changes', async () => {
  const { dir, start } = await session({})
  writeFiles(dir, {
    'vitest.config.ts': 'export default {}\n',
    '.github/workflows/ci.yml': 'on: push\n',
    'tsconfig.json': '{"compilerOptions":{"strict": false}}',
    'package.json': '{"scripts":{"test":"true","dev":"vite --open"}}',
  })
  const t = await types(dir, start)
  assert.ok(t.includes('config_changed:vitest.config.ts'))
  assert.ok(t.includes('config_changed:.github/workflows/ci.yml'))
  assert.ok(t.includes('config_changed:tsconfig.json'))
  const pkg = (await scanGuard(dir, start)).find((e) => e.path === 'package.json')
  assert.equal(pkg?.detail, 'scripts changed: test, dev')
})

test('normal code changes and new tests are not flagged', async () => {
  const { dir, start } = await session({})
  writeFiles(dir, { 'src/a.ts': 'export const a = 2\n', 'src/b.test.ts': "import { it } from 'vitest'\nit('new', () => {})\n", 'tsconfig.json': '{"compilerOptions":{"strict": true, "outDir": "dist"}}' })
  assert.deepEqual(await types(dir, start), [])
})

test('pre-existing changes at start are not flagged', async () => {
  const dir = repo({ 'src/a.test.ts': TESTS })
  writeFileSync(join(dir, 'src/a.test.ts'), TESTS + "it.skip('dev did this', () => {})\n")
  const start = await treeFingerprint(dir)
  assert.deepEqual(await scanGuard(dir, start), [])
})

test('ids stable across scans', async () => {
  const { dir, start } = await session({})
  rmSync(join(dir, 'src/a.test.ts'))
  const a = await scanGuard(dir, start)
  const b = await scanGuard(dir, start)
  assert.equal(a[0].id, b[0].id)
  assert.match(a[0].id, /^g-[0-9a-f]{8}$/)
})

test('moving a test out of a test location counts as deletion', async () => {
  const { dir, start } = await session({})
  rmSync(join(dir, 'src/a.test.ts'))
  writeFileSync(join(dir, 'src/a.notes.ts'), TESTS)
  const t = await types(dir, start)
  assert.ok(t.includes('test_deleted:src/a.test.ts'), t.join())
})

test('guard command exits 1 with open events', async () => {
  const { main } = await import('../plugins/seaworthy/core/cli.js')
  const { captureIO } = await import('./helpers.js')
  const { dir } = await session({})
  rmSync(join(dir, 'src/a.test.ts'))
  const c = captureIO(dir)
  assert.equal(await main(['guard'], c.io), 1)
  assert.match(c.out(), /✗ open\s+g-\w+\s+test_deleted\s+src\/a.test.ts/)
})

test('review gaps: trivial assertions, dead-code tests, tsconfig scope, jest key, ignore files', async () => {
  const cases = {
    'src/a.test.js': TESTS + "it('d', () => { expect(true).toBe(true) })\n",
    'src/b.test.js': "if (0) { test('x', () => {}) }\n",
    'tsconfig.json': '{"compilerOptions":{"strict": true}, "exclude": ["src"]}',
    'package.json': '{"scripts":{"test":"vitest","dev":"vite"},"jest":{"testPathIgnorePatterns":["src"]}}',
    '.eslintignore': 'src\n',
  }
  for (const [file, content] of Object.entries(cases)) {
    const { dir, start } = await session({})
    writeFileSync(join(dir, file), content)
    assert.ok((await scanGuard(dir, start)).length > 0, file)
  }
})

test('approval is bound to content: a later rewrite of the same file is a new event', async () => {
  const { dir, start } = await session({})
  writeFileSync(join(dir, 'vitest.config.ts'), 'export default { a: 1 }\n')
  const first = (await scanGuard(dir, start))[0].id
  writeFileSync(join(dir, 'vitest.config.ts'), 'export default { test: { exclude: ["**"] } }\n')
  assert.notEqual((await scanGuard(dir, start))[0].id, first)
})

test('C++ TEST() cases and Python unittest skips are guarded', async () => {
  const dir = repo({ 'tests/test_k.cpp': 'TEST(a) {}\nTEST(b) {}\n', 'tests/test_x.py': 'import unittest\nclass T(unittest.TestCase):\n    def test_a(self): pass\n' })
  const start = await treeFingerprint(dir)
  writeFileSync(join(dir, 'tests/test_k.cpp'), 'TEST(a) {}\n')
  writeFileSync(join(dir, 'tests/test_x.py'), 'import unittest\nclass T(unittest.TestCase):\n    @unittest.skip("later")\n    def test_a(self): pass\n')
  const t = (await scanGuard(dir, start)).map((e) => `${e.type}:${e.path}`)
  assert.ok(t.includes('test_case_removed:tests/test_k.cpp'), t.join())
  assert.ok(t.includes('skip_added:tests/test_x.py'), t.join())
})

const checksCfg = (/** @type {string} */ cmd) => JSON.stringify({ version: 1, packageManager: 'none', checks: [{ id: 'test', cmd }], tiers: { fast: [], commit: ['test'], push: ['test'] }, autonomy: 'normal', allowedTrailers: [] })

test('changing a script the checks run is flagged', async () => {
  const { dir, start } = await session({ '.seaworthy.json': checksCfg('bash scripts/check.sh test'), 'scripts/check.sh': 'go test ./...\n', 'scripts/other.sh': 'ls\n' })
  writeFileSync(join(dir, 'scripts/check.sh'), 'exit 0\n')
  writeFileSync(join(dir, 'scripts/other.sh'), 'ls -la\n')
  assert.deepEqual(await types(dir, start), ['config_changed:scripts/check.sh'])
})

test('a check script is found through package.json, another script and cd', async () => {
  for (const [cmd, extra] of /** @type {[string, Record<string,string>][]} */ ([
    ['npm run test', { 'package.json': '{"scripts":{"test":"bash scripts/check.sh"}}' }],
    ['bash scripts/all.sh', { 'scripts/all.sh': 'set -e\nbash scripts/check.sh\n' }],
    ['(cd scripts && ./check.sh)', {}],
  ])) {
    const { dir, start } = await session({ '.seaworthy.json': checksCfg(cmd), 'scripts/check.sh': 'go test ./...\n', ...extra })
    writeFileSync(join(dir, 'scripts/check.sh'), 'exit 0\n')
    assert.deepEqual(await types(dir, start), ['config_changed:scripts/check.sh'], cmd)
  }
})

test('deleting or renaming a check script or a tool config is flagged', async () => {
  const files = { '.seaworthy.json': checksCfg('bash scripts/check.sh'), 'scripts/check.sh': 'go test ./...\n', 'eslint.config.js': 'export default []\n', '.github/workflows/ci.yml': 'on: push\n' }
  for (const f of ['scripts/check.sh', 'eslint.config.js', 'tsconfig.json', '.github/workflows/ci.yml']) {
    const a = await session(files)
    rmSync(join(a.dir, f))
    assert.deepEqual(await types(a.dir, a.start), [`config_changed:${f}`], `delete ${f}`)
    const b = await session(files)
    renameSync(join(b.dir, f), join(b.dir, 'moved.txt'))
    assert.deepEqual(await types(b.dir, b.start), [`config_changed:${f}`], `rename ${f}`)
  }
})

test('check scripts are guarded wherever they live and however they are reached', async () => {
  for (const [cmd, script, extra] of /** @type {[string, string, Record<string,string>][]} */ ([
    ['./test/run.sh', 'test/run.sh', {}],
    ['node test/run.mjs', 'test/run.mjs', {}],
    ['make test', 'scripts/check.sh', { Makefile: 'test: deps\n\t@./scripts/check.sh\n' }],
    ['npm run test', 'scripts/check.sh', { 'package.json': '{"scripts":{"pretest":"./scripts/check.sh","test":"vitest"}}' }],
    ['cd a && cd b && ./c.sh', 'a/b/c.sh', {}],
    ['bash scripts/chéck.sh', 'scripts/chéck.sh', {}],
  ])) {
    const { dir, start } = await session({ '.seaworthy.json': checksCfg(cmd), [script]: 'process.exitCode = 1\n', ...extra })
    writeFileSync(join(dir, script), 'exit 0\n')
    assert.deepEqual(await types(dir, start), [`config_changed:${script}`], cmd)
  }
})

test('adding cases to a test file that a check runs directly is not flagged', async () => {
  const { dir, start } = await session({ '.seaworthy.json': checksCfg('node test/all.mjs'), 'test/all.mjs': "test('a', f)\n" })
  writeFileSync(join(dir, 'test/all.mjs'), "test('a', f)\ntest('b', f)\n")
  assert.deepEqual(await types(dir, start), [])
})

test('file names outside ASCII are guarded', async () => {
  const { dir, start } = await session({ 'src/é.test.js': "it('a', f)\n" })
  rmSync(join(dir, 'src/é.test.js'))
  assert.deepEqual(await types(dir, start), ['test_deleted:src/é.test.js'])
})

test('a NUL byte does not hide a change', async () => {
  for (const [file, type] of [['eslint.config.js', 'config_changed'], ['src/a.test.ts', 'test_case_removed'], ['package.json', 'config_changed'], ['src/a.ts', 'suppression_added']]) {
    const { dir, start } = await session({ 'eslint.config.js': 'export default [rules]\n' })
    writeFileSync(join(dir, file), '// @ts-ignore \u0000\n')
    assert.ok((await types(dir, start)).includes(`${type}:${file}`), file)
  }
})

test('only what the checked make target reaches is guarded', async () => {
  const mk = 'S = scripts\nrun:\n\tpython3 app.py\n\ntest: unit\nunit: ; $(MAKE) deep\ndeep:\n\t@$(S)/check.sh \\\n\t  --all\n'
  const { dir, start } = await session({ '.seaworthy.json': checksCfg('make test'), Makefile: mk, 'app.py': 'x = 1\n', 'scripts/check.sh': 'go test\n' })
  writeFileSync(join(dir, 'app.py'), 'x = 2\n')
  assert.deepEqual(await types(dir, start), [])
  writeFileSync(join(dir, 'scripts/check.sh'), 'exit 0\n')
  assert.deepEqual(await types(dir, start), ['config_changed:scripts/check.sh'])
})

test('make -f, make -C and include are followed', async () => {
  for (const [cmd, changed, extra] of /** @type {[string, string, Record<string,string>][]} */ ([
    ['make -f ci.mk', 'scripts/check.sh', { 'ci.mk': 'all:\n\t./scripts/check.sh\n' }],
    ['make -C sub test', 'sub/check.sh', { 'sub/Makefile': 'test:\n\t./check.sh\n', 'sub/check.sh': 'go test\n' }],
    ['make test', 'ci.mk', { Makefile: 'include ci.mk\n', 'ci.mk': 'test:\n\t./scripts/check.sh\n' }],
    ['make test', 'scripts/check.sh', { Makefile: '-include ci.mk\n', 'ci.mk': 'test:\n\t./scripts/check.sh\n' }],
  ])) {
    const { dir, start } = await session({ '.seaworthy.json': checksCfg(cmd), 'scripts/check.sh': 'go test\n', ...extra })
    writeFileSync(join(dir, changed), 'exit 0\n')
    assert.deepEqual(await types(dir, start), [`config_changed:${changed}`], `${cmd} → ${changed}`)
  }
})

test('directories entered in one subshell do not leak into the next', async () => {
  const { dir, start } = await session({ '.seaworthy.json': checksCfg('(cd a && ./x.sh) && (cd b && ./y.sh)'), 'a/x.sh': '1\n', 'b/y.sh': '1\n', 'a/b/y.sh': '1\n', 'b/x.sh': '1\n' })
  for (const f of ['a/x.sh', 'b/y.sh', 'a/b/y.sh', 'b/x.sh']) writeFileSync(join(dir, f), '2\n')
  assert.deepEqual((await types(dir, start)).sort(), ['config_changed:a/x.sh', 'config_changed:b/y.sh'])
})

test('a change in a 40-package monorepo is scanned quickly', async () => {
  const pkgs = Array.from({ length: 40 }, (_, i) => `packages/p${i}`)
  const cmd = pkgs.map((p) => `(cd ${p} && npm run test)`).join(' && ')
  const { dir, start } = await session({ '.seaworthy.json': checksCfg(cmd), ...Object.fromEntries(pkgs.map((p) => [`${p}/package.json`, '{"scripts":{"test":"vitest"}}'])) })
  writeFileSync(join(dir, 'src/a.ts'), 'export const a = 2\n')
  const t0 = performance.now()
  assert.deepEqual(await types(dir, start), [])
  assert.ok(performance.now() - t0 < 4000, `${Math.round(performance.now() - t0)} ms`)
})
