# map-codebase (the tool)
Generated: 2026-12-10 (ec6b868)

## Structure
- `map-codebase/SKILL.md` — skill instructions: model floor, preflight, modes, domain carving, publishing
- `map-codebase/map.mjs` — the CLI: scan / update / links / verify / gitignore / claudemd / workspace / edges
- `map-codebase/claudemd.mjs` — pure functions behind `map.mjs claudemd`: folder choice, managed block, 150-line split
- `map-codebase/workspace.md` — workspace-mode reference (multi-repo detection, `.claude-workspace.json`)
- `map-codebase/publishing.md` — how maps are published as artifacts (read by the skill on demand)
- `map-codebase/haiku.md` — `/haiku-split map-codebase` delegation rules (read on demand)
- `map-codebase/package.json` — no dependencies; Node builtins only
- `map-codebase/run-tests.mjs` — runs every test file in one process (cwd-dependent: run it inside `map-codebase/`)
- `map-codebase/harness.mjs` — minimal test harness (replaces `node:test`, absent before Node 18)
- `map-codebase/test-map.mjs`, `map-codebase/test-edges.mjs`, `map-codebase/test-stacks.mjs`, `map-codebase/test-improvements.mjs`, `map-codebase/test-links.mjs`, `map-codebase/test-claudemd.mjs` — suites (core scan/update/verify, workspace verbs, stack detection, audit regressions, import graph, CLAUDE.md generation)

## Flow: map.mjs subcommand dispatch
**Purpose** — `map.mjs` does every deterministic part of mapping (walk, stack detection, change detection, import graph, drift check) and prints one JSON object; the calling skill reasons over that JSON instead of walking the tree itself.
**In / out** — in: a subcommand plus `--root <dir>` (default cwd) and flags (`--full`, `--write`, `--update`, `--max-age`, `--limit`); out: JSON on stdout and an exit code (`1` verify drifted, `3` not a git repo, `4` not a workspace).
**Call order**
1. `map-codebase/map.mjs` `cli(argv)` — parses argv and dispatches to the matching command function
2. `map-codebase/map.mjs` `scanCmd` / `updateCmd` / `linksCmd` / `claudemdCmd` / `workspaceCmd` / `edgesCmd` — one per subcommand; verify and gitignore are dispatched from the same `cli`
3. `map-codebase/map.mjs` `mapsState(root)` — reports whether `.claude/maps/` exists and carries the search-hints ledger
4. `map-codebase/map.mjs` `git(root, args)` — shells out to local `git` for the sha, diffs and repo root
5. `map-codebase/claudemd.mjs` — called by `claudemdCmd` to plan and write the per-folder `CLAUDE.md` files
**Side effects**
- fs: `links --write` writes `.claude/maps/links.json`
- fs: `claudemd --write` writes or rewrites `CLAUDE.md` files and `.claude/maps/<domain>/*.details.md` / `*.handwritten.md` overflow files
- fs: `gitignore --write` appends artifact directories to the target repo's `.gitignore` (do not run it here: `.claude/maps/` is deliberately tracked)
- (no network, queue or db: filesystem reads and local `git` only)

## Flow: model-written maps
**Purpose** — the skill (not the script) writes the `.claude/maps/*.md` files, publishes them as artifacts, then runs `verify`.
**Call order**
1. `map-codebase/SKILL.md` — preflight reads project docs and the search-hints ledger
2. `map-codebase/publishing.md` — publish each written `.md` (never `links.json`)
3. `map-codebase/map.mjs` `verify` — guardrail, drift, Interactions and staleness checks
**Side effects**
- artifact: one published artifact per map file
- (none other)

## Interactions
- shares `map-codebase/harness.mjs` (hotspot) — owned here, imported by the test suites of tooling-lib, tooling-hooks and browser-runner

## Search hints
map.mjs subcommands -> `map-codebase/map.mjs` function `cli` (verified 2026-12-10; ~150 tokens to locate)
per-folder CLAUDE.md logic -> `map-codebase/claudemd.mjs` (verified 2026-12-10; ~100 tokens to locate)
