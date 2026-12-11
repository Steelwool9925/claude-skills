# tooling-hooks
Generated: 2026-12-10 (ec6b868)

## Structure
- `tooling/hooks/README.md` — hook table (#1-#15), install commands and limits (authoritative for hook behaviour)
- `tooling/hooks/lib.mjs` — shared plumbing: stdin parse, allow/deny/ask/context output, fail-open wrapper
- `tooling/hooks/hooks.config.json` — protected branches, handoff sections, `maxBlocks`, `switchModel`, `enforce`
- `tooling/hooks/install.mjs` — copies the hooks to `~/.claude/skills/tooling/hooks` and registers them in the user settings file (idempotent, backs up first)
- `tooling/hooks/git-guard.mjs` — #1 deny force-push / protected-branch push / `--no-verify`; #2 ask on every other commit and push
- `tooling/hooks/agent-guard.mjs` — #3 ask before Agent / Task / Workflow
- `tooling/hooks/ignore-guard.mjs` — #4 ask when a path matches the global ignore list, `.claudeignore` or a known secret-store name (by name only, never opens the file)
- `tooling/hooks/handoff-ledger.mjs` — #5 append-only guard on the handoff `LEDGER.md` and the exact row to write
- `tooling/hooks/ceiling-guard.mjs` — #6 warns near the 350k per-milestone token ceiling after ledger writes
- `tooling/hooks/skills-repo-check.mjs` — #8 SKILL.md frontmatter lint and test runs, only inside this repo
- `tooling/hooks/skill-scope.mjs` — #9 write scope for plan-feature, test-feature and kevin
- `tooling/hooks/map-hooks.mjs` — #10-#14 verify after map edits, deny publishing `links.json`, commit-time warnings, session note, regenerate stale links
- `tooling/hooks/handoff-required.mjs` — #15 block Stop at the ~200k threshold until a valid handoff exists; deny main-session writes to `.claude/handoff/`
- `tooling/hooks/guards.test.mjs`, `tooling/hooks/handoff-required.test.mjs`, `tooling/hooks/maps.test.mjs`, `tooling/hooks/session.test.mjs` — hook tests (162 tooling tests pass in total)

## Flow: hook evaluation
**Purpose** — turns rules the skills state in prose into checks that always run. Each script is a thin entry around a pure `evaluate(input, ...)`; every one fails open (error means exit 0 with no output).
**In / out** — in: the hook JSON on stdin from Claude Code (PreToolUse, PostToolUse, UserPromptSubmit, Stop, SessionStart); out: a deny, ask, block or injected-context JSON, or nothing.
**Call order**
1. `tooling/hooks/install.mjs` — registers each script for its events in settings.json (re-run only when the registry changes), then sync the folder to `~/.claude/skills/tooling/hooks`
2. `tooling/hooks/lib.mjs` — parses the payload and shapes the response
3. the matching guard script — `evaluate` decides
**Side effects**
- fs: `install.mjs` copies files and rewrites the user settings file (timestamped backup first)
- fs: `handoff-required.mjs` keeps per-session state (threshold flag, one-shot model-switch and `/clear` announcements, the silent-wait flag)
- (no network, queue or db)

## Flow: handoff at the context threshold
**Purpose** — keep a session resumable: at ~200k context, Stop is blocked until the project's `.claude/handoff/` handoff is valid, or on a typed `/handoff`.
**Call order**
1. the user-level context-threshold hook in ~/.claude/hooks (outside this repo) — sets the per-session threshold flag
2. `tooling/hooks/handoff-required.mjs` — blocks Stop, announces `Handoff: switching model.` once (then stays silent until the daemon's prompt), dictates the `/clear` line once
3. the claude-monitor daemon switches the session to Haiku and prompts it; the main session writes the handoff file and a `LEDGER.md` row; `tooling/hooks/handoff-ledger.mjs` guards the ledger
**Side effects**
- fs: handoff `.md` and `LEDGER.md` row (written by the main session, on Haiku when the daemon switched it)
- Cross-domain (shell, not import): `tooling/hooks/map-hooks.mjs` shells out to the map-codebase CLI (`verify`, `links --write`) and `tooling/hooks/skills-repo-check.mjs` runs the tooling and map-codebase test suites; the `claude-monitor` daemon watches for the `/clear` closing line this flow dictates.

## Interactions
- called by tooling-lib via `tooling/run-tests.mjs` (import) — runs the hook test files with the rest of the tooling suite
- shares `map-codebase/harness.mjs` (hotspot) — the test harness every JS suite imports; changing it touches four domains
- (non-import) shells out to the map-codebase CLI for `verify` and `links --write`, and runs the map-codebase and tooling suites after edits; see Flow

## Search hints
hook table / behaviour -> `tooling/hooks/README.md` (verified 2026-12-10; ~150 tokens to locate)
handoff gate logic -> `tooling/hooks/handoff-required.mjs` (verified 2026-12-10; ~200 tokens to locate)
protected branches / handoff sections -> `tooling/hooks/hooks.config.json` (verified 2026-12-10; ~50 tokens to locate)
