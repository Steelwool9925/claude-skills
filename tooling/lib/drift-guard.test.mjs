// Fails if _shared/complexity-scoring.md's tables/rubric bands drift from the values
// transcribed into tooling/config/complexity-scoring.json's `_driftSnapshot`. Anchored on the
// exact `##` heading text (not line numbers) so unrelated edits elsewhere in the file don't
// trip it. On an intentional source change: update `_driftSnapshot` in the JSON to match.
import { test } from '../../map-codebase/harness.mjs'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { loadConfig } from './complexity-scoring.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))
const mdPath = join(__dirname, '..', '..', '_shared', 'complexity-scoring.md')

export function extractSection (mdText, headingText) {
  const lines = mdText.split('\n')
  const startIdx = lines.findIndex(l => l.trim() === headingText)
  if (startIdx === -1) throw new Error(`heading not found: ${headingText}`)
  let endIdx = lines.length
  for (let i = startIdx + 1; i < lines.length; i++) {
    if (lines[i].startsWith('## ')) { endIdx = i; break }
  }
  return lines.slice(startIdx + 1, endIdx).join('\n')
}

export function extractPipeLines (sectionText) {
  return sectionText.split('\n')
    .map(l => l.trim())
    .filter(l => l.startsWith('|'))
    .join('\n')
}

export function extractBulletRangeLines (sectionText) {
  return sectionText.split('\n')
    .map(l => l.trim())
    .filter(l => /^-\s*\d+-\d+:/.test(l))
    .join('\n')
}

export function buildSnapshot (mdText) {
  return {
    modelReferenceTable: extractPipeLines(extractSection(mdText, '## Model reference')),
    fourFactorsBullets: extractBulletRangeLines(extractSection(mdText, '## The four factors')),
    featureLevelTable: extractPipeLines(extractSection(mdText, '## Feature-level use (plan-feature, at ingestion)')),
    taskLevelTable: extractPipeLines(extractSection(mdText, '## Task-level use (execute-plan, at decompose)')),
    gradingLevelTable: extractPipeLines(extractSection(mdText, '## Grading-level use (test-feature, kevin)')),
    mapLevelTable: extractPipeLines(extractSection(mdText, '## Map-level use (map-codebase)'))
  }
}

// Parses the `## Pricing reference` table into the same shape as the JSON `pricing.models` and
// `pricing.fallback`. Numbers are compared as parsed literals, never derived from one another,
// so float noise (0.01 / 0.1) cannot make the guard flaky.
export function parsePricingTable (mdText) {
  const section = extractSection(mdText, '## Pricing reference')
  const rate = cells => ({
    input: Number(cells[2]),
    cacheWrite5m: Number(cells[3]),
    cacheWrite1h: Number(cells[4]),
    cacheRead: Number(cells[5]),
    output: Number(cells[6])
  })
  const rows = extractPipeLines(section).split('\n')
    .map(l => l.split('|').slice(1, -1).map(c => c.trim().replace(/`/g, '')))
    .filter(c => c.length === 7 && c[0] !== 'Model ID' && !/^-+$/.test(c[0]))
  const models = {}
  let fallback = null
  for (const cells of rows) {
    const [id, prompt] = cells
    if (id === 'fallback') { fallback = rate(cells); continue }
    const over = prompt.match(/^over (\d+)$/)
    const upTo = prompt.match(/^up to (\d+)$/)
    if (over) {
      models[id] = models[id] || {}
      models[id].longContext = { thresholdTokens: Number(over[1]), ...rate(cells) }
    } else {
      models[id] = { ...rate(cells), ...(models[id] || {}) }
      if (upTo) models[id].upTo = Number(upTo[1])
    }
  }
  for (const m of Object.values(models)) {
    if (m.upTo !== undefined) {
      if (!m.longContext || m.longContext.thresholdTokens !== m.upTo) throw new Error('pricing table: "up to" and "over" thresholds disagree')
      delete m.upTo
    }
  }
  return {
    source: (section.match(/^Source:\s*(\S+)/m) || [])[1],
    fetched: (section.match(/^Fetched:\s*(\S+)/m) || [])[1],
    models,
    fallback
  }
}

test('drift guard: _shared/complexity-scoring.md pricing table equals the JSON pricing block', () => {
  const { _comment, ...expected } = loadConfig().pricing
  assert.deepEqual(parsePricingTable(readFileSync(mdPath, 'utf8')), expected,
    '_shared/complexity-scoring.md "## Pricing reference" has drifted from tooling/config/complexity-scoring.json "pricing".\n' +
    'Update both to the same literals.')
})

test('drift guard: a priced table that differs from the JSON is detected', () => {
  const md = readFileSync(mdPath, 'utf8').replace('| `claude-sonnet-5-5` | any | 2 |', '| `claude-sonnet-5-5` | any | 3 |')
  const { _comment, ...expected } = loadConfig().pricing
  assert.notDeepEqual(parsePricingTable(md), expected)
})

test('drift guard: _shared/complexity-scoring.md matches the stored snapshot', () => {
  const mdText = readFileSync(mdPath, 'utf8')
  const actual = buildSnapshot(mdText)
  const { _comment, ...expected } = loadConfig()._driftSnapshot
  assert.deepEqual(actual, expected,
    '_shared/complexity-scoring.md has drifted from tooling/config/complexity-scoring.json.\n' +
    'If this edit was intentional, update both the config values and _driftSnapshot to match.')
})
