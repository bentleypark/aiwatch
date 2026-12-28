import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { outcome, runBlocks } from './run-review-repros.mjs'
import { pendingIds, reminderFor } from '../.claude/hooks/repro-run-reminder.mjs'
import { RUN_SCRIPT } from '../.claude/hooks/repro-gate.mjs'

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), 'run-review-repros.mjs')
const HOOK = join(dirname(fileURLToPath(import.meta.url)), '..', '.claude', 'hooks', 'repro-run-reminder.mjs')
const REPORT = ['repro F1.1', 'cmd: echo bad-output', 'expect: bad-output', 'control_cmd: echo good-output', 'control_expect: good-output', '', 'repro F1.2', 'cmd: echo 1772532000000', 'expect: 1772877600000', 'control_cmd: echo fine', 'control_expect: fine'].join('\n')
const peer = (text) => ({ type: 'user', origin: { kind: 'peer', name: 'review-findings-only' }, message: { role: 'user', content: text } })
const bash = (id, command) => ({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id, name: 'Bash', input: { command } }] } })
const result = (id, text) => ({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: text }] } })
const transcriptOf = (entries) => {
  const p = join(mkdtempSync(join(tmpdir(), 'rrr-')), 't.jsonl')
  writeFileSync(p, entries.map((e) => JSON.stringify(e)).join('\n') + '\n')
  return p
}

test('outcome: ok only when the output contains the expected text; a spawn error is its own outcome', () => {
  assert.equal(outcome('x', { stdout: 'a x b' }), 'ok')
  assert.equal(outcome('x', { stdout: '', stderr: 'x on stderr' }), 'ok')
  assert.equal(outcome('x', { stdout: 'y' }), 'mismatch')
  assert.equal(outcome('x', { error: new Error('ETIMEDOUT') }), 'error')
})

test('runBlocks runs both commands of every block', () => {
  const ran = []
  const rows = runBlocks(new Map([['F1.1', { cmd: 'a', expect: 'A', control_cmd: 'b', control_expect: 'B' }], ['F1.2', { cmd: 'c', expect: 'C', control_cmd: '', control_expect: '' }]]), (cmd) => { ran.push(cmd); return { stdout: cmd.toUpperCase() } })
  assert.deepEqual(ran, ['a', 'b', 'c'])
  assert.deepEqual(rows, [{ id: 'F1.1', repro: 'ok', control: 'ok' }, { id: 'F1.2', repro: 'ok', control: 'missing' }])
})

test('the CLI refuses to guess a transcript', () => {
  const r = spawnSync('node', [SCRIPT], { encoding: 'utf8' })
  assert.equal(r.status, 2)
  assert.match(r.stderr, /--transcript/)
})

test('the CLI runs the latest report and prints one line per finding, flagging a wrong expect', () => {
  const r = spawnSync('node', [SCRIPT, '--transcript', transcriptOf([peer(REPORT)])], { encoding: 'utf8' })
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stdout, /^REPRO F1\.1 repro=ok control=ok$/m)
  assert.match(r.stdout, /^REPRO F1\.2 repro=mismatch control=ok$/m)
  assert.match(r.stdout, /^confirmed: F1\.1$/m)
  assert.match(r.stdout, /^not confirmed \(show the user, do not work\): F1\.2$/m)
  const none = spawnSync('node', [SCRIPT, '--transcript', transcriptOf([peer('no blocks')])], { encoding: 'utf8' })
  assert.match(none.stdout, /no review-findings-only report with repro blocks/)
})

test('pendingIds: the latest report\'s ids until the run script has run on this transcript after it', () => {
  const T = '/t/this.jsonl'
  const ran = (path) => [bash('r1', `node ${RUN_SCRIPT}`), result('r1', `transcript: ${path}\nREPRO F1.1 repro=ok control=ok`)]
  assert.deepEqual(pendingIds([peer(REPORT)], T), ['F1.1', 'F1.2'])
  assert.deepEqual(pendingIds([peer(REPORT), ...ran(T)], T), [])
  assert.deepEqual(pendingIds([peer(REPORT), ...ran('/t/other.jsonl')], T), ['F1.1', 'F1.2'])
  assert.deepEqual(pendingIds([...ran(T), peer(REPORT)], T), ['F1.1', 'F1.2'])
  assert.deepEqual(pendingIds([peer('no blocks')], T), [])
  assert.deepEqual(pendingIds([peer(REPORT), ...ran(`${T}.bak`)], T), ['F1.1', 'F1.2'])
  assert.deepEqual(pendingIds([peer(REPORT), bash('e1', 'cat notes.txt'), result('e1', `transcript: ${T}\n`)], T), ['F1.1', 'F1.2'])
  assert.match(reminderFor(['F1.1'], T), /node scripts\/run-review-repros\.mjs --transcript \/t\/this\.jsonl/)
})

test('the reminder hook speaks on an edit while a report is unrun, never blocks, and is quiet otherwise', () => {
  const run = (input) => spawnSync('node', [HOOK], { input: JSON.stringify(input), encoding: 'utf8', env: { ...process.env, HOOK_AUDIT_LOG: join(mkdtempSync(join(tmpdir(), 'a-')), 'a.jsonl') } })
  const pending = transcriptOf([peer(REPORT)])
  const out = run({ tool_name: 'Edit', transcript_path: pending, tool_input: {} })
  assert.equal(out.status, 0)
  const ctx = JSON.parse(out.stdout).hookSpecificOutput
  assert.equal(ctx.hookEventName, 'PreToolUse')
  assert.match(ctx.additionalContext, /F1\.1, F1\.2/)
  assert.ok(ctx.additionalContext.includes(`--transcript ${pending}`))
  assert.ok(!('permissionDecision' in ctx))
  assert.equal(run({ tool_name: 'Bash', transcript_path: pending, tool_input: {} }).stdout, '')
  const done = join(mkdtempSync(join(tmpdir(), 'rrr-')), 't.jsonl')
  writeFileSync(done, [peer(REPORT), bash('r1', `node ${RUN_SCRIPT}`), result('r1', `transcript: ${done}\n`)].map((e) => JSON.stringify(e)).join('\n') + '\n')
  assert.equal(run({ tool_name: 'Write', transcript_path: done, tool_input: {} }).stdout, '')
  assert.equal(run({ tool_name: 'Edit', transcript_path: '/nonexistent/t.jsonl', tool_input: {} }).stdout, '')
})

test('wiring: settings.json runs the reminder on the Edit|Write|MultiEdit matcher', async () => {
  const { readFileSync } = await import('node:fs')
  const settings = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', '.claude', 'settings.json'), 'utf8'))
  const group = settings.hooks.PreToolUse.find((g) => g.matcher === 'Edit|Write|MultiEdit')
  assert.ok(group.hooks.some((h) => h.command.includes('.claude/hooks/repro-run-reminder.mjs')))
})
