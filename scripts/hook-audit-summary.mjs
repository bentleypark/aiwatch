#!/usr/bin/env node
// Summarize .claude/hook-audit.jsonl — the audit log written by the workflow-gate
// hooks (#415 Phase 2). The point: see whether the gates change behavior.
//   - how often each hook fires, by decision
//   - last-7-days totals + a per-day trend over the last 14 days
//   - the most recent N entries
//
// Run:  node scripts/hook-audit-summary.mjs [--last N] [--days D] [--branches N]
// Defaults: --last 15, --days 14. The log is gitignored; absent log = "nothing
// logged yet" (not an error).

import { readFileSync, existsSync, readdirSync } from 'node:fs'
import { resolve, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseLines, subtractOnce, sharedAuditDir } from './hook-audit-sync.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
// Default to the real gitignored log; HOOK_AUDIT_LOG overrides it (used by the unit test to point at
// a temp fixture without touching the real log).
const LOG = process.env.HOOK_AUDIT_LOG ? resolve(process.env.HOOK_AUDIT_LOG) : resolve(HERE, '..', '.claude', 'hook-audit.jsonl')

const argv = process.argv.slice(2)
const intArg = (flag, def) => {
  const i = argv.indexOf(flag)
  if (i === -1 || i === argv.length - 1) return def
  const n = Number(argv[i + 1])
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : def
}
const LAST_N = intArg('--last', 15)
const DAYS = intArg('--days', 14)
// #1245 — the per-branch rows shown. Truncation is announced in the output: a dropped row here would
// read as "that branch ran no reviews".
const BRANCH_ROWS = intArg('--branches', 10)

// #1844 — every machine's synced lines in the memory bundle. A test pointing HOOK_AUDIT_LOG at a fixture
// reads the bundle only when HOOK_AUDIT_SHARED_DIR names one, so the real bundle never leaks into it.
const SHARED = process.env.HOOK_AUDIT_SHARED_DIR !== undefined
  ? (process.env.HOOK_AUDIT_SHARED_DIR ? resolve(process.env.HOOK_AUDIT_SHARED_DIR) : null)
  : (process.env.HOOK_AUDIT_LOG ? null : sharedAuditDir())
const sharedFiles = SHARED && existsSync(SHARED)
  ? readdirSync(SHARED).filter((f) => f.endsWith('.jsonl')).map((f) => join(SHARED, f))
  : []

if (!existsSync(LOG) && sharedFiles.length === 0) {
  console.log(`No hook audit log yet (${LOG}).`)
  console.log('Hooks write to it on each fire — run something that triggers a git mutation or end a turn, then re-run this.')
  process.exit(0)
}

const entries = existsSync(LOG) ? parseLines(readFileSync(LOG, 'utf8')) : []
// This machine's own synced file repeats lines already in the local log; count each event once.
for (const file of sharedFiles) entries.push(...subtractOnce(parseLines(readFileSync(file, 'utf8')), entries))
if (sharedFiles.length) entries.sort((a, b) => String(a.ts).localeCompare(String(b.ts)))

if (entries.length === 0) {
  console.log(`Hook audit log is present but has no parseable entries (${LOG}).`)
  process.exit(0)
}

// #415 effectiveness: distinguish actual VIOLATIONS from preventive telemetry.
// Most decisions are telemetry, not evidence the gate caught a violation:
//   - warn (git-mutation): a step-3.5 REMINDER fires on every git mutation — not a violation,
//     count scales with workload, so its trend is meaningless as an effectiveness signal.
//   - inject/clean/pass/skip: pure telemetry (gate is on / turn ended cleanly).
// `isViolation` below is the one list of what counts as an intercepted violation.
// This count is a floor, not a total: see the step-3.5 section below for what it still cannot see.
const isViolation = (e) => {
  if (e.decision === 'block') return true
  if (typeof e.note === 'string' && /\bno_verify=1\b/.test(e.note)) return true
  // #657 step-3.5 hard gate (step35-verify-gate): a `deny` blocked a real attempt — an intercepted
  // violation — EXCEPT `fail-closed`, which is a gate-HEALTH signal (transcript unreadable), not a
  // caught violation. NOTE a step35 commit-deny is ALSO where false-positives live (a real user
  // confirmation the parser missed); see the dedicated step35 section below for the caveat.
  if (e.hook === 'step35-verify-gate' && e.decision === 'deny' && e.note !== 'fail-closed') return true
  // #1974 service-add-gate: a `deny` stopped a new service id going in.
  if (e.hook === 'service-add-gate' && e.decision === 'deny') return true
  if (e.hook === 'repro-gate' && e.decision === 'deny' && e.note !== 'fail-closed') return true
  // NOTE `review-loop-gate` (#1150) never emits a `deny` — it is telemetry, not a gate, for the reasons
  // recorded in its own header. It contributes nothing to this tally; its output is read by the 🔁 section.
  return false
}

const dayKey = (ts) => (typeof ts === 'string' && ts.length >= 10 ? ts.slice(0, 10) : 'unknown')
const todayUTC = new Date().toISOString().slice(0, 10)
const cutoff7 = new Date(Date.now() - 7 * 86_400_000).toISOString().slice(0, 10)

// Computed once and shared by the per-day trend and the tally.
const violations = entries.filter(isViolation)
const violationSet = new Set(violations)

// By hook -> by decision count
const byHook = {}
for (const e of entries) {
  const h = e.hook ?? 'unknown'
  const d = e.decision ?? 'unknown'
  byHook[h] ??= {}
  byHook[h][d] = (byHook[h][d] ?? 0) + 1
}

// Last-7-days totals (by decision, across hooks)
const last7 = entries.filter((e) => dayKey(e.ts) >= cutoff7)
const last7ByDecision = {}
for (const e of last7) {
  const d = e.decision ?? 'unknown'
  last7ByDecision[d] = (last7ByDecision[d] ?? 0) + 1
}

// Per-day trend (last DAYS days). Columns track the decisions actually emitted:
// git-mutation-gate → warn (now always on a git mutation; `pass` is legacy, kept
// for historical rows pre-#415-gap-fix); stop-nag-gate → block | skip | clean;
// workflow-gates-reminder → inject (UserPromptSubmit, fires every turn).
const dayCounts = {}
for (const e of entries) {
  const k = dayKey(e.ts)
  if (k === 'unknown') continue
  dayCounts[k] = dayCounts[k] ?? { total: 0, warn: 0, block: 0, deny: 0, skip: 0, pass: 0, clean: 0, inject: 0, other: 0, violations: 0 }
  dayCounts[k].total++
  const d = e.decision
  // `deny` is step35-verify-gate-only by current convention (no other hook emits it). If a future
  // hook logs `deny`, this column conflates them — the hook-scoped 🚦 block below stays correct.
  if (d === 'warn') dayCounts[k].warn++
  else if (d === 'block') dayCounts[k].block++
  else if (d === 'deny') dayCounts[k].deny++
  else if (d === 'skip') dayCounts[k].skip++
  else if (d === 'pass') dayCounts[k].pass++
  else if (d === 'clean') dayCounts[k].clean++
  else if (d === 'inject') dayCounts[k].inject++
  else dayCounts[k].other++
  if (violationSet.has(e)) dayCounts[k].violations++
}

const violationsLast7 = violations.filter((e) => dayKey(e.ts) >= cutoff7)
const violByKind = {}
for (const e of violations) {
  let kind
  if (e.hook === 'step35-verify-gate') {
    const n = String(e.note ?? '')
    // commit:<reason> kept whole (no-confirmation vs no-edit-event matter); others by their prefix.
    kind = 'step35:' + (n.startsWith('commit:') ? n.slice('commit:'.length) : n.split(':')[0])
  } else if (e.hook === 'service-add-gate') {
    kind = 'service-add:' + String(e.note ?? '').split(':')[0]
  } else if (e.hook === 'repro-gate') {
    kind = 'repro:' + String(e.note ?? '').split(':')[0]
  } else {
    kind = e.decision === 'block' ? 'nag-blocked' : 'no-verify-attempt'
  }
  violByKind[kind] = (violByKind[kind] ?? 0) + 1
}

// #657 step-3.5 gate — dedicated breakdown. A hard gate's denies need their own view because (a) a
// deny can be EITHER an intercepted step-3.5 skip OR a false-positive (a real user confirmation the
// CONFIRM_RE/parser missed — check whether the NEXT turn was an override/confirmation), and (b)
// `fail-closed` is a gate-health metric (should trend to ~0; nonzero = transcript read breaking).
const step35 = entries.filter((e) => e.hook === 'step35-verify-gate')
const step35Deny = step35.filter((e) => e.decision === 'deny')
const step35ByReason = {}
for (const e of step35Deny) {
  const r = String(e.note ?? 'unknown')
  step35ByReason[r] = (step35ByReason[r] ?? 0) + 1
}
const step35FailClosed = step35Deny.filter((e) => e.note === 'fail-closed').length
const step35Pass = step35.filter((e) => e.decision === 'pass').length
// A `pass` with note `commit:override` = the user had to say "검증 생략" to lift the gate on a real
// UI/Edge commit → the strongest false-positive proxy (the gate fired on already-verified work).
const step35Override = step35.filter((e) => e.decision === 'pass' && e.note === 'commit:override').length

// #1150 review-loop telemetry — its own section, because it is the deliverable rather than a side effect.
// The hook never denies (the deny designs that were measured and dropped are in
// docs/reference/workflow-hooks.md), so there is nothing here to count as an intercepted violation. What it records is what the review loop
// actually did: the round each reviewer spawn declared, or that it declared none.
const revloop = entries.filter((e) => e.hook === 'review-loop-gate')
const revloopFailOpen = {}
const revloopRounds = {}
const revloopBySession = {}
const revloopByBranch = {}
// Values the hook writes when it could not attribute a spawn to a branch. `detached` is deliberately NOT
// here: a detached HEAD is a real state of a real checkout, and that loop still happened somewhere.
const REVLOOP_UNATTRIBUTED = new Set(['no-cwd', 'no-repo', 'unknown'])
const revloopUnattributed = {}
let revloopNoBranch = 0
let revloopUndeclared = 0
for (const e of revloop) {
  const n = String(e.note ?? '')
  if (n.startsWith('fail-open:')) {
    // Bucket on the whole reason, not its first colon-segment, so a future reason carrying a detail
    // (an errno, a count) stays distinguishable from its siblings rather than merging with them.
    const why = n.slice('fail-open:'.length)
    revloopFailOpen[why] = (revloopFailOpen[why] ?? 0) + 1
    continue
  }
  // Bounded at `:` so the branch field #1245 appends after the session cannot be swallowed. Git forbids
  // `:` in a ref name, so this cannot truncate a real branch either; a pre-#1245 line has nothing after
  // the session and parses unchanged.
  const s = /:s=([^:\s]+)/.exec(n)?.[1]
  if (s) revloopBySession[s] = (revloopBySession[s] ?? 0) + 1
  const m = /^round-(\d+)/.exec(n)
  if (m) revloopRounds[m[1]] = (revloopRounds[m[1]] ?? 0) + 1
  else revloopUndeclared++ // `round-none` — the prompt tracked no round
  // #1245 — per BRANCH, which is the unit a review loop actually belongs to. Session-keyed depth could
  // not answer "how many rounds did this PR take": #1237's loop shows as maxRound 7 in one session and 3
  // in another, #1241's as 8 and 3, because a loop spans sessions. Lines predating #1245 carry no branch
  // and are counted separately rather than bucketed under a guess.
  // `[^:\s]+` matches the session capture above for symmetry, not because it fixes anything observable:
  // `:b=` is the LAST field, so a greedy `\S+` behaves identically today and no test can tell them apart.
  // It is written this way so the next appended field does not reintroduce the swallowing defect that
  // one line above exists to fix.
  const b = /:b=([^:\s]+)/.exec(n)?.[1]
  if (b && REVLOOP_UNATTRIBUTED.has(b)) {
    // Not a branch — an instrument outcome. Kept OUT of the branch table for the same reason `fail-open`
    // has its own line: a health failure sitting among real branches reads as a PR that ran a loop.
    revloopUnattributed[b] = (revloopUnattributed[b] ?? 0) + 1
  } else if (b) {
    const cur = revloopByBranch[b] ?? { spawns: 0, maxRound: 0, undeclared: 0 }
    cur.spawns++
    if (m) cur.maxRound = Math.max(cur.maxRound, Number(m[1]))
    else cur.undeclared++
    revloopByBranch[b] = cur
  } else revloopNoBranch++
}
// Spawns per session is the depth proxy that needs NO cooperation from the prompt. It matters because the
// declared round is entirely self-reported, and `/pr-review-toolkit:review-pr` never tells the caller to
// state one: a loop driven straight through it records
// `round-none` throughout, so the histogram is blind in exactly the runaway case, where "stopped tracking
// rounds" and "ran long" co-occur. A session's spawn count still rises with every round.
const revloopMaxPerSession = Math.max(0, ...Object.values(revloopBySession))
const revloopFailOpenTotal = Object.values(revloopFailOpen).reduce((a, b) => a + b, 0)
const revloopRecorded = revloop.length - revloopFailOpenTotal
const days = []
for (let i = DAYS - 1; i >= 0; i--) {
  days.push(new Date(Date.now() - i * 86_400_000).toISOString().slice(0, 10))
}

const out = []
out.push(`Hook audit summary — ${LOG}${sharedFiles.length ? ` + ${sharedFiles.length} machine file(s) in ${SHARED}` : ''}`)
out.push(`Entries: ${entries.length} total · ${last7.length} in the last 7 days · as of ${todayUTC} (UTC)`)
out.push('')
out.push('By hook × decision:')
for (const [h, dec] of Object.entries(byHook)) {
  const parts = Object.entries(dec).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k}=${v}`)
  out.push(`  ${h}: ${parts.join('  ')}`)
}
out.push('')
out.push('Last 7 days by decision:')
const dprint = Object.entries(last7ByDecision).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k}=${v}`)
out.push(`  ${dprint.length ? dprint.join('  ') : '(none)'}`)
out.push('')
// The effectiveness signal (#415): real violations intercepted, separated from preventive
// telemetry. A LOW/declining violation count is the goal — telemetry (warn/inject) is not.
out.push('⚖️  Violations intercepted (real signal; still UNDERCOUNTS — a step-3.5 skip the gate misses is invisible):')
const vkind = Object.entries(violByKind).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k}=${v}`)
out.push(`  ${violations.length} total · ${violationsLast7.length} in last 7d${vkind.length ? '  (' + vkind.join(', ') + ')' : ''}`)
out.push('')
out.push(`Per-day (last ${DAYS} days)  [total | violations | warn | block | deny | skip | pass | clean | inject]:`)
for (const d of days) {
  const c = dayCounts[d]
  if (!c) { out.push(`  ${d}   0`); continue }
  out.push(`  ${d}   ${c.total} | ${c.violations} | ${c.warn} | ${c.block} | ${c.deny} | ${c.skip} | ${c.pass} | ${c.clean} | ${c.inject}`)
}
out.push('')
// #657 step-3.5 hard gate — its own block (denies are ambiguous: intercept vs false-positive).
if (step35.length) {
  out.push('🚦 step-3.5 hard gate (#657):')
  const reasons = Object.entries(step35ByReason).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k}=${v}`)
  out.push(`  ${step35Deny.length} deny · ${step35Pass} pass (UI/Edge commit allowed)${reasons.length ? '  — deny: ' + reasons.join(', ') : ''}`)
  out.push(`  ⚠️ a commit:* deny is EITHER an intercepted step-3.5 skip OR a false-positive — check if the NEXT turn was an override/confirmation (a genuine-but-unmatched reply = tune CONFIRM_RE).`)
  if (step35Override) out.push(`  ⚑ override=${step35Override} pass(es) needed a manual step-3.5 override — the strongest false-positive proxy. A rising override rate means the gate fires on work the user had already checked → tune CONFIRM_RE or soften.`)
  if (step35FailClosed) out.push(`  ❗ fail-closed=${step35FailClosed} — gate-health, NOT a violation: the transcript read is breaking. Should be ~0; investigate if it trends up.`)
  out.push('')
}
// #1150 review-loop telemetry. This hook does not gate, so read this section as a record of the loop,
// not as an enforcement tally: how deep the rounds went, and how often a round went untracked.
if (revloop.length) {
  out.push('🔁 review-loop telemetry (#1150):')
  out.push(`  ${revloopRecorded} reviewer spawn(s) recorded across ${Object.keys(revloopBySession).length} session(s) · busiest session ${revloopMaxPerSession} spawn(s)`)
  const hist = Object.entries(revloopRounds).sort((a, b) => Number(a[0]) - Number(b[0])).map(([k, v]) => `R${k}=${v}`)
  // Per SPAWN — one round spawns several reviewers — and from the round each prompt DECLARED. There is no
  // independent counter, so a deep tail here means prompts SAID they were deep, which is the signal a
  // runaway loop leaves behind.
  if (hist.length) out.push(`  first round number per spawn: ${hist.join('  ')}`)
  // A prompt that declares no round leaves no round to report. That count is the instrument's blind rate:
  // if it dwarfs the histogram, the loop ran without tracking rounds at all — the condition under which
  // every runaway loop before this hook had to be reconstructed from memory afterwards.
  if (revloopUndeclared) out.push(`  ⚑ no round declared=${revloopUndeclared} spawn(s) — the loop was not tracking rounds in those spawns, so nothing here describes their depth.`)
  // #1245 — the per-branch view.
  // Sorted by SPAWNS first. Ranking on maxRound buried the one case this section calls blind: a branch
  // whose prompts declared no rounds has maxRound 0, so it sorted below every branch with a single
  // declared round and could fall past the row cap — the runaway loop, truncated. Spawn count
  // is the depth proxy that needs no cooperation from the prompt, which is why it leads here too.
  const branches = Object.entries(revloopByBranch).sort((a, b) => b[1].spawns - a[1].spawns || b[1].maxRound - a[1].maxRound)
  if (branches.length) {
    out.push(`  per branch (#1245), busiest first:`)
    for (const [b, v] of branches.slice(0, BRANCH_ROWS)) {
      const blind = v.undeclared ? `, ${v.undeclared} undeclared` : ''
      out.push(`    ${b}: maxRound ${v.maxRound || '?'} · ${v.spawns} spawn(s)${blind}`)
    }
    if (branches.length > BRANCH_ROWS) out.push(`    … ${branches.length - BRANCH_ROWS} more branch(es)`)
  }
  const unattr = Object.entries(revloopUnattributed).sort((a, b) => b[1] - a[1])
  if (unattr.length) {
    const total = unattr.reduce((t, [, v]) => t + v, 0)
    out.push(`  ⚑ ${total} spawn(s) could not be attributed to a branch (${unattr.map(([k, v]) => `${k}=${v}`).join(', ')}) — instrument health, not a branch that ran a loop.`)
  }
  if (revloopNoBranch) out.push(`  ${revloopNoBranch} spawn(s) predate the branch field (#1245) and are not in the per-branch view.`)
  if (revloopFailOpenTotal) {
    const fo = Object.entries(revloopFailOpen).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k}=${v}`)
    out.push(`  ❗ fail-open=${revloopFailOpenTotal} — instrument health, not a finding: the hook recorded nothing for that spawn (${fo.join(', ')}). Should be ~0; a rising count means the telemetry is blind, not that the loop is healthy.`)
  }
  out.push('')
}
const svcGate = entries.filter((e) => e.hook === 'service-add-gate')
if (svcGate.length) {
  const n = (d) => svcGate.filter((e) => e.decision === d).length
  out.push('🧱 Step-0 service-add gate (#1974):')
  out.push(`  ${n('deny')} deny · ${n('pass')} pass · ${n('skip')} skip`)
  if (n('skip')) out.push(`  ❗ skip=${n('skip')} — the gate could not check and let the edit through: instrument health, not a clean pass.`)
  out.push('')
}
const reproGate = entries.filter((e) => e.hook === 'repro-gate')
if (reproGate.length) {
  const n = (pred) => reproGate.filter(pred).length
  const noId = n((e) => e.decision === 'pass' && e.note === 'no-id')
  const denied = n((e) => e.decision === 'deny' && e.note !== 'fail-closed')
  const unknownId = n((e) => e.decision === 'pass' && e.note === 'unknown-id')
  const passedWithId = n((e) => e.decision === 'pass' && !['no-id', 'unknown-id', 'override'].includes(e.note))
  out.push('🔬 reviewer-reproduction gate (#2102):')
  out.push(`  ${noId} filing(s) cited no finding id (not checked) · ${unknownId} cited only ids no report wrote (not checked) · ${passedWithId + denied} cited one (${passedWithId} passed · ${denied} denied) · ${n((e) => e.decision === 'pass' && e.note === 'override')} override · ${n((e) => e.decision === 'warn')} chat message(s) re-prompted`)
  const failClosed = n((e) => e.decision === 'deny' && e.note === 'fail-closed')
  if (failClosed) out.push(`  ❗ fail-closed=${failClosed} — gate-health, NOT a violation: the check could not run. Should be ~0.`)
  const stopUnread = n((e) => e.decision === 'skip')
  if (stopUnread) out.push(`  ❗ stop-unreadable=${stopUnread} — gate-health, NOT a violation: the Stop check could not read the transcript. Should be ~0.`)
  out.push('')
}
const evidenceAll = entries.filter((e) => e.hook === 'evidence-line-gate' && e.decision !== 'skip')
const evidence = evidenceAll.filter((e) => e.decision !== 'refire')
if (evidence.length) {
  const sum = { trigger: 0, lines: 0, ops: 0, official: 0, code: 0, unverified: 0, untyped: 0 }
  for (const e of evidence) {
    for (const m of String(e.note ?? '').matchAll(/(\w+)=(\d+)/g)) if (m[1] in sum) sum[m[1]] += Number(m[2])
  }
  const note = (e) => String(e.note ?? '')
  const sentText = (e) => (/\bstepzero=1\b/.test(note(e)) ? 'stepzero' : /\badmitted=1\b/.test(note(e)) ? 'admitted' : /\bstacked=1\b/.test(note(e)) ? 'stacked' : 'missing')
  const warned = evidence.filter((e) => e.decision === 'warn' && sentText(e) === 'missing').length
  const stackedWarned = evidence.filter((e) => e.decision === 'warn' && sentText(e) === 'stacked').length
  const admitted = { sent: 0, dropped: 0, unchanged: 0, lineDeleted: 0, unread: 0 }
  evidenceAll.forEach((e, i) => {
    if (e.decision !== 'warn' || !/\badmitted=1\b/.test(note(e))) return
    admitted.sent++
    const session = note(e).match(/\bs=(\S+)/)?.[1]
    const next = evidenceAll.slice(i + 1).find((x) => note(x).includes(` s=${session}`))
    if (next?.decision !== 'refire') admitted.unread++
    else if (/\badmitted=1\b/.test(note(next))) admitted.unchanged++
    else if (/\bmissing=1\b/.test(note(next))) admitted.lineDeleted++
    else admitted.dropped++
  })
  out.push('🧾 evidence lines (gate 5):')
  out.push(`  ${evidence.length} final message(s) checked · ${sum.trigger} had a proposal/decision/remaining-work cue · ${warned} re-prompted for a missing 근거: line`)
  out.push(`  근거: lines=${sum.lines} — 운영 데이터 ${sum.ops} · 공식 기록 ${sum.official} · 코드 읽기만 ${sum.code} · 미확인 ${sum.unverified} · untyped ${sum.untyped}`)
  out.push(`  admitted-gap re-prompts (#2080): ${admitted.sent} — continuation dropped the line ${admitted.dropped} · still carries it ${admitted.unchanged} · deleted the 근거: line but kept the cue ${admitted.lineDeleted} · no re-fire logged ${admitted.unread}`)
  out.push(`  stacked-line re-prompts (#2102): ${stackedWarned}`)
  out.push('')
}
out.push(`Most recent ${LAST_N}:`)
for (const e of entries.slice(-LAST_N)) {
  out.push(`  ${e.ts ?? '?'}  ${e.hook ?? '?'}  ${e.decision ?? '?'}  ${e.note ? '— ' + e.note : ''}`)
}
console.log(out.join('\n'))
