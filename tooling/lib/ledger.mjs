// ledger.mjs — execute-plan's ledger bookkeeping as code: build the STAT / APPROVED / CORRECTIONS
// lines, append them, and compute the budget rollup (tokens against the ceiling, per-repo counts,
// highest correction round) that §1 and §5 otherwise have the model re-derive by re-reading the
// whole ledger every task.
import fs from 'node:fs'
import { sessionCost } from './token-cost.mjs'
import { gateLedger, formatGate } from './milestone-gate.mjs'

const STATUSES = ['DONE', 'DONE_WITH_CONCERNS', 'BLOCKED', 'NEEDS_CONTEXT', 'PASS', 'FAIL']

/** Builds a STAT line. Throws on a missing field or unknown status rather than writing a line a later parse would drop. */
export function statLine ({ task, score, repo, round = 1, status, tokens, by }) {
  for (const [k, v] of Object.entries({ task, score, repo, status, tokens })) {
    if (v === undefined || v === null || v === '') throw new Error(`statLine: missing ${k}`)
  }
  if (!STATUSES.includes(status)) throw new Error(`statLine: unknown status ${status}`)
  return `STAT | task=${task} | score=${score} | repo=${repo} | round=${round} | status=${status} | tokens=${tokens}${by ? ` | by=${by}` : ''}`
}

export const approvedLine = (milestone, by = 'user') => `APPROVED | milestone=${milestone} | by=${by}`

const CHECK_STATUSES = ['ACHIEVED', 'NOT_ACHIEVED']
const CHECK_BY = ['claude', 'user']

/**
 * Builds a CHECK line: one verdict on one plan checklist item (`item` is `<milestone>.<k>`). The last line per item
 * wins, so a failed item is re-checked by appending a new line, never by editing an old one. Evidence is required
 * (what was run or seen); ` | ` inside it is flattened so the line keeps its fields.
 */
export function checkLine ({ milestone, item, status, by = 'claude', evidence }) {
  for (const [k, v] of Object.entries({ milestone, item, status, evidence })) {
    if (v === undefined || v === null || String(v).trim() === '') throw new Error(`checkLine: missing ${k}`)
  }
  if (!CHECK_STATUSES.includes(status)) throw new Error(`checkLine: unknown status ${status}`)
  if (!CHECK_BY.includes(by)) throw new Error(`checkLine: unknown by ${by}`)
  if (!new RegExp(`^${Number(milestone)}\\.\\d+$`).test(String(item))) throw new Error(`checkLine: item ${item} is not <milestone>.<k> for milestone ${milestone}`)
  const ev = String(evidence).replace(/\s*\r?\n\s*/g, ' ').replace(/ \| /g, ' / ').trim()
  return `CHECK | milestone=${milestone} | item=${item} | status=${status} | by=${by} | evidence=${ev}`
}

/** CLI entry: appends one CHECK line. Positional so it can be called as `ledger.check '[path, 2, "2.1", "ACHIEVED", "claude", "…"]'`. */
export function check (ledgerPath, milestone, item, status, by, evidence) {
  const line = checkLine({ milestone, item, status, by: by || 'claude', evidence })
  appendLine(ledgerPath, line)
  return { ok: true, line }
}

/**
 * Appends the APPROVED line for a milestone, but only when the plan's checklist for it is fully ACHIEVED (see
 * `milestone-gate`). Throws, writing nothing, when it is not. `by` is `user` unless a loop with standing
 * authorization (roadmap-loop) is approving. A plan with no checklists (written before they existed) or no plan
 * beside the ledger is approved as before and the result says why.
 */
export function approve (ledgerPath, milestone, by = 'user') {
  const g = gateLedger(ledgerPath, milestone)
  if (!g.ok) throw new Error(`not approved: ${formatGate(g)}`)
  appendLine(ledgerPath, approvedLine(milestone, by))
  return { ok: true, milestone: Number(milestone), ...(g.legacy ? { note: 'plan has no checklists' } : {}), ...(g.skipped ? { note: `gate skipped: ${g.skipped}` } : {}) }
}

/** CLI entry: is the milestone approvable right now? Read-only. */
export function gateStatus (ledgerPath, milestone) {
  return gateLedger(ledgerPath, milestone)
}
export const correctionsLine = (round, items, source = 'test-feature+kevin') => `CORRECTIONS | round=${round} | source=${source} | items=${items}`
export const testsLine = ({ milestone, added, merged, dropped, cov }) => `TESTS | milestone=${milestone} | added=${added} | merged=${merged} | dropped=${dropped} | cov=${cov}`

/** Appends one line (adding the newline, and one before it if the file lacks a trailing one). */
export function appendLine (ledgerPath, line) {
  const existing = fs.existsSync(ledgerPath) ? fs.readFileSync(ledgerPath, 'utf8') : ''
  fs.appendFileSync(ledgerPath, `${existing && !existing.endsWith('\n') ? '\n' : ''}${line}\n`)
  return { ok: true }
}

/**
 * Parses ledger text into the §1/§5 rollup:
 * `{ tasks, tokens, remaining, ceiling, nearCeiling, perRepo, rounds, approved, correctionRound }`.
 * A task logged more than once (fix rounds) counts once in `tasks`/`perRepo`, but every line's
 * tokens count toward spend. `nearCeiling` is true when `remaining <= maxTaskTokens` (one task's
 * estimate, default 40000) — the hard-stop-and-ask trigger.
 *
 * With `transcriptPath` the result also carries `effective: { usd, output_tokens, fallback_models }`,
 * the session's cache-weighted cost from `token-cost.sessionCost` (or `{ error }` if the transcript
 * cannot be read). It is reported beside the output-token count and never feeds `nearCeiling`.
 * Without `transcriptPath` the result has no `effective` key, exactly as before.
 */
export function rollup (ledgerText, { ceiling = 350000, maxTaskTokens = 40000, transcriptPath } = {}) {
  const tasks = new Set()
  const perRepo = {}
  let tokens = 0
  let rounds = 0
  const approved = new Set()
  let correctionRound = 0
  for (const line of (ledgerText || '').split('\n')) {
    if (line.startsWith('STAT |')) {
      const f = Object.fromEntries([...line.matchAll(/(\w+)=([^|\s]+)/g)].map(m => [m[1], m[2]]))
      tokens += Number(f.tokens) || 0
      rounds = Math.max(rounds, Number(f.round) || 0)
      const key = `${f.repo}#${f.task}`
      if (!tasks.has(key)) { tasks.add(key); perRepo[f.repo] = (perRepo[f.repo] || 0) + 1 }
    } else if (line.startsWith('APPROVED |')) {
      const m = line.match(/milestone=(\d+)/)
      if (m) approved.add(Number(m[1]))
    } else if (line.startsWith('CORRECTIONS |')) {
      const m = line.match(/round=(\d+)/)
      if (m) correctionRound = Math.max(correctionRound, Number(m[1]))
    }
  }
  const remaining = ceiling - tokens
  const result = {
    tasks: tasks.size,
    tokens,
    remaining,
    ceiling,
    nearCeiling: remaining <= maxTaskTokens,
    perRepo,
    rounds,
    approved: [...approved].sort((a, b) => a - b),
    correctionRound
  }
  if (transcriptPath) {
    try {
      const { usd, output_tokens: outputTokens, fallback_models: fallbackModels } = sessionCost(transcriptPath)
      result.effective = { usd, output_tokens: outputTokens, fallback_models: fallbackModels }
    } catch (err) {
      result.effective = { error: err.code || err.message }
    }
  }
  return result
}

/** Reads a ledger file and returns `rollup` of it; a missing file rolls up as empty. */
export function rollupFile (ledgerPath, opts) {
  return rollup(fs.existsSync(ledgerPath) ? fs.readFileSync(ledgerPath, 'utf8') : '', opts)
}
