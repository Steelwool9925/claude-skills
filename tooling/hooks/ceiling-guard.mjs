#!/usr/bin/env node
// ceiling-guard.mjs — PostToolUse on Write/Edit/MultiEdit/Bash. Hook #6.
// execute-plan's ceiling is 350k output tokens PER MILESTONE, measured from the ledger's `STAT`
// lines, and a task that would push past it is a hard stop-and-ask. The model is told to sum the
// ledger itself; this hook does the sum after every ledger write and speaks up when the milestone
// is within one task of the ceiling or past it. Milestone spend = STAT tokens logged after the
// last `APPROVED` line (an approval closes a milestone).
import fs from 'node:fs'
import path from 'node:path'
import { isMain, runHook, loadConfig, norm, postContext, targetPath, findUp } from './lib.mjs'

// The installed copy of this hook (~/.claude/skills/tooling/hooks) only gets ../lib/ when the skills
// repo is synced. A missing token-cost module must cost the hook its cost note, never the ceiling
// warning itself, so it is loaded here with a guard instead of a static import.
let sessionCost = null
try { ({ sessionCost } = await import('../lib/token-cost.mjs')) } catch { /* no cost note */ }

export function milestoneSpend (ledgerText) {
  let spent = 0
  let approvedMilestones = 0
  for (const line of String(ledgerText || '').split(/\r?\n/)) {
    if (line.startsWith('APPROVED |')) { spent = 0; approvedMilestones++ } else if (line.startsWith('STAT |')) {
      const m = line.match(/\btokens=(\d+)/)
      if (m) spent += Number(m[1])
    }
  }
  return { spent, approvedMilestones }
}

export function assess (ledgerText, cfg = loadConfig().ceiling) {
  const { spent, approvedMilestones } = milestoneSpend(ledgerText)
  const remaining = cfg.tokens - spent
  return { spent, remaining, ceiling: cfg.tokens, milestone: approvedMilestones + 1, near: remaining <= cfg.nearMargin, over: remaining < 0 }
}

export function message (a, ledgerName, costNote = '') {
  const k = n => `${Math.round(n / 1000)}k`
  if (a.over) return `CEILING EXCEEDED: milestone ${a.milestone} has spent ${k(a.spent)} of ${k(a.ceiling)} (${ledgerName}). HARD STOP: tell the user and ask whether to continue. Never silently exceed the ceiling.${costNote}`
  return `CEILING NEAR: milestone ${a.milestone} has spent ${k(a.spent)} of ${k(a.ceiling)}, ${k(a.remaining)} left (${ledgerName}). If the next task's estimate does not fit in what is left, hard-stop and ask the user before starting it.${costNote}`
}

// Session-level effective (cache-weighted) cost, shown beside the output-token figures. Reporting
// only: it never changes whether or when the ceiling warning fires. Empty on any problem.
export function costNote (transcriptPath) {
  if (!transcriptPath || !sessionCost) return ''
  try {
    const { usd, output_tokens: outputTokens, fallback_models: fallbackModels } = sessionCost(transcriptPath)
    const priced = fallbackModels.length ? `, estimated: ${fallbackModels.join(', ')} priced at fallback rates` : ''
    return ` Session effective cost so far: $${usd.toFixed(usd >= 1 ? 2 : 4)} across ${Math.round(outputTokens / 1000)}k output tokens, all transcripts, cache-weighted${priced}. The ceiling stays output-token based.`
  } catch { return '' }
}

function ledgerFor (input) {
  const ti = input.tool_input || {}
  if (/^(Write|Edit|MultiEdit)$/.test(input.tool_name)) {
    const f = targetPath(input)
    return f && /\.ledger\.md$/i.test(f) ? f : null
  }
  if (/^(Bash|PowerShell)$/.test(input.tool_name) && ti.command && /\.ledger\.md|ledger\.appendLine/.test(ti.command)) {
    const m = ti.command.match(/[^\s'"]+\.ledger\.md/)
    if (m) return path.resolve(input.cwd || process.cwd(), m[0])
    // appendLine called through the CLI with a path we could not see: use the newest ledger.
    const root = findUp(input.cwd, d => fs.existsSync(path.join(d, '.claude', 'plans')))
    if (!root) return null
    const dir = path.join(root, '.claude', 'plans')
    const files = fs.readdirSync(dir).filter(f => f.endsWith('.ledger.md')).map(f => path.join(dir, f))
    files.sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)
    return files[0] || null
  }
  return null
}

export function evaluate (input, cfg) {
  if (!input) return null
  const file = ledgerFor(input)
  if (!file) return null
  let text
  try { text = fs.readFileSync(file, 'utf8') } catch { return null }
  const a = assess(text, cfg)
  return a.near ? postContext(message(a, path.basename(norm(file)), costNote(input.transcript_path))) : null
}

if (isMain(import.meta.url)) runHook(input => evaluate(input))
