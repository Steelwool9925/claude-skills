---
name: handoff
description: Write the project handoff now, before the ~200k context threshold. A Haiku subagent writes .claude/handoff/<file>.md and a LEDGER row; no /clear line. Use for /handoff.
disable-model-invocation: true
allowed-tools: Agent, Bash(git *), Bash(date *), Read, Glob
---

# handoff

The user typed `/handoff`: write the handoff now. The `handoff-required` hook is armed for this session and blocks
turn end until the handoff is valid (one-shot: it disarms once valid). The ~200k threshold is NOT involved, so this
is not a `/clear` moment: never say "Run /clear." and tell the subagent not to.

1. Do NOT write `.claude/handoff/*` yourself: a PreToolUse hook denies it for the main session.
2. Dispatch ONE subagent with the Agent tool, model `haiku`. Its prompt must be self-contained (it cannot see this
   chat): (a) your brief: task and goal, key decisions and user answers, files touched, exact next steps; (b) the
   absolute path of the project's `.claude/handoff/` folder (the git root, never `~/.claude/handoff`); (c) read the
   existing handoff plus `git status` and `git diff --stat`, merge with the brief, take the ledger time from
   `date "+%Y-%m-%d %H:%M:%S %z"`; (d) UPDATE and OVERWRITE the existing handoff in place (never a second or dated
   copy), keep the headings Pacing rule, Task and goal, Key decisions, Files touched, Next steps, restate the
   30-minute milestone pacing rule in Pacing; (e) append one row to `LEDGER.md` (append-only; create it with the
   header `| Date/time | File | Action | Summary |` if missing).
3. When the subagent reports and the handoff is valid, say so in one line. Nothing else.

If the Agent call fails, follow the fallback in the hook's block message; do not write the files yourself.
