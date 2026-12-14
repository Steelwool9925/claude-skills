// Tests for map-hooks (#10-#14), skills-repo-check (#8) and install.mjs.
import { test } from '../../map-codebase/harness.mjs'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { spawnSync } from 'node:child_process'
import { summarizeVerify, evaluateMapWrite, publishViolations, evaluatePublish, isCommitCommand, evaluateCommit, evaluateSessionStart, featurePathLines } from './map-hooks.mjs'
import { lintSkillMd, evaluate as repoCheck, findSkillsRepo, deepLint } from './skills-repo-check.mjs'
import { REGISTRY, SUPPORT_FILES, stripOurs, withOurs, check, copyHooks } from './install.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(HERE, '..', '..')
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hook-maps-'))
fs.mkdirSync(path.join(root, '.claude', 'maps'), { recursive: true })
const mapFile = path.join(root, '.claude', 'maps', 'orders.md')

test('maps: verify result is summarised to warn lines, clean result to none', () => {
  assert.deepEqual(summarizeVerify({ ok: true, drift: [], guardrail: [], interactionsMissing: [], interactionsDrift: [] }), [])
  assert.deepEqual(summarizeVerify(null), [])
  const lines = summarizeVerify({ ok: false, drift: [{ map: 'a.md', path: 'src/x.ts' }], interactionsMissing: ['b.md'], interactionsDrift: ['orders->billing'], linksStale: true, guardrail: ['g'] })
  assert.equal(lines.length, 5)
  assert.match(lines[0], /a\.md -> src\/x\.ts/)
  assert.match(lines.join('\n'), /one side only/)
  assert.match(lines.join('\n'), /links\.json is stale/)
})

test('maps #10: editing a map runs verify and reports; non-map files and map-less repos stay silent', () => {
  const run = () => ({ ok: true, interactionsDrift: ['orders->billing'] })
  const out = evaluateMapWrite({ tool_name: 'Write', tool_input: { file_path: mapFile } }, run)
  assert.match(out.hookSpecificOutput.additionalContext, /one side only/)
  assert.equal(evaluateMapWrite({ tool_name: 'Write', tool_input: { file_path: path.join(root, 'src', 'a.ts') } }, run), null)
  assert.equal(evaluateMapWrite({ tool_name: 'Write', tool_input: { file_path: path.join(root, '.claude', 'maps', 'links.json') } }, run), null)
  assert.equal(evaluateMapWrite({ tool_name: 'Write', tool_input: { file_path: mapFile } }, () => ({ ok: true })), null)
  const bare = fs.mkdtempSync(path.join(os.tmpdir(), 'hook-nomaps-'))
  fs.mkdirSync(path.join(bare, '.claude', 'maps'), { recursive: true })
  fs.rmSync(path.join(bare, '.claude', 'maps'), { recursive: true })
  assert.equal(evaluateMapWrite({ tool_name: 'Write', tool_input: { file_path: path.join(bare, '.claude', 'maps', 'x.md') } }, run), null)
})

test('maps #11: publishing links.json or non-markdown map files is denied', () => {
  const pub = files => ({ tool_name: 'mcp__claude-artifacts__publish_files', tool_input: { files } })
  const d = out => out && out.hookSpecificOutput.permissionDecision
  assert.equal(d(evaluatePublish(pub([{ as: 'links.json', path: 'C:/p/.claude/maps/links.json' }]))), 'deny')
  assert.equal(d(evaluatePublish(pub([{ as: 'index.html', path: 'C:\\p\\.claude\\maps\\data.json' }]))), 'deny')
  assert.equal(d(evaluatePublish(pub([{ as: 'x/links.json', path: 'C:/tmp/copy.json' }]))), 'deny')
  assert.equal(evaluatePublish(pub([{ as: 'index.html', path: 'C:/p/site/index.html' }])), null)
  assert.equal(evaluatePublish(pub([{ as: 'map.md', path: 'C:/p/.claude/maps/orders.md' }])), null)
  assert.equal(evaluatePublish({ tool_name: 'Bash', tool_input: { command: 'x' } }), null)
  assert.deepEqual(publishViolations({ content: 'text mentioning .claude/maps/links.json', title: 'links.json' }), [])
})

test('maps #12: commit detection covers git and the tooling CLI', () => {
  assert.equal(isCommitCommand('git commit -m x'), true)
  assert.equal(isCommitCommand('git -C /r commit -m x'), true)
  assert.equal(isCommitCommand('git add . && git commit -m x'), true)
  assert.equal(isCommitCommand("node cli.mjs commit-composer.runCommit '[]'"), true)
  assert.equal(isCommitCommand('git status'), false)
  assert.equal(isCommitCommand('echo "git commit"'), false)
})

test('maps #12/#14: commit injects warn-only context and regenerates a stale links.json', () => {
  fs.writeFileSync(path.join(root, '.claude', 'maps', 'links.json'), JSON.stringify({ featurePaths: [{ anchor: 'src/orders/orders.controller.ts', cluster: 'orders', reaches: ['orders', 'billing'] }] }))
  const calls = []
  const run = (r, args) => { calls.push(args[0]); return args[0] === 'verify' ? { ok: true, linksStale: true } : { ok: true } }
  const out = evaluateCommit({ tool_name: 'Bash', tool_input: { command: 'git commit -m x' }, cwd: root }, run)
  assert.deepEqual(calls, ['verify', 'links'])
  assert.match(out.hookSpecificOutput.additionalContext, /regenerated/)
  assert.equal(out.hookSpecificOutput.permissionDecision, undefined) // warn-only, never decides
  assert.equal(evaluateCommit({ tool_name: 'Bash', tool_input: { command: 'git status' }, cwd: root }, run), null)
  assert.equal(evaluateCommit({ tool_name: 'Bash', tool_input: { command: 'git commit -m x' }, cwd: root }, () => ({ ok: true })), null)
})

test('maps #13: SessionStart reports staleness and top feature paths; silent without maps', () => {
  const out = evaluateSessionStart({ cwd: root, source: 'startup' }, () => ({ ok: true, linksStale: true }))
  const ctx = out.hookSpecificOutput.additionalContext
  assert.match(ctx, /STALE/)
  assert.match(ctx, /orders\.controller\.ts -> orders -> billing/)
  assert.equal(out.hookSpecificOutput.hookEventName, 'SessionStart')
  const noLinks = fs.mkdtempSync(path.join(os.tmpdir(), 'hook-nolinks-'))
  fs.mkdirSync(path.join(noLinks, '.claude', 'maps'), { recursive: true })
  assert.match(evaluateSessionStart({ cwd: noLinks }, () => null).hookSpecificOutput.additionalContext, /links\.json does not/)
  const none = fs.mkdtempSync(path.join(os.tmpdir(), 'hook-empty-'))
  assert.equal(evaluateSessionStart({ cwd: none }, () => null), null)
  assert.deepEqual(featurePathLines({ featurePaths: [{ anchor: 'a', reaches: [{ name: 'x' }, 'y'] }] }), ['a -> x -> y'])
})

test('skills-repo #8: frontmatter lint', () => {
  assert.deepEqual(lintSkillMd('---\nname: kevin\ndescription: x\n---\nbody', 'kevin'), [])
  assert.match(lintSkillMd('---\nname: kev\ndescription: x\n---\n', 'kevin')[0], /does not match/)
  assert.match(lintSkillMd('---\nname: kevin\n---\n', 'kevin')[0], /description/)
  assert.match(lintSkillMd('no fence', 'kevin')[0], /fence/)
  assert.match(lintSkillMd('---\nname: kevin\n', 'kevin')[0], /closing/)
  assert.deepEqual(lintSkillMd('---\r\nname: kevin\r\ndescription: "x"\r\n---\r\n', 'kevin'), [])
})

test('skills-repo #8: every SKILL.md in this repo passes the lint', () => {
  const skip = new Set(['browser-runner', 'node_modules', '.git', '.claude'])
  const bad = []
  for (const d of fs.readdirSync(REPO)) {
    const f = path.join(REPO, d, 'SKILL.md')
    if (skip.has(d) || !fs.existsSync(f)) continue
    for (const p of lintSkillMd(fs.readFileSync(f, 'utf8'), d)) bad.push(`${d}: ${p}`)
  }
  assert.deepEqual(bad, [])
})

test('skills-repo #8: routes edits to the right test runner and reports only failures', () => {
  assert.equal(findSkillsRepo(HERE), REPO)
  const ran = []
  const pass = (r, runner) => { ran.push(path.basename(path.dirname(runner))); return { ok: true, lines: [] } }
  const fail = () => ({ ok: false, lines: ['FAIL  x', '3 passed, 1 failed'] })
  const edit = f => ({ tool_name: 'Edit', tool_input: { file_path: f }, cwd: REPO })
  assert.equal(repoCheck(edit(path.join(REPO, 'tooling', 'lib', 'ledger.mjs')), pass), null)
  assert.equal(repoCheck(edit(path.join(REPO, 'map-codebase', 'map.mjs')), pass), null)
  assert.deepEqual(ran, ['tooling', 'map-codebase'])
  assert.match(repoCheck(edit(path.join(REPO, 'tooling', 'lib', 'ledger.mjs')), fail).hookSpecificOutput.additionalContext, /tooling tests FAIL[\s\S]*FAIL  x/)
  assert.equal(repoCheck(edit(path.join(REPO, 'README.md')), fail), null)
  assert.equal(repoCheck(edit(path.join(os.tmpdir(), 'x', 'a.mjs')), fail), null)
})

test('skills-repo #8: SKILL.md and reference-file edits run the deep skill evals, with the shallow lint as fallback', () => {
  const edit = f => ({ tool_name: 'Edit', tool_input: { file_path: f }, cwd: REPO })
  const calls = []
  const deep = lines => (root, folder, file) => { calls.push(`${folder}/${file}`); return lines }
  const never = () => { throw new Error('tests must not run') }
  // deep findings are injected as-is
  const out = repoCheck(edit(path.join(REPO, 'kevin', 'SKILL.md')), never, deep(['ERROR kevin/SKILL.md [file-ref] cites x']))
  assert.match(out.hookSpecificOutput.additionalContext, /ERROR kevin\/SKILL\.md \[file-ref\]/)
  // a clean deep result is silent; so is a reference file with no findings
  assert.equal(repoCheck(edit(path.join(REPO, 'kevin', 'SKILL.md')), never, deep([])), null)
  assert.equal(repoCheck(edit(path.join(REPO, 'kevin', 'e2e.md')), never, deep([])), null)
  assert.match(repoCheck(edit(path.join(REPO, 'kevin', 'haiku.md')), never, deep(['WARN kevin/haiku.md [reference-depth] x'])).hookSpecificOutput.additionalContext, /reference-depth/)
  assert.deepEqual(calls, ['kevin/SKILL.md', 'kevin/SKILL.md', 'kevin/e2e.md', 'kevin/haiku.md'])
  // not skill files: CLAUDE.md / README.md beside a SKILL.md, and md under tooling/_shared/docs never reach the deep lint
  calls.length = 0
  repoCheck(edit(path.join(REPO, 'kevin', 'CLAUDE.md')), never, deep(['x']))
  repoCheck(edit(path.join(REPO, 'docs', 'plan.md')), () => ({ ok: true, lines: [] }), deep(['x']))
  assert.deepEqual(calls, [])
  // when the deep evals cannot run (null), SKILL.md falls back to the shallow frontmatter lint
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hook8-'))
  fs.mkdirSync(path.join(tmp, 'tooling'), { recursive: true }); fs.mkdirSync(path.join(tmp, 'map-codebase')); fs.mkdirSync(path.join(tmp, 'demo'))
  fs.writeFileSync(path.join(tmp, 'tooling', 'run-tests.mjs'), ''); fs.writeFileSync(path.join(tmp, 'map-codebase', 'run-tests.mjs'), '')
  fs.writeFileSync(path.join(tmp, 'demo', 'SKILL.md'), '---\nname: other\ndescription: d\n---\n')
  const fb = repoCheck({ tool_name: 'Write', tool_input: { file_path: path.join(tmp, 'demo', 'SKILL.md') }, cwd: tmp }, never, () => null)
  assert.match(fb.hookSpecificOutput.additionalContext, /does not match its folder/)
})

test('skills-repo #8: deepLint runs the checkout CLI; null when the checkout predates the evals', () => {
  assert.deepEqual(deepLint(REPO, 'kevin', 'SKILL.md'), [])
  const old = fs.mkdtempSync(path.join(os.tmpdir(), 'hook8-old-'))
  assert.equal(deepLint(old, 'kevin', 'SKILL.md'), null)
})

// ---------------------------------------------------------------------- install

const BASE = { model: 'sonnet', hooks: { PreToolUse: [{ hooks: [{ type: 'command', command: 'old.sh' }] }], SessionStart: [{ hooks: [{ type: 'command', command: 'resume.js' }] }] } }

test('install: registers every entry, keeps existing hooks, is idempotent and reversible', () => {
  const once = withOurs(BASE)
  assert.equal(once.model, 'sonnet')
  assert.equal(once.hooks.PreToolUse[0].hooks[0].command, 'old.sh')
  assert.equal(once.hooks.SessionStart[0].hooks[0].command, 'resume.js')
  let count = 0
  for (const groups of Object.values(once.hooks)) for (const g of groups) for (const h of g.hooks) if (h.command.includes('/tooling/hooks/')) count++
  assert.equal(count, REGISTRY.length)
  assert.deepEqual(withOurs(once), once)
  assert.deepEqual(stripOurs(once), BASE)
  assert.deepEqual(stripOurs(withOurs({})), {})
})

test('install: check() reports unregistered hooks and missing files, flags allowManagedHooksOnly', () => {
  assert.ok(check(BASE, HERE).some(p => p.startsWith('not registered')))
  const ok = withOurs(BASE)
  assert.deepEqual(check(ok, HERE), [])
  assert.ok(check(ok, path.join(HERE, 'nope')).some(p => p.startsWith('missing file')))
  assert.ok(check({ ...ok, allowManagedHooksOnly: true }, HERE).some(p => p.startsWith('note:')))
})

test('install: every registered script exists and has a matcher or is event-wide', () => {
  for (const [ev, matcher, script, timeout] of REGISTRY) {
    assert.ok(fs.existsSync(path.join(HERE, script)), script)
    assert.ok(timeout > 0 && timeout <= 120)
    assert.ok(['PreToolUse', 'PostToolUse', 'PostToolUseFailure', 'UserPromptSubmit', 'SessionStart', 'Stop', 'SubagentStart', 'SubagentStop'].includes(ev))
    if (ev === 'PreToolUse' || ev === 'PostToolUse' || ev === 'PostToolUseFailure') assert.ok(matcher, `${script} needs a matcher`)
  }
})

test('install: copyHooks puts the hook scripts and their support files in the install tree, and check() passes', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'hook-install-'))
  const dest = path.join(base, 'hooks')
  const ok = withOurs(BASE)
  assert.ok(check(ok, dest).filter(p => p.startsWith('missing file')).length > REGISTRY.length / 2)
  copyHooks(dest)
  assert.deepEqual(check(ok, dest), [])
  for (const rel of SUPPORT_FILES) assert.ok(fs.existsSync(path.join(base, rel)), rel)
  // The installed hook libs load from the copy alone: loop-guard, repo-facts (via ../hooks/redactor) and token-cost.
  for (const rel of ['lib/loop-guard.mjs', 'lib/repo-facts.mjs', 'lib/token-cost.mjs']) {
    const url = pathToFileURL(path.join(base, rel)).href
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', `await import(${JSON.stringify(url)})`], { encoding: 'utf8' })
    assert.equal(r.status, 0, `${rel}: ${r.stderr}`)
  }
})

test('install: check() fails for each missing support file, naming it', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'hook-install-'))
  const dest = path.join(base, 'hooks')
  copyHooks(dest)
  const ok = withOurs(BASE)
  for (const rel of SUPPORT_FILES) {
    const file = path.join(base, rel)
    const keep = fs.readFileSync(file)
    fs.rmSync(file)
    const problems = check(ok, dest)
    assert.equal(problems.length, 1, rel)
    assert.ok(problems[0].startsWith('missing file') && problems[0].includes(file), problems[0])
    fs.writeFileSync(file, keep)
  }
  assert.deepEqual(check(ok, dest), [])
})

test('install: every support file exists in the repo and the hooks only import support files that are listed', () => {
  for (const rel of SUPPORT_FILES) assert.ok(fs.existsSync(path.join(HERE, '..', rel)), rel)
  const wanted = new Set()
  for (const f of fs.readdirSync(HERE).filter(n => n.endsWith('.mjs') && !n.endsWith('.test.mjs'))) {
    for (const m of fs.readFileSync(path.join(HERE, f), 'utf8').matchAll(/import\(['"]\.\.\/(lib\/[\w.-]+\.mjs)['"]\)/g)) wanted.add(m[1])
  }
  assert.ok(wanted.size >= 3)
  for (const rel of wanted) assert.ok(SUPPORT_FILES.includes(rel), `${rel} is imported by a hook but not installed`)
})
