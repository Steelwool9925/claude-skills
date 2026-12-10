# browser-runner
Generated: 2026-12-10 (ec6b868)

## Structure
- `browser-runner/README.md` — install, commands and layout (authoritative for this domain)
- `browser-runner/runner.mjs` — CLI: `start` spawns itself detached with `--serve`; every other command talks to the session over loopback
- `browser-runner/lib/session.mjs` — `createSession` and `serve`: one Playwright Chromium page held open behind a loopback HTTP server
- `browser-runner/lib/session.test.mjs` — smoke test against a throwaway local fixture (skips if Chromium is missing)
- `browser-runner/package.json` — one dependency (playwright); `postinstall` downloads Chromium; `npm test` runs the smoke test
- `browser-runner/package-lock.json` — lockfile

## Flow: drive a page from the CLI
**Purpose** — gives `/kevin` (or anything needing a browser) a local Playwright page whose bulky output stays out of Claude's context: each command writes snapshots, screenshots, console and network logs to numbered files and prints a few `key: value` lines.
**In / out** — in: `node runner.mjs [--out <dir>] <command> [args]` (`start`, `open`, `click`, `fill`, `press`, `select`, `wait`, `snapshot`, `screenshot`, `text`, `console`, `network`, `viewport`, `back`, `reload`, `status`, `stop`); out: summary lines, or one `ERROR:` line with exit 1.
**Call order**
1. `browser-runner/runner.mjs` — parses the command; `start` launches the detached server process
2. `browser-runner/lib/session.mjs` — `serve` holds the page; each CLI call is an HTTP request to `127.0.0.1` on the session port
**Side effects**
- fs: numbered output files and `runner.log` under the out dir (default `.claude/browser/` in the current directory)
- process: launches a detached Chromium via Playwright
- network: binds `127.0.0.1` only and talks only to the app under test
- (no db, queue, Docker or other service)
- Coupling to other domains is by convention: the kevin skill (pipeline-skills) names this runner as its first browser surface (Chrome MCPs are last resort). No code imports.

## Interactions
- shares `map-codebase/harness.mjs` (hotspot) — the test harness every JS suite imports; changing it touches four domains

## Search hints
runner commands -> `browser-runner/README.md` (verified 2026-12-10; ~100 tokens to locate)
session lifecycle -> `browser-runner/lib/session.mjs` (verified 2026-12-10; ~100 tokens to locate)
