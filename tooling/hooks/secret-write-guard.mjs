#!/usr/bin/env node
// secret-write-guard.mjs — PreToolUse on Write/Edit/MultiEdit/NotebookEdit. Hook #16.
// Blocks a secret from being written into the files this repo's skills accumulate: .claude/handoff/ (handoffs, ledgers),
// .claude/plans/ and .claude/reports/. High-confidence matches (known token formats, private-key blocks, URL credentials)
// are DENIED; weak matches (a secret-looking key with a single-token value) ASK. Reasons name a line number and a label,
// never a value. Inside its scope it fails CLOSED (a missing redactor or a scan error is a deny); a script that cannot
// even start is a platform non-blocking error, so this hook only ever narrows what is written.
// Set CLAUDE_SECRETGUARD_SKIP=1 to switch it off.
import { isMain, readStdin, preDecision, norm, targetPath } from './lib.mjs'

let RED = null
try { RED = await import('./redactor.mjs') } catch { RED = null }

const SCOPE = /(^|\/)\.claude\/(handoff|plans|reports)\//i

export function inScope (p) {
  return !!p && SCOPE.test(norm(p))
}

/** The text a tool call would put on disk: Write content, Edit/MultiEdit new strings, NotebookEdit new source. */
function newText (input) {
  const ti = input.tool_input || {}
  switch (input.tool_name) {
    case 'Write': return typeof ti.content === 'string' ? ti.content : ''
    case 'Edit': return typeof ti.new_string === 'string' ? ti.new_string : ''
    case 'MultiEdit': return (Array.isArray(ti.edits) ? ti.edits : []).map(e => (e && typeof e.new_string === 'string' ? e.new_string : '')).join('\n')
    case 'NotebookEdit': return typeof ti.new_source === 'string' ? ti.new_source : ''
    default: return null
  }
}

const describe = fs => fs.slice(0, 6).map(f => `line ${f.line} (${f.label})`).join(', ') + (fs.length > 6 ? `, and ${fs.length - 6} more` : '')

export function evaluate (input, deps = {}) {
  if (!input || process.env.CLAUDE_SECRETGUARD_SKIP === '1') return null
  const p = targetPath(input)
  if (!inScope(p)) return null
  const text = newText(input)
  if (text === null) return null
  const red = 'redactor' in deps ? deps.redactor : RED
  const closed = why => preDecision('deny', `Write to "${p}" blocked: ${why} (fail closed). Nothing was written.`)
  if (!red) return closed('the secret scanner is unavailable')
  let found
  try { found = red.scanSecrets(text) } catch { return closed('the secret scan failed') }
  const high = found.filter(f => f.confidence === 'high')
  const weak = found.filter(f => f.confidence !== 'high')
  if (high.length) {
    return preDecision('deny', `Write to "${p}" blocked: it contains ${high.length} secret value(s) at ${describe(high)} of the new text. Replace each with [REDACTED] and write again. Handoffs, ledgers, plans and reports must never hold secrets.`)
  }
  if (weak.length) {
    return preDecision('ask', `Write to "${p}" may contain a secret at ${describe(weak)} of the new text. Confirm it is not a real credential, or replace it with [REDACTED].`)
  }
  return null
}

if (isMain(import.meta.url)) {
  try {
    const raw = readStdin()
    if (raw.trim()) {
      const out = evaluate(JSON.parse(raw))
      if (out) process.stdout.write(JSON.stringify(out))
    }
  } catch (e) {
    process.stderr.write(`hook error (ignored, nothing in scope could be decided): ${e && e.message}\n`)
  }
  process.exitCode = 0
}
