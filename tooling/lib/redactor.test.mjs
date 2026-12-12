// Tests for tooling/lib/redactor.mjs and its `cli.mjs redactor.read` entry. Fixtures are built in a temp dir; secrets are FAKE.
import { test } from '../../map-codebase/harness.mjs'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { read, scan } from './redactor.mjs'

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'cli.mjs')
const PWD = ['Hunter', '2Pass', 'word!'].join('')
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'redactor-lib-'))
const envFile = path.join(dir, '.env')
fs.writeFileSync(envFile, `HOST=localhost\nDB_PASSWORD=${PWD}\n`)

test('read returns the masked text and keeps structure', () => {
  const t = read(envFile)
  assert.equal(t, 'HOST=localhost\nDB_PASSWORD=[REDACTED]\n')
})

test('read throws on unsupported files, without echoing contents', () => {
  const pfx = path.join(dir, 'a.pfx')
  fs.writeFileSync(pfx, Buffer.from([1, 2, 3]))
  assert.throws(() => read(pfx), /binary|unsupported/i)
  assert.throws(() => read(path.join(dir, 'nope.env')), /./)
})

test('scan reports line and confidence of secrets in a file, never values', () => {
  const found = scan(envFile)
  assert.deepEqual(found.map(f => [f.line, f.confidence]), [[2, 'weak']])
  assert.equal(JSON.stringify(found).includes(PWD), false)
})

test('cli: redactor.read prints raw masked text (not JSON-quoted); failure exits 1 with no secret on stderr', () => {
  const ok = spawnSync('node', [CLI, 'redactor.read', JSON.stringify([envFile])], { encoding: 'utf8' })
  assert.equal(ok.status, 0, ok.stderr)
  assert.equal(ok.stdout, 'HOST=localhost\nDB_PASSWORD=[REDACTED]\n')
  assert.equal((ok.stdout + ok.stderr).includes(PWD), false)
  const bad = spawnSync('node', [CLI, 'redactor.read', JSON.stringify([path.join(dir, 'a.pfx')])], { encoding: 'utf8' })
  assert.equal(bad.status, 1)
  assert.equal(bad.stdout, '')
})
