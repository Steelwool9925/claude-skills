// test-gate.mjs — the approved test plan and the adequacy gate for test-feature, as code.
//
// test-feature writes `.claude/reports/TEST_PLAN_<Name>.md` BEFORE it runs anything, the user approves it,
// and the run's verdicts go into the report:
//
//   TEST_PLAN                                              TEST_REPORT
//   ## Standard use    - SU1 | <step + expected result>    ## Checklist results
//   ## Scenarios       - S1  | <source> | <given/when/then>   - T1 | PASS | by=claude | <evidence>
//   ## Checklist       - [ ] T1 | auto | SU1,S1 | `<check>` | expected: <exact result>
//   Approved: <ISO date> by user                           ## Deviations
//                                                            - D1 | <what differs> | resolution=open|code-wrong|description-wrong
//
// "Tested adequately" is then a computation, not a feeling (`gate`): the plan is approved, every checklist item has
// a PASS or FAIL verdict with evidence (a `user` item marked by the user), every standard-use step and scenario is
// covered by at least one item, and no deviation from the user's description is still open. The feature may be
// called ship-ready only when it is adequate AND nothing failed. Pure functions plus two file readers.
import fs from 'node:fs'
import { lintCheck } from './milestone-gate.mjs'

const ITEM = /^- \[[ xX]\] T(\d+) \| (auto|user) \| ((?:SU|S)\d+(?:\s*,\s*(?:SU|S)\d+)*) \| (.+?) \| expected: (.+?)\s*$/
const ITEM_LIKE = /^- \[[ xX]\] T\d+/
const SU = /^- (SU\d+) \| (.+?)\s*$/
const SCEN = /^- (S\d+) \| (.+?) \| (.+?)\s*$/
const RESULT = /^- T(\d+) \| (PASS|FAIL|BLOCKED) \| by=(claude|user) \| (.*?)\s*$/
const DEVIATION = /^- (D\d+) \| .+ \| resolution=(open|code-wrong|description-wrong)\s*$/

function sections (text) {
  const out = {}
  let cur = null
  for (const raw of String(text || '').split(/\r?\n/)) {
    const h = raw.match(/^## (.+?)\s*$/)
    if (h) { cur = h[1].toLowerCase(); out[cur] = []; continue }
    if (cur) out[cur].push(raw.replace(/^\s+/, ''))
  }
  return out
}

/** `{ approved, standardUse: [{id,text}], scenarios: [{id,source,text}], items: [{id,kind,covers:[],check,expected}], malformed: [line] }`. */
export function parseTestPlan (planText) {
  const sec = sections(planText)
  const approved = /^Approved: \S.* by user\s*$/m.test(String(planText || ''))
  const standardUse = (sec['standard use'] || []).map(l => l.match(SU)).filter(Boolean).map(m => ({ id: m[1], text: m[2] }))
  const scenarios = (sec.scenarios || []).map(l => l.match(SCEN)).filter(Boolean).map(m => ({ id: m[1], source: m[2], text: m[3] }))
  const items = []
  const malformed = []
  for (const l of sec.checklist || []) {
    if (!ITEM_LIKE.test(l)) continue
    const m = l.match(ITEM)
    if (m) items.push({ id: `T${m[1]}`, kind: m[2], covers: m[3].split(',').map(s => s.trim()), check: m[4], expected: m[5] })
    else malformed.push(l)
  }
  return { approved, standardUse, scenarios, items, malformed }
}

/**
 * Lints a test plan before it is shown to the user: `{ ok, problems: [{ id?, problem }], counts }`.
 * Fails on a missing section, malformed or duplicate item lines, items covering an id that does not exist, a
 * standard-use step or scenario no item covers, and vague or unobservable expected results.
 */
export function lintTestPlanText (planText) {
  const p = parseTestPlan(planText)
  const problems = []
  if (!p.standardUse.length) problems.push({ problem: 'no "Standard use" steps (- SU1 | <step and expected result>)' })
  if (!p.scenarios.length) problems.push({ problem: 'no "Scenarios" (- S1 | <source> | <given / when / then>)' })
  if (!p.items.length) problems.push({ problem: 'no "Checklist" items' })
  for (const l of p.malformed) problems.push({ problem: `malformed checklist line (expected "- [ ] T<n> | auto|user | S1,SU1 | <check> | expected: <result>"): ${l.slice(0, 80)}` })
  const known = new Set([...p.standardUse.map(s => s.id), ...p.scenarios.map(s => s.id)])
  const seen = new Set()
  for (const it of p.items) {
    if (seen.has(it.id)) problems.push({ id: it.id, problem: 'duplicate item id' })
    seen.add(it.id)
    for (const c of it.covers) if (!known.has(c)) problems.push({ id: it.id, problem: `covers ${c}, which is not a listed standard-use step or scenario` })
    if (it.check.trim().length < 6) problems.push({ id: it.id, problem: 'check is too short to say what is run or done' })
    for (const pr of lintCheck(it.expected)) problems.push({ id: it.id, problem: `expected result ${pr}` })
  }
  const covered = new Set(p.items.flatMap(i => i.covers))
  for (const id of known) if (!covered.has(id)) problems.push({ id, problem: 'no checklist item covers it' })
  return { ok: problems.length === 0, problems, counts: { standardUse: p.standardUse.length, scenarios: p.scenarios.length, items: p.items.length } }
}

export function lintTestPlan (planPath) {
  return lintTestPlanText(fs.readFileSync(planPath, 'utf8'))
}

/** Latest verdict per item and the deviations from a report: `{ results: { T1: { status, by, evidence } }, deviations: [{id, resolution}] }`. */
export function parseResults (reportText) {
  const sec = sections(reportText)
  const results = {}
  for (const l of sec['checklist results'] || []) {
    const m = l.match(RESULT)
    if (m) results[`T${m[1]}`] = { status: m[2], by: m[3], evidence: m[4] }
  }
  const deviations = (sec.deviations || []).map(l => l.match(DEVIATION)).filter(Boolean).map(m => ({ id: m[1], resolution: m[2] }))
  return { results, deviations }
}

/**
 * `{ approved, total, pass, fail, blocked, pending, needsUser, uncovered, openDeviations, codeWrong, adequate, ok }`.
 * `adequate`: approved, at least one item, nothing pending/blocked, every user item marked by the user, every
 * standard-use step and scenario covered, no open deviation. `ok` (ship-ready): adequate, no FAIL and no
 * deviation settled as `code-wrong`.
 */
export function gate ({ testPlanText, reportText }) {
  const p = parseTestPlan(testPlanText)
  const { results, deviations } = parseResults(reportText)
  const pass = []
  const fail = []
  const blocked = []
  const pending = []
  const needsUser = []
  for (const it of p.items) {
    const r = results[it.id]
    if (!r || (r.status !== 'BLOCKED' && !r.evidence.trim())) { pending.push(it.id); continue }
    if (r.status === 'BLOCKED') { blocked.push(it.id); continue }
    if (it.kind === 'user' && r.by !== 'user') { needsUser.push(it.id); continue }
    ;(r.status === 'PASS' ? pass : fail).push(it.id)
  }
  const covered = new Set(p.items.flatMap(i => i.covers))
  const uncovered = [...p.standardUse, ...p.scenarios].map(x => x.id).filter(id => !covered.has(id))
  const openDeviations = deviations.filter(d => d.resolution === 'open').map(d => d.id)
  const codeWrong = deviations.filter(d => d.resolution === 'code-wrong').map(d => d.id)
  const adequate = p.approved && p.items.length > 0 && !pending.length && !blocked.length && !needsUser.length && !uncovered.length && !openDeviations.length
  return {
    approved: p.approved,
    total: p.items.length,
    pass: pass.length,
    fail,
    blocked,
    pending,
    needsUser,
    uncovered,
    openDeviations,
    codeWrong,
    adequate,
    ok: adequate && !fail.length && !codeWrong.length
  }
}

export function gateFiles (testPlanPath, reportPath) {
  const read = f => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : '')
  return gate({ testPlanText: read(testPlanPath), reportText: read(reportPath) })
}

/** One plain sentence on what keeps a run from being adequate or ship-ready. */
export function formatGate (g) {
  if (g.ok) return `adequate and clean: ${g.pass}/${g.total} items PASS, no deviations open`
  const parts = []
  if (!g.approved) parts.push('the test plan is not approved by the user (no "Approved: <date> by user" line)')
  if (!g.total) parts.push('the test plan has no checklist items')
  if (g.pending.length) parts.push(`no verdict yet for ${g.pending.join(', ')}`)
  if (g.blocked.length) parts.push(`could not run: ${g.blocked.join(', ')}`)
  if (g.needsUser.length) parts.push(`user-observed items the user has not marked: ${g.needsUser.join(', ')}`)
  if (g.uncovered.length) parts.push(`not covered by any item: ${g.uncovered.join(', ')}`)
  if (g.openDeviations.length) parts.push(`open deviations from the user's description: ${g.openDeviations.join(', ')}`)
  if (g.adequate) parts.push('testing is adequate')
  if (g.fail.length) parts.push(`FAIL: ${g.fail.join(', ')}`)
  if (g.codeWrong.length) parts.push(`deviations settled as code-wrong: ${g.codeWrong.join(', ')}`)
  return `${g.adequate ? 'adequate but not clean' : 'not adequate'}: ${parts.join('; ')}`
}
