// skill-evals.mjs — deterministic checks on SKILL.md files. Pure rules plus a repo scan; reads files, writes
// NOTHING, calls no model and no network. Report-first: `checkRepo` returns findings, it never edits a skill.
//
// Limits come from Anthropic's published skills docs (read 2026-12-14):
//   platform.claude.com/docs/en/agents-and-tools/agent-skills/best-practices
//     name <= 64 chars, lowercase letters/digits/hyphens, no XML tags, reserved words `anthropic` and `claude`;
//     description non-empty, <= 1,024 chars, no XML tags, third person, says what it does AND when to use it;
//     SKILL.md body under 500 lines; reference files one level deep; forward slashes in paths.
//   code.claude.com/docs/en/skills
//     no field strictly required; description + when_to_use are cut at 1,536 chars in the skill listing;
//     unrecognised frontmatter keys are ignored (so an unknown key is a warning here, never an error).
// The two pages disagree on whether name/description are required; this repo treats both as required, because
// hook #8 already enforces that and a skill without a description cannot be triggered by its text.
//
// Severity: `error` = a repo invariant or a hard limit stated by the docs; `warn` = guidance. Only errors are
// meant to gate anything; warnings are for the report.
//
//   node ~/.claude/skills/tooling/cli.mjs skill-evals.report '["<skills root>"]'
import fs from 'node:fs'
import path from 'node:path'
import { parseTools } from './tool-usage.mjs'

export const LIMITS = {
  nameMax: 64,
  descriptionMax: 1024,
  listingMax: 1536, // description + when_to_use, as the Claude Code skill listing truncates it
  bodyLines: 500,
  referenceToc: 100 // a reference file longer than this opens with a table of contents
}

/** Every frontmatter key the Claude Code docs list, plus `tools-needed` (this repo's own convention). */
export const KNOWN_KEYS = new Set([
  'name', 'description', 'when_to_use', 'argument-hint', 'arguments', 'disable-model-invocation', 'user-invocable',
  'allowed-tools', 'disallowed-tools', 'model', 'effort', 'context', 'agent', 'background', 'hooks', 'paths',
  'shell', 'metadata', 'license', 'compatibility', 'tools-needed'
])

export const RESERVED_NAME_WORDS = ['anthropic', 'claude']

/** Vendored upstream skills and the standalone design skill: reported, but a finding there never gates. */
export const VENDORED = ['finishing-a-development-branch', 'systematic-debugging', 'test-driven-development', 'ui-ux-pro-max']

const unquote = v => {
  const s = String(v).trim()
  const m = s.match(/^(["'])([\s\S]*)\1$/)
  return m ? m[2] : s
}

/**
 * Parse a SKILL.md into { ok, error, fields, body, bodyLines }. Handles plain, quoted (colons allowed inside),
 * folded (`>`, `>-`) and literal (`|`) scalars and `- item` block lists; the nested map under `hooks:` is kept
 * as raw text. Unlike a one-line regex, `description: >` yields the folded text, not the character `>`.
 */
export function parseSkill (text) {
  const t = String(text == null ? '' : text).replace(/\r\n/g, '\n')
  if (!t.startsWith('---\n')) return { ok: false, error: 'SKILL.md must start with a `---` frontmatter fence', fields: {}, body: t, bodyLines: t.split('\n').length }
  const end = t.indexOf('\n---', 4)
  if (end === -1) return { ok: false, error: 'frontmatter has no closing `---` fence', fields: {}, body: t, bodyLines: t.split('\n').length }
  const lines = t.slice(4, end).split('\n')
  const after = t.slice(end + 4)
  const body = after.replace(/^[^\n]*\n?/, '') // drop the rest of the closing-fence line
  const fields = {}
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^([A-Za-z_][\w-]*):[ \t]*(.*)$/)
    if (!m) continue
    const [, key, raw] = m
    const value = raw.trim()
    const block = /^[>|][+-]?$/.test(value)
    if (block || value === '') {
      const collected = []
      let j = i + 1
      while (j < lines.length && (lines[j] === '' || /^\s/.test(lines[j]))) { collected.push(lines[j]); j++ }
      const trimmed = collected.map(l => l.trim()).filter(l => l !== '')
      if (block) {
        fields[key] = (value.startsWith('>') ? trimmed.join(' ') : trimmed.join('\n'))
        i = j - 1
      } else if (trimmed.length && trimmed.every(l => /^-\s+/.test(l))) {
        fields[key] = trimmed.map(l => unquote(l.replace(/^-\s+/, '')))
        i = j - 1
      } else if (trimmed.length) {
        fields[key] = collected.join('\n') // nested map (hooks, metadata): kept raw
        i = j - 1
      } else fields[key] = ''
    } else fields[key] = unquote(value)
  }
  return { ok: true, error: null, fields, body, bodyLines: body.replace(/\n+$/, '').split('\n').length }
}

const asText = v => (Array.isArray(v) ? v.join(', ') : String(v == null ? '' : v))

const stripFences = body => {
  let inFence = false
  return body.split('\n').map(l => {
    if (/^\s*(```|~~~)/.test(l)) { inFence = !inFence; return '' }
    return inFence ? '' : l
  })
}

/**
 * Findings for one skill: [{ rule, severity, message }]. `folder` is the skill's directory name.
 * Pure: takes the SKILL.md text, touches no file.
 */
export function checkSkill (folder, text) {
  const out = []
  const add = (rule, severity, message) => out.push({ rule, severity, message })
  const p = parseSkill(text)
  if (!p.ok) { add('frontmatter', 'error', p.error); return out }
  const f = p.fields

  const name = asText(f.name)
  if (!name) add('name', 'error', 'frontmatter is missing `name:`')
  else {
    if (name !== folder) add('name-matches-folder', 'error', `name "${name}" does not match its folder "${folder}"`)
    if (name.length > LIMITS.nameMax) add('name-length', 'error', `name is ${name.length} chars, the limit is ${LIMITS.nameMax}`)
    if (!/^[a-z0-9-]+$/.test(name)) add('name-format', 'error', 'name must be lowercase letters, digits and hyphens only')
    for (const w of RESERVED_NAME_WORDS) if (name.toLowerCase().includes(w)) add('name-reserved', 'error', `name contains the reserved word "${w}"`)
  }

  const desc = asText(f.description).trim()
  if (!desc) add('description', 'error', 'frontmatter is missing `description:`')
  else {
    if (desc.length > LIMITS.descriptionMax) add('description-length', 'error', `description is ${desc.length} chars, the limit is ${LIMITS.descriptionMax}`)
    if (/<\/?[A-Za-z][^>]*>/.test(desc)) add('description-xml', 'error', 'description must not contain XML tags')
    if (/\b(I can|I will|I'll|you can|you will|you should|your)\b/i.test(desc)) add('description-person', 'warn', 'description should be third person, not "I" or "you"')
    if (!/\b(use (for|when|only|this|it)|used (for|when)|when\b|triggered|invoke)/i.test(desc + ' ' + asText(f.when_to_use))) {
      add('description-when', 'warn', 'description should say when to use the skill (a "Use when…" or "Use for /name" clause)')
    }
  }
  const listing = (desc + ' ' + asText(f.when_to_use)).trim().length
  if (listing > LIMITS.listingMax) add('listing-length', 'error', `description + when_to_use is ${listing} chars; the skill listing cuts it at ${LIMITS.listingMax}`)

  for (const k of Object.keys(f)) if (!KNOWN_KEYS.has(k)) add('unknown-key', 'warn', `unrecognised frontmatter key \`${k}\` (the docs say it is ignored)`)

  if (f['tools-needed'] !== undefined && f['allowed-tools'] !== undefined) {
    const allowed = parseTools(f['allowed-tools'])
    const missing = parseTools(f['tools-needed']).filter(t => !allowed.includes(t))
    if (missing.length) add('tools-needed-subset', 'error', `tools-needed lists ${missing.join(', ')}, which allowed-tools does not grant`)
  }

  if (p.bodyLines > LIMITS.bodyLines) add('body-length', 'warn', `body is ${p.bodyLines} lines; the docs advise under ${LIMITS.bodyLines}, with detail moved to sibling files`)

  const slash = stripFences(p.body).filter(l => /[A-Za-z0-9_.-]+\\[A-Za-z0-9_.-]+\.(md|mjs|js|sh|py|json|txt)\b/.test(l)).length
  if (slash) add('path-backslash', 'warn', `${slash} line(s) write a file path with a backslash; the docs say always use forward slashes`)

  return out
}

const hasContents = text => {
  const head = text.split('\n').slice(0, 25).join('\n')
  return /^#{1,3}\s*(table of contents|contents|toc)\b/im.test(head) || /^\s*[-*]\s*\[[^\]]+\]\(#/m.test(head)
}

/**
 * Findings for a skill's reference files (the sibling .md files next to SKILL.md), per the docs: a reference file
 * over 100 lines opens with a table of contents, and references stay one level deep (a reference file does not
 * hand off to another reference file). Returns [{ rule, severity: 'warn', file, message }].
 */
export function checkReferences (root, folder) {
  const dir = path.join(root, folder)
  let names = []
  try { names = fs.readdirSync(dir, { withFileTypes: true }).filter(e => e.isFile() && /\.md$/.test(e.name) && e.name !== 'SKILL.md' && e.name !== 'CLAUDE.md' && !/^LICENSE/i.test(e.name)).map(e => e.name) } catch { return [] }
  const out = []
  for (const n of names) {
    let text = ''
    try { text = fs.readFileSync(path.join(dir, n), 'utf8').replace(/\r\n/g, '\n') } catch { continue }
    const lines = text.replace(/\n+$/, '').split('\n').length
    if (lines > LIMITS.referenceToc && !hasContents(text)) out.push({ rule: 'reference-toc', severity: 'warn', file: `${folder}/${n}`, message: `${lines} lines with no table of contents at the top (the docs ask for one above ${LIMITS.referenceToc})` })
    const nested = names.filter(o => o !== n && (text.includes('`' + o + '`') || text.includes('`' + folder + '/' + o + '`')))
    if (nested.length) out.push({ rule: 'reference-depth', severity: 'warn', file: `${folder}/${n}`, message: `points at another reference file (${nested.join(', ')}); the docs keep references one level deep from SKILL.md` })
  }
  return out
}

/** Skill folders under `root` that hold a SKILL.md, sorted. */
export function listSkills (root) {
  let names = []
  try { names = fs.readdirSync(root, { withFileTypes: true }).filter(d => d.isDirectory()).map(d => d.name) } catch { return [] }
  return names.filter(n => fs.existsSync(path.join(root, n, 'SKILL.md'))).sort()
}

/**
 * Scan every skill under `root`. Returns { skills: [{ skill, vendored, findings }], errors, warnings, gating }:
 * `gating` counts errors in skills this repo owns (vendored skills never gate).
 */
export function checkRepo (root) {
  const skills = listSkills(root).map(skill => {
    let text = ''
    try { text = fs.readFileSync(path.join(root, skill, 'SKILL.md'), 'utf8') } catch (e) { return { skill, vendored: false, findings: [{ rule: 'read', severity: 'error', message: String(e.message) }] } }
    return { skill, vendored: VENDORED.includes(skill), findings: [...checkSkill(skill, text), ...checkReferences(root, skill)] }
  })
  const count = (sev, pred = () => true) => skills.filter(pred).reduce((n, s) => n + s.findings.filter(x => x.severity === sev).length, 0)
  return { skills, errors: count('error'), warnings: count('warn'), gating: count('error', s => !s.vendored) }
}

/** CLI face: the findings as short lines, one per finding, plus a total. Report only. */
export function report (root) {
  const r = checkRepo(root)
  const lines = []
  for (const s of r.skills) for (const f of s.findings) lines.push(`${f.severity.toUpperCase()} ${s.skill}${f.file ? '/' + f.file.split('/').pop() : ''}${s.vendored ? ' (vendored)' : ''} [${f.rule}] ${f.message}`)
  lines.push(`${r.skills.length} skills, ${r.errors} errors (${r.gating} gating), ${r.warnings} warnings`)
  return lines.join('\n')
}

report.rawOutput = true // the CLI prints these lines as text, not as a JSON string
