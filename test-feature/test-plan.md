# test-feature — test plan procedure

Read by `test-feature/SKILL.md` §1b. Nothing is run until the user has approved the test plan.

## Contents

1. Standard use
2. Scenarios and attacks
3. Deviations from the user's description
4. The checklist
5. Write, lint, approve
6. Running the checklist
7. The gate
8. Reuse in loops

## 1. Standard use

Derive the steps a normal user takes from the plan's acceptance criteria (else the user's own
description, else the map's flow for the feature). One line each: `- SU1 | <step and expected result>`.
Do not invent steps the sources do not support.

Ask once with `AskUserQuestion`: list the steps and ask "Is this how the feature is meant to be used?"
Options: Confirm / Change. A change is applied and asked again. This is a confirmation, not an
interview: one question for the whole set.

## 2. Scenarios and attacks

A scenario is one concrete situation with a known outcome: `- S1 | <source> | given <state>, when <action>, then <result>`.

Sources, in this order:

1. **Existing tests** the diff touches or adds. Name the test in the source column.
2. **Plan acceptance criteria** nothing else covers.
3. **Attacks.** For each standard-use step and each existing scenario try to break it: empty or missing
   input, boundary values, hostile input, repeated or concurrent calls, wrong permissions, a dependency
   down, partial failure mid-path. Source column: `attack on S<n>` or `attack on SU<n>`.

Cross-repo features: add scenarios for each changed contract (route, DTO, message shape) from both sides.

## 3. Deviations from the user's description

A deviation is anything the code does that the user's description or the plan does not say: extra
behaviour, missing behaviour or different behaviour. Look for them while writing the plan and keep
looking during the run.

For each one, ask one `AskUserQuestion`: what the code does, what the description says, and which is
wrong. Options: the code is wrong / the description is wrong / not sure yet. Record it in the report:

`- D1 | <what differs> | resolution=open|code-wrong|description-wrong`

- `code-wrong`: goes to the Correction Plan; the run can still be adequate but not ship-ready.
- `description-wrong`: note the user's corrected wording in the report and suggest the plan be updated
  (this skill never edits the plan).
- `open` (not sure): the gate keeps the run inadequate until it is settled.

## 4. The checklist

One line per check:

`- [ ] T1 | auto | SU1,S1 | <what is run or done> | expected: <exact observable result>`

- `auto`: Claude runs it (test command, request, Playwright step) and records the output.
- `user`: only the user can observe it (look and feel, a third-party screen). The user marks it.
- The expected result is exact: a status code, a printed line, a row count, a visible text. "Works",
  "correct" and "as expected" fail the lint.
- Every standard-use step and every scenario is covered by at least one item. One item may cover several.
- Prefer the fewest items that cover everything (test economy, `SKILL.md` §4).

## 5. Write, lint, approve

1. Write `.claude/reports/TEST_PLAN_<Name>.md` with the header `# Test Plan — <Name>`, a line
   `Plan: <path>   Generated: <ISO date>`, then `## Standard use`, `## Scenarios`, `## Checklist`.
2. Lint it and fix every problem until it is clean:
   `node ~/.claude/skills/tooling/cli.mjs test-gate.lintTestPlan '["<TEST_PLAN path>"]'`
3. Show the user the counts and the path, and ask for approval with `AskUserQuestion`
   (Approve / Change). Never approve on the user's behalf.
4. On approval add the line `Approved: <ISO date> by user` directly under the `Plan:` line.

Any later edit to the test plan removes the `Approved:` line and needs the user's approval again.

## 6. Running the checklist

Run every item, including after a failure; a red item does not stop the run. Record each one in the
report under `## Checklist results`:

`- T1 | PASS|FAIL|BLOCKED | by=claude|user | <evidence>`

Evidence is the command and the output line that shows the result. A `user` item is shown to the user,
who does it and reports back; record it `by=user`. `BLOCKED` carries the reason (no server, no data).
An item without evidence counts as not run.

## 7. The gate

After the last item run both, before writing the verdict:

```bash
node ~/.claude/skills/tooling/cli.mjs test-gate.gateFiles '["<TEST_PLAN path>","<TEST_REPORT path>"]'
node ~/.claude/skills/tooling/cli.mjs test-gate.formatGate '[<the gateFiles result>]'
```

Put the formatted sentence under `## Gate` in the report. The verdict is `ship` only when the gate's
`ok` is true and Critical Failures is empty. An inadequate run is `fix first` at best, and the report
names what is missing (unrun items, unmarked user items, uncovered scenarios, open deviations).

## 8. Reuse in loops

In `--roadmap` and roadmap-loop runs the user approves the test plan once per roadmap item. Correction
rounds reuse the approved plan and the gate runs again over fresh results. Only an addition (a new
scenario or deviation found mid-run) needs approval, and only of the addition.
