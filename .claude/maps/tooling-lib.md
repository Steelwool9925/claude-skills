# tooling-lib
Generated: 2026-12-14 (c5d539d)

## Structure
- `tooling/cli.mjs` — dispatcher: `node ~/.claude/skills/tooling/cli.mjs <module>.<export> '[...jsonArgs]'`; awaits async exports (the contract checks are async) and prints the eval reports as plain lines
- `tooling/run-tests.mjs` — runs every tooling test file, hooks included, in one process (run from the repo root)
- `tooling/package.json` — no dependencies; Node 14.8+
- `tooling/README.md` — module reference and the drift-guard regeneration steps
- `tooling/config/complexity-scoring.json` — machine-readable mirror of the shared complexity-scoring doc, with a `_driftSnapshot` block and the `pricing` table
- `tooling/lib/complexity-scoring.mjs` — model-tier and score lookups (`modelForGate`, `computeScore`, `scoreBand`)
- `tooling/lib/git-orchestration.mjs` — cleanup-crew steps 1-4: stash, branch, restore; never resolves conflicts
- `tooling/lib/commit-composer.mjs` — commit argv and guarded push (never main/master, never forced)
- `tooling/lib/changelog.mjs` — `changes.md` gitignore entry and append-only entries
- `tooling/lib/cross-repo-table.mjs` — formats the per-repo result table for cross-repo cleanup
- `tooling/lib/plan-pruning.mjs` — report-only scan of finished plans safe to delete
- `tooling/lib/ledger.mjs` — execute-plan ledger lines (`STAT` / `APPROVED` / `CORRECTIONS`) and the budget rollup; the rollup prices the session through `token-cost`
- `tooling/lib/roadmap.mjs` — reads and updates the roadmap register rows
- `tooling/lib/coverage-summary.mjs` — parses lcov / Cobertura coverage into totals and per-file buckets
- `tooling/lib/quiet-run.mjs` — runs a noisy command, writes full output to a file, returns a short summary
- `tooling/lib/token-cost.mjs` — turns a transcript's per-message `usage` into an effective cost (cache reads and writes priced separately); reporting only, never a gate
- `tooling/lib/redactor.mjs` — CLI face of the redaction core: `read` (masked text) and `scan` (line, label, confidence); fails closed
- `tooling/lib/loop-guard.mjs` — rules behind hook #17: turn assessment, the per-project output-token envelope, bounded transcript seeding, atomic state files, and the report-grounded envelope (`resolveReports`, `resolvedTokens`, `readReportOutcomes`: shipped `TEST_REPORT_*` / `KEVIN_REPORT_*` mark resolved turns that may raise the limit)
- `tooling/lib/repo-facts.mjs` — rules behind hook #18: candidate store, `list` / `promote` / `reject` / `render`; only `promote` writes the committed project facts file
- `tooling/lib/spend-report.mjs` — report-only: spend by model, skill and project across all transcripts, with the median first-turn context in tokens as the headline; counts and prices only
- `tooling/lib/tool-usage.mjs` — report-only: tools each skill used in session transcripts, diffed against its `tools-needed:` frontmatter
- `tooling/lib/skill-evals.mjs` — deterministic checks on one `SKILL.md` and its reference files against Anthropic's published skills limits (`checkSkill`, `checkReferences`, `checkRepo`, `report`); errors gate, warnings do not; the vendored skills are reported, never gating; reads only, no model, no network
- `tooling/lib/skill-contracts.mjs` — cross-file checks: every `cli.mjs <module>.<export>` a skill names resolves, every cited `_shared/…` or `<skill>/…` path exists, the test-feature and kevin report templates still parse through `parseReport` from `tooling/lib/loop-guard.mjs`, every `.claude/plans|reports/…` path a pipeline skill cites is in the artifact table of `_shared/pipeline-contract.md`; `editReport` is the one-file entry hook #8 calls
- `tooling/examples/messages-api/client.mjs` — dependency-free Messages API example (request builder with `cache_control`, retrying sender, SSE assembler, tool loop, `usdFor` via `tooling/lib/token-cost.mjs`); the transport is injected, so its tests replay fixtures and never call the API; model IDs come from `tooling/config/complexity-scoring.json`
- Tests beside each module: `tooling/cli.test.mjs`, `tooling/lib/complexity-scoring.test.mjs`, `tooling/lib/git-orchestration.test.mjs`, `tooling/lib/commit-composer.test.mjs`, `tooling/lib/changelog.test.mjs`, `tooling/lib/cross-repo-table.test.mjs`, `tooling/lib/plan-pruning.test.mjs`, `tooling/lib/ledger.test.mjs`, `tooling/lib/roadmap.test.mjs`, `tooling/lib/coverage-summary.test.mjs`, `tooling/lib/quiet-run.test.mjs`, `tooling/lib/token-cost.test.mjs`, `tooling/lib/redactor.test.mjs`, `tooling/lib/loop-guard.test.mjs`, `tooling/lib/repo-facts.test.mjs`, `tooling/lib/tool-usage.test.mjs`, `tooling/lib/spend-report.test.mjs`, `tooling/lib/skill-evals.test.mjs`, `tooling/lib/skill-contracts.test.mjs`, `tooling/examples/messages-api/client.test.mjs`, `tooling/lib/drift-guard.test.mjs`

## Flow: skill calls a tooling function
**Purpose** — replaces codeable, non-judgment skill steps with deterministic code, called through a fixed install path because skills run against arbitrary target repos and cannot import by relative path.
**In / out** — in: `<module>.<export>` plus a JSON argument array (a single non-array value is wrapped); out: the JSON-stringified return value on stdout, exit 0 (an export flagged `rawOutput`, such as `redactor.read`, prints its string as-is), or an error on stderr, exit 1.
**Call order**
1. `tooling/cli.mjs` — resolves the module from `tooling/lib/` and spreads the JSON args
2. `tooling/lib/*.mjs` — the named export runs (git, ledger, roadmap, scoring, coverage, quiet-run, changelog, commit-composer, token-cost, redactor, loop-guard, repo-facts, tool-usage, spend-report, skill-evals, skill-contracts)
3. `tooling/config/complexity-scoring.json` — read by `complexity-scoring.mjs` for every gate lookup and by `token-cost.mjs` for prices
**Side effects**
- git: `git-orchestration.mjs` and `commit-composer.mjs` run local `git` (stash, branch, commit, push); hooks gate the commit and push (see tooling-hooks)
- fs: `changelog.mjs` appends to `changes.md` and its gitignore; `ledger.mjs` and `roadmap.mjs` append or flip rows; `quiet-run.mjs` writes the command's full output to a file
- fs: `repo-facts.promote` writes the committed project facts file (`facts.md` under `.claude/`); `loop-guard.seed` writes the git-excluded `.claude/learned/` state
- process: `quiet-run.mjs` spawns the noisy command
- (no network, queue or db; no model calls)

## Flow: learned state (loop guard and repo facts)
**Purpose** — the rules and stores behind hooks #17 and #18, kept in lib so they are testable without hook plumbing and callable by CLI (`loop-guard.seed`, `repo-facts.list`).
**Call order**
1. `tooling/hooks/loop-guard.mjs` / `tooling/hooks/repo-facts.mjs` — thin wrappers that call into lib on each event (see tooling-hooks)
2. `tooling/lib/loop-guard.mjs` — `ensureLearned`, `readJson`, `writeJsonAtomic` give the shared atomic state; an unreadable state throws and writers skip rather than overwrite
3. `tooling/lib/repo-facts.mjs` — imports those helpers, scans every command with `scanSecrets` from `tooling/hooks/redactor.mjs` before staging it
4. `tooling/lib/loop-guard.mjs` `resolveReports` — at Stop (called by the hook) and at the end of `seed`: opens only the first 8 KB of the 50 newest reports, marks the turn each shipped report was written in (first turn ending at or after the report mtime, within 15 min) in `resolvedIds`; with at least 3 resolved turns `envelopeFrom` may raise (never lower) the limit; the PostToolUse nudge path reads the saved `resolvedIds` and opens no report
**Side effects**
- fs: `<project>/.claude/learned/` (git-excluded) holds the envelope (now with `turns` and `resolvedIds`), its seed progress and the candidates file
- fs read: `<project>/.claude/reports/TEST_REPORT_*` and `KEVIN_REPORT_*` (regular files only, never written); convention coupling to pipeline-skills, which writes them (a `KEVIN_REPORT_*` has only been tested on fixtures)

## Flow: skill evals and contracts
**Purpose** — catch a skill that has drifted from the docs' limits or from what the repo actually contains, without a model call; report-first, so nothing is edited.
**In / out** — in: a skills root (`skill-evals.report`, `skill-contracts.report`) or one edited file (`skill-contracts.editReport`); out: finding lines (`ERROR` / `WARN`, folder, rule, message) and a count line.
**Call order**
1. `tooling/cli.mjs` — resolves `skill-evals` or `skill-contracts` and awaits the export
2. `tooling/lib/skill-evals.mjs` — frontmatter and limits per `SKILL.md`, plus reference-file rules (a contents list above 100 lines, references one level deep); `VENDORED` skills are reported but never gate
3. `tooling/lib/skill-contracts.mjs` — `checkCliRefs`, `checkFileRefs`, `checkReportShapes` (builds a report from each template and feeds `parseReport` in `tooling/lib/loop-guard.mjs`), `checkArtifactPaths` (against the artifact table in `_shared/pipeline-contract.md`)
**Side effects**
- fs read: every `SKILL.md` and sibling `.md`, `_shared/pipeline-contract.md`, `tooling/cli.mjs`
- (no writes, no network, no model calls)
- Coupling to other domains is by convention: pipeline-skills owns the files read, and the `test-feature` and `kevin` report headings are checked here because `loop-guard` parses them. Hook #8 calls `editReport` through this checkout's CLI (see tooling-hooks).

## Flow: drift guard
**Purpose** — fail loudly if the shared complexity-scoring doc and the JSON mirror diverge (model table, rubric bands, gate tables, pricing).
**Call order**
1. `tooling/lib/drift-guard.test.mjs` — re-extracts them from the shared markdown and compares them with `_driftSnapshot` and `pricing`
**Side effects**
- (none — test only)

## Interactions
- calls tooling-hooks via `tooling/hooks/redactor.mjs` (import) — `tooling/lib/redactor.mjs` and `tooling/lib/repo-facts.mjs` use the redaction core; `tooling/run-tests.mjs` also aggregates the hook suites
- called by tooling-hooks via `tooling/lib/token-cost.mjs` (import) — `tooling/hooks/ceiling-guard.mjs` prices the session; the loop-guard and repo-facts hook tests import their lib counterparts
- reads pipeline-skills files `kevin/SKILL.md`, `test-feature/SKILL.md` and every other `SKILL.md` (convention, not import) — the skill evals and contract checks lint them
- reads shared-contracts file `_shared/pipeline-contract.md` (convention, not import) — the artifact-path check takes its allowed paths from the artifact table
- called by tooling-hooks via a shell call to `tooling/cli.mjs` (convention, not import) — hook #8 runs `skill-contracts.editReport` after a skill edit
- shares `map-codebase/harness.mjs` (hotspot) — the test harness every JS suite imports; changing it touches four domains

## Search hints
CLI dispatcher -> `tooling/cli.mjs` (verified 2026-12-12; ~100 tokens to locate)
model gates / scoring lookup -> `tooling/lib/complexity-scoring.mjs` (verified 2026-12-12; ~100 tokens to locate)
module reference -> `tooling/README.md` (verified 2026-12-12; ~150 tokens to locate)
cost from transcript usage -> `tooling/lib/token-cost.mjs` (verified 2026-12-12; ~100 tokens to locate)
loop envelope / learned state -> `tooling/lib/loop-guard.mjs` (verified 2026-12-12; ~150 tokens to locate)
promote a repo fact -> `tooling/lib/repo-facts.mjs` (verified 2026-12-12; ~100 tokens to locate)
report-grounded envelope -> `tooling/lib/loop-guard.mjs` function `resolveReports` (verified 2026-12-13; ~100 tokens to locate)
skill limits and per-skill lint -> `tooling/lib/skill-evals.mjs` function `checkSkill` (verified 2026-12-14; ~100 tokens to locate)
cross-file skill contracts -> `tooling/lib/skill-contracts.mjs` function `checkContracts` (verified 2026-12-14; ~100 tokens to locate)
Messages API example -> `tooling/examples/messages-api/client.mjs` function `runToolLoop` (verified 2026-12-14; ~100 tokens to locate)
