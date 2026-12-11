// redactor.mjs — pure secret redaction and detection. No I/O, no hook plumbing: the hooks and the CLI wrap it.
//   redactText(text, name)    -> { text, masked: [{ line, label }] }   masks secret values, keeps structure and line count
//   redactBuffer(buf, name)   -> { ok, text, masked } | { ok: false, reason }   FAILS CLOSED on binary, oversize, unmarked key material
//   scanSecrets(text)         -> [{ line, label, confidence: 'high' | 'weak' }]   for the write-block
//   isSensitiveKey(key)       -> boolean
// Reports and reasons name a line number and a label only, never a value.
import path from 'node:path'

export const MAX_BYTES = 1_000_000
export const R = '[REDACTED]'

const SENSITIVE_SUBSTR = ['password', 'passwd', 'passphrase', 'pwd', 'secret', 'token', 'apikey', 'accesskey', 'privatekey', 'signingkey',
  'encryptionkey', 'masterkey', 'sharedkey', 'clientkey', 'subscriptionkey', 'sessionkey', 'connectionstring', 'connstr', 'credential',
  'bearer', 'authorization', 'signature', 'salt', 'webhook', 'keydata', 'certdata', 'certificatedata', 'authoritydata']
const SENSITIVE_EXACT = new Set(['key', 'pass', 'auth', 'pin', 'sas', 'dsn'])

export function isSensitiveKey (k) {
  const n = String(k == null ? '' : k).toLowerCase().replace(/[^a-z0-9]/g, '')
  if (!n) return false
  if (SENSITIVE_EXACT.has(n) || n.endsWith('pass')) return true
  return SENSITIVE_SUBSTR.some(s => n.includes(s))
}

/** A value that names a secret without being one: empty, ${VAR}, %VAR%, <x>, {{x}}, already redacted, null/true/false. */
export function isPlaceholder (v) {
  const s = String(v == null ? '' : v).trim().replace(/^(["'])(.*)\1$/, '$2').trim().replace(/,$/, '').trim()
  return s === '' || /^\$\{.*\}$|^\$[A-Za-z_][A-Za-z0-9_]*$|^%.*%$|^<.*>$|^\{\{.*\}\}$|^\[REDACTED\]$|^(null|true|false|none|~)$/i.test(s)
}

const WEAK_URL_PASS = /^(pass(word)?|secret|changeme|x{3,}|\*+|your.*|example|<.*>|\$\{.*\})$/i

// [label, regex, how to mask, confidence]. `keep` = capture groups kept around the masked group 2.
export const PATTERNS = [
  ['aws-access-key', /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g, null, 'high'],
  ['jwt', /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{8,}/g, null, 'high'],
  ['github-token', /\bgh[pousr]_[A-Za-z0-9]{30,}\b/g, null, 'high'],
  ['slack-token', /\bxox[baprs]-[A-Za-z0-9-]{10,}/g, null, 'high'],
  ['google-api-key', /\bAIza[0-9A-Za-z_-]{35}\b/g, null, 'high'],
  ['stripe-key', /\b[sr]k_(?:live|test)_[0-9A-Za-z]{16,}\b/g, null, 'high'],
  ['api-key', /\bsk-[A-Za-z0-9_-]{24,}/g, null, 'high'],
  ['url-credentials', /(\b[a-z][a-z0-9+.-]*:\/\/[^\s/:@"']+:)([^\s/@"']+)(@)/gi, 'group2', v => (v.length >= 6 && !WEAK_URL_PASS.test(v) ? 'high' : 'weak')],
  ['connection-string-secret', /((?:Password|Pwd|AccountKey|SharedAccessKey|SharedAccessSignature|Secret|Token)\s*=\s*)([^;"'\r\n]+)/gi, 'group2', 'weak']
]

const PEM_BEGIN = /-----BEGIN [A-Z ]*PRIVATE KEY(?: BLOCK)?-----/
const PEM_END = /-----END [A-Z ]*PRIVATE KEY(?: BLOCK)?-----/
const PEM_INLINE = /-----BEGIN [A-Z ]*PRIVATE KEY(?: BLOCK)?-----.*?-----END [A-Z ]*PRIVATE KEY(?: BLOCK)?-----/g

const UNSUPPORTED_EXT = /\.(pfx|p12|jks|keystore|kdbx|ppk)$/i

function formatOf (name) {
  const b = path.basename(String(name || '').replace(/\\/g, '/')).toLowerCase()
  if (/\.jsonc?$/.test(b)) return 'json'
  if (/\.ya?ml$/.test(b) || /^kubeconfig/.test(b)) return 'yaml'
  if (/\.(xml|config|csproj|props|targets|xaml|resx)$/.test(b)) return 'xml'
  if (/^\.env|\.(ini|properties|toml|tfvars|conf|cfg)$/.test(b) || /^(\.npmrc|\.netrc|\.pgpass|credentials.*|.*\.secrets?)$/.test(b)) return 'env'
  return 'unknown'
}

const indentOf = s => (/^\s*/.exec(s) || [''])[0]
const depthOf = s => { let d = 0; for (const c of s) { if (c === '[' || c === '{') d++; else if (c === ']' || c === '}') d-- } return d }
const closerOnly = s => /^\s*[\]}),;]*\s*$/.test(s) && s.trim() !== ''

const EQ_RE = /^(\s*(?:export\s+)?)(["']?)([^\s=#;"'][^=]*?)\2(\s*=\s*)(.*)$/
const COLON_RE = /^(\s*(?:-\s+)*)(["']?)([^\s:#"'[\]{},][^:]*?)\2(\s*:\s*)(.*)$/

function parseKV (line, fmt) {
  let style
  if (fmt === 'env') style = 'eq'
  else if (fmt === 'json' || fmt === 'yaml') style = 'colon'
  else {
    const e = line.indexOf('='), c = line.indexOf(':')
    style = e >= 0 && (c < 0 || e < c) ? 'eq' : 'colon'
  }
  const m = (style === 'eq' ? EQ_RE : COLON_RE).exec(line)
  if (!m) return null
  return { style, pre: m[1], q: m[2], key: m[3], sep: m[4], rest: m[5] }
}

function maskRest (rest, fmt) {
  const m = /^(["'])((?:\\.|(?!\1).)*)\1(.*)$/.exec(rest)
  if (m) return m[1] + R + m[1] + m[3]
  const trail = /,\s*$/.test(rest) ? ',' : ''
  return (fmt === 'json' ? `"${R}"` : R) + trail
}

function restValue (rest) {
  const m = /^(["'])((?:\\.|(?!\1).)*)\1/.exec(rest)
  return m ? m[2] : rest.replace(/,\s*$/, '')
}

function applyPatterns (line, labels) {
  let out = line.replace(PEM_INLINE, () => { labels.push('private-key'); return R })
  for (const [label, re, how] of PATTERNS) {
    out = out.replace(re, (...a) => {
      if (how === 'group2') {
        if (isPlaceholder(a[2])) return a[0]
        labels.push(label)
        return a[1] + R + (typeof a[3] === 'string' ? a[3] : '')
      }
      labels.push(label)
      return R
    })
  }
  return out
}

function inlinePairs (line, labels) {
  return line.replace(/(["'])([^"'\\]+)\1(\s*:\s*)(["'])((?:\\.|(?!\4).)*)\4/g, (m, q1, k, sep, q2, v) => {
    if (!isSensitiveKey(k) || isPlaceholder(v)) return m
    labels.push('secret-key')
    return q1 + k + q1 + sep + q2 + R + q2
  })
}

function xmlRules (line, labels) {
  let out = line.replace(/(\b(?:key|name)\s*=\s*)(["'])([^"']*)\2([^>]*?\bvalue\s*=\s*)(["'])([^"']*)\5/gi, (m, a, q1, k, mid, q2, v) => {
    if (!isSensitiveKey(k) || isPlaceholder(v)) return m
    labels.push('secret-key')
    return a + q1 + k + q1 + mid + q2 + R + q2
  })
  out = out.replace(/(\b[\w:.-]+)(\s*=\s*)(["'])([^"']*)\3/g, (m, name, eq, q, v) => {
    if (/^(key|name|value)$/i.test(name) || !isSensitiveKey(name) || isPlaceholder(v)) return m
    labels.push('secret-attribute')
    return name + eq + q + R + q
  })
  out = out.replace(/(<([\w:.-]+)[^>]*>)([^<]+)(<\/\2>)/g, (m, open, tag, text, close) => {
    if (!isSensitiveKey(tag) || isPlaceholder(text)) return m
    labels.push('secret-element')
    return open + R + close
  })
  return out
}

export function redactText (text, name = '') {
  const fmt = formatOf(name)
  const outLines = []
  const masked = []
  let pem = false
  let block = null // { kind: 'depth', depth } | { kind: 'indent', indent }
  const lines = String(text).split('\n')
  lines.forEach((raw, i) => {
    const cr = raw.endsWith('\r') ? '\r' : ''
    let line = cr ? raw.slice(0, -1) : raw
    const labels = []
    const done = () => { outLines.push(line + cr); if (labels.length) masked.push({ line: i + 1, label: labels[0] }) }

    if (pem) {
      if (PEM_END.test(line)) pem = false
      else if (line.trim() && line.trim() !== R) { line = indentOf(line) + R; labels.push('private-key') }
      return done()
    }
    if (block) {
      if (block.kind === 'depth') {
        block.depth += depthOf(line)
        const closing = block.depth <= 0
        if (closing) block = null
        if (!closerOnly(line) && line.trim() && line.trim() !== R) { line = indentOf(line) + R; labels.push('secret-block') }
        return done()
      }
      const blank = !line.trim()
      const inside = indentOf(line).length > block.indent || (new RegExp(`^ {${block.indent}}- `).test(line) && block.indent >= 0)
      if (blank || inside) {
        if (!blank && line.trim() !== R && !/^\s*-\s+\[REDACTED\]$/.test(line)) { line = indentOf(line) + R; labels.push('secret-block') }
        return done()
      }
      block = null
    }
    if (PEM_BEGIN.test(line) && !PEM_END.test(line)) { pem = true; return done() }

    line = applyPatterns(line, labels)

    if (fmt === 'xml' || /^\s*</.test(line)) {
      line = xmlRules(line, labels)
      return done()
    }
    if (fmt === 'json' || fmt === 'yaml' || (fmt === 'unknown' && line.includes('{'))) line = inlinePairs(line, labels)

    const kv = parseKV(line, fmt)
    if (kv && isSensitiveKey(kv.key)) {
      const rest = kv.rest
      const t = rest.trim()
      const head = kv.pre + kv.q + kv.key + kv.q + kv.sep
      const nk = kv.key.toLowerCase().replace(/[^a-z0-9]/g, '')
      if (t === '') {
        if (kv.style === 'colon' && (fmt === 'yaml' || fmt === 'unknown')) block = { kind: 'indent', indent: indentOf(line).length + (/^\s*-\s+/.test(line) ? 2 : 0) }
      } else if (isPlaceholder(restValue(t))) {
        // a reference to a secret (${VAR}, {{ x }}), not the secret: leave it visible
      } else if (kv.style === 'colon' && /^[|>][+-]?\d?\s*(#.*)?$/.test(t)) {
        block = { kind: 'indent', indent: indentOf(line).length + (/^\s*-\s+/.test(line) ? 2 : 0) }
      } else if (/^[[{]/.test(t)) {
        if (!(nk === 'connectionstrings' && t[0] === '{')) {
          const depth = depthOf(t)
          labels.push('secret-key')
          if (depth > 0) {
            line = head + t[0]
            block = { kind: 'depth', depth }
          } else {
            line = head + maskRest(t, fmt)
          }
        }
      } else if (!isPlaceholder(restValue(t))) {
        labels.push('secret-key')
        line = head + maskRest(t, fmt)
      }
    }
    done()
  })
  return { text: outLines.join('\n'), masked }
}

export function redactBuffer (buf, name = '') {
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf)
  const base = path.basename(String(name).replace(/\\/g, '/'))
  if (b.length > MAX_BYTES) return { ok: false, reason: `file is larger than ${MAX_BYTES} bytes; not redacted` }
  if (UNSUPPORTED_EXT.test(base)) return { ok: false, reason: 'binary or unsupported secret-store format; it cannot be redacted' }
  if (b.subarray(0, 8000).includes(0)) return { ok: false, reason: 'binary content; it cannot be redacted' }
  let text = b.toString('utf8')
  if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1)
  const keyish = /\.(pem|key)$/i.test(base) || /^id_(rsa|dsa|ecdsa|ed25519)$/i.test(base)
  if (keyish && !/-----BEGIN [A-Z ]+-----/.test(text) && !/^(ssh-|ecdsa-)/m.test(text)) {
    return { ok: false, reason: 'key material without recognisable PEM markers; it cannot be verified as redacted' }
  }
  const r = redactText(text, name)
  return { ok: true, text: r.text, masked: r.masked }
}

export function scanSecrets (text) {
  const found = []
  const lines = String(text).split('\n')
  lines.forEach((raw, i) => {
    const line = raw.replace(/\r$/, '')
    let best = null
    const note = (label, confidence) => { if (!best || (confidence === 'high' && best.confidence !== 'high')) best = { line: i + 1, label, confidence } }
    if (PEM_BEGIN.test(line)) note('private-key', 'high')
    for (const [label, re, how, conf] of PATTERNS) {
      re.lastIndex = 0
      let m
      while ((m = re.exec(line))) {
        const v = how === 'group2' ? m[2] : m[0]
        if (how === 'group2' && isPlaceholder(v)) continue
        note(label, typeof conf === 'function' ? conf(v) : conf)
        if (m[0] === '') re.lastIndex++
      }
    }
    if (!best) {
      const kv = parseKV(line, 'unknown')
      if (kv && isSensitiveKey(kv.key)) {
        const v = restValue(kv.rest.trim())
        if (!isPlaceholder(v) && v.length >= 6 && !/\s/.test(v) && !/^[[{]/.test(v)) note('secret-key', 'weak')
      }
    }
    if (best) found.push(best)
  })
  return found
}
