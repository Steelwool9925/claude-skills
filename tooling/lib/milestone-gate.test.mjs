import { test } from '../../map-codebase/harness.mjs'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parseChecklist, lintCheck, lintPlanText, latestChecks, gate, formatGate, ledgerPlanPath, gateLedger } from './milestone-gate.mjs'
import { checkLine, check, approve, gateStatus } from './ledger.mjs'

const PLAN = [
  '# Plan', '',
  '## Tier 1 — Status Quo', '### Milestones',
  '**M1 — Tier one only**',
  '- [ ] M1.1 | auto | `npm test` exits 0 and prints "99 passed"', '',
  '## Tier 2 — Localized Optimization (chosen)', '### Milestones',
  '**M1 — Endpoint**',
  '- [ ] M1.1 | auto | `npm test -- barcode` exits 0 and prints "6 passed"',
  '- [ ] M1.2 | user | Open /assets/import and upload samples/ok.csv: the page shows "12 imported"',
  '> **HARD STOP.** Do not begin the next milestone.', '',
  '**M2 — Report**',
  '- [ ] M2.1 | auto | `curl -s -o /dev/null -w "%{http_code}" localhost:5000/report` prints 200', '',
  '## Contingency', 'nothing'
].join('\n')

const ach = (item, extra = {}) => checkLine({ milestone: item.split('.')[0], item, status: 'ACHIEVED', evidence: 'ran it', ...extra })

test('parseChecklist: reads only the chosen tier, with kinds and milestone numbers', () => {
  const p = parseChecklist(PLAN)
  assert.equal(p.tier, 2)
  assert.deepEqual(p.milestones, [1, 2])
  assert.deepEqual(p.items.map(i => `${i.item}:${i.kind}`), ['1.1:auto', '1.2:user', '2.1:auto'])
  assert.deepEqual(p.malformed, [])
  assert.equal(parseChecklist('## Tier 1 — x\n### Milestones\n').error, 'no-chosen-tier')
  assert.equal(parseChecklist('## Tier 1 — x (chosen)\ntext').error, 'malformed-plan')
})

test('parseChecklist: a checklist-looking line in the wrong format is reported, not dropped', () => {
  const p = parseChecklist(PLAN.replace('- [ ] M2.1 | auto |', '- [ ] M2.1 | automatic |'))
  assert.equal(p.items.some(i => i.item === '2.1'), false)
  assert.equal(p.malformed.length, 1)
})

test('lintCheck: vague words and anchorless wording are named; code spans and quotes are not scanned', () => {
  assert.deepEqual(lintCheck('`npm test` exits 0 and prints "6 passed"'), [])
  assert.match(lintCheck('The import works correctly, 12 rows')[0], /"works"/)
  assert.match(lintCheck('The page looks good in the browser')[0], /looks good/)
  assert.ok(lintCheck('The page shows the uploaded rows after import').some(p => /no observable result/.test(p)))
  assert.deepEqual(lintCheck('`grep -c should-not-exist out.txt` prints 0'), []) // "should" is inside a code span
  assert.ok(lintCheck('ok').some(p => /too short/.test(p)))
})

test('lintPlanText: a good plan passes; each kind of defect is named', () => {
  const good = lintPlanText(PLAN)
  assert.equal(good.ok, true)
  assert.equal(good.items, 3)
  const noM2 = lintPlanText(PLAN.replace(/- \[ \] M2\.1.*\n/, ''))
  assert.ok(noM2.problems.some(p => p.milestone === 2 && /no checklist items/.test(p.problem)))
  const dup = lintPlanText(PLAN.replace('M1.2 | user', 'M1.1 | user'))
  assert.ok(dup.problems.some(p => p.item === '1.1' && /duplicate/.test(p.problem)))
  const stray = lintPlanText(PLAN.replace('M2.1 | auto', 'M7.1 | auto'))
  assert.ok(stray.problems.some(p => /M7 is not in this tier/.test(p.problem)))
  const vague = lintPlanText(PLAN.replace('prints "6 passed"', 'works properly'))
  assert.ok(vague.problems.some(p => p.item === '1.1' && /interpretation/.test(p.problem)))
})

test('lintPlanText: a plan with no checklists at all is flagged legacy and fails', () => {
  const legacy = lintPlanText('## Tier 1 — x (chosen)\n### Milestones\n**M1 — a**\n- do things\n')
  assert.equal(legacy.ok, false)
  assert.equal(legacy.legacy, true)
})

test('latestChecks: the last line per item wins and evidence may hold anything', () => {
  const ledger = [
    checkLine({ milestone: 1, item: '1.1', status: 'NOT_ACHIEVED', evidence: '5 passed, 1 failed' }),
    checkLine({ milestone: 1, item: '1.1', status: 'ACHIEVED', evidence: 'exit 0 | 6 passed' })
  ].join('\n')
  const l = latestChecks(ledger)
  assert.equal(l['1.1'].status, 'ACHIEVED')
  assert.equal(l['1.1'].evidence, 'exit 0 / 6 passed') // " | " flattened by checkLine so fields stay parseable
})

test('checkLine: rejects missing evidence, unknown status or by, and an item from another milestone', () => {
  assert.throws(() => checkLine({ milestone: 1, item: '1.1', status: 'ACHIEVED', evidence: ' ' }), /missing evidence/)
  assert.throws(() => checkLine({ milestone: 1, item: '1.1', status: 'DONE', evidence: 'x' }), /unknown status/)
  assert.throws(() => checkLine({ milestone: 1, item: '1.1', status: 'ACHIEVED', by: 'bot', evidence: 'x' }), /unknown by/)
  assert.throws(() => checkLine({ milestone: 1, item: '2.1', status: 'ACHIEVED', evidence: 'x' }), /not <milestone>/)
  assert.equal(checkLine({ milestone: 2, item: '2.1', status: 'ACHIEVED', by: 'user', evidence: 'a\nb' }),
    'CHECK | milestone=2 | item=2.1 | status=ACHIEVED | by=user | evidence=a b')
})

test('gate: pending, NOT_ACHIEVED and unmarked user items each block; all achieved passes', () => {
  const g = ledger => gate({ planText: PLAN, ledgerText: ledger, milestone: 1 })
  const none = g('')
  assert.equal(none.ok, false)
  assert.deepEqual(none.pending, ['1.1', '1.2'])
  const failed = g(checkLine({ milestone: 1, item: '1.1', status: 'NOT_ACHIEVED', evidence: '1 failed' }) + '\n' + ach('1.2', { by: 'user' }))
  assert.deepEqual(failed.notAchieved, ['1.1'])
  const claudeMarkedUser = g(ach('1.1') + '\n' + ach('1.2')) // 1.2 is a user item but by=claude
  assert.equal(claudeMarkedUser.ok, false)
  assert.deepEqual(claudeMarkedUser.needsUser, ['1.2'])
  const done = g(ach('1.1') + '\n' + ach('1.2', { by: 'user' }))
  assert.equal(done.ok, true)
  assert.equal(done.achieved, 2)
  assert.match(formatGate(none), /0\/2 achieved.*1\.1, 1\.2/)
  // a later NOT_ACHIEVED overrides an earlier ACHIEVED
  assert.equal(g(ach('1.1') + '\n' + ach('1.2', { by: 'user' }) + '\n' + checkLine({ milestone: 1, item: '1.1', status: 'NOT_ACHIEVED', evidence: 'regressed' })).ok, false)
})

test('gate: legacy plans, unreadable plans and unknown milestones', () => {
  const legacy = '## Tier 1 — x (chosen)\n### Milestones\n**M1 — a**\n- do things\n'
  assert.deepEqual(gate({ planText: legacy, ledgerText: '', milestone: 1 }), { ok: true, milestone: 1, legacy: true })
  assert.equal(gate({ planText: 'no tiers', ledgerText: '', milestone: 1 }).skipped, 'no-chosen-tier')
  assert.equal(gate({ planText: PLAN, ledgerText: '', milestone: 9 }).reason, 'unknown-milestone')
  assert.equal(gate({ planText: PLAN.replace(/- \[ \] M2\.1.*\n/, ''), ledgerText: '', milestone: 2 }).reason, 'no-checklist')
})

test('ledger.approve: refuses until the checklist is achieved, then writes one APPROVED line', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-'))
  const ledger = path.join(dir, 'barcode.ledger.md')
  fs.writeFileSync(path.join(dir, 'FEATURE_PLAN_barcode.md'), PLAN)
  fs.writeFileSync(ledger, 'plan: FEATURE_PLAN_barcode.md\n')
  assert.equal(ledgerPlanPath(ledger), path.join(dir, 'FEATURE_PLAN_barcode.md'))
  assert.throws(() => approve(ledger, 1), /not approved: milestone 1 is not complete \(0\/2 achieved\)/)
  assert.equal(fs.readFileSync(ledger, 'utf8').includes('APPROVED'), false)
  check(ledger, 1, '1.1', 'ACHIEVED', 'claude', '`npm test -- barcode` exit 0, "6 passed"')
  assert.equal(gateStatus(ledger, 1).ok, false)
  check(ledger, 1, '1.2', 'ACHIEVED', 'user', 'user confirmed the page showed "12 imported"')
  assert.equal(gateStatus(ledger, 1).ok, true)
  assert.deepEqual(approve(ledger, 1), { ok: true, milestone: 1 })
  assert.match(fs.readFileSync(ledger, 'utf8'), /^APPROVED \| milestone=1 \| by=user$/m)
  assert.throws(() => approve(ledger, 2), /milestone 2 is not complete/)
  fs.rmSync(dir, { recursive: true, force: true })
})

test('ledger.approve: a plan with no checklists, or no plan beside the ledger, approves as before and says so', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-'))
  const ledger = path.join(dir, 'old.ledger.md')
  fs.writeFileSync(ledger, 'plan: FEATURE_PLAN_old.md\n')
  assert.match(approve(ledger, 1, 'roadmap-loop').note, /gate skipped: no-plan/)
  fs.writeFileSync(path.join(dir, 'FEATURE_PLAN_old.md'), '## Tier 1 — x (chosen)\n### Milestones\n**M1 — a**\n- do things\n')
  assert.match(approve(ledger, 1).note, /no checklists/)
  assert.match(fs.readFileSync(ledger, 'utf8'), /APPROVED \| milestone=1 \| by=roadmap-loop/)
  assert.equal(gateLedger(path.join(dir, 'none.ledger.md'), 1).skipped, 'no-plan')
  fs.rmSync(dir, { recursive: true, force: true })
})
