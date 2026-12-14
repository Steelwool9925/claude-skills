# pipeline-skills
Generated: 2026-12-14 (c5d539d)

## Structure
- `plan-feature/SKILL.md` — ADO ticket or description -> scored, three-tier `FEATURE_PLAN_<Name>.md`; declares `tools-needed` (checked by the tooling-lib `tool-usage` report)
- `plan-feature/haiku.md` — `/haiku-split plan-feature` delegation rules
- `execute-plan/SKILL.md` — executes an approved plan milestone by milestone under a 350k token ceiling
- `execute-plan/roadmap.md` — `--roadmap` convergence loop (build, test-feature, kevin, corrections)
- `execute-plan/cross-repo.md` — multi-repo plan execution
- `execute-plan/haiku.md` — `/haiku-split execute-plan` delegation rules
- `test-feature/SKILL.md` — grades an implemented feature against its plan (`--optimism 1-5`)
- `test-feature/trace.md` — end-to-end trace using systematic debugging
- `test-feature/stack-checklists.md` — per-stack checklists
- `kevin/SKILL.md` — careless first-time-user pass through the live frontend; declares `tools-needed`
- `kevin/e2e.md` — whole-project (multi-domain) mode
- `kevin/haiku.md` — `/haiku-split kevin` delegation rules
- `cleanup-crew/SKILL.md` — stash, branch, restore, refresh docs, reviewed commit and push
- `roadmap-loop/SKILL.md` — runs the next `Active` row of the roadmap register end to end, to green PRs
- `.claude/roadmap.md` — the roadmap register (`| Name | Title | Status | Plan |`) that plan-feature writes and execute-plan walks
- `pigeon/SKILL.md` — one feature through eleven chained personas in one session
- `pigeon/personas/01-task-researcher.md`, `pigeon/personas/02-business-aligner.md`, `pigeon/personas/03-ui-designer.md`, `pigeon/personas/04-software-developer.md`, `pigeon/personas/05-refactor-developer.md`, `pigeon/personas/06-ux-reviewer.md`, `pigeon/personas/07-test-engineer.md`, `pigeon/personas/08-cybersecurity-expert.md`, `pigeon/personas/09-infrastructure-specialist.md`, `pigeon/personas/10-release-notes-writer.md`, `pigeon/personas/11-ship.md` — the personas
- `pigeon/templates/handoff.md`, `pigeon/templates/RUN_LOG.md` — persona handoff and run log templates
- `pigeon/tests/check.sh` — structural check for pigeon
- `handoff/SKILL.md` — `/handoff`: user-only manual handoff trigger (the main session writes it)
- `haiku-split/SKILL.md` — splits any skill into Haiku-sized chained tasks
- `haiku-split/templates/TASKS.md`, `haiku-split/templates/handoff.md`, `haiku-split/templates/hard-rules.md`, `haiku-split/templates/workflow.js.tmpl` — run-folder templates
- `haiku-split/tests/check.sh` — structural check for haiku-split
- `systematic-debugging/SKILL.md` (+ `systematic-debugging/root-cause-tracing.md`, `systematic-debugging/defense-in-depth.md`, `systematic-debugging/condition-based-waiting.md`, `systematic-debugging/condition-based-waiting-example.ts`, `systematic-debugging/find-polluter.sh`, `systematic-debugging/LICENSE-superpowers.txt`) — bundled superpowers skill used by the `test-feature` trace
- `test-driven-development/SKILL.md` (+ `test-driven-development/writing-good-tests.md`, `test-driven-development/LICENSE-superpowers.txt`) — bundled superpowers skill for test-first implementation
- `finishing-a-development-branch/SKILL.md` (+ `finishing-a-development-branch/LICENSE-superpowers.txt`) — bundled superpowers skill used by `execute-plan` §7

## Flow: the pipeline chain
**Purpose** — independently invoked skills that hand off by convention through a fixed artifact chain, so a feature request becomes a plan, then code, a grade and a shipped branch. No stage invokes the next, except the `--roadmap` and `roadmap-loop` loops and `pigeon`'s personas.
**In / out** — in: an ADO ticket id or a written description; out: a pushed branch ready for review, with a plan, a ledger, a test report and a kevin report accumulated on the way.
**Call order**
1. `plan-feature/SKILL.md` — reads the maps, writes `.claude/plans/FEATURE_PLAN_<Name>.md`, registers roadmap rows
2. `execute-plan/SKILL.md` — reads the plan, writes source and `.claude/plans/<Name>.ledger.md`
3. `test-feature/SKILL.md` — reads plan and diff, writes `.claude/reports/TEST_REPORT_<Name>.md`
4. `kevin/SKILL.md` — drives the live app, writes `.claude/reports/KEVIN_REPORT_<Name>.md`
5. `cleanup-crew/SKILL.md` — stashes, branches, restores, commits, pushes
**Side effects**
- fs: each skill writes exactly the one artifact named in the artifact-path table of the shared pipeline contract (see shared-contracts)
- convention seam: `test-feature` and `kevin` reports in `.claude/reports/` are also read (first 8 KB, never written) by tooling-lib `tooling/lib/loop-guard.mjs` to mark shipped turns for the loop-guard envelope; their `## Verdict` and `## Critical Failures` / `## Issues` headings are therefore read by code, so renaming them breaks that signal silently
- git: `cleanup-crew` is the only skill here that commits and pushes
- ado: `plan-feature --ado <id>` is GET-only, through the ado-status helper (not in this repo)
- convention seam: every `SKILL.md` here and each sibling reference `.md` (for example `kevin/e2e.md`, `kevin/haiku.md`) is linted by tooling-lib's skill evals and contract checks (hook #8 runs them after each edit): the description has no XML tags, a reference file over 100 lines opens with a contents list, references stay one level deep from `SKILL.md`, and every `cli.mjs <module>.<export>` or `_shared/…` path a skill names must resolve. The vendored skills (`systematic-debugging`, `test-driven-development`, `finishing-a-development-branch`, `ui-ux-pro-max`) are reported, never gating
- shell: skills call tooling-lib through `node ~/.claude/skills/tooling/cli.mjs <module>.<export>` for model gates, ledger, git and commit steps

## Flow: roadmap convergence loop
**Purpose** — for every `Active` roadmap row: build, `test-feature`, `kevin`, corrections until both come back clean, then mark `Done`. `roadmap-loop/SKILL.md` wraps this with tickets, PRs and optional merge.
**In / out** — in: `.claude/roadmap.md`; out: row status `Done`, PRs per repo.
**Call order**
1. `execute-plan/roadmap.md` — selects the next `Active` row
2. `execute-plan/SKILL.md` — executes that row's plan
3. `test-feature/SKILL.md` then `kevin/SKILL.md` — invoked by the loop, not the user
4. `roadmap-loop/SKILL.md` — `cleanup-crew`, PR, optional merge on green CI
**Side effects**
- fs: roadmap row status `Active` -> `Done`
- git/gh: branches, PRs, and with `--merge` merges (scoped to repos the plan names)

## Flow: pigeon and handoff
**Purpose** — `pigeon/SKILL.md` chains eleven personas by handoff documents; persona 01 reads the maps, 02 calls `plan-feature`, 04 `execute-plan`, 05 `simplify`, 07 `test-feature` and `kevin`, 08 `security-review`, 11 `cleanup-crew`; 03 and 06 use `ui-ux-pro-max` (not mapped). `handoff/SKILL.md` arms the handoff hook and the main session writes `.claude/handoff/<file>.md` itself (no subagent, no model switch, no `Run /clear.` line).
**Side effects**
- fs: pigeon run folder with `pigeon/templates/RUN_LOG.md` and handoff files
- fs: `/handoff` writes `.claude/handoff/<file>.md` and a `LEDGER.md` row (written by the main session)

## Interactions
- (none)

## Search hints
pipeline chain / handoff order -> `README.md` (verified 2026-12-12; ~150 tokens to locate)
roadmap loop details -> `execute-plan/roadmap.md` (verified 2026-12-12; ~100 tokens to locate)
persona list -> `pigeon/personas/` (verified 2026-12-12; ~100 tokens to locate)
