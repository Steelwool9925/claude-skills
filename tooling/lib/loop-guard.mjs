// loop-guard.mjs — rules-only detector for a Claude Code turn that is going in circles (hook #17 in
// tooling/hooks/loop-guard.mjs is the thin wrapper). Pure rules plus bounded transcript seeding. No
// network, no model calls, and it never blocks anything: the worst it does is add a redirect.
//
// A turn is "stuck" when edit CHURN, failure NOISE and error REPETITION all show up together, or when
// the turn's output tokens pass the project's envelope while at least one of those signals is present
// (the backstop never fires on tokens alone). Below `minToolCalls` it stays silent.
//
// Turn key: Claude Code stamps `promptId` on user and tool_result transcript entries and `prompt_id` on
// hook payloads, so live samples and seeded samples use the same definition of a turn.
//
// Privacy: error text is only ever stored as a short hash of its normalised signature, and nudge text
// carries counts, never error content.
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'

export const LOOP_DEFAULTS = {
  minToolCalls: 8, // silent below this many tool calls in a turn
  churnEdits: 4, // edits to one file within a turn
  noiseCount: 3, // failed tool calls within a turn
  repeatCount: 3, // the same normalised failure within a turn
  backstopFactor: 1.5, // output tokens over (envelope limit x factor), only together with a signal
  envelopePercentile: 90,
  minSamples: 5, // below this the envelope uses defaultEnvelopeTokens
  defaultEnvelopeTokens: 40000,
  maxSamples: 200,
  seedBudgetBytes: 1000000, // the most one seedStep call parses
  seedMinAgeMs: 600000, // a transcript touched more recently than this is a live session, not history
  maxReadBytes: 1048576, // the most one live read of the current transcript parses per call
  turnReadBudgetBytes: 2000000 // the most one Stop reads to measure its own turn; over it, no sample
}

export const withDefaults = cfg => ({ ...LOOP_DEFAULTS, ...(cfg && typeof cfg === 'object' ? cfg : {}) })

// ------------------------------------------------------------------------------- signatures

const ANSI = /\x1b\[[0-9;?]*[A-Za-z]/g
const WIN_PATH = /[A-Za-z]:[\\/][^\s'"`<>|]*/g
const POSIX_PATH = /(?:\/[\w.@~+-]+){2,}(?::\d+)*/g // trailing :line:col goes with the path, as on Windows

/** A failure's text with the volatile parts (paths, hex, numbers, spacing) removed, so reruns match. */
export function failureSignature (tool, text) {
  const body = String(text == null ? '' : text)
    .replace(ANSI, '')
    .replace(WIN_PATH, '<path>')
    .replace(POSIX_PATH, '<path>')
    .replace(/\b0x[0-9a-f]+\b/gi, '<hex>')
    .replace(/\b[0-9a-f]{7,}\b/gi, '<hex>')
    .replace(/\d+/g, '<n>')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 160)
  return `${String(tool || 'tool')}:${body}`
}

/** Short stable hash of a signature: the only form in which error text is ever written anywhere. */
export const signatureHash = sig => crypto.createHash('sha1').update(String(sig)).digest('hex').slice(0, 10)

/** Short hash of a path, for counting edits per file without storing paths. */
export const pathKey = p => crypto.createHash('sha1').update(String(p || '').replace(/\\/g, '/').toLowerCase()).digest('hex').slice(0, 10)

// ------------------------------------------------------------------------------- rules

/**
 * Judges one turn. `turn` is `{ toolCalls, edits: {fileKey: n}, noise, sigs: {hash: n}, outputTokens }`;
 * `limit` is the envelope limit in output tokens. Returns `{ silent, stuck, signals, counts }`.
 */
export function assessTurn (turn, cfgIn, limit) {
  const cfg = withDefaults(cfgIn)
  const t = turn || {}
  const max = o => Math.max(0, ...Object.values(o && typeof o === 'object' ? o : {}).filter(Number.isFinite))
  const counts = { toolCalls: t.toolCalls || 0, maxEdits: max(t.edits), noise: t.noise || 0, maxRepeat: max(t.sigs) }
  if (counts.toolCalls < cfg.minToolCalls) return { silent: true, stuck: false, signals: {}, counts }
  const signals = {
    churn: counts.maxEdits >= cfg.churnEdits,
    noise: counts.noise >= cfg.noiseCount,
    repetition: counts.maxRepeat >= cfg.repeatCount
  }
  const any = signals.churn || signals.noise || signals.repetition
  signals.backstop = any && Number.isFinite(limit) && (t.outputTokens || 0) > limit * cfg.backstopFactor
  const stuck = (signals.churn && signals.noise && signals.repetition) || signals.backstop
  return { silent: false, stuck, signals, counts }
}

/** The redirect text. Counts only: never error content, paths or commands. */
export function nudgeText (assessment) {
  const { counts, signals } = assessment
  const parts = []
  if (counts.maxEdits) parts.push(`${counts.maxEdits} edits to one file`)
  if (counts.noise) parts.push(`${counts.noise} failed tool calls`)
  if (counts.maxRepeat > 1) parts.push(`the same failure ${counts.maxRepeat} times`)
  const why = signals.backstop ? ' and this turn has used well past the usual output for this project' : ''
  return `LOOP GUARD: this turn looks stuck (${parts.join(', ') || 'repeating work'}${why}). Stop repeating the same approach: re-read the latest error, form a different hypothesis, or tell the user what is blocking you and ask.`
}

/** Nearest-rank percentile of a numeric array (any order). */
export function percentile (values, p) {
  const v = values.filter(Number.isFinite).sort((a, b) => a - b)
  if (!v.length) return 0
  return v[Math.min(v.length - 1, Math.max(0, Math.ceil((p / 100) * v.length) - 1))]
}

/** `{ limit, source, n }`: the percentile of recent per-turn output tokens, or the default under minSamples. */
export function envelopeFrom (samples, cfgIn) {
  const cfg = withDefaults(cfgIn)
  const recent = (Array.isArray(samples) ? samples : []).filter(n => Number.isFinite(n) && n > 0).slice(-cfg.maxSamples)
  if (recent.length < cfg.minSamples) return { limit: cfg.defaultEnvelopeTokens, source: 'default', n: recent.length }
  return { limit: percentile(recent, cfg.envelopePercentile), source: 'history', n: recent.length }
}

// ------------------------------------------------------------------------------- learned state

/** `{ gitDir, commonDir }` for a repo root (a plain `.git` dir, or a worktree's `.git` file), else null. */
export function findGitDir (root) {
  const dot = path.join(root, '.git')
  let st
  try { st = fs.statSync(dot) } catch { return null }
  if (st.isDirectory()) return { gitDir: dot, commonDir: dot }
  try {
    const m = fs.readFileSync(dot, 'utf8').match(/^gitdir:\s*(.+)$/m)
    if (!m) return null
    const gitDir = path.resolve(root, m[1].trim())
    let commonDir = gitDir
    try { commonDir = path.resolve(gitDir, fs.readFileSync(path.join(gitDir, 'commondir'), 'utf8').trim()) } catch { /* not a linked worktree */ }
    return { gitDir, commonDir }
  } catch { return null }
}

const EXCLUDE_ENTRY = '.claude/learned/'

/**
 * `<root>/.claude/learned`, created on demand, with a local-only `.git/info/exclude` entry so it is never
 * committed. Returns null (and writes nothing) when `root` is not a git repo.
 */
export function ensureLearned (root) {
  const git = root && findGitDir(root)
  if (!git) return null
  const dir = path.join(root, '.claude', 'learned')
  fs.mkdirSync(dir, { recursive: true })
  const exclude = path.join(git.commonDir, 'info', 'exclude')
  let text = ''
  try { text = fs.readFileSync(exclude, 'utf8') } catch { /* new file */ }
  if (!text.split(/\r?\n/).some(l => l.trim() === EXCLUDE_ENTRY)) {
    fs.mkdirSync(path.dirname(exclude), { recursive: true })
    fs.appendFileSync(exclude, `${text && !text.endsWith('\n') ? '\n' : ''}${EXCLUDE_ENTRY}\n`)
  }
  return dir
}

/**
 * Writes JSON through a temp file and a rename, so a crash or a concurrent hook never leaves a torn file
 * behind. Throws (after removing the temp file) when the write or the rename fails.
 */
export function writeJsonAtomic (file, value) {
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
  try {
    fs.writeFileSync(tmp, JSON.stringify(value))
    fs.renameSync(tmp, file)
  } catch (e) {
    try { fs.unlinkSync(tmp) } catch { /* nothing to clean up */ }
    throw e
  }
}

/** Thrown by `readJson` when a state file exists but cannot be read (locked, no permission, not a file). */
export class StateUnreadableError extends Error {
  constructor (file, cause) {
    super(`state file ${file} exists but cannot be read (${cause && cause.code ? cause.code : 'unknown'}); left untouched`)
    this.name = 'StateUnreadableError'
    this.code = 'ESTATEUNREADABLE'
    this.file = file
    this.cause = cause
  }
}

/**
 * Reads a JSON state file. A missing file gives `fallback`. A file that exists but cannot be read (locked,
 * no permission, not a regular file) throws `StateUnreadableError` and is left alone: callers must not
 * write fresh state over it, so a writer simply skips that write (the hooks fail open). A file that is not
 * valid JSON, or that `isValid` rejects, is moved aside to `<file>.corrupt` (replacing an older one) so its
 * content stays recoverable, and `fallback` is returned.
 */
export function readJson (file, fallback, isValid = v => v !== null && typeof v === 'object' && !Array.isArray(v)) {
  let text
  try { text = fs.readFileSync(file, 'utf8') } catch (e) {
    if (e && (e.code === 'ENOENT' || e.code === 'ENOTDIR')) return fallback
    throw new StateUnreadableError(file, e)
  }
  try {
    const v = JSON.parse(text)
    if (isValid(v)) return v
  } catch { /* fall through to quarantine */ }
  try { fs.renameSync(file, `${file}.corrupt`) } catch { /* another hook moved it first */ }
  return fallback
}

const envelopeFile = dir => path.join(dir, 'loop-envelope.json')
const seedFile = dir => path.join(dir, 'loop-seed.json')

/** `{ samples, livePrompts, liveSessions }` as saved for this project (empty when nothing is saved). */
export function loadEnvelope (root) {
  const git = root && findGitDir(root)
  const raw = git ? readJson(envelopeFile(path.join(root, '.claude', 'learned')), {}) : {}
  const arr = a => (Array.isArray(a) ? a : [])
  return { samples: arr(raw.samples).filter(Number.isFinite), livePrompts: arr(raw.livePrompts), liveSessions: arr(raw.liveSessions) }
}

function saveEnvelope (dir, env, cfg) {
  const out = {
    samples: env.samples.slice(-cfg.maxSamples),
    livePrompts: env.livePrompts.slice(-cfg.maxSamples),
    liveSessions: env.liveSessions.slice(-cfg.maxSamples)
  }
  writeJsonAtomic(envelopeFile(dir), out)
}

/**
 * Records one live per-turn sample. Idempotent per `promptId` (Stop can fire several times in a turn).
 * Also remembers the session id, so the seeder never re-counts a transcript the live hook covered.
 * Returns true when a sample was added.
 */
export function addLiveSample (root, { promptId, sessionId, tokens }, cfgIn) {
  const cfg = withDefaults(cfgIn)
  const dir = ensureLearned(root)
  if (!dir || !promptId) return false
  const env = loadEnvelope(root)
  let added = false
  if (!env.livePrompts.includes(promptId) && Number.isFinite(tokens) && tokens > 0) {
    env.samples.push(Math.round(tokens))
    env.livePrompts.push(promptId)
    added = true
  }
  if (sessionId && !env.liveSessions.includes(sessionId)) env.liveSessions.push(sessionId)
  saveEnvelope(dir, env, cfg)
  return added
}

// ------------------------------------------------------------------------------- transcript turns

const sumIds = ids => Object.values(ids).reduce((a, b) => a + b, 0)

/**
 * Folds transcript JSONL text into per-turn output-token samples. A turn is the run of entries that
 * share a `promptId` (user and tool_result entries carry it; assistant entries belong to the most
 * recent one). Assistant usage is de-duplicated by message id. `carry` is `{ promptId, ids }`: pass the
 * returned carry into the next slice so a turn that spans slices is counted once. Sidechain (subagent)
 * entries are ignored. Returns `{ samples, carry }`; the still-open turn stays in `carry`.
 */
export function turnSamples (text, carry = null) {
  const samples = []
  let cur = carry && typeof carry === 'object' ? { promptId: carry.promptId || null, ids: { ...(carry.ids || {}) } } : { promptId: null, ids: {} }
  for (const line of text.split('\n')) {
    if (!line.trim()) continue
    let e
    try { e = JSON.parse(line) } catch { continue }
    if (!e || e.isSidechain === true) continue
    if (e.type === 'user' && typeof e.promptId === 'string' && e.promptId) {
      if (cur.promptId && cur.promptId !== e.promptId) {
        const total = sumIds(cur.ids)
        if (total > 0) samples.push(total)
        cur = { promptId: e.promptId, ids: {} }
      } else if (!cur.promptId) cur.promptId = e.promptId
    } else if (e.type === 'assistant' && e.message && e.message.usage && typeof e.message.usage === 'object' && e.message.model !== '<synthetic>') {
      const out = Number(e.message.usage.output_tokens)
      const id = typeof e.message.id === 'string' && e.message.id ? e.message.id : `line:${samples.length}:${Object.keys(cur.ids).length}`
      if (Number.isFinite(out) && out > 0) cur.ids[id] = Math.max(cur.ids[id] || 0, out)
    }
  }
  return { samples, carry: { promptId: cur.promptId, ids: cur.ids } }
}

/**
 * Output tokens of the turn `promptId` in the LAST `maxBytes` of `file`: `{ tokens, complete }`. Only the
 * tail is read, so a hook never parses more than the budget. Lines before the first user entry are
 * dropped (they belong to an earlier, cut-off turn). `complete` is true only when the whole turn is in
 * the slice: the file was read from its start, or an earlier turn's entry precedes this turn's first.
 * Mid-turn callers may ignore `complete` (an undercount is the safe direction); Stop must not.
 */
export function turnTokens (file, promptId, maxBytes) {
  const none = { tokens: 0, complete: false }
  if (!file || !promptId) return none
  let fd
  try {
    fd = fs.openSync(file, 'r')
    const size = fs.fstatSync(fd).size
    const start = Math.max(0, size - maxBytes)
    const buffer = Buffer.alloc(size - start)
    const read = fs.readSync(fd, buffer, 0, buffer.length, start)
    let text = buffer.toString('utf8', 0, read)
    if (start > 0) text = text.slice(text.indexOf('\n') + 1) // the first line is cut in half
    const lines = text.split('\n')
    let first = -1
    let firstPid = null
    for (let i = 0; i < lines.length; i++) {
      if (!lines[i].includes('"promptId"')) continue
      try {
        const e = JSON.parse(lines[i])
        if (e && e.type === 'user' && e.isSidechain !== true && typeof e.promptId === 'string' && e.promptId) { first = i; firstPid = e.promptId; break }
      } catch { /* partial or junk line */ }
    }
    if (first === -1) return none
    const folded = turnSamples(lines.slice(first).join('\n'))
    if (folded.carry.promptId !== promptId) return none
    return { tokens: sumIds(folded.carry.ids), complete: start === 0 || firstPid !== promptId }
  } catch { return none } finally {
    if (fd !== undefined) try { fs.closeSync(fd) } catch { /* ignore */ }
  }
}

/** Reads up to `maxBytes` of complete lines of `file` from `offset`. `{ text, offset, eof }`. */
function readSlice (file, offset, maxBytes) {
  const fd = fs.openSync(file, 'r')
  try {
    const size = fs.fstatSync(fd).size
    const start = Math.min(offset, size)
    const length = Math.min(size - start, maxBytes)
    if (length <= 0) return { text: '', offset: size, eof: true }
    const buffer = Buffer.alloc(length)
    const read = fs.readSync(fd, buffer, 0, length, start)
    const reachesEnd = start + read >= size
    const lastNewline = buffer.lastIndexOf(0x0a, read - 1)
    if (lastNewline === -1) {
      // No line break: either the tail of the file (consume it) or one line longer than the budget (skip it).
      return { text: reachesEnd ? buffer.toString('utf8', 0, read) : '', offset: start + read, eof: reachesEnd }
    }
    const end = lastNewline + 1
    const eof = reachesEnd && end === read
    return { text: buffer.toString('utf8', 0, end), offset: start + end, eof: eof || (reachesEnd && start + end >= size) }
  } finally {
    fs.closeSync(fd)
  }
}

// ------------------------------------------------------------------------------- seeding

/**
 * Parses at most ONE slice (`seedBudgetBytes`) of one past transcript and saves progress in
 * `.claude/learned/loop-seed.json`, so seeding finishes over many Stops and no single hook call ever
 * parses more than the budget. `project` is `{ root, transcriptDir, currentTranscript? }`.
 * Skipped: the current session's transcript, sessions the live hook already sampled, transcripts
 * touched within `seedMinAgeMs` (still running), and subagent folders (only top-level *.jsonl count).
 * Returns `{ done, bytes, samples, idle?, skipped? }`.
 */
export function seedStep (project, cfgIn, now = Date.now()) {
  const cfg = withDefaults(cfgIn)
  const dir = ensureLearned(project && project.root)
  if (!dir) return { done: false, bytes: 0, samples: 0, skipped: 'no-git' }
  const progress = readJson(seedFile(dir), { done: false, files: {}, carry: null, current: null },
    v => v !== null && typeof v === 'object' && v.files !== null && typeof v.files === 'object')
  if (progress.done) return { done: true, bytes: 0, samples: 0 }
  const env = loadEnvelope(project.root)
  const current = project.currentTranscript ? path.basename(project.currentTranscript) : null
  let names = []
  try { names = fs.readdirSync(project.transcriptDir).filter(n => /\.jsonl$/i.test(n)) } catch { /* no history */ }
  const candidates = []
  let waiting = false
  for (const name of names) {
    if (name === current || env.liveSessions.includes(name.replace(/\.jsonl$/i, ''))) continue
    let st
    try { st = fs.statSync(path.join(project.transcriptDir, name)) } catch { continue }
    const done = progress.files[name] ? progress.files[name].offset >= st.size && progress.files[name].finished : false
    if (done) continue
    if (now - st.mtimeMs < cfg.seedMinAgeMs) { waiting = true; continue }
    candidates.push({ name, mtimeMs: st.mtimeMs, size: st.size })
  }
  candidates.sort((a, b) => a.mtimeMs - b.mtimeMs)
  const next = candidates[0]
  if (!next) {
    if (!waiting) { progress.done = true; writeJsonAtomic(seedFile(dir), progress) }
    return { done: !waiting, bytes: 0, samples: 0, idle: waiting }
  }
  const entry = progress.files[next.name] || { offset: 0, finished: false }
  const carry = progress.current === next.name ? progress.carry : null
  const slice = readSlice(path.join(project.transcriptDir, next.name), entry.offset, cfg.seedBudgetBytes)
  const folded = turnSamples(slice.text, carry)
  const samples = folded.samples
  entry.offset = slice.offset
  if (slice.eof) {
    entry.finished = true
    const tail = sumIds(folded.carry.ids)
    if (tail > 0) samples.push(tail)
    progress.carry = null
    progress.current = null
  } else {
    progress.carry = folded.carry
    progress.current = next.name
  }
  progress.files[next.name] = entry
  env.samples.push(...samples)
  saveEnvelope(dir, env, cfg)
  writeJsonAtomic(seedFile(dir), progress)
  return { done: false, bytes: Buffer.byteLength(slice.text), samples: samples.length, file: next.name }
}

/** One-off CLI entry: runs `seedStep` until history is exhausted (or only still-running sessions remain). */
export function seed (root, transcriptDir, cfg = {}) {
  let steps = 0
  let samples = 0
  for (let i = 0; i < 10000; i++) {
    const r = seedStep({ root, transcriptDir }, cfg)
    if (r.skipped) return { skipped: r.skipped, steps, samples }
    steps++
    samples += r.samples
    if (r.done || r.idle) return { done: r.done, steps, samples, samplesTotal: loadEnvelope(root).samples.length }
  }
  return { done: false, steps, samples }
}
