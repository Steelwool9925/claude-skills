// Tests for hook #17 (loop-guard): turn folding, one redirect per turn, silence rules, Stop sampling, fail-open.
import { test } from '../../map-codebase/harness.mjs'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import * as LG from '../lib/loop-guard.mjs'
import { evaluate, fold } from './loop-guard.mjs'
import { loadConfig } from './lib.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const HOOK = path.join(HERE, 'loop-guard.mjs')
const tmp = p => fs.mkdtempSync(path.join(os.tmpdir(), p))
const jl = (...entries) => entries.map(e => JSON.stringify(e)).join('\n') + '\n'
const user = promptId => ({ type: 'user', promptId })
const asst = (id, out) => ({ type: 'assistant', message: { id, model: 'm', usage: { output_tokens: out } } })

/** Runs fn with an isolated hook state dir (restored afterwards). */
function withState (fn) {
  const prev = process.env.CLAUDE_HOOKS_STATE_DIR
  process.env.CLAUDE_HOOKS_STATE_DIR = tmp('lg-state-')
  try { return fn(process.env.CLAUDE_HOOKS_STATE_DIR) } finally {
    if (prev === undefined) delete process.env.CLAUDE_HOOKS_STATE_DIR
    else process.env.CLAUDE_HOOKS_STATE_DIR = prev
  }
}

const base = (extra = {}) => ({ session_id: 'sess-1', prompt_id: 'p1', cwd: os.tmpdir(), transcript_path: path.join(os.tmpdir(), 'nope', 'sess-1.jsonl'), ...extra })
const open = (extra = {}) => ({ ...base(extra), hook_event_name: 'UserPromptSubmit', prompt: 'do it' })
const edit = (file, extra = {}) => ({ ...base(extra), hook_event_name: 'PostToolUse', tool_name: 'Edit', tool_input: { file_path: file } })
const bash = (extra = {}) => ({ ...base(extra), hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: { command: 'ls' }, tool_response: { stdout: '', stderr: '' } })
const fail = (error, extra = {}) => ({ ...base(extra), hook_event_name: 'PostToolUseFailure', tool_name: 'Bash', tool_input: { command: 'npm test' }, error, is_interrupt: false })
const never = () => false

/** Drives a stuck turn: one plain call, 4 edits to one file, 3 identical failures = 8 calls; the last failure completes the pattern. */
function stuckTurn (o) {
  const outs = [evaluate(open(), o), evaluate(bash(), o)]
  for (let i = 0; i < 4; i++) outs.push(evaluate(edit('C:\\proj\\a.js'), o))
  for (let i = 0; i < 3; i++) outs.push(evaluate(fail(`Error: boom at line ${i + 10} (token=SECRET-${i})`), o))
  return outs
}

// ------------------------------------------------------------------ config

test('loop-guard hook: config defaults enabled and the shipped config carries the tunables', () => {
  assert.equal(loadConfig(path.join(os.tmpdir(), 'no-such-config.json')).loopGuard.enabled, true)
  const cfg = loadConfig().loopGuard
  assert.equal(cfg.enabled, true)
  assert.equal(cfg.minToolCalls, LG.LOOP_DEFAULTS.minToolCalls)
  assert.equal(cfg.churnEdits, LG.LOOP_DEFAULTS.churnEdits)
  assert.equal(cfg.defaultEnvelopeTokens, LG.LOOP_DEFAULTS.defaultEnvelopeTokens)
})

// ------------------------------------------------------------------ folding

test('loop-guard hook: fold counts edits per file and failures per signature, skips interrupts', () => {
  const s0 = { promptId: 'p', toolCalls: 0, edits: {}, noise: 0, sigs: {}, nudged: false }
  let s = fold(s0, edit('C:\\a.js'), LG)
  s = fold(s, edit('c:/A.js'), LG)
  assert.deepEqual(Object.values(s.edits), [2])
  s = fold(s, fail('Error at /x/y/z.js:5:1'), LG)
  s = fold(s, fail('Error at /q/r/s.js:99:2'), LG)
  assert.equal(s.noise, 2)
  assert.deepEqual(Object.values(s.sigs), [2])
  const interrupted = fold(s, { ...fail('stopped'), is_interrupt: true }, LG)
  assert.equal(interrupted.noise, 2)
  assert.equal(interrupted.toolCalls, s.toolCalls)
  assert.deepEqual(s0.edits, {}) // pure
})

// ------------------------------------------------------------------ redirect

test('loop-guard hook: a churn + noise + repetition turn gets exactly one redirect, echoing the event', () => withState(() => {
  const outs = stuckTurn({ thr: never })
  const hits = outs.map((o, i) => [i, o]).filter(([, o]) => o)
  assert.equal(hits.length, 1)
  const out = hits[0][1]
  assert.equal(out.hookSpecificOutput.hookEventName, 'PostToolUseFailure') // fires on the call that completed the pattern
  assert.match(out.hookSpecificOutput.additionalContext, /^LOOP GUARD: this turn looks stuck \(4 edits to one file, 3 failed tool calls, the same failure 3 times\)/)
  assert.equal(out.decision, undefined) // never blocks
  assert.equal(evaluate(bash(), { thr: never }), null) // later calls in the same turn stay quiet
}))

test('loop-guard hook: the redirect carries counts only and no error text reaches the state file', () => withState(dir => {
  const out = stuckTurn({ thr: never }).find(Boolean)
  assert.ok(!/SECRET|boom|a\.js|proj/.test(JSON.stringify(out)))
  for (const f of fs.readdirSync(dir)) {
    const body = fs.readFileSync(path.join(dir, f), 'utf8')
    assert.ok(!/SECRET|boom|a\.js|proj/.test(body), `${f} leaked error text or a path`)
  }
}))

test('loop-guard hook: a new turn (new prompt) starts clean and can be redirected again', () => withState(() => {
  assert.ok(stuckTurn({ thr: never }).some(Boolean))
  const second = []
  const o = { thr: never }
  second.push(evaluate(open({ prompt_id: 'p2' }), o), evaluate(bash({ prompt_id: 'p2' }), o))
  for (let i = 0; i < 4; i++) second.push(evaluate(edit('C:\\proj\\a.js', { prompt_id: 'p2' }), o))
  for (let i = 0; i < 3; i++) second.push(evaluate(fail('Error: boom', { prompt_id: 'p2' }), o))
  assert.equal(second.filter(Boolean).length, 1)
}))

test('loop-guard hook: a prompt id change without UserPromptSubmit resets the counters', () => withState(() => {
  const o = { thr: never }
  for (let i = 0; i < 6; i++) evaluate(edit('C:\\a.js'), o)
  // different turn, no open event seen: counts must not carry over
  const outs = []
  for (let i = 0; i < 3; i++) outs.push(evaluate(fail('Error: boom', { prompt_id: 'p9' }), o))
  assert.ok(outs.every(x => x === null))
}))

test('loop-guard hook: silent below minToolCalls, with the hook disabled, and past the handoff threshold', () => withState(() => {
  const o = { thr: never }
  evaluate(open(), o)
  const small = [edit('C:\\a.js'), edit('C:\\a.js'), edit('C:\\a.js'), edit('C:\\a.js'), fail('x'), fail('x'), fail('x')].map(i => evaluate(i, o))
  assert.ok(small.every(x => x === null)) // 7 calls: below the minimum
  withState(() => assert.ok(stuckTurn({ thr: never, cfg: { enabled: false } }).every(x => x === null)))
  withState(() => assert.ok(stuckTurn({ thr: () => true }).every(x => x === null)))
}))

test('loop-guard hook: an interrupted call is not a failure', () => withState(() => {
  const o = { thr: never }
  evaluate(open(), o)
  const outs = []
  for (let i = 0; i < 4; i++) outs.push(evaluate(edit('C:\\a.js'), o))
  for (let i = 0; i < 3; i++) outs.push(evaluate({ ...fail('Error: boom'), is_interrupt: true }, o))
  for (let i = 0; i < 4; i++) outs.push(evaluate(bash(), o)) // 8 counted calls; if interrupts counted, noise 3 + repeat 3 + churn 4 would fire
  assert.ok(outs.every(x => x === null))
}))

// ------------------------------------------------------------------ backstop and transcript reads

function transcript (outputTokens) {
  const f = path.join(tmp('lg-tr-'), 'sess-1.jsonl')
  fs.writeFileSync(f, jl(user('p0'), asst('old', 5), user('p1'), asst('m1', outputTokens)))
  return f
}

test('loop-guard hook: the backstop needs a signal AND a turn past the envelope', () => withState(() => {
  const o = { thr: never }
  const run = file => {
    evaluate(open({ transcript_path: file }), o)
    const outs = []
    for (let i = 0; i < 5; i++) outs.push(evaluate(bash({ transcript_path: file }), o))
    for (let i = 0; i < 3; i++) outs.push(evaluate(fail(`Error: different ${'x'.repeat(i * 7)}`, { transcript_path: file }), o)) // noise only
    return outs.filter(Boolean)
  }
  const big = run(transcript(70000)) // default envelope 40000 x 1.5 = 60000
  assert.equal(big.length, 1)
  assert.match(big[0].hookSpecificOutput.additionalContext, /well past the usual output/)
  assert.deepEqual(withState(() => run(transcript(100))), []) // signal but a small turn
}))

test('loop-guard hook: an unreadable envelope does not silence the redirect and is never overwritten', () => withState(() => {
  const root = project()
  const dir = LG.ensureLearned(root)
  const env = path.join(dir, 'loop-envelope.json')
  fs.mkdirSync(env) // exists, cannot be read
  const o = { thr: never }
  const file = transcript(70000)
  const extra = { cwd: root, transcript_path: file }
  evaluate(open(extra), o)
  const outs = []
  for (let i = 0; i < 5; i++) outs.push(evaluate(bash(extra), o))
  for (let i = 0; i < 3; i++) outs.push(evaluate(fail(`Error: different ${'x'.repeat(i * 7)}`, extra), o))
  assert.equal(outs.filter(Boolean).length, 1) // falls back to the default envelope for this read-only check
  assert.throws(() => evaluate(stop(root, file), o), e => e.code === 'ESTATEUNREADABLE') // the writer refuses; runHook fails open
  assert.ok(fs.statSync(env).isDirectory())
}))

test('loop-guard hook: tokens alone never fire (no signal, transcript is not even read)', () => withState(() => {
  let reads = 0
  const lg = { ...LG, turnTokens: (...a) => { reads++; return LG.turnTokens(...a) } }
  const file = transcript(900000)
  evaluate(open({ transcript_path: file }), { thr: never, lg })
  for (let i = 0; i < 12; i++) assert.equal(evaluate(bash({ transcript_path: file }), { thr: never, lg }), null)
  assert.equal(reads, 0)
}))

// ------------------------------------------------------------------ Stop

function project () {
  const root = tmp('lg-proj-')
  fs.mkdirSync(path.join(root, '.git'))
  return root
}
const stop = (root, file, extra = {}) => ({ ...base({ cwd: root, transcript_path: file, ...extra }), hook_event_name: 'Stop', stop_hook_active: false })

test('loop-guard hook: Stop records one envelope sample per turn and prints nothing', () => withState(() => {
  const root = project()
  const file = transcript(321)
  assert.equal(evaluate(stop(root, file), { thr: never }), null)
  assert.equal(evaluate(stop(root, file), { thr: never }), null) // Stop can fire twice
  const env = LG.loadEnvelope(root)
  assert.deepEqual(env.samples, [321])
  assert.deepEqual(env.liveSessions, ['sess-1'])
  assert.match(fs.readFileSync(path.join(root, '.git', 'info', 'exclude'), 'utf8'), /\.claude\/learned\//)
}))

test('loop-guard hook: Stop records no sample for a turn that does not fit the read budget', () => withState(() => {
  const root = project()
  const lines = [user('p0'), asst('old', 5), user('p1')]
  for (let i = 0; i < 60; i++) lines.push(asst(`m${i}`, 10), user('p1'))
  const file = path.join(tmp('lg-tr-'), 'sess-1.jsonl')
  fs.writeFileSync(file, jl(...lines))
  evaluate(stop(root, file), { thr: never, cfg: { enabled: true, turnReadBudgetBytes: 600 } })
  assert.deepEqual(LG.loadEnvelope(root).samples, [])
  evaluate(stop(root, file), { thr: never }) // the default budget covers it
  assert.deepEqual(LG.loadEnvelope(root).samples, [600])
}))

test('loop-guard hook: Stop seeds from past sessions and skips the current one', () => withState(() => {
  const root = project()
  const dir = tmp('lg-hist-')
  const old = path.join(dir, 'old.jsonl')
  fs.writeFileSync(old, jl(user('a'), asst('m1', 11), user('b'), asst('m2', 22)))
  const t = (Date.now() - 2 * 24 * 3600 * 1000) / 1000
  fs.utimesSync(old, t, t)
  const current = path.join(dir, 'sess-1.jsonl')
  fs.writeFileSync(current, jl(user('p1'), asst('m1', 40)))
  evaluate(stop(root, current), { thr: never })
  assert.deepEqual(LG.loadEnvelope(root).samples.sort((a, b) => a - b), [11, 22, 40])
}))

test('loop-guard hook: Stop is silent past the threshold, outside a git repo, and without a transcript', () => withState(() => {
  const root = project()
  const file = transcript(50)
  assert.equal(evaluate(stop(root, file), { thr: () => true }), null)
  assert.deepEqual(LG.loadEnvelope(root).samples, [])
  const bare = tmp('lg-bare-')
  assert.equal(evaluate(stop(bare, file), { thr: never }), null)
  assert.deepEqual(fs.readdirSync(bare), [])
  assert.equal(evaluate({ ...stop(root, file), transcript_path: undefined }, { thr: never }), null)
  assert.deepEqual(LG.loadEnvelope(root).samples, [])
}))

test('loop-guard hook: garbage input and unknown events return null', () => withState(() => {
  for (const x of [null, undefined, 'x', 5, {}, { hook_event_name: 'Nope', session_id: 's' }, { hook_event_name: 'PostToolUse' }]) assert.equal(evaluate(x, { thr: never }), null)
}))

// ------------------------------------------------------------------ process

test('loop-guard hook: as a process it fails open (garbage stdin, exit 0, no output)', () => {
  for (const input of ['not json', '', '[1]', '{"hook_event_name":"Stop"}']) {
    const r = spawnSync(process.execPath, [HOOK], { input, encoding: 'utf8', timeout: 10000, windowsHide: true, cwd: os.tmpdir() })
    assert.equal(r.status, 0)
    assert.equal(r.stdout, '')
  }
})

test('loop-guard hook: as a process a stuck turn prints one redirect', () => {
  const state = tmp('lg-state-')
  const env = { ...process.env, CLAUDE_HOOKS_STATE_DIR: state, CLAUDE_HANDOFF_FLAG_DIR: tmp('lg-flags-') }
  const send = i => spawnSync(process.execPath, [HOOK], { input: JSON.stringify(i), encoding: 'utf8', timeout: 10000, windowsHide: true, cwd: os.tmpdir(), env })
  send(open())
  const printed = []
  for (const i of [bash(), edit('C:\\a.js'), edit('C:\\a.js'), edit('C:\\a.js'), edit('C:\\a.js'), fail('Error: boom'), fail('Error: boom'), fail('Error: boom')]) {
    const r = send(i)
    assert.equal(r.status, 0)
    if (r.stdout) printed.push(JSON.parse(r.stdout))
  }
  assert.equal(printed.length, 1)
  assert.match(printed[0].hookSpecificOutput.additionalContext, /^LOOP GUARD/)
})

// ------------------------------------------------------------------ M8: report-grounded envelope

const SHIP = '# Test Report — X\n\n## Verdict\nship\n\n## Critical Failures\nNone.\n\n## Coverage\nok\n'

function writeEnvelope (root, env) {
  fs.writeFileSync(path.join(LG.ensureLearned(root), 'loop-envelope.json'), JSON.stringify(env))
}
const turn = (id, tokens) => ({ id, tokens, endedAt: 1000 })

/** Runs the usual noise-only turn (signal, no churn) with a 70000-token transcript and returns the redirects. */
function noisyTurn (root, o) {
  const extra = { cwd: root, transcript_path: transcript(70000) }
  evaluate(open(extra), o)
  const outs = []
  for (let i = 0; i < 5; i++) outs.push(evaluate(bash(extra), o))
  for (let i = 0; i < 3; i++) outs.push(evaluate(fail(`Error: different ${'x'.repeat(i * 7)}`, extra), o))
  return outs.filter(Boolean)
}

test('loop-guard hook M8: turns that ended in a shipped report relax the backstop, with no report opened', () => withState(() => {
  const small = { samples: [1000, 1000, 1000, 1000, 1000], livePrompts: [], liveSessions: [] }
  const calls = []
  const lg = {}
  for (const k of Object.keys(LG)) lg[k] = LG[k]
  for (const k of ['listReports', 'readReportOutcomes', 'resolveReports']) lg[k] = (...a) => { calls.push(k); return LG[k](...a) }

  const plain = project()
  writeEnvelope(plain, small) // limit 1000 x 1.5 = 1500: a 70000-token noisy turn is past it
  assert.equal(noisyTurn(plain, { thr: never, lg }).length, 1)

  const grounded = project()
  writeEnvelope(grounded, { ...small, turns: [turn('a', 60000), turn('b', 80000), turn('c', 90000)], resolvedIds: ['a', 'b', 'c'] })
  fs.mkdirSync(path.join(grounded, '.claude', 'reports'), { recursive: true })
  fs.writeFileSync(path.join(grounded, '.claude', 'reports', 'TEST_REPORT_x.md'), SHIP)
  assert.deepEqual(noisyTurn(grounded, { thr: never, lg }), []) // limit 90000 x 1.5 = 135000
  assert.deepEqual(calls, []) // the nudge path reads the saved envelope only
}))

test('loop-guard hook M8: fewer than minResolved resolved turns change nothing', () => withState(() => {
  const root = project()
  writeEnvelope(root, { samples: [1000, 1000, 1000, 1000, 1000], livePrompts: [], liveSessions: [], turns: [turn('a', 90000), turn('b', 90000)], resolvedIds: ['a', 'b'] })
  assert.equal(noisyTurn(root, { thr: never }).length, 1)
}))

test('loop-guard hook M8: Stop records when the turn ended and marks the turn a shipped report was written in', () => withState(() => {
  const root = project()
  const now = 50000 * 1000
  const dir = path.join(root, '.claude', 'reports')
  fs.mkdirSync(dir, { recursive: true })
  const f = path.join(dir, 'TEST_REPORT_x.md')
  fs.writeFileSync(f, SHIP)
  fs.utimesSync(f, (now - 120000) / 1000, (now - 120000) / 1000) // written two minutes before the turn ended
  const file = transcript(321)
  assert.equal(evaluate(stop(root, file), { thr: never, now }), null)
  const env = LG.loadEnvelope(root)
  assert.deepEqual(env.turns, [{ id: 'p1', tokens: 321, endedAt: now }])
  assert.deepEqual(env.resolvedIds, ['p1'])
  assert.equal(evaluate(stop(root, file), { thr: never, now }), null) // Stop twice: still one turn, one mark
  assert.deepEqual(LG.loadEnvelope(root).resolvedIds, ['p1'])
  assert.equal(fs.readFileSync(f, 'utf8'), SHIP) // the report is only read
}))

test('loop-guard hook M8: a report outside the match window, or an unshipped one, marks nothing', () => withState(() => {
  const now = 50000 * 1000
  for (const [text, ageMs] of [[SHIP, 3600000], [SHIP.replace('ship', 'no-ship'), 60000]]) {
    const root = project()
    const dir = path.join(root, '.claude', 'reports')
    fs.mkdirSync(dir, { recursive: true })
    const f = path.join(dir, 'TEST_REPORT_x.md')
    fs.writeFileSync(f, text)
    fs.utimesSync(f, (now - ageMs) / 1000, (now - ageMs) / 1000)
    evaluate(stop(root, transcript(321)), { thr: never, now })
    assert.deepEqual(LG.loadEnvelope(root).resolvedIds, [])
  }
}))

test('loop-guard hook M8: a failing report step never stops the sample being recorded or the hook failing open', () => withState(() => {
  const root = project()
  const lg = {}
  for (const k of Object.keys(LG)) lg[k] = LG[k]
  lg.resolveReports = () => { throw new Error('boom') }
  assert.equal(evaluate(stop(root, transcript(321)), { thr: never, lg, now: 1000 }), null)
  assert.deepEqual(LG.loadEnvelope(root).samples, [321])
}))
