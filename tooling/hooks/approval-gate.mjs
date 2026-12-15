#!/usr/bin/env node
// approval-gate.mjs — PreToolUse on Write/Edit/MultiEdit/Bash/PowerShell. Hook #19.
// A plan milestone is complete only when every item of its checklist is ACHIEVED in the execute-plan
// ledger (`CHECK` lines; `user` items marked by the user), and it then still needs the user's approval.
// The skill tells the model to approve through `ledger.approve`, which runs this same gate
// (`tooling/lib/milestone-gate.mjs`). This hook covers the other way in: an `APPROVED | milestone=N`
// line written straight into a `*.ledger.md` with Write, Edit, MultiEdit or a shell append. It DENIES
// that write while the milestone's checklist is incomplete.
//
// It cannot tell the user's `by=user` from the model's: it checks that the ledger says the user marked
// each user-observed item, not that they did. Set CLAUDE_APPROVALGATE_SKIP=1 to switch it off.
// Fails open: a plan it cannot find or read, or a missing lib, means no deny.
import fs from 'node:fs'
import path from 'node:path'
import { isMain, runHook, preDecision, norm, targetPath } from './lib.mjs'

let GATE = null
try { GATE = await import('../lib/milestone-gate.mjs') } catch { GATE = null }

const APPROVED_LINE = /^APPROVED \| milestone=(\d+)\b/gm
const approvedIn = text => new Set([...String(text || '').matchAll(APPROVED_LINE)].map(m => Number(m[1])))

function readIf (file) {
  try { return fs.readFileSync(file, 'utf8') } catch { return '' }
}

/** The ledger text a file-tool call would leave behind, and the text it adds. */
function afterWrite (input, existing) {
  const ti = input.tool_input || {}
  const apply = (text, oldS, newS, all) => (typeof oldS === 'string' && oldS !== '' ? (all ? text.split(oldS).join(newS) : text.replace(oldS, () => newS)) : text + newS)
  switch (input.tool_name) {
    case 'Write': return typeof ti.content === 'string' ? ti.content : null
    case 'Edit': return typeof ti.new_string === 'string' ? apply(existing, ti.old_string, ti.new_string, ti.replace_all === true) : null
    case 'MultiEdit': {
      if (!Array.isArray(ti.edits)) return null
      let t = existing
      for (const e of ti.edits) if (e && typeof e.new_string === 'string') t = apply(t, e.old_string, e.new_string, e.replace_all === true)
      return t
    }
    default: return null
  }
}

/** `{ ledger, milestones: [n], after }` for a call that may add APPROVED lines, else null. */
export function approvalsIn (input) {
  if (!input) return null
  const ti = input.tool_input || {}
  if (/^(Write|Edit|MultiEdit)$/.test(input.tool_name)) {
    const file = targetPath(input)
    if (!file || !/\.ledger\.md$/i.test(norm(file))) return null
    const abs = path.resolve(input.cwd || process.cwd(), file)
    const existing = readIf(abs)
    const after = afterWrite(input, existing)
    if (after === null) return null
    const before = approvedIn(existing)
    const milestones = [...approvedIn(after)].filter(n => !before.has(n))
    return milestones.length ? { ledger: abs, milestones, after } : null
  }
  if (/^(Bash|PowerShell)$/.test(input.tool_name) && typeof ti.command === 'string') {
    const cmd = ti.command
    const lf = cmd.match(/[^\s'"`]+\.ledger\.md/)
    if (!lf) return null
    // `ledger.approve` runs the gate itself. Only a hand-written APPROVED line, or approvedLine() fed to an append, is a way around it.
    const ms = new Set()
    for (const m of cmd.matchAll(/APPROVED \| milestone=(\d+)/g)) ms.add(Number(m[1]))
    for (const m of cmd.matchAll(/approvedLine\(\s*(\d+)/g)) ms.add(Number(m[1]))
    if (!ms.size) return null
    const abs = path.resolve(input.cwd || process.cwd(), lf[0])
    return { ledger: abs, milestones: [...ms], after: readIf(abs) }
  }
  return null
}

export function evaluate (input) {
  if (!input || process.env.CLAUDE_APPROVALGATE_SKIP === '1' || !GATE) return null
  let found
  try { found = approvalsIn(input) } catch { return null }
  if (!found) return null
  for (const n of found.milestones) {
    let g
    try { g = GATE.gateLedger(found.ledger, n, found.after) } catch { return null }
    if (!g.ok) {
      return preDecision('deny',
        `Approval of milestone ${n} blocked: ${GATE.formatGate(g)}. Record a verdict for every checklist item first ` +
        '(node ~/.claude/skills/tooling/cli.mjs ledger.check), then approve with ledger.approve. ' +
        'A user-observed item is marked achieved only from the user\'s own answer (by=user). Nothing was written.')
    }
  }
  return null
}

if (isMain(import.meta.url)) runHook(evaluate)
