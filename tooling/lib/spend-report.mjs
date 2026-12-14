// spend-report.mjs — where the tokens go, across every project's transcripts. Report only: it reads
// transcripts, prints counts and prices, never a message or tool result, and changes nothing.
//
// The headline is the median first-turn context in tokens (what a session carries before the first
// prompt is answered), because that figure rides along on every later turn as a cache read and is the
// one repo changes can move. Dollars come from `token-cost` (API-equivalent, reporting only: a
// subscription meter may weight token classes differently, so tokens are printed beside them).
//
// A session's cost is split evenly across the skills it invoked (`<command-name>` lines and `Skill`
// tool calls); sessions that invoked none are listed as "(no skill)".
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { sessionCost } from './token-cost.mjs'

const BIG_CONTEXT = 200000
const IGNORED_COMMANDS = /^(clear|model|goal|compact|effort|fast|login|help|exit|config|cost|status|resume)$/

const median = xs => (xs.length ? [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)] : 0)
const pct = (a, b) => (b ? Math.round((a / b) * 100) : 0)
const k = n => (n >= 1e6 ? (n / 1e6).toFixed(1) + 'M' : n >= 1e3 ? Math.round(n / 1e3) + 'k' : String(n))

/** Main-thread facts of one transcript: first-turn context, cache reads above BIG_CONTEXT, skills named. */
export function sessionFacts (file) {
  const seen = new Set()
  const skills = new Set()
  let firstContext = 0
  let cacheRead = 0
  let bigRead = 0
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    if (!line) continue
    if (line.includes('<command-name>')) {
      const m = line.match(/<command-name>\/?([\w:-]+)<\/command-name>/)
      if (m && !IGNORED_COMMANDS.test(m[1])) skills.add(m[1])
    }
    if (line.includes('"name":"Skill"')) {
      const m = line.match(/"name":"Skill","input":\{"skill":"([^"]+)"/)
      if (m) skills.add(m[1])
    }
    if (!line.includes('"usage"')) continue
    let entry
    try { entry = JSON.parse(line) } catch { continue }
    const msg = entry && entry.message
    if (!msg || msg.role !== 'assistant' || !msg.usage || entry.isSidechain === true) continue
    const id = msg.id || entry.uuid
    if (id && seen.has(id)) continue
    seen.add(id)
    const u = msg.usage
    const read = u.cache_read_input_tokens || 0
    const context = (u.input_tokens || 0) + read + (u.cache_creation_input_tokens || 0)
    if (!firstContext && context > 0) firstContext = context
    cacheRead += read
    if (context >= BIG_CONTEXT) bigRead += read
  }
  return { firstContext, cacheRead, bigRead, skills: [...skills] }
}

/** Builds the report for `projectsDir` (default `~/.claude/projects`). Returns plain text, one line per fact. */
export function report (projectsDir = path.join(os.homedir(), '.claude', 'projects'), since) {
  const sinceMs = since ? Date.parse(since) : 0
  if (since && Number.isNaN(sinceMs)) return `bad date '${since}': use YYYY-MM-DD`
  let projects
  try { projects = fs.readdirSync(projectsDir).filter(n => fs.statSync(path.join(projectsDir, n)).isDirectory()) } catch { return `no transcripts under ${projectsDir}` }
  const byModel = {}
  const bySkill = {}
  const byProject = {}
  const firsts = []
  const byWeek = {}
  const tot = { usd: 0, sessions: 0, cacheRead: 0, bigRead: 0, write: 0, output: 0, input: 0 }
  for (const p of projects) {
    for (const n of fs.readdirSync(path.join(projectsDir, p)).filter(f => f.endsWith('.jsonl'))) {
      const file = path.join(projectsDir, p, n)
      let cost, facts, mtime
      try { mtime = fs.statSync(file).mtimeMs } catch { continue }
      if (mtime < sinceMs) continue
      try { cost = sessionCost(file); facts = sessionFacts(file) } catch { continue }
      tot.sessions++
      const wk = new Date(Math.floor(mtime / 6048e5) * 6048e5).toISOString().slice(0, 10)
      const w = byWeek[wk] ||= { usd: 0, sessions: 0, tokens: 0, opus: 0 }
      w.usd += cost.usd; w.sessions++
      for (const l of cost.lines) { const tk = l.input + l.output + l.cacheRead + l.write5m + l.write1h; w.tokens += tk; if (/opus/i.test(l.model)) w.opus += tk }
      tot.usd += cost.usd
      tot.cacheRead += facts.cacheRead
      tot.bigRead += facts.bigRead
      if (facts.firstContext) firsts.push(facts.firstContext)
      const proj = byProject[p] ||= { usd: 0, sessions: 0, firsts: [] }
      proj.usd += cost.usd
      proj.sessions++
      if (facts.firstContext) proj.firsts.push(facts.firstContext)
      for (const l of cost.lines) {
        const m = byModel[l.model] ||= { usd: 0, input: 0, output: 0, cacheRead: 0, write: 0 }
        m.usd += l.usd; m.input += l.input; m.output += l.output; m.cacheRead += l.cacheRead; m.write += l.write5m + l.write1h
        tot.input += l.input; tot.output += l.output; tot.write += l.write5m + l.write1h
      }
      const names = facts.skills.length ? facts.skills : ['(no skill)']
      for (const s of names) {
        const e = bySkill[s] ||= { usd: 0, sessions: 0 }
        e.usd += cost.usd / names.length
        e.sessions++
      }
    }
  }
  const all = tot.cacheRead + tot.write + tot.output + tot.input
  const out = [
    `sessions ${tot.sessions} in ${projects.length} projects; API-equivalent $${tot.usd.toFixed(2)}`,
    `first-turn context tokens: median ${median(firsts)} (min ${Math.min(...firsts, Infinity) === Infinity ? 0 : Math.min(...firsts)}, max ${Math.max(0, ...firsts)})`,
    `tokens: cache read ${k(tot.cacheRead)} (${pct(tot.cacheRead, all)}%), cache write ${k(tot.write)}, output ${k(tot.output)}, input ${k(tot.input)}`,
    `cache reads made at ${k(BIG_CONTEXT)}+ context: ${pct(tot.bigRead, tot.cacheRead)}%`,
    'by model:'
  ]
  for (const [m, v] of Object.entries(byModel).sort((a, b) => b[1].usd - a[1].usd)) out.push(`  ${m} $${v.usd.toFixed(2)} (${pct(v.usd, tot.usd)}%) read ${k(v.cacheRead)} write ${k(v.write)} out ${k(v.output)}`)
  out.push('by 7-day window (windows start Thursday UTC, session counted by its last write; line them up with your usage meter):')
  for (const [d, v] of Object.entries(byWeek).sort().slice(-8)) out.push(`  from ${d} $${v.usd.toFixed(2)} tokens ${k(v.tokens)} opus ${pct(v.opus, v.tokens)}% of tokens, ${v.sessions} sessions`)
  out.push('by skill (session cost split across the skills it invoked):')
  for (const [s, v] of Object.entries(bySkill).sort((a, b) => b[1].usd - a[1].usd).slice(0, 12)) out.push(`  ${s} $${v.usd.toFixed(2)} (${pct(v.usd, tot.usd)}%) in ${v.sessions} sessions`)
  out.push('by project:')
  for (const [p, v] of Object.entries(byProject).sort((a, b) => b[1].usd - a[1].usd).slice(0, 8)) out.push(`  ${p} $${v.usd.toFixed(2)} sessions ${v.sessions} median first-turn context ${median(v.firsts)}`)
  return out.join('\n') + '\n'
}
report.rawOutput = true
