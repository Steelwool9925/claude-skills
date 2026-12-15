// Tests for approval-gate (#19): no APPROVED ledger line while the milestone's checklist is incomplete.
import { test } from '../../map-codebase/harness.mjs'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { evaluate, approvalsIn } from './approval-gate.mjs'
import { checkLine } from '../lib/ledger.mjs'

const PLAN = [
  '## Tier 1 — Status Quo (chosen)', '### Milestones',
  '**M1 — Endpoint**',
  '- [ ] M1.1 | auto | `npm test` exits 0 and prints "6 passed"',
  '- [ ] M1.2 | user | Open /import and upload samples/ok.csv: the page shows "12 imported"',
  '**M2 — Report**',
  '- [ ] M2.1 | auto | `node report.js` prints "total=42"',
  '## Contingency'
].join('\n')
const ach = (item, by = 'claude') => checkLine({ milestone: item.split('.')[0], item, status: 'ACHIEVED', by, evidence: 'seen' })
const out = r => (r && r.hookSpecificOutput) || {}

function setup (ledgerText) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apg-'))
  fs.writeFileSync(path.join(dir, 'FEATURE_PLAN_x.md'), PLAN)
  const file = path.join(dir, 'x.ledger.md')
  fs.writeFileSync(file, ledgerText)
  return { dir, file }
}

test('Write of a ledger with a new APPROVED line is denied while items are pending, naming them', () => {
  const { dir, file } = setup('plan: FEATURE_PLAN_x.md\n')
  const o = out(evaluate({ tool_name: 'Write', tool_input: { file_path: file, content: 'plan: FEATURE_PLAN_x.md\nAPPROVED | milestone=1 | by=user\n' } }))
  assert.equal(o.permissionDecision, 'deny')
  assert.match(o.permissionDecisionReason, /milestone 1 is not complete \(0\/2 achieved\)/)
  assert.match(o.permissionDecisionReason, /1\.1, 1\.2/)
  fs.rmSync(dir, { recursive: true, force: true })
})

test('the same write passes once the CHECK lines are in the ledger (also when they arrive in the same write)', () => {
  const full = ['plan: FEATURE_PLAN_x.md', ach('1.1'), ach('1.2', 'user')].join('\n') + '\n'
  const { dir, file } = setup(full)
  const approve = { tool_name: 'Edit', tool_input: { file_path: file, old_string: ach('1.2', 'user'), new_string: ach('1.2', 'user') + '\nAPPROVED | milestone=1 | by=user' } }
  assert.equal(evaluate(approve), null)
  const sameWrite = { tool_name: 'Write', tool_input: { file_path: file, content: full + 'APPROVED | milestone=1 | by=user\n' } }
  assert.equal(evaluate(sameWrite), null)
  fs.rmSync(dir, { recursive: true, force: true })
})

test('a user-observed item marked by claude still blocks', () => {
  const { dir, file } = setup(['plan: x', ach('1.1'), ach('1.2', 'claude')].join('\n') + '\n')
  const o = out(evaluate({ tool_name: 'Edit', tool_input: { file_path: file, old_string: 'plan: x', new_string: 'plan: x\nAPPROVED | milestone=1 | by=user' } }))
  assert.equal(o.permissionDecision, 'deny')
  assert.match(o.permissionDecisionReason, /user-observed items the user has not marked: 1\.2/)
  fs.rmSync(dir, { recursive: true, force: true })
})

test('MultiEdit, and a shell append that writes the line by hand, are gated; ledger.approve is left to its own gate', () => {
  const { dir, file } = setup('plan: x\n')
  const multi = { tool_name: 'MultiEdit', tool_input: { file_path: file, edits: [{ old_string: 'plan: x', new_string: 'plan: x\nAPPROVED | milestone=2 | by=user' }] } }
  assert.equal(out(evaluate(multi)).permissionDecision, 'deny')
  const echo = { tool_name: 'Bash', cwd: dir, tool_input: { command: `echo "APPROVED | milestone=1 | by=user" >> ${file.replace(/\\/g, '/')}` } }
  assert.equal(out(evaluate(echo)).permissionDecision, 'deny')
  const viaNode = { tool_name: 'Bash', cwd: dir, tool_input: { command: `node -e "appendLine('${file.replace(/\\/g, '/')}', approvedLine(1))"` } }
  assert.equal(out(evaluate(viaNode)).permissionDecision, 'deny')
  const sanctioned = { tool_name: 'Bash', cwd: dir, tool_input: { command: `node ~/.claude/skills/tooling/cli.mjs ledger.approve '["${file.replace(/\\/g, '/')}", 1]'` } }
  assert.equal(evaluate(sanctioned), null)
  fs.rmSync(dir, { recursive: true, force: true })
})

test('only NEW approvals are judged; other files, other lines and a missing plan pass', () => {
  const { dir, file } = setup('plan: x\nAPPROVED | milestone=1 | by=user\n')
  // rewriting the ledger with the old approval kept is not a new approval
  assert.equal(approvalsIn({ tool_name: 'Write', tool_input: { file_path: file, content: 'plan: x\nAPPROVED | milestone=1 | by=user\nSTAT | task=1 | tokens=5\n' } }), null)
  assert.equal(evaluate({ tool_name: 'Write', tool_input: { file_path: path.join(dir, 'notes.md'), content: 'APPROVED | milestone=2 | by=user' } }), null)
  assert.equal(evaluate({ tool_name: 'Edit', tool_input: { file_path: file, old_string: 'plan: x', new_string: 'plan: y' } }), null)
  const lone = path.join(dir, 'lone.ledger.md') // no FEATURE_PLAN_lone.md beside it
  fs.writeFileSync(lone, 'plan: none\n')
  assert.equal(evaluate({ tool_name: 'Write', tool_input: { file_path: lone, content: 'plan: none\nAPPROVED | milestone=1 | by=user\n' } }), null)
  assert.equal(evaluate(null), null)
  fs.rmSync(dir, { recursive: true, force: true })
})

test('CLAUDE_APPROVALGATE_SKIP=1 switches the hook off', () => {
  const { dir, file } = setup('plan: x\n')
  const input = { tool_name: 'Write', tool_input: { file_path: file, content: 'APPROVED | milestone=1 | by=user\n' } }
  process.env.CLAUDE_APPROVALGATE_SKIP = '1'
  try { assert.equal(evaluate(input), null) } finally { delete process.env.CLAUDE_APPROVALGATE_SKIP }
  assert.equal(out(evaluate(input)).permissionDecision, 'deny')
  fs.rmSync(dir, { recursive: true, force: true })
})
