# tooling

Plain Node scripts that replace the codeable, non-judgment steps of the 6-skill Claude Code
pipeline (`map-codebase`, `plan-feature`, `execute-plan`, `test-feature`, `kevin`,
`cleanup-crew`) with deterministic code instead of re-derived-per-run prose interpretation. No
dependencies; Node 14.8+.

## Invoking from a skill

Every skill runs against an arbitrary target repo, not this one, so it can't `import` these
modules by a relative path the way the test files do. Once this repo is synced to
`~/.claude/skills/` (see the root README's install steps — `tooling/` copies over the same way the
six skill directories do), a skill invokes one exported function via the CLI dispatcher, the same
fixed-install-path convention `map-codebase` already uses for `map.mjs`:

```bash
node ~/.claude/skills/tooling/cli.mjs <module>.<export> '[...jsonArgs]'
```

`<module>` is one of the module names below (the `.mjs` filename minus its extension, `changelog`
for `changelog.mjs`). The JSON array is spread as positional arguments; a single non-array value is
wrapped in one automatically. Prints the JSON-stringified return value to stdout and exits 0, or
prints an error to stderr and exits 1 — a thrown error from the underlying module is never
swallowed. See `tooling/cli.mjs` and `tooling/cli.test.mjs` for the dispatcher itself.

## complexity-scoring

`tooling/lib/complexity-scoring.mjs` is a machine-readable lookup module over
`tooling/config/complexity-scoring.json`, itself a transcription of `_shared/complexity-scoring.md`
— **which remains the prose source of truth**; the JSON and this module exist only so later
codeable-section plans can do model-tier lookups programmatically instead of re-parsing markdown.

Exports:
- `loadConfig()` — the parsed JSON config.
- `modelInfo(tier)` — model ID for `'opus5' | 'sonnet5'`.
- `scoreBand(score)` — `'Low' | 'Medium' | 'High'` for a 1-10 overall score.
- `computeScore(factors)` — `{ scope, ambiguity, risk, uncertainty }` (each 1-10) averaged and
  rounded, ties rounding up.
- `modelForGate(gateName, score, opts)` — lookup across all four gate tables. `featureLevel`,
  `gradingLevel` and `mapLevel` gate the interactive session's own model and return `{ model,
  note? }`; `taskLevel` never gated a model (nothing is ever dispatched) and returns `{ guidance }`
  instead — how much verification rigor the task score calls for.
  - `modelForGate('featureLevel', score)`
  - `modelForGate('taskLevel', score)` — `{ guidance }`, not `{ model }`
  - `modelForGate('gradingLevel', score, { mode })` — `mode` one of
    `'test-feature-low-optimism' | 'kevin-plan-or-domain' | 'test-feature-high-optimism'
    | 'kevin-e2e'`; `'test-feature-high-optimism'` also needs `score` (plan complexity),
    `'kevin-e2e'` needs `opts.domainCount` instead.
  - `modelForGate('mapLevel', score, { mode })` — `mode` one of
    `'fullBuildOrUpdate' | 'verify'`; `score` is ignored for this gate.

A later plan imports what it needs, e.g.:

```js
import { modelForGate } from '../tooling/lib/complexity-scoring.mjs'
const { guidance } = modelForGate('taskLevel', taskScore)
```

### Drift guard

`tooling/lib/drift-guard.test.mjs` re-extracts the model reference table, the four-factor rubric
bands, and all four gate tables from `_shared/complexity-scoring.md`, and fails with a diff if
they no longer match the `_driftSnapshot` block stored in `tooling/config/complexity-scoring.json`.
This exists because ~14 later plans will depend on the JSON staying truthful to the markdown, and
a silent desync there would be worse than a loud one.

**If you intentionally edit a table or rubric band in `_shared/complexity-scoring.md`:** update
the matching value(s) in `complexity-scoring.json`, then regenerate `_driftSnapshot` by running:

```
node -e "import('./tooling/lib/drift-guard.test.mjs').then(async m => { const { readFileSync } = await import('node:fs'); console.log(JSON.stringify(m.buildSnapshot(readFileSync('./_shared/complexity-scoring.md', 'utf8')), null, 2)) })"
```

and paste the result over `_driftSnapshot` in the JSON (keep its `_comment` key).

## git-orchestration

`tooling/lib/git-orchestration.mjs` — mechanical git sequencing for `cleanup-crew` steps 1-4.
Never resolves a conflict, never runs `git stash drop`, never auto-picks a side; only detects and
reports, so the two hard pauses stay with the human/Claude side.

Exports (each takes `root` first):
- `statusShort(root)` — `{ clean, entries: [{status, path}] }` from `git status --porcelain`.
- `stashPush(root)` — `{ stashed, message }`; `git stash push -u`. `stashed: false` means nothing
  needed stashing.
- `checkoutAndPull(root, baseBranch)` — `{ ok }` or `{ ok: false, step: 'checkout'|'pull', stderr
  }`. Pre-checks upstream existence via plumbing before ever invoking `pull`, so a repo with no
  tracking branch fails fast with a named step instead of an opaque subprocess error.
- `createBranch(root, name)` — `{ ok }` or `{ ok: false, stderr }`; `git checkout -b <name>`.
- `stashPop(root)` — `{ conflict, conflictedFiles, raw? }` (`raw` only when the pop failed). `conflictedFiles` comes from a fresh
  `git status --porcelain` scan for unmerged codes (`UU`/`AA`/`DD`/`AU`/`UA`/`UD`/`DU`) — stable
  across git versions/locales, never parsed from `stash pop`'s human-readable stdout.

## commit-composer

`tooling/lib/commit-composer.mjs` — mechanical commit composition and guarded push for
`cleanup-crew` step 7. Deciding the title, description and ticket list stays with Claude/the user;
this module only builds the argv and enforces the two guardrails.

Exports:
- `composeCommitArgs({ title, description, tickets })` — pure. Builds the `git commit` argv; the
  third `-m` (tickets, each prefixed with `#`) is omitted entirely, not passed empty, when
  `tickets` has no entries.
- `formatCommand(argv)` — pure. Properly quoted, human-readable display string for the approval
  step only — execution never goes through this string.
- `runCommit(root, argv)` — `git add -A` then `argv`, straight through `execFileSync`, never a
  shell. Returns `{ ok }` or `{ ok: false, step: 'add'|'commit', stderr }`.
- `pushBranch(root, branchName)` — `git push -u origin <branchName>`. **Throws before running
  anything** if `branchName` is `main`/`master` (case-sensitive) or doesn't match the currently
  checked-out branch. Has no force-push parameter at all — "never force-push" is structurally
  unreachable, not merely defaulted off.

## changelog

`tooling/lib/changelog.mjs` — mechanical `changes.md` gitignore + append-only entry helper for
`cleanup-crew` step 5. Deciding what the bullets say stays with Claude/the user; this module only
ensures the gitignore entry exists and appends correctly formatted, never-overwriting entries.

Exports:
- `ensureGitignored(root, filename = 'changes.md')` — idempotent; checks for an exact line match
  before appending, so calling it twice never duplicates the entry.
- `appendEntry(root, { date, tickets, bullets }, filename = 'changes.md')` — appends one dated
  entry (`## <date> — <tickets>` then one `- <bullet>` per line). Never truncates or rewrites
  existing content; guards against a missing trailing newline so the new entry never glues onto
  the previous line.

## plan-pruning

`tooling/lib/plan-pruning.mjs` — report-only scanner for `cleanup-crew` step 8: which finished
`FEATURE_PLAN_*.md` files (plus their ledgers) are safe to delete because every milestone in the
chosen tier has an `APPROVED` line in the ledger. **Never deletes anything itself.**

The chosen tier is identified by the `(chosen)` marker `plan-feature`'s "Approval and write" step
appends to that tier's own `## Tier <N>` heading (`(selected)` is also accepted, for one early plan
in this repo written before that wording was standardized) — there is no separate "Chosen tier"
line in a real plan. Milestone approval comes from `execute-plan` §6, which appends `APPROVED |
milestone=<N> | by=user` to the ledger on each hard-stop approval.

Exports:
- `parseLedgerApprovals(ledgerText)` — the `Set` of approved milestone numbers; `null` → empty set.
- `parseChosenTierMilestones(planText)` — `{ tier, milestones }`, or `{ error: 'no-chosen-tier' |
  'malformed-plan' }`. Never throws, never guesses a tier.
- `isSafeToDelete({ planText, ledgerText })` — `{ safe: true }`, or `{ safe: false, reason,
  pendingMilestones? }` (`reason` is one of the two parse errors above, `'no-ledger'`, or
  `'pending-approval'`).
- `scanPlansDir(plansDir)` — the only fs-touching export. Globs `FEATURE_PLAN_*.md`, finds each
  sibling `<Name>.ledger.md`, and reports `isSafeToDelete` for every pair.

## cross-repo-table

`tooling/lib/cross-repo-table.mjs` — formats the "repo, branch, commit hash, push result, PR URL"
summary table `cleanup-crew`'s cross-repo mode reports at the end of a run. Pure formatting, no
side effects.

- `formatSummaryTable(rows)` — pure. `rows: [{ repo, branch, commit, pushResult, prUrl }]` →
  markdown table string. `commit`/`pushResult` may literally be `"skipped"` or `"aborted"` for a
  repo that didn't make it, rendered as plain text, so partial completion reads clearly rather than
  needing special-casing. A missing `prUrl` renders as `—`. A row missing `repo`/`branch`/`commit`/
  `pushResult` throws, naming the row and the missing field.

## quiet-run

`tooling/lib/quiet-run.mjs` — runs a noisy command (build, test, coverage) with its full output
written to a file and returns only a few-line summary, keeping 10k+ line tool results out of the
model's context. The model greps the file for detail instead of reading the stream.

- `runToFile(root, command, outFile, { tailLines = 15, maxErrors = 10, timeoutMs })` → `{ exitCode,
  outFile, lines, bytes, tail, errorLines }`. `errorLines` are `"<lineNo>: <text>"` for the first
  lines matching error/fail/exception, so a follow-up read of `outFile` lands on the right spot. A
  command that cannot start reports `exitCode: -1`.

## coverage-summary

`tooling/lib/coverage-summary.mjs` — condenses an `lcov.info` or Cobertura XML report (format
sniffed from content) into overall %, Critical/Partial/Compliant buckets and per-file uncovered line
ranges, so `test-feature` never reads a raw report.

- `summarize(reportPath, { focus = [], threshold = 80 })` → `{ overall: { linePct, branchPct },
  buckets, files }`, worst file first. `uncovered` ranges appear only for files whose path ends with
  a `focus` entry (e.g. the plan manifest's changed files) or, with no `focus`, every non-Compliant
  file.
- Also exported: `toRanges`, `bucket`, `parseLcov`, `parseCobertura`.

## ledger

`tooling/lib/ledger.mjs` — builds `execute-plan` ledger lines and rolls the ledger up into the
budget summary, replacing a re-read of the whole ledger.

- Line builders (pure): `statLine`, `approvedLine`, `correctionsLine`, `testsLine`.
- `appendLine(ledgerPath, line)` — appends one line.
- `checkLine` / `check(ledgerPath, milestone, item, status, by, evidence)` — one `CHECK` verdict on one plan checklist item
  (`ACHIEVED` or `NOT_ACHIEVED`, `by` `claude` or `user`, evidence required); the last line per item wins.
- `approve(ledgerPath, milestone, by = 'user')` — appends the `APPROVED` line only when the milestone's checklist is fully
  achieved (see `milestone-gate`); throws and writes nothing otherwise. `gateStatus(ledgerPath, milestone)` is the read-only form.
- `rollup(text, { ceiling = 350000, maxTaskTokens = 40000 })` / `rollupFile(path, opts)` → `{ tasks,
  tokens, remaining, ceiling, nearCeiling, perRepo, rounds, approved, correctionRound }`. A task
  logged in several fix rounds counts once in `tasks`, but every line's tokens count toward spend.
  `nearCeiling` is true when `remaining <= maxTaskTokens` — the hard-stop-and-ask trigger.

## milestone-gate

`tooling/lib/milestone-gate.mjs` — acceptance checklists for plan milestones. `plan-feature` writes, under each milestone,
`- [ ] M<N>.<k> | auto|user | <check>` lines; the plan's boxes stay unticked and status lives in the ledger's `CHECK` lines.

- `parseChecklist(planText)` → `{ tier, milestones, items, malformed }` for the `(chosen)` tier.
- `lintCheck(text)` / `lintPlan(planPath)` / `lintPlanText(text)` — rejects vague words ("works", "correctly", "as expected", "should"…),
  items naming no observable result (a `code span`, a number or a "quoted string"), a milestone with no items, duplicate or malformed
  lines. `plan-feature` runs `milestone-gate.lintPlan` right after writing a plan.
- `gate({ planText, ledgerText, milestone })` → `{ ok, total, achieved, pending, notAchieved, needsUser }`. A `user` item counts only
  with `by=user`. A plan with no checklist items (written before this existed) or with no readable chosen tier does not block.
- `ledgerPlanPath`, `gateLedger` find the `FEATURE_PLAN_<Name>.md` beside `<Name>.ledger.md`; `formatGate` words a refusal.

```
node ~/.claude/skills/tooling/cli.mjs milestone-gate.lintPlan '["<plan path>"]'
node ~/.claude/skills/tooling/cli.mjs ledger.check '["<ledger>", 2, "2.1", "ACHIEVED", "claude", "<evidence>"]'
node ~/.claude/skills/tooling/cli.mjs ledger.approve '["<ledger>", 2]'
```

Hook #19 (`approval-gate`) applies the same gate to an `APPROVED` line written by hand.

## test-gate

`tooling/lib/test-gate.mjs` — the approved test plan and the adequacy gate for `test-feature`. `test-feature` writes
`.claude/reports/TEST_PLAN_<Name>.md` (`## Standard use` `- SU1 | …`, `## Scenarios` `- S1 | <source> | given/when/then`,
`## Checklist` `- [ ] T1 | auto|user | SU1,S1 | <check> | expected: <exact result>`, and an `Approved: <date> by user` line).
The run's verdicts go into the report as `## Checklist results` (`- T1 | PASS|FAIL|BLOCKED | by=claude|user | <evidence>`) and
`## Deviations` (`- D1 | <what differs> | resolution=open|code-wrong|description-wrong`).

- `parseTestPlan(text)`, `lintTestPlan(path)` / `lintTestPlanText(text)` — fail on a missing section, malformed or duplicate items,
  an item covering an unknown id, a step or scenario no item covers, and vague expected results (the `milestone-gate` word list).
- `parseResults(reportText)` — the latest verdict per item and the deviations.
- `gate({ testPlanText, reportText })` / `gateFiles(planPath, reportPath)` → `{ approved, total, pass, fail, blocked, pending,
  needsUser, uncovered, openDeviations, codeWrong, adequate, ok }`. `adequate` means approved, every item has a verdict with
  evidence, every `user` item marked `by=user`, everything covered, no open deviation. `ok` (ship-ready) also needs no FAIL and no
  `code-wrong` deviation. `formatGate(g)` words the result in one sentence.

```
node ~/.claude/skills/tooling/cli.mjs test-gate.lintTestPlan '["<TEST_PLAN path>"]'
node ~/.claude/skills/tooling/cli.mjs test-gate.gateFiles '["<TEST_PLAN path>","<TEST_REPORT path>"]'
```

## roadmap

`tooling/lib/roadmap.mjs` — reads and updates the `.claude/roadmap.md` register
(`| Name | Title | Status | Plan |`) that `plan-feature` writes and `execute-plan --roadmap` walks.

- `parseRoadmap(text)` → `[{ name, title, status, plan }]` in file order.
- `selectRows(text)` / `selectRowsFile(path)` → `{ active, skippedFuture, done }`; `active` keeps
  file order (the user's priority).
- `setStatus(text, name, status)` / `setStatusFile(path, name, status)` — replaces one row's Status
  cell; throws if the row does not exist.

## redactor

`tooling/lib/redactor.mjs` — the CLI face of the redaction core in `tooling/hooks/redactor.mjs`. It is the one sanctioned way
to read a file that is on the global ignore list (see "Redacted reads" in `tooling/hooks/README.md`).

- `read(path)` → the file's text with secret values replaced by `[REDACTED]`; keys, structure and line count are kept.
  Printed as-is (not JSON-quoted), with a one-line summary of masked line numbers on stderr. Throws, and prints nothing, for
  binary or unsupported stores (`.pfx`, `.p12`, `.jks`, `.keystore`, `.kdbx`, `.ppk`), files over 1 MB and `.pem`/`.key` files
  without PEM markers.
- `scan(path)` → `[{ line, label, confidence }]` (`high` or `weak`) for secrets in a file. Never values.

```
node ~/.claude/skills/tooling/cli.mjs redactor.read '["<path>"]'
```

## token-cost

`tooling/lib/token-cost.mjs` — turns a transcript's per-message `usage` into an effective cost, with cache reads and cache
writes (5-minute and 1-hour) priced separately from plain input. Reporting only: the 350k per-milestone ceiling stays output-token
based, and nothing here calls a model or the network.

- `sessionCost(transcriptPath)` → `{ lines, output_tokens, usd, fallback_models }`. The session file and each subagent transcript
  (`<session-id>/subagents/agent-*.jsonl`) are priced as separate per-model lines (`source` is `main` or the agent file name).
  Usage is de-duplicated by message id. A model with no price row is priced with `fallback` and flagged `priced_by: "fallback"`.
- `priceFor(model)` → `{ rates, priced_by }`; `effectiveCost(records)`, `parseUsage(text)` and `readUsageSince(file, offset)`
  (incremental, each byte parsed once) are the building blocks.
- Prices live in `pricing` in `tooling/config/complexity-scoring.json`, mirrored by the `## Pricing reference` table in
  `_shared/complexity-scoring.md`; the drift guard compares the two as literals. Edit both in the same change.

```
node ~/.claude/skills/tooling/cli.mjs token-cost.sessionCost '["<path to a session .jsonl>"]'
```

## loop-guard

`tooling/lib/loop-guard.mjs` — the rules behind hook #17 (`tooling/hooks/README.md`): detects a turn going in circles and
keeps the per-project output-token envelope. No network, no model calls; it never blocks anything.

- `assessTurn(turn, cfg, limit)` → whether a turn is stuck (churn, noise and repetition together, or tokens past
  `limit x backstopFactor` with at least one signal); `nudgeText(assessment)` → the one-line redirect (counts only).
- `envelopeFrom(samples, cfg)` → the limit: the `envelopePercentile` of past turns' output tokens, or `defaultEnvelopeTokens`
  below `minSamples`. State lives in `<project>/.claude/learned/loop-envelope.json` (git-excluded). With a third argument
  (`resolvedTokens(env)`), the percentile of **resolved** turns may *raise* the limit (`source: 'reports'`), never lower it,
  and only with at least `minResolved` (3) of them.
- `resolveReports(root, cfg)` marks, in `resolvedIds`, the turns a shipped report was written in. It reads the first
  `reportReadBytes` (8 KB) of the `maxReports` (50) newest `TEST_REPORT_*` / `KEVIN_REPORT_*` files in `.claude/reports/`
  (regular files only, never written). TEST counts as shipped when `## Verdict` starts with "ship" and `## Critical Failures`
  is empty, `None` or `N/A`; KEVIN when the verdict starts with "usable" and no `[Critical]` item is under `## Issues`.
  A report marks the first turn that ended at or after its mtime, within `reportMatchWindowMs` (15 min). Run at Stop and
  at the end of `seed`; `readReportOutcomes` is the read-only view.
- `seedStep(project, cfg)` parses at most `seedBudgetBytes` of one past transcript per call and saves its progress;
  `seed(root, transcriptDir, cfg)` is the one-off full run.
- Defaults are `LOOP_DEFAULTS`, overridden by `loopGuard` in `tooling/hooks/hooks.config.json`.

```
node ~/.claude/skills/tooling/cli.mjs loop-guard.seed '["<project root>", "<transcript dir>"]'
```

## repo-facts

`tooling/lib/repo-facts.mjs` — propose-only repo facts behind hook #18. Hooks only stage candidates in the git-excluded
`<root>/.claude/learned/facts-candidates.json`; only `promote` (run by the user) writes the committed `<root>/.claude/facts.md`,
and it refuses a candidate that is not ready (fewer than `minSessions` distinct sessions) or that carries a secret.

- `list(root)` → candidates with their status and session count; `promote(root, id)` → writes the fact;
  `reject(root, id)` → drops the candidate for good; `render(root)` → the capped text injected at session start.
- Command text is stored literally (you review the exact text at promote time) after a secret scan. Config: `facts` in
  `tooling/hooks/hooks.config.json`.

```
node ~/.claude/skills/tooling/cli.mjs repo-facts.list    '["<project root>"]'
node ~/.claude/skills/tooling/cli.mjs repo-facts.promote '["<project root>","<id>"]'
node ~/.claude/skills/tooling/cli.mjs repo-facts.reject  '["<project root>","<id>"]'
```

## tool-usage

`tooling/lib/tool-usage.mjs` — report-only: which tools each skill used in a project's session transcripts, diffed against
the optional `tools-needed:` frontmatter list in its SKILL.md. Writes nothing; calls no model and no network.

- `report(root, skills, opts)` → `{ transcriptDir, files, skills: [{ skill, turns, tools, declared, undeclared, unused, status }],
  unattributed, note }`. `status` is `ok`, `drift`, `no-manifest` (no `tools-needed`, never an error) or `unknown-skill`.
- Attribution is per turn (one `promptId`): a slash command opening the turn (only when a SKILL.md resolves) or an earlier
  `Skill` tool call. Calls before the invocation and in turns with no skill are `unattributed`. Tool calls are de-duplicated by
  `tool_use` id. Subagent transcripts are not read. `Skill` is never reported as undeclared.
- `tools-needed` is a comma list like `allowed-tools` but is not a permission list; the only lint is `skill-evals`' check that
  every tool it names is also granted by `allowed-tools`. Last-resort or
  one-mode tools are left off on purpose. Pilot manifests: `plan-feature`, `kevin`. Skill directories searched:
  `<root>/.claude/skills`, `<root>`, `~/.claude/skills`. See "Frontmatter conventions" in `_shared/pipeline-contract.md`.

```
node ~/.claude/skills/tooling/cli.mjs tool-usage.report '["<project root>", ["kevin","plan-feature"]]'
```

## skill-evals

`tooling/lib/skill-evals.mjs` — deterministic checks on one SKILL.md at a time, from the limits in Anthropic's skills docs
(`platform.claude.com/docs/en/agents-and-tools/agent-skills/best-practices`, `code.claude.com/docs/en/skills`). Report-only:
reads files, writes nothing, calls no model and no network.

- `parseSkill(text)` reads the frontmatter properly (folded `>` and literal `|` scalars, quoted values with colons, block
  lists); hook #8's old regex read `description: >` as the character `>`.
- `checkSkill(folder, text)` → `[{ rule, severity, message }]`. **Errors** (a repo invariant or a stated hard limit): missing or
  mismatched `name`, name over 64 chars / not lowercase-hyphen / containing `anthropic` or `claude`, missing description,
  description over 1,024 chars or holding an XML tag, description + `when_to_use` over 1,536, `tools-needed` not inside
  `allowed-tools`. **Warnings** (guidance): description not third person or silent on when to use, unknown frontmatter key,
  body over 500 lines, backslash file paths outside code fences.
- `checkReferences(root, folder)` — warnings: a sibling reference `.md` over 100 lines with no contents list at the top, and a
  reference file that points at another reference file (the docs keep references one level deep). `CLAUDE.md` is not a reference.
- `checkRepo(root)` / `report(root)` scan every skill. The vendored skills (`VENDORED`: the three superpowers skills and
  `ui-ux-pro-max`) are listed but never gate; `tooling/lib/skill-evals.test.mjs` fails on any error in a skill this repo owns.

```
node ~/.claude/skills/tooling/cli.mjs skill-evals.report '["<skills root>"]'
```

## skill-contracts

`tooling/lib/skill-contracts.mjs` — the same kind of check across files: that what the skills say still matches what exists.
Report-only.

- `cli-ref`: every `cli.mjs <module>.<export>` a skill names is registered in `cli.mjs` and is a real exported function.
- `file-ref`: every backticked `_shared/…`, `~/.claude/skills/…` or `<skill>/…` path a skill cites exists. Bare names such as
  `index.md` are not checked: they are files in the target repo.
- `report-shape`: the `test-feature` and `kevin` report templates keep the `## Verdict` option (`ship` / `usable`) and the
  `## Critical Failures` / `## Issues` headings, and a report built from them still resolves through hook #17's `parseReport`.
- `artifact-path`: every `.claude/plans/…` or `.claude/reports/…` file a pipeline skill cites is in the artifact table of
  `_shared/pipeline-contract.md` (a `.round<k>.md` roadmap file is derived, not a separate artifact).
- `checkContracts(root)` / `report(root)` scan the repo; `editReport(root, folder, file)` is what hook #8 runs after an edit:
  the skill's own findings plus the contract findings that point into its folder, errors always and warnings only for the
  edited file. `tooling/lib/skill-contracts.test.mjs` fails on any contract error in this repo.

```
node ~/.claude/skills/tooling/cli.mjs skill-contracts.report '["<skills root>"]'
```

## examples/messages-api

`tooling/examples/messages-api/client.mjs` — a dependency-free example of the Claude Messages API for Node 14.8+ (`node:https`,
no SDK, no `fetch`). Not used by any skill; it exists to show the pieces and to be tested without a key or the network.

- `buildRequest` puts `cache_control` on the last system block and the last tool (prompt caching) and strips a tool's local `run`.
- `createClient({ transport })` returns `send(body)`: retries 408/429/5xx/529 (honours `retry-after`, else 0.5 s, 1 s, 2 s…) and
  throws an `ApiError` with the status and API error type otherwise. `stream: true` is assembled from SSE by `parseSSE` and
  `collectStream`, which throws on an `error` event or a stream that ends before `message_stop`.
- `runToolLoop` answers every `tool_use` block in one user message of `tool_result`s, turns a thrown tool error or unknown tool
  into `is_error: true`, resumes `pause_turn`, stops at `maxTurns`, and prices each request at its own rates (`usdFor`, via
  `token-cost`, cache reads and writes separate).
- Model IDs come from `tooling/config/complexity-scoring.json` (`modelId('sonnet5')`), never a literal. The only real transport,
  `httpsTransport`, reads `ANTHROPIC_API_KEY` from the environment and nothing else. The tests replay fixtures shaped from the
  API docs, not recorded from a live call.

## Running the tests

```
node tooling/run-tests.mjs
```
