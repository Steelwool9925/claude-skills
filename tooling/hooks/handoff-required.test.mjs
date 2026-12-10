// Tests for handoff-required (#15): the non-negotiable handoff gate.
import { test } from '../../map-codebase/harness.mjs'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { evaluate as evaluateRaw, assess, isMutation, projectRoot, message, mainWriteViolation, thresholdHit } from './handoff-required.mjs'
import { loadConfig, readState } from './lib.mjs'

process.env.CLAUDE_HOOKS_STATE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'hook-state-req-'))
delete process.env.CLAUDE_HANDOFF_SKIP
const cfg = loadConfig().handoff
// The hook only acts once the ~200k threshold flag is set. Tests default to "threshold hit"; override per call or flip thrOn.
let thrOn = true
const evaluate = (input, now, fsx, c, thr = () => thrOn) => evaluateRaw(input, now, fsx, c, thr)
let n = 0
const sid = () => `req-session-${++n}`
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hook-req-proj-'))
fs.mkdirSync(path.join(root, '.git'))
const dir = path.join(root, '.claude', 'handoff')
fs.mkdirSync(dir, { recursive: true })

const GOOD = '# Handoff\n## Pacing rule\nx\n## 1. Task and goal\nx\n## 2. Key decisions\nx\n## 3. Files touched\nx\n## 4. Exact next steps\nx\n'
const T0 = new Date(2026, 11, 8, 10, 0, 0)
const at = (min, sec = 0) => new Date(T0.getTime() + min * 60000 + sec * 1000)
const stamp = (f, d) => fs.utimesSync(f, d, d)
const write = (name, text, d) => { const f = path.join(dir, name); fs.writeFileSync(f, text); stamp(f, d); return f }
const clean = () => { for (const f of fs.readdirSync(dir)) fs.rmSync(path.join(dir, f)) }
const ev = (id, name, extra = {}) => ({ session_id: id, hook_event_name: name, cwd: root, ...extra })
// A Stop with a valid handoff at the threshold: the FIRST one blocks once with the exact clear line, then it is silent.
const validStop = (id, now) => {
  const r = evaluate(ev(id, 'Stop'), now)
  assert.equal(r.decision, 'block')
  assert.match(r.reason, /Reply to the user with exactly this line and nothing else: Run \/clear\./)
  assert.equal(evaluate(ev(id, 'Stop'), now), null) // one-shot: never again
}

test('required: assess flags a missing handoff, stale mtime, missing sections and a missing ledger row', () => {
  clean()
  const none = assess({ root, baseline: T0.getTime(), sections: cfg.sections })
  assert.equal(none.ok, false)
  assert.match(none.problems[0], /no handoff file/)
  write('p.md', GOOD, at(-5))
  const stale = assess({ root, baseline: T0.getTime(), sections: cfg.sections })
  assert.ok(stale.problems.some(p => /not updated since/.test(p)))
  write('p.md', '# Handoff\n## Task and goal\nonly\n', at(1))
  const thin = assess({ root, baseline: T0.getTime(), sections: cfg.sections })
  assert.match(thin.problems.join('|'), /no heading for: pacing rule, key decisions, files touched, next steps/)
  assert.ok(thin.problems.some(p => /LEDGER\.md has no row/.test(p)))
})

test('required: a fresh, complete handoff with a ledger row after it is valid', () => {
  clean()
  write('p.md', GOOD, at(1))
  write('LEDGER.md', '| Date/time | File | Action | Summary |\n| x | p.md | Updated | s |\n', at(1, 5))
  assert.equal(assess({ root, baseline: T0.getTime(), sections: cfg.sections }).ok, true)
  write('LEDGER.md', '| x | other.md | Updated | s |\n', at(1, 5))
  assert.equal(assess({ root, baseline: T0.getTime(), sections: cfg.sections }).ok, false) // names the wrong file
  write('LEDGER.md', '| x | p.md | Updated | s |\n', at(-10))
  assert.equal(assess({ root, baseline: T0.getTime(), sections: cfg.sections }).ok, false) // row older than the handoff
})

test('required: LEDGER.md alone never counts as the handoff', () => {
  clean()
  write('LEDGER.md', '| x | p.md |\n', at(2))
  assert.match(assess({ root, baseline: 0, sections: cfg.sections }).problems[0], /no handoff file/)
})

test('required: Stop blocks until valid, every time, even in a read-only session', () => {
  clean()
  const id = sid()
  evaluate(ev(id, 'SessionStart'), at(0))
  const first = evaluate(ev(id, 'Stop'), at(1))
  assert.equal(first.decision, 'block')
  assert.match(first.reason, /HANDOFF REQUIRED/)
  assert.match(first.reason, /Pacing/i)
  assert.match(first.reason, /\| p?[^|]*\.md \| Created \|/)
  assert.match(first.reason, /Haiku subagent/) // the handoff is a Haiku subagent's job
  assert.match(first.reason, /model "haiku"/)
  assert.match(first.reason, /\/model haiku/) // fallback: user switches the model
  assert.equal(evaluate(ev(id, 'Stop'), at(1, 30)).decision, 'block') // still blocked: not "once"
  write('p.md', GOOD, at(2))
  assert.equal(evaluate(ev(id, 'Stop'), at(2, 10)).decision, 'block') // handoff ok, ledger row missing
  write('LEDGER.md', '| t | p.md | Created | s |\n', at(2, 20))
  validStop(id, at(2, 30))
})

test('required: an edit after the handoff makes it stale; handoff-folder writes do not', () => {
  clean()
  const id = sid()
  evaluate(ev(id, 'SessionStart'), at(0))
  write('p.md', GOOD, at(1))
  write('LEDGER.md', '| t | p.md | Created | s |\n', at(1, 5))
  validStop(id, at(1, 10))
  evaluate(ev(id, 'PostToolUse', { tool_name: 'Edit', tool_input: { file_path: path.join(root, 'src.js') } }), at(3))
  assert.equal(evaluate(ev(id, 'Stop'), at(3, 5)).decision, 'block')
  write('p.md', GOOD, at(4))
  write('LEDGER.md', '| t | p.md | Created | s |\n| t2 | p.md | Updated | s |\n', at(4, 3))
  evaluate(ev(id, 'PostToolUse', { tool_name: 'Write', tool_input: { file_path: path.join(dir, 'p.md') } }), at(4, 1))
  evaluate(ev(id, 'PostToolUse', { tool_name: 'Edit', tool_input: { file_path: path.join(dir, 'LEDGER.md') } }), at(4, 4))
  validStop(id, at(4, 10)) // the stale block in between re-armed the announcement
})

test('required: mutating shell commands count as edits; reads, redirects to /dev/null and handoff writes do not', () => {
  const sh = command => isMutation({ tool_name: 'Bash', tool_input: { command } })
  assert.equal(sh('git commit -m x'), true)
  assert.equal(sh('rm -rf build'), true)
  assert.equal(sh('echo hi > out.txt'), true)
  assert.equal(sh('sed -i s/a/b/ f'), true)
  assert.equal(sh('git status'), false)
  assert.equal(sh('ls -la 2>/dev/null'), false)
  assert.equal(sh('node build.js 2>&1'), false)
  assert.equal(sh('cat > .claude/handoff/p.md <<EOF'), false)
  // quoted text and heredoc bodies are not commands or redirects (false positives seen live)
  assert.equal(sh('for f in a b; do echo "=== $f (repo < > installed)"; diff <(tr -d x <a) <(tr -d x <b); done'), false)
  assert.equal(sh('echo "rm -rf x; git commit"'), false)
  assert.equal(sh("grep 'a > b' file"), false)
  assert.equal(sh('cat <<EOF\nrm -rf x\nfoo > bar\nit\'s "quoted\nEOF'), false)
  assert.equal(sh('echo "hi" > out.txt'), true)
  assert.equal(sh('git commit -q -m "feat: x"'), true)
  assert.equal(sh('cat > f.txt <<EOF\nbody\nEOF'), true)
  assert.equal(isMutation({ tool_name: 'Read', tool_input: { file_path: 'a' } }), false)
  assert.equal(isMutation({ tool_name: 'Write', tool_input: { file_path: path.join(dir, 'p.md') } }), false)
})

test('required: /clear is refused while the handoff is invalid, once there has been work', () => {
  clean()
  const id = sid()
  evaluate(ev(id, 'SessionStart'), at(0))
  assert.equal(evaluate(ev(id, 'UserPromptSubmit', { prompt: '/clear' }), at(0, 5)), null) // nothing happened yet
  evaluate(ev(id, 'UserPromptSubmit', { prompt: 'do the thing' }), at(1))
  const refused = evaluate(ev(id, 'UserPromptSubmit', { prompt: '/clear' }), at(2))
  assert.equal(refused.decision, 'block')
  assert.match(refused.reason, /\/clear refused/)
  assert.equal(evaluate(ev(id, 'UserPromptSubmit', { prompt: '<command-name>/clear</command-name>' }), at(2, 5)).decision, 'block')
  write('p.md', GOOD, at(3))
  write('LEDGER.md', '| t | p.md | Created | s |\n', at(3, 2))
  assert.equal(evaluate(ev(id, 'UserPromptSubmit', { prompt: '/clear' }), at(3, 5)), null)
})

test('required: failsafe stops blocking after maxBlocks in one turn; a new prompt re-arms it', () => {
  clean()
  const id = sid()
  const small = { ...cfg, maxBlocks: 3 }
  evaluate(ev(id, 'SessionStart'), at(0), undefined, small)
  for (let i = 0; i < 3; i++) assert.equal(evaluate(ev(id, 'Stop'), at(1, i), undefined, small).decision, 'block')
  const out = evaluate(ev(id, 'Stop'), at(1, 10), undefined, small)
  assert.equal(out.decision, undefined)
  assert.match(out.systemMessage, /failsafe/)
  evaluate(ev(id, 'UserPromptSubmit', { prompt: 'again' }), at(2), undefined, small)
  assert.equal(evaluate(ev(id, 'Stop'), at(2, 5), undefined, small).decision, 'block')
})

test('required: escape hatches, home dir and garbage input all fail open', () => {
  clean()
  const id = sid()
  assert.equal(evaluate(ev(id, 'Stop'), at(1), undefined, { ...cfg, enforce: false }), null)
  process.env.CLAUDE_HANDOFF_SKIP = '1'
  assert.equal(evaluate(ev(id, 'Stop'), at(1)), null)
  delete process.env.CLAUDE_HANDOFF_SKIP
  assert.equal(evaluate({ session_id: id, hook_event_name: 'Stop', cwd: os.homedir() }, at(1)), null)
  assert.equal(projectRoot(os.homedir()), null)
  assert.equal(evaluate(null), null)
  assert.equal(evaluate({ hook_event_name: 'Bogus' }), null)
})

test('required: the handoff target is the project folder, found from a subfolder', () => {
  clean()
  const sub = path.join(root, 'a', 'b')
  fs.mkdirSync(sub, { recursive: true })
  assert.equal(path.resolve(projectRoot(sub)), path.resolve(root))
  const a = assess({ root, baseline: 0, sections: cfg.sections })
  assert.match(message(a), /\.claude\/handoff\//)
  assert.match(message(a), /never ~\/\.claude\/handoff/)
})

test('required: only a Haiku subagent may write the handoff; the main session is denied', () => {
  const hf = path.join(dir, 'p.md').split(path.sep).join('/')
  const pre = (id, extra, agent) => ev(id, 'PreToolUse', { ...extra, ...(agent ? { agent_id: 'a1', agent_type: 'general-purpose' } : {}) })
  const edit = { tool_name: 'Edit', tool_input: { file_path: hf } }
  const id = sid()
  const denied = evaluate(pre(id, edit), at(1))
  assert.equal(denied.hookSpecificOutput.permissionDecision, 'deny')
  assert.match(denied.hookSpecificOutput.permissionDecisionReason, /Haiku subagent/)
  assert.equal(evaluate(pre(id, edit, true), at(1)), null) // a subagent call carries agent_id
  assert.equal(evaluate(pre(id, { tool_name: 'Write', tool_input: { file_path: hf.replace('p.md', 'LEDGER.md') } }), at(1)).hookSpecificOutput.permissionDecision, 'deny')
  assert.ok(mainWriteViolation({ tool_name: 'Bash', tool_input: { command: 'echo x >> .claude/handoff/LEDGER.md' } }))
  assert.equal(mainWriteViolation({ tool_name: 'Bash', tool_input: { command: 'ls -l .claude/handoff && tail -2 .claude/handoff/LEDGER.md' } }), null) // reads are fine
  assert.equal(mainWriteViolation({ tool_name: 'Bash', tool_input: { command: 'cd "x/.claude/handoff" && ls' } }), null)
  assert.equal(mainWriteViolation({ tool_name: 'Edit', tool_input: { file_path: path.join(root, 'src.js') } }), null) // other files unaffected
  assert.equal(evaluate(pre(id, edit), at(1), undefined, { ...cfg, mainWrite: true }), null) // user escape
})

test('required: describe() keeps whitespace readable (regression: /s+/ ate the letter s)', () => {
  const id = sid()
  evaluate(ev(id, 'SessionStart'), at(0))
  evaluate(ev(id, 'PostToolUse', { tool_name: 'Bash', tool_input: { command: 'cp   src/a.js  dist/a.js' } }), at(1))
  const r = evaluate(ev(id, 'Stop'), at(2)).reason
  assert.ok(r.includes('cp src/a.js dist/a.js'))
})

test('required: Stop stays silent while a subagent runs (no block spam), then validates when it stops', () => {
  clean()
  const id = sid()
  evaluate(ev(id, 'SessionStart'), at(0))
  evaluate(ev(id, 'SubagentStart', { agent_id: 'h1', agent_type: 'general-purpose' }), at(1))
  for (let i = 0; i < 5; i++) assert.equal(evaluate(ev(id, 'Stop'), at(1, 5 + i * 5)), null) // five Stops while it runs: silent
  assert.equal(readState(id).blocks || 0, 0) // and none counted toward the failsafe
  evaluate(ev(id, 'SubagentStop', { agent_id: 'h1' }), at(2))
  assert.equal(evaluate(ev(id, 'Stop'), at(2, 5)).decision, 'block') // done but handoff still invalid: block again
  write('p.md', GOOD, at(3))
  write('LEDGER.md', '| t | p.md | Created | s |\n', at(3, 5))
  validStop(id, at(3, 10)) // valid: finished
})

test('required: a stuck subagent stops being waited on after agentWaitMs; several agents are tracked separately', () => {
  clean()
  const id = sid()
  evaluate(ev(id, 'SessionStart'), at(0))
  evaluate(ev(id, 'SubagentStart', { agent_id: 'a' }), at(1))
  evaluate(ev(id, 'SubagentStart', { agent_id: 'b' }), at(2))
  evaluate(ev(id, 'SubagentStop', { agent_id: 'a' }), at(3))
  assert.equal(evaluate(ev(id, 'Stop'), at(3, 5)), null) // b still running
  assert.equal(evaluate(ev(id, 'Stop'), at(2 + 4, 59)), null) // 4m59s after b started: still waiting
  assert.equal(evaluate(ev(id, 'Stop'), at(2 + 5, 1)).decision, 'block') // past 5 min: stuck, block resumes
})

test('required: SessionStart clears stale subagents; no waiting when nothing runs', () => {
  clean()
  const id = sid()
  evaluate(ev(id, 'SubagentStart', { agent_id: 'old' }), at(0))
  evaluate(ev(id, 'SessionStart'), at(1))
  assert.equal(evaluate(ev(id, 'Stop'), at(1, 5)).decision, 'block')
})

test('required: a compaction or resume SessionStart keeps the running subagent and the edit baseline', () => {
  for (const source of ['compact', 'resume']) {
    clean()
    const id = sid()
    evaluate(ev(id, 'SessionStart', { source: 'startup' }), at(0))
    evaluate(ev(id, 'PostToolUse', { tool_name: 'Edit', tool_input: { file_path: path.join(root, 'src.js') } }), at(1))
    evaluate(ev(id, 'SubagentStart', { agent_id: 'writer' }), at(2))
    evaluate(ev(id, 'SessionStart', { source }), at(3)) // context compacted while the handoff writer runs
    assert.equal(evaluate(ev(id, 'Stop'), at(3, 10)), null, source) // still waiting for the writer: no block
    evaluate(ev(id, 'SubagentStop', { agent_id: 'writer' }), at(4))
    const r = evaluate(ev(id, 'Stop'), at(4, 10)).reason
    assert.match(r, /Last counted work: Edit/, source) // baseline kept
    assert.doesNotMatch(r, /1970/, source)
  }
  // a real restart still resets everything, and never prints a bogus 1970 edit time
  clean()
  const id = sid()
  evaluate(ev(id, 'PostToolUse', { tool_name: 'Edit', tool_input: { file_path: path.join(root, 'src.js') } }), at(1))
  evaluate(ev(id, 'SessionStart', { source: 'clear' }), at(2))
  assert.doesNotMatch(evaluate(ev(id, 'Stop'), at(2, 10)).reason, /Last counted work/)
})

test('required: the block message keeps /clear out of the subagent; the hook dictates the line once valid', () => {
  const a = { problems: ['x'], dir: '/d', name: 'p.md', existed: true, row: '| r |', sections: ['s'] }
  const hit = message(a)
  assert.match(hit, /context threshold reached/)
  assert.doesNotMatch(hit, /no-subagent rule/)
  assert.match(hit, /ONLY a Haiku subagent/)
  assert.match(hit, /subagent must NOT mention \/clear/)
  assert.match(hit, /the hook itself will tell you the exact line/)
  assert.doesNotMatch(hit, /END its final report/)
  // the refusal text no longer tells anyone to /clear
  clean()
  const id = sid()
  evaluate(ev(id, 'SessionStart'), at(0))
  evaluate(ev(id, 'PostToolUse', { tool_name: 'Edit', tool_input: { file_path: path.join(root, 'src.js') } }), at(1))
  const refused = evaluate(ev(id, 'UserPromptSubmit', { prompt: '/clear' }), at(2))
  assert.doesNotMatch(refused.reason, /then \/clear/)
  assert.match(refused.reason, /Haiku subagent/)
})

test('required: thresholdHit reads the per-session flag; the block message follows it', () => {
  const flagDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hook-flag-'))
  const input = { cwd: root, transcript_path: 'C:/t/sess-abc.jsonl' }
  assert.equal(thresholdHit(input, flagDir), false) // no flag file
  fs.writeFileSync(path.join(flagDir, 'sess-abc.requested'), JSON.stringify({ sessionId: 'other' }))
  assert.equal(thresholdHit(input, flagDir), false) // flag names another session
  fs.writeFileSync(path.join(flagDir, 'sess-abc.requested'), JSON.stringify({ sessionId: 'sess-abc' }))
  assert.equal(thresholdHit(input, flagDir), true)
  assert.equal(thresholdHit({ ...input, cwd: path.join(root, 'sub', 'dir') }, flagDir), true) // keyed by session: a cd changes nothing
  assert.equal(thresholdHit({ cwd: root }, flagDir), false) // no transcript path: cannot tell
  fs.writeFileSync(path.join(flagDir, 'sess-abc.waived'), JSON.stringify({ sessionId: 'sess-abc' }))
  assert.equal(thresholdHit(input, flagDir), false) // user waived the clear: no clear line
  fs.rmSync(path.join(flagDir, 'sess-abc.waived'))
  clean()
  const id = sid()
  process.env.CLAUDE_HANDOFF_FLAG_DIR = flagDir
  try {
    const stop = (ts, tp) => evaluateRaw({ ...ev(id, 'Stop'), transcript_path: tp }, at(ts)) // the real thresholdHit
    evaluate(ev(id, 'SessionStart'), at(0))
    assert.match(stop(1, 'C:/t/sess-abc.jsonl').reason, /HANDOFF REQUIRED \(context threshold reached\)/) // threshold session
    assert.equal(stop(1, 'C:/t/another.jsonl').decision, undefined) // other session, no flag: nothing is demanded (only the one-time hint)
    write('p.md', GOOD, at(2))
    write('LEDGER.md', '| t | p.md | Created | s |\n', at(2, 5))
    const done = stop(2, 'C:/t/sess-abc.jsonl') // valid at the threshold: one block that dictates the clear line
    assert.equal(done.decision, 'block')
    assert.match(done.reason, /exactly this line and nothing else: Run \/clear\./)
    assert.equal(stop(2, 'C:/t/sess-abc.jsonl'), null) // then never again
  } finally { delete process.env.CLAUDE_HANDOFF_FLAG_DIR }
})

test('required: the handoff deny ignores commit-message prose but not real writes (same simple command only)', () => {
  const sh = command => mainWriteViolation({ tool_name: 'Bash', tool_input: { command } })
  const p = '.claude/handoff'
  assert.equal(sh(`git commit -m "note about ${p} folder"`), null) // -m prose
  assert.equal(sh(`git commit -F - <<'EOF'\nmentions ${p}/LEDGER.md\nEOF`), null) // heredoc body
  assert.equal(sh(`git commit -m x && tail -1 ${p}/LEDGER.md`), null) // read-only mention in another command
  assert.equal(sh(`ls ${p}; git add -A`), null)
  assert.ok(sh(`cp x ${p}/y.md`)) // real write
  assert.ok(sh(`echo hi >> ${p}/LEDGER.md`))
  assert.ok(sh(`echo hi > "${p}/a.md"`)) // quoted target still caught
  assert.ok(sh(`cat a | tee ${p}/b.md`))
  assert.ok(sh(`git status && rm ${p}/old.md`)) // chained, second command writes
})

test('required: below the threshold nothing is blocked and /clear is free; at the threshold both apply', () => {
  clean()
  const id = sid()
  thrOn = false
  try {
    evaluate(ev(id, 'SessionStart'), at(0))
    evaluate(ev(id, 'UserPromptSubmit', { prompt: 'do work' }), at(0, 5))
    evaluate(ev(id, 'PostToolUse', { tool_name: 'Edit', tool_input: { file_path: path.join(root, 'src.js') } }), at(1))
    const quiet = evaluate(ev(id, 'Stop'), at(2))
    assert.equal(quiet.decision, undefined) // work done, no handoff, but no threshold: never blocks
    assert.match(quiet.systemMessage, /Type \/handoff/) // ...only the one-time hint
    assert.equal(evaluate(ev(id, 'Stop'), at(2, 1)), null) // hint is once per session
    assert.equal(evaluate(ev(id, 'UserPromptSubmit', { prompt: '/clear' }), at(2, 5)), null) // /clear free
    thrOn = true
    assert.equal(evaluate(ev(id, 'Stop'), at(3)).decision, 'block') // threshold hit: now required
    assert.match(evaluate(ev(id, 'UserPromptSubmit', { prompt: '/clear' }), at(3, 5)).reason, /\/clear refused/)
  } finally { thrOn = true }
})

const GOODLEDGER = f => `| t | ${f} | Created | s |\n`
test('required: /handoff below the threshold arms a one-shot block with no clear line; it disarms when valid', () => {
  clean()
  const id = sid()
  thrOn = false
  try {
    evaluate(ev(id, 'SessionStart'), at(0))
    evaluate(ev(id, 'UserPromptSubmit', { prompt: 'work' }), at(0, 5))
    assert.equal(evaluate(ev(id, 'UserPromptSubmit', { prompt: '/handoff' }), at(1)), null) // arms, never blocks the prompt
    assert.equal(readState(id).manual, true)
    const b = evaluate(ev(id, 'Stop'), at(2))
    assert.equal(b.decision, 'block') // blocks below the threshold
    assert.match(b.reason, /HANDOFF REQUESTED \(manual \/handoff\)/)
    assert.match(b.reason, /ONLY a Haiku subagent/)
    assert.doesNotMatch(b.reason, /END its final report/) // no "Run /clear." line
    assert.match(b.reason, /NOT to say "Run \/clear\."/)
    assert.equal(evaluate(ev(id, 'UserPromptSubmit', { prompt: '/clear' }), at(2, 5)), null) // /clear stays free
    write('p.md', GOOD, at(3))
    write('LEDGER.md', GOODLEDGER('p.md'), at(3, 5))
    assert.equal(evaluate(ev(id, 'Stop'), at(4)), null) // valid: passes, disarms
    assert.equal(readState(id).manual, false)
    evaluate(ev(id, 'PostToolUse', { tool_name: 'Edit', tool_input: { file_path: path.join(root, 'src.js') } }), at(5))
    assert.equal(evaluate(ev(id, 'Stop'), at(6)).decision, undefined) // later edit: one-shot, never demanded again (only the one-time hint)
  } finally { thrOn = true }
})

test('required: /handoff is recognised in both prompt forms and not in look-alikes; threshold plus manual keeps the clear rule', () => {
  clean()
  const armed = prompt => { const id = sid(); evaluate(ev(id, 'SessionStart'), at(0)); evaluate(ev(id, 'UserPromptSubmit', { prompt }), at(1)); return readState(id).manual === true }
  assert.ok(armed('/handoff'))
  assert.ok(armed('  /handoff now please'))
  assert.ok(armed('<command-name>/handoff</command-name>\n<command-message>handoff</command-message>'))
  assert.ok(!armed('/handoff-old'))
  assert.ok(!armed('please write a /handoff'))
  const id = sid() // at the threshold the manual flag does not change the message: the clear rule stays
  evaluate(ev(id, 'SessionStart'), at(0))
  evaluate(ev(id, 'UserPromptSubmit', { prompt: '/handoff' }), at(1))
  assert.match(evaluate(ev(id, 'Stop'), at(2)).reason, /HANDOFF REQUIRED \(context threshold reached\)/)
})
