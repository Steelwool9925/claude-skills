#!/usr/bin/env node
// install.mjs — copies these hooks to ~/.claude/skills/tooling/hooks and registers them in a
// Claude Code settings.json without disturbing anything else in it.
//
//   node install.mjs [--settings <file>] [--dest <dir>] [--dry-run]   copy + register (idempotent)
//   node install.mjs --check [--settings <file>] [--dest <dir>]       verify registration and files
//   node install.mjs --uninstall [--settings <file>]                  remove only our entries
//
// Safety: settings.json is backed up beside itself first, only entries whose command contains
// `/tooling/hooks/` are ever touched, other hooks are preserved, and the result is JSON.parse'd
// before and after the write. Anything off aborts with the original file untouched.
// Besides the hooks it copies the files they import (SUPPORT_FILES, under the hooks folder's parent):
// without them hooks #17 and #18 are silent no-ops, so `--check` fails when they are missing.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { isMain, HOOKS_DIR } from './lib.mjs'

const MARK = '/tooling/hooks/'
const cmd = file => `node "$HOME/.claude/skills/tooling/hooks/${file}"`

// [event, matcher|null, script, timeoutSeconds]
export const REGISTRY = [
  ['PreToolUse', 'Bash|PowerShell', 'git-guard.mjs', 10],
  ['PreToolUse', 'Bash|PowerShell', 'map-hooks.mjs', 60],
  ['PreToolUse', 'Read|Edit|Write|MultiEdit|NotebookEdit|Grep|Glob|Bash|PowerShell', 'ignore-guard.mjs', 10],
  ['PreToolUse', 'Write|Edit|MultiEdit|NotebookEdit', 'secret-write-guard.mjs', 10],
  ['PreToolUse', 'Agent|Task|Workflow', 'agent-guard.mjs', 5],
  ['PreToolUse', 'Skill|Write|Edit|MultiEdit|NotebookEdit|Read|Grep|Glob', 'skill-scope.mjs', 5],
  ['PreToolUse', 'Write|Edit|MultiEdit', 'handoff-ledger.mjs', 5],
  // #19 approval gate: no APPROVED ledger line while the milestone's checklist is incomplete.
  ['PreToolUse', 'Write|Edit|MultiEdit|Bash|PowerShell', 'approval-gate.mjs', 10],
  ['PreToolUse', 'mcp__claude-artifacts__.*', 'map-hooks.mjs', 5],
  ['PostToolUse', 'Write|Edit|MultiEdit', 'handoff-ledger.mjs', 5],
  ['PostToolUse', 'Write|Edit|MultiEdit', 'map-hooks.mjs', 40],
  ['PostToolUse', 'Write|Edit|MultiEdit', 'skills-repo-check.mjs', 100],
  ['PostToolUse', 'Write|Edit|MultiEdit|Bash|PowerShell', 'ceiling-guard.mjs', 5],
  ['PostToolUse', 'Write|Edit|MultiEdit|NotebookEdit|Bash|PowerShell', 'handoff-required.mjs', 5],
  ['UserPromptSubmit', null, 'skill-scope.mjs', 5],
  ['SessionStart', null, 'skill-scope.mjs', 5],
  ['UserPromptSubmit', null, 'handoff-required.mjs', 5],
  ['SessionStart', null, 'map-hooks.mjs', 20],
  ['SessionStart', null, 'handoff-required.mjs', 5],
  ['Stop', null, 'handoff-ledger.mjs', 5],
  ['Stop', null, 'handoff-required.mjs', 10],
  // #17 loop guard: open on prompt, fold on tool results, close and sample on Stop.
  ['UserPromptSubmit', null, 'loop-guard.mjs', 5],
  ['PostToolUse', 'Write|Edit|MultiEdit|NotebookEdit|Bash|PowerShell', 'loop-guard.mjs', 5],
  ['PostToolUseFailure', 'Write|Edit|MultiEdit|NotebookEdit|Bash|PowerShell', 'loop-guard.mjs', 5],
  ['Stop', null, 'loop-guard.mjs', 10],
  // #18 repo facts: inject promoted facts at session start, learn candidates from shell results.
  ['SessionStart', null, 'repo-facts.mjs', 5],
  ['PostToolUse', 'Bash|PowerShell', 'repo-facts.mjs', 5],
  ['PostToolUseFailure', 'Bash|PowerShell', 'repo-facts.mjs', 5]
]

// Files outside hooks/ that the installed hooks and `cli.mjs` need, relative to the tooling folder (the
// parent of the hooks folder, in the repo and in the install target alike). Hooks import them with a
// try/catch and silently do nothing when they are absent, so a fresh install must copy them and
// `--check` must flag them. Closure: hooks/loop-guard -> lib/loop-guard; hooks/repo-facts -> lib/repo-facts
// (-> lib/loop-guard, hooks/redactor); hooks/ceiling-guard -> lib/token-cost -> lib/complexity-scoring -> config;
// hooks/approval-gate -> lib/milestone-gate.
export const SUPPORT_FILES = [
  'cli.mjs',
  'lib/loop-guard.mjs',
  'lib/repo-facts.mjs',
  'lib/token-cost.mjs',
  'lib/complexity-scoring.mjs',
  'lib/redactor.mjs',
  'lib/milestone-gate.mjs',
  'config/complexity-scoring.json'
]
const TOOLING_DIR = path.dirname(HOOKS_DIR)

const isOurs = h => h && typeof h.command === 'string' && h.command.includes(MARK)

/** Returns a copy of `settings` with all of our hooks removed (and empty groups pruned). */
export function stripOurs (settings) {
  const out = JSON.parse(JSON.stringify(settings))
  if (!out.hooks) return out
  for (const ev of Object.keys(out.hooks)) {
    out.hooks[ev] = (out.hooks[ev] || [])
      .map(g => ({ ...g, hooks: (g.hooks || []).filter(h => !isOurs(h)) }))
      .filter(g => g.hooks.length)
    if (!out.hooks[ev].length) delete out.hooks[ev]
  }
  if (!Object.keys(out.hooks).length) delete out.hooks
  return out
}

/** Returns a copy of `settings` with our hooks (re)added after whatever is already there. */
export function withOurs (settings) {
  const out = stripOurs(settings)
  out.hooks = out.hooks || {}
  for (const [ev, matcher, script, timeout] of REGISTRY) {
    out.hooks[ev] = out.hooks[ev] || []
    const group = { ...(matcher ? { matcher } : {}), hooks: [{ type: 'command', command: cmd(script), timeout }] }
    out.hooks[ev].push(group)
  }
  return out
}

export function check (settings, dest) {
  const problems = []
  const have = new Set()
  for (const [ev, groups] of Object.entries(settings.hooks || {})) {
    for (const g of groups) for (const h of g.hooks || []) if (isOurs(h)) have.add(`${ev}|${g.matcher || ''}|${h.command}`)
  }
  for (const [ev, matcher, script] of REGISTRY) {
    if (!have.has(`${ev}|${matcher || ''}|${cmd(script)}`)) problems.push(`not registered: ${ev} ${matcher || '(all)'} -> ${script}`)
    if (!fs.existsSync(path.join(dest, script))) problems.push(`missing file: ${path.join(dest, script)}`)
  }
  for (const rel of SUPPORT_FILES) {
    const file = path.join(path.dirname(dest), rel)
    if (!fs.existsSync(file)) problems.push(`missing file: ${file} (the hooks that import it silently do nothing without it)`)
  }
  if (settings.allowManagedHooksOnly) {
    problems.push('note: allowManagedHooksOnly is true. If hooks do not fire in a fresh session, this setting is why: it is meant for managed policy, and some builds apply it to user settings too.')
  }
  return problems
}

/** Copies the hook scripts to `dest` and the support files (see SUPPORT_FILES) beside it, under `dirname(dest)`. */
export function copyHooks (dest) {
  fs.mkdirSync(dest, { recursive: true })
  for (const f of fs.readdirSync(HOOKS_DIR)) {
    const src = path.join(HOOKS_DIR, f)
    if (fs.statSync(src).isFile()) fs.copyFileSync(src, path.join(dest, f))
  }
  const base = path.dirname(dest)
  for (const rel of SUPPORT_FILES) {
    const to = path.join(base, rel)
    fs.mkdirSync(path.dirname(to), { recursive: true })
    fs.copyFileSync(path.join(TOOLING_DIR, rel), to)
  }
}

function arg (flag, dflt) { const i = process.argv.indexOf(flag); return i > -1 ? process.argv[i + 1] : dflt }
const has = flag => process.argv.includes(flag)

function main () {
  const settingsPath = arg('--settings', path.join(os.homedir(), '.claude', 'settings.json'))
  const dest = arg('--dest', path.join(os.homedir(), '.claude', 'skills', 'tooling', 'hooks'))
  const raw = fs.readFileSync(settingsPath, 'utf8')
  const settings = JSON.parse(raw)

  if (has('--check')) {
    const problems = check(settings, dest)
    console.log(problems.length ? problems.join('\n') : 'ok: all hooks registered and present')
    process.exit(problems.some(p => !p.startsWith('note:')) ? 1 : 0)
  }

  const next = has('--uninstall') ? stripOurs(settings) : withOurs(settings)
  JSON.parse(JSON.stringify(next)) // must serialise
  if (has('--dry-run')) { console.log(JSON.stringify(next.hooks, null, 2)); return }

  const backup = `${settingsPath}.bak-${new Date().toISOString().replace(/[:.]/g, '-')}`
  fs.copyFileSync(settingsPath, backup)
  if (!has('--uninstall')) copyHooks(dest)
  const indent = /^\{\n(\s+)"/.exec(raw) ? /^\{\n(\s+)"/.exec(raw)[1] : '  '
  fs.writeFileSync(settingsPath, JSON.stringify(next, null, indent) + '\n')
  try { JSON.parse(fs.readFileSync(settingsPath, 'utf8')) } catch (e) {
    fs.copyFileSync(backup, settingsPath)
    throw new Error('written settings.json did not parse; restored the backup')
  }
  console.log(`${has('--uninstall') ? 'removed' : 'registered'} ${REGISTRY.length} hook entries. backup: ${backup}`)
  if (!has('--uninstall')) console.log(`hooks copied to ${dest}; support files (${SUPPORT_FILES.length}) copied under ${path.dirname(dest)}`)
}

if (isMain(import.meta.url)) main()
