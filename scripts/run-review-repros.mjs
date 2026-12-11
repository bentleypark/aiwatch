#!/usr/bin/env node
// #2102 Part C — run every repro block of the latest review-findings-only report in this session's
// transcript, so a finding is worked only once its reproduction and control have been re-run here.
//
//   node scripts/run-review-repros.mjs --transcript <file.jsonl>
//
// The repro-run-reminder hook prints this command with the session's own transcript path. Commands run with `bash -c` in the current
// directory. One `REPRO F<n>.<n> repro=… control=…` line per finding.

import { spawnSync } from 'node:child_process'
import { isMain } from './is-main.mjs'
import { readEntries } from '../.claude/hooks/step35-verify-gate.mjs'
import { latestReportBlocks, runLine } from '../.claude/hooks/repro-gate.mjs'

const RUN_TIMEOUT_MS = 300_000

/** ok when the command ran and its output contains `expect`. Pure over a spawnSync-shaped result. */
export function outcome(expect, run) {
  if (run.error) return 'error'
  return `${run.stdout ?? ''}${run.stderr ?? ''}`.includes(expect) ? 'ok' : 'mismatch'
}

export function runBlocks(blocks, run = (cmd) => spawnSync('bash', ['-c', cmd], { encoding: 'utf8', timeout: RUN_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024 })) {
  const rows = []
  for (const [id, b] of blocks) {
    const repro = b.cmd && b.expect ? outcome(b.expect, run(b.cmd)) : 'missing'
    const control = b.control_cmd && b.control_expect ? outcome(b.control_expect, run(b.control_cmd)) : 'missing'
    rows.push({ id, repro, control })
  }
  return rows
}

function main(argv) {
  const at = argv.indexOf('--transcript')
  const transcript = at >= 0 ? argv[at + 1] : null
  if (!transcript) { console.error('usage: node scripts/run-review-repros.mjs --transcript <this session\'s transcript .jsonl>'); process.exit(2) }
  const latest = latestReportBlocks(readEntries(transcript))
  console.log(`transcript: ${transcript}`)
  if (!latest) { console.log('no review-findings-only report with repro blocks in this transcript'); return }
  const rows = runBlocks(latest.blocks)
  for (const r of rows) console.log(runLine(r.id, r.repro, r.control))
  const confirmed = rows.filter((r) => r.repro === 'ok' && r.control === 'ok').map((r) => r.id)
  const other = rows.filter((r) => !confirmed.includes(r.id)).map((r) => r.id)
  console.log(`confirmed: ${confirmed.join(', ') || 'none'}`)
  console.log(`not confirmed (show the user, do not work): ${other.join(', ') || 'none'}`)
}

if (isMain(import.meta.url)) main(process.argv.slice(2))
