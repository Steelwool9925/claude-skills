// Tests for the Messages API example. Fixtures are shaped from the public API docs (not recorded from a live call)
// and replayed through an injected transport: no network, no key, no cost.
import { test } from '../../../map-codebase/harness.mjs'
import assert from 'node:assert/strict'
import * as C from './client.mjs'
import { loadConfig } from '../../lib/complexity-scoring.mjs'

const MODEL = C.modelId()

/** A transport that replays `responses` in order and records every request it receives. */
function replay (...responses) {
  const seen = []
  const transport = async req => { seen.push(req); const r = responses.shift(); if (!r) throw new Error('no more fixtures'); return r }
  return { transport, seen }
}
const ok = (message, headers = {}) => ({ status: 200, headers, text: JSON.stringify(message) })
const fail = (status, type, message, headers = {}) => ({ status, headers, text: JSON.stringify({ type: 'error', error: { type, message } }) })
const msg = (content, stop_reason, usage = { input_tokens: 10, output_tokens: 5 }) => ({ id: 'msg_1', type: 'message', role: 'assistant', model: MODEL, content, stop_reason, usage })
const text = t => ({ type: 'text', text: t })
const toolUse = (id, name, input) => ({ type: 'tool_use', id, name, input })
const sse = events => events.map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`).join('')

// ----------------------------------------------------------------------------- model + request

test('modelId: comes from the repo model table, not a literal', () => {
  assert.equal(C.modelId('sonnet5'), loadConfig().models.sonnet5.id)
  assert.equal(C.modelId('opus5'), loadConfig().models.opus5.id)
  assert.throws(() => C.modelId('nope'), /unknown model tier/)
})

test('buildRequest: caches the last system block and the last tool, strips local handlers', () => {
  const tools = [{ name: 'a', description: 'A', input_schema: { type: 'object' }, run: () => 1 }, { name: 'b', description: 'B', input_schema: { type: 'object' } }]
  const body = C.buildRequest({ model: MODEL, system: 'You are terse.', tools, messages: [{ role: 'user', content: 'hi' }] })
  assert.deepEqual(body.system, [{ type: 'text', text: 'You are terse.', cache_control: { type: 'ephemeral' } }])
  assert.equal(body.tools[0].cache_control, undefined)
  assert.deepEqual(body.tools[1].cache_control, { type: 'ephemeral' })
  assert.ok(body.tools.every(t => !('run' in t)))
  assert.equal(body.max_tokens, 1024)
  assert.equal(body.stream, undefined)
  assert.equal(typeof tools[0].run, 'function') // the caller's tools are untouched
})

test('buildRequest: block-array system, cache off, stream on', () => {
  const sys = [{ type: 'text', text: 'one' }, { type: 'text', text: 'two' }]
  const body = C.buildRequest({ model: MODEL, system: sys, messages: [{ role: 'user', content: 'x' }], cache: false, stream: true, maxTokens: 50 })
  assert.equal(body.system[1].cache_control, undefined)
  assert.equal(body.stream, true)
  assert.equal(body.max_tokens, 50)
  const cached = C.buildRequest({ model: MODEL, system: sys, messages: [{ role: 'user', content: 'x' }] })
  assert.equal(cached.system[0].cache_control, undefined)
  assert.ok(cached.system[1].cache_control)
  assert.equal(sys[1].cache_control, undefined) // the caller's blocks are not mutated
})

test('buildRequest: rejects a missing model and empty messages', () => {
  assert.throws(() => C.buildRequest({ messages: [{ role: 'user', content: 'x' }] }), /model is required/)
  assert.throws(() => C.buildRequest({ model: MODEL, messages: [] }), /non-empty/)
})

// ----------------------------------------------------------------------------- streaming

const STREAM = sse([
  ['message_start', { type: 'message_start', message: { id: 'msg_s', type: 'message', role: 'assistant', model: MODEL, content: [], stop_reason: null, usage: { input_tokens: 25, output_tokens: 1, cache_read_input_tokens: 100 } } }],
  ['content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }],
  ['ping', { type: 'ping' }],
  ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Checking ' } }],
  ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'the weather.' } }],
  ['content_block_stop', { type: 'content_block_stop', index: 0 }],
  ['content_block_start', { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'toolu_1', name: 'get_weather', input: {} } }],
  ['content_block_delta', { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"city": "Pre' } }],
  ['content_block_delta', { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: 'toria"}' } }],
  ['content_block_stop', { type: 'content_block_stop', index: 1 }],
  ['message_delta', { type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 42 } }],
  ['message_stop', { type: 'message_stop' }]
])

test('parseSSE: events in order, ping and comments dropped, CRLF accepted', () => {
  const events = C.parseSSE(STREAM)
  assert.deepEqual(events.map(e => e.event).slice(0, 3), ['message_start', 'content_block_start', 'content_block_delta'])
  assert.ok(!events.some(e => e.event === 'ping'))
  assert.equal(C.parseSSE(': keepalive\r\n\r\nevent: message_stop\r\ndata: {"type":"message_stop"}\r\n\r\n').length, 1)
  assert.throws(() => C.parseSSE('event: x\ndata: {not json\n\n'), /malformed SSE/)
})

test('collectStream: assembles text, a fragmented tool input, stop_reason and cumulative usage', () => {
  const m = C.collectStream(C.parseSSE(STREAM))
  assert.deepEqual(m.content, [text('Checking the weather.'), toolUse('toolu_1', 'get_weather', { city: 'Pretoria' })])
  assert.equal(m.stop_reason, 'tool_use')
  assert.deepEqual(m.usage, { input_tokens: 25, output_tokens: 42, cache_read_input_tokens: 100 })
  assert.equal(m.id, 'msg_s')
})

test('collectStream: a tool call with no arguments has input {}', () => {
  const m = C.collectStream(C.parseSSE(sse([
    ['message_start', { type: 'message_start', message: { id: 'm', role: 'assistant', content: [], usage: {} } }],
    ['content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 't', name: 'now', input: {} } }],
    ['content_block_stop', { type: 'content_block_stop', index: 0 }],
    ['message_delta', { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 3 } }],
    ['message_stop', { type: 'message_stop' }]
  ])))
  assert.deepEqual(m.content[0].input, {})
})

test('collectStream: an error event, a truncated stream and an orphan delta all throw', () => {
  const start = ['message_start', { type: 'message_start', message: { id: 'm', role: 'assistant', content: [], usage: {} } }]
  assert.throws(() => C.collectStream(C.parseSSE(sse([start, ['error', { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } }]]))), /Overloaded/)
  assert.throws(() => C.collectStream(C.parseSSE(sse([start]))), /before message_stop/)
  assert.throws(() => C.collectStream(C.parseSSE(sse([['content_block_start', { index: 0, content_block: { type: 'text' } }]]))), /before message_start/)
  assert.throws(() => C.collectStream(C.parseSSE(sse([start, ['content_block_delta', { index: 3, delta: { type: 'text_delta', text: 'x' } }]]))), /unknown content block/)
  const badJson = sse([start, ['content_block_start', { index: 0, content_block: { type: 'tool_use', id: 't', name: 'n', input: {} } }], ['content_block_delta', { index: 0, delta: { type: 'input_json_delta', partial_json: '{"a":' } }], ['content_block_stop', { index: 0 }]])
  assert.throws(() => C.collectStream(C.parseSSE(badJson)), /not valid JSON/)
})

// ----------------------------------------------------------------------------- sending

test('createClient: posts JSON with the version header; the key is added by the transport, never in the request', async () => {
  const r = replay(ok(msg([text('hi')], 'end_turn')))
  const send = C.createClient({ transport: r.transport })
  const out = await send(C.buildRequest({ model: MODEL, messages: [{ role: 'user', content: 'hi' }] }))
  assert.equal(out.content[0].text, 'hi')
  const req = r.seen[0]
  assert.equal(req.method, 'POST')
  assert.equal(req.path, '/v1/messages')
  assert.equal(req.headers['anthropic-version'], C.API_VERSION)
  assert.ok(!('x-api-key' in req.headers))
  assert.equal(JSON.parse(req.body).model, MODEL)
})

test('createClient: a stream request is assembled from SSE', async () => {
  const r = replay({ status: 200, headers: {}, text: STREAM })
  const send = C.createClient({ transport: r.transport })
  const out = await send(C.buildRequest({ model: MODEL, messages: [{ role: 'user', content: 'weather?' }], stream: true }))
  assert.equal(out.stop_reason, 'tool_use')
  assert.equal(JSON.parse(r.seen[0].body).stream, true)
})

test('createClient: retries 429 and 5xx with backoff, honours retry-after, then succeeds', async () => {
  const waits = []
  const r = replay(fail(429, 'rate_limit_error', 'slow down', { 'retry-after': '3' }), fail(529, 'overloaded_error', 'busy'), ok(msg([text('done')], 'end_turn')))
  const send = C.createClient({ transport: r.transport, sleep: async ms => { waits.push(ms) } })
  const out = await send(C.buildRequest({ model: MODEL, messages: [{ role: 'user', content: 'x' }] }))
  assert.equal(out.content[0].text, 'done')
  assert.deepEqual(waits, [3000, 1000]) // retry-after first, then 500 * 2^1
  assert.equal(r.seen.length, 3)
})

test('createClient: gives up after the retry budget with the status and API error type', async () => {
  const r = replay(fail(500, 'api_error', 'boom'), fail(500, 'api_error', 'boom'), fail(500, 'api_error', 'boom'))
  const send = C.createClient({ transport: r.transport, retries: 2, sleep: async () => {} })
  await assert.rejects(() => send(C.buildRequest({ model: MODEL, messages: [{ role: 'user', content: 'x' }] })), e => e instanceof C.ApiError && e.status === 500 && e.type === 'api_error' && /boom/.test(e.message))
  assert.equal(r.seen.length, 3)
})

test('createClient: a 400 is not retried', async () => {
  const r = replay(fail(400, 'invalid_request_error', 'max_tokens: required'))
  const send = C.createClient({ transport: r.transport, sleep: async () => { throw new Error('must not sleep') } })
  await assert.rejects(() => send(C.buildRequest({ model: MODEL, messages: [{ role: 'user', content: 'x' }] })), e => e.status === 400 && e.type === 'invalid_request_error')
  assert.equal(r.seen.length, 1)
})

test('httpsTransport: without ANTHROPIC_API_KEY it rejects before any network call', async () => {
  await assert.rejects(() => C.httpsTransport({})({ method: 'POST', path: '/v1/messages', headers: {}, body: '{}' }), /ANTHROPIC_API_KEY is not set/)
})

// ----------------------------------------------------------------------------- tool loop

const WEATHER = { name: 'get_weather', description: 'Weather for a city', input_schema: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] }, run: ({ city }) => ({ city, temp_c: 21 }) }
const TIME = { name: 'get_time', description: 'Time in a city', input_schema: { type: 'object' }, run: () => '14:05' }

test('runToolLoop: answers parallel tool calls in one user message, then returns the final answer', async () => {
  const r = replay(
    ok(msg([text('Looking up.'), toolUse('toolu_a', 'get_weather', { city: 'Pretoria' }), toolUse('toolu_b', 'get_time', {})], 'tool_use', { input_tokens: 500, output_tokens: 40, cache_creation_input_tokens: 400 })),
    ok(msg([text('It is 21C at 14:05.')], 'end_turn', { input_tokens: 90, output_tokens: 12, cache_read_input_tokens: 400 }))
  )
  const original = [{ role: 'user', content: 'Weather and time in Pretoria?' }]
  const out = await C.runToolLoop({ send: C.createClient({ transport: r.transport }), model: MODEL, system: 'Be brief.', tools: [WEATHER, TIME], messages: original })
  assert.equal(out.turns, 2)
  assert.equal(out.message.content[0].text, 'It is 21C at 14:05.')
  const second = JSON.parse(r.seen[1].body)
  assert.deepEqual(second.messages.map(m => m.role), ['user', 'assistant', 'user'])
  assert.deepEqual(second.messages[2].content, [
    { type: 'tool_result', tool_use_id: 'toolu_a', content: '{"city":"Pretoria","temp_c":21}' },
    { type: 'tool_result', tool_use_id: 'toolu_b', content: '14:05' }
  ])
  assert.equal(original.length, 1) // the caller's array is not mutated
  assert.ok(second.tools.every(t => !('run' in t)))
})

test('runToolLoop: a throwing or unknown tool becomes is_error so the model can recover', async () => {
  const boom = { name: 'boom', description: 'fails', input_schema: { type: 'object' }, run: () => { throw new Error('disk full') } }
  const r = replay(
    ok(msg([toolUse('t1', 'boom', {}), toolUse('t2', 'ghost', {})], 'tool_use')),
    ok(msg([text('Sorry, that failed.')], 'end_turn'))
  )
  const out = await C.runToolLoop({ send: C.createClient({ transport: r.transport }), model: MODEL, tools: [boom], messages: [{ role: 'user', content: 'go' }] })
  const results = JSON.parse(r.seen[1].body).messages[2].content
  assert.deepEqual(results.map(x => [x.tool_use_id, x.is_error, x.content]), [['t1', true, 'disk full'], ['t2', true, 'unknown tool: ghost']])
  assert.equal(out.message.content[0].text, 'Sorry, that failed.')
})

test('runToolLoop: maxTurns stops a model that never finishes', async () => {
  const forever = () => ok(msg([toolUse('t', 'get_time', {})], 'tool_use'))
  const r = replay(forever(), forever(), forever())
  await assert.rejects(() => C.runToolLoop({ send: C.createClient({ transport: r.transport }), model: MODEL, tools: [TIME], messages: [{ role: 'user', content: 'x' }], maxTurns: 3 }), /did not finish within 3 turns/)
  assert.equal(r.seen.length, 3)
})

test('runToolLoop: pause_turn resumes by resending the conversation, with no tool results', async () => {
  const r = replay(ok(msg([text('part one')], 'pause_turn')), ok(msg([text('part two')], 'end_turn')))
  const out = await C.runToolLoop({ send: C.createClient({ transport: r.transport }), model: MODEL, messages: [{ role: 'user', content: 'long task' }] })
  assert.equal(out.turns, 2)
  assert.deepEqual(JSON.parse(r.seen[1].body).messages.map(m => m.role), ['user', 'assistant'])
})

test('runToolLoop: works over a streamed response', async () => {
  const final = sse([
    ['message_start', { type: 'message_start', message: { id: 'm2', role: 'assistant', content: [], usage: { input_tokens: 5 } } }],
    ['content_block_start', { index: 0, content_block: { type: 'text', text: '' } }],
    ['content_block_delta', { index: 0, delta: { type: 'text_delta', text: '21C.' } }],
    ['content_block_stop', { index: 0 }],
    ['message_delta', { delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 4 } }],
    ['message_stop', { type: 'message_stop' }]
  ])
  const r = replay({ status: 200, headers: {}, text: STREAM }, { status: 200, headers: {}, text: final })
  const out = await C.runToolLoop({ send: C.createClient({ transport: r.transport }), model: MODEL, tools: [WEATHER], messages: [{ role: 'user', content: 'weather?' }], stream: true })
  assert.equal(out.message.content[0].text, '21C.')
  assert.equal(JSON.parse(r.seen[1].body).messages[2].content[0].tool_use_id, 'toolu_1')
})

// ----------------------------------------------------------------------------- cost

test('usdFor: prices each request at its own rates; a cache read costs less than the same tokens as input', () => {
  const asInput = C.usdFor(MODEL, [{ input_tokens: 100000, output_tokens: 0 }])
  const asRead = C.usdFor(MODEL, [{ input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 100000 }])
  const asWrite = C.usdFor(MODEL, [{ input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 100000 }])
  assert.ok(asRead > 0 && asRead < asInput)
  assert.ok(asWrite > asInput) // a 5-minute cache write costs a premium over plain input
  assert.equal(C.usdFor(MODEL, [{ input_tokens: 100000 }, { input_tokens: 100000 }]), asInput * 2)
  assert.equal(C.usdFor(MODEL, []), 0)
})
