---
name: handoff
model: haiku
description: Write the project handoff now, before the ~200k context threshold. The main session writes a markdown file under .claude/handoff/ and a LEDGER row; no /clear line. Use for /handoff.
disable-model-invocation: true
allowed-tools: Write, Edit, Bash(git *), Bash(date *), Read, Glob
---

# handoff

The user typed `/handoff`: write the handoff now. The `handoff-required` hook is armed for this session and blocks
turn end until the handoff is valid (one-shot: it disarms once valid). The ~200k threshold is NOT involved, so this
is not a `/clear` moment: never say "Run /clear."

1. Write the handoff yourself, directly: no subagent (the hook no longer denies main-session writes there).
2. Read the existing handoff plus `git status` and `git diff --stat`; take the ledger time from
   `date "+%Y-%m-%d %H:%M:%S %z"`. The folder is the project's `.claude/handoff/` (the git root, never `~/.claude/handoff`).
3. UPDATE and OVERWRITE the existing handoff in place (never a second or dated copy). Keep the headings Pacing rule,
   Task and goal, Key decisions, Files touched, Next steps; restate the 30-minute milestone pacing rule in Pacing.
   Cover the task and goal, key decisions and user answers, files touched, exact next steps.
4. Append one row to `LEDGER.md` (append-only; create it with the header `| Date/time | File | Action | Summary |` if
   missing).
5. When the handoff is valid, say so in one line. Nothing else.
