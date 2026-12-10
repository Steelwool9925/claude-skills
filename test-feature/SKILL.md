---
name: test-feature
description: Grade an implemented feature against its plan at --optimism 1-3 (coverage, completeness, security, deployment) and write a go/no-go report. Use for /test-feature.
argument-hint: '--plan <FEATURE_PLAN_Name.md> --optimism <1-3>'
disable-model-invocation: false
allowed-tools: Bash, Read, Write, Glob, Grep, AskUserQuestion
---

# test-feature

## Constraint — read this first

**This skill writes exactly one file: the report. It never edits source and never commits.**

You diagnose and recommend. Fixes go back through `/execute-plan`, or to `/simplify` for
mechanical cleanups. A reviewer that silently rewrites the code under review has destroyed the
evidence.

**Never spawn subagents, and never invoke `code-review` or `/code-review`** — it forks a subagent
regardless of mode. Run every step of this skill — stack detection, coverage runs, every
evaluation vector, and the §7 correctness pass — in the current session yourself. Dispatching a
subagent for a vector or a repo fragments the evidence trail this report depends on.

Usage: `/test-feature --plan <path to FEATURE_PLAN_<Name>.md> --optimism <1-3>`

Artifact paths come from `~/.claude/skills/_shared/pipeline-contract.md`. The model floor below
comes from `~/.claude/skills/_shared/complexity-scoring.md`.

**The diff.** `/execute-plan` commits and pushes after each approved milestone, so the working
tree alone is usually empty by the time this runs. **Ask the base branch once** (one
`AskUserQuestion`: "Which branch is the base?", applied to every repo in a workspace), then capture
the diff of the files listed in the plan's File Impact Manifest as `git diff <base>...HEAD --
<files>` plus any uncommitted changes (`git diff HEAD -- <files>`).

## 0 — Locate the plan

- An explicit `--plan` argument.
- Else, if the invocation names a specific feature, search `.claude/plans/FEATURE_PLAN_*.md` (the
  container too, in a workspace) for a plan matching it — by title or filename, not necessarily an
  exact string match. More than one plausible match → ask which one, listing the candidates.
- A feature was named but no plan matches it → consult the map files instead
  (`.claude/maps/index.md`, then the relevant domain map) to find the feature's functional area,
  then capture the full diff against the base branch (the question above) rather than a File
  Impact Manifest, since none exists. Grade the Completeness vector (§5.1) against what the
  map says the feature should do, and say plainly in the report's header that no formal plan
  existed for this run.
- No feature was named at all → the newest `.claude/plans/FEATURE_PLAN_*.md` (container too, in a
  workspace).
- Still nothing usable → ask.

## 0b — Model floor

Read the plan's `**Complexity:**` line (from the plan §0 located, if one was found) — reuses
`plan-feature`'s feature-level score rather than computing a new one, so grading rigor tracks
design rigor. Look the required tier up deterministically rather than re-reading the table by eye:

```bash
# --optimism 1-2, any plan complexity
node ~/.claude/skills/tooling/cli.mjs complexity-scoring.modelForGate '["gradingLevel", null, {"mode":"test-feature-low-optimism"}]'
# --optimism 3, with the plan's Complexity score
node ~/.claude/skills/tooling/cli.mjs complexity-scoring.modelForGate '["gradingLevel", <score>, {"mode":"test-feature-high-optimism"}]'
```

Returns `{"model": "sonnet5" | "opus5", "note": "..."}`. Check the required tier against the model
actually powering this session. If the session already meets or exceeds it, continue. If not, tell
the user the plan's complexity, the chosen `--optimism` level, and the required tier; ask them to
switch (`/model`) and wait — don't grade a High-complexity feature at optimism 3 under a
lower-tier model "just this once." If they explicitly choose to proceed anyway, note it in the
report's header so `/execute-plan`'s correction loop and any later reviewer can see the report was
produced below the required tier.

No plan, or a plan with no `**Complexity:**` line (per §0's no-plan fallback)? There's no design
score to match — call the `test-feature-low-optimism` lookup regardless of the chosen `--optimism`
level; it's a flat Sonnet 5 floor either way.

## 1 — Optimism scale

`--optimism` drastically alters your posture. Default to **2** if omitted. A value outside 1–3 is
rejected with a one-line message; do not guess a mapping.

| Level | Posture | Runs tests? |
|---|---|---|
| **1** Static | Assume the code works. Completeness check against the plan, glaring syntax errors and catastrophic build failures, basic logic flaws and standard best practices. | No |
| **2** Thorough *(default)* | Investigate edge cases. Common security vulnerabilities (SQL injection, XSS) and basic performance bottlenecks. | **Yes** |
| **3** Paranoid | Trust nothing. Assume the code is fragile and under attack: scrutinise data bounds, error handling, thread safety and resource leaks, obscure vulnerabilities, catastrophic deployment hazards and severe algorithmic inefficiency. | **Yes** |

Level 1 reasons statically over the diff and is cheap. Levels 2–3 build and run for real, and cost
accordingly — say so before starting a level 3 run on a large repo.

## 2 — Stack detection and coverage

At optimism 2+, `map.mjs scan` reports the detected stack. Match it to a command:

| Stack | Marker | Coverage command |
|---|---|---|
| dotnet | `*.csproj` / `*.sln` | `dotnet test --collect:"XPlat Code Coverage"` |
| node | `package.json` (jest/vitest) | `npm test -- --coverage` |
| python | `pyproject.toml`, `pytest.ini`, `setup.py` | `pytest --cov` |
| go | `go.mod` | `go test -cover ./...` |
| jvm | `pom.xml`, `build.gradle` | `mvn verify` (JaCoCo) or `./gradlew test jacocoTestReport` |
| flutter | `pubspec.yaml` | `flutter test --coverage`, then parse `coverage/lcov.info` |

Any other stack (Rust, Ruby, PHP, C++, Swift, Elixir, Android): use the project's own documented
test command, with coverage only if the project already configures it.

**Confirm before running.** Outside .NET and Node the coverage tooling is optional and often
absent — `cargo llvm-cov`, SimpleCov and gcov are all opt-in. Check the project's own scripts
(`package.json`, `Makefile`, `mix.exs`, CI config) and its `projectDocs` first; **the project's
documented command always beats the table above.** If no tooling is configured, say so and fall
back to running the plain test command without coverage.

**If the stack is unrecognised**, do not guess a command. Say the stack was not identified, list
the file extensions actually present, and **ask the user for the build and test commands.** A
wrong command wastes a run and can produce misleading output; asking costs one question.

**Keep the noise out of context.** Run the coverage command through
`node ~/.claude/skills/tooling/cli.mjs quiet-run.runToFile '[root, command, outFile]'` — the full
output goes to the file and only a few-line result (`exitCode`, `tail`, `errorLines`) comes back;
grep the file for detail. Then condense the report instead of hand-parsing it:
`node ~/.claude/skills/tooling/cli.mjs coverage-summary.summarize '[reportPath, {"focus": [<changed files>], "threshold": 80}]'`
(Cobertura `**/coverage.cobertura.xml` for dotnet, `coverage/lcov.info` for node/flutter). It
returns overall %, the buckets below and the uncovered ranges per file; never read a raw report.
Stacks with no lcov/Cobertura output (JaCoCo, `go -cover`, `phpunit --coverage-text`) are read from
the command's file output by grep.

Overall % and per-file %, bucketed:

- **Critical** — 0% covered
- **Partial** — 1–79%
- **Compliant** — ≥ 80%, or the project's own contractual threshold if it has one

For changed and critical files, **list the specific uncovered lines and branches**.

If no marker matches, or the repo has no test projects at all, say so explicitly and switch to
static reasoning for the rest of the review.

**Read the repo's own docs before judging anything.** `map.mjs scan` reports them as
`projectDocs`. A `CLAUDE.md` or `ONBOARDING.md` states the real build and test commands, the
required SDK versions, and the gotchas — grading code against an architecture you inferred
produces confident findings about problems that do not exist.

### Cross-repo features

If the plan names more than one repo (its `**Repos:**` line and the manifest's Repo column):

- **Detect and run each repo's own test command separately.** Stacks differ; one repo may be
  .NET and another Angular. Never apply one repo's command to another.
- **Report coverage per repo**, each with its own buckets and its own evidence, then give a
  **single combined verdict**. A workspace is shippable only if every affected repo is.
- **A repo with no test project is reported as such**, not silently skipped. "No tests exist" is
  a finding.
- **Check that the repos still agree.** Each repo passing its own tests says nothing about the
  contract between them. Verify that a changed route, DTO, queue message shape or generated
  client was updated on both sides — this is the failure mode unit tests structurally cannot
  catch, and at optimism 2+ it is mandatory.

## 2b — End-to-end trace (systematic debugging)

Coverage says which lines ran, not whether the feature works entry to exit. **Read
`test-feature/trace.md` (next to this file) before tracing and follow it in full:** invoke
`systematic-debugging` (Phase 1–3 only, never edit source), trace entry point → layers →
persistence → response, reproduce, instrument boundaries without touching source, one hypothesis at a
time, record trigger/evidence/root cause. The depth table scales with `--optimism`; cross-repo
features are traced across the seam.

## 3 — Evidence before assertions

**Never state a coverage number, a pass/fail, or a "tests are effective" claim without showing
the command output it came from.** Run the real tools whenever the project builds. If the build
fails or the tooling is missing, say so explicitly and fall back to static reasoning — clearly
labelled as an estimate, not a measurement.

## 4 — Test effectiveness

Coverage is not quality. Flag:

- Tests that **execute code without asserting** anything meaningful.
- Missing **edge cases, error paths, and boundary values**.
- **Tautological mocks** — "mock returns X, assert X" — that verify nothing real.
- **Coverage theatre** — lines counted as covered but never actually asserted.
- High-coverage, low-value tests. At optimism 3, recommend **mutation testing** where the stronger
  signal would be worth the cost.

**Test economy.** The target is the fewest tests that cover the most lines and branches of the
changed code. A small suite with full coverage is not a gap; a large suite with the same coverage
is a finding. Flag each of these as a **Warning**, never a Critical Failure, with a merge
suggestion as a Correction Plan item (repo, file, which tests to merge or parameterize):

- **Overlapping tests** — several tests driving the same unit through the same branches, where one
  test or one parameterized table would do. At level 2 and above, show it: the coverage of the
  suite with a suspect test removed, from the real tool, equals the coverage with it present.
- **Unparameterized duplicates** — copy-pasted tests differing only in input and expected output.
- **Mock-echo and assertion-free tests** — already flagged above; also count them as redundant.
- **Tests of trivial code** — getters, DTOs, DI wiring, generated code, framework behaviour.

Never recommend adding tests to raise a coverage number alone. Recommend one only for an uncovered
branch that is reachable, or a plan acceptance criterion nothing exercises. Plan-mandated tests are
never flagged for removal, only for merging.

## 5 — Mandatory evaluation vectors

Every level evaluates all five; **none may be skipped.** Level 1 gives each vector one line, level
2 full depth, level 3 adversarial depth.

1. **Completeness** — does the code fulfil every requirement and milestone in the plan file?
2. **Vulnerabilities and security hazards** — authentication bypasses, injection flaws, data
   leaks.
3. **Deployment hazards** — missing environment variables, conflicting dependency versions,
   database migration risks. For a cross-repo change, also: **is the deployment ordering the plan
   stated actually safe**, and is either repo deployable alone without breaking the other?
4. **Pipeline hazards** — will this break CI/CD? Are build times impacted? Are tests missing or
   brittle?
5. **Efficiency** — algorithmic complexity (Big O), redundant queries (N+1), memory leaks, slow
   response times.

**Browser checks.** Any browser or E2E verification here runs through Playwright: the
`browser-runner` (see `kevin/SKILL.md` §1) or the repo's own Playwright suite. Chrome MCPs
(claude-in-chrome, chrome-devtools) are last resort only, under kevin §1's two conditions. When
grading test effectiveness, flag UI behaviour in the plan that has no Playwright coverage.

## 6 — Stack-specific checklist

Apply the checklist for the **detected stack only**. **Read `test-feature/stack-checklists.md` (next
to this file) and use only the matching section** (.NET, JS/TS/Node, Python, JVM, Go, Ruby/PHP, Rust).
If the stack is not listed there, apply the five mandatory vectors and say plainly that no
stack-specific checklist was available — do not transplant one stack's idioms onto another.

---

**Explain *why* a finding is wrong, not just how to fix it.** Never hand over a refactored block
with no reasoning. If the code is clean, say so — do not invent issues.

## 7 — Correctness pass

Apply `code-review`'s correctness dimension to the same diff yourself, inline, in this session:
bugs the diff introduces. De-duplicate against findings you already made in §4–§6 before
reporting. Reuse and simplification opportunities belong to `/simplify`, not this report.

## 8 — Output

Write `.claude/reports/TEST_REPORT_<Name>.md`:

```markdown
# Test Report — <Name>
Plan: <path, or "none — sourced from map files (<paths>)" per §0>   Optimism: <n>   Generated: <ISO date>

## Verdict
<one line: ship / fix first / do not ship, plus a one-line summary of what passed>

## Warnings
## Critical Failures

## Coverage
<per repo: overall %, per-file buckets, uncovered lines, with the command output as evidence>

## End-to-end trace
<per traced path: entry → layers → persistence → response; trigger, evidence, root cause and originating layer for each defect; anything unexplained or unverified>

## Cross-repo contract
<only when the change spans repos: is each side of every changed contract updated?>

## Correction Plan
1. [repo] <fix — file, what, why>
2. ...
```

The **Correction Plan** must be a numbered list of fixes, one per manifest group, each phrased so
`/execute-plan` can take it directly as a task. **Each item names its repo**, matching the plan's
manifest. Vague entries like "improve error handling" are useless there — name
the repo, the file, the change, and the reason.

For a cross-repo feature the report goes to `<container>/.claude/reports/TEST_REPORT_<Name>.md`.

## Common mistakes

- Editing source, spawning a subagent, or invoking `/code-review`. This skill writes one file and
  runs everything in the session.
- Quoting a coverage number without the command output that produced it, or reporting "tests pass"
  when the build actually failed.
- Asking for more tests to lift coverage, or flagging redundant tests as Critical. Redundancy is a
  Warning with a merge suggestion.
- Skipping a mandatory vector because the optimism level is low (scale intensity, never skip), or
  grading a High-complexity plan at optimism 3 under a model below the required tier.
- Applying the wrong stack's checklist, or declaring a cross-repo change clean because each repo
  passed its own tests. Check the contract.
- Reporting a defect from the symptom, naming a root cause the §2b experiments did not confirm,
  adding debug code to the repo, or judging architecture from directory names over `CLAUDE.md`.
- A Correction Plan `/execute-plan` cannot take as tasks, or one that omits the repo per item.

## Next step

If the Correction Plan is non-empty, `/execute-plan` consumes it. If it is empty and the verdict
is ship, `/cleanup-crew` prepares the pull request (`/execute-plan` already ran it per approved
milestone; this is the final pass). Name the relevant one; do not invoke it.

## Task handoff

After every task follow `~/.claude/skills/_shared/pipeline-contract.md` -> "Task handoff and context hygiene": write the optimised handoff, say `run /clear`, remind about auto-compact until confirmed, and keep planned tasks small and outlined.
