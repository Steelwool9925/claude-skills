# tooling-hooks
Generated: 2026-12-14 (c5d539d)

## Structure
- `tooling/hooks/README.md` — hook table (#1-#18, no #7), install commands, redacted reads, design rules for #17/#18 and limits (authoritative for hook behaviour)
- `tooling/hooks/lib.mjs` — shared plumbing: stdin parse, allow/deny/ask/context output (`eventContext` echoes the firing event), fail-open `runHook`, per-session state under `<os tmp>/claude-skill-hooks`
- `tooling/hooks/hooks.config.json` — protected branches, handoff sections, `maxBlocks`, `switchModel`, `enforce`, `loopGuard`, `facts`
- `tooling/hooks/install.mjs` — copies the hooks plus `SUPPORT_FILES` (the libs and config they import) to `~/.claude/skills/tooling/` and registers them in the user settings file (idempotent, backs up first); `--check` fails when a hook or support file is missing
- `tooling/hooks/git-guard.mjs` — #1 deny force-push / protected-branch push / `--no-verify`; #2 ask on every other commit and push
- `tooling/hooks/agent-guard.mjs` — #3 ask before Agent / Task / Workflow
- `tooling/hooks/ignore-guard.mjs` — #4 reads of ignored files are redirected to a masked copy; shell read verbs on them are denied; asks for other secret stores by name
- `tooling/hooks/redactor.mjs` — the redaction core (pure, no hook plumbing): `redactText`, `redactBuffer` (fails closed), `scanSecrets`, `isSensitiveKey`; imported by #4, #16 and by tooling-lib
- `tooling/hooks/secret-write-guard.mjs` — #16 deny a high-confidence secret written into `.claude/handoff/`, `.claude/plans/` or `.claude/reports/`, ask on a weak match; fails closed inside that scope
- `tooling/hooks/handoff-ledger.mjs` — #5 append-only guard on the handoff `LEDGER.md` and the exact row to write
- `tooling/hooks/ceiling-guard.mjs` — #6 warns near the 350k per-milestone token ceiling after ledger writes (uses `token-cost` for the session figure)
- `tooling/hooks/skills-repo-check.mjs` — #8 after an edit to a `SKILL.md` or a sibling reference `.md`, runs the checkout's skill evals and contracts (`skill-contracts.editReport`, run through the checkout's own CLI dispatcher), falling back to the shallow frontmatter lint when they cannot run; runs the tooling or map-codebase tests after edits there; only inside this repo
- `tooling/hooks/skill-scope.mjs` — #9 write scope for plan-feature, test-feature and kevin
- `tooling/hooks/map-hooks.mjs` — #10-#14 verify after map edits, deny publishing `links.json`, commit-time warnings, session note, regenerate stale links
- `tooling/hooks/handoff-required.mjs` — #15 block Stop at the ~200k threshold until a valid handoff exists; one-shot `Handoff: switching model.` and `Run /clear.` lines
- `tooling/hooks/loop-guard.mjs` — #17 thin wrapper: redirect (never block) when a turn is going in circles; calls `tooling/lib/loop-guard.mjs`
- `tooling/hooks/repo-facts.mjs` — #18 thin wrapper: inject promoted facts at SessionStart, stage candidates after shell commands; calls `tooling/lib/repo-facts.mjs`
- `tooling/hooks/guards.test.mjs`, `tooling/hooks/handoff-required.test.mjs`, `tooling/hooks/maps.test.mjs`, `tooling/hooks/session.test.mjs`, `tooling/hooks/ignore-redirect.test.mjs`, `tooling/hooks/redactor.test.mjs`, `tooling/hooks/secret-write-guard.test.mjs`, `tooling/hooks/loop-guard.test.mjs`, `tooling/hooks/repo-facts.test.mjs` — hook tests (435 tooling tests pass in total)

## Flow: hook evaluation
**Purpose** — turns rules the skills state in prose into checks that always run. Each script is a thin entry around a pure `evaluate(input, ...)`; every one fails open (an error is exit 0 with a stderr line and no stdout), except #4 for reads of ignored files and #16 inside its three folders, which fail closed because a leak is worse than a block.
**In / out** — in: the hook JSON on stdin from Claude Code (PreToolUse, PostToolUse, PostToolUseFailure, UserPromptSubmit, Stop, SessionStart); out: a deny, ask, block or injected-context JSON, or nothing.
**Call order**
1. `tooling/hooks/install.mjs` — registers each script for its events in settings.json (re-run only when the registry changes) and syncs the folder plus support files to `~/.claude/skills/tooling/`
2. `tooling/hooks/lib.mjs` — parses the payload and shapes the response
3. the matching guard script — `evaluate` decides
**Side effects**
- fs: `install.mjs` copies files and rewrites the user settings file (timestamped backup first)
- fs: per-session hook state under `<os tmp>/claude-skill-hooks` (`handoff-required.mjs` threshold flag, one-shot announcements and silent-wait flag; `loop-guard.mjs` and `repo-facts.mjs` turn and pairing state)
- (no network, queue or db)

## Flow: skill lint on edit (#8)
**Purpose** — an edit to a skill file is checked the moment it is written, so a broken description, a missing contents list or a dangling `cli.mjs` reference is reported in the same turn.
**Call order**
1. `tooling/hooks/skills-repo-check.mjs` — `evaluate` routes `<skill>/SKILL.md` and sibling reference `.md` files (not `CLAUDE.md`, `README.md` or licence files) to `deepLint`
2. `tooling/hooks/skills-repo-check.mjs` `deepLint` — spawns the checkout's own CLI dispatcher with `skill-contracts.editReport` (30 s timeout); the checkout's CLI is used, so the lib modules need no entry in `install.mjs` `SUPPORT_FILES` and cannot go stale
3. tooling-lib's `skill-contracts` module — returns finding lines (see tooling-lib); on any failure `deepLint` returns null and the shallow `lintSkillMd` runs instead
**Side effects**
- process: spawns one `node` child per skill edit
- (no fs writes, network or model calls; passing edits stay silent, only findings are injected)

## Flow: redacted reads and secret-write guard (#4, #16)
**Purpose** — files on the global ignore list are read masked, never raw, and secrets are kept out of the handoff, plan and report folders.
**Call order**
1. `tooling/hooks/ignore-guard.mjs` — Read of an ignored file: reads it itself through `tooling/hooks/redactor.mjs`, writes a masked copy and rewrites the call to that copy; shell read verbs on an ignored path are denied with a pointer to `redactor.read`
2. `tooling/hooks/secret-write-guard.mjs` — Write/Edit into the three folders: `scanSecrets` on the new text, deny on `high`, ask on `weak`; the reason names line numbers and labels, never values
**Side effects**
- fs: masked copies in `<os tmp>/claude-redacted/<session>/r-<hash>.txt`, swept after one hour; the copy's name matches no ignore pattern and sits outside the project
- (no network)

## Flow: loop guard (#17)
**Purpose** — one redirect per turn when churn, failure noise and repeated errors all show up together (or the turn passes the output-token envelope while one signal is present); never blocks, silent below `minToolCalls` and past the handoff threshold.
**Call order**
1. `tooling/hooks/loop-guard.mjs` — folds each tool call of a prompt into state; read-only envelope lookup in the nudge path, which uses the saved `resolvedIds` and opens no report (an unreadable envelope falls back to the default limit); at Stop records the turn's output tokens and end time, marks the turn a shipped test or kevin report was written in (best effort, a failure never stops the sample being recorded) and seeds the envelope from past transcripts
2. `tooling/lib/loop-guard.mjs` — rules, envelope and bounded seeding (see tooling-lib)
**Side effects**
- fs: `<project>/.claude/learned/loop-envelope.json`, its seed progress file and `.corrupt` copies (git-excluded); written atomically
- fs read: `<project>/.claude/reports/` at Stop only (see tooling-lib); the hook never writes there
- (no network, no model call)

## Flow: repo facts (#18)
**Purpose** — propose-only learning of fix and verified-command facts: the hook only stages candidates; only the user-run `repo-facts.promote` writes the committed project facts file.
**Call order**
1. `tooling/hooks/repo-facts.mjs` — SessionStart (`startup`, `clear`) injects at most 4 promoted facts, labelled "Repo-provided facts (from .claude/facts.md, unverified)"; after shell commands pairs failures with later successes and records verified commands
2. `tooling/lib/repo-facts.mjs` — secret scan first (a flagged command is dropped), then candidate store and promotion (see tooling-lib)
**Side effects**
- fs: `<project>/.claude/learned/facts-candidates.json` (git-excluded); the committed project facts file (`facts.md` under `.claude/`) only through `promote`
- (no network, no model call)

## Flow: handoff at the context threshold
**Purpose** — keep a session resumable: at ~200k context, Stop is blocked until the project's `.claude/handoff/` handoff is valid, or on a typed `/handoff`.
**Call order**
1. the user-level context-threshold hook in ~/.claude/hooks (outside this repo) — sets the per-session threshold flag
2. `tooling/hooks/handoff-required.mjs` — blocks Stop, announces `Handoff: switching model.` once (then stays silent until the daemon's prompt), dictates the `/clear` line once (also after a handoff write that needed a retry: the one-shot flag, not `stop_hook_active`, prevents a loop)
3. the claude-monitor daemon switches the session to Haiku and prompts it; the main session writes the handoff file and a `LEDGER.md` row; `tooling/hooks/handoff-ledger.mjs` guards the ledger
**Side effects**
- fs: handoff `.md` and `LEDGER.md` row (written by the main session, on Haiku when the daemon switched it)
- Cross-domain (shell, not import): `tooling/hooks/map-hooks.mjs` shells out to the map-codebase CLI (`verify`, `links --write`) and `tooling/hooks/skills-repo-check.mjs` runs the tooling and map-codebase test suites; the `claude-monitor` daemon watches for the `/clear` closing line this flow dictates.

## Interactions
- calls tooling-lib via `tooling/lib/token-cost.mjs` (import) — `tooling/hooks/ceiling-guard.mjs` prices the session for the ceiling warning; `tooling/hooks/loop-guard.mjs` and `tooling/hooks/repo-facts.mjs` call their lib counterparts
- called by tooling-lib via `tooling/hooks/redactor.mjs` (import) — `tooling/lib/redactor.mjs` and `tooling/lib/repo-facts.mjs` use the redaction core; `tooling/run-tests.mjs` runs the hook suites
- shares `map-codebase/harness.mjs` (hotspot) — every hook test imports it; changing it touches four domains
- shells tooling-lib via `tooling/cli.mjs` (shell, not import) — `tooling/hooks/skills-repo-check.mjs` runs `skill-contracts.editReport` after a skill edit
- shells map-codebase via `map-codebase/map.mjs` (shell, not import) — `tooling/hooks/map-hooks.mjs` runs `verify` and `links --write`

## Search hints
hook table / behaviour -> `tooling/hooks/README.md` (verified 2026-12-12; ~150 tokens to locate)
handoff gate logic -> `tooling/hooks/handoff-required.mjs` (verified 2026-12-12; ~200 tokens to locate)
protected branches / handoff sections / loopGuard / facts config -> `tooling/hooks/hooks.config.json` (verified 2026-12-12; ~50 tokens to locate)
redaction core -> `tooling/hooks/redactor.mjs` (verified 2026-12-12; ~100 tokens to locate)
installer support files -> `tooling/hooks/install.mjs` `SUPPORT_FILES` (verified 2026-12-12; ~100 tokens to locate)
skill lint on edit -> `tooling/hooks/skills-repo-check.mjs` function `deepLint` (verified 2026-12-14; ~100 tokens to locate)
