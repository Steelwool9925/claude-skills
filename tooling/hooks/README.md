# hooks

Claude Code hooks that turn rules the skills only state in prose into checks that always run. Plain
Node, no dependencies. Every script fails open: bad input or an internal error exits 0 with no
output, so a buggy hook can never lock you out of the tool that would fix it.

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
| 4 | `ignore-guard` | PreToolUse file tools + Bash | **Ask** when a path matches the global ignore list or the project's `.claudeignore`. Also asks for other secret stores by name (ssh keys, `.npmrc`/`.netrc`/`.pgpass`, `*.p12`/`*.jks`/`*.keystore`, `*.tfvars`/`*.tfstate`, `secrets.*`, `local.settings.json`, service-account JSON, `.docker/config.json`…); it never opens a file. Complements `verify-command.sh`, which hard-blocks raw credential paths. |
| 5 | `handoff-ledger` | Pre/Post/Stop | **Deny** any non-append edit to `.claude/handoff/LEDGER.md`. After a handoff write, hands the model the exact row (real local time). At Stop, blocks once if no row followed. |
| 6 | `ceiling-guard` | PostToolUse | After a `*.ledger.md` write, sums `STAT` tokens since the last `APPROVED` line and warns when within one task of the 350k milestone ceiling, or past it. |
| 8 | `skills-repo-check` | PostToolUse | Only inside this repo: SKILL.md frontmatter lint; runs `tooling` or `map-codebase` tests after edits there and reports failures only. |
| 9 | `skill-scope` | UserPromptSubmit, PreToolUse, SessionStart | While `/plan-feature`, `/test-feature` or `/kevin` is active: **deny** writes outside the plan / report, and kevin reading source. Orchestrators (`pigeon`, `execute-plan`, `roadmap-loop`, `haiku-split`) are exempt. Type `skill-scope off` to release it. |
| 10 | `map-hooks` | PostToolUse | After editing `.claude/maps/*.md`, runs `map.mjs verify` and reports Interactions-format, one-sided link and drift findings. |
| 11 | `map-hooks` | PreToolUse artifact publish | **Deny** publishing `links.json` or any non-`.md` file from `.claude/maps/`. |
| 12 | `map-hooks` | PreToolUse `git commit` | Injects `verify` warnings. Never blocks. |
| 13 | `map-hooks` | SessionStart | Short note: links.json current or stale, top feature paths. |
| 14 | `map-hooks` | with #12 | Regenerates a stale `links.json` (`map.mjs links --write`; gitignored). |
| 15 | `handoff-required` | Stop, UserPromptSubmit, PostToolUse, SessionStart | **Block** Stop, ONLY once the ~200k context threshold was hit (and not waived), until the project's `.claude/handoff/` handoff is valid. Below the threshold nothing is blocked, whether or not work was done: newer than the last edit (or session start, even if read-only), has a heading per required section (`hooks.config.json` → `handoff.sections`), and `LEDGER.md` has a row for it written after it. **Deny** `/clear` while invalid (once there has been work, and only after the threshold; below it `/clear` is free). **Manual trigger:** type `/handoff` (skill `handoff/`) at any time; the hook sees it on UserPromptSubmit and arms a one-shot block (same Haiku flow, no "Run /clear." line, `/clear` stays free) that disarms once the handoff is valid. Below the threshold Stop prints one hint per session saying so. Escape (user only): `CLAUDE_HANDOFF_SKIP=1` or `"enforce": false`. Failsafe: stops blocking after `maxBlocks` (8) consecutive blocks in a turn. Never targets `~/.claude/handoff`. ONLY a Haiku subagent writes the handoff and ledger row (the main session is never allowed to): a PreToolUse **deny** blocks any write to `.claude/handoff/` from the main session (the payload has no `agent_id`; subagent calls do), even when the session model is Haiku. If the Agent call is denied or fails, Claude tells the user to switch to Haiku (`/model haiku`) and set `handoff.mainWrite` to `true` in `hooks.config.json` (or `CLAUDE_HANDOFF_MAIN_WRITE=1`), then switch back and set it to `false`. While any subagent is running (tracked by SubagentStart/SubagentStop), Stop stays silent instead of blocking, so there is no block spam; its completion wakes the model and the next Stop re-validates. The trigger and "Run /clear" both come from the ~200k context threshold (`thresholdHit` reads the threshold hook's flag, keyed by SESSION id so a shell `cd` cannot lose it; a waived session gets none): the Haiku subagent is told NOT to mention `/clear`; the first Stop after the handoff turns valid blocks ONCE with the exact line for the main session to say (`Run /clear.`). The one-shot flag (`clearAnnounced`, re-armed if the handoff goes stale again) plus the `stop_hook_active` guard stop it looping; a manual `/handoff` never gets it. (A Stop `systemMessage` is not reliably displayed, and an instruction given before the writer ran is forgotten by the time it finishes, so the hook forces the line at the moment it applies.) The deny ignores handoff-folder text inside `-m` messages and heredoc bodies and only fires when one simple command both mutates and names the folder. A subagent not stopped within `handoff.agentWaitMs` (5 min) is ignored. Needs `install.mjs` re-run (new PreToolUse, SubagentStart and SubagentStop entries). |

Handoff injection at session start is already done by `~/.claude/hooks/context-resume.js`, so it is
not duplicated here.

## Limits

- #15 treats Write/Edit tools and a heuristic set of mutating shell commands as work; it demands a handoff only after the threshold flag is set (or a typed `/handoff`), so a session that ends below 200k is never asked for one. Whether Claude Code delivers a skill's slash prompt to UserPromptSubmit is unverified: if it does not, `/handoff` still runs the skill (a Haiku subagent writes the handoff) but nothing enforces it. The `/clear` gate only works if the built-in command reaches UserPromptSubmit (unverified). The context threshold (200k, kept below Claude Code's auto-compact point of ~241k-271k) is what sets that flag, via `~/.claude/hooks/context-threshold-check.js`; if auto-compact fires first, no handoff is demanded.
- Shell writes (`echo >`, `sed -i`) bypass #5 and #9; only the Write/Edit/MultiEdit tools are seen.
- #9 infers the active skill from slash prompts and the Skill tool. A stale marker expires after 12h.
- #6 assumes the ceiling is per milestone, closed by an `APPROVED` ledger line.
- Hook scripts in `~/.claude/skills/tooling/hooks/` are a copy; re-run `install.mjs` after changing them.
