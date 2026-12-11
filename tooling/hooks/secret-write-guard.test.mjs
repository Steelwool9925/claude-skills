// Tests for secret-write-guard (#16): blocks writes of secrets into .claude/handoff, .claude/plans and .claude/reports.
// All secrets are FAKE and assembled at run time.
import { test } from '../../map-codebase/harness.mjs'
import assert from 'node:assert/strict'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { evaluate, inScope } from './secret-write-guard.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const AWS = ['AKIA', 'IOSFODNN7', 'EXAMPLE'].join('')
const JWT = ['eyJ', 'hbGciOiJIUzI1NiJ9', '.eyJ', 'zdWIiOiJ4In0', '.', 'c2lnbmF0dXJlMTIz'].join('')
const PWD = ['Hunter', '2Pass', 'word!'].join('')
const BEGIN = ['-----BEGIN ', 'PRIVATE KEY-----'].join('')
const END = ['-----END ', 'PRIVATE KEY-----'].join('')
const HANDOFF = 'C:/proj/.claude/handoff/notes.md'
const out = r => (r && r.hookSpecificOutput) || {}
const write = (file_path, content) => ({ tool_name: 'Write', tool_input: { file_path, content } })

test('scope: only .claude/handoff, .claude/plans and .claude/reports (any separator, any case)', () => {
  for (const p of [HANDOFF, 'C:\\proj\\.claude\\plans\\FEATURE_PLAN_X.md', '/a/b/.claude/reports/T.md', '.claude/handoff/LEDGER.md', 'D:\\X\\.CLAUDE\\Handoff\\a.md']) assert.equal(inScope(p), true, p)
  for (const p of ['src/app.js', '.claude/maps/index.md', '.claude/settings.json', 'docs/.claude-handoff/x.md', '', null]) assert.equal(inScope(p), false, String(p))
})

test('high-confidence secret in a Write is denied; reason names line and label, never the value', () => {
  const o = out(evaluate(write(HANDOFF, `# notes\n\nkey ${AWS}\nfine`)))
  assert.equal(o.permissionDecision, 'deny')
  assert.match(o.permissionDecisionReason, /line 3/)
  assert.match(o.permissionDecisionReason, /aws-access-key/)
  assert.match(o.permissionDecisionReason, /\[REDACTED\]/)
  assert.equal(JSON.stringify(o).includes(AWS), false)
})

test('other high-confidence kinds: jwt, private key block, url credentials', () => {
  assert.equal(out(evaluate(write(HANDOFF, `token: ${JWT}`))).permissionDecision, 'deny')
  assert.equal(out(evaluate(write(HANDOFF, `${BEGIN}\nQUJD\n${END}`))).permissionDecision, 'deny')
  assert.equal(out(evaluate(write(HANDOFF, `db postgres://admin:${PWD}@host/app`))).permissionDecision, 'deny')
})

test('weak match asks; clean text, placeholders and prose pass', () => {
  assert.equal(out(evaluate(write(HANDOFF, `password = ${PWD}`))).permissionDecision, 'ask')
  assert.equal(evaluate(write(HANDOFF, '# Handoff\n- Secrets: no redactor exists yet; fixtures only\npassword = <your password>\nDB_PASSWORD=${DB_PASSWORD}')), null)
})

test('deny beats ask when a write holds both', () => {
  assert.equal(out(evaluate(write(HANDOFF, `password = ${PWD}\nk ${AWS}`))).permissionDecision, 'deny')
})

test('out of scope: the same content elsewhere is not this hook\'s business', () => {
  assert.equal(evaluate(write('src/app.js', `const k = '${AWS}'`)), null)
  assert.equal(evaluate({ tool_name: 'Read', tool_input: { file_path: HANDOFF } }), null)
})

test('Edit, MultiEdit and NotebookEdit scan only the new text', () => {
  assert.equal(out(evaluate({ tool_name: 'Edit', tool_input: { file_path: HANDOFF, old_string: AWS, new_string: 'masked' } })).permissionDecision, undefined)
  assert.equal(out(evaluate({ tool_name: 'Edit', tool_input: { file_path: HANDOFF, old_string: 'x', new_string: AWS } })).permissionDecision, 'deny')
  assert.equal(out(evaluate({ tool_name: 'MultiEdit', tool_input: { file_path: HANDOFF, edits: [{ old_string: 'a', new_string: 'b' }, { old_string: 'c', new_string: JWT }] } })).permissionDecision, 'deny')
  assert.equal(out(evaluate({ tool_name: 'NotebookEdit', tool_input: { notebook_path: '/p/.claude/reports/n.ipynb', new_source: AWS } })).permissionDecision, 'deny')
})

test('fail closed in scope: redactor missing or scan throwing is a deny; out of scope stays silent', () => {
  assert.equal(out(evaluate(write(HANDOFF, 'x'), { redactor: null })).permissionDecision, 'deny')
  assert.equal(evaluate(write('src/a.js', 'x'), { redactor: null }), null)
  const o = out(evaluate(write(HANDOFF, `k ${AWS}`), { redactor: { scanSecrets () { throw new Error('boom') } } }))
  assert.equal(o.permissionDecision, 'deny')
  assert.equal(JSON.stringify(o).includes(AWS), false)
})

test('process: garbage stdin exits 0 silently; a real secret write is denied end to end', () => {
  const run = input => spawnSync('node', [path.join(HERE, 'secret-write-guard.mjs')], { input, encoding: 'utf8' })
  const g = run('not json')
  assert.equal(g.status, 0)
  assert.equal(g.stdout, '')
  const r = run(JSON.stringify(write(HANDOFF, `k ${AWS}`)))
  assert.equal(r.status, 0)
  assert.equal(JSON.parse(r.stdout).hookSpecificOutput.permissionDecision, 'deny')
  assert.equal(r.stdout.includes(AWS), false)
})
