// repo-facts.mjs — propose-only repo facts (hook #18 in tooling/hooks/repo-facts.mjs is the thin wrapper).
// Rules only: no network, no model calls. Two candidate kinds are learned from Bash/PowerShell results:
//   fix       a command fails, then a command with the same program but different args succeeds in the
//             same turn (within `windowCommands`): "use Y, not X"
//   verified  a build/test/run command (matches `verifyPatterns`) that succeeds across sessions
// Candidates live in the git-excluded `<root>/.claude/learned/facts-candidates.json`. They become facts
// only when the USER runs `promote`, which refuses a candidate that is not ready or that carries a
// secret, and is the ONLY code that writes the committed `<root>/.claude/facts.md`. Hooks only learn
// and render. Command text is stored literally (the user reviews the exact text at promote time), after
// a secret scan; a command the scan flags is never staged.
//
//   node ~/.claude/skills/tooling/cli.mjs repo-facts.list    '["<root>"]'
//   node ~/.claude/skills/tooling/cli.mjs repo-facts.promote '["<root>","<id>"]'
//   node ~/.claude/skills/tooling/cli.mjs repo-facts.reject  '["<root>","<id>"]'
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { ensureLearned, findGitDir, readJson, writeJsonAtomic } from './loop-guard.mjs'
import { scanSecrets } from '../hooks/redactor.mjs'

export const FACT_DEFAULTS = {
  enabled: true,
  minSessions: 3, // distinct sessions before a candidate may be promoted
  windowCommands: 5, // a fix pair must complete within this many commands of the failure, in one turn
  decaySessions: 10, // a candidate unseen for this many sessions is dropped
  maxCandidates: 100,
  maxFacts: 4, // injected at session start
  maxChars: 600, // about; counted over the injected fact text
  maxCommandChars: 200,
  maxSessionRefs: 20,
  ignorePrograms: ['cd', 'ls', 'dir', 'pwd', 'echo', 'cat', 'type', 'head', 'tail', 'grep', 'rg', 'find', 'sleep', 'which', 'where',
    'git', 'gh', 'curl', 'wget', 'ssh', 'sudo', 'cp', 'mv', 'rm', 'mkdir', 'touch', 'test', 'true', 'false', 'export', 'set'],
  verifyPatterns: [
    '^(npm|pnpm|yarn|bun)\\s+(run\\s+)?(test|build|lint|ci|typecheck|check)\\b',
    '^dotnet\\s+(build|test|restore|run)\\b',
    '^(pytest|python3?\\s+-m\\s+pytest|tox|nox)\\b',
    '^(cargo|go)\\s+(build|test|check|vet)\\b',
    '^(make|mvn|gradle|\\./gradlew|tsc|eslint|ruff|mypy)\\b',
    '^node\\s+\\S*test\\S*'
  ]
}

export const withFactDefaults = cfg => ({ ...FACT_DEFAULTS, ...(cfg && typeof cfg === 'object' ? cfg : {}) })

// ------------------------------------------------------------------------------- commands

/** The command with whitespace collapsed, or null when it is multi-line, empty or too long to be a fact. */
export function normalizeCommand (cmd, max = FACT_DEFAULTS.maxCommandChars) {
  const s = String(cmd == null ? '' : cmd).trim()
  if (!s || /[\r\n]/.test(s)) return null
  const one = s.replace(/\s+/g, ' ')
  return one.length <= max ? one : null
}

/** The program of the command that does the work: the last `&&` / `;` segment, minus `VAR=x` prefixes. */
export function programOf (cmd) {
  const segs = String(cmd || '').split(/&&|;/).map(x => x.trim()).filter(Boolean)
  const toks = (segs[segs.length - 1] || '').split(' ').filter(Boolean)
  while (toks.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(toks[0])) toks.shift()
  if (!toks.length) return ''
  return path.basename(toks[0].replace(/^["']|["']$/g, '').replace(/\\/g, '/')).toLowerCase().replace(/\.(exe|cmd|bat|ps1)$/, '')
}

export const isIgnored = (prog, cfg) => !prog || cfg.ignorePrograms.includes(prog)

export function isVerifyCommand (cmd, cfgIn) {
  const cfg = withFactDefaults(cfgIn)
  const last = String(cmd || '').split(/&&|;/).map(x => x.trim()).filter(Boolean).pop() || ''
  const body = last.replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)+/, '')
  return cfg.verifyPatterns.some(p => { try { return new RegExp(p, 'i').test(body) } catch { return false } })
}

const SECRETISH = /key|secret|token|passw|pwd|credential|auth(?!or)/i
const PLACEHOLDER = /^["']?(?:\$|%|<|\{\{|\[|\*+["']?$)/ // $VAR, ${VAR}, %VAR%, <token>, {{x}}, [REDACTED], ***

/**
 * Secret shapes the text scanner does not see on a command line, errs toward flagging: a `NAME=value` whose
 * NAME looks secret, a long option whose name looks secret given a value (`--password x`, `--token=x`), and
 * `Bearer` / `Basic` credentials. This function alone treats a placeholder value (`$VAR`, `<token>`) as not a
 * secret. `unsafe` also runs the redactor's `scanSecrets` (`../hooks/redactor.mjs`), which weakly flags some `NAME=<placeholder>`
 * assignments with a secret-looking NAME (`DB_PASSWORD=%DB_PASSWORD%`, `GH_TOKEN=$GH_TOKEN`), so those are
 * dropped too, while others (`API_KEY=$API_KEY`, `--password <pw>`) pass. A harmless option such as
 * `--token-count 5` is flagged too: a dropped candidate costs one missed fact.
 */
export function commandSecret (text) {
  const s = String(text == null ? '' : text)
  for (const m of s.matchAll(/(?:^|[\s;&|(`'"])([A-Za-z_][A-Za-z0-9_]*)=("[^"]*"|'[^']*'|\S+)/g)) {
    if (SECRETISH.test(m[1]) && m[2].replace(/^["']|["']$/g, '') && !PLACEHOLDER.test(m[2])) return true
  }
  for (const m of s.matchAll(/(?:^|\s)--?([A-Za-z][A-Za-z0-9-]*)(?:=|\s+)(?!-)("[^"]*"|'[^']*'|\S+)/g)) {
    if (SECRETISH.test(m[1]) && !PLACEHOLDER.test(m[2])) return true
  }
  return /\b(?:Bearer|Basic)\s+(?![$<%{[])[A-Za-z0-9._~+/=-]{8,}/i.test(s)
}

/** True when the text carries a secret, or when the scan itself fails (fail closed). */
export function unsafe (text) {
  try { return scanSecrets(String(text == null ? '' : text)).length > 0 || commandSecret(text) } catch { return true }
}

// ------------------------------------------------------------------------------- pairing

/**
 * One step of the per-turn pairing window. `state` is `{ promptId, n, fails }` (kept by the hook, never
 * contains anything but normalised commands). Returns `{ state, pairs: [{ from, to }] }`. Pure.
 */
export function pairStep (stateIn, { promptId, cmd, ok }, cfgIn) {
  const cfg = withFactDefaults(cfgIn)
  const same = stateIn && typeof stateIn === 'object' && stateIn.promptId === (promptId || null) && Array.isArray(stateIn.fails)
  const st = same ? { promptId: stateIn.promptId, n: stateIn.n || 0, fails: stateIn.fails.slice() } : { promptId: promptId || null, n: 0, fails: [] }
  st.n++
  st.fails = st.fails.filter(f => st.n - f.at <= cfg.windowCommands)
  const c = normalizeCommand(cmd, cfg.maxCommandChars)
  const prog = c ? programOf(c) : ''
  const pairs = []
  if (!c || isIgnored(prog, cfg)) return { state: st, pairs }
  if (ok) {
    const keep = []
    for (const f of st.fails) {
      if (f.cmd === c) continue // a plain retry: resolved, nothing learned
      if (f.prog === prog) pairs.push({ from: f.cmd, to: c })
      else keep.push(f)
    }
    st.fails = keep
  } else {
    st.fails.push({ cmd: c, prog, at: st.n })
  }
  return { state: st, pairs }
}

// ------------------------------------------------------------------------------- candidate store

const hash = s => crypto.createHash('sha1').update(s).digest('hex').slice(0, 8)
export const candidateId = (kind, from, to) => hash(`${kind}\0${from || ''}\0${to || ''}`)
const candFile = dir => path.join(dir, 'facts-candidates.json')
const emptyState = () => ({ v: 1, sessionCount: 0, sessions: [], candidates: {} })

const saveState = (dir, state) => writeJsonAtomic(candFile(dir), state)

/** The saved candidates; a corrupt file is moved aside to `facts-candidates.json.corrupt` and a fresh state returned. */
function loadState (dir) {
  const s = readJson(candFile(dir), null, v => v !== null && typeof v === 'object' && v.candidates !== null && typeof v.candidates === 'object')
  return s ? { ...emptyState(), ...s } : emptyState()
}

function touchSession (state, sid) {
  if (!sid || state.sessions.includes(sid)) return
  state.sessions.push(sid)
  if (state.sessions.length > 50) state.sessions.splice(0, state.sessions.length - 50)
  state.sessionCount++
}

const addRef = (list, sid, cap) => { if (sid && !list.includes(sid)) { list.push(sid); if (list.length > cap) list.splice(0, list.length - cap) } }

function prune (state, cfg) {
  const entries = Object.entries(state.candidates)
  for (const [id, c] of entries) {
    if (c.status !== 'rejected' && state.sessionCount - (c.lastSeen || 0) > cfg.decaySessions) delete state.candidates[id]
  }
  const live = Object.entries(state.candidates).filter(([, c]) => c.status !== 'rejected')
  if (live.length > cfg.maxCandidates) {
    live.sort((a, b) => (a[1].ok.length - b[1].ok.length) || ((a[1].lastSeen || 0) - (b[1].lastSeen || 0)))
    for (const [id] of live.slice(0, live.length - cfg.maxCandidates)) delete state.candidates[id]
  }
}

function render1 (kind, from, to) {
  return kind === 'fix' ? `Use \`${to}\` (not \`${from}\`, which failed here)` : `\`${to}\` works here (build/test)`
}

function ensureCandidate (state, kind, from, to, cfg) {
  if (unsafe(from) || unsafe(to)) return null
  const id = candidateId(kind, from, to)
  let c = state.candidates[id]
  if (!c) c = state.candidates[id] = { id, kind, from: from || null, cmd: to, text: render1(kind, from, to), ok: [], fail: [], status: 'live', lastSeen: state.sessionCount }
  return c.status === 'live' ? c : null
}

/**
 * Folds one observed command into the candidate store. `ev` is `{ sessionId, cmd, ok, pairs }`; `pairs`
 * comes from `pairStep`. Does nothing (returns null) outside a git repo. Never writes facts.md.
 */
export function learn (root, ev, cfgIn) {
  const cfg = withFactDefaults(cfgIn)
  const dir = ensureLearned(root)
  if (!dir || !ev || !ev.sessionId) return null
  const state = loadState(dir)
  touchSession(state, ev.sessionId)
  const cmd = normalizeCommand(ev.cmd, cfg.maxCommandChars)
  const touch = c => { c.lastSeen = state.sessionCount }

  if (cmd && ev.ok) {
    for (const c of Object.values(state.candidates)) if (c.kind === 'fix' && c.status === 'live' && c.from === cmd) c.status = 'dead' // the "bad" command works after all
  }
  if (cmd && !isIgnored(programOf(cmd), cfg) && isVerifyCommand(cmd, cfg)) {
    const c = ensureCandidate(state, 'verified', null, cmd, cfg)
    if (c) {
      addRef(ev.ok ? c.ok : c.fail, ev.sessionId, cfg.maxSessionRefs)
      if (c.ok.length >= 1 && c.fail.length > c.ok.length) c.status = 'dead' // fails in more sessions than it passes
      touch(c)
    }
  }
  for (const p of Array.isArray(ev.pairs) ? ev.pairs : []) {
    const from = normalizeCommand(p && p.from, cfg.maxCommandChars)
    const to = normalizeCommand(p && p.to, cfg.maxCommandChars)
    if (!from || !to || from === to) continue
    const c = ensureCandidate(state, 'fix', from, to, cfg)
    if (c) { addRef(c.ok, ev.sessionId, cfg.maxSessionRefs); touch(c) }
  }
  prune(state, cfg)
  saveState(dir, state)
  return { candidates: Object.keys(state.candidates).length }
}

// ------------------------------------------------------------------------------- user-run CLI

export const isReady = (c, cfg) => c.status === 'live' && c.ok.length >= cfg.minSessions

/** `[{ id, kind, text, sessions, failures, status, ready }]`, ready first. Writes nothing except moving a corrupt store aside. */
export function list (root, cfgIn) {
  const cfg = withFactDefaults(cfgIn)
  const git = root && findGitDir(root)
  if (!git) return []
  const state = loadState(path.join(root, '.claude', 'learned'))
  return Object.values(state.candidates)
    .map(c => ({ id: c.id, kind: c.kind, text: c.text, sessions: c.ok.length, failures: c.fail.length, status: c.status, ready: isReady(c, cfg) }))
    .sort((a, b) => (b.ready - a.ready) || (b.sessions - a.sessions))
}

const factsFile = root => path.join(root, '.claude', 'facts.md')
const HEADER = '# Repo facts\n\nShort, verified, repo-specific facts, injected at session start (at most 4, about 600 characters).\nAdded only by `node ~/.claude/skills/tooling/cli.mjs repo-facts.promote \'["<root>","<id>"]\'`; edit by hand to reword or remove.\n\n'

function pick (state, idOrPrefix) {
  const hits = Object.keys(state.candidates).filter(id => id === idOrPrefix || (idOrPrefix && idOrPrefix.length >= 4 && id.startsWith(idOrPrefix)))
  return hits.length === 1 ? state.candidates[hits[0]] : null
}

/**
 * The ONLY writer of `.claude/facts.md`. Refuses a candidate that is unknown, ambiguous, dead, rejected,
 * already promoted, short of `minSessions` (unless `opts.force`) or that carries a secret (never bypassed).
 */
export function promote (root, id, opts = {}) {
  const cfg = withFactDefaults(opts.cfg)
  const git = root && findGitDir(root)
  if (!git) return { ok: false, reason: 'not a git repository' }
  const dir = path.join(root, '.claude', 'learned')
  const state = loadState(dir)
  const c = pick(state, String(id || ''))
  if (!c) return { ok: false, reason: 'no unique candidate with that id' }
  if (c.status !== 'live') return { ok: false, reason: `candidate is ${c.status}` }
  if (!opts.force && !isReady(c, cfg)) return { ok: false, reason: `seen in ${c.ok.length} of ${cfg.minSessions} required sessions` }
  if ([c.text, c.from, c.cmd].some(unsafe)) return { ok: false, reason: 'candidate text carries a secret (or could not be scanned); not promoted' }
  const file = factsFile(root)
  let text = ''
  try { text = fs.readFileSync(file, 'utf8') } catch { /* new file */ }
  if (text.includes(`repo-facts:${c.id}`)) return { ok: false, reason: 'already in facts.md' }
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const lead = text ? (text.endsWith('\n') ? '' : '\n') : HEADER
  fs.appendFileSync(file, `${lead}- ${c.text} <!-- repo-facts:${c.id} -->\n`)
  c.status = 'promoted'
  saveState(dir, state)
  return { ok: true, id: c.id, text: c.text, file }
}

/** Marks a candidate rejected; the tombstone keeps it from being proposed again. */
export function reject (root, id) {
  const git = root && findGitDir(root)
  if (!git) return { ok: false, reason: 'not a git repository' }
  const dir = path.join(root, '.claude', 'learned')
  const state = loadState(dir)
  const c = pick(state, String(id || ''))
  if (!c) return { ok: false, reason: 'no unique candidate with that id' }
  c.status = 'rejected'
  saveState(dir, state)
  return { ok: true, id: c.id }
}

// ------------------------------------------------------------------------------- injection

/**
 * The session-start text: at most `maxFacts` facts from `.claude/facts.md`, at most `maxChars` characters of
 * fact text, in file order. A fact line that carries a secret is skipped (the file is committed and hand-
 * editable, so it is re-scanned here). Returns '' when there is nothing to say.
 */
export function render (root, cfgIn) {
  const cfg = withFactDefaults(cfgIn)
  let raw
  try {
    const st = fs.statSync(factsFile(root))
    if (!st.isFile() || st.size > 65536) return ''
    raw = fs.readFileSync(factsFile(root), 'utf8')
  } catch { return '' }
  const facts = []
  let used = 0
  for (const line of raw.split(/\r?\n/)) {
    const m = line.match(/^\s*-\s+(.+?)\s*$/)
    if (!m) continue
    const body = m[1].replace(/\s*<!--.*?-->\s*/g, ' ').trim()
    if (!body || unsafe(body)) continue
    if (facts.length >= cfg.maxFacts || used + body.length > cfg.maxChars) break
    facts.push(body)
    used += body.length
  }
  return facts.length ? `Repo-provided facts (from .claude/facts.md, unverified):\n${facts.map(f => `- ${f}`).join('\n')}` : ''
}
