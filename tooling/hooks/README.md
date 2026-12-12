# hooks

Claude Code hooks that turn rules the skills only state in prose into checks that always run. Plain
Node, no dependencies. Every script fails open: bad input or an internal error exits 0 with no
output, so a buggy hook can never lock you out of the tool that would fix it. Two narrow exceptions fail
**closed** because a leak is worse than a block: #4 for reads of ignored files, and #16 for writes inside
its three folders (see "Redacted reads").

```bash
node tooling/hooks/install.mjs             # copy to ~/.claude/skills/tooling/hooks + register (idempotent, backs up settings.json)
node tooling/hooks/install.mjs --check     # verify registration and files
node tooling/hooks/install.mjs --uninstall # remove only our entries
node tooling/run-tests.mjs                 # includes the hook tests
```

Hooks load at session start. If they do not fire, check `allowManagedHooksOnly` in settings.json.

| # | Script | Event | Behaviour |
|---|---|---|---|
| 1 | `git-guard` | PreToolUse Bash/PowerShell | **Deny** force-push (`-f`, `--force*`, `+refspec`), `--all`, `--mirror`, `--no-verify`, and any push landing on a protected branch (see `hooks.config.json`; exact names plus a first path segment like `qa-windows` or `prod-hotfix`; `feat/prod-fix` and `product-page` are fine). A bare `git push` is judged by the current branch. |
| 2 | `git-guard` | same | **Ask** for every other `git commit` / `git push`, including the tooling CLI's `commit-composer.runCommit` / `.pushBranch`. |
| 3 | `agent-guard` | PreToolUse Agent/Task/Workflow | **Ask**. Subagents are ad hoc only; a hook cannot tell the user's request from a skill dispatching. |
| 4 | `ignore-guard` | PreToolUse file tools + Bash | **Read** of an ignored file is **redirected to a masked copy** (`allow` + `updatedInput`; see "Redacted reads" below). **Bash** read verbs (`cat`, `type`, `Get-Content`, `grep`, `head`, `sed`, `cp`, `< file`, also inside `bash -c`) on an ignored path are **denied** with a pointer to `redactor.read`. **Ask** for every other use, for Edit/Write/Grep, and when a path matches the global ignore list or the project's `.claudeignore` but the file does not exist. Also asks for other secret stores by name (ssh keys, `.npmrc`/`.netrc`/`.pgpass`, `*.p12`/`*.jks`/`*.keystore`, `*.tfvars`/`*.tfstate`, `secrets.*`, `local.settings.json`, service-account JSON, `.docker/config.json`…); it never opens a file. Complements `verify-command.sh`, which hard-blocks raw credential paths. |
| 5 | `handoff-ledger` | Pre/Post/Stop | **Deny** any non-append edit to `.claude/handoff/LEDGER.md`. After a handoff write, hands the model the exact row (real local time). At Stop, blocks once if no row followed. |
| 6 | `ceiling-guard` | PostToolUse | After a `*.ledger.md` write, sums `STAT` tokens since the last `APPROVED` line and warns when within one task of the 350k milestone ceiling, or past it. |
| 8 | `skills-repo-check` | PostToolUse | Only inside this repo: SKILL.md frontmatter lint; runs `tooling` or `map-codebase` tests after edits there and reports failures only. |
| 9 | `skill-scope` | UserPromptSubmit, PreToolUse, SessionStart | While `/plan-feature`, `/test-feature` or `/kevin` is active: **deny** writes outside the plan / report, and kevin reading source. Orchestrators (`pigeon`, `execute-plan`, `roadmap-loop`, `haiku-split`) are exempt. Type `skill-scope off` to release it. |
| 10 | `map-hooks` | PostToolUse | After editing `.claude/maps/*.md`, runs `map.mjs verify` and reports Interactions-format, one-sided link and drift findings. |
| 11 | `map-hooks` | PreToolUse artifact publish | **Deny** publishing `links.json` or any non-`.md` file from `.claude/maps/`. |
| 12 | `map-hooks` | PreToolUse `git commit` | Injects `verify` warnings. Never blocks. |
| 13 | `map-hooks` | SessionStart | Short note: links.json current or stale, top feature paths. |
| 14 | `map-hooks` | with #12 | Regenerates a stale `links.json` (`map.mjs links --write`; gitignored). |
| 15 | `handoff-required` | Stop, UserPromptSubmit, PostToolUse, SessionStart | **Block** Stop, ONLY once the ~200k context threshold was hit (and not waived), until the project's `.claude/handoff/` handoff is valid. Below the threshold nothing is blocked, whether or not work was done: valid = newer than the last edit (or session start, even if read-only), has a heading per required section (`hooks.config.json` → `handoff.sections`), and `LEDGER.md` has a row for it written after it. **Deny** `/clear` while invalid (once there has been work, and only after the threshold; below it `/clear` is free). **Manual trigger:** type `/handoff` (skill `handoff/`) at any time; the hook sees it on UserPromptSubmit and arms a one-shot block (the main session writes the handoff, no model switch, no "Run /clear." line, `/clear` stays free) that disarms once the handoff is valid. Below the threshold Stop prints one hint per session saying so. Escape (user only): `CLAUDE_HANDOFF_SKIP=1` or `"enforce": false`. Failsafe: stops blocking after `maxBlocks` (8) consecutive blocks in a turn. Never targets `~/.claude/handoff`. **The main session writes the handoff and the ledger row itself** (there is no subagent and no write deny). **Model switch** (`handoff.switchModel`, gate `thresholdTokens + headroomTokens <= haikuWindowTokens`; missing, disabled or malformed config means no switch and the write happens on the current model): the first Stop at the threshold blocks ONCE with the exact line `Handoff: switching model.` (`switchAnnounced`, reset only by a fresh SessionStart, never by compact/resume); after that Stop stays silent (`switchPending`) until the next user prompt, which is the daemon's injected `Write the handoff now.`; the `claude-monitor` daemon, on seeing the line, saves the session's model, injects `/model haiku`, then the prompt. When the handoff turns valid the hook announces `Run /clear.` once (`clearAnnounced`); the daemon injects `/clear`, restores the saved model with `/model <id>` (`/clear` keeps the model and `/model` persists as the default), then the read-handoff line. Without the daemon nobody sends the prompt, so the session simply waits for the user's next message, whose UserPromptSubmit carries the full handoff instruction. The trigger and "Run /clear" both come from the ~200k context threshold (`thresholdHit` reads the threshold hook's flag, keyed by SESSION id so a shell `cd` cannot lose it; a waived session gets none). The one-shot flags plus the `stop_hook_active` guard stop it looping; a manual `/handoff` never gets either line. (A Stop `systemMessage` is not reliably displayed, so the hook forces each line at the moment it applies.) Needs `install.mjs` re-run: it drops the old PreToolUse, SubagentStart and SubagentStop entries. Design and spike results: `claude-monitor/docs/superpowers/specs/2026-12-10-claude-monitor-model-switch-design.md` (section 10 wins). |
| 16 | `secret-write-guard` | PreToolUse Write/Edit/MultiEdit/NotebookEdit | Only for paths under `.claude/handoff/`, `.claude/plans/` and `.claude/reports/`: **deny** a write whose new text holds a high-confidence secret (AWS/GitHub/Slack/Google/Stripe/`sk-` keys, JWT, private-key block, URL credentials); **ask** on a weak match (secret-looking key with a single-token value). The reason names line numbers and labels, never values, and says to use `[REDACTED]`. Fails **closed** inside its scope (missing scanner or scan error is a deny). Escape (user only): `CLAUDE_SECRETGUARD_SKIP=1`. Needs `install.mjs` re-run (new PreToolUse entry). |
| 17 | `loop-guard` | UserPromptSubmit, PostToolUse and PostToolUseFailure (Write/Edit/MultiEdit/NotebookEdit/Bash/PowerShell), Stop | **Redirect only, never blocks.** Folds each tool call of a turn (one `prompt_id`) into a small per-session state and adds ONE `additionalContext` nudge when the turn is going in circles: edit **churn** (`churnEdits` edits to one file), failure **noise** (`noiseCount` failed calls) and **repetition** (`repeatCount` of the same normalised failure) all present together, or the turn's output tokens pass the project's envelope (`backstopFactor` x the `envelopePercentile` of past turns) while at least one signal is present (never on tokens alone). Silent below `minToolCalls` (8) calls and once the ~200k handoff threshold is hit (so it never competes with #15). Error text is stored only as a short hash and the nudge carries counts, not content. At Stop it records the turn's output tokens as an envelope sample and seeds the envelope from past transcripts, one `seedBudgetBytes` slice per Stop. The envelope lives in the git-excluded `<project>/.claude/learned/loop-envelope.json`. Config: `hooks.config.json` → `loopGuard` (`enabled: false` turns it off). Rules in `tooling/lib/loop-guard.mjs`; without that file beside the hook it is a no-op. Needs `install.mjs` re-run. |
| 18 | `repo-facts` | SessionStart (`startup`, `clear`), PostToolUse and PostToolUseFailure (Bash/PowerShell) | **Propose-only.** SessionStart injects the project's promoted facts from the committed `.claude/facts.md` (at most `maxFacts` 4 / about `maxChars` 600 characters); `resume` and `compact` are skipped. After shell commands it learns two kinds of candidate: **fix** (a command fails, then the same program with different arguments succeeds in the same turn, within `windowCommands` 5 commands) and **verified** (a build/test/run command that succeeds across sessions). Candidates are only STAGED in the git-excluded `.claude/learned/facts-candidates.json`; this hook never writes `facts.md`. Only the user-run `repo-facts.promote` does, after the candidate has been seen in `minSessions` (3) sessions, and it refuses one that is not ready or carries a secret. A command that trips the secret scan (the shared scanner plus a command-line check for secret-named env prefixes, `--password`-style arguments and bearer tokens; both heuristic) is dropped before anything is stored. Unused candidates decay after `decaySessions` (10) sessions. No-op outside a git repo. Config: `hooks.config.json` → `facts`. Rules in `tooling/lib/repo-facts.mjs`. Needs `install.mjs` re-run. |

Handoff injection at session start is already done by `~/.claude/hooks/context-resume.js`, so it is
not duplicated here.

## Redacted reads

Files on the global ignore list (`.env*`, `appsettings.*`, `credentials*`, `.aws/`, kubeconfig, `*.pem`, `*.key` …) can be read
**masked**, never raw. Detection is by key name (`password`, `secret`, `token`, `api key`, `connection string`, `client-key-data` …) plus
value patterns (AWS, GitHub, Slack, Google, Stripe and `sk-` keys, JWTs, private-key blocks, URL credentials, `Password=` in
connection strings). Placeholders such as `${VAR}` or `<token>` stay visible. Keys, structure and line numbers are kept.

- **Read tool:** #4 reads the file itself, writes a masked copy to `<os tmp>/claude-redacted/<session>/r-<hash>.txt` and rewrites the call to
  that copy (`allow` + `updatedInput`; `offset`/`limit` kept). Claude is told it is a redacted copy and which lines were masked. Copies older
  than 1 hour are swept on the next redirect. The copy's name matches no ignore pattern and lives outside the project, so it cannot be committed.
- **Shell:** read verbs on an ignored path are denied. Use `node ~/.claude/skills/tooling/cli.mjs redactor.read '["<path>"]'` (an exact
  `node …/tooling/cli.mjs redactor.<fn>` segment is exempt; chained commands are checked one by one). `redactor.scan` lists findings.
- **Fail closed:** a binary or unsupported store (`.pfx`, `.p12`, `.jks`, `.keystore`, `.kdbx`, `.ppk`), a file over 1 MB, a `.pem`/`.key` without
  PEM markers, a missing redactor or any redaction error is a **deny** whose reason never contains a value.
- **Writes** (#16) keep secrets out of handoffs, ledgers, plans and reports.

Suggested wording for `~/.claude/CLAUDE.md` (the user edits it; this repo cannot): "Ignored files may be read only through the secrets
redactor: the Read tool is redirected to a masked copy, or run `node ~/.claude/skills/tooling/cli.mjs redactor.read '["<path>"]'`.
Masked output may be used; the original files stay off limits, and never copy a secret value into any file or message."

## Design rules for #17 and #18

These two hooks come from the token-economizer integration and follow the same rules, which any change must keep:

- **Fail open.** Any error, missing file or bad input exits 0 with no output. The installed copy needs `../lib/` beside it; without it each hook is a silent no-op, so check `~/.claude/skills/tooling/lib/loop-guard.mjs` and `repo-facts.mjs` exist after installing.
- **No network and no model calls**, in the hooks and in the libs. Rules only.
- **Redirect only.** #17 adds context; it never denies, blocks Stop or edits a tool call. #18 only adds context at SessionStart.
- **Project-local state.** Everything learned lives under `<project>/.claude/learned/` (git-excluded) or the per-session hook state dir (`<os tmp>/claude-skill-hooks`); nothing is written to `~/.claude`.
- **Propose-only learning.** Hooks stage candidates; only the user-run `repo-facts.promote` writes `.claude/facts.md`.
- **Secrets never stored.** Error text is a hash; command text is secret-scanned first and a flagged command is dropped.
- **Event echo.** Output is built with `eventContext(input.hook_event_name, ...)` so the `hookEventName` always matches the event that fired.
- **Bounded work.** Transcripts are read incrementally by byte offset and capped (`maxReadBytes` 1 MB per live read, `turnReadBudgetBytes`, `seedBudgetBytes`), envelope samples are capped at `maxSamples`, so each hook stays far inside its timeout.

## Limits

- #15 treats Write/Edit tools and a heuristic set of mutating shell commands as work; it demands a handoff only after the threshold flag is set (or a typed `/handoff`), so a session that ends below 200k is never asked for one. Whether Claude Code delivers a skill's slash prompt to UserPromptSubmit is unverified: if it does not, `/handoff` still runs the skill (the main session writes the handoff) but nothing enforces it. The `/clear` gate only works if the built-in command reaches UserPromptSubmit (unverified). The context threshold (200k, kept below Claude Code's auto-compact point of ~241k-271k) is what sets that flag, via `~/.claude/hooks/context-threshold-check.js`; if auto-compact fires first, no handoff is demanded.
- Shell writes (`echo >`, `sed -i`) bypass #5, #9 and #16 (heredocs and redirects into the three folders are not scanned); only the Write/Edit/MultiEdit/NotebookEdit tools are seen.
- Hooks cannot rewrite built-in tool output or the transcript, so redaction works by controlling what is read and written, not by scrubbing what was already shown.
- The older `~/.claude/hooks/verify-command.sh` hard-denies raw credential paths; a deny from any hook beats #4's redirect, so those paths stay blocked. What it matches is unconfirmed (that file is itself on the ignore list).
- Redaction is heuristic (key names and known formats): a secret under an innocuous key name in free text can survive. Treat a masked copy as safer, not as proof of no secrets.
- #17's defaults (`minToolCalls`, `churnEdits`, `noiseCount`, `repeatCount`, `backstopFactor`) are our own initial values, not tuned on outcome data; adjust them in `hooks.config.json`. The envelope uses the plain 90th percentile of past turns (real history on this repo gave a limit near 11.5k output tokens from 200 samples) and falls back to `defaultEnvelopeTokens` below `minSamples`. A single live read over `maxReadBytes` of one very long turn undercounts it, which only makes the backstop quieter.
- #17 and #18 rely on the `prompt_id` and `PostToolUseFailure` payload fields Claude Code sends; if a future version drops them the hooks degrade to silence, not to errors.- #18's secret check is heuristic and errs toward dropping: a harmless command with a secret-looking argument (for example `--token-count 5`) is never learned. A secret passed in a form no rule recognises can still be staged in the git-excluded candidates file; the user sees the exact text at `promote` time and must reject it.
- #9 infers the active skill from slash prompts and the Skill tool. A stale marker expires after 12h.
- #6 assumes the ceiling is per milestone, closed by an `APPROVED` ledger line.
- Hook scripts in `~/.claude/skills/tooling/hooks/` are a copy; re-run `install.mjs` after changing them, and after every pull that touches `tooling/hooks/`. Run it from the checkout with the newest hook files (it copies the whole folder, so an older branch overwrites newer files). The full post-pull checklist (daemon rebuild, skills, the user-level threshold hook) is in `claude-monitor/README.md`, "Update after pulling new changes".
