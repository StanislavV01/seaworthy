// @ts-check
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { parseArgs, writeJson } from '../args.js'
import { CONFIG_FILE, configFromProject, loadConfig, saveConfig } from '../config.js'
import { detectProject } from '../detect.js'
import { crossCheck, readWorkflows } from '../workflows.js'
import { describe } from './detect.js'
import { isGitRepo } from '../git.js'
import { installGitHooks } from '../git-hooks.js'

/**
 * `seaworthy init` shows what it found; `--yes` writes `.seaworthy.json`.
 * An existing config is kept unless `--force`; the git hooks are installed or refreshed either way.
 * @type {import('../cli.js').Command}
 */
export async function run(args, io) {
  const { flags } = parseArgs(args)
  const exists = existsSync(join(io.cwd, CONFIG_FILE))
  if (flags.yes && exists && !flags.force) return keepConfig(io, Boolean(flags.json))
  const project = await detectProject(io.cwd)
  const workflows = await readWorkflows(io.cwd)
  const warnings = crossCheck(project, workflows)
  const cfg = configFromProject(project)

  if (!flags.yes) {
    if (flags.json) writeJson(io.stdout, { config: cfg, warnings, exists })
    else io.stdout.write(describe(project, workflows, warnings) + `\nRun \`seaworthy init --yes\` to write ${CONFIG_FILE}.\n`)
    return 0
  }
  if (project.checks.length === 0) {
    io.stderr.write(`no checks found, so there is nothing to enforce: add lint, typecheck, test or build scripts, or write ${CONFIG_FILE} by hand\n`)
    return 1
  }
  await saveConfig(io.cwd, cfg)
  const hooks = await installHooksIfPossible(io.cwd)
  if (flags.json) writeJson(io.stdout, { config: cfg, warnings, written: CONFIG_FILE, gitHooks: hooks })
  else io.stdout.write(describe(project, workflows, warnings) + `\nWrote ${CONFIG_FILE}.${hooks ? ` Git hooks: ${hooks}.` : ''}\n`)
  return 0
}

/**
 * A project can arrive with a committed config (a clone, a template): its git hooks still have to
 * be installed on this machine.
 * @param {Parameters<import('../cli.js').Command>[1]} io
 * @param {boolean} asJson
 */
async function keepConfig(io, asJson) {
  try {
    await loadConfig(io.cwd)
  } catch (err) {
    io.stderr.write(`${err instanceof Error ? err.message : err}\nFix it, or use --force to replace it.\n`)
    return 1
  }
  const hooks = await installHooksIfPossible(io.cwd)
  if (!hooks) {
    io.stderr.write(`${CONFIG_FILE} already exists; use --force to overwrite\n`)
    return 1
  }
  if (asJson) writeJson(io.stdout, { kept: CONFIG_FILE, gitHooks: hooks })
  else io.stdout.write(`Kept the existing ${CONFIG_FILE} (use --force to replace it). Git hooks: ${hooks}.\n`)
  return 0
}

/**
 * @param {string} cwd
 * @returns {Promise<string | null>}
 */
async function installHooksIfPossible(cwd) {
  if (!(await isGitRepo(cwd))) return null
  const r = await installGitHooks(cwd)
  return `${r.installed.join(', ')} in ${r.hooksDir}${r.chained.length ? ` (existing ${r.chained.join(', ')} kept and chained)` : ''}`
}
