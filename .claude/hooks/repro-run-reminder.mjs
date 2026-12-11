#!/usr/bin/env node
// #2102 Part C — PreToolUse(Edit|Write|MultiEdit), soft. When the latest review-findings-only report
// in the session carries repro blocks and scripts/run-review-repros.mjs has not run since it arrived,
// remind before the edit that works a finding. Never blocks; quiet on any fault.

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { isMain } from '../../scripts/is-main.mjs'
import { readEntries } from './step35-verify-gate.mjs'
import { latestReportBlocks, scriptRun, RUN_SCRIPT } from './repro-gate.mjs'

const AUDIT_FILE = process.env.HOOK_AUDIT_LOG
  ? path.resolve(process.env.HOOK_AUDIT_LOG)
  : path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'hook-audit.jsonl')

function audit(decision, note) {
  const ts = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z')
  const esc = String(note).replace(/\p{Cc}+/gu, ' ').replace(/\\/g, '\\\\').replace(/"/g, '\\"')
  try { fs.appendFileSync(AUDIT_FILE, `{"ts":"${ts}","hook":"repro-run-reminder","decision":"${decision}","note":"${esc}"}\n`) } catch { /* never break the turn */ }
}

/** The ids still to run, or [] when there is no report with blocks or the script ran after it. */
export function pendingIds(entries, transcriptPath) {
  const latest = latestReportBlocks(entries)
  if (!latest || scriptRun(entries, latest.index, transcriptPath)) return []
  return [...latest.blocks.keys()]
}

export function reminderFor(ids, transcriptPath) {
  return `🔁 #2102: the latest review report has repro blocks (${ids.join(', ')}) that have not been run here. Before working a finding run \`node ${RUN_SCRIPT} --transcript ${transcriptPath}\`; work only the ones it confirms.`
}

function main() {
  let input
  try { input = JSON.parse(fs.readFileSync(0, 'utf8')) } catch { return }
  if (!['Edit', 'Write', 'MultiEdit'].includes(input.tool_name) || !input.transcript_path) return
  let ids
  try { ids = pendingIds(readEntries(input.transcript_path), input.transcript_path) } catch { audit('skip', 'transcript-unreadable'); return }
  if (!ids.length) return
  audit('warn', ids.join(','))
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: reminderFor(ids, input.transcript_path) } }))
}

if (isMain(import.meta.url)) {
  try { main() } catch {}
}
