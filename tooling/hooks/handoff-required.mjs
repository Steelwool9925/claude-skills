#!/usr/bin/env node
// handoff-required.mjs — Hook #15. The handoff is required ONLY at the ~200k context threshold (the flag the threshold
// hook sets, see thresholdHit); below it nothing is blocked and /clear is free. One script, four events. The MAIN
// session writes the handoff itself; at the threshold the claude-monitor daemon first switches it to Haiku (cheap) and
// restores the model after /clear, so no subagent is involved.
//   SessionStart     : stamps the session start (the freshness baseline for read-only sessions) and re-arms the
//                      one-shot model-switch announcement (a compact or resume keeps all state).
//   UserPromptSubmit : `/handoff` arms the manual request; resets the per-turn block counter; clears `switchPending`
//                      (the daemon's write-now prompt, or any user prompt, ends the wait for the daemon); DENIES `/clear`
//                      while the handoff is not valid, but only once the threshold was hit (best-effort: a built-in
//                      slash command may never reach this hook).
//   PostToolUse      : stamps "last edit" after any file edit or mutating shell command (handoff files excluded).
//   Stop             : once the threshold was hit (and not waived), or the user typed /handoff, BLOCKS the end of the
//                      turn until the project's handoff is valid. Not once: until valid. At the threshold, when the
//                      handoff is not valid yet and the switch is allowed (switchAllowed), the FIRST Stop blocks ONCE
//                      telling the model to say exactly "Handoff: switching model." (the daemon's cue), then Stop stays
//                      SILENT (`switchPending`) until the next user prompt. A manual /handoff is one-shot (disarms when
//                      valid), never switches and carries no "Run /clear." line. At the threshold, the first Stop after
//                      the handoff turns valid blocks ONCE telling the model to say exactly "Run /clear." (one-shot).
//                      Otherwise silent, except ONE hint per session that says /handoff exists.
// Valid = (1) a non-LEDGER .md in <project>/.claude/handoff/ modified after max(session start, last edit),
//         (2) it has a heading for every required section (hooks.config.json -> handoff.sections),
//         (3) LEDGER.md names it and was written at or after it.
// Escape hatches (user-only, deliberately not the model's): CLAUDE_HANDOFF_SKIP=1 in the environment, or
// "handoff": {"enforce": false} in hooks.config.json. Failsafe: after handoff.maxBlocks consecutive blocks in
// one turn with no progress it stops blocking (the write is plainly failing) and says so. FAILS OPEN on error.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { isMain, runHook, loadConfig, norm, stopBlock, eventContext, readState, writeState, targetPath, findUp } from './lib.mjs'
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
 * May the threshold Stop announce the model switch? Only when handoff.switchModel is present and not disabled AND
 * Haiku can carry the whole session plus the write: thresholdTokens + headroomTokens must fit haikuWindowTokens.
 * Missing or malformed config means "no": the main session then writes the handoff on its current model.
 */
export function switchAllowed (cfg) {
  const sm = cfg && cfg.switchModel
  if (!sm || sm.enabled === false) return false
  const { thresholdTokens: t, haikuWindowTokens: w, headroomTokens: h } = sm
  return [t, w, h].every(n => Number.isFinite(n) && n > 0) && t + h <= w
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
    `WHO WRITES IT: you, the main session, directly and now. Do not dispatch a subagent. Cover task and goal, key decisions and user answers, files touched, exact next steps; read the existing handoff plus \`git status\` and \`git diff --stat\` and merge them with what you know.`,
    manual
      ? `NO CLEAR LINE: this handoff was requested by hand, not by the context threshold. Do NOT say "Run /clear." and do NOT mention /clear.`
      : `CLEAR RULE: do not mention /clear. Once the handoff is valid, the hook itself will tell you the exact line to say to the user; say nothing about /clear before that.`,
    `YOUR TASK:`,
    `1. ${a.existed ? 'Update and OVERWRITE' : 'Create'} ${a.dir}/${a.name} (project folder only, never ~/.claude/handoff; never a second or dated copy). Headings required for: ${a.sections.join(', ')}. Restate the 30-minute milestone pacing rule in the Pacing section.`,
    `2. Then append this row to ${a.dir}/LEDGER.md (append-only; create it with the header \`| Date/time | File | Action | Summary |\` if missing; fill in the summary; take the time from \`date "+%Y-%m-%d %H:%M:%S %z"\`):\n${a.row}`
  ].join('\n')
}

/** Short label of the call that counted as work, kept for the block message. */
export function describe (input) {
  const ti = input.tool_input || {}
  const what = ti.command || ti.file_path || ti.notebook_path || ''
  return `${input.tool_name}: ${String(what).replace(/\s+/g, ' ').slice(0, 120)}`
}

const isHandoffCmd = prompt => /^\s*(\/handoff(?![\w-])|<command-name>\s*\/handoff\s*<\/command-name>)/i.test(String(prompt || ''))
// The daemon's own `/model haiku` may reach UserPromptSubmit like any prompt: it must not end the silent wait.
const isModelCmd = prompt => /^\s*(\/model\b|<command-name>\s*\/model\s*<\/command-name>)/i.test(String(prompt || ''))
const isClear = prompt => /^\s*(\/clear\b|<command-name>\s*\/clear\s*<\/command-name>)/i.test(String(prompt || ''))

function baselineOf (st) { return Math.max(st.startedAt || 0, st.lastEdit || 0) }

export function evaluate (input, now = new Date(), fsx = realFs, cfg = loadConfig().handoff, thr = thresholdHit) {
  if (!input || cfg.enforce === false || process.env.CLAUDE_HANDOFF_SKIP === '1') return null
  const sid = input.session_id
  const st = readState(sid)
  const t = now.getTime()
  switch (input.hook_event_name) {
    case 'SessionStart':
      // Same session continuing (resume or compaction): keep the edit baseline and the switch state, else a
      // compaction mid-handoff re-announces the switch and reports a 1970 "last edit". Only a fresh start (startup,
      // clear) re-arms the one-shot switch announcement.
      if (input.source === 'compact' || input.source === 'resume') return null
      writeState(sid, { ...st, startedAt: t, blocks: 0, turns: 0, lastEdit: 0, lastEditSrc: '', manual: false, hinted: false, clearAnnounced: false, switchAnnounced: false, switchPending: false })
      return null
    case 'PostToolUse':
      if (isMutation(input)) writeState(sid, { ...st, startedAt: st.startedAt || t, lastEdit: t, lastEditSrc: describe(input) })
      return null
    case 'UserPromptSubmit': {
      const root = projectRoot(input.cwd)
      const worked = (st.turns || 0) > 0 || (st.lastEdit || 0) > 0
      if (isClear(input.prompt) && root && worked && thr(input)) {
        const a = assess({ root, baseline: baselineOf(st), sections: cfg.sections, fsx, now })
        if (!a.ok) return { decision: 'block', reason: `/clear refused: the handoff is not valid yet.\n${a.problems.map(p => `- ${p}`).join('\n')}\nSend any message (e.g. "write the handoff") and write it first.` }
        return null
      }
      writeState(sid, { ...st, startedAt: st.startedAt || t, blocks: 0, switchPending: !!st.switchPending && isModelCmd(input.prompt), turns: (st.turns || 0) + (isClear(input.prompt) ? 0 : 1), ...(isHandoffCmd(input.prompt) ? { manual: true } : {}) })
      // The wait for the daemon is over (its write-now line, or the user's own message). Hand the model the write
      // instructions right away so the first attempt already has the required sections and the ledger row.
      if (st.switchPending && !isModelCmd(input.prompt) && root && thr(input)) {
        const a = assess({ root, baseline: baselineOf(st), sections: cfg.sections, fsx, now })
        if (!a.ok) return eventContext('UserPromptSubmit', message(a))
      }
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
        // instruction is forgotten by the time the writer finishes, so block ONCE now with the exact line (the one-shot
        // flag is set before the block, so it can never loop). Do NOT also gate on stop_hook_active: a write that needed a
        // retry ends with a Stop that follows an earlier block, so stop_hook_active is true exactly when the line is due,
        // and no later Stop would ever announce it. A manual /handoff never gets it.
        if (hit && !st.clearAnnounced) {
          writeState(sid, { ...st, blocks: 0, manual: false, clearAnnounced: true })
          return stopBlock('HANDOFF VALID (context threshold reached). Reply to the user with exactly this line and nothing else: Run /clear.')
        }
        if (st.blocks || st.manual) writeState(sid, { ...st, blocks: 0, manual: false })
        return null
      }
      // At the threshold the handoff is written on Haiku: the daemon switches the model when it sees the announce line.
      // Announce ONCE (switchAnnounced, re-armed only by a fresh SessionStart, never by a write block), then keep Stop
      // silent (switchPending) until the next prompt arrives: the daemon's "write the handoff" line, or the user's own
      // message if no daemon runs (the handoff is then simply written on the current model). Without the silent gap
      // the reply to the announce would hit a Stop that blocks with write instructions before the daemon can switch.
      if (hit && !manual && switchAllowed(cfg)) {
        if (st.switchPending) return null
        if (!st.switchAnnounced) {
          writeState(sid, { ...st, startedAt: st.startedAt || t, blocks: 0, switchAnnounced: true, switchPending: true })
          return stopBlock('HANDOFF REQUIRED (context threshold reached), and it will be written on a cheaper model. Reply to the user with exactly this line and nothing else: Handoff: switching model.')
        }
      }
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
