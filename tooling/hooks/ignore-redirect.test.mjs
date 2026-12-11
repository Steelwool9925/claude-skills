// Tests for ignore-guard's redacted-read redirect and Bash read-verb policy (hook #4, M2 of the secrets redactor).
// Fixtures are created inside the test process in a temp dir; every secret is FAKE and assembled at run time.
import { test } from '../../map-codebase/harness.mjs'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { evaluate, matchIgnored } from './ignore-guard.mjs'

const PWD = ['Hunter', '2Pass', 'word!'].join('')
const AWS = ['AKIA', 'IOSFODNN7', 'EXAMPLE'].join('')
const mk = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ig-redirect-'))
const out = r => (r && r.hookSpecificOutput) || {}

function fixture () {
  const dir = mk()
  const tmpRoot = path.join(dir, 'redacted-root')
  const envFile = path.join(dir, '.env')
  fs.writeFileSync(envFile, `HOST=localhost\nDB_PASSWORD=${PWD}\nKEY=${AWS}\n`)
  return { dir, tmpRoot, envFile, deps: { tmpRoot } }
}
const read = (p, extra = {}) => ({ tool_name: 'Read', tool_input: { file_path: p, ...extra }, session_id: 'sess-1', cwd: os.tmpdir() })
const bash = (command, cwd = os.tmpdir()) => ({ tool_name: 'Bash', tool_input: { command }, session_id: 'sess-1', cwd })

test('Read of an ignored file is redirected to a redacted copy, other input fields kept', () => {
  const f = fixture()
  const o = out(evaluate(read(f.envFile, { offset: 2, limit: 5 }), [], f.deps))
  assert.equal(o.permissionDecision, 'allow')
  const copy = o.updatedInput.file_path
  assert.ok(copy.startsWith(f.tmpRoot), copy)
  assert.equal(o.updatedInput.offset, 2)
  assert.equal(o.updatedInput.limit, 5)
  const text = fs.readFileSync(copy, 'utf8')
  assert.ok(text.includes('HOST=localhost') && text.includes('DB_PASSWORD=[REDACTED]'))
  assert.equal(JSON.stringify(o).includes(PWD) || JSON.stringify(o).includes(AWS), false)
  assert.equal(text.includes(PWD) || text.includes(AWS), false)
  assert.match(o.additionalContext, /REDACTED copy of/)
  assert.match(o.additionalContext, /2, 3|2,3|lines? 2/)
})

test('the redacted copy lives outside the project and its name matches no ignore pattern', () => {
  const f = fixture()
  const copy = out(evaluate(read(f.envFile), [], f.deps)).updatedInput.file_path
  assert.equal(matchIgnored(copy, []), null)
  assert.equal(path.dirname(path.dirname(copy)), f.tmpRoot)
})

test('Read of a normal file is untouched', () => {
  const f = fixture()
  const p = path.join(f.dir, 'notes.md')
  fs.writeFileSync(p, 'hi')
  assert.equal(evaluate(read(p), [], f.deps), null)
})

test('Read of an ignored path that does not exist falls back to ask', () => {
  const f = fixture()
  assert.equal(out(evaluate(read(path.join(f.dir, 'missing', '.env')), [], f.deps)).permissionDecision, 'ask')
})

test('fail closed: binary store, oversize, redactor missing, redactor throwing are all denied', () => {
  const f = fixture()
  const pfx = path.join(f.dir, 'a.pfx')
  fs.writeFileSync(pfx, Buffer.from([1, 2, 3]))
  assert.equal(out(evaluate(read(pfx), [], f.deps)).permissionDecision, 'deny')
  assert.equal(out(evaluate(read(f.envFile), [], { ...f.deps, redactor: null })).permissionDecision, 'deny')
  const boom = { redactBuffer () { throw new Error('boom') } }
  const o = out(evaluate(read(f.envFile), [], { ...f.deps, redactor: boom }))
  assert.equal(o.permissionDecision, 'deny')
  assert.equal(JSON.stringify(o).includes(PWD), false)
})

test('copies older than an hour are swept; fresh ones kept', () => {
  const f = fixture()
  const oldDir = path.join(f.tmpRoot, 'old-session')
  fs.mkdirSync(oldDir, { recursive: true })
  const stale = path.join(oldDir, 'r-stale.txt')
  fs.writeFileSync(stale, 'x')
  const past = new Date(Date.now() - 2 * 3600 * 1000)
  fs.utimesSync(stale, past, past)
  const copy = out(evaluate(read(f.envFile), [], f.deps)).updatedInput.file_path
  assert.equal(fs.existsSync(stale), false)
  assert.equal(fs.existsSync(copy), true)
})

test('Bash read verbs on an ignored path are denied with a pointer to the redactor CLI', () => {
  for (const c of ['cat .env', 'type C:\\proj\\.env', 'Get-Content .env', 'grep PASSWORD .env', 'head -n 5 ./appsettings.json', 'cat < .env', 'sed -n 1p .aws/credentials',
    'cp .env /tmp/x', 'FOO=1 cat .env', '/usr/bin/cat secrets/a.txt', 'cat ok.txt && cat .env']) {
    const o = out(evaluate(bash(c), []))
    assert.equal(o.permissionDecision, 'deny', c)
    assert.match(o.permissionDecisionReason, /redactor\.read/, c)
  }
})

test('Bash non-read uses of an ignored path keep ask; unrelated commands pass', () => {
  for (const c of ['ls .env', 'rm .env', 'echo hi > .env', 'node run.js .env']) assert.equal(out(evaluate(bash(c), [])).permissionDecision, 'ask', c)
  for (const c of ['git status', 'cat README.md', 'ls src']) assert.equal(evaluate(bash(c), []), null, c)
})

test('the redactor CLI segment is exempt, but only that segment', () => {
  const cli = `node ~/.claude/skills/tooling/cli.mjs redactor.read '["/p/.env"]'`
  assert.equal(evaluate(bash(cli), []), null)
  assert.equal(evaluate(bash(cli.replace('~/.claude/skills', 'C:/Users/x/.claude/skills')), []), null)
  assert.equal(out(evaluate(bash(`${cli} && cat .env`), [])).permissionDecision, 'deny')
  assert.equal(out(evaluate(bash(`${cli} extra .env`), [])).permissionDecision, 'ask')
  assert.equal(out(evaluate(bash(`node ~/.claude/skills/tooling/cli.mjs ledger.append .env`), [])).permissionDecision, 'ask')
})

test('Edit, Write and Grep on ignored paths still ask', () => {
  const f = fixture()
  for (const tool_input of [{ file_path: f.envFile }]) {
    for (const tool_name of ['Edit', 'Write']) assert.equal(out(evaluate({ tool_name, tool_input, cwd: f.dir }, [], f.deps)).permissionDecision, 'ask', tool_name)
  }
  assert.equal(out(evaluate({ tool_name: 'Grep', tool_input: { pattern: 'x', path: f.envFile }, cwd: f.dir }, [], f.deps)).permissionDecision, 'ask')
})
