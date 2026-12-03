import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync, execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync, existsSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { classify, auditNote, hasStackedRun, STACKED_MIN_PROSE, STACKED_FEEDBACK, STEP0_FEEDBACK } from '../.claude/hooks/evidence-line-gate.mjs'

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..')
const HOOK = join(REPO, '.claude', 'hooks', 'evidence-line-gate.mjs')

function runHook(input, hook = HOOK) {
  const log = join(mkdtempSync(join(tmpdir(), 'evidence-gate-')), 'hook-audit.jsonl')
  const r = spawnSync('node', [hook], {
    input: typeof input === 'string' ? input : JSON.stringify(input),
    encoding: 'utf8',
    env: { ...process.env, HOOK_AUDIT_LOG: log },
  })
  const audit = existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []
  return { status: r.status, stdout: r.stdout, audit }
}

const PROPOSAL = '후속 이슈 제안: 공유 장애 알림에서 첫 서비스가 대체 추천을 정하는 문제입니다.'
const DECISION = '두 방식 중 어느 쪽으로 갈지 정해 주세요.'
const REMAINING = '남은 일:\n1. 11-02 verify-after 확인'
const REPORT = '빌드와 테스트가 모두 통과했습니다. 커밋 `9c9cafc`.'

test('a proposal, a decision request and a remaining-work list each trigger; a plain report does not', () => {
  for (const t of [PROPOSAL, DECISION, REMAINING, '저는 A를 권합니다.', 'This should be a follow-up issue.']) {
    assert.equal(classify(t).trigger, true, t)
  }
  assert.equal(classify(REPORT).trigger, false)
  assert.equal(classify(REPORT).missing, false)
})

test('a triggered message is missing evidence only when it has no 근거: line', () => {
  assert.equal(classify(PROPOSAL).missing, true)
  assert.equal(classify(`${PROPOSAL}\n근거: 미확인 — 발생 기록을 조회하지 않음`).missing, false)
  assert.equal(classify(`${PROPOSAL}\n- **근거:** 운영 데이터 — discord-sent: 303건 중 11건`).missing, false)
  assert.equal(classify(`${PROPOSAL} 근거가 없습니다.`).missing, true)
})

test('each 근거: line is counted by the kind it starts with', () => {
  const c = classify(
    [
      DECISION,
      '근거: 운영 데이터 — KV 303건',
      '- 근거: 공식 기록 — incidents.json',
      '  근거: 코드 읽기만 — alerts.ts:689',
      '근거: 미확인',
      '근거: alerts.ts를 읽음',
    ].join('\n'),
  )
  assert.deepEqual(c.counts, { '운영 데이터': 1, '공식 기록': 1, '코드 읽기만': 1, '미확인': 1 })
  assert.equal(c.lines, 5)
  assert.equal(c.untyped, 1)
  assert.equal(auditNote(c), 'trigger=1 lines=5 ops=1 official=1 code=1 unverified=1 untyped=1 stepzero=0 admitted=1 stacked=0')
})

test('the hook re-prompts through Stop additionalContext, never decision:block', () => {
  const r = runHook({ last_assistant_message: PROPOSAL })
  assert.equal(r.status, 0)
  const out = JSON.parse(r.stdout)
  assert.deepEqual(Object.keys(out), ['hookSpecificOutput'])
  assert.equal(out.hookSpecificOutput.hookEventName, 'Stop')
  assert.match(out.hookSpecificOutput.additionalContext, /근거:/)
  assert.match(out.hookSpecificOutput.additionalContext, /carries no `근거:` line/)
  assert.deepEqual(r.audit.map((e) => [e.hook, e.decision]), [['evidence-line-gate', 'warn']])
})

test('the hook still re-prompts when run through a symlinked project path (#1360)', () => {
  const link = join(mkdtempSync(join(tmpdir(), 'evidence-link-')), 'repo')
  symlinkSync(REPO, link)
  const r = runHook({ last_assistant_message: PROPOSAL }, join(link, '.claude', 'hooks', 'evidence-line-gate.mjs'))
  assert.equal(r.stdout, runHook({ last_assistant_message: PROPOSAL }).stdout)
  assert.deepEqual(r.audit.map((e) => [e.hook, e.decision]), [['evidence-line-gate', 'warn']])
})

test('the hook is silent when the line is present and when nothing triggers; the re-fire only logs (#2080)', () => {
  for (const input of [
    { last_assistant_message: `${PROPOSAL}\n근거: 코드 읽기만 — alerts.ts:689` },
    { last_assistant_message: REPORT },
  ]) {
    const r = runHook(input)
    assert.equal(r.status, 0)
    assert.equal(r.stdout, '')
    assert.equal(r.audit[0].decision, 'clean')
  }
  const refire = runHook({ stop_hook_active: true, last_assistant_message: PROPOSAL })
  assert.equal(refire.stdout, '')
  assert.deepEqual(refire.audit.map((e) => [e.decision, e.note]), [['refire', 'admitted=0 missing=1 stacked=0 s=unknown']])
  assert.deepEqual(runHook({ stop_hook_active: true, last_assistant_message: '' }).audit, [])
})

test('a malformed or empty input never breaks the stop', () => {
  for (const input of ['not json', {}, { last_assistant_message: 42 }]) {
    const r = runHook(input)
    assert.equal(r.status, 0)
    assert.equal(r.stdout, '')
  }
})

test('npm run hook-audit sums the evidence-line notes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'evidence-summary-'))
  const log = join(dir, 'hook-audit.jsonl')
  const ts = new Date(Date.now() - 3_600_000).toISOString()
  const line = (decision, note) => JSON.stringify({ ts, hook: 'evidence-line-gate', decision, note })
  writeFileSync(
    log,
    [
      line('warn', 'trigger=1 lines=0 ops=0 official=0 code=0 unverified=0 untyped=0'),
      line('clean', 'trigger=1 lines=3 ops=1 official=0 code=1 unverified=1 untyped=0'),
      line('clean', 'trigger=0 lines=0 ops=0 official=0 code=0 unverified=0 untyped=0'),
      line('skip', 'no last_assistant_message'),
    ].join('\n') + '\n',
  )
  const out = execFileSync('node', ['scripts/hook-audit-summary.mjs', '--days', '30'], {
    cwd: REPO,
    encoding: 'utf8',
    env: { ...process.env, HOOK_AUDIT_LOG: log },
  })
  assert.match(out, /3 final message\(s\) checked · 2 had a proposal\/decision\/remaining-work cue · 1 re-prompted for a missing 근거: line/)
  assert.match(out, /근거: lines=3 — 운영 데이터 1 · 공식 기록 0 · 코드 읽기만 1 · 미확인 1 · untyped 0/)
})

const ADD_UNMEASURED = '서비스 추가를 권합니다. 카테고리 공백이 없어도 카드는 만들 수 있습니다.\n근거: 미확인 — probe 측정 안 함, 이슈 본문에만 있음'

test('a gated message whose 미확인 line names a Step-0 row is flagged, however it is worded (#1974)', () => {
  for (const text of [
    ADD_UNMEASURED,
    'Qdrant Cloud 추가를 권합니다.\n근거: 미확인 — probe 측정 안 함',
    '보류를 권합니다.\n근거: 미확인 — 업타임 필드를 못 읽음',
    'Vercel AI Gateway — decline for now 권장.\n근거: 미확인 — history window not measured',
    'Luma 카드 추가를 권장합니다.\n근거: 미확인 — Step-0 audit not run',
  ]) assert.equal(classify(text).stepZero, true, text)
})

test('every Step-0 row is recognised in the 미확인 clause, in English and in Korean (#1974)', () => {
  for (const row of ['uptime', '업타임', 'probe', '프로브', 'history', '히스토리', '인시던트 이력', '장애 이력', 'gap', '카테고리 공백', 'boundary', '제품 경계', 'Step-0']) {
    assert.equal(classify(`이 방식을 권합니다.\n근거: 미확인 — ${row} 측정 안 함`).stepZero, true, row)
  }
})

test('nothing is flagged without a gate trigger, a 미확인 kind, or a named row (#1974)', () => {
  for (const text of [
    '서비스 추가는 끝났습니다.\n근거: 미확인 — probe 간격',
    '빌드가 통과했습니다. probe 확인은 아직입니다.\n근거: 미확인 — probe',
    '서비스 추가를 권합니다.\n근거: 코드 읽기만 — probe row is recorded unmeasured in the issue',
    '서비스 추가를 권합니다.\n근거: 운영 데이터 — probe 5회, control과 다름',
    '서비스 추가를 권합니다.\n근거: 미확인 — 가격 정책',
    '카드 추가 문구 정리를 권합니다.\n근거: 미확인 — 이력 미확인',
  ]) assert.equal(classify(text).stepZero, false, text)
})

test('the hook re-prompts once with the Step-0 text, and the audit note counts it', () => {
  const r = runHook({ last_assistant_message: ADD_UNMEASURED })
  const out = JSON.parse(r.stdout)
  assert.match(out.hookSpecificOutput.additionalContext, /service-step0\.mjs measure/)
  assert.doesNotMatch(out.hookSpecificOutput.additionalContext, /carries no `근거:` line/)
  assert.deepEqual(r.audit.map((e) => e.decision), ['warn'])
  assert.match(r.audit[0].note, /stepzero=1/)
  assert.equal(runHook({ stop_hook_active: true, last_assistant_message: ADD_UNMEASURED }).stdout, '')
})

test('a gated message resting on a measured row passes clean', () => {
  const r = runHook({ last_assistant_message: '서비스 추가를 권합니다.\n근거: 운영 데이터 — probe 5회, history n=12' })
  assert.equal(r.stdout, '')
  assert.equal(r.audit[0].decision, 'clean')
})

const STRONG_ADMITS = [
  '근거: 운영 데이터 — 18건 KV 기록. 나머지 14건은 미확인',
  '근거: 공식 기록 — 이슈 본문. 시작 시각은 추정',
  '근거: 운영 데이터 — 로그 7일치, 그 이전은 확인하지 않았습니다',
]

test('a strong-typed line that admits an unchecked part is flagged, with or without a cue (#2080)', () => {
  for (const line of STRONG_ADMITS) {
    assert.equal(classify(`${PROPOSAL}\n${line}`).admitted, true, line)
    assert.equal(classify(`${REPORT}\n${line}`).admitted, true, line)
  }
})

test('a 미확인 line is flagged only in a message with a cue (#2080)', () => {
  assert.equal(classify(`${DECISION}\n근거: 미확인 — 발생 기록을 조회하지 않음`).admitted, true)
  assert.equal(classify(`${REPORT}\n근거: 미확인 — 발생 기록을 조회하지 않음`).admitted, false)
})

test('a clean strong line and a 코드 읽기만 line are not flagged, whatever they say (#2080)', () => {
  for (const line of [
    '근거: 운영 데이터 — discord-sent: 303건 중 11건',
    '근거: 공식 기록 — incidents.json, 2026-11-19 읽음',
    '근거: 코드 읽기만 — alerts.ts:689, 런타임은 미확인',
    '근거: KV 기록 18건, 나머지는 추정',
  ]) assert.equal(classify(`${PROPOSAL}\n${line}`).admitted, false, line)
})

test('a missing line and a Step-0 row keep their own re-prompt over the admitted one (#2080)', () => {
  assert.equal(classify(PROPOSAL).admitted, false)
  const c = classify(`${ADD_UNMEASURED}\n${STRONG_ADMITS[0]}`)
  assert.equal(c.stepZero, true)
  assert.equal(c.admitted, false)
})

test('the hook re-prompts once with the admitted-gap text, and the re-fire logs whether the line is still there (#2080)', () => {
  const text = `${PROPOSAL}\n${STRONG_ADMITS[0]}`
  const r = runHook({ last_assistant_message: text })
  const out = JSON.parse(r.stdout)
  assert.match(out.hookSpecificOutput.additionalContext, /check it now/)
  assert.match(out.hookSpecificOutput.additionalContext, /drop the\s+claim or the proposal/)
  assert.doesNotMatch(out.hookSpecificOutput.additionalContext, /carries no `근거:` line|service-step0/)
  assert.deepEqual(r.audit.map((e) => e.decision), ['warn'])
  assert.match(r.audit[0].note, /admitted=1/)
  const transcript_path = '/x/projects/p/0096cd27-72d7-4b27.jsonl'
  assert.match(runHook({ last_assistant_message: text, transcript_path }).audit[0].note, / s=0096cd27$/)
  const still = runHook({ stop_hook_active: true, last_assistant_message: text, transcript_path })
  assert.equal(still.stdout, '')
  assert.deepEqual(still.audit.map((e) => [e.decision, e.note]), [['refire', 'admitted=1 missing=0 stacked=0 s=0096cd27']])
  const fixed = runHook({ stop_hook_active: true, last_assistant_message: `${PROPOSAL}\n근거: 운영 데이터 — 32건 모두 KV 기록`, transcript_path })
  assert.deepEqual(fixed.audit.map((e) => [e.decision, e.note]), [['refire', 'admitted=0 missing=0 stacked=0 s=0096cd27']])
})

test('npm run hook-audit pairs each admitted re-prompt with its own session\'s re-fire (#2080)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'evidence-admitted-'))
  const log = join(dir, 'hook-audit.jsonl')
  const at = (s) => new Date(Date.now() - 3_600_000 + s * 1000).toISOString()
  const line = (s, decision, note) => JSON.stringify({ ts: at(s), hook: 'evidence-line-gate', decision, note })
  const warnAdmitted = (s) => `trigger=1 lines=1 ops=1 official=0 code=0 unverified=0 untyped=0 stepzero=0 admitted=1 s=${s}`
  const clean = (s) => `trigger=0 lines=0 ops=0 official=0 code=0 unverified=0 untyped=0 stepzero=0 admitted=0 s=${s}`
  writeFileSync(
    log,
    [
      line(1, 'warn', warnAdmitted('aaaa')),
      line(2, 'clean', clean('bbbb')),
      line(3, 'refire', 'admitted=0 s=aaaa'),
      line(4, 'warn', warnAdmitted('cccc')),
      line(5, 'warn', warnAdmitted('dddd')),
      line(6, 'refire', 'admitted=0 s=dddd'),
      line(7, 'refire', 'admitted=1 s=cccc'),
      line(8, 'warn', warnAdmitted('eeee')),
      line(9, 'clean', clean('eeee')),
      line(10, 'warn', 'trigger=1 lines=0 ops=0 official=0 code=0 unverified=0 untyped=0 stepzero=0 admitted=0 s=ffff'),
      line(11, 'refire', 'admitted=0 s=ffff'),
      line(12, 'warn', warnAdmitted('gggg')),
      line(13, 'refire', 'admitted=0 missing=1 s=gggg'),
    ].join('\n') + '\n',
  )
  const out = execFileSync('node', ['scripts/hook-audit-summary.mjs', '--days', '30'], {
    cwd: REPO,
    encoding: 'utf8',
    env: { ...process.env, HOOK_AUDIT_LOG: log },
  })
  assert.match(out, /8 final message\(s\) checked · 6 had a proposal\/decision\/remaining-work cue · 1 re-prompted for a missing 근거: line/)
  assert.match(out, /admitted-gap re-prompts \(#2080\): 5 — continuation dropped the line 2 · still carries it 1 · deleted the 근거: line but kept the cue 1 · no re-fire logged 1/)
})

const prose = (n) => Array.from({ length: n }, (_, i) => `설명 ${i + 1}.`).join('\n')
const EV = ['근거: 코드 읽기만 — a.ts:1', '근거: 운영 데이터 — 12건', '근거: 공식 기록 — 이슈 본문']

test('evidence lines in a row under a block of prose are stacked, and the edge is STACKED_MIN_PROSE lines (#2102)', () => {
  assert.equal(STACKED_MIN_PROSE, 6)
  assert.equal(hasStackedRun(`${prose(6)}\n${EV[0]}\n${EV[1]}`), true)
  assert.equal(hasStackedRun(`${prose(5)}\n${EV[0]}\n${EV[1]}`), false)
  assert.equal(hasStackedRun(`${prose(12)}\n${EV.join('\n')}`), true)
})

test('a line under each item, a single line, and two lines under one short paragraph are not stacked (#2102)', () => {
  const perItem = [prose(8), EV[0], prose(8), EV[1], prose(8), EV[2]].join('\n')
  assert.equal(hasStackedRun(perItem), false)
  assert.equal(hasStackedRun(`${prose(30)}\n${EV[0]}`), false)
  assert.equal(hasStackedRun(`${prose(3)}\n${EV[0]}\n${EV[1]}\n${prose(10)}`), false)
  assert.equal(hasStackedRun(''), false)
})

test('the prose count is read from the first line of the run, a later run is judged on its own gap (#2102)', () => {
  assert.equal(hasStackedRun([prose(8), EV[0], prose(1), EV[1], EV[2]].join('\n')), false)
  assert.equal(hasStackedRun([prose(2), EV[0], EV[1], prose(9), EV[2], EV[0]].join('\n')), true)
})

test('blank lines are neither prose nor a break, and a bulleted or bold line counts as an evidence line (#2102)', () => {
  assert.equal(hasStackedRun(`${prose(6).replaceAll('\n', '\n\n')}\n\n${EV[0]}\n\n${EV[1]}`), true)
  assert.equal(hasStackedRun(`${prose(6)}\n- ${EV[0]}\n- **근거:** 운영 데이터 — 12건`), true)
  assert.equal(hasStackedRun(`${prose(5).replaceAll('\n', '\n\n')}\n\n${EV[0]}\n\n${EV[1]}`), false)
})

test('classify reports stacked beside the other flags and the audit note carries it (#2102)', () => {
  const text = `${DECISION}\n${prose(7)}\n${EV.join('\n')}`
  const c = classify(text)
  assert.equal(c.stacked, true)
  assert.equal(c.missing, false)
  assert.match(auditNote(c), / stacked=1$/)
  assert.equal(classify(`${DECISION}\n${EV[0]}\n${prose(7)}`).stacked, false)
})

test('the hook re-prompts once for stacked lines with a cue or without one, and the re-fire only logs (#2102)', () => {
  for (const text of [`${DECISION}\n${prose(7)}\n${EV.join('\n')}`, `${REPORT}\n${prose(7)}\n${EV.join('\n')}`]) {
    const r = runHook({ last_assistant_message: text })
    assert.equal(r.status, 0)
    const out = JSON.parse(r.stdout)
    assert.equal(out.hookSpecificOutput.hookEventName, 'Stop')
    assert.equal(out.hookSpecificOutput.additionalContext, STACKED_FEEDBACK)
    assert.deepEqual(r.audit.map((e) => e.decision), ['warn'])
    assert.match(r.audit[0].note, /stacked=1/)
  }
  const text = `${DECISION}\n${prose(7)}\n${EV.join('\n')}`
  const refire = runHook({ stop_hook_active: true, last_assistant_message: text })
  assert.equal(refire.stdout, '')
  assert.deepEqual(refire.audit.map((e) => [e.decision, e.note]), [['refire', 'admitted=0 missing=0 stacked=1 s=unknown']])
})

test('a message with a line under each item is not re-prompted for stacking (#2102)', () => {
  const r = runHook({ last_assistant_message: [DECISION, prose(8), EV[0], prose(8), EV[1]].join('\n') })
  assert.equal(r.stdout, '')
  assert.equal(r.audit[0].decision, 'clean')
  assert.match(r.audit[0].note, /stacked=0/)
})

test('an admitted gap keeps its own text when the same message is also stacked (#2102)', () => {
  const text = `${DECISION}\n${prose(7)}\n${STRONG_ADMITS[0]}\n${EV[1]}`
  const c = classify(text)
  assert.equal(c.stacked, true)
  assert.equal(c.admitted, true)
  const r = runHook({ last_assistant_message: text })
  const out = JSON.parse(r.stdout)
  assert.match(out.hookSpecificOutput.additionalContext, /check it now/)
  assert.notEqual(out.hookSpecificOutput.additionalContext, STACKED_FEEDBACK)
  assert.match(r.audit[0].note, /admitted=1 stacked=1/)
})

test('a Step-0 gap keeps its own text when the same message is also stacked (#2102)', () => {
  const text = `이 서비스 추가를 권합니다.\n${prose(6)}\n근거: 미확인 — uptime 소스 확인 안 함\n${EV[1]}`
  const c = classify(text)
  assert.equal(c.stacked, true)
  assert.equal(c.stepZero, true)
  const r = runHook({ last_assistant_message: text })
  assert.equal(JSON.parse(r.stdout).hookSpecificOutput.additionalContext, STEP0_FEEDBACK)
  assert.match(r.audit[0].note, /stepzero=1 admitted=0 stacked=1/)
})

test('npm run hook-audit counts a stacked re-prompt on its own line, not as a missing 근거: line (#2102)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'evidence-stacked-'))
  const log = join(dir, 'hook-audit.jsonl')
  const ts = new Date(Date.now() - 3_600_000).toISOString()
  const line = (decision, note) => JSON.stringify({ ts, hook: 'evidence-line-gate', decision, note })
  writeFileSync(
    log,
    [
      line('warn', 'trigger=1 lines=0 ops=0 official=0 code=0 unverified=0 untyped=0 stepzero=0 admitted=0 stacked=0'),
      line('warn', 'trigger=0 lines=3 ops=1 official=1 code=1 unverified=0 untyped=0 stepzero=0 admitted=0 stacked=1'),
      line('clean', 'trigger=0 lines=0 ops=0 official=0 code=0 unverified=0 untyped=0 stepzero=0 admitted=0 stacked=0'),
    ].join('\n') + '\n',
  )
  const out = execFileSync('node', ['scripts/hook-audit-summary.mjs', '--days', '30'], {
    cwd: REPO,
    encoding: 'utf8',
    env: { ...process.env, HOOK_AUDIT_LOG: log },
  })
  assert.match(out, /3 final message\(s\) checked · 1 had a proposal\/decision\/remaining-work cue · 1 re-prompted for a missing 근거: line/)
  assert.match(out, /stacked-line re-prompts \(#2102\): 1/)
})

test('a stacked re-prompt that sent the Step-0 or admitted text is not counted on the stacked line (#2102)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'evidence-stacked-both-'))
  const log = join(dir, 'hook-audit.jsonl')
  const ts = new Date(Date.now() - 3_600_000).toISOString()
  const warn = (flags, s) => JSON.stringify({ ts, hook: 'evidence-line-gate', decision: 'warn', note: `trigger=1 lines=2 ops=1 official=0 code=1 unverified=0 untyped=0 ${flags} s=${s}` })
  writeFileSync(
    log,
    [
      warn('stepzero=0 admitted=1 stacked=1', 'aaaa'),
      warn('stepzero=1 admitted=0 stacked=1', 'bbbb'),
      warn('stepzero=0 admitted=0 stacked=1', 'cccc'),
      warn('stepzero=0 admitted=0 stacked=1', 'dddd'),
    ].join('\n') + '\n',
  )
  const out = execFileSync('node', ['scripts/hook-audit-summary.mjs', '--days', '30'], {
    cwd: REPO,
    encoding: 'utf8',
    env: { ...process.env, HOOK_AUDIT_LOG: log },
  })
  assert.match(out, /stacked-line re-prompts \(#2102\): 2\n/)
  assert.match(out, /4 final message\(s\) checked · 4 had a proposal\/decision\/remaining-work cue · 0 re-prompted for a missing 근거: line/)
  assert.match(out, /admitted-gap re-prompts \(#2080\): 1 /)
})
