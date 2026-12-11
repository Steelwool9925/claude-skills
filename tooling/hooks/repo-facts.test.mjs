// Tests for hook #18 (repo-facts): SessionStart injection rules, command learning, secret handling, fail-open.
import { test } from '../../map-codebase/harness.mjs'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import * as RF from '../lib/repo-facts.mjs'
import { evaluate } from './repo-facts.mjs'
import { loadConfig } from './lib.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const HOOK = path.join(HERE, 'repo-facts.mjs')
const tmp = p => fs.mkdtempSync(path.join(os.tmpdir(), p))
const project = () => { const r = tmp('rfh-proj-'); fs.mkdirSync(path.join(r, '.git')); return r }
const factsPath = r => path.join(r, '.claude', 'facts.md')
const candPath = r => path.join(r, '.claude', 'learned', 'facts-candidates.json')
const GHP = 'ghp_' + 'a1B2c3D4e5'.repeat(4).slice(0, 36) // synthetic
const SECRET_CMD = `TOKEN=${GHP} npm test`

function withState (fn) {
  const prev = process.env.CLAUDE_HOOKS_STATE_DIR
  process.env.CLAUDE_HOOKS_STATE_DIR = tmp('rfh-state-')
  try { return fn(process.env.CLAUDE_HOOKS_STATE_DIR) } finally {
    if (prev === undefined) delete process.env.CLAUDE_HOOKS_STATE_DIR
    else process.env.CLAUDE_HOOKS_STATE_DIR = prev
  }
}

const start = (root, source, extra = {}) => ({ hook_event_name: 'SessionStart', session_id: 's1', cwd: root, source, ...extra })
const shell = (root, command, ok, extra = {}) => ({
  hook_event_name: ok ? 'PostToolUse' : 'PostToolUseFailure', session_id: 's1', prompt_id: 'p1', cwd: root,
  tool_name: 'Bash', tool_input: { command }, ...(ok ? { tool_response: { stdout: '' } } : { error: 'Exit code 1', is_interrupt: false }), ...extra
})
const writeFacts = (root, lines) => { fs.mkdirSync(path.dirname(factsPath(root)), { recursive: true }); fs.writeFileSync(factsPath(root), lines.join('\n') + '\n') }
const cands = root => (fs.existsSync(candPath(root)) ? Object.values(JSON.parse(fs.readFileSync(candPath(root), 'utf8')).candidates) : [])

// ------------------------------------------------------------------ config

test('repo-facts hook: config defaults enabled and the shipped config carries the tunables', () => {
  assert.equal(loadConfig(path.join(os.tmpdir(), 'no-such-config.json')).facts.enabled, true)
  const cfg = loadConfig().facts
  assert.equal(cfg.enabled, true)
  assert.equal(cfg.minSessions, RF.FACT_DEFAULTS.minSessions)
  assert.equal(cfg.windowCommands, RF.FACT_DEFAULTS.windowCommands)
  assert.equal(cfg.maxFacts, RF.FACT_DEFAULTS.maxFacts)
  assert.equal(cfg.maxChars, RF.FACT_DEFAULTS.maxChars)
})

// ------------------------------------------------------------------ SessionStart

test('repo-facts hook: startup and clear inject the promoted facts, resume and compact do not', () => withState(() => {
  const root = project()
  writeFacts(root, ['# Repo facts', '- `npm test` works here (build/test) <!-- repo-facts:abcd1234 -->'])
  for (const source of ['startup', 'clear']) {
    const out = evaluate(start(root, source), {})
    assert.equal(out.hookSpecificOutput.hookEventName, 'SessionStart', source)
    assert.match(out.hookSpecificOutput.additionalContext, /`npm test` works here/, source)
  }
  for (const source of ['resume', 'compact', undefined, 'other']) assert.equal(evaluate(start(root, source), {}), null, String(source))
}))

test('repo-facts hook: injection is capped at 4 facts and about 600 characters', () => withState(() => {
  const root = project()
  writeFacts(root, Array.from({ length: 8 }, (_, i) => `- fact ${i} ${'x'.repeat(100)}`))
  const lines = evaluate(start(root, 'startup'), {}).hookSpecificOutput.additionalContext.split('\n').filter(l => l.startsWith('- '))
  assert.equal(lines.length, 4)
  writeFacts(root, ['- ' + 'a'.repeat(400), '- ' + 'b'.repeat(400)])
  const two = evaluate(start(root, 'startup'), {}).hookSpecificOutput.additionalContext.split('\n').filter(l => l.startsWith('- '))
  assert.equal(two.length, 1)
}))

test('repo-facts hook: no facts file, no git repo or a disabled hook means no output', () => withState(() => {
  const root = project()
  assert.equal(evaluate(start(root, 'startup'), {}), null)
  writeFacts(root, ['- a fact'])
  assert.equal(evaluate(start(root, 'startup'), { cfg: { enabled: false } }), null)
  const bare = tmp('rfh-bare-')
  fs.mkdirSync(path.join(bare, '.claude'))
  fs.writeFileSync(path.join(bare, '.claude', 'facts.md'), '- a fact\n')
  assert.equal(evaluate(start(bare, 'startup'), {}), null)
}))

test('repo-facts hook: a secret-bearing fact line is never injected', () => withState(() => {
  const root = project()
  writeFacts(root, [`- run \`${SECRET_CMD}\``, '- safe fact'])
  const text = evaluate(start(root, 'startup'), {}).hookSpecificOutput.additionalContext
  assert.ok(!text.includes(GHP))
  assert.ok(text.includes('- safe fact'))
}))

// ------------------------------------------------------------------ learning

test('repo-facts hook: successful build/test commands across 3 sessions make one ready candidate', () => withState(() => {
  const root = project()
  for (const sid of ['s1', 's2', 's3']) assert.equal(evaluate(shell(root, 'npm test', true, { session_id: sid }), {}), null)
  const c = cands(root)
  assert.equal(c.length, 1)
  assert.equal(c[0].cmd, 'npm test')
  assert.equal(RF.list(root)[0].ready, true)
}))

test('repo-facts hook: a failure followed by a same-program success in one turn stages a fix', () => withState(() => {
  const root = project()
  assert.equal(evaluate(shell(root, 'npm start', false), {}), null)
  assert.equal(evaluate(shell(root, 'npm run dev', true), {}), null)
  const fix = cands(root).find(c => c.kind === 'fix')
  assert.ok(fix)
  assert.equal(fix.from, 'npm start')
  assert.equal(fix.cmd, 'npm run dev')
}))

test('repo-facts hook: pairing does not cross a turn boundary', () => withState(() => {
  const root = project()
  evaluate(shell(root, 'npm start', false, { prompt_id: 'p1' }), {})
  evaluate(shell(root, 'npm run dev', true, { prompt_id: 'p2' }), {})
  assert.equal(cands(root).find(c => c.kind === 'fix'), undefined)
}))

test('repo-facts hook: PowerShell results are learned like Bash', () => withState(() => {
  const root = project()
  evaluate(shell(root, 'dotnet build', true, { tool_name: 'PowerShell' }), {})
  assert.equal(cands(root).length, 1)
}))

test('repo-facts hook: interrupts and non-shell tools are ignored', () => withState(() => {
  const root = project()
  evaluate(shell(root, 'npm test', false, { is_interrupt: true }), {})
  evaluate({ ...shell(root, 'npm test', true), tool_name: 'Edit', tool_input: { file_path: 'a.js' } }, {})
  evaluate({ ...shell(root, 'npm test', true), tool_name: 'Read' }, {})
  assert.equal(fs.existsSync(candPath(root)), false)
}))

test('repo-facts hook: a secret-bearing command reaches neither the candidate store nor the pairing state', () => withState(dir => {
  const root = project()
  evaluate(shell(root, SECRET_CMD, false), {})
  evaluate(shell(root, SECRET_CMD, true), {})
  evaluate(shell(root, 'npm run other', true), {}) // would pair with the failure if it had been tracked
  assert.ok(!(fs.existsSync(candPath(root)) && fs.readFileSync(candPath(root), 'utf8').includes(GHP)))
  assert.equal(cands(root).find(c => c.kind === 'fix'), undefined)
  for (const f of fs.readdirSync(dir)) assert.ok(!fs.readFileSync(path.join(dir, f), 'utf8').includes(GHP), `${f} leaked the secret`)
}))

test('repo-facts hook: outside a git repo it writes nothing', () => withState(() => {
  const bare = tmp('rfh-bare-')
  assert.equal(evaluate(shell(bare, 'npm test', true), {}), null)
  assert.deepEqual(fs.readdirSync(bare), [])
}))

test('repo-facts hook: it never writes .claude/facts.md, however often a command is seen', () => withState(() => {
  const root = project()
  for (let i = 1; i <= 6; i++) evaluate(shell(root, 'npm test', true, { session_id: `s${i}` }), {})
  assert.equal(RF.list(root)[0].ready, true)
  assert.equal(fs.existsSync(factsPath(root)), false)
}))

test('repo-facts hook: a disabled hook learns nothing', () => withState(() => {
  const root = project()
  evaluate(shell(root, 'npm test', true), { cfg: { enabled: false } })
  assert.equal(fs.existsSync(candPath(root)), false)
}))

test('repo-facts hook: garbage input and unknown events return null', () => withState(() => {
  for (const x of [null, undefined, 'x', 5, {}, { hook_event_name: 'Nope', cwd: os.tmpdir() }, { hook_event_name: 'PostToolUse' }]) assert.equal(evaluate(x, {}), null)
  const root = project()
  assert.equal(evaluate({ ...shell(root, 'npm test', true), session_id: undefined }, {}), null)
  assert.equal(evaluate({ ...shell(root, '', true) }, {}), null)
  assert.equal(evaluate({ ...shell(root, 'npm test', true), tool_input: null }, {}), null)
}))

// ------------------------------------------------------------------ process

test('repo-facts hook: as a process it fails open (garbage stdin, exit 0, no output)', () => {
  for (const input of ['not json', '', '[1]', '{"hook_event_name":"SessionStart"}']) {
    const r = spawnSync(process.execPath, [HOOK], { input, encoding: 'utf8', timeout: 10000, windowsHide: true, cwd: os.tmpdir() })
    assert.equal(r.status, 0)
    assert.equal(r.stdout, '')
  }
})

test('repo-facts hook: as a process SessionStart prints the facts and a command result stages a candidate', () => {
  const root = project()
  writeFacts(root, ['- `npm test` works here (build/test)'])
  const env = { ...process.env, CLAUDE_HOOKS_STATE_DIR: tmp('rfh-state-') }
  const send = i => spawnSync(process.execPath, [HOOK], { input: JSON.stringify(i), encoding: 'utf8', timeout: 10000, windowsHide: true, cwd: os.tmpdir(), env })
  const r = send(start(root, 'startup'))
  assert.equal(r.status, 0)
  assert.match(JSON.parse(r.stdout).hookSpecificOutput.additionalContext, /`npm test` works here/)
  assert.equal(send(start(root, 'resume')).stdout, '')
  const p = send(shell(root, 'dotnet build', true))
  assert.equal(p.status, 0)
  assert.equal(p.stdout, '')
  assert.equal(cands(root).length, 1)
})
