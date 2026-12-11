#!/usr/bin/env node
// payload-probe.mjs — THROWAWAY (M3 of token-economizer-integration, deleted in M4).
// Records the SHAPE of the hook payloads Claude Code sends (key names and value types) so the
// loop-guard and repo-facts fixtures in M4/M5 come from real payloads, not assumptions.
//
// Privacy rules, enforced by the tests:
//   - never writes a value string: strings, numbers and booleans become their type name only;
//   - the only values recorded are members of fixed enums: the hook event name, the SessionStart
//     `source`, and the Bash/PowerShell tool name (anything else becomes "other");
//   - only runs inside a checkout of this skills repo (same scoping as skills-repo-check);
//   - writes to <repo>/.claude/learned/payload-shapes.jsonl (that folder is gitignored here);
//   - prints nothing and fails open.
import fs from 'node:fs'
import path from 'node:path'
import { isMain, runHook } from './lib.mjs'
import { findSkillsRepo } from './skills-repo-check.mjs'

const EVENTS = new Set(['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'PostToolUseFailure', 'Stop', 'SubagentStart', 'SubagentStop'])
const SOURCES = new Set(['startup', 'resume', 'clear', 'compact'])
const TOOLS = new Set(['Bash', 'PowerShell'])
const MAX_DEPTH = 4
const MAX_KEYS = 40
const MAX_KEY_LEN = 64
const MAX_LINES = 500

const enumOrOther = (value, allowed) => (typeof value === 'string' && allowed.has(value) ? value : 'other')

/** The type of `value`, recursing into objects and arrays. Contains no value, only names and types. */
export function shape (value, depth = 0) {
  if (value === null) return 'null'
  if (Array.isArray(value)) {
    return depth >= MAX_DEPTH
      ? { type: 'array', length: value.length }
      : { type: 'array', length: value.length, item: value.length ? shape(value[0], depth + 1) : null }
  }
  if (typeof value === 'object') {
    if (depth >= MAX_DEPTH) return 'object'
    const out = {}
    for (const k of Object.keys(value).slice(0, MAX_KEYS)) out[k.slice(0, MAX_KEY_LEN)] = shape(value[k], depth + 1)
    return out
  }
  return typeof value
}

/** The JSONL record for one payload. Pure; `at` is injected so tests are deterministic. */
export function record (input, at = new Date().toISOString()) {
  const rec = { at, event: enumOrOther(input && input.hook_event_name, EVENTS), shape: shape(input) }
  if (rec.event === 'SessionStart') rec.source = enumOrOther(input.source, SOURCES)
  if (input && input.tool_name !== undefined) rec.tool = enumOrOther(input.tool_name, TOOLS)
  return rec
}

/** Appends the record when `input.cwd` is inside this repo. Returns the record written, or null. */
export function evaluate (input, at) {
  if (!input || typeof input !== 'object') return null
  const root = findSkillsRepo(typeof input.cwd === 'string' && input.cwd ? input.cwd : process.cwd())
  if (!root) return null
  const dir = path.join(root, '.claude', 'learned')
  const file = path.join(dir, 'payload-shapes.jsonl')
  try {
    fs.mkdirSync(dir, { recursive: true })
    let lines = 0
    try { lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).length } catch { /* new file */ }
    if (lines >= MAX_LINES) return null
    const rec = record(input, at)
    fs.appendFileSync(file, JSON.stringify(rec) + '\n')
    return rec
  } catch { return null }
}

if (isMain(import.meta.url)) runHook(input => { evaluate(input); return null })
