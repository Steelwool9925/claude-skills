import { test } from '../../map-codebase/harness.mjs'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  normalizeUsage, parseLines, foldRecords, parseUsage, readUsageSince,
  priceFor, effectiveCost, sessionCost, subagentFiles
} from './token-cost.mjs'

const SONNET = 'claude-sonnet-5-5'
const HAIKU = 'claude-haiku-5-5'

const usage = (o = {}) => ({ input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, ...o })
const line = (id, model, u, extra = {}) =>
  JSON.stringify({ type: 'assistant', uuid: `u-${Math.random()}`, message: { id, model, usage: u }, ...extra })
const tempDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'token-cost-'))

// Hand-computed (USD per MTok, tokens x price = micro-dollars):
// Sonnet 5.5 (2 / 2.5 / 4 / 0.1 / 10), input 1000, output 500, read 10000, writes 2000 of which 500 are 1h:
//   1000*2 + 500*10 + 10000*0.1 + 1500*2.5 + 500*4 = 2000 + 5000 + 1000 + 3750 + 2000 = 13750 uUSD
const SONNET_USAGE = usage({
  input_tokens: 1000, output_tokens: 500, cache_read_input_tokens: 10000, cache_creation_input_tokens: 2000,
  cache_creation: { ephemeral_5m_input_tokens: 1500, ephemeral_1h_input_tokens: 500 }
})

test('normalizeUsage: splits 5m and 1h cache writes, tolerates missing and bad fields', () => {
  assert.deepEqual(normalizeUsage(SONNET_USAGE), { input: 1000, output: 500, cacheRead: 10000, write5m: 1500, write1h: 500 })
  // no cache_creation object: every write counts as 5m
  assert.deepEqual(normalizeUsage({ cache_creation_input_tokens: 70 }).write5m, 70)
  // only the breakdown present
  assert.deepEqual(normalizeUsage({ cache_creation: { ephemeral_5m_input_tokens: 4, ephemeral_1h_input_tokens: 6 } }), { input: 0, output: 0, cacheRead: 0, write5m: 4, write1h: 6 })
  // junk values and a non-object become zeros
  assert.deepEqual(normalizeUsage({ input_tokens: 'x', output_tokens: -3, cache_read_input_tokens: NaN }), { input: 0, output: 0, cacheRead: 0, write5m: 0, write1h: 0 })
  assert.deepEqual(normalizeUsage(null), { input: 0, output: 0, cacheRead: 0, write5m: 0, write1h: 0 })
})

test('parseUsage: de-duplicates by message id and keeps the larger count when duplicates differ', () => {
  const text = [
    line('m1', SONNET, usage({ input_tokens: 10, output_tokens: 5 })),
    line('m1', SONNET, usage({ input_tokens: 10, output_tokens: 5 })), // identical repeat (one block per content part)
    line('m2', SONNET, usage({ input_tokens: 1, output_tokens: 2 })),
    line('m2', SONNET, usage({ input_tokens: 1, output_tokens: 9 })), // streamed partial then final
    line('m2', SONNET, usage({ input_tokens: 1, output_tokens: 4 })) // an earlier, smaller one arriving later
  ].join('\n')
  const records = parseUsage(text)
  assert.equal(records.length, 2)
  assert.deepEqual(records.map(r => [r.key, r.usage.input, r.usage.output]), [['m1', 10, 5], ['m2', 1, 9]])
})

test('parseLines: skips malformed, non-assistant, usage-less and synthetic lines; id-less lines stay distinct', () => {
  const text = [
    'not json',
    '',
    JSON.stringify({ type: 'user', message: { content: 'hi' } }),
    JSON.stringify({ type: 'assistant', message: { id: 'a', model: SONNET } }), // no usage
    line('b', '<synthetic>', usage({ output_tokens: 99 })),
    line(undefined, SONNET, usage({ output_tokens: 1 })),
    line(undefined, SONNET, usage({ output_tokens: 1 })),
    line('c', SONNET, usage({ output_tokens: 3 }), { isSidechain: true })
  ].join('\n')
  const records = parseLines(text)
  assert.equal(records.length, 3)
  assert.equal(new Set(records.map(r => r.key)).size, 3)
  assert.equal(records[2].sidechain, true)
  assert.equal(parseUsage(text).length, 3)
})

test('priceFor: exact ID vs flagged fallback, and no prototype leakage', () => {
  assert.equal(priceFor(SONNET).priced_by, 'exact')
  assert.equal(priceFor(SONNET).rates.output, 10)
  for (const unknown of ['claude-mystery-9', 'unknown', 'constructor', '__proto__']) {
    const p = priceFor(unknown)
    assert.equal(p.priced_by, 'fallback', unknown)
    assert.equal(p.rates.output, 20, unknown)
  }
})

test('effectiveCost: hand-computed Sonnet line, per-model lines, fallback flag', () => {
  const records = [
    { key: 'a', model: SONNET, usage: normalizeUsage(SONNET_USAGE) },
    { key: 'b', model: 'claude-mystery-9', usage: normalizeUsage(usage({ input_tokens: 1000000 })) }
  ]
  const cost = effectiveCost(records)
  assert.deepEqual(cost.lines.map(l => [l.model, l.messages, l.usd, l.priced_by]), [
    ['claude-mystery-9', 1, 4, 'fallback'], // 1M input at the fallback 4 USD/MTok
    [SONNET, 1, 0.01375, 'exact']
  ])
  assert.equal(cost.usd, 4.01375)
  assert.deepEqual(cost.lines[1], { model: SONNET, messages: 1, input: 1000, output: 500, cacheRead: 10000, write5m: 1500, write1h: 500, usd: 0.01375, priced_by: 'exact' })
})

test('effectiveCost: Haiku 5.5 long-prompt tier applies only when the prompt exceeds 100000 tokens', () => {
  const cost = tokens => effectiveCost([{ key: 'h', model: HAIKU, usage: normalizeUsage(tokens) }]).usd
  assert.equal(cost(usage({ input_tokens: 100000 })), 0.01) // at the threshold: 100000 * 0.1 uUSD
  assert.equal(cost(usage({ input_tokens: 100001 })), 0.0500005) // over: whole request at 0.5
  // the prompt counts cache reads and writes too: 95000 in + 40000 read -> long tier for the whole request
  const mixed = usage({ input_tokens: 95000, output_tokens: 1000, cache_read_input_tokens: 40000 })
  assert.equal(cost(mixed), 0.052) // 95000*0.5 + 1000*2.5 + 40000*0.05 = 52000 uUSD
  // a small prompt keeps the base row: 50000*0.1 + 1000*0.5 + 40000*0.01 + 5000*0.125 = 6525 uUSD
  assert.equal(cost(usage({ input_tokens: 50000, output_tokens: 1000, cache_read_input_tokens: 40000, cache_creation_input_tokens: 5000 })), 0.006525)
})

test('readUsageSince: each byte is parsed once, a partial last line waits, a shrunk file restarts', () => {
  const dir = tempDir()
  const file = path.join(dir, 's.jsonl')
  const a = line('a', SONNET, usage({ output_tokens: 1 }))
  const b = line('b', SONNET, usage({ output_tokens: 2 }))
  const c = line('c', SONNET, usage({ output_tokens: 3 }))
  fs.writeFileSync(file, `${a}\n${b.slice(0, 20)}`) // second line still being written
  let r = readUsageSince(file, 0)
  assert.deepEqual(r.records.map(x => x.key), ['a'])
  assert.equal(r.offset, Buffer.byteLength(a) + 1)
  assert.deepEqual(readUsageSince(file, r.offset).records, []) // nothing new, nothing re-parsed
  fs.writeFileSync(file, `${a}\n${b}\n${c}\n`)
  const next = readUsageSince(file, r.offset)
  assert.deepEqual(next.records.map(x => x.key), ['b', 'c']) // 'a' is not parsed again
  assert.equal(next.offset, fs.statSync(file).size)
  // a cap smaller than the file stops at a line boundary and resumes from there
  const capped = readUsageSince(file, 0, Buffer.byteLength(a) + 5)
  assert.deepEqual(capped.records.map(x => x.key), ['a'])
  assert.deepEqual(readUsageSince(file, capped.offset).records.map(x => x.key), ['b', 'c'])
  // file replaced by a shorter one: start over
  fs.writeFileSync(file, `${c}\n`)
  assert.deepEqual(readUsageSince(file, next.offset).records.map(x => x.key), ['c'])
  fs.rmSync(dir, { recursive: true, force: true })
})

test('sessionCost: main plus subagent transcripts as separate per-model lines and a total', () => {
  const dir = tempDir()
  const main = path.join(dir, 'sess-1.jsonl')
  const subDir = path.join(dir, 'sess-1', 'subagents')
  fs.mkdirSync(subDir, { recursive: true })
  fs.writeFileSync(main, [
    line('m1', SONNET, SONNET_USAGE),
    line('m1', SONNET, SONNET_USAGE), // duplicate block, counted once
    'garbage line'
  ].join('\n') + '\n')
  fs.writeFileSync(path.join(subDir, 'agent-aaa.jsonl'), line('h1', HAIKU, usage({ input_tokens: 50000, output_tokens: 1000, cache_read_input_tokens: 40000, cache_creation_input_tokens: 5000 })) + '\n')
  fs.writeFileSync(path.join(subDir, 'notes.txt'), 'ignored')
  assert.deepEqual(subagentFiles(main).map(f => path.basename(f)), ['agent-aaa.jsonl'])
  const result = sessionCost(main)
  assert.deepEqual(result.lines.map(l => [l.source, l.model, l.usd]), [['main', SONNET, 0.01375], ['agent-aaa', HAIKU, 0.006525]])
  assert.equal(result.usd, 0.020275)
  assert.equal(result.output_tokens, 1500)
  assert.deepEqual(result.fallback_models, [])
  // no subagent folder: just the main line; unknown model is reported as fallback
  const solo = path.join(dir, 'solo.jsonl')
  fs.writeFileSync(solo, line('x', 'claude-mystery-9', usage({ output_tokens: 10 })) + '\n')
  assert.deepEqual(sessionCost(solo).fallback_models, ['claude-mystery-9'])
  assert.throws(() => sessionCost(path.join(dir, 'missing.jsonl')), /ENOENT/)
  fs.rmSync(dir, { recursive: true, force: true })
})

test('foldRecords: one Map across slices de-duplicates a message split over two reads', () => {
  const byKey = new Map()
  foldRecords(byKey, parseLines(line('s', SONNET, usage({ output_tokens: 2 }))))
  foldRecords(byKey, parseLines(line('s', SONNET, usage({ output_tokens: 7 }))))
  assert.equal(byKey.size, 1)
  assert.equal(byKey.get('s').usage.output, 7)
})
