import { test } from '../../map-codebase/harness.mjs'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parseTestPlan, lintTestPlanText, parseResults, gate, gateFiles, formatGate } from './test-gate.mjs'

const PLAN = [
  '# Test Plan — demo', 'Plan: .claude/plans/FEATURE_PLAN_demo.md   Generated: 2026-12-15',
  'Approved: 2026-12-15 by user', '',
  '## Standard use',
  '- SU1 | A clerk uploads a .csv of assets and sees every row imported',
  '',
  '## Scenarios',
  '- S1 | unit test `ImportTests::ok_csv` | given a valid csv with 12 rows, when imported, then 12 assets exist',
  '- S2 | attack on S1 | given an empty file, when imported, then the user sees "File is empty"',
  '',
  '## Checklist',
  '- [ ] T1 | auto | SU1,S1 | `dotnet test --filter ImportTests` exits 0 | expected: prints "Passed: 6"',
  '- [ ] T2 | auto | S2 | POST an empty file to `/import` | expected: status 400 and body contains "File is empty"',
  '- [ ] T3 | user | SU1 | Open /import and upload samples/ok.csv | expected: the page shows "12 imported"'
].join('\n')

const res = (id, status = 'PASS', by = 'claude', ev = 'saw it') => `- ${id} | ${status} | by=${by} | ${ev}`
const report = (...lines) => ['# Test Report — demo', '## Checklist results', ...lines].join('\n')

test('parseTestPlan: standard use, scenarios, items with what they cover, and the approval line', () => {
  const p = parseTestPlan(PLAN)
  assert.equal(p.approved, true)
  assert.deepEqual(p.standardUse.map(s => s.id), ['SU1'])
  assert.deepEqual(p.scenarios.map(s => s.id), ['S1', 'S2'])
  assert.deepEqual(p.items.map(i => `${i.id}:${i.kind}:${i.covers.join('+')}`), ['T1:auto:SU1+S1', 'T2:auto:S2', 'T3:user:SU1'])
  assert.equal(parseTestPlan(PLAN.replace('Approved: 2026-12-15 by user\n', '')).approved, false)
})

test('lintTestPlanText: a good plan passes; each defect is named', () => {
  assert.deepEqual(lintTestPlanText(PLAN).counts, { standardUse: 1, scenarios: 2, items: 3 })
  assert.equal(lintTestPlanText(PLAN).ok, true)
  const uncovered = lintTestPlanText(PLAN.replace(/- \[ \] T2.*\n/, ''))
  assert.ok(uncovered.problems.some(p => p.id === 'S2' && /no checklist item covers/.test(p.problem)))
  const unknown = lintTestPlanText(PLAN.replace('| S2 | POST', '| S9 | POST'))
  assert.ok(unknown.problems.some(p => p.id === 'T2' && /S9, which is not/.test(p.problem)))
  const vague = lintTestPlanText(PLAN.replace('prints "Passed: 6"', 'works as expected'))
  assert.ok(vague.problems.some(p => p.id === 'T1' && /expected result/.test(p.problem)))
  const dup = lintTestPlanText(PLAN.replace('T3 | user', 'T1 | user'))
  assert.ok(dup.problems.some(p => p.id === 'T1' && /duplicate/.test(p.problem)))
  const bad = lintTestPlanText(PLAN.replace('| expected: status 400 and body contains "File is empty"', ''))
  assert.ok(bad.problems.some(p => /malformed checklist line/.test(p.problem)))
  assert.equal(lintTestPlanText('# nothing').ok, false)
})

test('parseResults: last verdict per item wins; deviations are read', () => {
  const r = parseResults(report(res('T1', 'FAIL'), res('T1', 'PASS'), '', '## Deviations', '- D1 | upload accepts .xlsx too | resolution=open'))
  assert.equal(r.results.T1.status, 'PASS')
  assert.deepEqual(r.deviations, [{ id: 'D1', resolution: 'open' }])
})

test('gate: every item needs a verdict with evidence, a user item needs by=user', () => {
  const g0 = gate({ testPlanText: PLAN, reportText: report() })
  assert.equal(g0.adequate, false)
  assert.deepEqual(g0.pending, ['T1', 'T2', 'T3'])
  const claudeOnUser = gate({ testPlanText: PLAN, reportText: report(res('T1'), res('T2'), res('T3', 'PASS', 'claude')) })
  assert.deepEqual(claudeOnUser.needsUser, ['T3'])
  assert.equal(claudeOnUser.adequate, false)
  const noEvidence = gate({ testPlanText: PLAN, reportText: report(res('T1', 'PASS', 'claude', ' '), res('T2'), res('T3', 'PASS', 'user')) })
  assert.deepEqual(noEvidence.pending, ['T1'])
  const blocked = gate({ testPlanText: PLAN, reportText: report(res('T1'), res('T2', 'BLOCKED', 'claude', 'no server'), res('T3', 'PASS', 'user')) })
  assert.deepEqual(blocked.blocked, ['T2'])
  assert.equal(blocked.adequate, false)
})

test('gate: adequate and ok only when approved, complete, covered and clean', () => {
  const all = report(res('T1'), res('T2'), res('T3', 'PASS', 'user'))
  const g = gate({ testPlanText: PLAN, reportText: all })
  assert.equal(g.adequate, true)
  assert.equal(g.ok, true)
  assert.match(formatGate(g), /3\/3 items PASS/)
  // not approved
  assert.equal(gate({ testPlanText: PLAN.replace('Approved: 2026-12-15 by user\n', ''), reportText: all }).adequate, false)
  // a FAIL is adequate (it was run) but not ok
  const failed = gate({ testPlanText: PLAN, reportText: report(res('T1'), res('T2', 'FAIL', 'claude', 'status 500'), res('T3', 'PASS', 'user')) })
  assert.equal(failed.adequate, true)
  assert.equal(failed.ok, false)
  assert.deepEqual(failed.fail, ['T2'])
  assert.match(formatGate(failed), /adequate but not clean.*FAIL: T2/)
  // an item no one covers makes it inadequate
  assert.equal(gate({ testPlanText: PLAN.replace(/- \[ \] T2.*\n/, ''), reportText: all }).adequate, false)
})

test('gate: an open deviation blocks adequacy, a code-wrong one blocks ok, description-wrong blocks neither', () => {
  const base = [res('T1'), res('T2'), res('T3', 'PASS', 'user')]
  const open = gate({ testPlanText: PLAN, reportText: report(...base, '', '## Deviations', '- D1 | accepts .xlsx | resolution=open') })
  assert.deepEqual(open.openDeviations, ['D1'])
  assert.equal(open.adequate, false)
  const wrong = gate({ testPlanText: PLAN, reportText: report(...base, '', '## Deviations', '- D1 | accepts .xlsx | resolution=code-wrong') })
  assert.equal(wrong.adequate, true)
  assert.equal(wrong.ok, false)
  const desc = gate({ testPlanText: PLAN, reportText: report(...base, '', '## Deviations', '- D1 | accepts .xlsx | resolution=description-wrong') })
  assert.equal(desc.ok, true)
})

test('gateFiles: reads both files; a missing report leaves everything pending', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-'))
  const plan = path.join(dir, 'TEST_PLAN_demo.md')
  fs.writeFileSync(plan, PLAN)
  const g = gateFiles(plan, path.join(dir, 'TEST_REPORT_demo.md'))
  assert.equal(g.pending.length, 3)
  assert.equal(g.ok, false)
  fs.rmSync(dir, { recursive: true, force: true })
})
