import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync, execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { citedIds, parseBlocks, unverifiedIds, reportedIds, latestReportBlocks, scriptRun, runLine, RUN_SCRIPT, REPRO_OVERRIDE_RE, REPRO_OVERRIDE_EXAMPLES } from '../.claude/hooks/repro-gate.mjs'
import { FEEDBACK, REPRO_FEEDBACK } from '../.claude/hooks/evidence-line-gate.mjs'
import { OVERRIDE_RE as STEP35_OVERRIDE_RE, CONFIRM_RE, HOOK_WORK_RE, COMMIT_OVERRIDE_EXAMPLES, HOOK_WORK_EXAMPLES } from '../.claude/hooks/step35-verify-gate.mjs'

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..')
const HOOK = join(REPO, '.claude', 'hooks', 'repro-gate.mjs')

const REPORT = [
  '## Important',
  'repro F1.1',
  'cmd: node probe.mjs bad',
  'expect: #GrokBuild(Cursor)Down',
  'control_cmd: node probe.mjs good',
  'control_expect: #CursorDown',
  '',
  'closing words',
].join('\n')

const peer = (text, name = 'review-findings-only') => ({
  type: 'user',
  origin: { kind: 'peer', from: 'a1', name, body: text },
  message: { role: 'user', content: `[Subagent hand-back] report follows:\n${text.split('\n').map((l) => `  ${l}`).join('\n')}` },
})
const bash = (id, command, extra = {}) => ({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id, name: 'Bash', input: { command } }] }, ...extra })
const result = (id, text) => ({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: text }] } })
const typed = (text) => ({ type: 'user', isMeta: false, message: { role: 'user', content: text } })

const GOOD = [
  peer(REPORT),
  bash('b1', 'node probe.mjs bad'),
  result('b1', 'tag: #GrokBuild(Cursor)Down'),
  bash('b2', 'node probe.mjs good'),
  result('b2', 'tag: #CursorDown'),
]
const FILING = 'gh issue create --title "x" --body "The reviewer found F1.1"'

function runHook(input, env = {}) {
  const log = join(mkdtempSync(join(tmpdir(), 'repro-gate-')), 'hook-audit.jsonl')
  const r = spawnSync('node', [HOOK], {
    input: typeof input === 'string' ? input : JSON.stringify(input),
    encoding: 'utf8',
    env: { ...process.env, ...env, HOOK_AUDIT_LOG: log },
  })
  const audit = existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []
  return { status: r.status, stdout: r.stdout, audit }
}

function withTranscript(entries) {
  const dir = mkdtempSync(join(tmpdir(), 'repro-transcript-'))
  const path = join(dir, 't.jsonl')
  writeFileSync(path, entries.map((e) => JSON.stringify(e)).join('\n') + '\n')
  return { dir, path }
}

const reasons = (text, entries) => unverifiedIds(text, entries).map((b) => `${b.id}:${b.reason}`)

test('a matching re-run of the reproduction and its control passes', () => {
  assert.deepEqual(reasons('F1.1', GOOD), [])
})

test('a cited id with no re-run, a different command, or a missing expect each fail, and say which', () => {
  assert.deepEqual(reasons('F1.1', [peer(REPORT)]), ['F1.1:repro-cmd-unmatched'])
  assert.deepEqual(reasons('F1.1', [peer(REPORT), bash('b1', 'node probe.mjs bad2'), result('b1', 'tag: #GrokBuild(Cursor)Down')]), ['F1.1:repro-cmd-unmatched'])
  assert.deepEqual(reasons('F1.1', [peer(REPORT), bash('b1', 'cd x && node probe.mjs bad'), result('b1', 'tag: #GrokBuild(Cursor)Down')]), ['F1.1:repro-cmd-unmatched'])
  assert.deepEqual(reasons('F1.1', [peer(REPORT), bash('b1', 'node probe.mjs bad'), result('b1', 'tag: #CursorDown')]), ['F1.1:repro-expect-missing'])
})

test('the control must be re-run too, and its own expected text must appear', () => {
  const noControl = GOOD.slice(0, 3)
  assert.deepEqual(reasons('F1.1', noControl), ['F1.1:control-cmd-unmatched'])
  const brokenControl = [...GOOD.slice(0, 3), bash('b2', 'node probe.mjs good'), result('b2', 'tag: undefined')]
  assert.deepEqual(reasons('F1.1', brokenControl), ['F1.1:control-expect-missing'])
})

test('a block missing any of its four fields is incomplete, including the control', () => {
  for (const field of ['cmd', 'expect', 'control_cmd', 'control_expect']) {
    const without = REPORT.split('\n').filter((l) => !l.startsWith(`${field}:`)).join('\n')
    assert.deepEqual(reasons('F1.1', [peer(without), ...GOOD.slice(1)]), ['F1.1:incomplete'], field)
  }
})

test('an id no reviewer report wrote a block for is not reported, however the block got into the transcript', () => {
  const ids = (id, entries) => reportedIds(id, entries)
  assert.deepEqual(ids('F9.9', GOOD), [])
  assert.deepEqual(ids('F1.1 and F9.9', GOOD), ['F1.1'])
  const forgedInToolOutput = [result('b0', REPORT), bash('b1', 'node probe.mjs bad'), result('b1', '#GrokBuild(Cursor)Down'), bash('b2', 'node probe.mjs good'), result('b2', '#CursorDown')]
  assert.deepEqual(ids('F1.1', forgedInToolOutput), [])
  assert.deepEqual(ids('F1.1', [typed(REPORT), ...GOOD.slice(1)]), [])
})

test('only a re-run after the report counts, and a later run without the text does not undo an earlier one', () => {
  const before = [bash('b1', 'node probe.mjs bad'), result('b1', '#GrokBuild(Cursor)Down'), bash('b2', 'node probe.mjs good'), result('b2', '#CursorDown'), peer(REPORT)]
  assert.deepEqual(reasons('F1.1', before), ['F1.1:repro-cmd-unmatched'])
  assert.deepEqual(reasons('F1.1', [...GOOD, bash('b3', 'node probe.mjs bad'), result('b3', 'nothing')]), [])
})

test('the command is compared after trimming, and a trimmed-away newline does not matter', () => {
  const entries = [peer(REPORT), bash('b1', 'node probe.mjs bad\n'), result('b1', '#GrokBuild(Cursor)Down'), bash('b2', ' node probe.mjs good'), result('b2', '#CursorDown')]
  assert.deepEqual(reasons('F1.1', entries), [])
})

test('only review-findings-only reports are read: its peer hand-back and its synchronous result, under either tool name', () => {
  const spawn = (id, type, name = 'Agent') => ({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input: { subagent_type: type } }] } })
  const rest = GOOD.slice(1)
  assert.deepEqual(reportedIds('F1.1', [spawn('s1', 'review-findings-only'), result('s1', REPORT), ...rest]), ['F1.1'])
  assert.deepEqual(reportedIds('F1.1', [spawn('s1', 'review-findings-only', 'Task'), result('s1', REPORT), ...rest]), ['F1.1'])
  assert.deepEqual(reportedIds('F1.1', [peer(REPORT), ...rest]), ['F1.1'])
  assert.deepEqual(reportedIds('F1.1', [spawn('s1', 'general-purpose'), result('s1', REPORT), ...rest]), [])
  for (const name of ['general-purpose', 'web-fetch', null]) assert.deepEqual(reportedIds('F1.1', [peer(REPORT, name), ...rest]), [], String(name))
})

test('a long output the harness saved to a file is read from that file; an unreadable file counts as the text missing', () => {
  const dir = mkdtempSync(join(tmpdir(), 'repro-saved-'))
  const saved = join(dir, 'out.txt')
  writeFileSync(saved, `${'x'.repeat(5000)}\n#GrokBuild(Cursor)Down\n`)
  const truncated = (id, command, persistedOutputPath) => [bash(id, command), { ...result(id, '<persisted-output>Output too large (5.0KB). Preview: xxxx'), toolUseResult: { persistedOutputPath } }]
  const ok = [peer(REPORT), ...truncated('b1', 'node probe.mjs bad', saved), ...GOOD.slice(3)]
  assert.deepEqual(reasons('F1.1', ok), [])
  const gone = [peer(REPORT), ...truncated('b1', 'node probe.mjs bad', join(dir, 'missing.txt')), ...GOOD.slice(3)]
  assert.deepEqual(reasons('F1.1', gone), ['F1.1:repro-expect-missing'])
})

test('ids are read as F<round>.<n> and nothing else; blocks are read as indented plain lines', () => {
  assert.deepEqual(citedIds('F1.1 and F12.3, F1.1 again; AF1.1, F1.x, F1, v1.2'), ['F1.1', 'F12.3'])
  const blocks = parseBlocks(peer(REPORT).message.content)
  assert.deepEqual(blocks.get('F1.1'), { cmd: 'node probe.mjs bad', expect: '#GrokBuild(Cursor)Down', control_cmd: 'node probe.mjs good', control_expect: '#CursorDown' })
  assert.equal(blocks.size, 1)
  const cut = parseBlocks('repro F1.1\ncmd: a\nprose line\nexpect: b')
  assert.deepEqual(cut.get('F1.1'), { cmd: 'a', expect: '', control_cmd: '', control_expect: '' })
})

test('CLI: a command that is not an issue write, or cites no id, never reads the transcript', () => {
  const none = runHook({ tool_name: 'Bash', tool_input: { command: 'git status' }, transcript_path: '/no/such/file' })
  assert.equal(none.stdout, '')
  assert.deepEqual(none.audit, [])
  const noId = runHook({ tool_name: 'Bash', tool_input: { command: 'gh issue create --title x --body "no finding cited"' }, transcript_path: '/no/such/file' })
  assert.equal(noId.stdout, '')
  assert.equal(noId.audit[0].note, 'no-id')
  const notBash = runHook({ tool_name: 'Edit', tool_input: { command: FILING }, transcript_path: '/no/such/file' })
  assert.deepEqual(notBash.audit, [])
})

test('CLI: a cited id whose block passes the check is allowed; one that does not is denied with the reason and the way out', () => {
  const ok = runHook({ tool_name: 'Bash', tool_input: { command: FILING }, transcript_path: withTranscript(GOOD).path })
  assert.equal(ok.stdout, '')
  assert.deepEqual(ok.audit.map((a) => `${a.hook}:${a.decision}:${a.note}`), ['repro-gate:pass:ids=1'])
  const bad = runHook({ tool_name: 'Bash', tool_input: { command: FILING }, transcript_path: withTranscript([peer(REPORT)]).path })
  const out = JSON.parse(bad.stdout).hookSpecificOutput
  assert.equal(out.permissionDecision, 'deny')
  assert.match(out.permissionDecisionReason, /F1\.1 \(repro-cmd-unmatched\)/)
  for (const phrase of REPRO_OVERRIDE_EXAMPLES) assert.ok(out.permissionDecisionReason.includes(`"${phrase}"`), phrase)
  assert.equal(bad.audit[0].decision, 'deny')
  assert.equal(bad.audit[0].note, 'repro-cmd-unmatched:F1.1')
})

test('CLI: only an id written in the command is read, and an id no report wrote passes under its own note', () => {
  const { dir, path } = withTranscript([peer(REPORT)])
  writeFileSync(join(dir, 'body.md'), 'Follow-up from F1.1.\n')
  for (const command of ['gh issue create --title x --body-file body.md', 'gh issue create --title x -F - < body.md']) {
    assert.equal(runHook({ tool_name: 'Bash', tool_input: { command }, transcript_path: path, cwd: dir }).audit[0].note, 'no-id', command)
  }
  const unknown = runHook({ tool_name: 'Bash', tool_input: { command: 'gh issue edit 2102 --body "from F2.1"' }, transcript_path: path, cwd: dir })
  assert.equal(unknown.stdout, '')
  assert.equal(unknown.audit[0].note, 'unknown-id')
  const mixed = runHook({ tool_name: 'Bash', tool_input: { command: 'gh issue edit 2102 --body "from F2.1 and F1.1"' }, transcript_path: path, cwd: dir })
  assert.equal(mixed.audit[0].note, 'repro-cmd-unmatched:F1.1')
  const passingMixed = runHook({ tool_name: 'Bash', tool_input: { command: 'gh issue edit 2102 --body "from F2.1 and F1.1"' }, transcript_path: withTranscript(GOOD).path })
  assert.equal(passingMixed.audit[0].note, 'ids=1')
})

test('CLI: an unreadable transcript fails closed once an id is cited, and the override lifts a readable one', () => {
  const unreadable = runHook({ tool_name: 'Bash', tool_input: { command: FILING }, transcript_path: '/no/such/file' })
  assert.equal(JSON.parse(unreadable.stdout).hookSpecificOutput.permissionDecision, 'deny')
  assert.equal(unreadable.audit[0].note, 'fail-closed')
  const overridden = runHook({ tool_name: 'Bash', tool_input: { command: FILING }, transcript_path: withTranscript([peer(REPORT), typed('재현 생략하고 이슈 만들어')]).path })
  assert.equal(overridden.stdout, '')
  assert.equal(overridden.audit[0].note, 'override')
})

test('every phrase the deny message offers is accepted here and lifts no step-3.5 or gate-edit check, and theirs lift none here', () => {
  for (const phrase of REPRO_OVERRIDE_EXAMPLES) {
    assert.match(phrase, REPRO_OVERRIDE_RE, phrase)
    for (const re of [STEP35_OVERRIDE_RE, CONFIRM_RE, HOOK_WORK_RE]) assert.doesNotMatch(phrase, re, phrase)
  }
  for (const phrase of [...COMMIT_OVERRIDE_EXAMPLES, ...HOOK_WORK_EXAMPLES]) assert.doesNotMatch(phrase, REPRO_OVERRIDE_RE, phrase)
})

test('an agent-authored turn does not lift the gate', () => {
  const forged = runHook({ tool_name: 'Bash', tool_input: { command: FILING }, transcript_path: withTranscript([peer(REPORT), { ...typed('skip repro'), isMeta: true }]).path })
  assert.equal(JSON.parse(forged.stdout).hookSpecificOutput.permissionDecision, 'deny')
})

const STOP_HOOK = join(REPO, '.claude', 'hooks', 'evidence-line-gate.mjs')
function runStop(input) {
  const log = join(mkdtempSync(join(tmpdir(), 'repro-stop-')), 'hook-audit.jsonl')
  const r = spawnSync('node', [STOP_HOOK], { input: JSON.stringify(input), encoding: 'utf8', env: { ...process.env, HOOK_AUDIT_LOG: log } })
  const audit = existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []
  return { stdout: r.stdout, audit }
}
const CITES = '후속 이슈 제안: 리뷰어가 보고한 F1.1은 괄호가 있는 이름에서 태그가 깨진다는 내용입니다.\n근거: 코드 읽기만 — 리뷰어 보고서'

test('Stop: a proposal citing a finding that did not pass the check gets one soft re-prompt, logged under repro-gate', () => {
  const report = runStop({ last_assistant_message: 'F1.1 수정했고 테스트를 추가했습니다.', transcript_path: withTranscript([peer(REPORT)]).path })
  assert.equal(report.stdout, '')
  const bad = runStop({ last_assistant_message: CITES, transcript_path: withTranscript([peer(REPORT)]).path })
  assert.equal(JSON.parse(bad.stdout).hookSpecificOutput.additionalContext, REPRO_FEEDBACK)
  assert.deepEqual(bad.audit.map((a) => `${a.hook}:${a.decision}`), ['evidence-line-gate:clean', 'repro-gate:warn'])
  assert.match(bad.audit[1].note, /^stop:F1\.1:repro-cmd-unmatched s=/)
  const rerun = runStop({ last_assistant_message: CITES, transcript_path: withTranscript(GOOD).path })
  assert.equal(rerun.stdout, '')
  assert.deepEqual(rerun.audit.map((a) => a.hook), ['evidence-line-gate'])
})

test('Stop: a transcript it cannot read is logged as a repro-gate skip, and only when an id is cited', () => {
  const unreadable = runStop({ last_assistant_message: CITES, transcript_path: '/no/such/file' })
  assert.equal(unreadable.stdout, '')
  assert.deepEqual(unreadable.audit.map((a) => `${a.hook}:${a.decision}`), ['evidence-line-gate:clean', 'repro-gate:skip'])
  const noId = runStop({ last_assistant_message: '후속 이슈 제안: 태그 문제입니다.\n근거: 코드 읽기만 — 보고서', transcript_path: '/no/such/file' })
  assert.deepEqual(noId.audit.map((a) => a.hook), ['evidence-line-gate'])
})

test('Stop: a message citing no id, a re-fire, and a missing 근거: line each leave the finding re-prompt out', () => {
  assert.equal(runStop({ last_assistant_message: '빌드가 통과했습니다.', transcript_path: '/no/such/file' }).stdout, '')
  const refire = runStop({ last_assistant_message: CITES, transcript_path: withTranscript([peer(REPORT)]).path, stop_hook_active: true })
  assert.equal(refire.stdout, '')
  assert.deepEqual(refire.audit.map((a) => a.hook), ['evidence-line-gate'])
  const missing = runStop({ last_assistant_message: '후속 이슈 제안: 태그 문제입니다. 리뷰어가 보고한 F1.1 때문입니다.', transcript_path: withTranscript([peer(REPORT)]).path })
  assert.equal(JSON.parse(missing.stdout).hookSpecificOutput.additionalContext, FEEDBACK)
  assert.deepEqual(missing.audit.map((a) => a.hook), ['evidence-line-gate'])
})

test('npm run hook-audit reports the gate and counts only its non-health denies as violations', () => {
  const log = join(mkdtempSync(join(tmpdir(), 'repro-audit-')), 'hook-audit.jsonl')
  const ts = new Date(Date.now() - 3_600_000).toISOString()
  const line = (decision, note) => JSON.stringify({ ts, hook: 'repro-gate', decision, note })
  writeFileSync(log, [line('pass', 'no-id'), line('pass', 'no-id'), line('pass', 'unknown-id'), line('pass', 'ids=1'), line('deny', 'repro-cmd-unmatched:F1.1'), line('deny', 'fail-closed'), line('skip', 'stop:transcript-unreadable s=aaaa'), line('pass', 'override'), line('warn', 'stop:F1.1:repro-cmd-unmatched s=aaaa')].join('\n') + '\n')
  const out = execFileSync('node', ['scripts/hook-audit-summary.mjs', '--days', '30'], { cwd: REPO, encoding: 'utf8', env: { ...process.env, HOOK_AUDIT_LOG: log } })
  assert.match(out, /2 filing\(s\) cited no finding id \(not checked\) · 1 cited only ids no report wrote \(not checked\) · 2 cited one \(1 passed · 1 denied\) · 1 override · 1 chat message\(s\) re-prompted/)
  assert.match(out, /fail-closed=1/)
  assert.match(out, /stop-unreadable=1/)
  assert.match(out, /1 total · 1 in last 7d {2}\(repro:repro-cmd-unmatched=1\)/)
})

// #2102 Part C — the run script's output is not a substitute for the by-hand re-run the gate checks.
test('a run script line saying ok/ok does not clear the gate', () => {
  const T = '/t/this.jsonl'
  const ok = `transcript: ${T}\n${runLine('F1.1', 'ok', 'ok')}`
  assert.deepEqual(reasons('F1.1', [peer(REPORT), bash('r1', `node ${RUN_SCRIPT} --transcript ${T}`), result('r1', ok)]), ['F1.1:repro-cmd-unmatched'])
})

test('latestReportBlocks is the newest report that carries a block; scriptRun sees a run only after it', () => {
  const second = REPORT.replace('F1.1', 'F2.1')
  const entries = [peer(REPORT), peer('no blocks here'), peer(second), peer('also none')]
  const latest = latestReportBlocks(entries)
  assert.deepEqual([...latest.blocks.keys()], ['F2.1'])
  assert.equal(latest.index, 2)
  assert.equal(latestReportBlocks([peer('none')]), null)
  const T = '/t/this.jsonl'
  const ran = (out) => [bash('r1', `node ${RUN_SCRIPT}`), result('r1', out)]
  assert.equal(scriptRun(entries, latest.index, T), false)
  assert.equal(scriptRun([...entries, ...ran(`transcript: ${T}\n`)], latest.index, T), true)
  assert.equal(scriptRun([...entries, ...ran('transcript: /t/other.jsonl\n')], latest.index, T), false)
  assert.equal(scriptRun([...ran(`transcript: ${T}\n`), ...entries], latest.index + 2, T), false)
})
