#!/usr/bin/env node
// #2006 — commit and push the memory bundle once its structural lint passes; with nothing to push, pull it.
// Run by the `SessionEnd` hook, the last step of `memory-ingest`, and a daily launchd job:
//   node scripts/memory-autocommit.mjs --trigger session-end|ingest|daily
import { spawnSync } from 'node:child_process'
import { readFileSync, writeFileSync, existsSync, mkdirSync, rmSync, statSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { hostname } from 'node:os'
import { fileURLToPath } from 'node:url'
import { resolveMemoryDir, pointerPathFor } from './lint-decision-graph.mjs'
import { isMain } from './is-main.mjs'

export const LOCK_STALE_MS = 10 * 60 * 1000
export const MAX_FILES_IN_MESSAGE = 8
export const ALERT_AFTER_MS = 20 * 60 * 60 * 1000
const NETWORK_TIMEOUT_MS = 20_000
export const CAUSES = {
  busy: 'git 작업이 중간에 멈춰 있음. 직접 마무리하거나 취소해야 함',
  conflict: '다른 Mac에서 올린 내용과 충돌. 직접 합쳐야 함',
  'by-hand': '손으로 만든 커밋이 있음. 직접 올려야 함',
  rewritten: '원격 기록이 고쳐 쓰임. 직접 맞춰야 함',
  'lint-failed': '메모리 구조 검사 실패. 페이지를 고쳐야 함',
  fetch: '원격에서 받기 실패',
  push: '원격에 올리기 실패',
  merge: '합치기 실패',
  'commit-failed': '커밋 실패',
  'no-upstream': '연결된 원격 브랜치가 없음',
}
const IN_PROGRESS_REFS = ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD']
const IN_PROGRESS_PATHS = ['rebase-apply', 'rebase-merge', 'sequencer']

/** Paths from `git status --porcelain`; a rename reports its new path. Pure. */
export function changedFiles(porcelain) {
  return String(porcelain ?? '')
    .split('\n')
    .filter((l) => l.trim())
    .map((l) => l.slice(3))
    .map((p) => (p.includes(' -> ') ? p.split(' -> ').pop() : p))
}

/** Pure. */
export function commitMessage(trigger, files, date) {
  const shown = files.slice(0, MAX_FILES_IN_MESSAGE).join(', ')
  const more = files.length > MAX_FILES_IN_MESSAGE ? ` (+${files.length - MAX_FILES_IN_MESSAGE} more)` : ''
  return `auto(${trigger}): ${date} — ${files.length} file(s): ${shown}${more}`
}

export function gitRunner(dir, networkTimeoutMs = NETWORK_TIMEOUT_MS) {
  return (args, { network = false } = {}) => {
    const r = spawnSync('git', args, {
      cwd: dir,
      encoding: 'utf8',
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
      timeout: network ? networkTimeoutMs : undefined,
    })
    return { ok: r.status === 0, out: `${r.stdout ?? ''}${r.stderr ?? ''}${r.error?.message ?? ''}`.trimEnd() }
  }
}

function acquireLock(lockDir, now) {
  try {
    mkdirSync(lockDir)
    return true
  } catch {
    try {
      if (now - statSync(lockDir).mtimeMs < LOCK_STALE_MS) return false
      rmSync(lockDir, { recursive: true, force: true })
      mkdirSync(lockDir)
      return true
    } catch {
      return false
    }
  }
}

/**
 * Returns `{ status, detail }`, plus `cause` on committed-local and not-pulled; status is one of
 * locked | busy | no-upstream | clean | lint-failed | commit-failed | committed-local | not-pulled | pushed.
 * `clean` means nothing to push and level with the remote; `not-pulled` means nothing to push but the remote could not be brought in.
 */
export function autocommit({ dir, trigger, lint, auditSync, git = gitRunner(dir), now = Date.now(), date = new Date(now).toISOString().slice(0, 10) }) {
  const lockDir = join(dir, '.git', 'autocommit.lock')
  if (!acquireLock(lockDir, now)) return { status: 'locked', detail: lockDir }
  let audit = { ok: true }
  try {
    const r = run()
    return audit.ok ? r : { ...r, detail: [r.detail, `audit sync: ${audit.out}`].filter(Boolean).join(' | ') }
  } finally {
    rmSync(lockDir, { recursive: true, force: true })
  }
  function run() {
    if (!git(['symbolic-ref', '-q', 'HEAD']).ok) return { status: 'busy', detail: 'HEAD is detached (a rebase may be in progress)' }
    const unmerged = git(['diff', '--name-only', '--diff-filter=U'])
    if (unmerged.out) return { status: 'busy', detail: `unmerged paths: ${unmerged.out}` }
    const inProgress = IN_PROGRESS_REFS.filter((ref) => git(['rev-parse', '-q', '--verify', ref]).ok)
    for (const path of IN_PROGRESS_PATHS) if (existsSync(git(['rev-parse', '--path-format=absolute', '--git-path', path]).out)) inProgress.push(path)
    if (inProgress.length) return { status: 'busy', detail: `in progress: ${inProgress.join(', ')}` }
    audit = auditSync ? auditSync() : { ok: true }
    const files = changedFiles(git(['status', '--porcelain']).out)
    if (files.length) {
      const l = lint()
      if (!l.ok) return { status: 'lint-failed', detail: l.out }
      git(['add', '-A'])
      const c = git(['commit', '-q', '-m', commitMessage(trigger, files, date)])
      if (!c.ok) return { status: 'commit-failed', detail: c.out }
    }
    const ahead = git(['log', '--format=%s', '@{u}..HEAD'])
    if (!ahead.ok) return { status: 'no-upstream', detail: ahead.out }
    const unsynced = ahead.out ? 'committed-local' : 'not-pulled'
    const fetch = git(['fetch', '-q'], { network: true })
    if (!fetch.ok) return { status: unsynced, cause: 'fetch', detail: `fetch: ${fetch.out}` }
    const fork = git(['merge-base', '--fork-point', '@{u}', 'HEAD'])
    if (fork.ok && !git(['merge-base', '--is-ancestor', fork.out, '@{u}']).ok) return { status: unsynced, cause: 'rewritten', detail: 'the remote history was rewritten, bring this clone over by hand' }
    if (!ahead.out) {
      const behind = Number(git(['rev-list', '--count', 'HEAD..@{u}']).out)
      if (behind === 0) return { status: 'clean', detail: '' }
      const ff = git(['merge', '-q', '--ff-only', '--no-overwrite-ignore', '@{u}'])
      if (!ff.ok) return { status: unsynced, cause: 'merge', detail: `merge: ${ff.out}` }
      return { status: 'clean', detail: `pulled ${behind} commit(s)` }
    }
    const byHand = ahead.out.split('\n').filter((s) => !s.startsWith('auto('))
    if (byHand.length) return { status: 'committed-local', cause: 'by-hand', detail: `hand commit(s) ahead, push them by hand: ${byHand.join(' | ')}` }
    const trial = git(['merge-tree', '--write-tree', '--name-only', '--no-messages', 'HEAD', '@{u}'])
    if (!trial.ok) return { status: 'committed-local', cause: 'conflict', detail: `conflict with the remote, merge by hand: ${trial.out.split('\n').slice(1).join(', ') || trial.out}` }
    const merge = git(['merge', '-q', '-m', `auto(${trigger}): ${date} — merge the remote`, '@{u}'])
    if (!merge.ok) {
      const undo = git(['merge', '--abort'])
      return { status: 'committed-local', cause: 'merge', detail: `merge: ${merge.out}${undo.ok ? '' : ` | merge --abort: ${undo.out}`}` }
    }
    const push = git(['push', '-q'], { network: true })
    if (!push.ok) return { status: 'committed-local', cause: 'push', detail: `push: ${push.out}` }
    return { status: 'pushed', detail: files.length ? `${files.length} file(s)` : 'earlier local commit(s)' }
  }
}

/** Pure. */
export function failureMessage(since, { status, cause = status }, host = hostname()) {
  return `**AIWatch memory (${host.replace(/\.local$/, '')}):** ${new Date(since).toLocaleDateString('sv')}부터 동기화되지 않았습니다. 원인: ${CAUSES[cause] ?? cause}. 로그: \`~/Library/Logs/memory-autocommit.log\``
}

/** Remembers since when syncing has failed; notifies once that is ALERT_AFTER_MS old, then at most once per ALERT_AFTER_MS. */
export function trackFailure({ dir, result, notify, now = Date.now() }) {
  const sinceFile = join(dir, '.git', 'autocommit-failing-since')
  const notifiedFile = join(dir, '.git', 'autocommit-notified-at')
  const read = (file) => (existsSync(file) ? Number(readFileSync(file, 'utf8')) : NaN)
  if (result.status === 'locked') return
  if (result.status === 'clean' || result.status === 'pushed') {
    rmSync(sinceFile, { force: true })
    rmSync(notifiedFile, { force: true })
    return
  }
  const since = read(sinceFile)
  if (!(since > 0)) return writeFileSync(sinceFile, String(now))
  if (now - since < ALERT_AFTER_MS || now - read(notifiedFile) < ALERT_AFTER_MS) return
  notify(failureMessage(since, result))
  writeFileSync(notifiedFile, String(now))
}

/** Starts the bundle repo's own workflow, which holds the Discord webhook. */
function notifyThroughGitHub(dir, text) {
  const r = spawnSync('gh', ['workflow', 'run', 'sync-alert.yml', '-f', `message=${text}`], {
    cwd: dir,
    encoding: 'utf8',
    env: { ...process.env, PATH: `${process.env.PATH}:/opt/homebrew/bin:/usr/local/bin`, GH_PROMPT_DISABLED: '1' },
    timeout: NETWORK_TIMEOUT_MS,
  })
  if (r.status !== 0) throw new Error(`${r.stderr ?? ''}${r.error?.message ?? ''}`.trim())
}

function runNode(script, dir) {
  const r = spawnSync(process.execPath, [script], { encoding: 'utf8', env: { ...process.env, MEMORY_DIR: dir } })
  return { ok: r.status === 0, out: `${r.stdout ?? ''}${r.stderr ?? ''}`.trim() }
}

if (isMain(import.meta.url)) {
  const i = process.argv.indexOf('--trigger')
  const trigger = i > 0 ? process.argv[i + 1] : 'manual'
  const pointer = pointerPathFor(import.meta.url)
  const dir = resolveMemoryDir(process.env.MEMORY_DIR, existsSync(pointer) ? readFileSync(pointer, 'utf8') : '')
  if (!dir || !existsSync(join(dir, '.git'))) {
    console.error(`memory-autocommit: no bundle git repo (MEMORY_DIR or ${pointer})`)
    process.exit(2)
  }
  const here = dirname(fileURLToPath(import.meta.url))
  const r = autocommit({
    dir,
    trigger,
    lint: () => runNode(join(here, 'lint-decision-graph.mjs'), dir),
    auditSync: () => runNode(join(here, 'hook-audit-sync.mjs'), dir),
  })
  console.error(`memory-autocommit (${trigger}): ${r.status}${r.detail ? ` — ${r.detail.split('\n').slice(-3).join(' | ')}` : ''}`)
  try {
    trackFailure({ dir, result: r, notify: (text) => notifyThroughGitHub(dir, text) })
  } catch (e) {
    console.error(`memory-autocommit: notification failed: ${e.message}`)
  }
  process.exit(r.status === 'clean' || r.status === 'pushed' || r.status === 'locked' ? 0 : 1)
}
