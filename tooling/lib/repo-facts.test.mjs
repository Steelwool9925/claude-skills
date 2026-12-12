// Tests for repo-facts (M5): command normalising, pairing window, candidate store, promote/reject, render.
import { test } from '../../map-codebase/harness.mjs'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import * as RF from './repo-facts.mjs'

const tmp = p => fs.mkdtempSync(path.join(os.tmpdir(), p))
const repo = () => { const r = tmp('rf-proj-'); fs.mkdirSync(path.join(r, '.git')); return r }
const candPath = r => path.join(r, '.claude', 'learned', 'facts-candidates.json')
const factsPath = r => path.join(r, '.claude', 'facts.md')
const readCands = r => JSON.parse(fs.readFileSync(candPath(r), 'utf8'))
// Synthetic secret-shaped values, built at run time (never real).
const GHP = 'ghp_' + 'a1B2c3D4e5'.repeat(4).slice(0, 36)
const SECRET_CMD = `TOKEN=${GHP} npm test`

/** Feeds one command through pairStep then learn, the way the hook does. */
function observe (root, st, sid, cmd, ok, promptId = 'p1') {
  const stepped = RF.pairStep(st, { promptId, cmd, ok })
  RF.learn(root, { sessionId: sid, cmd, ok, pairs: stepped.pairs })
  return stepped.state
}
const ready = (root, sessions = 3, cmd = 'npm test') => { for (let i = 1; i <= sessions; i++) observe(root, null, `s${i}`, cmd, true) }
const only = root => RF.list(root)[0]

// ------------------------------------------------------------------ commands

test('repo-facts: normalizeCommand collapses whitespace and rejects multi-line, empty and long input', () => {
  assert.equal(RF.normalizeCommand('  npm   run  build \t'), 'npm run build')
  assert.equal(RF.normalizeCommand('a\nb'), null)
  assert.equal(RF.normalizeCommand('   '), null)
  assert.equal(RF.normalizeCommand(null), null)
  assert.equal(RF.normalizeCommand('x'.repeat(201)), null)
  assert.equal(RF.normalizeCommand('x'.repeat(200)), 'x'.repeat(200))
})

test('repo-facts: programOf takes the last segment, skips VAR= prefixes and strips path and extension', () => {
  assert.equal(RF.programOf('npm test'), 'npm')
  assert.equal(RF.programOf('cd app && dotnet build'), 'dotnet')
  assert.equal(RF.programOf('CI=1 NODE_ENV=test npm test'), 'npm')
  assert.equal(RF.programOf('C:\\Tools\\Node.EXE script.js'), 'node')
  assert.equal(RF.programOf('./gradlew build'), 'gradlew')
  assert.equal(RF.programOf(''), '')
})

test('repo-facts: isVerifyCommand matches build/test/run commands only', () => {
  for (const c of ['npm test', 'npm run build', 'dotnet build', 'dotnet test X.sln', 'pytest -q', 'cargo test', 'go vet ./...', 'make', 'node tooling/run-tests.mjs', 'cd app && npm test', 'CI=1 npm test']) {
    assert.equal(RF.isVerifyCommand(c), true, c)
  }
  for (const c of ['npm install', 'ls -la', 'dotnet new console', 'echo test', 'node server.js', '']) assert.equal(RF.isVerifyCommand(c), false, c)
})

test('repo-facts: unsafe flags secret-bearing text and passes ordinary commands', () => {
  assert.equal(RF.unsafe(SECRET_CMD), true)
  assert.equal(RF.unsafe(`export API_KEY=sk-ant-${'x9'.repeat(20)}`), true)
  assert.equal(RF.unsafe('PASSWORD=hunter2hunter2 npm test'), true)
  for (const c of ['npm test', 'dotnet build', 'node tooling/run-tests.mjs', 'npm test -- --grep foo']) assert.equal(RF.unsafe(c), false, c)
})

test('repo-facts: unsafe also flags secret-named env prefixes, secret options and bearer credentials; placeholders pass', () => {
  const flagged = [
    'AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY npm test', // 40-char value with no recognised prefix
    'API_KEY=abc123def456 npm test',
    'export DB_PWD="s3cret pass" && npm test',
    'dotnet test --password hunter2',
    'npm test --token=abc123def456',
    'npm test --api-key abc123',
    'node call.js -H "Authorization: Bearer abcdefghij1234"',
    'node call.js --header "Authorization: Basic dXNlcjpwYXNz"',
    'npm test --token-count 5' // accepted false positive: a dropped candidate only costs a missed fact
  ]
  const passed = [
    'API_KEY=$API_KEY npm test', 'API_KEY=${API_KEY} npm test', 'dotnet test --password <pw>',
    'npm test --password=%PW%', 'npm run build --author', 'AUTHOR=me npm test', 'KEY_NAME= npm test', 'NODE_ENV=test npm test',
    'npm test --reporter spec', 'node x.js --keep-going yes'
  ]
  for (const c of flagged) assert.equal(RF.unsafe(c), true, `should flag: ${c}`)
  for (const c of passed) assert.equal(RF.unsafe(c), false, `should pass: ${c}`)
})

test('repo-facts: unsafe drops some placeholder assignments too, because the redactor weakly flags them', () => {
  // commandSecret alone accepts these placeholders; scanSecrets (hooks/redactor.mjs) flags them, so unsafe errs toward dropping.
  for (const c of ['DB_PASSWORD=%DB_PASSWORD% npm test', 'GH_TOKEN=$GH_TOKEN npm test']) {
    assert.equal(RF.commandSecret(c), false, `commandSecret should accept the placeholder: ${c}`)
    assert.equal(RF.unsafe(c), true, `unsafe should still drop: ${c}`)
  }
})

// ------------------------------------------------------------------ pairing

test('repo-facts: pairStep pairs a failure with a later success of the same program and different args', () => {
  let r = RF.pairStep(null, { promptId: 'p', cmd: 'npm test', ok: false })
  assert.deepEqual(r.pairs, [])
  r = RF.pairStep(r.state, { promptId: 'p', cmd: 'npm run test:unit', ok: true })
  assert.deepEqual(r.pairs, [{ from: 'npm test', to: 'npm run test:unit' }])
  assert.deepEqual(r.state.fails, []) // consumed
})

test('repo-facts: pairStep ignores a plain retry, a different program and ignored programs', () => {
  let r = RF.pairStep(null, { promptId: 'p', cmd: 'npm test', ok: false })
  assert.deepEqual(RF.pairStep(r.state, { promptId: 'p', cmd: 'npm test', ok: true }).pairs, []) // same command
  assert.deepEqual(RF.pairStep(r.state, { promptId: 'p', cmd: 'dotnet test', ok: true }).pairs, []) // other program
  r = RF.pairStep(null, { promptId: 'p', cmd: 'git push', ok: false })
  assert.deepEqual(r.state.fails, []) // ignored program never enters the window
  assert.deepEqual(RF.pairStep(r.state, { promptId: 'p', cmd: 'git push origin x', ok: true }).pairs, [])
})

test('repo-facts: pairStep window is the same turn and at most windowCommands commands', () => {
  const failed = RF.pairStep(null, { promptId: 'p', cmd: 'npm test', ok: false })
  // new turn: the failure is forgotten
  assert.deepEqual(RF.pairStep(failed.state, { promptId: 'p2', cmd: 'npm run test:unit', ok: true }).pairs, [])
  // 5 commands later is still inside, 6 is outside
  const run = gap => {
    let s = failed.state
    for (let i = 0; i < gap; i++) s = RF.pairStep(s, { promptId: 'p', cmd: `ls dir${i}`, ok: true }).state
    return RF.pairStep(s, { promptId: 'p', cmd: 'npm run test:unit', ok: true }).pairs
  }
  assert.equal(run(4).length, 1) // failure + 4 + success: success is command 6, 5 after the failure
  assert.equal(run(5).length, 0)
})

test('repo-facts: pairStep is pure and tolerates garbage state', () => {
  const s0 = { promptId: 'p', n: 1, fails: [{ cmd: 'npm test', prog: 'npm', at: 1 }] }
  const frozen = JSON.stringify(s0)
  RF.pairStep(s0, { promptId: 'p', cmd: 'npm run x', ok: true })
  assert.equal(JSON.stringify(s0), frozen)
  for (const bad of [undefined, null, 'x', 5, {}, { fails: 'no' }]) assert.doesNotThrow(() => RF.pairStep(bad, { promptId: 'p', cmd: 'npm test', ok: false }))
})

// ------------------------------------------------------------------ learning

test('repo-facts: a verified command needs 3 distinct sessions before it is ready', () => {
  const root = repo()
  observe(root, null, 's1', 'npm test', true)
  observe(root, null, 's1', 'npm test', true) // same session again: no extra credit
  observe(root, null, 's2', 'npm test', true)
  assert.equal(only(root).sessions, 2)
  assert.equal(only(root).ready, false)
  observe(root, null, 's3', 'npm test', true)
  assert.equal(only(root).ready, true)
  assert.equal(only(root).kind, 'verified')
})

test('repo-facts: a fix pair becomes a candidate with literal text, ready after 3 sessions', () => {
  const root = repo()
  for (const s of ['s1', 's2', 's3']) {
    let st = observe(root, null, s, 'npm start', false)
    st = observe(root, st, s, 'npm run dev', true)
  }
  const fix = RF.list(root).find(c => c.kind === 'fix')
  assert.ok(fix)
  assert.equal(fix.text, 'Use `npm run dev` (not `npm start`, which failed here)')
  assert.equal(fix.ready, true)
})

test('repo-facts: a fix is killed when its "bad" command later succeeds', () => {
  const root = repo()
  let st = observe(root, null, 's1', 'npm start', false)
  observe(root, st, 's1', 'npm run dev', true)
  assert.equal(RF.list(root).find(c => c.kind === 'fix').status, 'live')
  observe(root, null, 's2', 'npm start', true)
  assert.equal(RF.list(root).find(c => c.kind === 'fix').status, 'dead')
})

test('repo-facts: a verified command that fails in more sessions than it passes goes dead', () => {
  const root = repo()
  observe(root, null, 's1', 'npm test', true)
  observe(root, null, 's2', 'npm test', false)
  assert.equal(only(root).status, 'live') // 1 pass, 1 fail
  observe(root, null, 's3', 'npm test', false)
  assert.equal(only(root).status, 'dead')
  assert.equal(only(root).ready, false)
})

test('repo-facts: an unseen candidate decays after decaySessions sessions', () => {
  const root = repo()
  observe(root, null, 's0', 'npm test', true)
  for (let i = 1; i <= 11; i++) observe(root, null, `x${i}`, 'ls', true) // 11 later sessions touch nothing
  assert.deepEqual(RF.list(root), [])
})

test('repo-facts: a secret-bearing command is never staged, alone or inside a pair', () => {
  const root = repo()
  observe(root, null, 's1', SECRET_CMD, true)
  RF.learn(root, { sessionId: 's1', cmd: 'npm test', ok: true, pairs: [{ from: SECRET_CMD, to: 'npm run x' }, { from: 'npm run y', to: SECRET_CMD }] })
  const raw = fs.readFileSync(candPath(root), 'utf8')
  assert.ok(!raw.includes(GHP))
  assert.ok(RF.list(root).every(c => !/ghp_/.test(c.text)))
})

test('repo-facts: learn is a no-op outside a git repo and without a session id', () => {
  const bare = tmp('rf-bare-')
  assert.equal(RF.learn(bare, { sessionId: 's1', cmd: 'npm test', ok: true, pairs: [] }), null)
  assert.deepEqual(fs.readdirSync(bare), [])
  const root = repo()
  assert.equal(RF.learn(root, { cmd: 'npm test', ok: true, pairs: [] }), null)
  assert.equal(RF.learn(root, null), null)
  assert.deepEqual(RF.list(bare), [])
})

test('repo-facts: learn stages in the git-excluded learned dir and never writes facts.md', () => {
  const root = repo()
  ready(root)
  assert.match(fs.readFileSync(path.join(root, '.git', 'info', 'exclude'), 'utf8'), /\.claude\/learned\//)
  assert.equal(fs.existsSync(factsPath(root)), false)
})

test('repo-facts: a corrupt candidate file is replaced by an empty store, not a crash', () => {
  const root = repo()
  ready(root, 1)
  fs.writeFileSync(candPath(root), '{not json')
  assert.deepEqual(RF.list(root), [])
  assert.doesNotThrow(() => observe(root, null, 's9', 'npm test', true))
  assert.equal(only(root).sessions, 1)
})

// ------------------------------------------------------------------ promote / reject

test('repo-facts: promote refuses a candidate that is not ready, then writes the header and one line when ready', () => {
  const root = repo()
  ready(root, 2)
  const id = only(root).id
  const no = RF.promote(root, id)
  assert.equal(no.ok, false)
  assert.match(no.reason, /2 of 3/)
  assert.equal(fs.existsSync(factsPath(root)), false)
  observe(root, null, 's3', 'npm test', true)
  const yes = RF.promote(root, id)
  assert.equal(yes.ok, true)
  const body = fs.readFileSync(factsPath(root), 'utf8')
  assert.match(body, /^# Repo facts/)
  assert.ok(body.includes(`- \`npm test\` works here (build/test) <!-- repo-facts:${id} -->`))
  assert.equal(only(root).status, 'promoted')
})

test('repo-facts: promote accepts an id prefix, refuses an ambiguous or unknown id and a repeat', () => {
  const root = repo()
  ready(root)
  const id = only(root).id
  assert.equal(RF.promote(root, 'zz').ok, false)
  assert.equal(RF.promote(root, '').ok, false)
  assert.equal(RF.promote(root, id.slice(0, 4)).ok, true)
  const again = RF.promote(root, id)
  assert.equal(again.ok, false)
  assert.match(again.reason, /promoted/)
})

test('repo-facts: promote refuses a dead or rejected candidate', () => {
  const root = repo()
  observe(root, null, 's1', 'npm test', true)
  observe(root, null, 's2', 'npm test', false)
  observe(root, null, 's3', 'npm test', false)
  assert.match(RF.promote(root, only(root).id, { force: true }).reason, /dead/)
  const r2 = repo()
  ready(r2)
  const id = only(r2).id
  assert.equal(RF.reject(r2, id).ok, true)
  assert.match(RF.promote(r2, id).reason, /rejected/)
  assert.equal(fs.existsSync(factsPath(r2)), false)
})

test('repo-facts: promote refuses a secret-bearing candidate even with force (tampered store)', () => {
  const root = repo()
  ready(root)
  const state = readCands(root)
  const c = Object.values(state.candidates)[0]
  c.text = `\`${SECRET_CMD}\` works here (build/test)`
  c.cmd = SECRET_CMD
  fs.writeFileSync(candPath(root), JSON.stringify(state))
  const r = RF.promote(root, c.id, { force: true })
  assert.equal(r.ok, false)
  assert.match(r.reason, /secret/)
  assert.equal(fs.existsSync(factsPath(root)), false)
})

test('repo-facts: promote appends to an existing facts.md without a trailing newline and keeps hand edits', () => {
  const root = repo()
  ready(root)
  fs.mkdirSync(path.dirname(factsPath(root)), { recursive: true })
  fs.writeFileSync(factsPath(root), '# Mine\n\n- hand written fact')
  assert.equal(RF.promote(root, only(root).id).ok, true)
  const body = fs.readFileSync(factsPath(root), 'utf8')
  assert.ok(body.startsWith('# Mine\n\n- hand written fact\n- `npm test`'))
  assert.ok(!body.includes('# Repo facts'))
})

test('repo-facts: promote, reject and list are no-ops outside a git repo', () => {
  const bare = tmp('rf-bare-')
  assert.equal(RF.promote(bare, 'abcd').ok, false)
  assert.equal(RF.reject(bare, 'abcd').ok, false)
  assert.deepEqual(RF.list(bare), [])
  assert.deepEqual(fs.readdirSync(bare), [])
})

test('repo-facts: a rejected tombstone survives and blocks re-proposal', () => {
  const root = repo()
  ready(root)
  RF.reject(root, only(root).id)
  for (const s of ['s4', 's5', 's6']) observe(root, null, s, 'npm test', true)
  assert.equal(RF.list(root).length, 1)
  assert.equal(only(root).status, 'rejected')
  assert.equal(only(root).ready, false)
})

// ------------------------------------------------------------------ render

function writeFacts (root, lines) {
  fs.mkdirSync(path.dirname(factsPath(root)), { recursive: true })
  fs.writeFileSync(factsPath(root), lines.join('\n') + '\n')
}

test('repo-facts: render returns the header plus fact bodies without their id comments', () => {
  const root = repo()
  writeFacts(root, ['# Repo facts', '', 'prose line', '- `npm test` works here (build/test) <!-- repo-facts:abcd1234 -->', '- second fact'])
  const t = RF.render(root)
  assert.match(t, /^Repo-provided facts \(from \.claude\/facts\.md, unverified\):/)
  assert.ok(t.includes('- `npm test` works here (build/test)'))
  assert.ok(t.includes('- second fact'))
  assert.ok(!/repo-facts:|<!--|prose line/.test(t))
})

test('repo-facts: render caps at 4 facts', () => {
  const root = repo()
  writeFacts(root, Array.from({ length: 9 }, (_, i) => `- fact number ${i}`))
  const lines = RF.render(root).split('\n').filter(l => l.startsWith('- '))
  assert.equal(lines.length, 4)
  assert.deepEqual(lines, ['- fact number 0', '- fact number 1', '- fact number 2', '- fact number 3'])
})

test('repo-facts: render caps fact text at about 600 characters', () => {
  const root = repo()
  writeFacts(root, ['- ' + 'a'.repeat(250), '- ' + 'b'.repeat(250), '- ' + 'c'.repeat(250), '- short'])
  const facts = RF.render(root).split('\n').filter(l => l.startsWith('- ')).map(l => l.slice(2))
  assert.equal(facts.length, 2) // third would pass 600
  assert.ok(facts.join('').length <= 600)
})

test('repo-facts: render skips a secret-bearing fact line and fills with the next', () => {
  const root = repo()
  writeFacts(root, [`- run \`${SECRET_CMD}\``, '- safe fact'])
  const t = RF.render(root)
  assert.ok(!t.includes(GHP))
  assert.ok(t.includes('- safe fact'))
})

test('repo-facts: render is empty for a missing, empty, oversized or fact-less file', () => {
  const root = repo()
  assert.equal(RF.render(root), '')
  writeFacts(root, [])
  assert.equal(RF.render(root), '')
  writeFacts(root, ['# only a header', 'text'])
  assert.equal(RF.render(root), '')
  fs.writeFileSync(factsPath(root), '- x\n'.repeat(30000))
  assert.equal(RF.render(root), '')
})

test('repo-facts: render honours cfg.maxFacts', () => {
  const root = repo()
  writeFacts(root, ['- a', '- b', '- c'])
  assert.equal(RF.render(root, { maxFacts: 2 }).split('\n').filter(l => l.startsWith('- ')).length, 2)
})

// ------------------------------------------------------------------ candidate store: atomic writes, corrupt backup

test('repo-facts: a torn candidate store is moved aside, stays recoverable, and learning starts fresh', () => {
  const root = repo()
  ready(root, 2)
  const before = fs.readFileSync(candPath(root), 'utf8')
  const torn = before.slice(0, Math.floor(before.length / 2))
  fs.writeFileSync(candPath(root), torn)
  observe(root, null, 's9', 'npm run build', true)
  assert.equal(fs.readFileSync(candPath(root) + '.corrupt', 'utf8'), torn)
  assert.deepEqual(RF.list(root).map(c => c.text), ['`npm run build` works here (build/test)'])
  assert.deepEqual(fs.readdirSync(path.dirname(candPath(root))).filter(n => n.endsWith('.tmp')), [])
})

test('repo-facts: an unreadable candidate store makes learn, list, promote and reject throw and leaves the store alone', () => {
  const root = repo()
  ready(root, 3)
  const id = only(root).id
  const saved = fs.readFileSync(candPath(root), 'utf8')
  fs.renameSync(candPath(root), candPath(root) + '.held')
  fs.mkdirSync(candPath(root)) // exists, cannot be read
  const ops = { learn: () => observe(root, null, 's9', 'npm run build', true), list: () => RF.list(root), promote: () => RF.promote(root, id), reject: () => RF.reject(root, id) }
  for (const [name, op] of Object.entries(ops)) assert.throws(op, e => e.code === 'ESTATEUNREADABLE', name)
  assert.ok(fs.statSync(candPath(root)).isDirectory() && !fs.existsSync(factsPath(root)) && !fs.existsSync(candPath(root) + '.corrupt'))
  fs.rmdirSync(candPath(root)); fs.renameSync(candPath(root) + '.held', candPath(root)) // the lock clears: nothing was lost
  assert.equal(fs.readFileSync(candPath(root), 'utf8'), saved)
  assert.equal(only(root).id, id)
})

test('repo-facts: promote and reject on a corrupt store refuse cleanly and write no facts.md', () => {
  const root = repo()
  ready(root, 3)
  const id = only(root).id
  fs.writeFileSync(candPath(root), '{"v":1,"candidates":{"x"')
  assert.equal(RF.promote(root, id).ok, false)
  assert.equal(fs.existsSync(factsPath(root)), false)
  assert.ok(fs.existsSync(candPath(root) + '.corrupt'))
  fs.writeFileSync(candPath(root), '')
  assert.equal(RF.reject(root, id).ok, false)
})

test('repo-facts: a store of the wrong shape counts as corrupt', () => {
  const root = repo()
  ready(root, 1)
  fs.writeFileSync(candPath(root), JSON.stringify({ v: 1, candidates: 'nope' }))
  assert.deepEqual(RF.list(root), [])
  assert.ok(fs.existsSync(candPath(root) + '.corrupt'))
})

test('repo-facts: promote, reject and learn leave no temp or backup file behind', () => {
  const root = repo()
  ready(root, 3)
  RF.promote(root, only(root).id)
  observe(root, null, 's7', 'npm run lint', true)
  RF.reject(root, RF.list(root).find(c => c.text.includes('lint')).id)
  assert.deepEqual(fs.readdirSync(path.dirname(candPath(root))).filter(n => /\.tmp$|\.corrupt$/.test(n)), [])
})
