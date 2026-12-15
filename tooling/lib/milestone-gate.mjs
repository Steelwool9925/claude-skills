// milestone-gate.mjs — acceptance checklists for plan milestones, as code.
//
// plan-feature writes, under each milestone of a tier, a checklist of concrete, verifiable items:
//   - [ ] M2.1 | auto | `dotnet test --filter BarcodeImport` exits 0 and prints "Passed: 6"
//   - [ ] M2.2 | user | Open /assets/import, upload samples/ok.csv: the page shows "12 imported"
// The plan's boxes stay unticked: status lives in the execute-plan ledger, one line per verdict,
//   CHECK | milestone=2 | item=2.1 | status=ACHIEVED | by=claude | evidence=<what was seen>
// and the LAST line for an item wins. A milestone may be approved only when every item of it is
// ACHIEVED, and every `user` item was marked by the user (`by=user`). This module holds the parse,
// the lint plan-feature runs on what it wrote, and the gate that `ledger.approve` and hook #19
// (approval-gate) both call, so the model and the hook can never disagree about "done".
// Pure functions plus two small file readers; no network, no model.
import fs from 'node:fs'
import path from 'node:path'

const ITEM = /^- \[[ xX]\] M(\d+)\.(\d+) \| (auto|user) \| (.+?)\s*$/
const ITEM_LIKE = /^- \[[ xX]\] M\d+\./
// Words that leave "done" up to interpretation. An item that needs one of these has not said what to look at.
const VAGUE = /\b(works?|working|correct|correctly|proper|properly|as expected|looks? (?:good|right|fine)|appropriate|appropriately|handles?|handled|successfully|should|etc|and so on|reasonabl[ey]|good|fine|nice|okay|user-friendly|intuitive|seamless(?:ly)?|robust)\b/i
// An observable anchor: a `code span`, a number, or a "quoted string".
const ANCHOR = /`[^`]+`|\d|"[^"]+"/

/** Chosen tier's `### Milestones` text, or `{ error }`. Same "(chosen)" convention as plan-pruning. */
function chosenMilestonesSection (planText) {
  const h = String(planText || '').match(/^## Tier (\d+)\b.*\((?:chosen|selected)\).*$/m)
  if (!h) return { error: 'no-chosen-tier' }
  const after = planText.slice(h.index + h[0].length)
  const next = after.match(/^## /m)
  const tier = next ? after.slice(0, next.index) : after
  const ms = tier.match(/^### Milestones\s*$/m)
  if (!ms) return { error: 'malformed-plan' }
  return { tier: Number(h[1]), text: tier.slice(ms.index) }
}

/**
 * `{ tier, milestones: [n], items: [{ milestone, item: 'N.k', kind, check }], malformed: [line] }`
 * for the chosen tier, or `{ error: 'no-chosen-tier' | 'malformed-plan' }`. `malformed` holds lines that look
 * like checklist items (`- [ ] M2.…`) but do not match the format, so the lint can name them.
 */
export function parseChecklist (planText) {
  const sec = chosenMilestonesSection(planText)
  if (sec.error) return { error: sec.error }
  const milestones = [...sec.text.matchAll(/^\*\*M(\d+)\s*—/gm)].map(m => Number(m[1]))
  const items = []
  const malformed = []
  for (const raw of sec.text.split(/\r?\n/)) {
    const line = raw.replace(/^\s+/, '')
    if (!ITEM_LIKE.test(line)) continue
    const m = line.match(ITEM)
    if (m) items.push({ milestone: Number(m[1]), item: `${m[1]}.${m[2]}`, kind: m[3], check: m[4] })
    else malformed.push(line)
  }
  return { tier: sec.tier, milestones, items, malformed }
}

/** Problems with one item's wording: `[]` when it names something concrete to run or look at. */
export function lintCheck (check) {
  const text = String(check || '')
  const problems = []
  // Code spans and quoted text are what gets checked, not our wording, so they are not scanned for vague words.
  const vague = text.replace(/`[^`]*`/g, ' ').replace(/"[^"]*"/g, ' ').match(VAGUE)
  if (vague) problems.push(`"${vague[0]}" leaves "done" to interpretation; state the exact result instead`)
  if (!ANCHOR.test(text)) problems.push('names no observable result; add the exact command, number, status code or text to look for')
  if (text.trim().length < 12) problems.push('too short to say what is checked and what result counts')
  return problems
}

/**
 * Lints a plan's checklists. `{ ok, legacy, tier, items, problems: [{ item?, milestone?, problem }] }`.
 * Fails when a milestone has no items, an id repeats, a line is malformed, an item names a milestone the tier
 * does not have, or an item's wording is vague. `legacy: true` means no item exists anywhere (a plan written
 * before checklists), which also fails here: plan-feature must not write such a plan any more.
 */
export function lintPlanText (planText) {
  const p = parseChecklist(planText)
  if (p.error) return { ok: false, problems: [{ problem: `cannot read the plan: ${p.error}` }] }
  const problems = []
  if (!p.items.length && !p.malformed.length) {
    return { ok: false, legacy: true, tier: p.tier, items: 0, problems: [{ problem: 'the chosen tier has no milestone checklists' }] }
  }
  for (const l of p.malformed) problems.push({ problem: `malformed checklist line (expected "- [ ] M<n>.<k> | auto|user | <check>"): ${l.slice(0, 80)}` })
  const seen = new Set()
  for (const it of p.items) {
    if (seen.has(it.item)) problems.push({ item: it.item, problem: 'duplicate item id' })
    seen.add(it.item)
    if (!p.milestones.includes(it.milestone)) problems.push({ item: it.item, problem: `milestone M${it.milestone} is not in this tier` })
    for (const pr of lintCheck(it.check)) problems.push({ item: it.item, problem: pr })
  }
  for (const n of p.milestones) {
    if (!p.items.some(i => i.milestone === n)) problems.push({ milestone: n, problem: `M${n} has no checklist items` })
  }
  return { ok: problems.length === 0, tier: p.tier, items: p.items.length, problems }
}

export function lintPlan (planPath) {
  return lintPlanText(fs.readFileSync(planPath, 'utf8'))
}

/** Latest verdict per item id from the ledger's CHECK lines: `{ '2.1': { status, by, evidence } }`. */
export function latestChecks (ledgerText) {
  const out = {}
  for (const line of String(ledgerText || '').split(/\r?\n/)) {
    if (!line.startsWith('CHECK |')) continue
    const ev = line.indexOf(' | evidence=')
    const head = ev === -1 ? line : line.slice(0, ev)
    const f = Object.fromEntries([...head.matchAll(/(\w+)=([^|\s]+)/g)].map(m => [m[1], m[2]]))
    if (!f.item) continue
    out[f.item] = { status: f.status, by: f.by, evidence: ev === -1 ? '' : line.slice(ev + ' | evidence='.length) }
  }
  return out
}

/**
 * May `milestone` be approved? `{ ok, milestone, total, achieved, pending, notAchieved, needsUser, reason?, legacy?, skipped? }`.
 * - plan unreadable or no chosen tier: `ok` with `skipped` (the gate cannot judge, so it does not block);
 * - plan with no checklist items at all (written before checklists): `ok` with `legacy: true`;
 * - otherwise every item of the milestone needs a latest `ACHIEVED`, and `user` items need `by=user`.
 */
export function gate ({ planText, ledgerText, milestone }) {
  const n = Number(milestone)
  const p = parseChecklist(planText)
  if (p.error) return { ok: true, milestone: n, skipped: p.error }
  if (!p.items.length) return { ok: true, milestone: n, legacy: true }
  if (!p.milestones.includes(n)) return { ok: false, milestone: n, reason: 'unknown-milestone' }
  const mine = p.items.filter(i => i.milestone === n)
  if (!mine.length) return { ok: false, milestone: n, reason: 'no-checklist' }
  const latest = latestChecks(ledgerText)
  const pending = []
  const notAchieved = []
  const needsUser = []
  for (const it of mine) {
    const v = latest[it.item]
    if (!v) pending.push(it.item)
    else if (v.status !== 'ACHIEVED') notAchieved.push(it.item)
    else if (it.kind === 'user' && v.by !== 'user') needsUser.push(it.item)
    else if (!v.evidence.trim()) pending.push(it.item)
  }
  const bad = pending.length + notAchieved.length + needsUser.length
  return {
    ok: bad === 0,
    milestone: n,
    total: mine.length,
    achieved: mine.length - bad,
    pending,
    notAchieved,
    needsUser,
    ...(bad ? { reason: 'checklist-incomplete' } : {})
  }
}

/** One plain sentence saying why a gate said no. */
export function formatGate (g) {
  if (g.ok) return `milestone ${g.milestone} may be approved`
  if (g.reason === 'unknown-milestone') return `milestone ${g.milestone} is not in the plan's chosen tier`
  if (g.reason === 'no-checklist') return `milestone ${g.milestone} has no checklist items in the plan`
  const parts = []
  if (g.pending.length) parts.push(`no verdict yet for ${g.pending.join(', ')}`)
  if (g.notAchieved.length) parts.push(`NOT_ACHIEVED: ${g.notAchieved.join(', ')}`)
  if (g.needsUser.length) parts.push(`user-observed items the user has not marked: ${g.needsUser.join(', ')}`)
  return `milestone ${g.milestone} is not complete (${g.achieved}/${g.total} achieved): ${parts.join('; ')}`
}

/**
 * The plan that goes with a ledger: the sibling `FEATURE_PLAN_<Name>.md` (the same `<Name>` threads through plan
 * and ledger), else a `FEATURE_PLAN_*.md` path named on the ledger's first line. `null` when neither exists.
 */
export function ledgerPlanPath (ledgerPath) {
  const dir = path.dirname(ledgerPath)
  const name = path.basename(ledgerPath).replace(/\.ledger\.md$/i, '')
  const sibling = path.join(dir, `FEATURE_PLAN_${name}.md`)
  if (fs.existsSync(sibling)) return sibling
  try {
    const first = fs.readFileSync(ledgerPath, 'utf8').split(/\r?\n/)[0] || ''
    const m = first.match(/[^\s'"`|]*FEATURE_PLAN_[^\s'"`|]+?\.md/)
    if (m) {
      const candidates = [path.resolve(m[0]), path.resolve(dir, path.basename(m[0])), path.resolve(dir, '..', '..', m[0])]
      return candidates.find(c => fs.existsSync(c)) || null
    }
  } catch { /* no ledger yet */ }
  return null
}

/** Gate for a ledger file on disk (plan found beside it); `{ ok: true, skipped: 'no-plan' }` when there is none. */
export function gateLedger (ledgerPath, milestone, ledgerTextOverride) {
  const planPath = ledgerPlanPath(ledgerPath)
  if (!planPath) return { ok: true, milestone: Number(milestone), skipped: 'no-plan' }
  const ledgerText = ledgerTextOverride !== undefined ? ledgerTextOverride : (fs.existsSync(ledgerPath) ? fs.readFileSync(ledgerPath, 'utf8') : '')
  return gate({ planText: fs.readFileSync(planPath, 'utf8'), ledgerText, milestone })
}
