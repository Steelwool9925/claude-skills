// Tests for spend-report: first-turn context, token split, skill attribution, dedupe, subagents, read-only, no content leaked.
import { test } from '../../map-codebase/harness.mjs'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { report, sessionFacts } from './spend-report.mjs'

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'spend-'))
const jl = (...e) => e.map(x => JSON.stringify(x)).join('\n') + '\n'
const turn = (id, usage, extra = {}) => ({ type: 'assistant', message: { id, role: 'assistant', model: 'claude-sonnet-5-5', content: [{ type: 'text', text: 'SECRET-BODY' }], usage }, ...extra })
const use = (input, read, write, output) => ({ input_tokens: input, cache_read_input_tokens: read, cache_creation_input_tokens: write, output_tokens: output })
const slash = name => ({ type: 'user', message: { role: 'user', content: `<command-name>/${name}</command-name>` } })

function projects (files) {
  const root = tmp()
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true })
    fs.writeFileSync(path.join(root, rel), text)
  }
  return root
}

test('sessionFacts: first-turn context, cache reads above 200k, skills from commands and Skill calls, duplicate ids once', () => {
  const root = projects({
    'p/a.jsonl': jl(
      slash('kevin'), slash('clear'),
      turn('m1', use(5, 50000, 0, 10)),
      turn('m1', use(5, 50000, 0, 10)), // duplicate line of the same message
      turn('m2', use(5, 250000, 1000, 20)),
      { type: 'assistant', message: { id: 'm3', role: 'assistant', model: 'claude-sonnet-5-5', content: [{ type: 'tool_use', id: 't', name: 'Skill', input: { skill: 'plan-feature' } }], usage: use(5, 1000, 0, 5) } },
      turn('s1', use(5, 900000, 0, 5), { isSidechain: true })
    )
  })
  const f = sessionFacts(path.join(root, 'p/a.jsonl'))
  assert.equal(f.firstContext, 50005)
  assert.equal(f.cacheRead, 301000)
  assert.equal(f.bigRead, 250000)
  assert.deepEqual(f.skills.sort(), ['kevin', 'plan-feature'])
})

test('report: headline context, token split, per-skill split, per-model and per-project lines; never prints message text', () => {
  const root = projects({
    'proj-a/s1.jsonl': jl(slash('kevin'), turn('a1', use(10, 40000, 0, 100)), turn('a2', use(10, 41000, 500, 100))),
    'proj-b/s2.jsonl': jl(turn('b1', use(10, 60000, 0, 100)))
  })
  const text = report(root)
  assert.match(text, /sessions 2 in 2 projects/)
  assert.match(text, /first-turn context tokens: median 60010 \(min 40010, max 60010\)/)
  assert.match(text, /cache reads made at 200k\+ context: 0%/)
  assert.match(text, /claude-sonnet-5-5 \$/)
  assert.match(text, /kevin \$/)
  assert.match(text, /\(no skill\) \$/)
  assert.match(text, /proj-a \$/)
  assert.ok(!text.includes('SECRET-BODY'))
})

test('report: 7-day windows show the Opus share of tokens, and a since date drops older sessions', () => {
  const root = projects({
    'p/old.jsonl': jl(turn('o1', use(1, 1000, 0, 1))),
    'p/new.jsonl': jl({ ...turn('n1', use(1, 3000, 0, 1)), message: { ...turn('n1', use(1, 3000, 0, 1)).message, model: 'claude-opus-5-5' } })
  })
  const old = new Date('2026-01-05T00:00:00Z')
  fs.utimesSync(path.join(root, 'p/old.jsonl'), old, old)
  const all = report(root)
  assert.match(all, /by 7-day window/)
  assert.match(all, /from 2026-01-01 .*opus 0% of tokens, 1 sessions/)
  assert.match(all, /opus 100% of tokens, 1 sessions/)
  const recent = report(root, '2026-06-01')
  assert.match(recent, /sessions 1 in 1 projects/)
  assert.ok(!recent.includes('2026-01-01'))
  assert.match(report(root, 'nonsense'), /bad date/)
})

test('report: a missing folder or an empty one is a plain message, and the transcripts are left untouched', () => {
  assert.match(report(path.join(tmp(), 'nope')), /no transcripts under/)
  const root = projects({ 'p/s.jsonl': jl(turn('x', use(1, 2, 3, 4))) })
  const before = fs.readFileSync(path.join(root, 'p/s.jsonl'), 'utf8')
  report(root)
  assert.equal(fs.readFileSync(path.join(root, 'p/s.jsonl'), 'utf8'), before)
})
