// Tests for skill-evals: frontmatter parsing, each rule, and the repo gate (owned skills carry no errors).
import { test } from '../../map-codebase/harness.mjs'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import * as SE from './skill-evals.mjs'

const skill = (fm, body = '# Title\n\nBody.\n') => `---\n${fm}\n---\n\n${body}`
const rules = (folder, text) => SE.checkSkill(folder, text).map(f => f.rule)
const GOOD = 'name: demo\ndescription: Does a thing for the user. Use for /demo.'

// ----------------------------------------------------------------------------- parser

test('parseSkill: plain, quoted-with-colon, folded, literal and list values', () => {
  const p = SE.parseSkill(skill([
    'name: demo',
    'description: "UI/UX design: styles, palettes. Use when designing."',
    'when_to_use: >',
    '  First line.',
    '  Second line.',
    'notes: |',
    '  keep',
    '  newlines',
    'allowed-tools:',
    '  - Read',
    "  - 'Bash(git *)'"
  ].join('\n')))
  assert.equal(p.ok, true)
  assert.equal(p.fields.name, 'demo')
  assert.equal(p.fields.description, 'UI/UX design: styles, palettes. Use when designing.')
  assert.equal(p.fields.when_to_use, 'First line. Second line.')
  assert.equal(p.fields.notes, 'keep\nnewlines')
  assert.deepEqual(p.fields['allowed-tools'], ['Read', 'Bash(git *)'])
})

test('parseSkill: a folded description is the text, not the character ">"', () => {
  const p = SE.parseSkill(skill('name: demo\ndescription: >\n  Split things up,\n  then run them.\nargument-hint: x'))
  assert.equal(p.fields.description, 'Split things up, then run them.')
  assert.equal(p.fields['argument-hint'], 'x')
})

test('parseSkill: CRLF input, missing and unclosed fences', () => {
  assert.equal(SE.parseSkill('---\r\nname: a\r\ndescription: b\r\n---\r\nbody\r\n').fields.name, 'a')
  assert.equal(SE.parseSkill('no fence').ok, false)
  assert.equal(SE.parseSkill('---\nname: a\n').ok, false)
})

test('parseSkill: body line count excludes the frontmatter', () => {
  const p = SE.parseSkill(skill(GOOD, 'a\nb\nc\n'))
  assert.equal(p.bodyLines, 4) // the blank line after the fence, then a, b, c
})

// ----------------------------------------------------------------------------- rules

test('checkSkill: a clean skill has no findings', () => {
  assert.deepEqual(SE.checkSkill('demo', skill(GOOD)), [])
})

test('checkSkill: name must match folder, be lowercase-hyphen, short and unreserved', () => {
  assert.ok(rules('other', skill(GOOD)).includes('name-matches-folder'))
  assert.ok(rules('Demo', skill('name: Demo\ndescription: d. Use for /x.')).includes('name-format'))
  assert.ok(rules('claude-helper', skill('name: claude-helper\ndescription: d. Use for /x.')).includes('name-reserved'))
  const long = 'a'.repeat(65)
  assert.ok(rules(long, skill(`name: ${long}\ndescription: d. Use for /x.`)).includes('name-length'))
  assert.ok(rules('demo', skill('description: d. Use for /x.')).includes('name'))
})

test('checkSkill: description is required, <= 1024, with no XML tags', () => {
  assert.ok(rules('demo', skill('name: demo')).includes('description'))
  assert.ok(rules('demo', skill(`name: demo\ndescription: ${'x'.repeat(1030)} Use for /demo.`)).includes('description-length'))
  assert.ok(rules('demo', skill('name: demo\ndescription: Writes <file>.md. Use for /demo.')).includes('description-xml'))
  // a comparison sign is not a tag
  assert.ok(!rules('demo', skill('name: demo\ndescription: Handles x < 5 and y > 3. Use for /demo.')).includes('description-xml'))
})

test('checkSkill: description + when_to_use is capped at the 1536-char listing limit', () => {
  const fm = `name: demo\ndescription: ${'a'.repeat(900)} Use for /demo.\nwhen_to_use: ${'b'.repeat(700)}`
  assert.ok(rules('demo', skill(fm)).includes('listing-length'))
})

test('checkSkill: person and when-to-use are warnings, not errors', () => {
  const f = SE.checkSkill('demo', skill('name: demo\ndescription: I can help you with files.'))
  assert.ok(f.some(x => x.rule === 'description-person' && x.severity === 'warn'))
  assert.ok(f.some(x => x.rule === 'description-when' && x.severity === 'warn'))
  assert.ok(f.every(x => x.severity === 'warn'))
})

test('checkSkill: unknown keys warn; every documented key is known', () => {
  const f = SE.checkSkill('demo', skill(`${GOOD}\nflavour: spicy\nmodel: sonnet\ntools-needed: Read`))
  assert.deepEqual(f.map(x => x.rule), ['unknown-key'])
  assert.match(f[0].message, /flavour/)
})

test('checkSkill: tools-needed must sit inside allowed-tools, patterns stripped', () => {
  assert.deepEqual(rules('demo', skill(`${GOOD}\nallowed-tools: Read, Bash(git *)\ntools-needed: Read, Bash`)), [])
  const f = SE.checkSkill('demo', skill(`${GOOD}\nallowed-tools: Read\ntools-needed: Read, Write`))
  assert.deepEqual(f.map(x => x.rule), ['tools-needed-subset'])
  assert.match(f[0].message, /Write/)
})

test('checkSkill: body over 500 lines warns; backslash paths warn outside code fences only', () => {
  assert.ok(rules('demo', skill(GOOD, 'x\n'.repeat(501))).includes('body-length'))
  assert.ok(rules('demo', skill(GOOD, 'See scripts\\helper.py for it.\n')).includes('path-backslash'))
  assert.ok(!rules('demo', skill(GOOD, '```\nscripts\\helper.py\n```\n')).includes('path-backslash'))
})

// ----------------------------------------------------------------------------- repo scan

test('checkRepo: scans folders holding a SKILL.md and separates vendored skills', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'se-'))
  const put = (n, text) => { fs.mkdirSync(path.join(root, n), { recursive: true }); fs.writeFileSync(path.join(root, n, 'SKILL.md'), text) }
  put('demo', skill(GOOD))
  put('broken', skill('name: wrong\ndescription: d. Use for /broken.'))
  put('ui-ux-pro-max', skill('name: other\ndescription: d. Use for /x.'))
  fs.mkdirSync(path.join(root, 'no-skill'))
  const r = SE.checkRepo(root)
  assert.deepEqual(r.skills.map(s => s.skill), ['broken', 'demo', 'ui-ux-pro-max'])
  assert.equal(r.errors, 2)
  assert.equal(r.gating, 1) // the vendored skill's error never gates
  assert.match(SE.report(root), /ERROR broken \[name-matches-folder\]/)
  assert.match(SE.report(root), /3 skills, 2 errors \(1 gating\)/)
})

test('this repo: no skill we own has an error finding', () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
  const r = SE.checkRepo(root)
  const bad = r.skills.filter(s => !s.vendored).flatMap(s => s.findings.filter(f => f.severity === 'error').map(f => `${s.skill} [${f.rule}] ${f.message}`))
  assert.deepEqual(bad, [])
})

// ----------------------------------------------------------------------------- reference files

function refRepo (files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sr-'))
  for (const [f, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true })
    fs.writeFileSync(path.join(root, f), text)
  }
  return root
}
const long = n => Array.from({ length: n }, (_, i) => `line ${i}`).join('\n') + '\n'

test('checkReferences: a reference file over 100 lines needs a table of contents at the top', () => {
  const root = refRepo({ 'demo/SKILL.md': skill(GOOD), 'demo/big.md': '# Big\n\n' + long(120), 'demo/ok.md': '# Ok\n\n## Contents\n- a\n\n' + long(120), 'demo/small.md': long(50) })
  const f = SE.checkReferences(root, 'demo')
  assert.deepEqual(f.map(x => `${x.rule}:${x.file}`), ['reference-toc:demo/big.md'])
  assert.equal(f[0].severity, 'warn')
})

test('checkReferences: a linked contents list counts as a table of contents', () => {
  const root = refRepo({ 'demo/SKILL.md': skill(GOOD), 'demo/big.md': '# Big\n\n- [One](#one)\n- [Two](#two)\n\n' + long(120) })
  assert.deepEqual(SE.checkReferences(root, 'demo'), [])
})

test('checkReferences: a reference file that points at another is nested too deep; CLAUDE.md is not a reference', () => {
  const root = refRepo({ 'demo/SKILL.md': skill(GOOD), 'demo/a.md': 'See `b.md` first.\n', 'demo/b.md': 'standalone\n', 'demo/CLAUDE.md': '`a.md` and `b.md`\n' })
  assert.deepEqual(SE.checkReferences(root, 'demo').map(x => `${x.rule}:${x.file}`), ['reference-depth:demo/a.md'])
})

test('checkRepo: reference findings are part of the report and never gate', () => {
  const root = refRepo({ 'demo/SKILL.md': skill(GOOD), 'demo/big.md': long(130) })
  const r = SE.checkRepo(root)
  assert.equal(r.gating, 0)
  assert.equal(r.warnings, 1)
  assert.match(SE.report(root), /WARN demo\/big\.md \[reference-toc\]/)
})
