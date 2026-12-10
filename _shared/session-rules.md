# Session rules — advisor waiver and test automation

Two standing rules every skill defers to. Skills link here instead of restating them.

## 1. Advisor waives model switching

**Detect:** the advisor is *enabled* when an `advisor` tool is callable in this session (it appears
in the tool list and the system prompt has an "Advisor Tool" section). Detect it from that, never
from memory, a handoff or a plan.

**When enabled, no skill asks the user to switch models.** Every model-floor gate (`plan-feature` §1
feature-level, `execute-plan` task score 8-10, `kevin` §0b, `test-feature` §0b, `map-codebase` §0,
`pigeon` §2 step 1a and persona 2's Opus escalation) is satisfied without a `/model` ask, a hard
stop or a waiver phrase. Instead:

1. Still run the `modelForGate` lookup, so the required tier is known and recorded.
2. If the session is below that tier, call `advisor` at the point the gate would have fired (once per
   gate, before the substantive work, after orientation) and give its advice serious weight.
3. Note in the artifact's header: `model gate: advisor active (session <model>, tier <required>)`.
   This is not "designed below the required tier" and needs no apology line.

**Exception — the cybersecurity persona.** `pigeon` persona 8 (`cybersecurity-expert`) keeps its
Opus 5.5 gate even when the advisor is enabled: below Opus, hard stop and ask the user to
`/model` (or type the waiver phrase). Nothing else is exempt from the waiver, and nothing else keeps
asking.

**When the advisor is not enabled,** every gate works exactly as written in its own skill.

## 2. Test automation first

Every skill that tests, verifies or grades behaviour uses a test-automation framework at every
point where one can do the job. Static reading is not a substitute when automation can run.

**Order of preference per stack:**

| Surface | Use |
|---|---|
| Browser / UI / E2E | Playwright: the repo's own (`@playwright/test`, Microsoft.Playwright for .NET, `playwright` for Python/Java), else `~/.claude/skills/browser-runner/runner.mjs` |
| API / service | The repo's own integration-test framework (xUnit/WebApplicationFactory, supertest, pytest + httpx, REST Assured), else a Playwright `request` context |
| Unit / logic | The repo's own runner (`dotnet test`, jest/vitest, pytest, `go test`, `cargo test`...) |
| Mobile / desktop | The stack's own automation (Flutter `integration_test`, Maestro, Appium, WinAppDriver, Godot headless) |
| Accessibility | `@axe-core/playwright` inside the Playwright run |

Extend the repo's existing setup before adding a new one. A new automated test is preferred over a
manual check; a manual check is never silently chosen.

**When automation is not possible** (no framework fits, the runner cannot install or start, the
target needs a real logged-in browser or hardware, the environment lacks the tooling): stop that
check and ask the user with `AskUserQuestion`. The ask must state (a) what could not be automated,
(b) why, with the failing command or missing prerequisite, and (c) the alternative methods on
offer, each with its cost, for example:

- install the missing tool (name it)
- Chrome DevTools MCP or Claude in Chrome against the live app (last resort, per `kevin` §1)
- the user performs listed steps and reports the result
- static review of the diff, labelled as such

Wait for the choice. Record it in the report: `automation: <method>` per check, and
`not automated: <check> — <reason> — user chose <alternative>` for each exception. Never claim a
check passed that was not actually run.
