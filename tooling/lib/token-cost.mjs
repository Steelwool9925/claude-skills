// token-cost.mjs — turns a Claude Code transcript's per-message `usage` into an effective cost
// (cache reads and writes priced separately from plain input). Reporting only: it never gates
// anything, and the 350k per-milestone ceiling stays output-token based. No network, no model calls.
//
// Prices come from `pricing` in tooling/config/complexity-scoring.json (mirrored in
// _shared/complexity-scoring.md and kept equal by drift-guard.test.mjs), keyed by exact model ID.
// An ID that is not listed is priced with the `fallback` row and flagged `priced_by: 'fallback'`.
//
// Transcript facts this relies on (checked on real transcripts):
// - the same assistant `message.id` is written on several lines, so usage is de-duplicated by id;
// - duplicates carry identical usage, but if they ever differ the larger value per field wins;
// - subagent transcripts live beside the session file in `<session-id>/subagents/agent-*.jsonl`.
import fs from 'node:fs'
import path from 'node:path'
import { loadConfig } from './complexity-scoring.mjs'

const FIELDS = ['input', 'output', 'cacheRead', 'write5m', 'write1h']
let anonymousSeq = 0

const count = v => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0)

/**
 * Maps a raw `message.usage` object to `{ input, output, cacheRead, write5m, write1h }` (token
 * counts). The 1-hour cache write count comes from `cache_creation.ephemeral_1h_input_tokens`; the
 * rest of `cache_creation_input_tokens` is the 5-minute write. Missing or bad numbers count as 0.
 */
export function normalizeUsage (usage) {
  const u = usage && typeof usage === 'object' ? usage : {}
  const cc = u.cache_creation && typeof u.cache_creation === 'object' ? u.cache_creation : {}
  const write1h = count(cc.ephemeral_1h_input_tokens)
  const totalWrite = u.cache_creation_input_tokens !== undefined
    ? count(u.cache_creation_input_tokens)
    : write1h + count(cc.ephemeral_5m_input_tokens)
  return {
    input: count(u.input_tokens),
    output: count(u.output_tokens),
    cacheRead: count(u.cache_read_input_tokens),
    write5m: Math.max(0, totalWrite - write1h),
    write1h
  }
}

/**
 * Parses transcript JSONL text into one record per usage-bearing assistant line:
 * `{ key, model, usage, sidechain }`. Malformed lines, non-assistant lines, lines without usage and
 * `<synthetic>` placeholder messages are skipped. Records are NOT de-duplicated across lines: use
 * `foldRecords` (or `parseUsage`) for that. A line with no `message.id` gets a unique key.
 */
export function parseLines (text) {
  const records = []
  for (const line of text.split('\n')) {
    if (!line.trim()) continue
    let entry
    try { entry = JSON.parse(line) } catch { continue }
    if (!entry || entry.type !== 'assistant' || !entry.message || typeof entry.message.usage !== 'object' || entry.message.usage === null) continue
    const message = entry.message
    if (message.model === '<synthetic>') continue
    records.push({
      key: typeof message.id === 'string' && message.id ? message.id : `anonymous:${anonymousSeq++}`,
      model: typeof message.model === 'string' && message.model ? message.model : 'unknown',
      usage: normalizeUsage(message.usage),
      sidechain: entry.isSidechain === true
    })
  }
  return records
}

/**
 * Merges `records` into `byKey` (a Map) in place: a repeated key keeps the larger count per field.
 * Returns the same Map. Callers that read a transcript in slices keep one Map across slices.
 */
export function foldRecords (byKey, records) {
  for (const record of records) {
    const existing = byKey.get(record.key)
    if (!existing) { byKey.set(record.key, { ...record, usage: { ...record.usage } }); continue }
    for (const f of FIELDS) existing.usage[f] = Math.max(existing.usage[f], record.usage[f])
  }
  return byKey
}

/** De-duplicated usage records of a transcript's text. */
export function parseUsage (text) {
  return [...foldRecords(new Map(), parseLines(text)).values()]
}

/**
 * Reads only the new complete lines of `file` from byte `offset`. Returns `{ records, offset }`
 * where `offset` is the byte position after the last complete line consumed (pass it back next
 * time, so each byte is parsed at most once). A trailing partial line is left for the next call.
 * A file that shrank below `offset` is read again from the start. `maxBytes` caps one read; a
 * single line longer than the cap makes no progress, so keep the cap well above one line.
 */
export function readUsageSince (file, offset = 0, maxBytes = Infinity) {
  const fd = fs.openSync(file, 'r')
  try {
    const size = fs.fstatSync(fd).size
    const start = size < offset ? 0 : offset
    const length = Math.min(size - start, maxBytes)
    if (length <= 0) return { records: [], offset: start }
    const buffer = Buffer.alloc(length)
    const read = fs.readSync(fd, buffer, 0, length, start)
    const lastNewline = buffer.lastIndexOf(0x0a, read - 1)
    if (lastNewline === -1) return { records: [], offset: start }
    return { records: parseLines(buffer.toString('utf8', 0, lastNewline + 1)), offset: start + lastNewline + 1 }
  } finally {
    fs.closeSync(fd)
  }
}

/** `{ rates, priced_by }` for a model ID: its own row (`exact`) or the `fallback` row (`fallback`). */
export function priceFor (model, config = loadConfig()) {
  const { models, fallback } = config.pricing
  if (Object.prototype.hasOwnProperty.call(models, model)) return { rates: models[model], priced_by: 'exact' }
  return { rates: fallback, priced_by: 'fallback' }
}

/** The rate row one request is billed at: the model's `longContext` row when its prompt exceeds the threshold. */
function ratesFor (row, usage) {
  const tier = row.longContext
  const prompt = usage.input + usage.cacheRead + usage.write5m + usage.write1h
  return tier && prompt > tier.thresholdTokens ? tier : row
}

/** Cost of one request in micro-dollars (tokens times USD per million tokens). */
export function messageMicroUsd (usage, row) {
  const r = ratesFor(row, usage)
  return usage.input * r.input + usage.output * r.output + usage.cacheRead * r.cacheRead +
    usage.write5m * r.cacheWrite5m + usage.write1h * r.cacheWrite1h
}

/**
 * Prices de-duplicated `records`, one line per model:
 * `{ model, messages, input, output, cacheRead, write5m, write1h, usd, priced_by }`, sorted by model.
 * Money is rounded once per line to whole nano-dollars, then summed as integers into `usd`.
 */
export function effectiveCost (records, config = loadConfig()) {
  const byModel = new Map()
  for (const { model, usage } of records) {
    let line = byModel.get(model)
    if (!line) {
      const { rates, priced_by: pricedBy } = priceFor(model, config)
      line = { model, messages: 0, input: 0, output: 0, cacheRead: 0, write5m: 0, write1h: 0, micro: 0, rates, priced_by: pricedBy }
      byModel.set(model, line)
    }
    line.messages++
    for (const f of FIELDS) line[f] += usage[f]
    line.micro += messageMicroUsd(usage, line.rates)
  }
  let nano = 0
  const lines = [...byModel.values()].sort((a, b) => (a.model < b.model ? -1 : a.model > b.model ? 1 : 0)).map(l => {
    const lineNano = Math.round(l.micro * 1000)
    nano += lineNano
    const { micro, rates, ...rest } = l
    return { ...rest, usd: lineNano / 1e9 }
  })
  return { lines, usd: nano / 1e9 }
}

/** Absolute paths of the subagent transcripts that belong to the session file `transcriptPath`. */
export function subagentFiles (transcriptPath) {
  const dir = path.join(path.dirname(transcriptPath), path.basename(transcriptPath, '.jsonl'), 'subagents')
  let names
  try { names = fs.readdirSync(dir) } catch { return [] }
  return names.filter(n => /^agent-.*\.jsonl$/.test(n)).sort().map(n => path.join(dir, n))
}

/**
 * Effective cost of a whole session: the main transcript and each subagent transcript priced
 * separately (a subagent often runs a cheaper model), plus totals. Returns
 * `{ lines: [{ source, model, ...counts, usd, priced_by }], output_tokens, usd, fallback_models }`
 * where `source` is `main` or the subagent file's name. Throws if the main file cannot be read.
 */
export function sessionCost (transcriptPath, config = loadConfig()) {
  const sources = [{ source: 'main', file: transcriptPath }]
  for (const file of subagentFiles(transcriptPath)) sources.push({ source: path.basename(file, '.jsonl'), file })
  const lines = []
  let nano = 0
  let outputTokens = 0
  const fallbackModels = new Set()
  for (const { source, file } of sources) {
    const { records } = readUsageSince(file)
    const cost = effectiveCost([...foldRecords(new Map(), records).values()], config)
    for (const line of cost.lines) {
      lines.push({ source, ...line })
      nano += Math.round(line.usd * 1e9)
      outputTokens += line.output
      if (line.priced_by === 'fallback') fallbackModels.add(line.model)
    }
  }
  return { lines, output_tokens: outputTokens, usd: nano / 1e9, fallback_models: [...fallbackModels].sort() }
}
