// Tests for tool-usage: manifest parsing, attribution from the transcript, dedupe, declared-vs-used diff, read-only.
import { test } from '../../map-codebase/harness.mjs'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import * as TU from './tool-usage.mjs'

const tmp = p => fs.mkdtempSync(path.join(os.tmpdir(), p))
const jl = (...entries) => entries.map(e => (typeof e === 'string' ? e : JSON.stringify(e))).join('\n') + '\n'
const user = (promptId, content) => ({ type: 'user', promptId, message: { role: 'user', content } })
const slash = (promptId, name) => user(promptId, `<command-name>/${name}</command-name>\n<command-message>${name}</command-message>\n<command-args></command-args>`)
const result = promptId => user(promptId, [{ type: 'tool_result', tool_use_id: 'x', content: 'ok' }])
const call = (id, name, input = {}) => ({ type: 'assistant', message: { id: `m-${id}`, content: [{ type: 'tool_use', id, name, input }] } })
const SKILL_TOOL = (id, skill) => call(id, 'Skill', { skill })

/** A project: skills dir with SKILL.md files, a transcript dir, and an isolated home. */
function fixture (skills = {}, transcripts = {}) {
  const root = tmp('tu-root-')
  const skillsDir = path.join(root, 'skills')
  for (const [name, fm] of Object.entries(skills)) {
    fs.mkdirSync(path.join(skillsDir, name), { recursive: true })
    fs.writeFileSync(path.join(skillsDir, name, 'SKILL.md'), `---\nname: ${name}\ndescription: d\n${fm}---\n\n# ${name}\n`)
  }
  const transcriptDir = path.join(root, 'transcripts')
  fs.mkdirSync(transcriptDir)
  let t = 1_700_000_000
  for (const [file, text] of Object.entries(transcripts)) {
    fs.writeFileSync(path.join(transcriptDir, file), text)
    fs.utimesSync(path.join(transcriptDir, file), t, t)
    t += 100
  }
  return { root, opts: { transcriptDir, skillsDirs: [skillsDir], home: path.join(root, 'home') } }
}
const byName = (r, name) => r.skills.find(s => s.skill === name)

/** Every file and its size under a directory, for the writes-nothing check. */
function snapshot (dir, out = {}) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name)
    if (e.isDirectory()) snapshot(p, out)
    else { const st = fs.statSync(p); out[p] = `${st.size}:${st.mtimeMs}` }
  }
  return out
}

// ------------------------------------------------------------------ manifests

test('tool-usage: declaredTools reads inline, comma, quoted and block lists, strips (args), and null when absent', () => {
  const md = v => `---\nname: x\ndescription: d\n${v}---\nbody\n`
  assert.deepEqual(TU.declaredTools(md('tools-needed: Bash, Read, Grep\n')), ['Bash', 'Read', 'Grep'])
  assert.deepEqual(TU.declaredTools(md('tools-needed: [Bash, "Read", \'Grep\']\n')), ['Bash', 'Read', 'Grep'])
  assert.deepEqual(TU.declaredTools(md('tools-needed:\n  - Bash(git:*)\n  - Read\n  - Read\n')), ['Bash', 'Read'])
  assert.deepEqual(TU.declaredTools(md('tools-needed: Bash, Read\r\n').replace(/\n/g, '\r\n')), ['Bash', 'Read'])
  assert.deepEqual(TU.declaredTools(md('tools-needed:\n')), [])
  assert.equal(TU.declaredTools(md('allowed-tools: Bash\n')), null) // allowed-tools is a different field
  assert.equal(TU.declaredTools('no frontmatter'), null)
  assert.equal(TU.declaredTools('---\nname: x\nno closing fence'), null)
  assert.equal(TU.declaredTools(null), null)
})

test('tool-usage: covers matches exact names, mcp server prefixes and trailing wildcards only', () => {
  assert.equal(TU.covers('Bash', 'Bash'), true)
  assert.equal(TU.covers('mcp__chrome', 'mcp__chrome__click'), true)
  assert.equal(TU.covers('mcp__chrome*', 'mcp__chrome_x__click'), true)
  assert.equal(TU.covers('mcp__chrome', 'mcp__chrome2__click'), false)
  assert.equal(TU.covers('Read', 'ReadX'), false)
  assert.equal(TU.covers('Bash', 'Bash__x'), true) // same prefix rule as mcp servers
})

test('tool-usage: readManifest refuses names that could leave the skills dir', () => {
  const { opts, root } = fixture({ kevin: 'tools-needed: Read\n' })
  fs.writeFileSync(path.join(root, 'SKILL.md'), '---\nname: x\n---\n')
  assert.deepEqual(TU.readManifest('kevin', opts.skillsDirs).declared, ['Read'])
  for (const bad of ['..', '../transcripts', 'a/b', 'a\\b', '', null, '.hidden']) assert.equal(TU.readManifest(bad, opts.skillsDirs), null, String(bad))
  assert.equal(TU.readManifest('missing', opts.skillsDirs), null)
})

test('tool-usage: transcriptDirFor turns the project path into the projects-folder slug', () => {
  const dir = TU.transcriptDirFor('C:\\Users\\Jason_Weiss\\Projects\\claude-skills', 'HOME')
  const slug = path.basename(dir)
  assert.match(slug, /^[A-Za-z0-9-]+$/)
  assert.ok(slug.endsWith('-Projects-claude-skills'))
  assert.equal(path.basename(path.dirname(dir)), 'projects')
})

// ------------------------------------------------------------------ attribution

test('tool-usage: a slash-opened turn attributes every call in that turn, and the next turn is separate', () => {
  const f = fixture({ kevin: 'tools-needed: Read, Bash\n' }, {
    'a.jsonl': jl(slash('p1', 'kevin'), call('t1', 'Read'), result('p1'), call('t2', 'Bash'), call('t3', 'Bash'),
      user('p2', 'now something else'), call('t4', 'Grep'))
  })
  const r = TU.report(f.root, [], f.opts)
  assert.deepEqual(byName(r, 'kevin').tools, { Read: 1, Bash: 2 })
  assert.equal(byName(r, 'kevin').turns, 1)
  assert.deepEqual(r.unattributed, { Grep: 1 })
})

test('tool-usage: a Skill tool call attributes the calls after it, not the ones before', () => {
  const f = fixture({ 'plan-feature': 'tools-needed: Read, Write\n' }, {
    'a.jsonl': jl(user('p1', 'plan this'), call('t0', 'Glob'), SKILL_TOOL('t1', 'plan-feature'), call('t2', 'Read'), call('t3', 'Write'))
  })
  const r = TU.report(f.root, [], f.opts)
  assert.deepEqual(byName(r, 'plan-feature').tools, { Read: 1, Write: 1 })
  assert.deepEqual(r.unattributed, { Glob: 1, Skill: 1 }) // the Skill call itself precedes the attribution
})

test('tool-usage: built-in slash commands and unknown names are not skills', () => {
  const f = fixture({ kevin: 'tools-needed: Read\n' }, { 'a.jsonl': jl(slash('p1', 'model'), call('t1', 'Read'), slash('p2', 'clear'), call('t2', 'Bash')) })
  const r = TU.report(f.root, [], f.opts)
  assert.deepEqual(r.skills, [])
  assert.deepEqual(r.unattributed, { Read: 1, Bash: 1 })
})

test('tool-usage: two invocations in separate turns count two turns and add up the tools', () => {
  const f = fixture({ kevin: 'tools-needed: Read\n' }, { 'a.jsonl': jl(slash('p1', 'kevin'), call('t1', 'Read'), slash('p2', 'kevin'), call('t2', 'Read'), call('t3', 'Read')) })
  const k = byName(TU.report(f.root, [], f.opts), 'kevin')
  assert.equal(k.turns, 2)
  assert.deepEqual(k.tools, { Read: 3 })
})

test('tool-usage: a tool_use id seen twice, in one file or across files, counts once', () => {
  const dup = jl(slash('p1', 'kevin'), call('t1', 'Read'), call('t1', 'Read'))
  const f = fixture({ kevin: 'tools-needed: Read\n' }, { 'a.jsonl': dup, 'b.jsonl': dup }) // a resumed session repeats history
  const r = TU.report(f.root, [], f.opts)
  assert.deepEqual(byName(r, 'kevin').tools, { Read: 1 })
})

test('tool-usage: malformed lines, odd entries and parallel tool_use blocks are tolerated', () => {
  const parallel = { type: 'assistant', message: { id: 'm9', content: [{ type: 'text', text: 'x' }, { type: 'tool_use', id: 'a', name: 'Read', input: {} }, { type: 'tool_use', id: 'b', name: 'Grep', input: {} }, { type: 'tool_use', name: 5 }, null] } }
  const f = fixture({ kevin: 'tools-needed: Read, Grep\n' }, {
    'a.jsonl': jl('not json', '', '{"type":"user"}', '[1]', 'null', slash('p1', 'kevin'), parallel, { type: 'assistant', message: { content: 'plain' } })
  })
  assert.deepEqual(byName(TU.report(f.root, [], f.opts), 'kevin').tools, { Read: 1, Grep: 1 })
})

test('tool-usage: a command-name in a text block of an array content is recognised', () => {
  const f = fixture({ kevin: 'tools-needed: Read\n' }, { 'a.jsonl': jl(user('p1', [{ type: 'text', text: '<command-name>/kevin</command-name>' }]), call('t1', 'Read')) })
  assert.deepEqual(byName(TU.report(f.root, [], f.opts), 'kevin').tools, { Read: 1 })
})

// ------------------------------------------------------------------ declared vs used

test('tool-usage: report lists undeclared and unused tools and marks drift', () => {
  const f = fixture({ kevin: 'tools-needed: Read, Bash, Glob\n' }, {
    'a.jsonl': jl(slash('p1', 'kevin'), call('t1', 'Read'), call('t2', 'Edit'), call('t3', 'Write'), call('t4', 'Skill'))
  })
  const k = byName(TU.report(f.root, [], f.opts), 'kevin')
  assert.deepEqual(k.undeclared, ['Edit', 'Write'])
  assert.deepEqual(k.unused, ['Bash', 'Glob'])
  assert.deepEqual(k.declared, ['Read', 'Bash', 'Glob'])
  assert.equal(k.status, 'drift')
})

test('tool-usage: used equals declared is ok, and the Skill tool and mcp prefixes are not drift', () => {
  const f = fixture({ kevin: 'tools-needed: Read, mcp__chrome\n' }, {
    'a.jsonl': jl(slash('p1', 'kevin'), call('t1', 'Read'), call('t2', 'mcp__chrome__click'), call('t3', 'mcp__chrome__fill'), SKILL_TOOL('t4', 'other'))
  })
  const k = byName(TU.report(f.root, [], f.opts), 'kevin')
  assert.deepEqual([k.undeclared, k.unused, k.status], [[], [], 'ok'])
})

test('tool-usage: status distinguishes a skill without tools-needed from an unknown skill', () => {
  const f = fixture({ plain: '' }, { 'a.jsonl': jl(slash('p1', 'plain'), call('t1', 'Read'), SKILL_TOOL('t2', 'plugin:thing'), call('t3', 'Bash')) })
  const r = TU.report(f.root, [], f.opts)
  assert.equal(byName(r, 'plain').status, 'no-manifest')
  assert.equal(byName(r, 'plain').declared, null)
  assert.deepEqual(byName(r, 'plain').undeclared, [])
  assert.equal(byName(r, 'plugin:thing').status, 'unknown-skill')
  assert.equal(byName(r, 'plugin:thing').tools.Bash, 1)
})

test('tool-usage: the skills argument limits the report and accepts a bare string or a leading slash', () => {
  const f = fixture({ kevin: 'tools-needed: Read\n', plan: 'tools-needed: Read\n' }, { 'a.jsonl': jl(slash('p1', 'kevin'), call('t1', 'Read'), slash('p2', 'plan'), call('t2', 'Read')) })
  assert.deepEqual(TU.report(f.root, ['kevin'], f.opts).skills.map(s => s.skill), ['kevin'])
  assert.deepEqual(TU.report(f.root, '/plan', f.opts).skills.map(s => s.skill), ['plan'])
  assert.deepEqual(TU.report(f.root, [], f.opts).skills.map(s => s.skill).sort(), ['kevin', 'plan'])
})

test('tool-usage: skills are ordered by turns, then name', () => {
  const f = fixture({ a: 'tools-needed: Read\n', b: 'tools-needed: Read\n' }, { 'x.jsonl': jl(slash('p1', 'b'), call('t1', 'Read'), slash('p2', 'a'), call('t2', 'Read'), slash('p3', 'b'), call('t3', 'Read')) })
  assert.deepEqual(TU.report(f.root, [], f.opts).skills.map(s => s.skill), ['b', 'a'])
})

// ------------------------------------------------------------------ files and safety

test('tool-usage: only the most recent maxFiles transcripts are read and the rest are counted as excluded', () => {
  const f = fixture({ kevin: 'tools-needed: Read\n' }, {
    '1.jsonl': jl(slash('p1', 'kevin'), call('o1', 'Read')),
    '2.jsonl': jl(slash('p2', 'kevin'), call('n1', 'Read'))
  })
  const r = TU.report(f.root, [], { ...f.opts, maxFiles: 1 })
  assert.deepEqual(r.files, { read: 1, excluded: 1 })
  assert.deepEqual(byName(r, 'kevin').tools, { Read: 1 })
  assert.equal(TU.report(f.root, [], { ...f.opts, maxFileBytes: 10 }).files.excluded, 2)
})

test('tool-usage: subagent transcripts and non-jsonl files are not read', () => {
  const f = fixture({ kevin: 'tools-needed: Read\n' }, { 'a.jsonl': jl(slash('p1', 'kevin'), call('t1', 'Read')), 'notes.txt': jl(slash('p9', 'kevin'), call('z', 'Bash')) })
  fs.mkdirSync(path.join(f.opts.transcriptDir, 'a', 'subagents'), { recursive: true })
  fs.writeFileSync(path.join(f.opts.transcriptDir, 'a', 'subagents', 'agent-1.jsonl'), jl(slash('p8', 'kevin'), call('q', 'Bash')))
  const r = TU.report(f.root, [], f.opts)
  assert.deepEqual(byName(r, 'kevin').tools, { Read: 1 })
  assert.equal(r.files.read, 1)
})

test('tool-usage: a missing transcript dir gives an empty report, not an error', () => {
  const r = TU.report(path.join(os.tmpdir(), 'tu-nope-project'), [], { home: path.join(os.tmpdir(), 'tu-nope-home') })
  assert.deepEqual(r.skills, [])
  assert.deepEqual(r.files, { read: 0, excluded: 0 })
  assert.deepEqual(r.unattributed, {})
})

test('tool-usage: report writes nothing (transcripts, skills and the project stay byte-identical)', () => {
  const f = fixture({ kevin: 'tools-needed: Read\n' }, { 'a.jsonl': jl(slash('p1', 'kevin'), call('t1', 'Read'), call('t2', 'Edit')) })
  const before = snapshot(f.root)
  TU.report(f.root, [], f.opts)
  TU.report(f.root, ['kevin'], f.opts)
  assert.deepEqual(snapshot(f.root), before)
  assert.deepEqual(fs.readdirSync(f.root).sort(), ['skills', 'transcripts'])
})
