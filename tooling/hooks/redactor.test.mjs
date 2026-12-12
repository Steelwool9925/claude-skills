// Tests for the redaction core (redactor.mjs). Every secret below is FAKE and assembled at run time,
// so no source line holds a literal that a scanner (or the write-block) would flag.
import { test } from '../../map-codebase/harness.mjs'
import assert from 'node:assert/strict'
import { redactText, redactBuffer, scanSecrets, isSensitiveKey, MAX_BYTES } from './redactor.mjs'

const j = (...p) => p.join('')
const AWS = j('AKIA', 'IOSFODNN7', 'EXAMPLE')
const JWT = j('eyJ', 'hbGciOiJIUzI1NiJ9', '.eyJ', 'zdWIiOiJ4In0', '.', 'c2lnbmF0dXJlMTIz')
const GH = j('gh', 'p_', 'a'.repeat(36))
const SLACK = j('xo', 'xb-', '1234567890-abcdefghij')
const GOOG = j('AI', 'za', 'B'.repeat(35))
const STRIPE = j('sk_', 'live_', 'c'.repeat(24))
const PWD = j('Hunter', '2Pass', 'word!')
const BEGIN = j('-----BEGIN ', 'PRIVATE KEY-----')
const END = j('-----END ', 'PRIVATE KEY-----')
const R = '[REDACTED]'

const leaks = (out, ...secrets) => secrets.filter(s => out.includes(s))

test('isSensitiveKey: secret-like names yes, ordinary names no', () => {
  for (const k of ['password', 'DB_PASSWORD', 'ClientSecret', 'apiKey', 'api-key', 'AWS_SECRET_ACCESS_KEY', 'aws_session_token', 'connectionString',
    'client-key-data', 'client-certificate-data', 'authorization', '_authToken', 'SharedAccessKey', 'private_key', 'dbpass', 'key']) {
    assert.equal(isSensitiveKey(k), true, k)
  }
  for (const k of ['name', 'host', 'port', 'username', 'region', 'LOG_LEVEL', 'author', 'keyboard', 'monkey', 'url', 'timeout']) {
    assert.equal(isSensitiveKey(k), false, k)
  }
})

test('env: sensitive values masked, others and comments kept, line count and keys preserved', () => {
  const src = ['# database', 'DB_HOST=localhost', `DB_PASSWORD=${PWD}`, `export API_TOKEN="${PWD}"`, "SECRET_KEY='abc123def456'", 'PORT=5432', ''].join('\n')
  const { text, masked } = redactText(src, '.env')
  assert.equal(text.split('\n').length, src.split('\n').length)
  assert.ok(text.includes('# database') && text.includes('DB_HOST=localhost') && text.includes('PORT=5432'))
  assert.ok(text.includes(`DB_PASSWORD=${R}`))
  assert.ok(text.includes(`export API_TOKEN="${R}"`))
  assert.ok(text.includes(`SECRET_KEY='${R}'`))
  assert.deepEqual(leaks(text, PWD, 'abc123def456'), [])
  assert.deepEqual(masked.map(m => m.line), [3, 4, 5])
})

test('env: placeholders and empty values are not secrets and stay visible', () => {
  const src = ['DB_PASSWORD=${DB_PASSWORD}', 'API_TOKEN=', 'SECRET=%SECRET%', 'TOKEN=<your-token>', 'PASSWORD={{ vault.pw }}'].join('\n')
  const { text, masked } = redactText(src, '.env')
  assert.equal(text, src)
  assert.equal(masked.length, 0)
})

test('json (appsettings): nested values, connection strings and multi-line arrays masked; line count kept', () => {
  const src = [
    '{',
    '  // comment',
    '  "Logging": { "Level": "Info" },',
    `  "ConnectionStrings": { "Default": "Server=db;Database=app;User Id=sa;Password=${PWD};" },`,
    `  "Jwt": { "Secret": "${PWD}", "Issuer": "me" },`,
    '  "ApiKeys": [',
    `    "${PWD}",`,
    `    "${PWD}2"`,
    '  ],',
    '  "Secrets": {',
    `    "a": "${PWD}3"`,
    '  },',
    '  "Name": "demo"',
    '}'
  ].join('\n')
  const { text } = redactText(src, 'appsettings.json')
  assert.equal(text.split('\n').length, src.split('\n').length)
  assert.deepEqual(leaks(text, PWD), [])
  assert.ok(text.includes('"Issuer": "me"') && text.includes('"Name": "demo"') && text.includes('"Level": "Info"'))
  assert.ok(text.includes('Server=db;Database=app;User Id=sa;'))
  assert.ok(text.includes(`"Secret": "${R}"`))
  assert.ok(text.includes('  // comment'))
  assert.ok(/"ApiKeys": \[/.test(text) && /"Secrets": \{/.test(text))
})

test('yaml (kubeconfig): data keys, token, block scalars and lists under a secret key masked', () => {
  const src = [
    'apiVersion: v1',
    'clusters:',
    '- cluster:',
    '    server: https://example.test',
    `    certificate-authority-data: ${PWD}`,
    'users:',
    '- name: me',
    '  user:',
    `    client-key-data: ${PWD}x`,
    `    token: ${PWD}y`,
    'secrets:',
    `  - ${PWD}z`,
    'note: |',
    '  plain',
    'password: |',
    `  ${PWD}1`,
    `  ${PWD}2`,
    'after: ok'
  ].join('\n')
  const { text } = redactText(src, 'kubeconfig')
  assert.equal(text.split('\n').length, src.split('\n').length)
  assert.deepEqual(leaks(text, PWD), [])
  for (const keep of ['server: https://example.test', '- name: me', 'note: |', '  plain', 'after: ok', 'apiVersion: v1']) assert.ok(text.includes(keep), keep)
})

test('ini (aws credentials): keys and token masked, profile headers kept', () => {
  const src = ['[default]', `aws_access_key_id = ${AWS}`, `aws_secret_access_key = ${PWD}`, `aws_session_token = ${PWD}t`, 'region = eu-west-1'].join('\n')
  const { text } = redactText(src, 'credentials')
  assert.ok(text.includes('[default]') && text.includes('region = eu-west-1'))
  assert.deepEqual(leaks(text, AWS, PWD), [])
})

test('npmrc: _authToken under a registry path is masked', () => {
  const src = `//registry.example.test/:_authToken=${PWD}\nregistry=https://registry.example.test/`
  const { text } = redactText(src, '.npmrc')
  assert.deepEqual(leaks(text, PWD), [])
  assert.ok(text.includes('registry=https://registry.example.test/'))
})

test('xml (web.config): appSettings key/value pairs, attributes and element text', () => {
  const src = [
    '<configuration>',
    '  <appSettings>',
    `    <add key="ApiKey" value="${PWD}" />`,
    '    <add key="Title" value="Demo" />',
    '  </appSettings>',
    '  <connectionStrings>',
    `    <add name="Db" connectionString="Server=s;Password=${PWD};" providerName="x" />`,
    '  </connectionStrings>',
    `  <Password>${PWD}</Password>`,
    '</configuration>'
  ].join('\n')
  const { text } = redactText(src, 'web.config')
  assert.deepEqual(leaks(text, PWD), [])
  assert.ok(text.includes('<add key="Title" value="Demo" />') && text.includes('providerName="x"') && text.includes('<add key="ApiKey" value="' + R + '" />'))
})

test('value patterns are masked wherever they appear, under any key name', () => {
  const src = [`note=${AWS}`, `a: ${JWT}`, `b=${GH}`, `c=${SLACK}`, `d=${GOOG}`, `e=${STRIPE}`, `url=postgres://admin:${PWD}@db.example.test/app`].join('\n')
  const { text, masked } = redactText(src, 'misc.txt')
  assert.deepEqual(leaks(text, AWS, JWT, GH, SLACK, GOOG, STRIPE, PWD), [])
  assert.ok(text.includes('postgres://') && text.includes('@db.example.test/app'))
  assert.equal(masked.length, 7)
})

test('PEM private key: body masked, markers and line count kept', () => {
  const src = ['before', BEGIN, 'AAAAbbbbCCCC', 'DDDDeeeeFFFF', END, 'after'].join('\n')
  const { text } = redactText(src, 'x.pem')
  assert.equal(text.split('\n').length, 6)
  assert.deepEqual(leaks(text, 'AAAAbbbbCCCC', 'DDDDeeeeFFFF'), [])
  assert.ok(text.includes(BEGIN) && text.includes(END) && text.includes('before') && text.includes('after'))
})

test('masked report names line and label, never the value', () => {
  const { masked } = redactText(`DB_PASSWORD=${PWD}\nk=${AWS}`, '.env')
  assert.equal(masked.length, 2)
  assert.equal(JSON.stringify(masked).includes(PWD), false)
  assert.equal(JSON.stringify(masked).includes(AWS), false)
  assert.ok(masked.every(m => typeof m.line === 'number' && typeof m.label === 'string'))
})

test('redaction is idempotent', () => {
  const src = [`DB_PASSWORD=${PWD}`, `k=${AWS}`, BEGIN, 'ZZZZ', END].join('\n')
  const once = redactText(src, '.env').text
  assert.equal(redactText(once, '.env').text, once)
})

test('redactBuffer fails closed: binary extension, NUL bytes, oversize, unmarked key material', () => {
  const ok = redactBuffer(Buffer.from(`PASSWORD=${PWD}`), '.env')
  assert.equal(ok.ok, true)
  assert.deepEqual(leaks(ok.text, PWD), [])
  for (const name of ['a.pfx', 'a.p12', 'a.jks', 'a.keystore', 'a.kdbx']) assert.equal(redactBuffer(Buffer.from('x'), name).ok, false, name)
  assert.equal(redactBuffer(Buffer.from([65, 0, 66]), 'a.txt').ok, false)
  assert.equal(redactBuffer(Buffer.alloc(MAX_BYTES + 1, 65), 'a.txt').ok, false)
  assert.equal(redactBuffer(Buffer.from('QUJDREVGR0hJSktMTU5PUA=='), 'server.key').ok, false)
  assert.equal(redactBuffer(Buffer.from('QUJDREVGR0hJSktMTU5PUA=='), 'server.pem').ok, false)
  assert.equal(redactBuffer(Buffer.from(`${BEGIN}\nQUJD\n${END}\n`), 'server.key').ok, true)
  assert.equal(redactBuffer(Buffer.from('ssh-ed25519 AAAAC3Nza host'), 'id.pub').ok, true)
  assert.match(redactBuffer(Buffer.from('x'), 'a.pfx').reason, /binary/i)
})

test('scanSecrets: high-confidence formats and weak key=value matches, line numbers only', () => {
  const found = scanSecrets(['plain text', `key ${AWS}`, `token: ${JWT}`, `password = ${PWD}`, 'password = <your password>', 'password = ${PW}', 'name = demo'].join('\n'))
  const byLine = Object.fromEntries(found.map(f => [f.line, f.confidence]))
  assert.equal(byLine[2], 'high')
  assert.equal(byLine[3], 'high')
  assert.equal(byLine[4], 'weak')
  assert.equal(byLine[1], undefined)
  assert.equal(byLine[5], undefined)
  assert.equal(byLine[6], undefined)
  assert.equal(byLine[7], undefined)
  assert.equal(JSON.stringify(found).includes(PWD), false)
})

test('scanSecrets: PEM private key block is high confidence; public material is not', () => {
  assert.equal(scanSecrets(`${BEGIN}\nQUJD\n${END}`)[0].confidence, 'high')
  assert.deepEqual(scanSecrets('ssh-ed25519 AAAAC3Nza host\n-----BEGIN PUBLIC KEY-----\nQUJD\n-----END PUBLIC KEY-----'), [])
})
