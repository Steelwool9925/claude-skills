# shared-contracts
Generated: 2026-12-14 (c5d539d)

## Structure
- `_shared/pipeline-contract.md` — sole source of artifact paths, repo resolution, `<Name>` derivation, cost discipline, dispatch-surface rules, the read-only guardrail and the SKILL.md frontmatter conventions (including the optional `tools-needed` list)
- `_shared/complexity-scoring.md` — sole source of model IDs, prices and context sizes, the 4-factor 1-10 rubric, the per-skill model-floor gates and the `## Pricing reference` table (USD per million tokens, reporting only)
- `_shared/session-rules.md` — session rules: advisor waiver of the model switch ask, automation-first for test skills
- `_shared/context-barrier-rules.md` — rules for chained, context-capped segment workflows (`/haiku-split`)
- `_shared/2026-08-17-feature-pipeline-design.md` — historical design note (dated; not authoritative over the files above)
- `_shared/2026-08-17-feature-pipeline-plan.md` — historical planning note (dated; not authoritative over the files above)

## Flow: shared reference resolution
**Purpose** — the pipeline skills and `map-codebase` read these files by absolute path (`~/.claude/skills/_shared/...`) instead of restating rules, so a path format or a model ID changes in one place.
**In / out** — in: none (pure reference docs, not executable); out: the artifact-path table, roadmap register format, model/complexity rubric and session rules every other domain depends on.
**Call order**
1. `_shared/pipeline-contract.md` — read by all pipeline skills and `map-codebase` for artifact paths, repo resolution, cost discipline and frontmatter conventions; the `tools-needed` convention is checked by tooling-lib's `tool-usage` report, and its artifact table is the allow-list tooling-lib's `skill-contracts` artifact-path check reads
2. `_shared/complexity-scoring.md` — read by `plan-feature` (feature score) and `execute-plan` (task score); reused read-only by `test-feature` and `kevin` for their model-floor gate; the gate tables and the pricing table are mirrored into a JSON file owned by tooling-lib (`pricing` feeds `token-cost`), kept honest by the drift-guard test, so a price or model ID is edited in both in one change
3. `_shared/session-rules.md` — read by the skills that gate the session's model or run tests
4. `_shared/context-barrier-rules.md` — read before building any chained segment workflow (global `CLAUDE.md` mandates it)
**Side effects**
- (none — pure documentation, no writes, no execution)

## Interactions
- (none)

## Search hints
artifact paths / roadmap format / `tools-needed` -> `_shared/pipeline-contract.md` (verified 2026-12-12; ~100 tokens to locate)
model IDs, prices, complexity rubric -> `_shared/complexity-scoring.md` (verified 2026-12-12; ~100 tokens to locate)
advisor waiver / automation-first -> `_shared/session-rules.md` (verified 2026-12-12; ~100 tokens to locate)
