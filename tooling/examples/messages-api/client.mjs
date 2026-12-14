// client.mjs — a dependency-free example of the Claude Messages API: a request builder with prompt caching, a
// retrying sender, an SSE stream assembler and a tool-use loop. Node 14.8+ (node:https, no fetch, no SDK).
//
// Everything that touches the network goes through an injected `transport`, so the tests replay fixtures and
// never call the API. The one real transport (`httpsTransport`) reads the key from ANTHROPIC_API_KEY only: it is
// never taken from a file, and nothing here logs it. Model IDs come from the repo's model table
// (tooling/config/complexity-scoring.json, mirrored from _shared/complexity-scoring.md), never a literal here.
//
// Wire shapes follow the public Messages API:
//   POST /v1/messages   headers x-api-key, anthropic-version, content-type: application/json
//   body { model, max_tokens, system, tools, messages, stream }
//   a tool call ends the turn with stop_reason "tool_use"; the reply is a user message whose content is
//   tool_result blocks (one per tool_use id, all in the SAME message, before any other content)
//   streaming events: message_start, content_block_start, content_block_delta (text_delta | input_json_delta),
//   content_block_stop, message_delta (stop_reason, cumulative usage), message_stop; also ping and error
//   prompt caching: `cache_control: { type: 'ephemeral' }` on a block caches everything up to and including it
import https from 'node:https'
import { modelInfo } from '../../lib/complexity-scoring.mjs'
import { normalizeUsage, priceFor, messageMicroUsd } from '../../lib/token-cost.mjs'

export const API_VERSION = '2023-06-01'
export const API_HOST = 'api.anthropic.com'
export const API_PATH = '/v1/messages'

/** The model ID for a tier of the repo's model table (`sonnet5`, `opus5`). */
export const modelId = (tier = 'sonnet5') => modelInfo(tier).id

export class ApiError extends Error {
  constructor (message, { status, type, retryAfterMs } = {}) {
    super(message)
    this.name = 'ApiError'
    this.status = status
    this.type = type
    this.retryAfterMs = retryAfterMs
  }
}

// ----------------------------------------------------------------------------- request

const EPHEMERAL = { type: 'ephemeral' }

/**
 * The request body. With `cache` (default), the last system block and the last tool definition carry
 * `cache_control`, so the stable prefix (tools, then system) is cached and only the conversation re-bills at full
 * price. A tool's `run` handler is local and is stripped from what goes on the wire.
 */
export function buildRequest ({ model, system, tools, messages, maxTokens = 1024, stream = false, cache = true }) {
  if (!model) throw new Error('buildRequest: model is required')
  if (!Array.isArray(messages) || messages.length === 0) throw new Error('buildRequest: messages must be a non-empty array')
  const body = { model, max_tokens: maxTokens, messages }
  if (system) {
    const blocks = typeof system === 'string' ? [{ type: 'text', text: system }] : system.map(b => ({ ...b }))
    if (cache && blocks.length) blocks[blocks.length - 1].cache_control = EPHEMERAL
    body.system = blocks
  }
  if (tools && tools.length) {
    body.tools = tools.map(({ run, ...def }) => ({ ...def }))
    if (cache) body.tools[body.tools.length - 1].cache_control = EPHEMERAL
  }
  if (stream) body.stream = true
  return body
}

// ----------------------------------------------------------------------------- streaming

/** Server-sent events text -> [{ event, data }]. Comment lines and `ping` events are dropped. */
export function parseSSE (text) {
  const events = []
  for (const block of String(text).replace(/\r\n/g, '\n').split('\n\n')) {
    let event = 'message'
    const data = []
    for (const line of block.split('\n')) {
      if (line.startsWith(':')) continue
      if (line.startsWith('event:')) event = line.slice(6).trim()
      else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''))
    }
    if (!data.length || event === 'ping') continue
    let parsed
    try { parsed = JSON.parse(data.join('\n')) } catch { throw new ApiError(`malformed SSE data for event "${event}"`) }
    events.push({ event, data: parsed })
  }
  return events
}

/**
 * Folds stream events into the same shape a non-streaming call returns: { id, model, role, content,
 * stop_reason, usage }. Text arrives as `text_delta`s, a tool call's input as `input_json_delta` fragments that
 * only parse once the block stops. An `error` event throws; a stream that ends without `message_stop` is
 * truncated and throws too (a half message must never be mistaken for a finished one).
 */
export function collectStream (events) {
  let message = null
  const blocks = []
  const json = []
  let stopped = false
  for (const { event, data } of events) {
    if (event === 'error') throw new ApiError((data.error && data.error.message) || 'stream error', { type: data.error && data.error.type })
    if (event === 'message_start') message = { ...data.message, content: [], usage: { ...(data.message.usage || {}) } }
    else if (!message) throw new ApiError(`stream event "${event}" arrived before message_start`)
    else if (event === 'content_block_start') { blocks[data.index] = { ...data.content_block }; json[data.index] = '' }
    else if (event === 'content_block_delta') {
      const b = blocks[data.index]
      const d = data.delta
      if (!b) throw new ApiError(`delta for unknown content block ${data.index}`)
      if (d.type === 'text_delta') b.text = (b.text || '') + d.text
      else if (d.type === 'input_json_delta') json[data.index] += d.partial_json
      else if (d.type === 'thinking_delta') b.thinking = (b.thinking || '') + d.thinking
      else if (d.type === 'signature_delta') b.signature = d.signature
    } else if (event === 'content_block_stop') {
      const b = blocks[data.index]
      if (b && b.type === 'tool_use') {
        try { b.input = json[data.index] === '' ? {} : JSON.parse(json[data.index]) } catch { throw new ApiError(`tool_use "${b.name}" input was not valid JSON`) }
      }
    } else if (event === 'message_delta') {
      if (data.delta && data.delta.stop_reason !== undefined) message.stop_reason = data.delta.stop_reason
      Object.assign(message.usage, data.usage || {}) // usage in message_delta is cumulative
    } else if (event === 'message_stop') stopped = true
  }
  if (!message || !stopped) throw new ApiError('stream ended before message_stop')
  message.content = blocks.filter(Boolean)
  return message
}

// ----------------------------------------------------------------------------- sending

const RETRYABLE = new Set([408, 429, 500, 502, 503, 504, 529])
const sleepReal = ms => new Promise(resolve => setTimeout(resolve, ms))

/** The real transport: one HTTPS POST. Resolves { status, headers, text }; the key is read here, from the environment only. */
export function httpsTransport (env = process.env) {
  return req => new Promise((resolve, reject) => {
    const key = env.ANTHROPIC_API_KEY
    if (!key) return reject(new Error('ANTHROPIC_API_KEY is not set'))
    const r = https.request({ host: API_HOST, path: req.path, method: req.method, headers: { ...req.headers, 'x-api-key': key } }, res => {
      const chunks = []
      res.on('data', c => chunks.push(c))
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') }))
    })
    r.on('error', reject)
    r.end(req.body)
  })
}

/**
 * A `send(body)` that POSTs one request and returns the assembled message. Retries 408/429/5xx/529 up to
 * `retries` times, waiting for `retry-after` when the server sends it, else 0.5s, 1s, 2s…; any other non-2xx
 * throws an ApiError carrying the status and the API's error type at once.
 */
export function createClient ({ transport = httpsTransport(), retries = 2, sleep = sleepReal } = {}) {
  return async function send (body) {
    const req = { method: 'POST', path: API_PATH, headers: { 'content-type': 'application/json', 'anthropic-version': API_VERSION }, body: JSON.stringify(body) }
    for (let attempt = 0; ; attempt++) {
      const res = await transport(req)
      if (res.status >= 200 && res.status < 300) return body.stream ? collectStream(parseSSE(res.text)) : JSON.parse(res.text)
      let detail = {}
      try { detail = JSON.parse(res.text).error || {} } catch { /* a non-JSON error body has no detail */ }
      const ra = Number((res.headers || {})['retry-after'])
      const err = new ApiError(detail.message || `HTTP ${res.status}`, { status: res.status, type: detail.type, retryAfterMs: Number.isFinite(ra) ? ra * 1000 : undefined })
      if (!RETRYABLE.has(res.status) || attempt >= retries) throw err
      await sleep(err.retryAfterMs !== undefined ? err.retryAfterMs : 500 * 2 ** attempt)
    }
  }
}

// ----------------------------------------------------------------------------- tool loop

const toolText = v => (typeof v === 'string' ? v : JSON.stringify(v === undefined ? null : v))

/**
 * Runs the conversation until the model stops asking for tools. Each `tool_use` block is answered by the tool of
 * that name (`tools[i].run(input)`); a thrown error or an unknown tool becomes a `tool_result` with `is_error: true`
 * so the model can recover, rather than aborting the loop. `maxTurns` stops a model that never finishes. A
 * `pause_turn` (server-side tools) is resumed by sending the conversation back unchanged. The caller's `messages`
 * array is never mutated. Returns { message, messages, turns, usages, usd }: `usd` prices each request at its own
 * rates (cache reads and writes separate) and sums them.
 */
export async function runToolLoop ({ send, model, system, tools = [], messages, maxTokens, stream, cache, maxTurns = 8 }) {
  const convo = messages.map(m => ({ ...m }))
  const usages = []
  for (let turn = 1; turn <= maxTurns; turn++) {
    const res = await send(buildRequest({ model, system, tools, messages: convo, maxTokens, stream, cache }))
    usages.push(res.usage || {})
    convo.push({ role: 'assistant', content: res.content })
    if (res.stop_reason === 'pause_turn') continue
    if (res.stop_reason !== 'tool_use') return { message: res, messages: convo, turns: turn, usages, usd: usdFor(model, usages) }
    const results = []
    for (const block of res.content.filter(b => b.type === 'tool_use')) {
      const tool = tools.find(t => t.name === block.name)
      if (!tool || typeof tool.run !== 'function') { results.push({ type: 'tool_result', tool_use_id: block.id, content: `unknown tool: ${block.name}`, is_error: true }); continue }
      try { results.push({ type: 'tool_result', tool_use_id: block.id, content: toolText(await tool.run(block.input)) }) } catch (e) {
        results.push({ type: 'tool_result', tool_use_id: block.id, content: String(e && e.message ? e.message : e), is_error: true })
      }
    }
    convo.push({ role: 'user', content: results })
  }
  throw new Error(`tool loop did not finish within ${maxTurns} turns`)
}

/** USD for a list of per-request usages: each request is priced at its own rates (cache reads and writes separate). */
export function usdFor (model, usages) {
  const { rates } = priceFor(model)
  return usages.reduce((micro, u) => micro + messageMicroUsd(normalizeUsage(u), rates), 0) / 1e6
}
