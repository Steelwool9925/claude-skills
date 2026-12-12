// tooling/lib/redactor.mjs — CLI-callable face of the redaction core (tooling/hooks/redactor.mjs).
//   node ~/.claude/skills/tooling/cli.mjs redactor.read '["<path>"]'   prints the file with secret values masked
//   node ~/.claude/skills/tooling/cli.mjs redactor.scan '["<path>"]'   lists [{line, label, confidence}] of secrets in a file
// Fails closed: binary, oversize or unverifiable files throw instead of printing anything.
import fs from 'node:fs'
import { redactBuffer, scanSecrets, MAX_BYTES } from '../hooks/redactor.mjs'

function load (file) {
  const st = fs.statSync(file)
  if (!st.isFile()) throw new Error(`${file}: not a regular file`)
  if (st.size > MAX_BYTES) throw new Error(`${file}: file is larger than ${MAX_BYTES} bytes; not redacted`)
  return fs.readFileSync(file)
}

/** The file's text with secret values replaced by [REDACTED]. Summary (line numbers only) goes to stderr. */
export function read (file) {
  const r = redactBuffer(load(file), file)
  if (!r.ok) throw new Error(`${file}: ${r.reason}`)
  const lines = r.masked.map(m => m.line)
  process.stderr.write(lines.length ? `redactor: ${lines.length} line(s) masked: ${lines.join(', ')}\n` : 'redactor: no secret values detected\n')
  return r.text
}
read.rawOutput = true // cli.mjs prints this string as-is, not JSON-quoted

/** Secret findings in a file: line, label, confidence. Never values. */
export function scan (file) {
  return scanSecrets(load(file).toString('utf8'))
}
