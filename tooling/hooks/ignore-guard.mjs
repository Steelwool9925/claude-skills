#!/usr/bin/env node
// ignore-guard.mjs — PreToolUse on Read/Edit/Write/MultiEdit/NotebookEdit/Grep/Glob/Bash. Hook #4.
// Enforces the global ignore list from ~/.claude/CLAUDE.md plus the project's `.claudeignore`
// for every file tool AND for shell commands (shell tools never saw the list before).
// Decision is ASK, not deny: the global rule says "if accessing an ignored path is ever genuinely
// necessary, stop and ask first", and a hard deny would also lock the user out of editing their
// own settings. The older verify-command.sh hook still hard-blocks raw credential paths first.
// Secrets redactor (M2): a Read of an ignored file is redirected to a masked copy (PreToolUse `allow` + `updatedInput`),
// and a Bash READ verb on an ignored path is denied with a pointer to `redactor.read`. Both fail CLOSED. The redactor
// is loaded dynamically so a missing module only blocks ignored-file reads, never every tool call.
import path from 'node:path'
import fs from 'node:fs'
import os from 'node:os'
import crypto from 'node:crypto'
import { isMain, runHook, preDecision, norm, simpleCommands, targetPath, strictest } from './lib.mjs'

let RED = null
try { RED = await import('./redactor.mjs') } catch { RED = null }

const COPY_TTL_MS = 3600 * 1000
const READ_VERBS = new Set(['cat', 'type', 'head', 'tail', 'more', 'less', 'tac', 'nl', 'grep', 'egrep', 'fgrep', 'rg', 'ag', 'sed', 'awk', 'gawk', 'cut', 'sort',
  'strings', 'xxd', 'od', 'hexdump', 'base64', 'certutil', 'source', 'get-content', 'gc', 'select-string', 'sls', 'findstr', 'cp', 'copy', 'xcopy', 'robocopy',
  'copy-item', 'cpi'])
const WRAPPERS = new Set(['bash', 'sh', 'zsh', 'dash', 'pwsh', 'powershell', 'cmd', 'eval'])

// [label, regex tested against the lower-cased, slash-normalised path]
export const GLOBAL_PATTERNS = [
  ['.aws/', /(^|\/)\.aws(\/|$)/],
  ['.azure/', /(^|\/)\.azure(\/|$)/],
  ['.kube/', /(^|\/)\.kube(\/|$)/],
  ['kubeconfig*', /(^|\/)kubeconfig[^/]*$/],
  ['*.pem', /\.pem$/],
  ['*.key', /\.key$/],
  ['*.pub', /\.pub$/],
  ['*.pfx', /\.pfx$/],
  ['.env', /(^|\/)\.env(\.[^/]*)?$/],
  ['*.local', /\.local$/],
  ['secrets/', /(^|\/)secrets(\/|$)/],
  ['credentials*', /(^|\/)credentials[^/]*$/],
  // appsettings.* — config files only; a source file such as AppSettings.cs is not a secret store
  ['appsettings.*', /(^|\/)appsettings(\.[^./]+)*\.(json|ya?ml|xml|config)$/],
  ['application-*.yml', /(^|\/)application-[^/]*\.(ya?ml|properties)$/],
  ['config.json', /(^|\/)config\.json$/],
  ['web.config', /(^|\/)web\.config$/],
  ['.claude/settings.json', /(^|\/)\.claude\/settings\.json$/],
  ['.claude/hooks/', /(^|\/)\.claude\/hooks(\/|$)/]
]

// Secret stores that are not on the global list but are just as sensitive. Matched by NAME ONLY:
// the guard never opens a file, it only asks before a tool call touches one. Kept separate so the
// global list above stays an exact mirror of ~/.claude/CLAUDE.md.
export const SECRET_PATTERNS = [
  ['ssh private key', /(^|\/)id_(rsa|dsa|ecdsa|ed25519)(\.[^/]*)?$/],
  ['.ssh/', /(^|\/)\.ssh(\/|$)/],
  ['*.p12 / *.jks / *.keystore / *.ppk', /\.(p12|jks|keystore|ppk)$/],
  ['*.kdbx', /\.kdbx$/],
  ['.npmrc / .netrc / .pgpass / .htpasswd', /(^|\/)\.(npmrc|netrc|pgpass|htpasswd)$/],
  ['.git-credentials', /(^|\/)\.git-credentials$/],
  ['.docker/config.json', /(^|\/)\.docker\/config\.json$/],
  ['.vault-token', /(^|\/)\.vault-token$/],
  ['*.tfvars / *.tfstate', /\.(tfvars|tfstate)(\.backup)?$/],
  ['secrets.* / secret.*', /(^|\/)secrets?\.(json|ya?ml|toml|xml|txt|properties|ini)$/],
  ['*.secret / *.secrets', /\.secrets?$/],
  ['local.settings.json', /(^|\/)local\.settings\.json$/],
  ['service-account*.json', /(^|\/)service[-_]?account[^/]*\.json$/],
  ['*_credentials.json / *-credentials.json', /[-_]credentials\.json$/]
]

/** Turns one .claudeignore line into a regex, or null for blanks and comments. */
export function ignoreLineToRegex (line) {
  let l = line.trim()
  if (!l || l.startsWith('#') || l.startsWith('!')) return null
  const dirOnly = l.endsWith('/')
  l = l.replace(/^\//, '').replace(/\/$/, '')
  const esc = l.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*\*/g, '\u0000').replace(/\*/g, '[^/]*').replace(/\u0000/g, '.*').replace(/\?/g, '[^/]')
  return new RegExp(`(^|/)${esc}${dirOnly ? '(/|$)' : '(/.*)?$'}`, 'i')
}

export function loadProjectPatterns (cwd) {
  try {
    const text = fs.readFileSync(path.join(cwd, '.claudeignore'), 'utf8')
    return text.split(/\r?\n/).map(ignoreLineToRegex).filter(Boolean)
  } catch { return [] }
}

export function matchIgnored (p, projectRegexes = []) {
  const n = norm(p).toLowerCase()
  if (!n) return null
  for (const [label, re] of GLOBAL_PATTERNS) if (re.test(n)) return label
  for (const [label, re] of SECRET_PATTERNS) if (re.test(n)) return label
  for (const re of projectRegexes) if (re.test(n)) return '.claudeignore'
  return null
}

const looksLikePath = t => /[/\\.]/.test(t) && !/^-/.test(t) && !/^https?:/.test(t)

const askReason = (c, label) => `"${c}" matches the ignore list (${label}). The global rule is to stop and ask before touching it.`

/** Command name of a token list: skips VAR=x prefixes, strips the directory and a .exe suffix, lower-cases. */
function commandName (toks) {
  const t = toks.find(x => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(x))
  return t ? path.basename(norm(t)).toLowerCase().replace(/\.exe$/, '') : ''
}

/** `node <...>/tooling/cli.mjs redactor.<fn> ['json']` and nothing else: the one sanctioned way to read an ignored file. */
function isRedactorCli (toks) {
  return toks.length >= 3 && toks.length <= 4 && path.basename(norm(toks[0])).toLowerCase().replace(/\.exe$/, '') === 'node' &&
    /(^|\/)tooling\/cli\.mjs$/.test(norm(toks[1])) && /^redactor\./.test(toks[2])
}

/** Every simple command in a line, also descending into `bash -c "..."`-style wrapper arguments. */
function segmentsOf (line, depth = 0) {
  const out = []
  for (const s of simpleCommands(line)) {
    out.push(s)
    if (depth < 2 && s.toks.length && WRAPPERS.has(commandName(s.toks))) {
      for (const t of s.toks.slice(1)) if (/\s/.test(t)) out.push(...segmentsOf(t, depth + 1))
    }
  }
  return out
}

function cleanupCopies (root, now = Date.now()) {
  try {
    for (const d of fs.readdirSync(root)) {
      const dir = path.join(root, d)
      try {
        if (!fs.statSync(dir).isDirectory()) continue
        for (const f of fs.readdirSync(dir)) {
          const p = path.join(dir, f)
          try { if (now - fs.statSync(p).mtimeMs > COPY_TTL_MS) fs.unlinkSync(p) } catch {}
        }
        if (fs.readdirSync(dir).length === 0) fs.rmdirSync(dir)
      } catch {}
    }
  } catch {}
}

function writeCopy (root, sessionId, abs, text) {
  cleanupCopies(root)
  const dir = path.join(root, String(sessionId || 'nosession').replace(/[^A-Za-z0-9_-]/g, '_'))
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const copy = path.join(dir, `r-${crypto.createHash('sha1').update(abs).digest('hex').slice(0, 10)}.txt`)
  fs.writeFileSync(copy, text, { mode: 0o600 })
  return copy
}

/** Read of an ignored file: serve a masked copy, or deny. Never returns the original. */
function redirectRead (input, p, label, deps) {
  const ti = input.tool_input || {}
  const abs = path.resolve(input.cwd || process.cwd(), p)
  let st
  try { st = fs.statSync(abs) } catch { return preDecision('ask', askReason(p, label)) }
  if (!st.isFile()) return preDecision('ask', askReason(p, label))
  const red = 'redactor' in deps ? deps.redactor : RED
  const deny = why => preDecision('deny', `"${p}" matches the ignore list (${label}) and cannot be shown: ${why}. Nothing was read.`)
  if (!red) return deny('the redactor is unavailable (fail closed)')
  try {
    if (st.size > red.MAX_BYTES) return deny(`file is larger than ${red.MAX_BYTES} bytes`)
    const r = red.redactBuffer(fs.readFileSync(abs), abs)
    if (!r.ok) return deny(r.reason)
    const root = deps.tmpRoot || path.join(os.tmpdir(), 'claude-redacted')
    const copy = writeCopy(root, input.session_id, abs, r.text)
    const lines = r.masked.map(m => m.line)
    const note = lines.length ? `${lines.length} line(s) masked: lines ${lines.join(', ')}` : 'no secret values were detected'
    return {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'allow',
        permissionDecisionReason: `"${p}" matches the ignore list (${label}); showing a redacted copy (${note}).`,
        updatedInput: { ...ti, file_path: copy },
        additionalContext: `This is a REDACTED copy of ${p}: secret values were replaced by [REDACTED] (${note}). Line numbers match the original. Edit the original path, not this copy.`
      }
    }
  } catch {
    return deny('redaction failed (fail closed)')
  }
}

function bashFindings (command, regs) {
  const findings = []
  for (const { toks } of segmentsOf(command)) {
    if (isRedactorCli(toks)) continue
    const hit = toks.filter(looksLikePath).map(t => [t, matchIgnored(t, regs)]).find(([, l]) => l)
    if (!hit) continue
    const [c, label] = hit
    const reads = READ_VERBS.has(commandName(toks)) || toks.some(t => t === '<' || /^<[^<&]/.test(t))
    findings.push(reads
      ? { decision: 'deny', reason: `"${c}" matches the ignore list (${label}) and this command would print or copy it. Read a masked version instead: node ~/.claude/skills/tooling/cli.mjs redactor.read '["${norm(c)}"]'` }
      : { decision: 'ask', reason: askReason(c, label) })
  }
  return strictest(findings)
}

export function evaluate (input, projectRegexes, deps = {}) {
  if (!input) return null
  const tool = input.tool_name || ''
  const ti = input.tool_input || {}
  const cwd = input.cwd || process.cwd()
  const regs = projectRegexes || loadProjectPatterns(cwd)
  const candidates = []
  if (tool === 'Read') {
    const p = targetPath(input)
    const label = p && matchIgnored(p, regs)
    if (label) return redirectRead(input, p, label, deps)
    return null
  }
  if (/^(Edit|Write|MultiEdit|NotebookEdit)$/.test(tool)) candidates.push(targetPath(input))
  else if (tool === 'Grep') { candidates.push(ti.path); candidates.push(ti.glob) }
  else if (tool === 'Glob') { candidates.push(ti.path); candidates.push(ti.pattern) }
  else if (/^(Bash|PowerShell)$/.test(tool) && ti.command) {
    const f = bashFindings(ti.command, regs)
    return f ? preDecision(f.decision, f.reason) : null
  } else return null
  for (const c of candidates.filter(Boolean)) {
    const label = matchIgnored(c, regs)
    if (label) return preDecision('ask', askReason(c, label))
  }
  return null
}

if (isMain(import.meta.url)) runHook(input => evaluate(input))
