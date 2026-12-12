// tool-usage.mjs — report-only: which tools each skill actually used, diffed against the tools it declares in
// its SKILL.md `tools-needed:` frontmatter field (distinct from `allowed-tools`, which is a permission list).
// Reads transcripts and SKILL.md files, writes NOTHING, calls no model and no network.
//
// Attribution (from the transcript alone, no hook state): a tool call belongs to a skill when, in the same turn
// (one `promptId`), either the turn opened with that skill's slash command (`<command-name>/kevin</command-name>`,
// counted only when a SKILL.md for it resolves, so /model and /clear are not skills) or a `Skill` tool call
// naming it came earlier. Calls before the invocation, and every call in a turn with no skill, are `unattributed`.
// A skill that spans several user turns is attributed per turn it was invoked in; later turns are unattributed.
// Tool calls are de-duplicated by tool_use id (resumed sessions copy history into a new file).
// Subagent transcripts are not read (their calls are not attributed to the spawning skill).
//
//   node ~/.claude/skills/tooling/cli.mjs tool-usage.report '["<project root>", ["kevin","plan-feature"]]'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const USAGE_DEFAULTS = {
  maxFiles: 50, // most recent transcripts read
  maxFileBytes: 64 * 1024 * 1024, // a larger transcript is excluded (and counted), not half-read
  ignore: ['Skill'] // the invocation mechanism: shown in counts, never reported as undeclared
}

/** `<home>/.claude/projects/<slug>`: the slug is the absolute project path with every non-alphanumeric turned into `-`. */
export const transcriptDirFor = (root, home = os.homedir()) =>
  path.join(home, '.claude', 'projects', path.resolve(String(root)).replace(/[^A-Za-z0-9]/g, '-'))

// ------------------------------------------------------------------------------- manifests

/** A `tools-needed` value (inline list, comma string or block list) as clean tool names: `Bash(git:*)` -> `Bash`. */
export function parseTools (value) {
  const raw = Array.isArray(value) ? value : String(value == null ? '' : value).replace(/^\s*\[|\]\s*$/g, '').split(',')
  const out = []
  for (const item of raw) {
    const name = String(item).trim().replace(/^['"]|['"]$/g, '').replace(/\(.*\)$/, '').trim()
    if (name && !out.includes(name)) out.push(name)
  }
  return out
}

/** The declared `tools-needed` names from SKILL.md text, or null when the field is absent. */
export function declaredTools (skillMd) {
  const t = String(skillMd || '').replace(/\r\n/g, '\n')
  if (!t.startsWith('---\n')) return null
  const end = t.indexOf('\n---', 4)
  if (end === -1) return null
  const lines = t.slice(4, end).split('\n')
  const at = lines.findIndex(l => /^tools-needed:/.test(l))
  if (at === -1) return null
  const inline = lines[at].replace(/^tools-needed:/, '').trim()
  if (inline) return parseTools(inline)
  const block = []
  for (const l of lines.slice(at + 1)) {
    const m = l.match(/^\s+-\s+(.+)$/)
    if (!m) break
    block.push(m[1])
  }
  return parseTools(block)
}

const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

/** `{ file, declared }` for the first `<dir>/<skill>/SKILL.md` found, or null (unsafe names never touch the disk). */
export function readManifest (skill, dirs) {
  if (!SAFE_NAME.test(String(skill || ''))) return null
  for (const dir of dirs) {
    const file = path.join(dir, skill, 'SKILL.md')
    let text
    try { text = fs.readFileSync(file, 'utf8') } catch { continue }
    return { file, declared: declaredTools(text) }
  }
  return null
}

/** True when the declared entry covers the tool: exact, `mcp__server` as a prefix of `mcp__server__tool`, or a trailing `*`. */
export const covers = (entry, tool) => entry === tool || (entry.endsWith('*') ? tool.startsWith(entry.slice(0, -1)) : tool.startsWith(`${entry}__`))

// ------------------------------------------------------------------------------- transcripts

const bump = (obj, key) => { obj[key] = (obj[key] || 0) + 1 }

function textOf (content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map(b => (b && b.type === 'text' && typeof b.text === 'string' ? b.text : '')).join('\n')
}

/**
 * Folds one transcript's text into `acc = { skills: Map<name, { turns: Set, tools }>, unattributed, seen: Set }`.
 * `isSkill(name)` decides whether a slash command is a skill. Pure apart from mutating `acc`.
 */
export function fold (text, acc, isSkill, fileKey = '') {
  let turn = null
  let active = null
  const activate = name => {
    const key = String(name).replace(/^\//, '')
    if (!key) return
    active = key
    let s = acc.skills.get(key)
    if (!s) { s = { turns: new Set(), tools: {} }; acc.skills.set(key, s) }
    s.turns.add(turn == null ? `${fileKey}:no-prompt-id` : turn) // a prompt id is unique across files: resumed copies count once
  }
  for (const line of String(text || '').split('\n')) {
    if (!line.trim()) continue
    let e
    try { e = JSON.parse(line) } catch { continue }
    if (!e || typeof e !== 'object' || !e.message) continue
    if (e.type === 'user') {
      if (e.promptId && e.promptId !== turn) { turn = e.promptId; active = null }
      const m = textOf(e.message.content).match(/<command-name>\s*\/?([^<\s]+)\s*<\/command-name>/)
      if (m && isSkill(m[1])) activate(m[1])
    } else if (e.type === 'assistant' && Array.isArray(e.message.content)) {
      for (const b of e.message.content) {
        if (!b || b.type !== 'tool_use' || typeof b.name !== 'string') continue
        if (typeof b.id === 'string' && b.id) {
          if (acc.seen.has(b.id)) continue
          acc.seen.add(b.id)
        }
        if (active) bump(acc.skills.get(active).tools, b.name)
        else bump(acc.unattributed, b.name)
        if (b.name === 'Skill' && b.input && typeof b.input.skill === 'string') activate(b.input.skill)
      }
    }
  }
  return acc
}

// ------------------------------------------------------------------------------- report

/** Used tools the declaration does not cover, and declared entries nothing used matched. Sorted. */
export function diff (used, declared, ignore = USAGE_DEFAULTS.ignore) {
  const tools = Object.keys(used).filter(t => !ignore.includes(t))
  return {
    undeclared: tools.filter(t => !declared.some(d => covers(d, t))).sort(),
    unused: declared.filter(d => !tools.some(t => covers(d, t))).sort()
  }
}

/**
 * Per-skill tool usage for a project, from its Claude Code transcripts. `skills` limits the report to those
 * names (empty = every skill that was invoked). Options: `transcriptDir`, `skillsDirs` (where `<skill>/SKILL.md`
 * lives; default project `.claude/skills`, the project root, `~/.claude/skills`), `home`, `maxFiles`, `ignore`.
 * Returns `{ transcriptDir, files: { read, excluded }, skills: [{ skill, turns, tools, declared, undeclared,
 * unused, status }], unattributed, note }`; `status` is `ok`, `drift`, `no-manifest` (SKILL.md has no
 * `tools-needed`) or `unknown-skill` (no SKILL.md found). Writes nothing.
 */
export function report (root, skills = [], opts = {}) {
  const o = { ...USAGE_DEFAULTS, ...(opts && typeof opts === 'object' ? opts : {}) }
  const home = o.home || os.homedir()
  const dir = o.transcriptDir || transcriptDirFor(root, home)
  const dirs = o.skillsDirs || [path.join(path.resolve(String(root)), '.claude', 'skills'), path.resolve(String(root)), path.join(home, '.claude', 'skills')]
  const wanted = (Array.isArray(skills) ? skills : [skills]).map(s => String(s || '').replace(/^\//, '')).filter(Boolean)

  let names = []
  try { names = fs.readdirSync(dir).filter(n => /\.jsonl$/i.test(n)) } catch { /* no history */ }
  const stats = []
  let tooBig = 0
  for (const name of names) {
    try {
      const st = fs.statSync(path.join(dir, name))
      if (!st.isFile()) continue
      if (st.size > o.maxFileBytes) { tooBig++; continue }
      stats.push({ name, mtimeMs: st.mtimeMs })
    } catch { /* unreadable: skip */ }
  }
  stats.sort((a, b) => b.mtimeMs - a.mtimeMs)
  const chosen = stats.slice(0, o.maxFiles).reverse() // oldest first, so the earliest copy of a duplicated call wins
  const manifests = new Map()
  const manifest = name => { if (!manifests.has(name)) manifests.set(name, readManifest(name, dirs)); return manifests.get(name) }
  const acc = { skills: new Map(), unattributed: {}, seen: new Set() }
  let read = 0
  for (const f of chosen) {
    let text
    try { text = fs.readFileSync(path.join(dir, f.name), 'utf8') } catch { continue }
    read++
    fold(text, acc, name => (!wanted.length || wanted.includes(name)) && manifest(name) !== null, f.name)
  }

  const out = []
  for (const [skill, s] of acc.skills) {
    if (wanted.length && !wanted.includes(skill)) continue
    const m = manifest(skill)
    const row = { skill, turns: s.turns.size, tools: s.tools, declared: m ? m.declared : null, undeclared: [], unused: [], status: m ? 'no-manifest' : 'unknown-skill' }
    if (m && m.declared) {
      Object.assign(row, diff(s.tools, m.declared, o.ignore))
      row.status = row.undeclared.length || row.unused.length ? 'drift' : 'ok'
    }
    out.push(row)
  }
  out.sort((a, b) => (b.turns - a.turns) || a.skill.localeCompare(b.skill))
  return {
    transcriptDir: dir,
    files: { read, excluded: Math.max(0, stats.length - chosen.length) + tooBig },
    skills: out,
    unattributed: acc.unattributed,
    note: 'main-session transcripts only; calls are attributed per turn after the skill is invoked'
  }
}
