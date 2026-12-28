#!/usr/bin/env node
// #2102 Part A — PreToolUse, matcher `Bash`. Behaviour and limits: docs/reference/workflow-hooks.md.

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { isMain } from '../../scripts/is-main.mjs'
import { readEntries, hasUserTurnAfter } from './step35-verify-gate.mjs'

const AUDIT_FILE = process.env.HOOK_AUDIT_LOG
  ? path.resolve(process.env.HOOK_AUDIT_LOG)
  : path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'hook-audit.jsonl')

export const ISSUE_WRITE_RE = /\bgh\s+issue\s+(?:create|edit|comment)\b/
const CITED_ID_RE = /\bF\d{1,3}\.\d{1,3}\b/g

export const REPRO_OVERRIDE_RE = /재현\s?생략|skip\s?(?:the\s?)?repro/i
export const REPRO_OVERRIDE_EXAMPLES = ['재현 생략하고 이슈', 'skip repro']

export const RUN_SCRIPT = 'scripts/run-review-repros.mjs'
const BLOCK_HEAD_RE = /^repro (F\d{1,3}\.\d{1,3})$/
const BLOCK_FIELD_RE = /^(cmd|expect|control_cmd|control_expect):[ \t]*(.*)$/

export function citedIds(text) {
  return [...new Set(text.match(CITED_ID_RE) ?? [])]
}

export function parseBlocks(text) {
  const out = new Map()
  let cur = null
  for (const raw of text.split('\n')) {
    const line = raw.trim()
    const head = BLOCK_HEAD_RE.exec(line)
    if (head) {
      cur = { cmd: '', expect: '', control_cmd: '', control_expect: '' }
      out.set(head[1], cur)
      continue
    }
    if (!cur) continue
    const field = BLOCK_FIELD_RE.exec(line)
    if (field) cur[field[1]] = field[2].trim()
    else cur = null
  }
  return out
}

function textOf(content) {
  if (typeof content === 'string') return content
  return Array.isArray(content) ? content.map((b) => (typeof b?.text === 'string' ? b.text : '')).join('\n') : ''
}

function reportTexts(entries) {
  const agentSpawns = new Set()
  for (const e of entries) {
    if (e?.type !== 'assistant') continue
    for (const b of e.message?.content ?? []) {
      if (b?.type === 'tool_use' && (b.name === 'Agent' || b.name === 'Task') && b.input?.subagent_type === 'review-findings-only') agentSpawns.add(b.id)
    }
  }
  const out = []
  entries.forEach((e, index) => {
    if (e?.type !== 'user') return
    if (e.origin?.kind === 'peer') {
      if (e.origin.name === 'review-findings-only') out.push({ index, text: textOf(e.message?.content) })
      return
    }
    for (const b of Array.isArray(e.message?.content) ? e.message.content : []) {
      if (b?.type === 'tool_result' && agentSpawns.has(b.tool_use_id)) out.push({ index, text: textOf(b.content) })
    }
  })
  return out
}

function findBlock(entries, id) {
  let found = null
  for (const { index, text } of reportTexts(entries)) {
    const block = parseBlocks(text).get(id)
    if (block) found = { index, ...block }
  }
  return found
}

/** The newest review report that carries at least one repro block, with its blocks. */
export function latestReportBlocks(entries) {
  let latest = null
  for (const { index, text } of reportTexts(entries)) {
    const blocks = parseBlocks(text)
    if (blocks.size) latest = { index, blocks }
  }
  return latest
}

/** The result line `scripts/run-review-repros.mjs` prints for one finding. */
export function runLine(id, repro, control) {
  return `REPRO ${id} repro=${repro} control=${control}`
}

function laterResults(entries, afterIdx) {
  const results = new Map()
  entries.forEach((e, i) => {
    if (i <= afterIdx || e?.type !== 'user' || !Array.isArray(e.message?.content)) return
    for (const b of e.message.content) {
      if (b?.type === 'tool_result') results.set(b.tool_use_id, { shown: textOf(b.content), savedTo: e.toolUseResult?.persistedOutputPath })
    }
  })
  return results
}

function laterBashCalls(entries, afterIdx) {
  const calls = []
  entries.forEach((e, i) => {
    if (i <= afterIdx || e?.type !== 'assistant') return
    for (const b of e.message?.content ?? []) if (b?.type === 'tool_use' && b.name === 'Bash') calls.push({ id: b.id, command: String(b.input?.command ?? '').trim() })
  })
  return calls
}

function outputHas(results, id, expect) {
  const r = results.get(id)
  if (!r) return false
  if (r.shown.includes(expect)) return true
  try { return typeof r.savedTo === 'string' && fs.readFileSync(r.savedTo, 'utf8').includes(expect) } catch { return false }
}

/** Whether a Bash call naming the run script printed `transcriptPath` after the report at `afterIdx`. */
export function scriptRun(entries, afterIdx, transcriptPath) {
  const results = laterResults(entries, afterIdx)
  return laterBashCalls(entries, afterIdx).some((c) => c.command.includes(RUN_SCRIPT) && outputHas(results, c.id, `transcript: ${transcriptPath}\n`))
}

function rerunResult(entries, afterIdx, cmd, expect) {
  const results = laterResults(entries, afterIdx)
  let ran = false
  entries.forEach((e, i) => {
    if (i <= afterIdx || e?.type !== 'assistant') return
    for (const b of e.message?.content ?? []) {
      if (b?.type !== 'tool_use' || b.name !== 'Bash' || String(b.input?.command ?? '').trim() !== cmd) continue
      if (outputHas(results, b.id, expect)) ran = 'ok'
      else if (ran !== 'ok') ran = true
    }
  })
  return ran === 'ok' ? 'ok' : ran ? 'expect-missing' : 'cmd-unmatched'
}

export function reportedIds(text, entries) {
  return citedIds(text).filter((id) => findBlock(entries, id))
}

export function unverifiedIds(text, entries) {
  const out = []
  for (const id of citedIds(text)) {
    const block = findBlock(entries, id)
    if (!block) continue
    if (!block.cmd || !block.expect || !block.control_cmd || !block.control_expect) { out.push({ id, reason: 'incomplete' }); continue }
    const repro = rerunResult(entries, block.index, block.cmd, block.expect)
    if (repro !== 'ok') { out.push({ id, reason: `repro-${repro}` }); continue }
    const control = rerunResult(entries, block.index, block.control_cmd, block.control_expect)
    if (control !== 'ok') out.push({ id, reason: `control-${control}` })
  }
  return out
}

function audit(decision, note) {
  try {
    fs.appendFileSync(AUDIT_FILE, JSON.stringify({ ts: new Date().toISOString(), hook: 'repro-gate', decision, note }) + '\n')
  } catch {}
}

function denyJson(reason) {
  return JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } })
}

const HOW =
  'A finding can be filed once its `cmd` and `control_cmd` have been run with Bash as the reviewer wrote them ' +
  'and each output contains its `expect` / `control_expect`; a block missing a field cannot be filed, so show that finding to the user. ' +
  `To skip, the user says ${REPRO_OVERRIDE_EXAMPLES.map((p) => `"${p}"`).join(' / ')}.`

function main() {
  let input
  try { input = JSON.parse(fs.readFileSync(0, 'utf8')) } catch { return }
  const command = input.tool_input?.command ?? ''
  if (input.tool_name !== 'Bash' || !ISSUE_WRITE_RE.test(command)) return
  const ids = citedIds(command)
  if (!ids.length) { audit('pass', 'no-id'); return }
  let bad
  let checked
  try {
    const entries = readEntries(input.transcript_path)
    if (hasUserTurnAfter(entries, -1, REPRO_OVERRIDE_RE)) { audit('pass', 'override'); return }
    checked = reportedIds(command, entries)
    if (!checked.length) { audit('pass', 'unknown-id'); return }
    bad = unverifiedIds(command, entries)
  } catch (err) {
    audit('deny', 'fail-closed')
    console.log(denyJson(`#2102 repro gate: this filing cites ${ids.join(', ')} but the check could not run (${err instanceof Error ? err.message : 'error'}) — failing closed.`))
    return
  }
  if (!bad.length) { audit('pass', `ids=${checked.length}`); return }
  audit('deny', `${bad[0].reason}:${bad[0].id}`)
  console.log(denyJson(`#2102 repro gate: ${bad.map((b) => `${b.id} (${b.reason})`).join(', ')}. ${HOW}`))
}

if (isMain(import.meta.url)) {
  try { main() } catch {}
}
