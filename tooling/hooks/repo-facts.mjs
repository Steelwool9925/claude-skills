#!/usr/bin/env node
// repo-facts.mjs — hook #18. Two jobs, both quiet:
//   SessionStart (startup, clear)        injects the project's promoted facts from .claude/facts.md, capped at
//                                        4 facts / about 600 characters; resume and compact are skipped
//   PostToolUse / PostToolUseFailure     (Bash, PowerShell) learns candidate facts from command results
// Candidates are only STAGED in the git-excluded .claude/learned/. This hook never writes .claude/facts.md:
// only the user-run `repo-facts.promote` does. A command carrying a secret is dropped before anything is
// stored (not staged, not in the pairing window). No-op outside a git repo. Fails open.
import fs from 'node:fs'
import path from 'node:path'
import { isMain, runHook, loadConfig, eventContext, readState, writeState, findUp } from './lib.mjs'

// The installed copy of this hook only gets ../lib/ when the skills repo is synced; without it the hook is a no-op.
let RF = null
try { RF = await import('../lib/repo-facts.mjs') } catch { /* no repo facts */ }

const SHELLS = new Set(['Bash', 'PowerShell'])
const INJECT_SOURCES = new Set(['startup', 'clear'])
const rootOf = cwd => findUp(cwd || process.cwd(), d => fs.existsSync(path.join(d, '.git')))

/** `o` is for tests: `{ cfg, rf }`. Returns the hook output object, or null. */
export function evaluate (input, o = {}) {
  const rf = o.rf || RF
  const cfg = o.cfg || loadConfig().facts
  if (!rf || !input || typeof input !== 'object' || !cfg || cfg.enabled === false) return null
  const ev = input.hook_event_name
  const root = rootOf(typeof input.cwd === 'string' ? input.cwd : null)
  if (!root) return null
  const merged = rf.withFactDefaults(cfg)

  if (ev === 'SessionStart') {
    if (!INJECT_SOURCES.has(input.source)) return null
    const text = rf.render(root, merged)
    return text ? eventContext('SessionStart', text) : null
  }

  if (ev === 'PostToolUse' || ev === 'PostToolUseFailure') {
    if (!SHELLS.has(input.tool_name) || input.is_interrupt === true) return null
    const sid = input.session_id ? String(input.session_id) : null
    const cmd = input.tool_input && typeof input.tool_input.command === 'string' ? input.tool_input.command : ''
    if (!sid || !cmd || rf.unsafe(cmd)) return null // a secret-bearing command never reaches state or the store
    const key = `repo-facts-${sid}`
    const ok = ev === 'PostToolUse'
    const stepped = rf.pairStep(readState(key), { promptId: input.prompt_id, cmd, ok }, merged)
    writeState(key, stepped.state)
    rf.learn(root, { sessionId: sid, cmd, ok, pairs: stepped.pairs }, merged)
    return null
  }
  return null
}

if (isMain(import.meta.url)) runHook(input => evaluate(input))
