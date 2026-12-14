// Tests for skill-contracts: each rule catches its drift on a throwaway repo, and this repo passes them all.
import { test } from '../../map-codebase/harness.mjs'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import * as SC from './skill-contracts.mjs'

const TF_TEMPLATE = '```markdown\n# Test Report\n\n## Verdict\n<one line: ship / fix first / do not ship>\n\n## Passes\n## Critical Failures\n```\n'
const KV_TEMPLATE = '```markdown\n# Kevin Report\n\n## Verdict\n<one line: usable / confusing in places / broken>\n\n## Issues\n1. **[Critical|Confusing|Minor]** <title>\n```\n'
const CONTRACT = '| Feature plan | `.claude/plans/FEATURE_PLAN_<Name>.md` | a | b |\n| Ledger | `.claude/plans/<Name>.ledger.md` | a | b |\n| Test report | `.claude/reports/TEST_REPORT_<Name>.md` | a | b |\n| Kevin | `.claude/reports/KEVIN_REPORT_<Name>.md` | a | b |\n'
const front = n => `---\nname: ${n}\ndescription: d. Use for /${n}.\n---\n\n`

/** A throwaway skills repo; `over` replaces any file by its repo-relative path. */
function repo (over = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-'))
  const files = {
    'tooling/cli.mjs': "const MODULES = {\n  demo: () => import(libUrl('demo.mjs')),\n  'two-word': () => import(libUrl('two-word.mjs'))\n}\n",
    'tooling/lib/demo.mjs': 'export function go () { return 1 }\nexport const notFn = 3\n',
    'tooling/lib/two-word.mjs': 'export function run () { return 2 }\n',
    '_shared/pipeline-contract.md': CONTRACT,
    '_shared/other.md': 'x\n',
    'test-feature/SKILL.md': front('test-feature') + TF_TEMPLATE,
    'kevin/SKILL.md': front('kevin') + KV_TEMPLATE,
    'plan-feature/SKILL.md': front('plan-feature') + 'Writes `.claude/plans/FEATURE_PLAN_<Name>.md`. Reads `_shared/other.md` and `kevin/SKILL.md`.\n',
    'plan-feature/notes.md': 'Run `node ~/.claude/skills/tooling/cli.mjs demo.go \'[1]\'` and `cli.mjs two-word.run`.\n',
    ...over
  }
  for (const [f, text] of Object.entries(files)) {
    if (text === null) continue
    fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true })
    fs.writeFileSync(path.join(root, f), text)
  }
  return root
}
const rules = async root => (await SC.checkContracts(root)).findings.map(f => `${f.rule}:${f.file}`)

test('checkContracts: a consistent repo has no findings', async () => {
  assert.deepEqual((await SC.checkContracts(repo())).findings, [])
})

// ----------------------------------------------------------------------------- cli-ref

test('extractCliRefs: reads module.export, skips placeholders, de-duplicates', () => {
  const t = "node ~/.claude/skills/tooling/cli.mjs ledger.rollupFile '[1]' and cli.mjs ledger.rollupFile again; usage: cli.mjs <module>.<export>; cli.mjs 'token-cost.sessionCost'"
  assert.deepEqual(SC.extractCliRefs(t), [{ module: 'ledger', fn: 'rollupFile' }, { module: 'token-cost', fn: 'sessionCost' }])
})

test('cliModules: reads quoted and bare keys from the MODULES table', () => {
  assert.deepEqual(SC.cliModules("const M = {\n  a: () => import(libUrl('a.mjs')),\n  'b-c': () => import(libUrl('b-c.mjs'))\n}"), { a: 'a.mjs', 'b-c': 'b-c.mjs' })
})

test('cli-ref: an unregistered module, a missing export and a non-function export are each an error', async () => {
  const f = await rules(repo({ 'plan-feature/notes.md': 'cli.mjs facts.promote and cli.mjs demo.gone and cli.mjs demo.notFn\n' }))
  assert.equal(f.filter(x => x.startsWith('cli-ref:')).length, 3)
})

// ----------------------------------------------------------------------------- file-ref

test('extractFileRefs: keeps repo-rooted paths only, drops patterns and foreign paths', () => {
  const t = 'See `_shared/a.md`, `~/.claude/skills/kevin/e2e.md`, `kevin/x.md`, `.claude/maps/a.md`, `src/app.js`, `_shared/<x>.md`, `https://a/b.md`.'
  assert.deepEqual(SC.extractFileRefs(t, ['kevin']), ['_shared/a.md', 'kevin/e2e.md', 'kevin/x.md'])
})

test('file-ref: a cited shared or sibling-skill file that does not exist is an error', async () => {
  const f = await rules(repo({ 'plan-feature/SKILL.md': front('plan-feature') + 'Reads `_shared/missing.md` and `kevin/gone.md`.\n' }))
  assert.deepEqual(f.filter(x => x.startsWith('file-ref:')), ['file-ref:plan-feature/SKILL.md', 'file-ref:plan-feature/SKILL.md'])
})

// ----------------------------------------------------------------------------- report-shape

test('report-shape: dropping a heading or a verdict word is an error', async () => {
  const noCrit = repo({ 'test-feature/SKILL.md': front('test-feature') + TF_TEMPLATE.replace('## Critical Failures\n', '') })
  assert.ok((await rules(noCrit)).includes('report-shape:test-feature/SKILL.md'))
  const noShip = repo({ 'test-feature/SKILL.md': front('test-feature') + TF_TEMPLATE.replace('ship / ', 'go / ') })
  assert.ok((await rules(noShip)).includes('report-shape:test-feature/SKILL.md'))
  const noTag = repo({ 'kevin/SKILL.md': front('kevin') + KV_TEMPLATE.replace('[Critical|Confusing|Minor]', '[High]') })
  assert.ok((await rules(noTag)).includes('report-shape:kevin/SKILL.md'))
  const noUsable = repo({ 'kevin/SKILL.md': front('kevin') + KV_TEMPLATE.replace('usable / ', 'fine / ') })
  assert.ok((await rules(noUsable)).includes('report-shape:kevin/SKILL.md'))
})

// ----------------------------------------------------------------------------- artifact-path

test('contractArtifactPatterns: normalises placeholders and globs', () => {
  const p = SC.contractArtifactPatterns(CONTRACT)
  assert.ok(p.has('.claude/plans/FEATURE_PLAN_<>.md') && p.has('.claude/reports/KEVIN_REPORT_<>.md'))
  assert.equal(p.size, 4)
})

test('artifact-path: a glob and a roadmap round file pass; an invented artifact path fails', async () => {
  const ok = repo({ 'plan-feature/notes.md': 'Prune `.claude/plans/FEATURE_PLAN_*.md`; round `.claude/reports/<report>.round<k>.md`.\n' })
  assert.deepEqual((await SC.checkContracts(ok)).findings, [])
  const bad = repo({ 'plan-feature/notes.md': 'Writes `.claude/plans/PLAN_<Name>.md`.\n' })
  assert.deepEqual(await rules(bad), ['artifact-path:plan-feature/notes.md'])
})

test('artifact-path: non-pipeline skills are not scanned (map examples are noise)', async () => {
  const f = await rules(repo({ 'map-codebase/SKILL.md': front('map-codebase') + 'Example `.claude/plans/whatever.md`.\n' }))
  assert.deepEqual(f, [])
})

// ----------------------------------------------------------------------------- repo scan

test('report: one line per finding and a total', async () => {
  const out = await SC.report(repo({ 'plan-feature/notes.md': 'cli.mjs facts.promote\n' }))
  assert.match(out, /^ERROR plan-feature\/notes\.md \[cli-ref\] cli\.mjs facts\.promote: no module "facts"/)
  assert.match(out, /1 contract errors$/)
})

test('this repo: every skill contract holds', async () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
  const r = await SC.checkContracts(root)
  assert.deepEqual(r.findings.map(f => `${f.file} [${f.rule}] ${f.message}`), [])
})

// ----------------------------------------------------------------------------- editReport (hook #8)

test('editReport: errors always show; a warning shows only for the file just edited', async () => {
  const root = repo({
    'kevin/SKILL.md': front('kevin') + KV_TEMPLATE + 'Cites `_shared/missing.md`.\n',
    'kevin/haiku.md': 'See `e2e.md`.\n',
    'kevin/e2e.md': 'standalone\n'
  })
  const skillEdit = await SC.editReport(root, 'kevin', 'SKILL.md')
  assert.equal(skillEdit.length, 1)
  assert.match(skillEdit[0], /^ERROR kevin\/SKILL\.md \[file-ref\] cites `_shared\/missing\.md`/)
  const haikuEdit = await SC.editReport(root, 'kevin', 'haiku.md')
  assert.ok(haikuEdit.some(l => /^WARN kevin\/haiku\.md \[reference-depth\]/.test(l)))
  assert.ok(!skillEdit.some(l => /reference-depth/.test(l)))
})

test('editReport: frontmatter errors come with the contract errors; report-shape follows test-feature and kevin edits', async () => {
  const root = repo({ 'test-feature/SKILL.md': front('wrong-name') + TF_TEMPLATE.replace('## Critical Failures\n', '') })
  const lines = await SC.editReport(root, 'test-feature', 'SKILL.md')
  assert.ok(lines.some(l => /\[name-matches-folder\]/.test(l)))
  assert.ok(lines.some(l => /\[report-shape\]/.test(l)))
})

test('editReport: a clean skill is silent, and so is this repo for kevin', async () => {
  assert.deepEqual(await SC.editReport(repo(), 'plan-feature', 'SKILL.md'), [])
  const real = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
  assert.deepEqual(await SC.editReport(real, 'kevin', 'SKILL.md'), [])
})
