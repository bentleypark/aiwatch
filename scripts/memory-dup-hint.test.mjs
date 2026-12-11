import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { draftText, hintFor, MAX_LISTED, MEMORY_PAGE_RE } from '../.claude/hooks/memory-dup-hint.mjs'

const HOOK = new URL('../.claude/hooks/memory-dup-hint.mjs', import.meta.url).pathname

test('MEMORY_PAGE_RE: a page in a harness memory dir, not one elsewhere or nested deeper', () => {
  assert.ok(MEMORY_PAGE_RE.test('/Users/u/.claude/projects/-Users-u-repo/memory/feedback_x.md'))
  assert.ok(!MEMORY_PAGE_RE.test('/Users/u/repo/docs/feedback_x.md'))
  assert.ok(!MEMORY_PAGE_RE.test('/Users/u/.claude/projects/p/memory/sub/feedback_x.md'))
  assert.ok(!MEMORY_PAGE_RE.test('/Users/u/.claude/projects/p/memory/notes.txt'))
})

test('hintFor: null with no overlap; lists at most MAX_LISTED pages with their shared identifiers', () => {
  assert.equal(hintFor('feedback_new', []), null)
  const rows = Array.from({ length: MAX_LISTED + 2 }, (_, i) => ({ page: `p${i}`, shared: ['#1', '#2', '#3', '#4', '#5'] }))
  const msg = hintFor('feedback_new', rows)
  assert.match(msg, /feedback_new\.md/)
  assert.equal(msg.split('\n').filter((l) => l.startsWith('- ')).length, MAX_LISTED)
  assert.match(msg, /- p0\.md \(shares #1, #2, #3, #4\)/)
})

function bundleDir() {
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'memdup-')), '.claude', 'projects', 'p', 'memory')
  fs.mkdirSync(dir, { recursive: true })
  const fm = '---\nname: x\n---\n'
  fs.writeFileSync(path.join(dir, 'MEMORY.md'), '`ext-claude` `extension/config.js` #837')
  fs.writeFileSync(path.join(dir, 'debugging_metrics.md'), `${fm}\`ext-claude\` \`extension/config.js\` #837`)
  fs.writeFileSync(path.join(dir, 'feedback_other.md'), `${fm}Different.`)
  return dir
}

function run(input, dir) {
  const audit = path.join(dir, '..', 'audit.jsonl')
  const r = spawnSync(process.execPath, [HOOK], { input: JSON.stringify(input), encoding: 'utf8', env: { ...process.env, HOOK_AUDIT_LOG: audit } })
  let log = ''
  try { log = fs.readFileSync(audit, 'utf8') } catch { /* no audit line */ }
  return { code: r.status, out: r.stdout, log }
}

test('hook: a new page that repeats an existing page gets the hint, and the write is not blocked', () => {
  const dir = bundleDir()
  const r = run({ tool_name: 'Write', tool_input: { file_path: path.join(dir, 'feedback_new.md'), content: '`ext-claude` `extension/config.js` #837' } }, dir)
  assert.equal(r.code, 0)
  const out = JSON.parse(r.out)
  assert.equal(out.hookSpecificOutput.hookEventName, 'PreToolUse')
  assert.match(out.hookSpecificOutput.additionalContext, /- debugging_metrics\.md/)
  assert.ok(!('permissionDecision' in out.hookSpecificOutput))
  assert.match(r.log, /"decision":"warn","note":"feedback_new:1"/)
})

test('draftText: Write content, an Edit creating a file, a MultiEdit creating one', () => {
  assert.equal(draftText({ content: 'w' }), 'w')
  assert.equal(draftText({ old_string: '', new_string: 'e' }), 'e')
  assert.equal(draftText({ edits: [{ new_string: 'a' }, { new_string: 'b' }] }), 'a\nb')
  assert.equal(draftText({}), '')
})

test('hook: an Edit that creates a new page is checked against its new_string', () => {
  const dir = bundleDir()
  const r = run({ tool_name: 'Edit', tool_input: { file_path: path.join(dir, 'feedback_new.md'), old_string: '', new_string: '`ext-claude` `extension/config.js` #837' } }, dir)
  assert.match(JSON.parse(r.out).hookSpecificOutput.additionalContext, /- debugging_metrics\.md/)
  assert.match(r.log, /"decision":"warn"/)
})

test('wiring: settings.json runs the hook on the Edit|Write|MultiEdit matcher', () => {
  const settings = JSON.parse(fs.readFileSync(new URL('../.claude/settings.json', import.meta.url), 'utf8'))
  const group = settings.hooks.PreToolUse.find((g) => g.matcher === 'Edit|Write|MultiEdit')
  assert.ok(group.hooks.some((h) => h.command.includes('.claude/hooks/memory-dup-hint.mjs')))
})

test('hook: silent for an unrelated new page, an existing page, an index file and a non-memory path', () => {
  const dir = bundleDir()
  const content = '`ext-claude` `extension/config.js` #837'
  const cases = [
    { tool_name: 'Write', tool_input: { file_path: path.join(dir, 'feedback_new.md'), content: 'nothing shared' } },
    { tool_name: 'Write', tool_input: { file_path: path.join(dir, 'feedback_other.md'), content } },
    { tool_name: 'Write', tool_input: { file_path: path.join(dir, 'log.md'), content } },
    { tool_name: 'Write', tool_input: { file_path: path.join(os.tmpdir(), 'feedback_new.md'), content } },
  ]
  for (const c of cases) {
    const r = run(c, dir)
    assert.equal(r.code, 0)
    assert.equal(r.out, '', JSON.stringify(c))
  }
})
