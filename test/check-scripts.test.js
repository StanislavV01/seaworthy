// @ts-check
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { test } from 'node:test'
import { findCheckScripts } from '../plugins/seaworthy/core/check-scripts.js'

/** @param {string} cmd @param {Record<string, string>} files */
const trace = async (cmd, files) => [...(await findCheckScripts([cmd], async (p) => files[p] ?? null, new Set(Object.keys(files))))].sort()

test('a makefile variable that refers to itself does not hang the scan', () => {
  // In a child process: an endless loop here would otherwise hang the whole test run.
  const url = new URL('../plugins/seaworthy/core/check-scripts.js', import.meta.url).href
  const code = `import { findCheckScripts } from ${JSON.stringify(url)}
const files = { Makefile: process.argv[1], 'c.sh': '' }
console.log([...(await findCheckScripts(['make test'], async (p) => files[p] ?? null, new Set(Object.keys(files))))].join())`
  for (const mk of [
    'SRCS := a.c\nSRCS := $(SRCS) b.c\ntest: $(SRCS)\n\t./c.sh\n',
    'A = $(B) x\nB = $(A) y\ntest: $(A)\n\t./c.sh\n',
    'P := bin\nQ := $(P)/x\nP := $(Q)/y\ntest: $(P)/z\n\t./c.sh\n',
    'P = $(Q)/y\nQ = $(P)/x\ntest: $(P)/z\n\t./c.sh\n',
    `A = ${'$(A) '.repeat(40)}\ntest: $(A)\n\t./c.sh $(A)\n`,
  ]) {
    const r = spawnSync(process.execPath, ['--max-old-space-size=200', '--input-type=module', '-e', code, mk], { encoding: 'utf8', timeout: 5000 })
    assert.equal(r.status, 0, r.stderr || 'timed out')
    assert.equal(r.stdout.trim(), 'Makefile,c.sh')
  }
})

test('make options do not hide the target', async () => {
  const files = { Makefile: 'all:\n\t./other.sh\ntest:\n\t./c.sh\n', 'c.sh': '', 'other.sh': '' }
  for (const cmd of ['make -j$(nproc) test', 'make -j $(nproc --all) test', 'make -j 4 test', 'make -k -j4 V=1 test', 'make test > out.log 2>&1', 'CI=1 make test', 'timeout 60 make test'])
    assert.deepEqual(await trace(cmd, files), ['Makefile', 'c.sh'], cmd)
  assert.deepEqual(await trace('make -j 4 2>&1', files), ['Makefile', 'other.sh'])
})

test('the word make in another command does not hide its script', async () => {
  const files = { 'scripts/check.sh': '', 'package.json': '{"scripts":{"make":"./build.sh"}}', 'build.sh': '', Makefile: 'all:\n\t./other.sh\n', 'other.sh': '' }
  assert.ok((await trace('./scripts/check.sh make test', files)).includes('scripts/check.sh'))
  assert.deepEqual(await trace('npm run make', files), ['build.sh'])
})

test('include patterns and appended variables are followed', async () => {
  const files = { Makefile: 'T = check\nT += other\ninclude mk/*.mk\ntest: $(T)\n', 'mk/a.mk': 'check:\n\t./c.sh\n', 'mk/b.mk': 'T += third\nthird:\n\t./d.sh\n', 'c.sh': '', 'd.sh': '' }
  assert.deepEqual(await trace('make test', files), ['Makefile', 'c.sh', 'd.sh', 'mk/a.mk', 'mk/b.mk'])
})

test('a := variable keeps the value it had where it was written', async () => {
  const files = { Makefile: 'P := one\nQ := $(P)\nP := two\ntest: $(Q)\none:\n\t./c.sh\ntwo:\n\t./d.sh\n', 'c.sh': '', 'd.sh': '' }
  assert.deepEqual(await trace('make test', files), ['Makefile', 'c.sh'])
})

test('here-documents, redirects and substitutions do not hide later commands', async () => {
  const files = { 'run.sh': "cat <<'EOF'\ndon't stop\nEOF\n./c.sh\n", 'c.sh': '', 'a/c.sh': '', 'd.sh': '' }
  assert.deepEqual(await trace('./run.sh', files), ['c.sh', 'run.sh'])
  assert.deepEqual(await trace('cd a >/dev/null && ./c.sh', files), ['a/c.sh'])
  assert.deepEqual(await trace('cd a 2>&1 && ./c.sh', files), ['a/c.sh'])
  assert.deepEqual(await trace('echo "$(./d.sh)" && ./c.sh', files), ['c.sh', 'd.sh'])
  assert.deepEqual(await trace('bash <<EOF\n./c.sh\nEOF', files), ['c.sh'])
})

test('a large makefile is traced quickly', async () => {
  const n = 6000
  const mk = Array.from({ length: n }, (_, i) => `t${i}: ${i + 1 < n ? `t${i + 1}` : ''}\n\t@true\n`).join('') + `t${n - 1}:\n\t./c.sh\n`
  const t0 = performance.now()
  assert.deepEqual(await trace('make', { Makefile: mk, 'c.sh': '' }), ['Makefile', 'c.sh'])
  assert.ok(performance.now() - t0 < 3000, `${Math.round(performance.now() - t0)} ms`)
})

test('odd input neither throws nor hangs', async () => {
  for (const cmd of ['', ')))', '$('.repeat(20000), '('.repeat(20000), '"', "cat <<EOF\nno end", 'make -C', 'make -f', '`', '\\', 'cd'])
    await trace(cmd, { Makefile: ':\n=\n\t\ninclude\n: ;\n%:\n' })
})

test('rule names that repeat thousands of times are traced in bounded time', async () => {
  const many = Array.from({ length: 40 }, (_, i) => `A${i} = ${'x% y '.repeat(3500)}\n$(A${i}):\n\t@true\n`).join('')
  const deps = Array.from({ length: 3000 }, (_, i) => `n${i}`).join(' ')
  const files = { Makefile: `test: ${deps} xa\n\t@true\n${many}xa:\n\t./c.sh\n`, 'c.sh': '' }
  const t0 = performance.now()
  assert.deepEqual(await trace('make test', files), ['Makefile', 'c.sh'])
  assert.ok(performance.now() - t0 < 1000, `${Math.round(performance.now() - t0)} ms`)
})
