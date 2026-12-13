# claude-monitor
Generated: 2026-12-13 (5968f5d)

## Structure
- `claude-monitor/README.md` — layout, build/test, hook install and the update-after-pull steps (authoritative for this domain)
- `claude-monitor/ClaudeMonitor.sln` — solution: daemon, core, inject helper, tests, spike tool
- `claude-monitor/src/ClaudeMonitor/Program.cs` — daemon entry: single-instance guard, poll loop over the selected session
- `claude-monitor/src/ClaudeMonitor/Options.cs` — command-line options (data dir, live, quiet time, confirm timeout, inject path)
- `claude-monitor/src/ClaudeMonitor/ProcessInjector.cs` — runs `inject.exe` to send text (and Enter) to a session's console
- `claude-monitor/src/ClaudeMonitor.Inject/Program.cs` — the short-lived `inject.exe` helper: attaches to the Claude console and writes input via Win32 calls
- `claude-monitor/src/ClaudeMonitor.Core/Detector.cs` — decides whether the latest assistant message asks for `/clear`, ignoring harness-written entries
- `claude-monitor/src/ClaudeMonitor.Core/ClearPrompt.cs` — the text rules that recognise a `/clear` request in a closing message
- `claude-monitor/src/ClaudeMonitor.Core/HandoffResolver.cs` — finds the handoff file to read; only files in a `.claude/handoff` folder may be named; with no path named, falls back to the newest `.md` in `<cwd>/.claude/handoff` or `~/.claude/handoff/<project-slug>[--suffix].md`
- `claude-monitor/src/ClaudeMonitor.Core/Orchestrator.cs` — act on a detection once: rate-limit, confirm, send `/clear`, then the read-handoff line
- `claude-monitor/src/ClaudeMonitor.Core/SwitchPrompt.cs` — recognises the hook's `Handoff: switching model.` line (strict: short message, ends on that line)
- `claude-monitor/src/ClaudeMonitor.Core/ModelSwitchStore.cs` — `model-switch.json`: the model saved before the Haiku switch, keyed by Claude pid, 30 minute TTL
- `claude-monitor/src/ClaudeMonitor.Core/TranscriptProbe.cs` — `HasTextSince(path, offset, text)`: did a typed line reach the transcript (JSON-escaped, relaxed encoder so quotes match); the daemon passes it to the orchestrator to confirm the write prompt landed
- `claude-monitor/src/ClaudeMonitor.Core/RateLimiter.cs` — cooldown and per-window cap per session
- `claude-monitor/src/ClaudeMonitor.Core/ActedStore.cs` — persisted set of message uuids already acted on
- `claude-monitor/src/ClaudeMonitor.Core/DecisionLog.cs` — append-only log of each decision and its reason
- `claude-monitor/src/ClaudeMonitor.Core/SessionRegistry.cs` — loads registered live sessions from the sessions folder
- `claude-monitor/src/ClaudeMonitor.Core/SessionSelector.cs` — picks the single session to watch (the most recently registered)
- `claude-monitor/src/ClaudeMonitor.Core/SessionInfo.cs` — session record
- `claude-monitor/src/ClaudeMonitor.Core/SessionTail.cs` — reads newly completed transcript lines
- `claude-monitor/src/ClaudeMonitor.Core/TranscriptParser.cs` — parses one transcript JSONL line
- `claude-monitor/src/ClaudeMonitor.Core/TranscriptEntry.cs` — parsed entry record
- `claude-monitor/src/ClaudeMonitor.Core/SingleInstance.cs` — named-semaphore guard: one daemon per data dir
- `claude-monitor/hook/register.js` — SessionStart hook: finds the Claude process and writes the session registration
- `claude-monitor/hook/install-hook.js` — adds or removes the SessionStart entry in a settings file (timestamped backup first)
- `claude-monitor/hook/register.test.js`, `claude-monitor/hook/install-hook.test.js` — hook tests (`node:test`)
- `claude-monitor/tests/ClaudeMonitor.Core.Tests/ClearPromptTests.cs`, `claude-monitor/tests/ClaudeMonitor.Core.Tests/DetectorTests.cs`, `claude-monitor/tests/ClaudeMonitor.Core.Tests/OrchestratorTests.cs`, `claude-monitor/tests/ClaudeMonitor.Core.Tests/HandoffResolverTests.cs`, `claude-monitor/tests/ClaudeMonitor.Core.Tests/SessionRegistryTests.cs`, `claude-monitor/tests/ClaudeMonitor.Core.Tests/SessionSelectorTests.cs`, `claude-monitor/tests/ClaudeMonitor.Core.Tests/SessionTailTests.cs`, `claude-monitor/tests/ClaudeMonitor.Core.Tests/SingleInstanceTests.cs`, `claude-monitor/tests/ClaudeMonitor.Core.Tests/SafetyTests.cs`, `claude-monitor/tests/ClaudeMonitor.Core.Tests/BaselineTests.cs`, `claude-monitor/tests/ClaudeMonitor.Core.Tests/ModelSwitchTests.cs`, `claude-monitor/tests/ClaudeMonitor.Core.Tests/TranscriptProbeTests.cs`, `claude-monitor/tests/ClaudeMonitor.Core.Tests/TranscriptParserTests.cs`, `claude-monitor/tests/ClaudeMonitor.Core.Tests/Fx.cs` — xUnit tests and fixtures
- `claude-monitor/tools/spike/EchoConsole/Program.cs` — console-injection spike harness
- `claude-monitor/docs/spike-findings.md`, `claude-monitor/docs/superpowers/specs/2026-10-14-claude-monitor-design.md`, `claude-monitor/docs/superpowers/specs/2026-12-10-claude-monitor-model-switch-design.md`, `claude-monitor/docs/superpowers/plans/2026-10-14-claude-monitor.md` — spike results, design specs (the model-switch design's section 10 wins) and plan
- `claude-monitor/artifacts/` (folder, prose only) — committed prebuilt daemon and `inject.exe` binaries; a snapshot of build output, not source; rebuild from `src/` when source changes

## Flow: closing message to /clear
**Purpose** — when a Claude Code terminal session ends its turn telling the user to `/clear` and read a handoff, the daemon sends `/clear` and then a line telling the fresh session to read the handoff. Windows terminal CLI only.
**In / out** — in: a registration file per session in `%LOCALAPPDATA%\ClaudeMonitor\sessions` and the session's transcript JSONL; out: keystrokes into the session's console via `inject.exe`.
**Call order**
1. `claude-monitor/hook/register.js` — on SessionStart writes the session registration (session id, transcript path, Claude pid)
2. `claude-monitor/src/ClaudeMonitor/Program.cs` — polls `SessionRegistry`, `SessionSelector` and `SessionTail` for the watched session
3. `claude-monitor/src/ClaudeMonitor.Core/Detector.cs` — flags a closing message that requests `/clear` (via `ClearPrompt.cs`)
4. `claude-monitor/src/ClaudeMonitor.Core/Orchestrator.cs` — `HandleSwitchAsync` on the switch line (save model, `/model haiku`, `Write the handoff now.`, resend once if it never reaches the transcript); `HandleAsync` on `Run /clear.` (log if the switch did not take, `/clear`, restore `/model <id>`, read-handoff line). Both check `ActedStore`, `RateLimiter` and the PAUSE file, resolves the handoff path with `HandoffResolver.cs`, logs to `DecisionLog.cs`
5. `claude-monitor/src/ClaudeMonitor/ProcessInjector.cs` — launches `claude-monitor/src/ClaudeMonitor.Inject/Program.cs` as `inject.exe` to type `/clear`, then the read line
**Side effects**
- fs: writes `acted.txt`, `decisions.jsonl` and session files under the data dir (default under `%LOCALAPPDATA%\ClaudeMonitor`)
- process: spawns `inject.exe`, which writes to another process's console (Win32 console attach)
- fs: `claude-monitor/hook/install-hook.js` edits a Claude settings file (timestamped `.bak-` copy first)
- (no network, queue or db)
- Coupling to other domains is by convention, not import: it reads the transcript and the `/clear` closing line that the handoff hook flow (tooling-hooks) dictates, and the handoff file in `.claude/handoff/`.

## Interactions
- (none)

## Search hints
/clear detection rules -> `claude-monitor/src/ClaudeMonitor.Core/ClearPrompt.cs` (verified 2026-12-12; ~100 tokens to locate)
daemon entry -> `claude-monitor/src/ClaudeMonitor/Program.cs` (verified 2026-12-12; ~100 tokens to locate)
design and spike results -> `claude-monitor/docs/spike-findings.md` (verified 2026-12-12; ~100 tokens to locate)
