---
name: plan-feature
model: sonnet
description: Turn an Azure DevOps ticket or description into a two-tier plan (quick fix vs restructure) with a File Impact Manifest, scored effort, milestones and pauses; writes only the plan. Use for /plan-feature.
argument-hint: '[--ado <id> | "<description>"]'
disable-model-invocation: false
allowed-tools: Bash, Read, Write, Glob, Grep, AskUserQuestion, EnterPlanMode, ExitPlanMode, Skill
---

# plan-feature

## Constraint — read this first

**This skill writes exactly one file: the plan. It never modifies source code.**

If asked mid-run to "just make the change while you're in there", refuse and point at
`/execute-plan`. The value of a plan is that it was written before anyone touched anything; a
planner that edits code produces neither a plan nor a reviewed change.

Artifact paths, repo resolution, `<Name>` derivation and cost discipline come from
`~/.claude/skills/_shared/pipeline-contract.md`. The complexity rubric used below comes from
`~/.claude/skills/_shared/complexity-scoring.md`.

## 1 — Ingestion

Accept **either** an ADO work item or a written description.

**Ask, don't assume.** If scope, intent, acceptance criteria, constraints or a tradeoff between
approaches is genuinely open, ask — a plan built on a silent assumption is expensive to fix later.
Batch the questions into as few `AskUserQuestion` rounds as possible and stop once no remaining
answer would change the design.

### Feature classification (ask first)

Before touching ADO or a description, ask via `AskUserQuestion`: is this a **standalone
feature** or a **roadmap item** (one piece of a larger, multi-feature initiative)? **Hard
pause** — wait for the answer.

If the answer is roadmap item, ask a second `AskUserQuestion`: is it an **active** item (in
scope now) or a **future** item (planned, not yet being built)? **Hard pause** — wait for the
answer.

Carry both answers through the rest of this skill:

- Recorded in the plan header (Section 6) as a **Classification:** line.
- A roadmap item is also registered in `.claude/roadmap.md` — see the pipeline contract's
  artifact table and Section 6's Roadmap register.
- A **future** roadmap item changes how Sections 4 and 5 read — see the callouts there.

### From Azure DevOps (`--ado <id>`)

Reuse the existing read-only helper. Do not write new ADO code.

```bash
powershell -File ~/.claude/skills/ado-status/ado.ps1 workitem -Id <id>
```

It needs `AZURE_DEVOPS_ORG_URL` and `AZURE_DEVOPS_PAT`. Confirm both are set; **never print the
PAT**. If either is missing or auth fails, tell the user to run `/ado-status` first to validate
the connection, and stop.

Extract and strip HTML to plain text:

- `System.Title`
- `System.Description`
- `Microsoft.VSTS.Common.AcceptanceCriteria`
- `Microsoft.VSTS.TCM.ReproSteps`
- the comment / discussion thread

All requests are GET-only, the same contract as `ado-status`. This skill never writes to ADO.

If no ID was given, list the user's open items for the current sprint using the same WIQL query
as `ado-status`, print each as `#<ID>  <Title>  [<State>]`, and ask which to plan. **Hard
pause** — do not proceed until answered.

**Empty-ticket rule.** If title, description, acceptance criteria and repro steps are *all*
empty, do not proceed on the title alone. Tell the user the ticket carries no written spec and
ask them to confirm the intended scope or supply detail. Wait for the answer — **a guessed task
poisons every downstream stage.**

### From a description (`--description "..."`)

Use the text as given. If it is a single vague sentence, ask the clarifying questions that
change the design before planning against a guess — and don't stop at the first one that resolves
the biggest ambiguity if smaller ones remain.

### Complexity score & model gate

Once the request is unambiguous — the empty-ticket rule and the vague-description rule above are
satisfied, not worked around — score it using the feature-level rubric in
`~/.claude/skills/_shared/complexity-scoring.md`. State the score and the required model tier in
one line; don't print the breakdown.

The score fixes which model this design must run under. `plan-feature` never dispatches
subagents at any score — this gate is purely about the interactive session's own model. Look the
required tier up deterministically rather than re-reading the table by eye:

```bash
node ~/.claude/skills/tooling/cli.mjs complexity-scoring.modelForGate '["featureLevel", <score>]'
```

Returns `{"model": "sonnet5" | "opus5", "note": "no subagents"}` (1-7 → Sonnet 5, 8-10 → Opus 5).
Check the required tier against the model actually powering this session (stated in your own
system prompt). If the session already meets or exceeds it, continue. If not, tell the user the
score and that this design needs to run on the required model — ask them to switch (`/model`)
before you continue, and wait; don't proceed on a lower tier "just this once." If they explicitly
choose to proceed anyway, note in the plan's header that it was designed below the required tier,
so `/execute-plan` and any later reviewer can see it.

## 2 — Map contextualisation

**Call `EnterPlanMode` before anything else in this step.** `plan-feature` always designs under
plan mode — the exploration below and the two-tier design in step 3 are exactly the
"explore, then design an approach for approval" work plan mode exists for, and `/execute-plan`'s
own gate already assumes it was used (it refuses to run while plan mode is still active,
un-approved). If the user declines to enter plan mode, stop and explain that this pipeline stage
depends on it rather than continuing without it.

Read `.claude/maps/index.md` and the domain maps relevant to the feature. Extract the specific
flows the feature touches so you understand how the system behaves today, start to finish.

**Read the repo's own docs too.** `map.mjs scan` reports them as `projectDocs`, agent-directed
files first. A repo that documents itself is the authority on its own architecture — where a doc
disagrees with a map or with what directory names suggest, **the doc wins**. Planning against an
inferred architecture produces manifests that name files which do not do what you assumed.

**If no maps exist**, say so and offer to run `/map-codebase` first. Do **not** silently fall
back to scanning source — that is precisely the expensive rediscovery the maps exist to prevent.
If the user declines mapping, proceed under the cost discipline in the contract and say the plan
is built on a partial view.

### Cross-repo features

Run `map.mjs workspace`. If it exits 0, the target is a **workspace** — several repos forming one
product — and this feature may span more than one of them.

1. Read `<container>/.claude/maps/WORKSPACE_MAP.md` for the cross-repo edges, shared contracts,
   and change guidance.
2. Decide which repos the feature touches. Say so explicitly and early; it changes everything
   downstream.
3. **A change that crosses a shared contract is a multi-repo change.** Generated clients, shared
   DTOs, queue message shapes and API route names all fall in this class — a contract edit on one
   side is incomplete until the other side is updated. The workspace map records the regeneration
   or update command under `## Build & test commands` — the one section the read-only guardrail
   carves out for commands. Put it in the plan as a task, not a footnote. If that section is
   absent, ask the user for the command rather than inventing one.

If it exits 4, the target is a single repo. Everything below behaves exactly as before.

## 2b — Design direction

Skip this step entirely for a feature with no user-facing UI surface — a pure API, data,
background-job, or infra change. Judge this from the feature description and the map's stack
info (Section 2): if the affected repo(s) carry a frontend stack (React, Vue, Blazor, WPF,
SwiftUI, etc.) and the feature adds or changes a screen, page, view, or component, it's
UI-touching.

For a UI-touching feature, invoke the `ui-ux-pro-max` skill (`Skill` tool) with the feature's
description, target stack, and any existing style/brand constraints from the repo's docs. Ask it
for a **Design Direction**, not a mockup: the style, color palette, typography, and key component
patterns this feature should follow, in a short paragraph plus a bullet list — a few sentences,
not a full spec. This keeps whichever tier is chosen (Section 3) building against one visual
direction.

Record the result in the plan as `## Design Direction`, placed after the header lines and before
the tier comparison. Omit the heading entirely for a non-UI feature — its absence tells
`/execute-plan` there's nothing to carry into task briefs.

## 3 — Two-tier design engine

Produce exactly two tiers. They are **scope levels**, not two full plans: size both at summary
depth, let the user pick, then design only the chosen one in full.

| Tier | Intent | Content |
|---|---|---|
| **1 — Status Quo** | Quick fix, minimal change | Implement using the architectural standards and patterns already present in the project. Do not optimize. Do not refactor. The only permitted additions are mandatory vulnerability and security checks. |
| **2 — Localized Optimization** | Restructure for performance, and fix or create the feature | Builds on tier 1, restructuring and optimising **only** the files this feature flow touches. Mandate best practices and computationally efficient data retrieval and processing. Require unit tests written specifically to prove the efficiency claim, as rows in an existing test where one covers the unit. If a required optimisation breaks standard operating bounds, state the roadblock plainly and ask for explicit approval before assuming it. |

A full rewrite of the feature is out of scope for this skill. If neither tier fits, say so and ask
the user how to proceed rather than inventing a third tier.

### Tier comparison (before the user chooses)

For each tier give only: one-line scope, estimated file count with representative paths, effort
band (below), and the headline risk. No manifest and no milestones yet.

### File Impact Manifest (chosen tier only)

After the user picks a tier, the chosen tier carries an **exhaustive** list of every file created,
modified, or deleted, one line of reasoning per file. **The Repo column is mandatory** —
single-repo plans repeat one value, which costs nothing and means `/execute-plan` never has to
guess:

```
| Repo | Action | File | Why |
|---|---|---|---|
| api | Create | `src/Api/Services/BarcodeImportService.cs` | Owns the parse-and-persist flow |
| api | Modify | `src/Api/Controllers/AssetController.cs` | New POST endpoint |
| web | Regenerate | `src/app/openapi-generated/` | Contract changed; run the workspace map's command |
```

Paths are **repo-relative**, with the repo named in its own column — never a container-relative
path glued onto the front.

### Scoring

This is separate from the feature-level complexity score computed at ingestion — that one sized
the *design* work; this one sizes *implementation*.

Both tiers get an **effort band** in the comparison; the chosen tier also gets a point figure
inside its band and its **reusable existing utilities** (with file paths). Risks are consolidated
in Contingency (Section 5), not scored per tier.

- **Estimated token effort** — Claude Code's execution effort, **never the user's wall-clock
  time**. Pick a band, then give a point figure inside it:
  - **S (~5–15k):** 1–2 files, a localized edit following an existing pattern, tests added as
    rows or assertions in existing test methods.
  - **M (~15–40k):** 3–6 files or one new component, some cross-file wiring, one test per new
    unit with its branches as parameterized rows.
  - **L (~40–100k):** 7+ files or a new subsystem, cross-cutting changes, tests sized by the
    number of distinct branches, not the number of files.
  - **XL (>100k):** architectural change or migration — flag it for a follow-up split.
  The band makes the two tiers comparable; the figure is your best guess inside it.

## 4 — Milestones and hard pauses

The chosen tier decomposes into sequential milestones. Each milestone is a **functional, testable
increment** — not "write the model layer", but "the endpoint accepts a barcode and returns 202".

**Each milestone names the repos it touches.** A milestone spanning repos must also state its
**deployment ordering constraint**, because the two sides ship separately:

- *Adding* a contract — backend first; the frontend is harmless until it calls the new thing.
- *Removing or renaming* one — consumer first; the producer cannot drop it while callers remain.
- *Changing a shape in place* — usually needs a compatible intermediate step. Say so rather than
  pretending a simultaneous deploy is possible.

**Each milestone lists its test cases, kept to the minimum that covers its branches.** For each
unit the milestone adds or changes, name the existing test file to extend (or "none found") and
list the distinct branches as rows of one test case, not one test per scenario. Units that are
trivial (getters, DTOs, DI wiring, generated code) get no test case. `/execute-plan` treats these
as plan-mandated and may merge them but not drop them.

Prefer milestones that leave every repo independently deployable at the boundary. Where that is
impossible, say it plainly — an honest "these two must ship together" is worth more than a
milestone split that pretends otherwise.

End every milestone in the plan with this directive, addressed to the future implementing
session:

> **HARD STOP.** Do not begin the next milestone. Ask the user to test the feature up to this
> point and wait for explicit approval before continuing.

**Future roadmap items skip the per-milestone HARD STOP.** The plan still needs testable
milestones — a future item will eventually be executed — but pausing to ask for approval makes
no sense on work nobody is running yet. Drop the blockquote above for a future item and place a
single note in Contingency (Section 5) instead.

## 5 — Contingency

Close the plan with:

- **Consolidated risks and unknowns** for the chosen tier.
- **Fallback approach:** the tier not chosen (from the comparison), plus any narrower fallback, to
  use if the primary approach hits a blocker mid-execution.
- **Validation gate** to run before the work is considered done: branch pseudo-build → runtime
  tests → `/code-review` → `/test-feature`. Proceed to merge only if all are clean.
- **Future roadmap items** get a **Design checkpoint** note here instead of the milestones'
  HARD STOPs: state plainly that this plan is forward design, not scheduled work, and that
  `/execute-plan` must not run against it until the item is reclassified active and a human has
  re-confirmed the plan still matches the current codebase — maps and code may have moved on.

## 6 — Output

**Single-repo feature** → `<repo>/.claude/plans/FEATURE_PLAN_<Name>.md`.
**Cross-repo feature** → `<container>/.claude/plans/FEATURE_PLAN_<Name>.md`, and state the repo
list in a `**Repos:**` line directly under the title so `/execute-plan` can read it without
parsing the manifest.

State the ingestion complexity score in a `**Complexity:**` line directly under the title, e.g.
`**Complexity:** 8/10 (High) — designed under Sonnet 5 (user chose to proceed below the required Opus tier)`.

State the feature classification in a `**Classification:**` line directly under the title:
`Standalone`, `Roadmap (active)`, or `Roadmap (future)`.

Include the ADO work item ID and title when there is one.

Present the two tiers in the compact comparison from Section 3, recommend the best-value tier
first, then use `AskUserQuestion` to let the user choose. This happens **inside plan mode**,
alongside the usual exploration and design work — it's the "clarify approaches" use of
`AskUserQuestion` plan mode expects, not a substitute for the approval step below. Record the
choice by appending ` (chosen)` to that tier's own `## Tier <N>` heading — e.g.
`## Tier 2 — Localized Optimization (chosen)` — the literal, parseable marker `/execute-plan`
reads to know which tier's milestones to execute, and `/cleanup-crew`'s plan-pruning step
(`tooling/lib/plan-pruning.mjs`) reads back later to know which milestones a finished plan needs
`APPROVED` lines for before it's safe to delete. Nothing else in the plan marks the choice —
don't also write a separate "chosen tier" line elsewhere.

The plan file contains the **comparison table plus only the chosen tier in full**; the unchosen
tier lives in the comparison and in Contingency as the fallback.

### Approval and write

Once a tier is chosen, write out its full content — manifest, milestones, contingency, the
required headings below — and call `ExitPlanMode` to request the user's approval, per plan mode's
own rules. If they approve, write the canonical artifact to the path above. If they come back with
changes, revise within plan mode and call `ExitPlanMode` again — don't write the artifact until an
`ExitPlanMode` round is actually approved. This is what leaves plan mode inactive by the time
`/execute-plan` runs, satisfying its gate.

### Roadmap register

If the feature was classified as a roadmap item, after the artifact is written, append or
update its row in `.claude/roadmap.md` (path and shape defined in the pipeline contract) with
its `<Name>`, title, status (`Active`/`Future`), and the plan's path. Update the existing row
for a `<Name>` already present rather than duplicating it — a replan that moves an item from
Future to Active is a status update, not a new entry.

Required headings, because `/execute-plan` parses them (`## Design Direction` only when Section
2b actually ran — its absence is meaningful, not an omission):

```
## Design Direction
## Tier Comparison
## Tier <N> — <name> (chosen)
### File Impact Manifest
### Milestones
## Contingency
```

## Common mistakes

- Editing source "while you're in there". This skill plans; `/execute-plan` builds.
- Proceeding on a ticket title with no written spec, or on a lower model tier at High complexity.
- Skipping `EnterPlanMode`, or writing the plan before an `ExitPlanMode` round was approved.
- Scanning source because maps were missing, instead of offering `/map-codebase`; or trusting a
  map over the repo's own `CLAUDE.md` / `ONBOARDING.md`.
- A File Impact Manifest that says "and related files", or milestones that are layers rather than
  testable increments.
- Writing a full manifest and milestones for both tiers instead of only the chosen one.
- Quoting the user's wall-clock time instead of Claude Code's execution effort.
- **Planning a contract change in one repo and forgetting the consumer** (generated client, shared
  DTO, queue message shape, route name), omitting the Repo column, or asserting a simultaneous
  deploy when the repos ship separately.
- Writing a roadmap item's plan without registering it in `.claude/roadmap.md`, or keeping the
  per-milestone HARD STOP on a future item instead of the single Design checkpoint note.
- Running design direction on a backend-only feature, or asking `ui-ux-pro-max` for a full mockup.

## Next step

`/execute-plan` implements the selected tier. Name it; do not invoke it.

## Task handoff

After every task follow `~/.claude/skills/_shared/pipeline-contract.md` -> "Task handoff and context hygiene": write the optimised handoff, say `run /clear`, remind about auto-compact until confirmed, and keep planned tasks small and outlined.
