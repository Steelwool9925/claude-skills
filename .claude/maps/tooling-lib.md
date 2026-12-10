# tooling-lib
Generated: 2026-12-10 (ec6b868)

## Structure
- `tooling/cli.mjs` — dispatcher: `node ~/.claude/skills/tooling/cli.mjs <module>.<export> '[...jsonArgs]'`
- `tooling/run-tests.mjs` — runs every tooling test file, hooks included, in one process (run from the repo root)
- `tooling/package.json` — no dependencies; Node 14.8+
- `tooling/README.md` — module reference and the drift-guard regeneration steps
- `tooling/config/complexity-scoring.json` — machine-readable mirror of the shared complexity-scoring doc, with a `_driftSnapshot` block
- `tooling/lib/complexity-scoring.mjs` — model-tier and score lookups (`modelForGate`, `computeScore`, `scoreBand`)
- `tooling/lib/git-orchestration.mjs` — cleanup-crew steps 1-4: stash, branch, restore; never resolves conflicts
- `tooling/lib/commit-composer.mjs` — commit argv and guarded push (never main/master, never forced)
- `tooling/lib/changelog.mjs` — `changes.md` gitignore entry and append-only entries
- `tooling/lib/cross-repo-table.mjs` — formats the per-repo result table for cross-repo cleanup
- `tooling/lib/plan-pruning.mjs` — report-only scan of finished plans safe to delete
- `tooling/lib/ledger.mjs` — execute-plan ledger lines (`STAT` / `APPROVED` / `CORRECTIONS`) and the budget rollup
- `tooling/lib/roadmap.mjs` — reads and updates the roadmap register rows
- `tooling/lib/coverage-summary.mjs` — parses lcov / Cobertura coverage into totals and per-file buckets
- `tooling/lib/quiet-run.mjs` — runs a noisy command, writes full output to a file, returns a short summary
- Tests beside each module: `tooling/cli.test.mjs`, `tooling/lib/complexity-scoring.test.mjs`, `tooling/lib/git-orchestration.test.mjs`, `tooling/lib/commit-composer.test.mjs`, `tooling/lib/changelog.test.mjs`, `tooling/lib/cross-repo-table.test.mjs`, `tooling/lib/plan-pruning.test.mjs`, `tooling/lib/ledger.test.mjs`, `tooling/lib/roadmap.test.mjs`, `tooling/lib/coverage-summary.test.mjs`, `tooling/lib/quiet-run.test.mjs`, `tooling/lib/drift-guard.test.mjs`

## Flow: skill calls a tooling function
**Purpose** — replaces codeable, non-judgment skill steps with deterministic code, called through a fixed install path because skills run against arbitrary target repos and cannot import by relative path.
**In / out** — in: `<module>.<export>` plus a JSON argument array (a single non-array value is wrapped); out: the JSON-stringified return value on stdout, exit 0, or an error on stderr, exit 1.
**Call order**
1. `tooling/cli.mjs` — resolves the module from `tooling/lib/` and spreads the JSON args
2. `tooling/lib/*.mjs` — the named export runs (git, ledger, roadmap, scoring, coverage, quiet-run, changelog, commit-composer)
3. `tooling/config/complexity-scoring.json` — read by `complexity-scoring.mjs` for every gate lookup
**Side effects**
- git: `git-orchestration.mjs` and `commit-composer.mjs` run local `git` (stash, branch, commit, push); hooks gate the commit and push (see tooling-hooks)
- fs: `changelog.mjs` appends to `changes.md` and its gitignore; `ledger.mjs` and `roadmap.mjs` append or flip rows; `quiet-run.mjs` writes the command's full output to a file
- process: `quiet-run.mjs` spawns the noisy command
- (no network, queue or db)

## Flow: drift guard
**Purpose** — fail loudly if the shared complexity-scoring doc and the JSON mirror diverge.
**Call order**
1. `tooling/lib/drift-guard.test.mjs` — re-extracts the model table, rubric bands and gate tables from the shared markdown and compares them with `_driftSnapshot`
**Side effects**
- (none — test only)

## Interactions
- calls tooling-hooks via `tooling/hooks/guards.test.mjs` (import) — `tooling/run-tests.mjs` aggregates the hook suites (also `tooling/hooks/handoff-required.test.mjs`, `tooling/hooks/maps.test.mjs`)
- shares `map-codebase/harness.mjs` (hotspot) — the test harness every JS suite imports; changing it touches four domains

## Search hints
CLI dispatcher -> `tooling/cli.mjs` (verified 2026-12-10; ~100 tokens to locate)
model gates / scoring lookup -> `tooling/lib/complexity-scoring.mjs` (verified 2026-12-10; ~100 tokens to locate)
module reference -> `tooling/README.md` (verified 2026-12-10; ~150 tokens to locate)
