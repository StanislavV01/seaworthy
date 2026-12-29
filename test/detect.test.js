// @ts-check
import assert from 'node:assert/strict'
import { chmodSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { detectProject } from '../plugins/seaworthy/core/detect.js'
import { FIXTURES, repo, tmp, writeFiles } from './helpers.js'

const fx = (/** @type {string} */ n) => detectProject(join(FIXTURES, n))

test('packageManager field wins over lockfile', async () => {
  assert.equal((await fx('pm-field')).packageManager, 'pnpm')
})

test('lockfile order', async () => {
  assert.equal((await fx('npm')).packageManager, 'npm')
  assert.equal((await fx('pnpm')).packageManager, 'pnpm')
  assert.equal((await fx('yarn')).packageManager, 'yarn')
  assert.equal((await fx('bun')).packageManager, 'bun')
  assert.equal((await fx('bun-legacy')).packageManager, 'bun')
  assert.equal((await fx('no-scripts')).packageManager, 'npm')
})

test('scripts map to checks', async () => {
  const p = await fx('pnpm')
  assert.deepEqual(
    p.checks.map((c) => [c.id, c.cmd]),
    [
      ['lint', 'pnpm run lint'],
      ['typecheck', 'pnpm run type-check'],
      ['test', 'pnpm run test'],
    ],
  )
  assert.equal((await fx('tsc-script')).checks[0].cmd, 'npm run tsc')
})

test('npm placeholder test ignored', async () => {
  const p = await fx('placeholder-test')
  assert.deepEqual(p.checks.map((c) => c.id), ['build'])
})

test('tiers', async () => {
  assert.deepEqual((await fx('npm')).tiers, {
    fast: ['lint', 'typecheck'],
    commit: ['lint', 'typecheck', 'test'],
    push: ['lint', 'typecheck', 'test', 'build'],
  })
  assert.deepEqual((await fx('yarn')).tiers, { fast: [], commit: ['test'], push: ['test'] })
})

test('nothing recognisable is a clear error', async () => {
  await assert.rejects(detectProject(tmp()), /no checks found/)
})

test('non-JS components in subdirectories: C++ build.sh test binary + Python unittest', async () => {
  const { writeFiles } = await import('./helpers.js')
  const dir = tmp()
  writeFiles(dir, {
    'backtrack_cpp/build.sh': '#!/bin/sh\n$CXX a.cpp -o build/run_demo\n$CXX t.cpp -o build/unit_tests\n',
    'backtrack_cpp/tests/test_main.cpp': 'int main(){}\n',
    'backtrack_demo/tests/test_x.py': 'import unittest\n',
    'docs/readme.md': '# x\n',
  })
  const p = await detectProject(dir)
  assert.equal(p.packageManager, 'none')
  assert.deepEqual(p.checks.map((c) => [c.id, c.cmd]), [
    ['test', '(cd backtrack_cpp && ./build.sh && ./build/unit_tests) && (cd backtrack_demo && python3 -m unittest discover -s tests)'],
  ])
  assert.deepEqual(p.tiers.commit, ['test'])
})

test('Go, CMake + CTest and pytest at the root', async () => {
  const { writeFiles } = await import('./helpers.js')
  const go = tmp()
  writeFiles(go, { 'go.mod': 'module x\n' })
  assert.deepEqual((await detectProject(go)).checks.map((c) => c.cmd), ['go vet ./...', 'go test ./...', 'go build ./...'])
  const cm = tmp()
  writeFiles(cm, { 'CMakeLists.txt': 'enable_testing()\nadd_test(NAME t COMMAND t)\n' })
  assert.match((await detectProject(cm)).checks.find((c) => c.id === 'test')?.cmd ?? '', /ctest --test-dir build-seaworthy/)
  const py = tmp()
  writeFiles(py, { 'pyproject.toml': '[tool.pytest.ini_options]\n[tool.ruff]\n', 'tests/test_a.py': 'def test_a(): pass\n' })
  assert.deepEqual((await detectProject(py)).checks.map((c) => c.cmd), ['ruff check .', 'python3 -m pytest -q'])
})

test('ruff is found through ruff.toml or a dev dependency, not only [tool.ruff]', async () => {
  const { writeFiles } = await import('./helpers.js')
  const own = tmp()
  writeFiles(own, { 'pyproject.toml': '[project]\nname = "x"\n', 'ruff.toml': 'line-length = 110\n', 'tests/test_a.py': 'import pytest\n' })
  assert.equal((await detectProject(own)).checks.find((c) => c.id === 'lint')?.cmd, 'ruff check .')
  const dep = tmp()
  writeFiles(dep, { 'pyproject.toml': '[project.optional-dependencies]\ndev = ["pytest", "ruff>=0.6"]\n', 'tests/test_a.py': 'import pytest\n' })
  assert.equal((await detectProject(dep)).checks.find((c) => c.id === 'lint')?.cmd, 'ruff check .')
  const none = tmp()
  writeFiles(none, { 'pyproject.toml': '[project]\nname = "truffle"\n', 'tests/test_a.py': 'import pytest\n' })
  assert.equal((await detectProject(none)).checks.find((c) => c.id === 'lint'), undefined)
})

test('per-file lint command for known linters', async () => {
  const p = await fx('pnpm')
  assert.equal(p.checks[0].perFile, 'pnpm exec eslint {files}')
  assert.equal((await fx('npm')).checks[0].perFile, 'npx eslint {files}')
})

test('monorepo: nested Go and Node projects are found next to a root package.json', async () => {
  const dir = tmp()
  writeFiles(dir, {
    'package.json': '{"packageManager":"pnpm@10.0.0"}',
    'apps/web/package.json': '{"scripts":{"lint":"eslint .","test":"vitest run","build":"next build"}}',
    'services/api/package.json': '{"scripts":{"test":"jest"}}',
    'services/ledger/go.mod': 'module ledger\n',
    'node_modules/x/package.json': '{"scripts":{"test":"no"}}',
    'test/fixtures/y/package.json': '{"scripts":{"test":"no"}}',
  })
  const p = await detectProject(dir)
  assert.deepEqual(p.checks.map((c) => [c.id, c.cmd]), [
    ['lint', '(cd apps/web && pnpm run lint)'],
    ['typecheck', '(cd services/ledger && go vet ./...)'],
    ['test', '(cd apps/web && pnpm run test) && (cd services/api && pnpm run test) && (cd services/ledger && go test ./...)'],
    ['build', '(cd apps/web && pnpm run build) && (cd services/ledger && go build ./...)'],
  ])
})

test('monorepo: a root script covers the Node packages but not Go', async () => {
  const dir = tmp()
  writeFiles(dir, {
    'package.json': '{"scripts":{"test":"turbo test"}}',
    'apps/web/package.json': '{"scripts":{"test":"vitest run"}}',
    'services/ledger/go.mod': 'module ledger\n',
  })
  assert.equal((await detectProject(dir)).checks.find((c) => c.id === 'test')?.cmd, 'npm run test && (cd services/ledger && go test ./...)')
})

test('monorepo without a root package.json: nested projects are found below the first level', async () => {
  const dir = tmp()
  writeFiles(dir, {
    'services/ledger/go.mod': 'module ledger\n',
    'services/api/package.json': '{"scripts":{"test":"jest"}}',
    'services/api/pnpm-lock.yaml': '',
  })
  assert.equal((await detectProject(dir)).checks.find((c) => c.id === 'test')?.cmd, '(cd services/api && pnpm run test) && (cd services/ledger && go test ./...)')
})

test('a project whose only check is a build runs it before commits too', async () => {
  assert.deepEqual((await fx('placeholder-test')).tiers, { fast: [], commit: ['build'], push: ['build'] })
})

const cmdOf = async (/** @type {string} */ dir, /** @type {string} */ id) => (await detectProject(dir)).checks.find((c) => c.id === id)?.cmd

test('a broken nested package is skipped with a warning, not a crash', async () => {
  const { crossCheck } = await import('../plugins/seaworthy/core/workflows.js')
  const dir = tmp()
  writeFiles(dir, { 'package.json': '{"scripts":{"test":"jest"}}', 'gen/package.json': '{ {{name}} }', 'odd/package.json': 'null', 'data/x.txt': '' })
  chmodSync(join(dir, 'data'), 0o000)
  try {
    const p = await detectProject(dir)
    assert.equal(p.checks[0].cmd, 'npm run test')
    const warnings = crossCheck(p, []).join('\n')
    assert.match(warnings, /gen\/package\.json/)
    assert.match(warnings, /odd\/package\.json/)
  } finally {
    chmodSync(join(dir, 'data'), 0o755)
  }
})

test('several kinds of project at the root are all checked', async () => {
  const a = tmp()
  writeFiles(a, { 'package.json': '{"scripts":{"lint":"eslint ."}}', 'go.mod': 'module x\n' })
  assert.equal(await cmdOf(a, 'test'), 'go test ./...')
  const b = tmp()
  writeFiles(b, { 'package.json': '{}', 'pyproject.toml': '[tool.pytest.ini_options]\n', 'tests/test_a.py': '' })
  assert.equal(await cmdOf(b, 'test'), 'python3 -m pytest -q')
})

test('root checks do not hide nested projects they do not cover', async () => {
  const a = tmp()
  writeFiles(a, { 'go.mod': 'module x\n', 'web/package.json': '{"scripts":{"test":"jest"}}' })
  assert.equal(await cmdOf(a, 'test'), 'go test ./... && (cd web && npm run test)')
  const b = tmp()
  writeFiles(b, { Makefile: 'build:\n\ttrue\n', 'services/builder/go.mod': 'module x\n' })
  assert.equal(await cmdOf(b, 'test'), '(cd services/builder && go test ./...)')
  const c = tmp()
  writeFiles(c, { 'backend/pyproject.toml': '[tool.pytest.ini_options]\n', 'backend/package.json': '{"scripts":{"test":"jest"}}' })
  assert.equal(await cmdOf(c, 'test'), '(cd backend && python3 -m pytest -q) && (cd backend && npm run test)')
})

test('projects that git ignores are not detected', async () => {
  const dir = repo({ 'package.json': '{}', '.gitignore': 'repos/\n', 'app/package.json': '{"scripts":{"test":"jest"}}' })
  writeFiles(dir, { 'repos/o/package.json': '{"scripts":{"test":"jest"}}' })
  assert.equal(await cmdOf(dir, 'test'), '(cd app && npm run test)')
})

test('a Python project at the root does not hide a nested Node package', async () => {
  const dir = tmp()
  writeFiles(dir, { 'pyproject.toml': '[tool.pytest.ini_options]\n', 'web/package.json': '{"scripts":{"test":"jest"}}' })
  assert.equal(await cmdOf(dir, 'test'), 'python3 -m pytest -q && (cd web && npm run test)')
})

test('mixed repositories keep every kind of test', async () => {
  const a = tmp()
  writeFiles(a, { 'go.mod': 'module x\n', 'ml/pyproject.toml': '[tool.pytest.ini_options]\n' })
  assert.equal(await cmdOf(a, 'test'), 'go test ./... && (cd ml && python3 -m pytest -q)')
  const b = tmp()
  writeFiles(b, { 'pyproject.toml': '[tool.pytest.ini_options]\n', Makefile: 'run:\n\ttrue\n', 'web/package.json': '{"scripts":{"test":"jest"}}' })
  assert.equal(await cmdOf(b, 'test'), 'python3 -m pytest -q && (cd web && npm run test)')
  const c = tmp()
  writeFiles(c, { 'package.json': '{"scripts":{"lint":"eslint ."}}', 'pyproject.toml': '[tool.pytest.ini_options]\n' })
  assert.equal(await cmdOf(c, 'test'), 'python3 -m pytest -q')
  const d = tmp()
  writeFiles(d, { 'package.json': '{}', 'packages/build-tools/go.mod': 'module x\n' })
  assert.equal(await cmdOf(d, 'test'), '(cd packages/build-tools && go test ./...)')
})
