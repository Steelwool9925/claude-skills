// skill-contracts.mjs — deterministic checks that what the skills SAY still matches what exists. Report-first:
// reads files, writes NOTHING, calls no model and no network. Complements skill-evals.mjs (one SKILL.md at a time):
// these cross files.
//
//   cli-ref        every `cli.mjs <module>.<export>` a skill names resolves to a registered module and a real export
//   file-ref       every backticked `_shared/…`, `~/.claude/skills/…` or `<skill>/…` path a skill cites exists
//   report-shape   the test-feature and kevin report templates keep the headings and verdict words hook #17's
//                  parser (`parseReport` in loop-guard.mjs) reads — checked by feeding it a report built from them
//   artifact-path  every `.claude/plans/…` or `.claude/reports/…` file a pipeline skill cites is one the shared
//                  pipeline contract's artifact table defines
//
//   node ~/.claude/skills/tooling/cli.mjs skill-contracts.report '["<skills root>"]'
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { listSkills, VENDORED, checkSkill, checkReferences } from './skill-evals.mjs'
import { parseReport } from './loop-guard.mjs'

/** Skills that write or name pipeline artifacts; the artifact-path rule reads only these (map examples are noise). */
export const PIPELINE_SKILLS = ['plan-feature', 'execute-plan', 'test-feature', 'kevin', 'cleanup-crew', 'roadmap-loop', 'pigeon', 'handoff']

/** Top-level folders a backticked `<folder>/…` path may start with and still be a repo-relative reference. */
const REPO_TOP = ['_shared', 'tooling', 'map-codebase', 'browser-runner', 'claude-monitor']

const rel = p => p.split(path.sep).join('/')

/** Every `.md` under `dir` (recursively), skipping node_modules and license files. */
export function markdownFiles (dir) {
  const out = []
  const walk = d => {
    let entries = []
    try { entries = fs.readdirSync(d, { withFileTypes: true }) } catch { return }
    for (const e of entries) {
      const p = path.join(d, e.name)
      if (e.isDirectory()) { if (e.name !== 'node_modules' && e.name !== '.git') walk(p) } else if (/\.md$/.test(e.name) && !/^LICENSE/i.test(e.name)) out.push(p)
    }
  }
  walk(dir)
  return out.sort()
}

// ----------------------------------------------------------------------------- cli-ref

/** `cli.mjs <module>.<export>` mentions in a text, as unique { module, fn }. Placeholders like `<module>` are skipped. */
export function extractCliRefs (text) {
  const seen = new Set()
  const out = []
  for (const m of String(text).matchAll(/cli\.mjs['"]?\s+['"]?([a-z][a-z0-9-]*)\.([A-Za-z_]\w*)/g)) {
    const k = `${m[1]}.${m[2]}`
    if (!seen.has(k)) { seen.add(k); out.push({ module: m[1], fn: m[2] }) }
  }
  return out
}

/** The module-name -> lib file map registered in cli.mjs's MODULES table. */
export function cliModules (cliSource) {
  const map = {}
  for (const m of String(cliSource).matchAll(/^\s*'?([a-z][a-z0-9-]*)'?:\s*\(\)\s*=>\s*import\(libUrl\('([\w.-]+\.mjs)'\)\)/gm)) map[m[1]] = m[2]
  return map
}

export async function checkCliRefs (root, files) {
  const findings = []
  let modules = {}
  try { modules = cliModules(fs.readFileSync(path.join(root, 'tooling', 'cli.mjs'), 'utf8')) } catch {
    return [{ rule: 'cli-ref', severity: 'error', file: 'tooling/cli.mjs', message: 'cannot read tooling/cli.mjs' }]
  }
  const loaded = {}
  for (const f of files) {
    let text = ''
    try { text = fs.readFileSync(f, 'utf8') } catch { continue }
    for (const { module, fn } of extractCliRefs(text)) {
      const file = modules[module]
      if (!file) { findings.push({ rule: 'cli-ref', severity: 'error', file: rel(path.relative(root, f)), message: `cli.mjs ${module}.${fn}: no module "${module}" is registered in tooling/cli.mjs` }); continue }
      if (!(module in loaded)) {
        try { loaded[module] = await import(pathToFileURL(path.join(root, 'tooling', 'lib', file)).href) } catch (e) { loaded[module] = null }
      }
      if (!loaded[module]) findings.push({ rule: 'cli-ref', severity: 'error', file: rel(path.relative(root, f)), message: `cli.mjs ${module}.${fn}: tooling/lib/${file} does not load` })
      else if (typeof loaded[module][fn] !== 'function') findings.push({ rule: 'cli-ref', severity: 'error', file: rel(path.relative(root, f)), message: `cli.mjs ${module}.${fn}: ${file} has no exported function "${fn}"` })
    }
  }
  return findings
}

// ----------------------------------------------------------------------------- file-ref

/** Backticked repo paths in a text: `_shared/x.md`, `~/.claude/skills/x/y.md`, `<skill>/x.md`. Patterns with `<`, `*` or `{` are skipped. */
export function extractFileRefs (text, skillNames = []) {
  const tops = new Set([...REPO_TOP, ...skillNames])
  const out = []
  for (const m of String(text).matchAll(/`((?:~\/\.claude\/skills\/)?[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+\.(?:md|mjs|js|json|sh|txt|csv|cs))`/g)) {
    const p = m[1].replace(/^~\/\.claude\/skills\//, '')
    if (tops.has(p.split('/')[0]) && !out.includes(p)) out.push(p)
  }
  return out
}

export function checkFileRefs (root, files, skillNames) {
  const findings = []
  for (const f of files) {
    let text = ''
    try { text = fs.readFileSync(f, 'utf8') } catch { continue }
    for (const p of extractFileRefs(text, skillNames)) {
      if (!fs.existsSync(path.join(root, p))) findings.push({ rule: 'file-ref', severity: 'error', file: rel(path.relative(root, f)), message: `cites \`${p}\`, which does not exist` })
    }
  }
  return findings
}

// ----------------------------------------------------------------------------- report-shape

/** The options a template's verdict line offers: `<one line: ship / fix first / do not ship>` -> ['ship', 'fix first', 'do not ship']. */
export const verdictOptions = body => {
  const first = String(body || '').split('\n').map(l => l.trim()).find(l => l !== '') || ''
  return first.replace(/^<|>$/g, '').replace(/^one line:\s*/i, '').split('/').map(o => o.trim().toLowerCase()).filter(Boolean)
}

const sectionBody = (text, heading) => {
  const lines = text.replace(/\r\n/g, '\n').split('\n')
  const at = lines.findIndex(l => new RegExp(`^##\\s+${heading}\\b`).test(l))
  if (at === -1) return null
  const rest = lines.slice(at + 1)
  const end = rest.findIndex(l => /^##\s/.test(l))
  return (end === -1 ? rest : rest.slice(0, end)).join('\n')
}

/**
 * The report templates in test-feature/SKILL.md and kevin/SKILL.md must keep what `parseReport` reads: a
 * `## Verdict` whose options include the resolving word ("ship" / "usable"), and `## Critical Failures` (TEST) or
 * `## Issues` with a `[Critical…]` tag (KEVIN). Then a report built from those headings must parse as resolved.
 */
export function checkReportShapes (root) {
  const findings = []
  const bad = (file, message) => findings.push({ rule: 'report-shape', severity: 'error', file, message })
  const read = f => { try { return fs.readFileSync(path.join(root, f), 'utf8') } catch { return null } }

  const tf = read('test-feature/SKILL.md')
  if (tf === null) bad('test-feature/SKILL.md', 'cannot read test-feature/SKILL.md')
  else {
    const verdict = sectionBody(tf, 'Verdict')
    if (verdict === null) bad('test-feature/SKILL.md', 'report template has no `## Verdict` heading (loop-guard reads it)')
    else if (!verdictOptions(verdict).includes('ship')) bad('test-feature/SKILL.md', 'the `## Verdict` options no longer include "ship" (loop-guard resolves a report on that word)')
    if (sectionBody(tf, 'Critical Failures') === null) bad('test-feature/SKILL.md', 'report template has no `## Critical Failures` heading (loop-guard reads it)')
    if (findings.length === 0 && !parseReport('TEST', '# Test Report\n\n## Verdict\nship\n\n## Passes\n\n## Critical Failures\nNone\n\n## Coverage\n')) bad('tooling/lib/loop-guard.mjs', 'parseReport no longer resolves a report with the template headings, verdict "ship" and no critical failures')
  }

  const before = findings.length
  const kv = read('kevin/SKILL.md')
  if (kv === null) bad('kevin/SKILL.md', 'cannot read kevin/SKILL.md')
  else {
    const verdict = sectionBody(kv, 'Verdict')
    if (verdict === null) bad('kevin/SKILL.md', 'report template has no `## Verdict` heading (loop-guard reads it)')
    else if (!verdictOptions(verdict).includes('usable')) bad('kevin/SKILL.md', 'the `## Verdict` options no longer include "usable" (loop-guard resolves a report on that word)')
    const issues = sectionBody(kv, 'Issues')
    if (issues === null) bad('kevin/SKILL.md', 'report template has no `## Issues` heading (loop-guard reads it)')
    else if (!/\[Critical/.test(issues)) bad('kevin/SKILL.md', 'the `## Issues` template no longer tags items `[Critical…]` (loop-guard looks for that tag)')
    if (findings.length === before && !parseReport('KEVIN', '# Kevin Report\n\n## Verdict\nusable\n\n## Issues\n1. **[Minor]** a thing\n')) bad('tooling/lib/loop-guard.mjs', 'parseReport no longer resolves a kevin report with verdict "usable" and no critical issue')
  }
  return findings
}

// ----------------------------------------------------------------------------- artifact-path

const normalizeArtifact = p => p.replace(/<[^>]*>/g, '<>').replace(/\*/g, '<>')

/** The `.claude/plans/…` and `.claude/reports/…` file patterns in the pipeline contract's artifact table, normalised. */
export function contractArtifactPatterns (contractText) {
  const out = new Set()
  for (const m of String(contractText).matchAll(/`(\.claude\/(?:plans|reports)\/[^`]+\.md)`/g)) out.add(normalizeArtifact(m[1]))
  return out
}

/** `.claude/plans|reports/<file>.md` mentions in a text, as written. */
export function extractArtifactMentions (text) {
  const out = []
  for (const m of String(text).matchAll(/\.claude\/(?:plans|reports)\/[A-Za-z0-9_<>.*-]+\.md/g)) if (!out.includes(m[0])) out.push(m[0])
  return out
}

// A roadmap round file is derived from a report name, not a separate artifact.
const DERIVED = [/^\.claude\/reports\/<>\.round<>\.md$/]

export function checkArtifactPaths (root) {
  let contract = ''
  try { contract = fs.readFileSync(path.join(root, '_shared', 'pipeline-contract.md'), 'utf8') } catch {
    return [{ rule: 'artifact-path', severity: 'error', file: '_shared/pipeline-contract.md', message: 'cannot read the pipeline contract' }]
  }
  const patterns = contractArtifactPatterns(contract)
  if (patterns.size === 0) return [{ rule: 'artifact-path', severity: 'error', file: '_shared/pipeline-contract.md', message: 'no artifact paths found in the contract table (its format changed?)' }]
  const findings = []
  for (const skill of PIPELINE_SKILLS) {
    for (const f of markdownFiles(path.join(root, skill))) {
      let text = ''
      try { text = fs.readFileSync(f, 'utf8') } catch { continue }
      for (const mention of extractArtifactMentions(text)) {
        const n = normalizeArtifact(mention)
        if (!patterns.has(n) && !DERIVED.some(re => re.test(n))) findings.push({ rule: 'artifact-path', severity: 'error', file: rel(path.relative(root, f)), message: `cites \`${mention}\`, which the pipeline contract's artifact table does not define` })
      }
    }
  }
  return findings
}

// ----------------------------------------------------------------------------- repo scan

/** Run every contract check over `root`. Returns { findings, errors }; vendored skills are not scanned. */
export async function checkContracts (root) {
  const skills = listSkills(root).filter(s => !VENDORED.includes(s))
  const files = skills.flatMap(s => markdownFiles(path.join(root, s)))
  const findings = [
    ...await checkCliRefs(root, files),
    ...checkFileRefs(root, files, skills),
    ...checkReportShapes(root),
    ...checkArtifactPaths(root)
  ]
  return { findings, errors: findings.filter(f => f.severity === 'error').length }
}

/**
 * Findings for ONE edited file, as lines, for hook #8: the skill's frontmatter and reference-file findings plus the
 * cross-file contract findings that point into its folder (and the loop-guard report-shape ones when the folder is
 * test-feature or kevin). Errors always; a warning only when it is about the edited file itself, so a known
 * warning elsewhere in the skill never nags on every edit. `file` is the path inside the folder (`SKILL.md`, `e2e.md`).
 */
export async function editReport (root, folder, file = 'SKILL.md') {
  const here = `${folder}/${file}`
  const own = []
  try { own.push(...checkSkill(folder, fs.readFileSync(path.join(root, folder, 'SKILL.md'), 'utf8')).map(f => ({ ...f, file: `${folder}/SKILL.md` }))) } catch { /* no SKILL.md: nothing to lint */ }
  own.push(...checkReferences(root, folder))
  const files = markdownFiles(path.join(root, folder))
  const contract = [
    ...await checkCliRefs(root, files),
    ...checkFileRefs(root, files, listSkills(root)),
    ...(folder === 'test-feature' || folder === 'kevin' ? checkReportShapes(root) : []),
    ...(PIPELINE_SKILLS.includes(folder) ? checkArtifactPaths(root).filter(f => f.file.startsWith(`${folder}/`)) : [])
  ]
  return [...own, ...contract]
    .filter(f => f.severity === 'error' || f.file === here)
    .map(f => `${f.severity.toUpperCase()} ${f.file} [${f.rule}] ${f.message}`)
}

/** CLI face: one line per finding plus a total. Report only. */
export async function report (root) {
  const r = await checkContracts(root)
  const lines = r.findings.map(f => `${f.severity.toUpperCase()} ${f.file} [${f.rule}] ${f.message}`)
  lines.push(`${r.errors} contract errors`)
  return lines.join('\n')
}

report.rawOutput = true // the CLI prints these lines as text, not as a JSON string
