---
name: execute-plan
description: Execute an approved FEATURE_PLAN milestone by milestone in-session with a task-count guard and user-test pauses, then cleanup-crew; --roadmap works Active roadmap items. Use for /execute-plan.
argument-hint: '[--roadmap] [--optimism <1-3>]'
disable-model-invocation: false
allowed-tools: Bash, Read, Write, Edit, Glob, Grep, Skill, AskUserQuestion
---

# execute-plan

**Never spawn a subagent — not via `Agent`, not via `Workflow`, not via any other dispatch
surface.** You are the sole implementer and the sole verifier: every verification pass and every
ledger line is written by you, in this session. The plan is the source of truth. Artifact paths
and cost discipline come from `~/.claude/skills/_shared/pipeline-contract.md`. The plan's
`**Complexity:**` line (rubric in `~/.claude/skills/_shared/complexity-scoring.md`) only gates the
session model, in §2 — there is no tier to dispatch to.

## 0 — Gate

- **`--roadmap` passed?** Skip everything below — go to §8 instead. Roadmap mode processes
  several plans; the rest of this gate through §7 governs a single plan.
- **If plan mode is active, STOP:** "execute-plan implements an approved plan — approve it
  first." This skill executes; it does not write plans.
- **Locate the plan:** an explicit argument, else the newest `.claude/plans/FEATURE_PLAN_*.md`
  (check the container as well as the current repo), else ask. Read it **once** and extract the
  selected tier, its File Impact Manifest, its milestones, the test cases, the contingency
  section, its `**Complexity:**` line, and — if present — its `## Design Direction`. Its absence means the plan was judged
  non-UI at planning time; don't invent one.
- **Determine the repo set** from the plan's `**Repos:**` line and the manifest's Repo column.
  One repo → everything below behaves as it always has. Several → see *Cross-repo execution*.
- **Conflict scan, one shot:** read the plan for contradictory tasks or plan-mandated defects.
  Batch-ask which governs before starting. Clean → proceed silently.

## 1 — Budget guard

Two guards per milestone. The **task-count cap is primary**; the token figure is a rough brake.

- **Task-count cap.** The plan projects the milestone's tasks (its manifest groups). Count is
  measurable, spend is not: when the tasks logged this milestone pass **1.5× that projection**,
  hard-stop, say what drove the overrun, and ask whether to continue.
- **350k token estimate (runaway brake).** `tokens=<n>` on each `STAT` line is your own estimate —
  the harness meters nothing for a single session — and output tokens are the smaller part of the
  bill: the plan, maps, diffs and re-read files (input) usually cost more. So 350k is a brake
  against a runaway loop, not a budget. Before starting, print the milestone's projected cost from
  the plan's per-task bands (S ~5–15k, M ~15–40k, L ~40–100k, XL >100k) next to it.

Check both before each task. Don't re-read the ledger to sum it:

```bash
node ~/.claude/skills/tooling/cli.mjs ledger.rollupFile '["<ledger path>"]'
```

returns `{tasks, tokens, remaining, nearCeiling, perRepo, correctionRound, approved, ...}` over the
whole ledger. Note `tasks` and `tokens` when a milestone begins and subtract them for that
milestone's totals; `nearCeiling: true` (within one task's estimate of 350k) is the token stop
trigger. Never silently pass either guard. The user can raise a figure for a run, but it is never
quietly ignored.

## 2 — Decompose

**Advisor gate, once at milestone start.** Read the plan's `**Complexity:**` line. At 8 or more,
call `advisor` before the milestone's first task. If `advisor` is not enabled, look up the
required tier —

```bash
node ~/.claude/skills/tooling/cli.mjs complexity-scoring.modelForGate '["featureLevel", <score>]'
```

— and if the session is below it, tell the user the score and ask whether to switch (`/model`)
before starting; proceeding anyway is their explicit call. Below 8, no gate.

**One task per File Impact Manifest group** — the rows that change together (a service and its
interface, a component and its styles), ordered by dependency, each naming its repo in a
cross-repo plan. There are no separate written briefs: the manifest rows, the milestone's test
cases and the plan's global constraints are the brief. If the plan carries a `## Design Direction`
and the task touches a UI file, apply it verbatim.

A task that adds or changes logic carries a **test obligation**: the existing test file to extend
(or "none found"), the branches the change introduces, and the plan test cases it satisfies. Tasks
that touch only trivial code (§3b) need no test. Never make "write tests" its own task — tests
belong to the task whose branches they cover, so §3b can merge them.

## 3 — Verification

After every task:

1. **Run the affected tests and the §4 regression check.** Evidence first; on a failure, fix and
   re-run.
2. **Check the diff against four lines:** it delivers the milestone goal for this manifest group;
   it touches only manifest files; it honours the plan's constraints, test cases and the
   architecture map; and, for a UI diff, it matches the plan's Design Direction.
3. **A diff over ~150 lines gets a slow line-by-line read** before you move on, looking for ways it
   satisfies the plan's letter while missing its intent.

There is no second reviewer. Tests and regression runs are what actually catch defects — a re-read
of your own diff catches little. Fix what you find and re-verify before moving on.

## 3b — Test economy

The goal is the fewest tests that cover the most lines and branches of the code the milestone
changed. A test earns its place by covering a line or branch nothing else covers, or by pinning a
plan acceptance criterion. Apply this to every test you write or touch, in every task. Browser/UI
tests use Playwright in the repo's stack (Microsoft.Playwright for .NET, `@playwright/test` for
JS/TS), extending an existing setup first; Chrome MCPs are last resort only (`kevin/SKILL.md` §1).

**Before writing a test, in this order:**

1. **Find an existing test to extend.** Grep the test project for the unit under test. If one
   exists, add a case, row, or assertion to it rather than a new test.
2. **Parameterize.** Cases that differ only by input and expected output go in one data-driven test
   (`[Theory]`/`[TestCase]`, `it.each`, `@pytest.mark.parametrize`, table tests), one row per
   branch.
3. **Write a new test only when 1 and 2 cannot hold the case**, and then write the one test whose
   inputs drive the most uncovered branches through the unit.

**What a test must be:**

- **Behavioural.** It asserts observable output, state change, or a thrown error for a given
  input. A test that only checks a mock was called, restates the implementation, or has no
  assertion is rejected.
- **Non-trivial target.** No tests for getters/setters, DTOs and records, DI wiring, generated
  code, or framework behaviour.
- **Plan-mandated tests stay.** Run every plan test case. You may merge one into another test or a
  parameterized row, but never drop one that covers a unique branch or acceptance criterion.

**Prove it with coverage, line and branch.** Run the project's own coverage tool scoped to the
files the task changed, before and after adding tests.

- A new test must raise line or branch coverage on a changed file. If it doesn't, merge it into a
  test that does, or delete it.
- Keep coverage output out of context: run the coverage command with
  `quiet-run.runToFile '["<repo root>", "<coverage command>", "<out file>"]'` and read the report
  with `coverage-summary.summarize '["<lcov.info or cobertura.xml>", {"focus": ["<changed file>"]}]'`
  (both via `node ~/.claude/skills/tooling/cli.mjs <module>.<export> '[args]'`). Never read the raw
  report or the command's full output; grep the out file for a failing line.
- If no coverage tool is configured, tell the user, write `cov=n/a` on the `TESTS` line, and map
  each branch of the changed code to its test by hand instead. Do not install a tool unasked.
- Uncovered branches that are unreachable (defensive guards, impossible states) are listed in the
  report, not given contrived tests.

**Milestone sweep.** Before the §6 hard stop, review every test file the milestone added or
touched. Merge tests that exercise the same unit through overlapping branches, collapse
copy-pasted cases into parameterized rows, delete any test whose removal leaves line and branch
coverage unchanged and no plan test case or acceptance criterion uncovered. Re-run the suite and
coverage after the sweep to confirm nothing dropped. Then append:

```
TESTS | milestone=<N> | added=<a> | merged=<m> | dropped=<d> | cov=<line%>/<branch%>
```

`cov=` is measured on the milestone's changed files, not the whole repo.

## 4 — Regression re-evaluation

After each task, validate the **integration so far**, not just the new task. If a later task
broke an earlier one: re-run the affected earlier tests, locate the regression, and fix it yourself.

**The plan governs.** If the plan is genuinely self-contradictory — a later step cannot coexist
with an earlier one — STOP and escalate it to the user as a plan defect. Do not improvise around
it.

## 5 — Ledger

`.claude/plans/<Name>.ledger.md` is the compaction-proof recovery map. First line names the plan
file. Append one line per task, after it is implemented and verified:

```
STAT | task=<N> | repo=<name> | round=<k> | status=<DONE|DONE_WITH_CONCERNS|BLOCKED|NEEDS_CONTEXT|PASS|FAIL> | tokens=<n>
```

On a milestone's hard-stop approval (§6), append one more line:

```
APPROVED | milestone=<N> | by=user
```

This is the only record that a milestone actually cleared its hard stop — `/cleanup-crew`'s step 8
(`plan-pruning`) reads it back to decide whether a finished plan is safe to delete, comparing it
against the chosen tier's milestone numbers in the plan itself. A milestone with no `APPROVED` line
reads as still pending, forever, even after the plan's row is marked `Done` in the roadmap — write
it in the same breath as printing the hard-stop message, not as an afterthought.

After each approved milestone's cleanup (§6b), append:

```
CLEANUP | milestone=<N> | commit=<hash> | push=<ok|failed|skipped>
```

`plan-pruning` and the ledger rollup match only `STAT`, `APPROVED` and `CORRECTIONS` lines, so this
line is safe alongside them.

`repo=` is always present — single-repo runs repeat one value. Without it a resumed run cannot
tell which repository a task belonged to, and a cross-repo ledger becomes unreadable after
compaction.

For a cross-repo plan the ledger lives at `<container>/.claude/plans/<Name>.ledger.md` and
records the branch name for each repo.

Keep a rollup at the top of the section: total fix rounds, cumulative tokens against the 350k
ceiling, and a per-repo task count.

Append each `STAT` line yourself, as the last action on that task, before moving to the next one —
this is pure bookkeeping, not a reason to route it through anything else. The `ledger` module
builds and appends every line type (`statLine`, `approvedLine`, `correctionsLine`, `testsLine`,
`appendLine`), rejecting a missing field or unknown status before a bad line is written; the
formats above stay the contract.

## 5b — Cross-repo execution

Applies only when the plan names more than one repo. **Read `execute-plan/cross-repo.md` (next to
this file) before §1 and follow it** — one branch per repo, every task names its repo, per-repo
verification plus cross-repo integration, deployment ordering, contract regeneration as a task, and
the 350k ceiling per milestone, not per repo.

## 6 — Isolation and milestone pause

Isolate the workspace with a **branch, in place** — never a worktree. For a cross-repo plan this
means one branch per affected repo, each checked out in that repo's own directory, per §5b.

**Step 0 — ask the base branch, once per run.** One `AskUserQuestion` ("Which branch is the base?"),
applied to every repo in a cross-repo plan. **Hard pause.** If the current branch differs from the
answer, the workspace is already isolated — skip branch creation and build on the branch you're on.

**Step 1 — branch off it.**

```bash
git checkout "<base>"
git pull
git checkout -b "feature/<Name>"
```

`<Name>` is the plan's own name derivation (`~/.claude/skills/_shared/pipeline-contract.md`). If
`git checkout "<base>"` would discard uncommitted work, stop and ask rather than switching over it.

If the target is not a git repo at all, say so and build in place — there is nothing to branch.

Execute tasks sequentially until the milestone is complete, run the §3b milestone sweep, then
**hard stop** and print exactly:

> Milestone [X] complete. Please run your tests and verify the functionality. Type 'Approve' to
> begin the next milestone, or provide feedback for corrections.

Wait for explicit input. Do not decompose the next milestone until approved. On approval, append
the milestone's `APPROVED | milestone=<N> | by=user` line to the ledger (§5), then run cleanup
(§6b) before decomposing the next milestone.

## 6b — Cleanup after each approved milestone

Only after the `APPROVED` line is written — never on feedback, never before the user types
'Approve'. Invoke `cleanup-crew` through the `Skill` tool, in this session, never a subagent.
Tell it the milestone number, whether this is the first milestone on the
branch, and whether the plan has finished. It runs in its *Mid-feature mode*:

- **First milestone** — cleanup-crew stays on the `feature/<Name>` branch §6 already created (no
  stash, no re-branch, no question): drift preflight, docs refresh, summary, reviewed commit and
  push.
- **Later milestones** — same branch only: drift preflight, docs refresh, summary, reviewed commit
  and push. No branch work.
- **Plan pruning and handoff removal** (cleanup steps 8 and 9) are deferred: step 8 runs once the
  plan has finished (§7 passed, or the roadmap item converged), step 9 only when the whole run has
  no work left. The plan, ledger and handoff are live recovery state until then.
- **Cross-repo plan** — once per milestone; the branches already share a name (§5b), so ask
  stay/re-branch once and confirm each repo's commit separately.

Append the `CLEANUP` ledger line (§5) with the commit hash and push result. If the commit or push
fails or is declined, do not start the next milestone until the user decides.

## 7 — Finish

Run the plan's end-to-end verification section plus a final whole-branch review. Declare done
only when **all** acceptance criteria and test cases pass — evidence before assertions. Then run
cleanup-crew's step 8 (plan pruning), and step 9 if no work remains (§6b), and hand off to
`finishing-a-development-branch`, or report status plainly if the target is not git.

## 8 — Roadmap execution

`/execute-plan --roadmap [--optimism <1-3>]` works through every `Active` row of
`.claude/roadmap.md`, one item at a time, looping build / `test-feature` / `kevin` / corrections
until both come back clean (5 correction rounds max, hard pause between items). **Read
`execute-plan/roadmap.md` (next to this file) now and follow it in full.** Per-milestone hard stops
and §6b cleanup are unchanged inside it.

## Red flags — STOP

| About to… | Reality |
|---|---|
| Spawn a subagent for any part of this — a task, a verifier, a ledger update | Forbidden, unconditionally. Verification and the ledger are never delegated. |
| Silently pass the task-count cap or the 350k estimate | Hard-stop and ask (§1). |
| Skip verification because a task is trivial or you just wrote it | Run the tests and the four-line check every time (§3). |
| Add a test without checking for an existing one to extend, or keep one that adds no coverage | §3b: extend or parameterize first; a test that adds no line or branch coverage is merged or deleted. |
| Drop a plan-mandated test to hit the minimum | Merge it, never drop one that covers a unique branch or acceptance criterion. |
| Call a cross-repo milestone done after verifying each repo alone | Each repo passing is not the repos agreeing. Check the contract. |
| Run cleanup-crew before the user types 'Approve', or run its plan pruning or handoff steps mid-run | Only an approval triggers cleanup; steps 8 and 9 are deferred (§6b). |
| Start the next milestone after a failed or declined commit or push | Stop and let the user decide first. |

## Next step

Single-plan mode: `/test-feature --plan <path> --optimism <1-3>` grades the result. Name it; do
not invoke it. Roadmap mode (§8) already invokes `test-feature` and `kevin` itself as part of the
convergence loop — nothing further to name once a run finishes.

## Task handoff

After every task follow `~/.claude/skills/_shared/pipeline-contract.md` -> "Task handoff and context hygiene": write the optimised handoff, say `run /clear`, remind about auto-compact until confirmed, and keep planned tasks small and outlined.
