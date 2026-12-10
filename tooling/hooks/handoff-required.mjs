#!/usr/bin/env node
// handoff-required.mjs — Hook #15. The handoff is required ONLY at the ~200k context threshold (the flag the threshold
// hook sets, see thresholdHit); below it nothing is blocked and /clear is free. One script, six events:
//   PreToolUse       : DENIES any write to .claude/handoff/ from the main session; only a Haiku subagent (payload has
//                      `agent_id`) may write. Escape (user only): handoff.mainWrite true, or CLAUDE_HANDOFF_MAIN_WRITE=1.
//   SubagentStart/Stop: tracks subagents in flight; Stop stays SILENT while one runs (no block spam), for up to
//                      handoff.agentWaitMs (5 min), then resumes blocking.
//   SessionStart     : stamps the session start (the freshness baseline for read-only sessions).
//   UserPromptSubmit : `/handoff` arms the manual request; resets the per-turn block counter; DENIES `/clear` while the handoff is not valid, but only
//                      once the threshold was hit (best-effort: a built-in slash command may never reach this hook).
//   PostToolUse      : stamps "last edit" after any file edit or mutating shell command (handoff files excluded).
//   Stop             : once the threshold was hit (and not waived), or the user typed /handoff, BLOCKS the end of the
//                      turn until the project's handoff is valid. Not once: until valid. A manual /handoff is one-shot
//                      (disarms when valid) and carries no "Run /clear." line. At the threshold, the first Stop after the handoff turns valid blocks ONCE
//                      telling the model to say exactly "Run /clear." (one-shot). Otherwise silent, except ONE hint per
//                      session that says /handoff exists.
// Valid = (1) a non-LEDGER .md in <project>/.claude/handoff/ modified after max(session start, last edit),
//         (2) it has a heading for every required section (hooks.config.json -> handoff.sections),
//         (3) LEDGER.md names it and was written at or after it.
// Escape hatches (user-only, deliberately not the model's): CLAUDE_HANDOFF_SKIP=1 in the environment, or
// "handoff": {"enforce": false} in hooks.config.json. Failsafe: after handoff.maxBlocks consecutive blocks in
// one turn with no progress it stops blocking (the write is plainly failing) and says so. FAILS OPEN on error.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { isMain, runHook, loadConfig, norm, stopBlock, preDecision, readState, writeState, targetPath, findUp } from './lib.mjs'
import { ledgerRow } from './handoff-ledger.mjs'

const LEDGER_TOLERANCE_MS = 10000
const MUTATING_TOOLS = /^(Write|Edit|MultiEdit|NotebookEdit)$/
const SHELL_TOOLS = /^(Bash|PowerShell)$/
const MUTATING_SHELL = /(^|[\s;&|(])(git\s+(commit|push|merge|rebase|reset|checkout|cherry-pick|stash|apply|am)|rm|mv|cp|mkdir|touch|tee|sed\s+-i|npm\s+(i|install|uninstall|version)|Set-Content|Add-Content|Out-File|New-Item|Remove-Item|Move-Item|Copy-Item)\b|>>?\s*(?!\/dev\/null|&)[^\s&|]/i

const mentionsHandoff = s => /\.claude[\\/]+handoff/i.test(String(s || ''))

/** Drop heredoc bodies and quoted strings so words or `>` inside text (echo "a > b", commit messages) are not read as commands or redirects. */
export function stripQuoted (cmd) {
  return String(cmd || '')
    .replace(/(<<-?\s*['"]?(\w+)['"]?[^\n]*\n)[\s\S]*?\n[ \t]*\2[ \t]*(?=\n|$)/g, '$1')
    .replace(/"(?:\\.|[^"\\])*"|'[^']*'/g, '""')
}
const safeName = p => (p || 'unknown').replace(/[^A-Za-z0-9]/g, '-')

/** Does this tool call change files (other than the handoff folder itself)? */
export function isMutation (input) {
  const tool = input.tool_name || ''
  if (MUTATING_TOOLS.test(tool)) { const f = targetPath(input); return !!f && !mentionsHandoff(f) }
  if (SHELL_TOOLS.test(tool)) {
    const c = (input.tool_input && input.tool_input.command) || ''
    return !mentionsHandoff(c) && MUTATING_SHELL.test(stripQuoted(c))
  }
  return false
}

/**
 * Only the Haiku subagent writes the handoff. Returns the reason when the MAIN session (no `agent_id` in the
 * payload; subagent calls carry one) tries to write or mutate anything under .claude/handoff, else null.
 */
/** Remove heredoc bodies and -m/--message arguments: prose that may name the handoff folder without touching it. */
export function stripMessages (cmd) {
  return String(cmd || '')
    .replace(/(<<-?\s*['"]?(\w+)['"]?[^\n]*\n)[\s\S]*?\n[ \t]*\2[ \t]*(?=\n|$)/g, '$1')
    .replace(/(\s(?:-m|--message)(?:\s+|=))("(?:\\.|[^"\\])*"|'[^']*')/g, '$1""')
}

/** Does one shell command both mutate and name the handoff folder in the SAME simple command? */
export function shellWritesHandoff (cmd) {
  return stripMessages(cmd).split(/\|\||&&|;|\||\n/).some(seg => mentionsHandoff(seg) && MUTATING_SHELL.test(stripQuoted(seg)))
}

export function mainWriteViolation (input) {
  if (!input || input.agent_id) return null
  const tool = input.tool_name || ''
  let hit = false
  if (MUTATING_TOOLS.test(tool)) hit = mentionsHandoff(targetPath(input))
  else if (SHELL_TOOLS.test(tool)) hit = shellWritesHandoff((input.tool_input && input.tool_input.command) || '')
  return hit ? 'Only a Haiku subagent may write the handoff or LEDGER.md. Dispatch one with the Agent tool (model "haiku") and a self-contained brief; do not write these files from the main session.' : null
}

/** The project root: nearest .git ancestor, else cwd. Null for the home dir (never write ~/.claude/handoff). */
export function projectRoot (cwd, exists = fs.existsSync) {
  if (!cwd) return null
  const root = findUp(cwd, d => exists(path.join(d, '.git'))) || path.resolve(cwd)
  return path.resolve(root).toLowerCase() === path.resolve(os.homedir()).toLowerCase() ? null : root
}

const realFs = {
  list: dir => {
    try { return fs.readdirSync(dir).map(name => ({ name, mtimeMs: fs.statSync(path.join(dir, name)).mtimeMs })) } catch { return [] }
  },
  read: f => { try { return fs.readFileSync(f, 'utf8') } catch { return null } },
  mtime: f => { try { return fs.statSync(f).mtimeMs } catch { return null } }
}

/** Checks the handoff against the three rules. Pure given `fsx`. */
export function assess ({ root, baseline = 0, sections, fsx = realFs, now = new Date() }) {
  const dir = path.join(root, '.claude', 'handoff')
  const files = fsx.list(dir).filter(e => /\.md$/i.test(e.name) && e.name.toLowerCase() !== 'ledger.md')
  files.sort((a, b) => b.mtimeMs - a.mtimeMs)
  const newest = files[0]
  const name = newest ? newest.name : `${safeName(root)}.md`
  const problems = []
  if (!newest) problems.push('no handoff file exists yet')
  else {
    if (newest.mtimeMs < baseline) problems.push(`${name} was not updated since the last work in this session (it must be newer than your last edit, or than the session start if you edited nothing)`)
    const text = fsx.read(path.join(dir, name)) || ''
    const missing = sections.filter(s => !new RegExp(`^#{1,6}\\s.*(${s.pattern})`, 'im').test(text)).map(s => s.name)
    if (missing.length) problems.push(`${name} has no heading for: ${missing.join(', ')}`)
    const ledgerPath = path.join(dir, 'LEDGER.md')
    const ledger = fsx.read(ledgerPath)
    const lm = fsx.mtime(ledgerPath)
    if (ledger == null || !ledger.includes(name) || lm == null || lm < newest.mtimeMs - LEDGER_TOLERANCE_MS) {
      problems.push(`LEDGER.md has no row for ${name} written after it`)
    }
  }
  return { ok: problems.length === 0, problems, dir: norm(dir), name, existed: !!newest, row: ledgerRow(name, newest ? 'Updated' : 'Created', now), sections: sections.map(s => s.name) }
}

/**
 * Did this session cross the ~200k context threshold? The threshold hook leaves a flag file keyed by the
 * SESSION id (transcript file name), so a shell `cd` cannot lose it. Waived sessions count as not hit.
 */
export function thresholdHit (input, flagDir = process.env.CLAUDE_HANDOFF_FLAG_DIR || path.join(os.homedir(), '.claude', 'handoff')) {
  try {
    if (!input || !input.transcript_path) return false
    const sessionId = path.basename(String(input.transcript_path)).replace(/\.jsonl$/i, '')
    const flag = JSON.parse(fs.readFileSync(path.join(flagDir, `${sessionId}.requested`), 'utf8'))
    if (!flag || flag.sessionId !== sessionId) return false
    try { if (JSON.parse(fs.readFileSync(path.join(flagDir, `${sessionId}.waived`), 'utf8')).sessionId === sessionId) return false } catch {}
    return true
  } catch { return false }
}

export function message (a, { manual = false } = {}) {
  return [
    manual
      ? `HANDOFF REQUESTED (manual /handoff). This session cannot finish until the handoff is valid. Do it now, before anything else.`
      : `HANDOFF REQUIRED (context threshold reached). This session cannot finish, and /clear is not allowed, until the handoff is valid. Do it now, before anything else.`,
    `Problems:\n${a.problems.map(p => `- ${p}`).join('\n')}`,
    `WHO WRITES IT: ONLY a Haiku subagent. You, the main session, must not write the handoff or LEDGER.md: a PreToolUse hook denies it. Dispatch ONE subagent with the Agent tool, model "haiku", even if this session is itself on Haiku. Its prompt must be self-contained (it cannot see this conversation): (a) a brief from you covering task and goal, key decisions and user answers, files touched, exact next steps; (b) the absolute paths below; (c) an instruction to read the existing handoff plus \`git status\` and \`git diff --stat\`, merge them with your brief, and take the ledger time from \`date "+%Y-%m-%d %H:%M:%S %z"\`; (d) steps 1 and 2 below, copied in as ITS task.`,
    `FALLBACK: if the Agent call is denied or errors, or the subagent's result still fails this check, do not write it yourself. Tell the user: "The Haiku subagent could not write the handoff. Switch the model to Haiku (/model haiku) and set handoff.mainWrite to true in ~/.claude/skills/tooling/hooks/hooks.config.json so it may write it directly; then switch back and set it to false." Then wait.`,
    manual
      ? `NO CLEAR LINE: this handoff was requested by hand, not by the context threshold. Tell the subagent NOT to say "Run /clear." and NOT to mention /clear, and do not say it yourself.`
      : `CLEAR RULE: the subagent must NOT mention /clear. Once the handoff is valid, the hook itself will tell you the exact line to say to the user; say nothing about /clear before that.`,
    `THE SUBAGENT'S TASK (not yours):`,
    `1. ${a.existed ? 'Update and OVERWRITE' : 'Create'} ${a.dir}/${a.name} (project folder only, never ~/.claude/handoff; never a second or dated copy). Headings required for: ${a.sections.join(', ')}. Restate the 30-minute milestone pacing rule in the Pacing section.`,
    `2. Then append this row to ${a.dir}/LEDGER.md (append-only; create it with the header \`| Date/time | File | Action | Summary |\` if missing; fill in the summary):\n${a.row}`
  ].join('\n')
}

/** Short label of the call that counted as work, kept for the block message. */
export function describe (input) {
  const ti = input.tool_input || {}
  const what = ti.command || ti.file_path || ti.notebook_path || ''
  return `${input.tool_name}: ${String(what).replace(/\s+/g, ' ').slice(0, 120)}`
}

const isHandoffCmd = prompt => /^\s*(\/handoff(?![\w-])|<command-name>\s*\/handoff\s*<\/command-name>)/i.test(String(prompt || ''))
const isClear = prompt => /^\s*(\/clear\b|<command-name>\s*\/clear\s*<\/command-name>)/i.test(String(prompt || ''))

function baselineOf (st) { return Math.max(st.startedAt || 0, st.lastEdit || 0) }

export function evaluate (input, now = new Date(), fsx = realFs, cfg = loadConfig().handoff, thr = thresholdHit) {
  if (!input || cfg.enforce === false || process.env.CLAUDE_HANDOFF_SKIP === '1') return null
  const sid = input.session_id
  const st = readState(sid)
  const t = now.getTime()
  switch (input.hook_event_name) {
    case 'PreToolUse': {
      if (cfg.mainWrite === true || process.env.CLAUDE_HANDOFF_MAIN_WRITE === '1') return null
      const why = mainWriteViolation(input)
      return why ? preDecision('deny', why) : null
    }
    case 'SessionStart':
      // Same session continuing (resume or compaction): keep the edit baseline and the running-subagent list, else a
      // compaction while the handoff writer runs makes Stop block it again and report a 1970 "last edit".
      if (input.source === 'compact' || input.source === 'resume') return null
      writeState(sid, { ...st, startedAt: t, blocks: 0, turns: 0, lastEdit: 0, lastEditSrc: '', agents: {}, manual: false, hinted: false, clearAnnounced: false })
      return null
    case 'SubagentStart':
      if (input.agent_id) writeState(sid, { ...st, startedAt: st.startedAt || t, agents: { ...(st.agents || {}), [input.agent_id]: t } })
      return null
    case 'SubagentStop': {
      const { [input.agent_id]: _done, ...rest } = st.agents || {}
      writeState(sid, { ...st, agents: rest })
      return null
    }
    case 'PostToolUse':
      if (isMutation(input)) writeState(sid, { ...st, startedAt: st.startedAt || t, lastEdit: t, lastEditSrc: describe(input) })
      return null
    case 'UserPromptSubmit': {
      const root = projectRoot(input.cwd)
      const worked = (st.turns || 0) > 0 || (st.lastEdit || 0) > 0
      if (isClear(input.prompt) && root && worked && thr(input)) {
        const a = assess({ root, baseline: baselineOf(st), sections: cfg.sections, fsx, now })
        if (!a.ok) return { decision: 'block', reason: `/clear refused: the handoff is not valid yet.\n${a.problems.map(p => `- ${p}`).join('\n')}\nSend any message (e.g. "write the handoff") and a Haiku subagent will write it.` }
        return null
      }
      writeState(sid, { ...st, startedAt: st.startedAt || t, blocks: 0, turns: (st.turns || 0) + (isClear(input.prompt) ? 0 : 1), ...(isHandoffCmd(input.prompt) ? { manual: true } : {}) })
      return null
    }
    case 'Stop': {
      const root = projectRoot(input.cwd)
      if (!root) return null
      const hit = thr(input)
      const manual = !hit && !!st.manual // a typed /handoff below the threshold: one-shot, no clear line
      if (!hit && !manual) {
        // Below the ~200k threshold (or waived), nothing was requested: no handoff is demanded. Say so ONCE per session.
        if (st.hinted) return null
        writeState(sid, { ...st, startedAt: st.startedAt || t, hinted: true })
        return { systemMessage: 'Handoff: none is required below ~200k context. Type /handoff to write one now.' }
      }
      const a = assess({ root, baseline: baselineOf(st), sections: cfg.sections, fsx, now })
      if (a.ok) {
        // At the threshold the main session must say "Run /clear." A Stop systemMessage is not reliably shown and an earlier
        // instruction is forgotten by the time the writer finishes, so block ONCE now with the exact line (one-shot flag +
        // stop_hook_active guard: it can never loop). A manual /handoff never gets it.
        if (hit && !st.clearAnnounced && !input.stop_hook_active) {
          writeState(sid, { ...st, blocks: 0, manual: false, clearAnnounced: true })
          return stopBlock('HANDOFF VALID (context threshold reached). Reply to the user with exactly this line and nothing else: Run /clear.')
        }
        if (st.blocks || st.manual) writeState(sid, { ...st, blocks: 0, manual: false })
        return null
      }
      // A subagent is still running (the handoff writer, usually): stay silent and let it finish. Its completion
      // wakes the model, the next Stop re-validates. Entries older than agentWaitMs are ignored (stuck/crashed).
      const waitMs = cfg.agentWaitMs || 300000
      if (Object.values(st.agents || {}).some(started => t - started < waitMs)) return null
      const blocks = st.blocks || 0
      if (blocks >= (cfg.maxBlocks || 8)) {
        return { systemMessage: `Handoff still invalid after ${blocks} blocks; no longer blocking this turn (failsafe). Problems: ${a.problems.join('; ')}` }
      }
      writeState(sid, { ...st, startedAt: st.startedAt || t, blocks: blocks + 1, clearAnnounced: false }) // handoff stale again: announce anew once valid
      return stopBlock(message(a, { manual }) + (st.lastEditSrc && st.lastEdit ? `
(Last counted work: ${st.lastEditSrc} at ${new Date(st.lastEdit).toISOString()}. The handoff must be written after it.)` : ''))
    }
    default: return null
  }
}

if (isMain(import.meta.url)) runHook(input => evaluate(input))
