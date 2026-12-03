#!/usr/bin/env node
// Stop hook, soft — a final message that proposes an issue, asks for a decision, recommends an option
// or lists remaining work must carry a `근거:` line naming the kind of record behind it. The check is
// mechanical: it never judges whether the evidence is good.
//
// Never blocks: a re-prompt returns Stop `hookSpecificOutput.additionalContext`, so the model gets one
// continuation, and `stop_hook_active` keeps that to one. Hook bugs exit 0 silently.

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { isMain } from '../../scripts/is-main.mjs'
import { sessionId } from './review-loop-gate.mjs'
import { citedIds, unverifiedIds } from './repro-gate.mjs'
import { readEntries } from './step35-verify-gate.mjs'

const AUDIT_FILE = process.env.HOOK_AUDIT_LOG
  ? path.resolve(process.env.HOOK_AUDIT_LOG)
  : path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'hook-audit.jsonl')

export const TRIGGER_RE = /이슈\s*(후보|제안|생성|로\s*(분리|다루|넘기))|후속\s*이슈|별도\s*이슈|새\s*이슈|정해\s*주세요|정하셔야|결정이?\s*(필요|대기)|권합니다|권장|권고|남은\s*(일|작업|것)|남아\s*있|할\s*일|follow-up issue|separate issue|remaining work/i

export const EVIDENCE_KINDS = ['운영 데이터', '공식 기록', '코드 읽기만', '미확인']

// #1974 — a gated message whose own 미확인 line names a Step-0 row is the proposal the `미확인` rule says
// not to make; this only asks for the measurement.
const STEP0_ROW_RE = /\buptime\b|업타임|\bprobe\b|프로브|\bhistory\b|히스토리|(?:인시던트|장애)\s*이력|\bgap\b|카테고리 공백|\bboundary\b|제품 경계|step-?0/i

const EVIDENCE_LINE_RE = /^\s*(?:[-*]\s*)?\**근거\**\s*:\s*\**\s*(.*)$/gm

// #2080 — a line that says part of its basis was not checked.
const ADMITTED_RE = /미확인|추정|확인하지 않/

// #2102 — a run of two evidence lines under at least this many prose lines.
export const STACKED_MIN_PROSE = 6

const EVIDENCE_LINE = new RegExp(EVIDENCE_LINE_RE.source)

export function hasStackedRun(text) {
  let prose = 0
  let run = 0
  let gap = 0
  for (const line of text.split('\n')) {
    if (!line.trim()) continue
    if (!EVIDENCE_LINE.test(line)) {
      run = 0
      prose++
      continue
    }
    run++
    if (run === 1) gap = prose
    if (run === 2 && gap >= STACKED_MIN_PROSE) return true
    prose = 0
  }
  return false
}

export function classify(text) {
  const trigger = TRIGGER_RE.test(text)
  const counts = Object.fromEntries(EVIDENCE_KINDS.map((k) => [k, 0]))
  let lines = 0
  let untyped = 0
  let unmeasuredRows = 0
  let admittedLines = 0
  for (const m of text.matchAll(EVIDENCE_LINE_RE)) {
    lines++
    const kind = EVIDENCE_KINDS.find((k) => m[1].startsWith(k))
    if (kind) counts[kind]++
    else untyped++
    if (kind === '미확인' && STEP0_ROW_RE.test(m[1])) unmeasuredRows++
    if (kind === '미확인' ? trigger : (kind === '운영 데이터' || kind === '공식 기록') && ADMITTED_RE.test(m[1])) admittedLines++
  }
  const missing = trigger && lines === 0
  const stepZero = trigger && unmeasuredRows > 0
  const admitted = !stepZero && admittedLines > 0
  const stacked = hasStackedRun(text)
  return { trigger, lines, untyped, counts, missing, stepZero, admitted, stacked }
}

export function auditNote(c) {
  const [ops, official, code, unverified] = EVIDENCE_KINDS.map((k) => c.counts[k])
  return `trigger=${c.trigger ? 1 : 0} lines=${c.lines} ops=${ops} official=${official} code=${code} unverified=${unverified} untyped=${c.untyped} stepzero=${c.stepZero ? 1 : 0} admitted=${c.admitted ? 1 : 0} stacked=${c.stacked ? 1 : 0}`
}

export const FEEDBACK =
  'Your final message proposes an issue, asks for a decision, recommends an option or lists remaining work, ' +
  'but carries no `근거:` line. Re-send it with one `근거:` line under each such item, starting with the kind of ' +
  `record it rests on — ${EVIDENCE_KINDS.map((k) => `\`${k}\``).join(' / ')} — then the count, quote or command. ` +
  'If the only basis is reading code or issue text, write `코드 읽기만`; if nothing was checked, write `미확인` and do not propose it. ' +
  'If the message has no such item, re-send it unchanged.'

export const STEP0_FEEDBACK =
  'This message\'s `근거:` line says a Step-0 row ' +
  '(uptime / history / probe / gap / boundary) is `미확인`. If it concerns adding or holding a service, an unmeasured ' +
  'row means measuring it, not recommending: run `node scripts/service-step0.mjs measure …`, then re-send with the ' +
  'measured numbers, or withdraw the recommendation (#1974). Otherwise this note does not apply.'

export const ADMITTED_FEEDBACK =
  'A `근거:` line in this message says part of its basis was not checked (`미확인` / `추정` / `확인하지 않`). ' +
  'If that part can be checked in this session, check it now and re-send with the result. If it cannot, drop the ' +
  'claim or the proposal that rests on it and re-send. Do not only split or retype the line (#2080).'

export const STACKED_FEEDBACK =
  'Two or more `근거:` lines in a row follow a block of text. ' +
  'Re-send with each `근거:` line directly under the one item it supports (#2102).'

export const REPRO_FEEDBACK =
  'This message cites a reviewer finding (`F<round>.<n>`) that this session has not shown to reproduce: its `cmd` and ' +
  '`control_cmd` must have been run with Bash exactly as the reviewer wrote them, each output containing its `expect` / `control_expect`. ' +
  'Run them and re-send with the result, or drop the claim that rests on it; a block missing a field cannot be cited (#2102).'

function unverifiedFindings(text, transcriptPath) {
  return citedIds(text).length ? unverifiedIds(text, readEntries(transcriptPath)) : []
}

function feedbackFor(c) {
  if (c.missing) return FEEDBACK
  if (c.stepZero) return STEP0_FEEDBACK
  if (c.admitted) return ADMITTED_FEEDBACK
  return STACKED_FEEDBACK
}

function audit(decision, note, hook = 'evidence-line-gate') {
  try {
    fs.appendFileSync(
      AUDIT_FILE,
      JSON.stringify({ ts: new Date().toISOString(), hook, decision, note }) + '\n',
    )
  } catch {}
}

function main() {
  let input
  try {
    input = JSON.parse(fs.readFileSync(0, 'utf8'))
  } catch {
    return
  }
  const text = typeof input.last_assistant_message === 'string' ? input.last_assistant_message : ''
  const s = sessionId(input.transcript_path)
  if (input.stop_hook_active) {
    if (text) {
      const r = classify(text)
      audit('refire', `admitted=${r.admitted ? 1 : 0} missing=${r.missing ? 1 : 0} stacked=${r.stacked ? 1 : 0} s=${s}`)
    }
    return
  }
  if (!text) {
    audit('skip', 'no last_assistant_message')
    return
  }
  const c = classify(text)
  const reprompt = c.missing || c.stepZero || c.admitted || c.stacked
  audit(reprompt ? 'warn' : 'clean', `${auditNote(c)} s=${s}`)
  if (reprompt) {
    process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'Stop', additionalContext: feedbackFor(c) } }))
    return
  }
  let bad = []
  if (c.trigger) {
    try {
      bad = unverifiedFindings(text, input.transcript_path)
    } catch {
      audit('skip', `stop:transcript-unreadable s=${s}`, 'repro-gate')
    }
  }
  if (bad.length) {
    audit('warn', `stop:${bad.map((b) => `${b.id}:${b.reason}`).join(',')} s=${s}`, 'repro-gate')
    process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'Stop', additionalContext: REPRO_FEEDBACK } }))
  }
}

if (isMain(import.meta.url)) {
  try {
    main()
  } catch {}
}
