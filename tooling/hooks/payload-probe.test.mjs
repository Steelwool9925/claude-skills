// Tests for payload-probe (M3 throwaway): shape-only capture, repo-scoped, fails open.
import { test } from '../../map-codebase/harness.mjs'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { shape, record, evaluate } from './payload-probe.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PROBE = path.join(HERE, 'payload-probe.mjs')

/** A directory that looks like a checkout of the skills repo (what findSkillsRepo looks for). */
function fakeRepo () {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-repo-'))
  for (const d of ['tooling', 'map-codebase']) {
    fs.mkdirSync(path.join(root, d), { recursive: true })
    fs.writeFileSync(path.join(root, d, 'run-tests.mjs'), '')
  }
  return root
}
const shapesFile = root => path.join(root, '.claude', 'learned', 'payload-shapes.jsonl')

const SECRETS = ['SECRET-prompt-text-1', 'sk-ant-api03-SECRETKEYVALUE', 'C:\\Users\\someone\\private\\file.txt', 'password=hunter2']
const PAYLOAD = {
  session_id: 'abc-123-SECRET-session',
  transcript_path: 'C:\\Users\\someone\\private\\transcript.jsonl',
  cwd: 'C:\\somewhere',
  hook_event_name: 'PostToolUseFailure',
  tool_name: 'Bash',
  tool_input: { command: 'echo sk-ant-api03-SECRETKEYVALUE', timeout: 5000, run_in_background: false },
  tool_response: { stderr: 'password=hunter2', interrupted: false, exitCode: 1, lines: ['SECRET-prompt-text-1', 'x'] },
  prompt: 'SECRET-prompt-text-1'
}

test('probe: shape() keeps key names and types, never a value', () => {
  const s = shape(PAYLOAD)
  assert.equal(s.tool_input.command, 'string')
  assert.equal(s.tool_input.timeout, 'number')
  assert.equal(s.tool_input.run_in_background, 'boolean')
  assert.deepEqual(s.tool_response.lines, { type: 'array', length: 2, item: 'string' })
  assert.equal(shape(null), 'null')
  assert.deepEqual(shape([]), { type: 'array', length: 0, item: null })
  const out = JSON.stringify(s)
  for (const v of [...SECRETS, 'abc-123-SECRET-session', 'transcript.jsonl', 'somewhere']) assert.ok(!out.includes(v), `leaked: ${v}`)
})

test('probe: shape() is bounded in depth, key count and key length', () => {
  let deep = 'leaf-value-SECRET'
  for (let i = 0; i < 10; i++) deep = { n: deep }
  assert.ok(!JSON.stringify(shape(deep)).includes('leaf-value-SECRET'))
  const wide = {}
  for (let i = 0; i < 100; i++) wide['k' + i] = 'v'
  assert.equal(Object.keys(shape(wide)).length, 40)
  assert.equal(Object.keys(shape({ ['x'.repeat(500)]: 1 }))[0].length, 64)
})

test('probe: record() emits only enum values (event, SessionStart source, Bash tool), "other" otherwise', () => {
  const r = record(PAYLOAD, 'T')
  assert.equal(r.event, 'PostToolUseFailure')
  assert.equal(r.tool, 'Bash')
  assert.equal(r.source, undefined)
  assert.equal(record({ hook_event_name: 'SessionStart', source: 'resume' }, 'T').source, 'resume')
  assert.equal(record({ hook_event_name: 'SessionStart', source: 'SECRET-source' }, 'T').source, 'other')
  assert.equal(record({ hook_event_name: 'SECRET-event' }, 'T').event, 'other')
  assert.equal(record({ hook_event_name: 'PostToolUse', tool_name: 'mcp__secret__tool' }, 'T').tool, 'other')
  const out = JSON.stringify(record({ ...PAYLOAD, hook_event_name: 'SECRET-event', tool_name: 'SECRET-tool' }, 'T'))
  assert.ok(!out.includes('SECRET-event') && !out.includes('SECRET-tool'))
})

test('probe: evaluate() writes one shape-only JSONL line inside a skills repo, nothing value-like', () => {
  const root = fakeRepo()
  const sub = path.join(root, 'tooling', 'hooks')
  evaluate({ ...PAYLOAD, cwd: sub }, 'T1')
  evaluate({ hook_event_name: 'Stop', cwd: root }, 'T2')
  const text = fs.readFileSync(shapesFile(root), 'utf8')
  const lines = text.trim().split('\n').map(l => JSON.parse(l))
  assert.equal(lines.length, 2)
  assert.deepEqual(lines.map(l => l.event), ['PostToolUseFailure', 'Stop'])
  for (const v of [...SECRETS, 'abc-123-SECRET-session', 'transcript.jsonl']) assert.ok(!text.includes(v), `leaked: ${v}`)
})

test('probe: inert outside a skills repo (no files created) and on bad input', () => {
  const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-else-'))
  assert.equal(evaluate({ ...PAYLOAD, cwd: elsewhere }, 'T'), null)
  assert.ok(!fs.existsSync(path.join(elsewhere, '.claude')))
  assert.equal(evaluate(null), null)
  assert.equal(evaluate('not an object'), null)
})

test('probe: stops appending at the line cap', () => {
  const root = fakeRepo()
  fs.mkdirSync(path.dirname(shapesFile(root)), { recursive: true })
  fs.writeFileSync(shapesFile(root), '{}\n'.repeat(500))
  assert.equal(evaluate({ hook_event_name: 'Stop', cwd: root }, 'T'), null)
  assert.equal(fs.readFileSync(shapesFile(root), 'utf8').split('\n').filter(Boolean).length, 500)
})

test('probe: fails open as a process (garbage and empty stdin exit 0, silent stdout)', () => {
  for (const input of ['not json', '', '{"cwd": 5}', '[1,2]']) {
    // cwd is a scratch dir: a payload with no usable `cwd` falls back to the process cwd, which must
    // never be this repo, or the test would write into the real payload-shapes.jsonl.
    const r = spawnSync(process.execPath, [PROBE], { input, encoding: 'utf8', timeout: 10000, windowsHide: true, cwd: os.tmpdir() })
    assert.equal(r.status, 0)
    assert.equal(r.stdout, '')
  }
})

test('probe: as a process it writes the shape file in a skills repo and prints nothing', () => {
  const root = fakeRepo()
  const r = spawnSync(process.execPath, [PROBE], {
    input: JSON.stringify({ ...PAYLOAD, cwd: root }), encoding: 'utf8', timeout: 10000, windowsHide: true
  })
  assert.equal(r.status, 0)
  assert.equal(r.stdout, '')
  const text = fs.readFileSync(shapesFile(root), 'utf8')
  assert.equal(text.trim().split('\n').length, 1)
  for (const v of SECRETS) assert.ok(!text.includes(v), `leaked: ${v}`)
})
