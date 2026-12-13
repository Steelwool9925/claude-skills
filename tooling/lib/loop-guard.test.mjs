import { test } from '../../map-codebase/harness.mjs'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  LOOP_DEFAULTS, failureSignature, signatureHash, pathKey, assessTurn, nudgeText, percentile, envelopeFrom,
  findGitDir, ensureLearned, loadEnvelope, addLiveSample, turnSamples, turnTokens, seedStep, seed, readJson, writeJsonAtomic, StateUnreadableError,
  parseReport, listReports, readReportOutcomes, targetTurn, resolveReports, resolvedTokens
} from './loop-guard.mjs'

const tmp = p => fs.mkdtempSync(path.join(os.tmpdir(), p))
const repo = () => { const r = tmp('lg-repo-'); fs.mkdirSync(path.join(r, '.git')); return r }
const jl = (...entries) => entries.map(e => JSON.stringify(e)).join('\n') + '\n'
const user = (promptId, extra = {}) => ({ type: 'user', promptId, ...extra })
const asst = (id, out, extra = {}) => ({ type: 'assistant', message: { id, model: 'm', usage: { output_tokens: out } }, ...extra })

// ------------------------------------------------------------------ signatures

test('loop-guard: signature normalises digits, hex, paths, ansi and spacing', () => {
  const a = failureSignature('Bash', 'Error at C:\\Users\\x\\a.js:12:5  code 0xDEADBEEF commit abcdef1234')
  const b = failureSignature('Bash', '\x1b[31mError at /home/u/proj/b.js:99:1 code 0x1f   commit 9999999aaa\x1b[0m')
  assert.equal(a, b)
  assert.ok(a.startsWith('Bash:'))
  assert.notEqual(failureSignature('Bash', 'Error: other'), failureSignature('Bash', 'Error: boom'))
  assert.notEqual(failureSignature('Bash', 'x'), failureSignature('Edit', 'x'))
})

test('loop-guard: signature is bounded and tolerates non-strings', () => {
  assert.ok(failureSignature('Bash', 'a'.repeat(5000)).length <= 'Bash:'.length + 160)
  assert.equal(failureSignature(null, null), 'tool:')
})

test('loop-guard: hashes are short, stable and never equal the raw text', () => {
  const raw = 'secret token abc in error'
  const h = signatureHash(failureSignature('Bash', raw))
  assert.equal(h.length, 10)
  assert.equal(h, signatureHash(failureSignature('Bash', raw)))
  assert.ok(!h.includes('secret'))
  assert.notEqual(h, raw)
  assert.equal(pathKey('C:\\A\\b.js'), pathKey('c:/a/B.js'))
  assert.equal(pathKey('x').length, 10)
})

// ------------------------------------------------------------------ rules

const turn = o => ({ toolCalls: 10, edits: {}, noise: 0, sigs: {}, outputTokens: 0, ...o })

test('loop-guard: stuck needs churn AND noise AND repetition', () => {
  const full = assessTurn(turn({ edits: { f: 4 }, noise: 3, sigs: { h: 3 } }))
  assert.equal(full.stuck, true)
  assert.deepEqual([full.signals.churn, full.signals.noise, full.signals.repetition], [true, true, true])
  for (const t of [
    turn({ edits: { f: 4 }, noise: 3 }),
    turn({ edits: { f: 4 }, sigs: { h: 3 } }),
    turn({ noise: 3, sigs: { h: 3 } }),
    turn({ edits: { f: 3 }, noise: 2, sigs: { h: 2 } })
  ]) assert.equal(assessTurn(t).stuck, false)
})

test('loop-guard: silent below minToolCalls even with every signal', () => {
  const r = assessTurn(turn({ toolCalls: LOOP_DEFAULTS.minToolCalls - 1, edits: { f: 9 }, noise: 9, sigs: { h: 9 }, outputTokens: 1e9 }), {}, 100)
  assert.equal(r.silent, true)
  assert.equal(r.stuck, false)
})

test('loop-guard: backstop fires only together with a signal', () => {
  const big = 40000 * 1.5 + 1
  assert.equal(assessTurn(turn({ outputTokens: 1e9 }), {}, 40000).stuck, false) // tokens alone: never
  assert.equal(assessTurn(turn({ noise: 3, outputTokens: big }), {}, 40000).stuck, true)
  const r = assessTurn(turn({ noise: 3, outputTokens: big }), {}, 40000)
  assert.equal(r.signals.backstop, true)
  assert.equal(assessTurn(turn({ noise: 3, outputTokens: 40000 }), {}, 40000).stuck, false) // under the factor
  assert.equal(assessTurn(turn({ noise: 3, outputTokens: big }), {}, undefined).stuck, false) // no limit
})

test('loop-guard: assessTurn tolerates junk input and honours config overrides', () => {
  assert.equal(assessTurn(null).silent, true)
  assert.equal(assessTurn(turn({ edits: null, sigs: 'x' })).stuck, false)
  assert.equal(assessTurn(turn({ edits: { f: 2 }, noise: 1, sigs: { h: 1 } }), { churnEdits: 2, noiseCount: 1, repeatCount: 1 }).stuck, true)
})

test('loop-guard: nudge carries counts only, never content', () => {
  const a = assessTurn(turn({ edits: { 'C:\\secret\\file.js': 5 }, noise: 4, sigs: { 'Bash:token=abc': 3 }, outputTokens: 1e9 }), {}, 1000)
  const text = nudgeText(a)
  assert.match(text, /5 edits to one file/)
  assert.match(text, /4 failed tool calls/)
  assert.match(text, /3 times/)
  assert.match(text, /well past/)
  assert.ok(!/secret|token=abc|file\.js/.test(text))
  assert.match(nudgeText({ counts: {}, signals: {} }), /repeating work/)
})

// ------------------------------------------------------------------ envelope

test('loop-guard: percentile is nearest-rank and ignores non-numbers', () => {
  assert.equal(percentile([], 90), 0)
  assert.equal(percentile([5], 90), 5)
  assert.equal(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 90), 9)
  assert.equal(percentile([10, 1, NaN, 5, 'x'], 50), 5)
})

test('loop-guard: envelope uses the default under minSamples, history above, and caps samples', () => {
  const d = envelopeFrom([100, 200])
  assert.deepEqual(d, { limit: LOOP_DEFAULTS.defaultEnvelopeTokens, source: 'default', n: 2 })
  const h = envelopeFrom([1, 2, 3, 4, 5, 6, 7, 8, 9, 10])
  assert.equal(h.source, 'history')
  assert.equal(h.limit, 9)
  // only the most recent maxSamples count: 5 old huge values fall out of a window of 5
  const capped = envelopeFrom([1e9, 1e9, 1e9, 1e9, 1e9, 1, 2, 3, 4, 5], { maxSamples: 5, minSamples: 5 })
  assert.equal(capped.limit, 5)
  assert.equal(envelopeFrom([0, -1, 'x', null], {}).source, 'default')
  assert.equal(envelopeFrom(null).source, 'default')
})

// ------------------------------------------------------------------ git exclude

test('loop-guard: ensureLearned writes the exclude entry once and creates the folder', () => {
  const r = repo()
  const dir = ensureLearned(r)
  assert.equal(dir, path.join(r, '.claude', 'learned'))
  assert.ok(fs.statSync(dir).isDirectory())
  ensureLearned(r)
  ensureLearned(r)
  const text = fs.readFileSync(path.join(r, '.git', 'info', 'exclude'), 'utf8')
  assert.equal(text.split('\n').filter(l => l === '.claude/learned/').length, 1)
})

test('loop-guard: ensureLearned keeps existing exclude lines and fixes a missing trailing newline', () => {
  const r = repo()
  fs.mkdirSync(path.join(r, '.git', 'info'))
  fs.writeFileSync(path.join(r, '.git', 'info', 'exclude'), '*.tmp')
  ensureLearned(r)
  assert.equal(fs.readFileSync(path.join(r, '.git', 'info', 'exclude'), 'utf8'), '*.tmp\n.claude/learned/\n')
})

test('loop-guard: worktree .git file puts the exclude entry in the common git dir', () => {
  const main = repo()
  const wtGit = path.join(main, '.git', 'worktrees', 'wt')
  fs.mkdirSync(wtGit, { recursive: true })
  fs.writeFileSync(path.join(wtGit, 'commondir'), '../..\n')
  const wt = tmp('lg-wt-')
  fs.writeFileSync(path.join(wt, '.git'), `gitdir: ${wtGit}\n`)
  const g = findGitDir(wt)
  assert.equal(path.resolve(g.commonDir), path.resolve(main, '.git'))
  const dir = ensureLearned(wt)
  assert.equal(dir, path.join(wt, '.claude', 'learned'))
  assert.match(fs.readFileSync(path.join(main, '.git', 'info', 'exclude'), 'utf8'), /^\.claude\/learned\/$/m)
  assert.ok(!fs.existsSync(path.join(wtGit, 'info', 'exclude')))
})

test('loop-guard: no .git means no writes at all', () => {
  const r = tmp('lg-nogit-')
  assert.equal(findGitDir(r), null)
  assert.equal(ensureLearned(r), null)
  assert.equal(addLiveSample(r, { promptId: 'p', sessionId: 's', tokens: 10 }), false)
  assert.deepEqual(loadEnvelope(r), { samples: [], livePrompts: [], liveSessions: [], turns: [], resolvedIds: [] })
  assert.deepEqual(fs.readdirSync(r), [])
  assert.equal(seedStep({ root: r, transcriptDir: r }).skipped, 'no-git')
  assert.deepEqual(fs.readdirSync(r), [])
})

test('loop-guard: a .git file without a gitdir line is not a repo', () => {
  const r = tmp('lg-badgit-')
  fs.writeFileSync(path.join(r, '.git'), 'nonsense')
  assert.equal(findGitDir(r), null)
})

// ------------------------------------------------------------------ live samples

test('loop-guard: live samples are idempotent per promptId and remember the session', () => {
  const r = repo()
  assert.equal(addLiveSample(r, { promptId: 'p1', sessionId: 's1', tokens: 1234.6 }), true)
  assert.equal(addLiveSample(r, { promptId: 'p1', sessionId: 's1', tokens: 9999 }), false)
  assert.equal(addLiveSample(r, { promptId: 'p2', sessionId: 's1', tokens: 50 }), true)
  assert.equal(addLiveSample(r, { promptId: 'p3', sessionId: 's2', tokens: 0 }), false)
  assert.equal(addLiveSample(r, { sessionId: 's2', tokens: 10 }), false)
  const env = loadEnvelope(r)
  assert.deepEqual(env.samples, [1235, 50])
  assert.deepEqual(env.livePrompts, ['p1', 'p2'])
  assert.deepEqual(env.liveSessions, ['s1', 's2'])
})

test('loop-guard: saved envelope is bounded by maxSamples', () => {
  const r = repo()
  for (let i = 1; i <= 8; i++) addLiveSample(r, { promptId: `p${i}`, sessionId: 's', tokens: i * 10 }, { maxSamples: 5 })
  const env = loadEnvelope(r)
  assert.deepEqual(env.samples, [40, 50, 60, 70, 80])
  assert.equal(env.livePrompts.length, 5)
})

test('loop-guard: a corrupt envelope file reads as empty', () => {
  const r = repo()
  const dir = ensureLearned(r)
  fs.writeFileSync(path.join(dir, 'loop-envelope.json'), '{not json')
  assert.deepEqual(loadEnvelope(r), { samples: [], livePrompts: [], liveSessions: [], turns: [], resolvedIds: [] })
})

// ------------------------------------------------------------------ transcript turns

test('loop-guard: turnSamples groups by promptId and de-duplicates assistant messages by id', () => {
  const text = jl(
    user('p1'), asst('m1', 10), asst('m1', 30), asst('m2', 5), // m1 streamed twice: counted once at its max
    user('p1', { toolUseResult: {} }), asst('m3', 7), // tool_result entry, same prompt
    user('p2'), asst('m4', 100),
    user('p3')
  )
  const r = turnSamples(text)
  assert.deepEqual(r.samples, [42, 100])
  assert.equal(r.carry.promptId, 'p3')
  assert.deepEqual(r.carry.ids, {})
})

test('loop-guard: turnSamples ignores sidechains, synthetic, junk lines and missing usage', () => {
  const text = [
    JSON.stringify(user('p1')),
    '{broken',
    '',
    JSON.stringify(asst('m1', 10, { isSidechain: true })),
    JSON.stringify({ type: 'assistant', message: { id: 'm2', model: '<synthetic>', usage: { output_tokens: 50 } } }),
    JSON.stringify({ type: 'assistant', message: { id: 'm3' } }),
    JSON.stringify(asst('m4', 8)),
    JSON.stringify(user('p2'))
  ].join('\n')
  assert.deepEqual(turnSamples(text).samples, [8])
})

test('loop-guard: a turn that spans slices is counted once via carry', () => {
  const first = turnSamples(jl(user('p1'), asst('m1', 10)))
  assert.deepEqual(first.samples, [])
  const second = turnSamples(jl(asst('m1', 10), asst('m2', 5), user('p2'), asst('m3', 1)), first.carry)
  assert.deepEqual(second.samples, [15])
  const third = turnSamples(jl(user('p2'), asst('m4', 4)), second.carry) // tool_result of p2: same turn
  assert.deepEqual(third.samples, [])
  assert.deepEqual(third.carry.ids, { m3: 1, m4: 4 })
})

// ------------------------------------------------------------------ seeding

const NOW = 10 * 24 * 3600 * 1000
function history (files) {
  const dir = tmp('lg-hist-')
  for (const [name, text, ageMs] of files) {
    const f = path.join(dir, name)
    fs.writeFileSync(f, text)
    const t = (NOW - ageMs) / 1000
    fs.utimesSync(f, t, t)
  }
  return dir
}
const OLD = 3600 * 1000 * 24

test('loop-guard: seedStep skips live-sampled sessions and subagent folders', () => {
  const r = repo()
  addLiveSample(r, { promptId: 'x', sessionId: 'live', tokens: 5 })
  const dir = history([
    ['hist.jsonl', jl(user('a'), asst('m1', 11), user('b'), asst('m2', 22)), OLD],
    ['live.jsonl', jl(user('a'), asst('m1', 9999), user('b')), OLD]
  ])
  fs.mkdirSync(path.join(dir, 'subagents'))
  fs.writeFileSync(path.join(dir, 'subagents', 'agent.jsonl'), jl(user('a'), asst('m1', 7777), user('b')))
  const out = seed(r, dir, {})
  assert.equal(out.done, true)
  assert.deepEqual(loadEnvelope(r).samples.sort((a, b) => a - b), [5, 11, 22])
})

test('loop-guard: seedStep honours the current transcript option', () => {
  const r = repo()
  const dir = history([
    ['a.jsonl', jl(user('p'), asst('m', 11)), OLD],
    ['cur.jsonl', jl(user('p'), asst('m', 999)), OLD]
  ])
  let res
  do { res = seedStep({ root: r, transcriptDir: dir, currentTranscript: path.join(dir, 'cur.jsonl') }, {}, NOW) } while (!res.done && !res.idle)
  assert.deepEqual(loadEnvelope(r).samples, [11])
})

test('loop-guard: seedStep leaves recently touched transcripts alone and reports idle', () => {
  const r = repo()
  const dir = history([['busy.jsonl', jl(user('p'), asst('m', 11)), 1000]])
  const res = seedStep({ root: r, transcriptDir: dir }, {}, NOW)
  assert.equal(res.done, false)
  assert.equal(res.idle, true)
  assert.deepEqual(loadEnvelope(r).samples, [])
  // once it ages out, it is consumed
  const later = seedStep({ root: r, transcriptDir: dir }, {}, NOW + 3600 * 1000)
  assert.equal(later.samples, 1)
})

test('loop-guard: seedStep parses at most the byte budget per call and resumes without double counting', () => {
  const r = repo()
  const lines = []
  for (let i = 0; i < 40; i++) lines.push(user(`p${i}`), asst(`m${i}`, 10 + i))
  const text = jl(...lines)
  const dir = history([['big.jsonl', text, OLD]])
  const budget = Math.ceil(Buffer.byteLength(text) / 4)
  let steps = 0
  let res
  do {
    res = seedStep({ root: r, transcriptDir: dir }, { seedBudgetBytes: budget }, NOW)
    assert.ok(res.bytes <= budget, `slice ${res.bytes} exceeds budget ${budget}`)
    steps++
  } while (!res.done && steps < 50)
  assert.ok(steps >= 4, `expected several slices, got ${steps}`)
  const expected = Array.from({ length: 40 }, (_, i) => 10 + i)
  assert.deepEqual(loadEnvelope(r).samples.sort((a, b) => a - b), expected)
  // finished seeding stays finished
  assert.deepEqual(seedStep({ root: r, transcriptDir: dir }, {}, NOW), { done: true, bytes: 0, samples: 0 })
})

test('loop-guard: seedStep skips a single line longer than the budget instead of stalling', () => {
  const r = repo()
  const huge = JSON.stringify({ type: 'user', promptId: 'x', pad: 'z'.repeat(5000) })
  const dir = history([['long.jsonl', `${huge}\n${jl(user('p'), asst('m', 12))}`, OLD]])
  let res
  let steps = 0
  do { res = seedStep({ root: r, transcriptDir: dir }, { seedBudgetBytes: 1000 }, NOW); steps++ } while (!res.done && steps < 50)
  assert.ok(steps < 50, 'seeding stalled on an oversized line')
})

test('loop-guard: seed stores only numbers, never transcript text', () => {
  const r = repo()
  const dir = history([['s.jsonl', jl(user('p-secret-id'), asst('m', 12, { note: 'TOP SECRET CONTENT' }), user('q')), OLD]])
  seed(r, dir, {})
  const learned = path.join(r, '.claude', 'learned')
  for (const f of fs.readdirSync(learned)) {
    const body = fs.readFileSync(path.join(learned, f), 'utf8')
    assert.ok(!body.includes('TOP SECRET CONTENT'), `${f} leaked transcript text`)
  }
})

test('loop-guard: seed over a missing history folder finishes cleanly', () => {
  const r = repo()
  const out = seed(r, path.join(r, 'nope'), {})
  assert.equal(out.done, true)
  assert.equal(seed(r, path.join(r, 'nope'), {}).done, true)
})

// ------------------------------------------------------------------ turnTokens (tail read)

const trFile = (...entries) => { const f = path.join(tmp('lg-tt-'), 's.jsonl'); fs.writeFileSync(f, jl(...entries)); return f }

test('loop-guard: turnTokens sums the named turn, de-duplicated, from a whole-file read', () => {
  const f = trFile(user('p0'), asst('a', 5), user('p1'), asst('m1', 10), asst('m1', 30), user('p1'), asst('m2', 5))
  assert.deepEqual(turnTokens(f, 'p1', 1e6), { tokens: 35, complete: true })
  assert.deepEqual(turnTokens(f, 'p0', 1e6), { tokens: 0, complete: false }) // not the latest turn
  assert.deepEqual(turnTokens(f, 'zzz', 1e6), { tokens: 0, complete: false })
})

test('loop-guard: turnTokens reports an incomplete turn when the tail starts inside it', () => {
  const lines = [user('p0'), asst('old', 5), user('p1')]
  for (let i = 0; i < 50; i++) lines.push(asst(`m${i}`, 10), user('p1'))
  const f = trFile(...lines)
  const small = turnTokens(f, 'p1', 700)
  assert.equal(small.complete, false)
  assert.ok(small.tokens > 0 && small.tokens < 500) // an undercount, never an overcount
  assert.deepEqual(turnTokens(f, 'p1', 1e6), { tokens: 500, complete: true })
})

test('loop-guard: turnTokens is complete when an earlier turn precedes it inside the slice', () => {
  const f = trFile(user('p0'), asst('a', 5), user('q'), asst('x', 9), user('p1'), asst('b', 7))
  const text = fs.readFileSync(f, 'utf8')
  const budget = text.length - text.indexOf('{"type":"assistant","message":{"id":"a"') // starts mid-p0: q precedes p1 in the slice
  assert.deepEqual(turnTokens(f, 'p1', budget), { tokens: 7, complete: true })
})

test('loop-guard: turnTokens does not blame an earlier turn cut-off tail on the current turn', () => {
  const lines = [user('p0'), asst('a', 1000), asst('b', 1000), user('p1'), asst('c', 7)]
  const f = trFile(...lines)
  const text = fs.readFileSync(f, 'utf8')
  const budget = text.length - text.indexOf('{"type":"assistant","message":{"id":"b"') // starts mid-p0
  assert.equal(turnTokens(f, 'p1', budget).tokens, 7)
})

test('loop-guard: turnTokens is safe on missing files and junk', () => {
  assert.deepEqual(turnTokens(path.join(os.tmpdir(), 'nope-nope.jsonl'), 'p', 100), { tokens: 0, complete: false })
  assert.deepEqual(turnTokens(null, 'p', 100), { tokens: 0, complete: false })
  assert.deepEqual(turnTokens(trFile(user('p1')), '', 100), { tokens: 0, complete: false })
  const f = path.join(tmp('lg-tt-'), 'j.jsonl')
  fs.writeFileSync(f, '{broken\n\n')
  assert.deepEqual(turnTokens(f, 'p', 100), { tokens: 0, complete: false })
})

// ------------------------------------------------------------------ state files: atomic writes, corrupt backup

const learnedFiles = r => fs.readdirSync(path.join(r, '.claude', 'learned'))

test('loop-guard: a torn envelope is moved aside, its samples stay recoverable, and a fresh one is started', () => {
  const root = repo()
  const dir = ensureLearned(root)
  const file = path.join(dir, 'loop-envelope.json')
  const torn = '{"samples":[10,20,30],"livePrompts":["a","b"],"liveSess'
  fs.writeFileSync(file, torn)
  assert.deepEqual(loadEnvelope(root).samples, [])
  assert.equal(fs.readFileSync(file + '.corrupt', 'utf8'), torn)
  assert.ok(!fs.existsSync(file))
  assert.equal(addLiveSample(root, { promptId: 'p1', sessionId: 's1', tokens: 500 }), true)
  assert.deepEqual(loadEnvelope(root).samples, [500])
  assert.equal(fs.readFileSync(file + '.corrupt', 'utf8'), torn) // later saves do not touch the backup
})

test('loop-guard: a newer corrupt file replaces the older backup', () => {
  const root = repo()
  const file = path.join(ensureLearned(root), 'loop-envelope.json')
  fs.writeFileSync(file, '{"samples":[1')
  loadEnvelope(root)
  fs.writeFileSync(file, '{"samples":[2')
  loadEnvelope(root)
  assert.equal(fs.readFileSync(file + '.corrupt', 'utf8'), '{"samples":[2')
})

test('loop-guard: an empty or non-object envelope counts as corrupt; a missing one is not backed up', () => {
  const root = repo()
  const file = path.join(ensureLearned(root), 'loop-envelope.json')
  assert.deepEqual(loadEnvelope(root).samples, [])
  assert.ok(!fs.existsSync(file + '.corrupt'))
  for (const bad of ['', '[1,2]', 'null', '7']) {
    fs.writeFileSync(file, bad)
    assert.deepEqual(loadEnvelope(root).samples, [])
    assert.equal(fs.readFileSync(file + '.corrupt', 'utf8'), bad)
    fs.rmSync(file + '.corrupt')
  }
})

test('loop-guard: saving leaves no temp file and replaces the old content whole', () => {
  const root = repo()
  addLiveSample(root, { promptId: 'p1', sessionId: 's1', tokens: 100 })
  addLiveSample(root, { promptId: 'p2', sessionId: 's1', tokens: 200 })
  assert.deepEqual(loadEnvelope(root).samples, [100, 200])
  assert.deepEqual(learnedFiles(root).filter(n => /\.tmp$|\.corrupt$/.test(n)), [])
})

test('loop-guard: writeJsonAtomic cleans up its temp file when the rename fails', () => {
  const dir = tmp('lg-atomic-')
  const target = path.join(dir, 'state.json')
  fs.mkdirSync(target) // a directory in the way makes the rename fail
  assert.throws(() => writeJsonAtomic(target, { a: 1 }))
  assert.deepEqual(fs.readdirSync(dir), ['state.json'])
})

test('loop-guard: readJson honours a validator, falls back for a missing path and throws for an unreadable one', () => {
  const dir = tmp('lg-readjson-')
  const file = path.join(dir, 's.json')
  fs.writeFileSync(file, '{"files":5}')
  assert.equal(readJson(file, 'fb', v => typeof v.files === 'object'), 'fb')
  assert.ok(fs.existsSync(file + '.corrupt'))
  assert.equal(readJson(path.join(dir, 'missing.json'), 'fb'), 'fb')
  // exists but cannot be read (a directory stands in for a locked file): not missing, not corrupt -> throws, untouched
  assert.throws(() => readJson(dir, 'fb'), e => e instanceof StateUnreadableError && e.code === 'ESTATEUNREADABLE' && e.file === dir)
  assert.ok(fs.existsSync(dir) && !fs.existsSync(dir + '.corrupt'))
})

test('loop-guard: an unreadable envelope makes writers skip instead of replacing the saved samples', () => {
  const root = repo()
  for (let i = 1; i <= 3; i++) addLiveSample(root, { promptId: 'p' + i, sessionId: 's', tokens: 100 * i })
  const file = path.join(root, '.claude', 'learned', 'loop-envelope.json')
  const saved = fs.readFileSync(file, 'utf8')
  fs.renameSync(file, file + '.held')
  fs.mkdirSync(file) // exists, cannot be read
  assert.throws(() => loadEnvelope(root), StateUnreadableError)
  assert.throws(() => addLiveSample(root, { promptId: 'p9', sessionId: 's', tokens: 900 }), StateUnreadableError)
  assert.ok(fs.statSync(file).isDirectory())
  fs.rmdirSync(file); fs.renameSync(file + '.held', file) // the lock clears: nothing was lost
  assert.equal(fs.readFileSync(file, 'utf8'), saved)
  assert.deepEqual(loadEnvelope(root).samples, [100, 200, 300])
})

test('loop-guard: a torn seed file is moved aside and the seeder starts over', () => {
  const root = repo()
  const dir = ensureLearned(root)
  const tdir = tmp('lg-hist-')
  const hist = path.join(tdir, 'a.jsonl')
  fs.writeFileSync(hist, jl(user('p1'), asst('m1', 40)))
  const old = new Date(Date.now() - 3600e3)
  fs.utimesSync(hist, old, old)
  fs.writeFileSync(path.join(dir, 'loop-seed.json'), '{"done":false,"files":{"a.jsonl":{"offs')
  const r = seedStep({ root, transcriptDir: tdir, currentTranscript: null })
  assert.equal(r.file, 'a.jsonl')
  assert.ok(fs.existsSync(path.join(dir, 'loop-seed.json.corrupt')))
})

// ------------------------------------------------------------------ M8: report-grounded envelope

const rep = (verdict, critical, tail = '') => `# Test Report — X\n\n## Verdict\n${verdict}\n\n## Passes\n- a\n\n## Critical Failures\n${critical}\n\n## Coverage\nok\n${tail}`
const kev = (verdict, issues) => `# Kevin Report — X\n\n## Verdict\n${verdict}\n\n## Coverage\nok\n\n## Issues\n${issues}\n\n## Notes\nn\n`

test('loop-guard M8: a TEST report is resolved only for a ship verdict with no critical failures', () => {
  const rows = [
    ['ship', 'None.', true],
    ['Ship.', 'None found.', true],
    ['**Ship.** One nit remains.', 'None.', true],
    ['ship with warnings', 'N/A', true],
    ['  _SHIP_', '- none', true],
    ['no-ship', 'None.', false],
    ['Do not ship', 'None.', false],
    ['ship', '- a crash on start', false],
    ['ship', '1. **bug** in parser', false],
    ['', 'None.', false]
  ]
  for (const [verdict, critical, want] of rows) assert.equal(parseReport('TEST', rep(verdict, critical)), want, `${verdict} / ${critical}`)
})

test('loop-guard M8: a TEST report missing a section is unresolved; an empty Critical Failures section is fine', () => {
  assert.equal(parseReport('TEST', '## Verdict\nship\n\n## Passes\nx\n'), false) // no Critical Failures section
  assert.equal(parseReport('TEST', '## Passes\nx\n\n## Critical Failures\nNone.\n'), false) // no Verdict
  assert.equal(parseReport('TEST', rep('ship', '')), true)
  assert.equal(parseReport('TEST', rep('ship', 'None.').replace(/\n/g, '\r\n')), true) // CRLF
  assert.equal(parseReport('TEST', rep('ship', 'None.').toUpperCase()), true) // headings match case-insensitively
})

test('loop-guard M8: a section cut off by the read window is never read as empty', () => {
  const cut = '# T\n\n## Verdict\nship\n\n## Critical Failures\n' // the window ends right after the heading
  assert.equal(parseReport('TEST', cut, true), false)
  assert.equal(parseReport('TEST', cut, false), true) // the same text in a complete file is an empty section
  assert.equal(parseReport('TEST', cut + 'None.', true), false) // still running to the end of the window
  assert.equal(parseReport('TEST', cut + 'None.\n\n## Coverage\n', true), true) // a later heading proves it ended
})

test('loop-guard M8: a KEVIN report needs a usable verdict and no Critical issue', () => {
  assert.equal(parseReport('KEVIN', kev('usable', '1. **[Minor]** colour')), true)
  assert.equal(parseReport('KEVIN', kev('Usable.', 'None.')), true)
  assert.equal(parseReport('KEVIN', kev('usable', '1. **[Critical]** cannot sign in')), false)
  assert.equal(parseReport('KEVIN', kev('broken', '1. **[Minor]** x')), false)
  assert.equal(parseReport('KEVIN', kev('confusing in places', 'None.')), false)
  assert.equal(parseReport('KEVIN', '## Verdict\nusable\n'), false) // no Issues section
  assert.equal(parseReport('KEVIN', '## Verdict\nusable\n\n## Issues\n1. **[Minor]** x', true), false) // Issues runs to the cut
  assert.equal(parseReport('OTHER', rep('ship', 'None.')), false)
})

function reports (names, mtimeFor = i => 1000 + i) {
  const r = repo()
  const dir = path.join(r, '.claude', 'reports')
  fs.mkdirSync(dir, { recursive: true })
  names.forEach(([name, text], i) => {
    const f = path.join(dir, name)
    fs.writeFileSync(f, text)
    fs.utimesSync(f, mtimeFor(i), mtimeFor(i))
  })
  return { r, dir }
}

test('loop-guard M8: listReports keeps only well-named files, newest first, capped', () => {
  const names = []
  for (let i = 0; i < 55; i++) names.push([`TEST_REPORT_f${i}.md`, rep('ship', 'None.')])
  names.push(['notes.md', 'x'], ['TEST_REPORT_.md', 'x'], ['TEST_REPORT_a.txt', 'x'], ['KEVIN_REPORT_k.md', kev('usable', 'None.')])
  const { r } = reports(names)
  const list = listReports(r, {})
  assert.equal(list.length, LOOP_DEFAULTS.maxReports)
  assert.ok(list.every(x => /^(TEST|KEVIN)_REPORT_.+\.md$/.test(path.basename(x.file))))
  assert.ok(list.every((x, i) => i === 0 || list[i - 1].mtimeMs >= x.mtimeMs))
  assert.equal(path.basename(list[0].file), 'KEVIN_REPORT_k.md') // newest
  assert.equal(list[0].kind, 'KEVIN')
  assert.equal(listReports(r, { maxReports: 3 }).length, 3)
  assert.deepEqual(listReports(repo(), {}), []) // no reports folder
})

test('loop-guard M8: listReports skips a symlinked report', () => {
  const { r, dir } = reports([['TEST_REPORT_real.md', rep('ship', 'None.')]])
  const outside = path.join(tmp('lg-out-'), 'TEST_REPORT_out.md')
  fs.writeFileSync(outside, rep('ship', 'None.'))
  try { fs.symlinkSync(outside, path.join(dir, 'TEST_REPORT_link.md')) } catch { return } // no symlink right here: nothing to check
  assert.deepEqual(listReports(r, {}).map(x => path.basename(x.file)), ['TEST_REPORT_real.md'])
})

test('loop-guard M8: readReportOutcomes reads only the first reportReadBytes of a report', () => {
  const filler = '- pass line that pads the report out\n'.repeat(400) // well past 8 KB
  const long = `# T\n\n## Verdict\nship\n\n## Passes\n${filler}\n## Critical Failures\nNone.\n`
  const { r } = reports([['TEST_REPORT_long.md', long], ['TEST_REPORT_short.md', rep('ship', 'None.')]], i => 2000 - i)
  assert.ok(Buffer.byteLength(long) > LOOP_DEFAULTS.reportReadBytes)
  const out = readReportOutcomes(r, {})
  assert.deepEqual(out.map(o => o.resolved), [false, true]) // newest is `long`: its Critical Failures is past the window
  assert.deepEqual(readReportOutcomes(r, { reportReadBytes: 100000 }).map(o => o.resolved), [true, true])
  assert.ok(out.every(o => typeof o.mtimeMs === 'number' && (o.kind === 'TEST' || o.kind === 'KEVIN')))
  assert.ok(!JSON.stringify(out).includes('pass line')) // no report text leaves the reader
})

test('loop-guard M8: targetTurn is the first turn ending at or after the report, within the window', () => {
  const turns = [{ id: 'c', tokens: 1, endedAt: 900000 }, { id: 'a', tokens: 1, endedAt: 1000 }, { id: 'b', tokens: 1, endedAt: 2000 }, { id: 'x', tokens: 1, endedAt: NaN }]
  assert.equal(targetTurn(turns, 1500, 15 * 60000).id, 'b')
  assert.equal(targetTurn(turns, 1000, 15 * 60000).id, 'a') // at the same instant
  assert.equal(targetTurn(turns, 2001, 1000), null) // the next turn ends past the window
  assert.equal(targetTurn(turns, 2001, 15 * 60000).id, 'c')
  assert.equal(targetTurn(turns, 5000000, 15 * 60000), null)
  assert.equal(targetTurn([], 1, 1000), null)
  assert.equal(targetTurn(null, 1, 1000), null)
})

test('loop-guard M8: turnSamples also reports each turn with its end time, and keeps samples as numbers', () => {
  const t = ms => new Date(ms).toISOString()
  const text = jl(user('p1', { timestamp: t(1000) }), asst('m1', 10, { timestamp: t(2000) }), user('p1', { timestamp: t(3000) }), user('p2', { timestamp: t(9000) }), asst('m2', 5, { timestamp: t(9500) }))
  const r = turnSamples(text)
  assert.deepEqual(r.samples, [10])
  assert.deepEqual(r.turns, [{ id: 'p1', tokens: 10, endedAt: 3000 }])
  assert.equal(r.carry.promptId, 'p2')
  assert.equal(r.carry.endedAt, 9500)
  // a turn that spans two slices keeps its last timestamp through the carry
  const next = turnSamples(jl(asst('m3', 7, { timestamp: t(12000) }), user('p3', { timestamp: t(20000) })), r.carry)
  assert.deepEqual(next.turns, [{ id: 'p2', tokens: 12, endedAt: 12000 }])
  assert.deepEqual(turnSamples(jl(user('p1'), asst('m1', 4), user('p2'))).turns, [{ id: 'p1', tokens: 4, endedAt: null }]) // no timestamps
})

test('loop-guard M8: resolved turns can only relax the envelope', () => {
  const s = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]
  assert.equal(envelopeFrom(s).limit, 9)
  const up = envelopeFrom(s, {}, [20, 30, 40])
  assert.deepEqual([up.limit, up.source, up.n], [40, 'reports', 3])
  const low = envelopeFrom(s, {}, [1, 1, 1])
  assert.deepEqual([low.limit, low.source], [9, 'history']) // never tightens
  assert.equal(envelopeFrom(s, {}, [20, 30]).limit, 9) // below minResolved
  assert.equal(envelopeFrom(s, { minResolved: 2 }, [20, 30]).limit, 30)
  assert.equal(envelopeFrom(s, {}, null).limit, 9)
  assert.equal(envelopeFrom([1, 2], {}, [50000, 60000, 70000]).limit, 70000) // raises the default limit too
  assert.equal(envelopeFrom(s, {}, [0, -4, 'x']).limit, 9) // junk entries ignored
})

test('loop-guard M8: live samples keep their turn, and later writes keep turns and resolved ids', () => {
  const r = repo()
  addLiveSample(r, { promptId: 'p1', sessionId: 's1', tokens: 100, endedAt: 5000 })
  addLiveSample(r, { promptId: 'p1', sessionId: 's1', tokens: 100, endedAt: 6000 }) // Stop fired twice
  assert.deepEqual(loadEnvelope(r).turns, [{ id: 'p1', tokens: 100, endedAt: 5000 }])
  const dir = ensureLearned(r)
  const file = path.join(dir, 'loop-envelope.json')
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), resolvedIds: ['p1', 'gone'] }))
  const hist = history([['h.jsonl', jl(user('a', { timestamp: new Date(1000).toISOString() }), asst('m1', 11, { timestamp: new Date(2000).toISOString() }), user('b')), OLD]])
  seed(r, hist, {})
  addLiveSample(r, { promptId: 'p2', sessionId: 's1', tokens: 7, endedAt: 8000 })
  const env = loadEnvelope(r)
  assert.deepEqual(env.turns.map(t => t.id).sort(), ['a', 'p1', 'p2'])
  assert.deepEqual(env.turns.find(t => t.id === 'a'), { id: 'a', tokens: 11, endedAt: 2000 })
  assert.deepEqual(env.resolvedIds, ['p1']) // 'gone' has no turn: dropped
  assert.deepEqual(resolvedTokens(env), [100])
})

test('loop-guard M8: turns and resolved ids are capped with the samples, resolved ids follow their turns', () => {
  const r = repo()
  for (let i = 1; i <= 8; i++) addLiveSample(r, { promptId: `p${i}`, sessionId: 's', tokens: i * 10, endedAt: i * 1000 }, { maxSamples: 5 })
  const dir = ensureLearned(r)
  const file = path.join(dir, 'loop-envelope.json')
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), resolvedIds: ['p1', 'p7'] }))
  addLiveSample(r, { promptId: 'p9', sessionId: 's', tokens: 90, endedAt: 9000 }, { maxSamples: 5 })
  const env = loadEnvelope(r)
  assert.deepEqual(env.turns.map(t => t.id), ['p5', 'p6', 'p7', 'p8', 'p9'])
  assert.deepEqual(env.resolvedIds, ['p7']) // p1 fell off the turns list
})

test('loop-guard M8: resolveReports marks the turn a shipped report was written in, and only once', () => {
  const { r } = reports([['TEST_REPORT_a.md', rep('ship', 'None.')]], () => 9900) // mtime 9900 s
  const at = 9900 * 1000
  addLiveSample(r, { promptId: 'early', sessionId: 's', tokens: 50, endedAt: at - 60000 })
  addLiveSample(r, { promptId: 'p1', sessionId: 's', tokens: 500, endedAt: at + 120000 })
  addLiveSample(r, { promptId: 'late', sessionId: 's', tokens: 60, endedAt: at + 3600000 })
  const first = resolveReports(r, {})
  assert.deepEqual([first.read, first.marked], [1, 1])
  assert.deepEqual(loadEnvelope(r).resolvedIds, ['p1'])
  assert.deepEqual(resolvedTokens(loadEnvelope(r)), [500])
  const second = resolveReports(r, {})
  assert.deepEqual([second.read, second.marked], [0, 0]) // its turn is already marked: no report is opened again
  assert.deepEqual(loadEnvelope(r).resolvedIds, ['p1'])
})

test('loop-guard M8: an unresolved report, a report out of window, and several reports for one turn', () => {
  const at = 5000 * 1000
  const { r } = reports([
    ['TEST_REPORT_bad.md', rep('ship', '- a crash')],
    ['TEST_REPORT_far.md', rep('ship', 'None.')],
    ['TEST_REPORT_g1.md', rep('ship', 'None.')],
    ['KEVIN_REPORT_g2.md', kev('usable', 'None.')]
  ], i => [at / 1000 - 600, 100, at / 1000 - 30, at / 1000 - 20][i])
  addLiveSample(r, { promptId: 'p1', sessionId: 's', tokens: 10, endedAt: at })
  addLiveSample(r, { promptId: 'p2', sessionId: 's', tokens: 20, endedAt: at + 7200000 })
  const out = resolveReports(r, {})
  assert.deepEqual(loadEnvelope(r).resolvedIds, ['p1']) // one turn, marked once
  assert.equal(out.marked, 1)
  const fresh = repo() // a repo whose only report is unresolved marks nothing
  fs.mkdirSync(path.join(fresh, '.claude', 'reports'), { recursive: true })
  fs.writeFileSync(path.join(fresh, '.claude', 'reports', 'TEST_REPORT_x.md'), rep('no-ship', 'None.'))
  addLiveSample(fresh, { promptId: 'q', sessionId: 's', tokens: 5, endedAt: Date.now() + 1000 })
  assert.equal(resolveReports(fresh, {}).marked, 0)
  assert.deepEqual(loadEnvelope(fresh).resolvedIds, [])
})

test('loop-guard M8: old envelopes without turns stay inert, and resolveReports writes only under .claude/learned', () => {
  const { r, dir } = reports([['TEST_REPORT_a.md', rep('ship', 'None.')]])
  const learned = ensureLearned(r)
  fs.writeFileSync(path.join(learned, 'loop-envelope.json'), JSON.stringify({ samples: [1, 2, 3], livePrompts: ['a'], liveSessions: ['s'] }))
  const before = fs.readFileSync(path.join(dir, 'TEST_REPORT_a.md'), 'utf8')
  const out = resolveReports(r, {})
  assert.deepEqual([out.read, out.marked], [0, 0])
  assert.deepEqual(loadEnvelope(r).samples, [1, 2, 3])
  assert.equal(fs.readFileSync(path.join(dir, 'TEST_REPORT_a.md'), 'utf8'), before)
  assert.deepEqual(fs.readdirSync(dir), ['TEST_REPORT_a.md']) // nothing added to the reports folder
  const none = tmp('lg-nogit2-') // no .git: nothing written, nothing thrown
  assert.deepEqual(resolveReports(none, {}), { read: 0, marked: 0 })
  assert.deepEqual(fs.readdirSync(none), [])
})

test('loop-guard M8: the one-off seed run also resolves reports', () => {
  const { r } = reports([['TEST_REPORT_a.md', rep('ship', 'None.')]], () => 1000) // mtime 1000 s
  const hist = history([['h.jsonl', jl(user('a', { timestamp: new Date(1000 * 1000 - 5000).toISOString() }), asst('m1', 11, { timestamp: new Date(1000 * 1000 + 5000).toISOString() }), user('b')), OLD]])
  const out = seed(r, hist, {})
  assert.equal(out.resolved, 1)
  assert.deepEqual(loadEnvelope(r).resolvedIds, ['a'])
})
