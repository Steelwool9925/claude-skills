# Claude Monitor — Model-Switch Handoff — Design

Date: 2026-12-10
Status: Draft, spike answered 2026-12-11 (section 10 supersedes earlier text where they differ)
Builds on: `2026-10-14-claude-monitor-design.md` (the existing `/clear` + read-handoff pipeline).
Also touches: `tooling/hooks/handoff-required.mjs` (hook #15) and `tooling/hooks/hooks.config.json`,
both outside this skill's own folder.

## 1. Intent and why

At the ~200k context threshold, `handoff-required.mjs` currently forces the handoff to be written
by a dispatched Haiku subagent (the main session may not write it itself — a `PreToolUse` gate
denies it). This costs a full subagent dispatch (its own context, its own briefing) for what is a
short, mechanical write.

Replace the subagent with a model switch: claude-monitor (the Windows daemon that already injects
`/clear` into the console) drives the whole sequence itself — save the session's current model,
switch it to Haiku, let the (now cheap) main session write the handoff in place, `/clear`, switch
the model back, then tell the fresh session to read the handoff. No subagent is dispatched.

## 2. Goals / non-goals / anti-goals

**Goals**
- Replace the Haiku-subagent handoff write with an in-place model switch, driven by claude-monitor.
- Keep today's `/clear` + read-handoff behavior for every case that doesn't involve this switch
  (kevin's own end-of-run `/clear`, manual `/handoff`) completely unchanged.
- Reuse the existing architecture (transcript-driven detection, one-shot announce flags, rate
  limiting, dry-run, decision log) rather than introducing a parallel mechanism.

**Non-goals**
- Changing how the ~200k threshold itself is detected (`context-threshold-check.js` — out of
  reach, globally ignored, not touched).
- Changing manual `/handoff` behavior (still written in whatever model the session is already on).
- A general "run any slash command via claude-monitor" facility — this is specific to the model
  switch and `/clear`.

**Anti-goals**
- A design that silently writes the handoff on the expensive model because the timing didn't work
  out (defeats the entire point).
- A design that can leave a session stuck on Haiku because the restore step was skipped or lost.

## 3. Constraints

- The threshold hook's `Stop` block is synchronous, inside the model's own turn, before any user
  input exists. claude-monitor can only act by typing into the real console, so it cannot react
  until that turn actually ends (idle, `end_turn`) — same constraint the existing `/clear`
  detection already lives with.
- `/model` and `/clear` are client-side slash commands. Neither reaches the model as an API call,
  so neither produces a new transcript turn or a new `Stop` event by itself. Only a real user-role
  prompt (typed or injected) does.
- `message.model` is present on every assistant transcript entry already (confirmed against a live
  transcript), so claude-monitor can read the session's current model straight from the transcript
  it already tails — no new side channel needed.

## 4. Approach (decided)

Two open questions from the brainstorming discussion, both settled:

1. **Detection:** a new one-shot exact phrase, announced by the hook and matched by claude-monitor —
   the same pattern already used for `Run /clear.` — not a second independent poll of the
   `.requested` flag file.
2. **State:** a small persisted state file (mirroring `ActedStore`'s style), not purely in-memory.

### 4.1 Sequence

```
1. Threshold hit, handoff not yet valid, switch not yet announced this run.
      -> hook blocks Stop ONCE: "Handoff: switching model." (exact line, nothing else)
2. Turn ends, idle.  claude-monitor detects the exact line.
      -> reads message.model from the last assistant entry  (e.g. "claude-sonnet-5-5")
      -> persists {pid, sessionId, model, ts} to the model-switch state file
      -> injects "/model haiku" + Enter
      -> injects "Write the handoff now." + Enter
3. Model is now Haiku. hook's existing Stop logic (minus the subagent instructions) retries
   until the handoff is valid, then announces "Run /clear." exactly as it does today.
4. claude-monitor's EXISTING /clear detection fires on that line (unchanged), injects /clear,
   waits for the new post-clear session to register (unchanged).
5. NEW: before injecting the read-handoff line, claude-monitor looks up the state file by the
   session's claude_pid. If an entry is found: injects "/model <saved model>" + Enter, logs it,
   deletes the entry.
6. Injects "Read <handoff> and follow its instructions." exactly as today.
```

Every session that never goes through step 1-2 (kevin's own `/clear`, manual `/handoff`) never
gets a state-file entry, so step 5 is a no-op lookup miss and behaves exactly as today.

## 5. Hook changes (`handoff-required.mjs`)

- **Remove**: the `PreToolUse` `mainWrite` gate and `mainWriteViolation()` — the main session may
  now write its own handoff. Remove the `SubagentStart`/`SubagentStop` agent-wait logic (it existed
  only to tolerate the dispatched handoff-writer subagent, which no longer exists). Remove the
  `handoff.mainWrite` and `handoff.agentWaitMs` keys from `hooks.config.json` and `Options`/schema
  references to them.
- **Add**: a `switchAnnounced` one-shot flag per session (same shape as the existing
  `clearAnnounced`), reset at the same points `clearAnnounced` is reset.
- **`Stop` handling, when `hit` and not `manual`:**
  - If the handoff is not yet valid AND `switchAnnounced` is false: set it true, reset the block
    counter, and block once with exactly `Handoff: switching model.` — nothing else, no write
    instructions yet. (If the handoff already happens to be valid at this point, skip straight to
    the existing "announce `Run /clear.`" branch — no need to switch models for a handoff that's
    already there.)
  - Otherwise: unchanged shape, but `message()` no longer talks about a subagent. It tells the
    model directly: "write and overwrite `<dir>/<name>` yourself, now" with the same required
    sections and the same ledger-row append step, as ITS OWN task.
- Everything else (`maxBlocks` failsafe, `UserPromptSubmit`'s `/clear`-while-invalid deny, the
  below-threshold hint, manual `/handoff`) is untouched.

## 6. claude-monitor changes

### 6.1 New detector for the switch phrase

A small sibling of `ClearPrompt`, e.g. `SwitchPrompt.Asks(text)`, checking (after stripping fences
and quotes, same as `ClearPrompt`) that the tail of the message is exactly `Handoff: switching
model.`. `Detector` gets a second evaluation path (or a `Kind` field on `Detection` telling the
caller which phrase matched) using the same end-of-turn / no-pending-tool-call / idle checks it
already has for `/clear`.

### 6.2 `TranscriptEntry` / `TranscriptParser`

Add a `Model` field (`string?`), populated from `message.model` on assistant entries. Needed to
capture the pre-switch model.

### 6.3 `ModelSwitchStore` (new, mirrors `ActedStore`)

A small JSON file (e.g. `%LOCALAPPDATA%\ClaudeMonitor\model-switch.json`), keyed by `claude_pid`,
storing `{ sessionId, model, ts }`. Atomic write (temp file + rename), same as `register.js`'s
`writeRecord` and the existing stores. Entries older than a TTL (propose 30 minutes) are ignored
and swept on load — if the daemon dies mid-sequence and the pid gets reused later, a stale entry
must not apply itself to an unrelated session.

### 6.4 `Orchestrator`

- New `HandleSwitchAsync(SessionInfo, Detection, ...)`, parallel to `HandleAsync`: same
  acted/paused/transcript-changed/rate-limit guards, then: read `Model` off the last assistant
  transcript entry, write it to `ModelSwitchStore`, inject `/model haiku` + Enter, delay
  (`PostModelSwitchDelay`, propose 1s, same role as `PostClearDelay`), inject `Write the handoff
  now.` + Enter.
- **Verifying the switch actually took effect:** `/model` produces no transcript entry of its own,
  so there's nothing to confirm *before* sending `Write the handoff now.` — screen-scraping the
  console to catch the CLI's local confirmation text is out of scope (the original design
  explicitly rejected the PTY/screen approach). Instead, verify *after the fact*: once the
  write-now turn completes, read `Model` off that new assistant entry (the same field used to
  capture the original model) and compare it against the expected Haiku model id. If it doesn't
  match, the switch silently didn't take effect — log it plainly in the decision log ("model
  switch did not take effect; handoff written on original model") but still proceed with the rest
  of the sequence (`/clear`, restore, read-handoff): the switch is a cost optimization, not a
  correctness requirement, so a failed switch should degrade to today's behavior (handoff gets
  written, just on the pricier model) rather than stall the pipeline. This mirrors the tolerance
  already specified for a failed restore in the next bullet.
- In the existing `HandleAsync`, after the fresh post-clear session is confirmed and before
  building the read-handoff line: look up `ModelSwitchStore` by `s.ClaudePid`. If present, inject
  `/model <model>` + Enter (log success/failure same as other injections, but don't abort the
  read-handoff step if it fails — log and continue), then delete the entry.
- **Rate limiting:** give the switch action its own key namespace in the shared `RateLimiter`
  (e.g. `"switch:" + pid` vs the existing bare `pid` for `/clear`), so the 60s cooldown on the
  switch step doesn't eat into the cooldown budget the very next `/clear` step needs a few seconds
  later. Each phase is still independently rate-limited against runaway repeats.

### 6.5 `Program.cs`

Wire the second detection path and `HandleSwitchAsync` into the existing poll loop, same shape as
the current single `Detector.Evaluate` / `orchestrator.HandleAsync` call.

## 7. Safety (additions to the existing section)

- **Abandon on user activity** applies to the switch action too (transcript-length check before
  acting, same as `HandleAsync` already does).
- **Stale switch state:** TTL-swept state file entries (above) bound the damage from a daemon
  restart mid-sequence; a session left on Haiku because the restore step was lost is a residual
  risk, same severity class as the existing "Claude can discuss `/clear` in ordinary conversation"
  risk. Visible in the decision log either way.
- **Model-restore failure:** logged, not fatal — the read-handoff step still happens so the fresh
  session isn't left stranded with no instructions; the user ends up on the wrong model, not stuck.

## 8. Spike (before building the model-switch half)

The existing spike answered this for `/clear`. One new question, same method (throwaway probe
against a real console):

- Does `/model haiku` (typed with an explicit, unambiguous argument) apply directly on Enter, the
  same way `/clear` does — or does it open an interactive picker that swallows Enter (the same risk
  flagged and ruled out for `/clear` in the original spike)? If it opens a picker: this design's
  injection step needs revisiting (e.g. extra key events to accept the first match) before anything
  else here is built.
- Does `/model` accept the raw model id captured from `message.model` (e.g. `claude-sonnet-5-5`),
  or only the short aliases (`sonnet`/`opus`/`haiku`) the CLI's own `/model haiku` uses? If only
  aliases are accepted, `ModelSwitchStore` must persist a canonical alias (and the capture step
  needs a model-id-to-alias mapping) instead of replaying the raw transcript value verbatim in the
  restore step.
- Does `/clear` carry the session's current `/model` setting forward into the new session, or does
  it reset to the client's configured default? This decides whether the restore step (injecting
  `/model <saved>` after `/clear`) is actually necessary in the common case, and whether doing it
  after `/clear` (rather than before) is the right order.

## 9. What's left to the builder

- Exact wording tolerances in `SwitchPrompt.Asks` (how much drift from the literal line to still
  accept — match `ClearPrompt`'s existing strictness/looseness balance).
- `PostModelSwitchDelay` default value (proposed 1s above, tune like the other timing constants).
- Whether `ModelSwitchStore`'s TTL (proposed 30 min) needs to be configurable via `Options`, or a
  constant is fine (the other stores use constants).
- Test coverage: hook-side unit tests for the new `switchAnnounced` one-shot and the trimmed
  `message()` (no subagent language); C#-side unit tests for `SwitchPrompt`, `ModelSwitchStore`,
  and the new `HandleSwitchAsync` path, plus an update to `Orchestrator`'s existing tests for the
  inserted model-restore step. No new end-to-end/integration infra beyond what the project already
  has (dummy echo console, then real `claude` in a scratch folder, per the original design's
  Testing section).

## 10. Amendments (2026-12-11: spike results and review)

These supersede earlier sections where they differ. Spike evidence is in `claude-monitor/docs/spike-findings.md` ("Model-switch spike").

**10.1 Spike answers (section 8 is closed).**
- `/model haiku` applies on Enter; no picker.
- `/model` takes the raw `message.model` value; store it verbatim, no alias mapping.
- `/clear` keeps the model, so the restore is required and goes after `/clear`.
- `/model` persists as the user's default for every new session. Between the switch and the restore, any new session starts on Haiku; a lost restore leaves the default on Haiku. A lost or expired restore must be logged loudly ("default model may still be haiku"), never swept silently.
- A prompt injected 2 s after `/model` was lost. Replace the fixed 1 s `PostModelSwitchDelay` (6.4) with: wait, inject "Write the handoff now.", confirm a new user entry appears in the transcript, retry once if not, then log and continue on the current model if still absent. Start at 5 s and tune.
- Haiku (`claude-haiku-5-5`) has a 250k window. At a ~200k threshold only ~50k is left for the write. Doubling the work window (e.g. 400k) cannot be carried by Haiku, so the work threshold must stay below Haiku's window minus write headroom.

**10.2 Hook state (replaces the "Add" and "Stop handling" bullets of section 5).**
- Add `switchPending` (set when the announce block fires). While it is set, Stop stays silent: after the announce block the model's reply ends the turn, and without this the next Stop would block with write instructions and the work model would write the handoff before the daemon can switch.
- `UserPromptSubmit` clears `switchPending` (the injected write-now prompt, or any user prompt if the daemon is absent, which degrades to writing on the current model). Optionally return the write instructions as context on that prompt.
- `switchAnnounced` resets only on a fresh `SessionStart` (not compact or resume), never on the invalid-handoff block path where `clearAnnounced` resets; otherwise every write block would re-announce.
- Tests: announce; the `stop_hook_active` Stop is silent; the `UserPromptSubmit` arrives; Stop blocks with the write instructions; handoff becomes valid; "Run /clear." is announced; the next Stop is allowed. Plus the daemon-absent path.

**10.3 Daemon.**
- Do the 6.4 model check inside the existing `HandleAsync`, before injecting `/clear`: the "Run /clear." entry is the write turn's last assistant entry.
- When capturing the original model, walk back to the last assistant entry whose `model` starts with `claude-` (skip any placeholder).

**10.4 Context-size config.** Add `handoff.switchModel` to `hooks.config.json`: `thresholdTokens` (200000), `haikuWindowTokens` (250000), `headroomTokens` (30000). OPEN DECISION: also use it as a gate (skip the switch and write on the current model when `thresholdTokens + headroomTokens > haikuWindowTokens`), or document only. The threshold hook itself is user-level and not editable here.

**10.5 Deploy order.** Restart the daemon on the new binaries first (it is backward-compatible with the old hook), then install the hooks. Hooks without the new daemon leave sessions waiting on the switch phrase.
