#!/usr/bin/env node
// loop-guard.mjs — hook #17. Notices a turn that is going in circles and adds ONE redirect to it.
//   UserPromptSubmit              opens the turn (resets this session's loop-guard state)
//   PostToolUse / PostToolUseFailure   fold the tool call in; may add a redirect via additionalContext
//   Stop                          closes the turn: records its output tokens as an envelope sample and
//                                 seeds the envelope from past transcripts, one budgeted slice per Stop
// The rules live in tooling/lib/loop-guard.mjs. This hook never blocks, never reads a transcript unless a
// stuck signal already exists (or at Stop), stays silent once the ~200k handoff threshold is hit, and
// fails open. State is its own per-session file in the hook state dir, keyed on the hook payload's
// `prompt_id`; error text is only ever stored as a short hash.
import fs from 'node:fs'
import path from 'node:path'
import { isMain, runHook, loadConfig, eventContext, readState, writeState, targetPath, findUp } from './lib.mjs'
import { thresholdHit } from './handoff-required.mjs'

// The installed copy of this hook only gets ../lib/ when the skills repo is synced; without it the hook is a no-op.
let LG = null
try { LG = await import('../lib/loop-guard.mjs') } catch { /* no loop guard */ }

const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit'])
const stateId = sid => `loop-guard-${sid}`
const fresh = promptId => ({ promptId: promptId || null, toolCalls: 0, edits: {}, noise: 0, sigs: {}, nudged: false })

export const projectRootOf = cwd => findUp(cwd || process.cwd(), d => fs.existsSync(path.join(d, '.git')))

function sessionOf (input) {
  if (input.session_id) return String(input.session_id)
  return input.transcript_path ? path.basename(String(input.transcript_path)).replace(/\.jsonl$/i, '') : null
}

/** Folds one tool event into the turn state. Pure: returns a new state. */
export function fold (st, input, lg) {
  const next = { ...st, edits: { ...st.edits }, sigs: { ...st.sigs } }
  const tool = input.tool_name
  next.toolCalls++
  if (input.hook_event_name === 'PostToolUseFailure') {
    if (input.is_interrupt === true) { next.toolCalls--; return next } // the user stopping a call is not a failure
    next.noise++
    const h = lg.signatureHash(lg.failureSignature(tool, input.error))
    next.sigs[h] = (next.sigs[h] || 0) + 1
  } else if (EDIT_TOOLS.has(tool)) {
    const target = targetPath(input)
    if (target) {
      const k = lg.pathKey(target)
      next.edits[k] = (next.edits[k] || 0) + 1
    }
  }
  return next
}

/**
 * `o` is for tests: `{ cfg, lg, thr }`. Returns the hook output object, or null (nothing to say).
 * Every path that cannot be sure returns null.
 */
export function evaluate (input, o = {}) {
  const lg = o.lg || LG
  const cfg = o.cfg || loadConfig().loopGuard
  const thr = o.thr || thresholdHit
  if (!lg || !input || typeof input !== 'object' || !cfg || cfg.enabled === false) return null
  const ev = input.hook_event_name
  const sid = sessionOf(input)
  if (!sid) return null
  const key = stateId(sid)

  if (ev === 'UserPromptSubmit') {
    writeState(key, fresh(input.prompt_id))
    return null
  }

  if (thr(input)) return null // handoff window: never add noise

  if (ev === 'PostToolUse' || ev === 'PostToolUseFailure') {
    let st = readState(key)
    if (!st || st.promptId !== (input.prompt_id || null) || typeof st.toolCalls !== 'number') st = fresh(input.prompt_id)
    st = fold(st, input, lg)
    const merged = lg.withDefaults(cfg)
    const turn = { toolCalls: st.toolCalls, edits: st.edits, noise: st.noise, sigs: st.sigs, outputTokens: 0 }
    let a = lg.assessTurn(turn, merged)
    const signal = !a.silent && (a.signals.churn || a.signals.noise || a.signals.repetition)
    if (!signal || st.nudged) { writeState(key, st); return null }
    // A signal exists: only now look at the transcript, to see whether the turn is also past the envelope.
    const root = projectRootOf(input.cwd)
    let samples = []
    let resolved = []
    try {
      const env = root ? lg.loadEnvelope(root) : null
      if (env) { samples = env.samples; resolved = lg.resolvedTokens(env) } // M8: turns a shipped report marked; saved at Stop, no report is read here
    } catch { /* unreadable envelope: read-only here, fall back to the default limit and leave the file alone */ }
    const limit = lg.envelopeFrom(samples, merged, resolved).limit
    const spent = lg.turnTokens(input.transcript_path, input.prompt_id, merged.maxReadBytes)
    a = lg.assessTurn({ ...turn, outputTokens: spent.tokens }, merged, limit)
    if (!a.stuck) { writeState(key, st); return null }
    writeState(key, { ...st, nudged: true })
    return eventContext(ev, lg.nudgeText(a))
  }

  if (ev === 'Stop') {
    const root = projectRootOf(input.cwd)
    if (!root || !input.transcript_path) return null
    const merged = lg.withDefaults(cfg)
    const spent = lg.turnTokens(input.transcript_path, input.prompt_id, merged.turnReadBudgetBytes)
    const now = Number.isFinite(o.now) ? o.now : Date.now()
    if (spent.complete && spent.tokens > 0) lg.addLiveSample(root, { promptId: input.prompt_id, sessionId: sid, tokens: spent.tokens, endedAt: now }, merged)
    try {
      lg.seedStep({ root, transcriptDir: path.dirname(String(input.transcript_path || '')), currentTranscript: input.transcript_path }, merged)
    } catch { /* seeding is best effort */ }
    try {
      lg.resolveReports(root, merged) // M8: mark turns that a shipped test-feature / kevin report was written in
    } catch { /* best effort */ }
    return null
  }
  return null
}

if (isMain(import.meta.url)) runHook(input => evaluate(input))
