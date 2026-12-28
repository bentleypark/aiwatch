import { test } from 'node:test'
import assert from 'node:assert/strict'
import { cpSync, mkdtempSync, readFileSync, writeFileSync, mkdirSync, utimesSync, existsSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { createServer } from 'node:http'
import { fileURLToPath } from 'node:url'
import { autocommit, CAUSES, changedFiles, commitMessage, failureMessage, gitRunner, trackFailure, ALERT_AFTER_MS, LOCK_STALE_MS, MAX_FILES_IN_MESSAGE } from './memory-autocommit.mjs'

const sh = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()

function clone(remote, root, name) {
  const dir = join(root, name)
  execFileSync('git', ['clone', '-q', remote, dir])
  sh(dir, 'config', 'user.email', 't@example.com')
  sh(dir, 'config', 'user.name', 't')
  return dir
}

function setup() {
  const root = mkdtempSync(join(tmpdir(), 'memauto-'))
  const remote = join(root, 'remote.git')
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', remote])
  const seed = join(root, 'seed')
  execFileSync('git', ['init', '-q', '-b', 'main', seed])
  sh(seed, 'config', 'user.email', 't@example.com')
  sh(seed, 'config', 'user.name', 't')
  writeFileSync(join(seed, 'page.md'), 'one\n')
  sh(seed, 'add', '-A')
  sh(seed, 'commit', '-q', '-m', 'seed')
  sh(seed, 'push', '-q', remote, 'main')
  return { root, remote, dir: clone(remote, root, 'bundle') }
}

const ok = () => ({ ok: true, out: '' })
const remoteSubject = (remote) => execFileSync('git', ['--git-dir', remote, 'log', '-1', '--format=%s', 'main'], { encoding: 'utf8' }).trim()

test('changedFiles reads plain, untracked and renamed entries', () => {
  assert.deepEqual(changedFiles(' M MEMORY.md\n?? new.md\nR  old.md -> moved.md\n'), ['MEMORY.md', 'new.md', 'moved.md'])
  assert.deepEqual(changedFiles(''), [])
})

test('commitMessage names the trigger and truncates a long file list', () => {
  const files = Array.from({ length: MAX_FILES_IN_MESSAGE + 2 }, (_, i) => `p${i}.md`)
  const m = commitMessage('daily', files, '2026-11-15')
  assert.match(m, /^auto\(daily\): 2026-11-15 — 10 file\(s\): p0\.md/)
  assert.match(m, /\(\+2 more\)$/)
})

test('a clean bundle is a no-op', () => {
  const { remote, dir } = setup()
  const r = autocommit({ dir, trigger: 'test', lint: ok })
  assert.equal(r.status, 'clean')
  assert.equal(remoteSubject(remote), 'seed')
})

test('a dirty bundle is committed and pushed', () => {
  const { remote, dir } = setup()
  writeFileSync(join(dir, 'page.md'), 'two\n')
  writeFileSync(join(dir, 'new.md'), 'x\n')
  const r = autocommit({ dir, trigger: 'test', lint: ok, date: '2026-11-15' })
  assert.equal(r.status, 'pushed')
  assert.equal(remoteSubject(remote), 'auto(test): 2026-11-15 — 2 file(s): page.md, new.md')
  assert.equal(sh(dir, 'status', '--porcelain'), '')
})

test('a lint finding commits nothing', () => {
  const { remote, dir } = setup()
  writeFileSync(join(dir, 'page.md'), 'two\n')
  let audited = false
  const r = autocommit({ dir, trigger: 'test', lint: () => ({ ok: false, out: 'dangling [[x]]' }), auditSync: () => ((audited = true), { ok: true }) })
  assert.equal(r.status, 'lint-failed')
  assert.equal(r.detail, 'dangling [[x]]')
  explained(r, 'lint-failed')
  assert.ok(audited)
  assert.equal(sh(dir, 'log', '-1', '--format=%s'), 'seed')
  assert.equal(sh(dir, 'status', '--porcelain'), 'M page.md')
  assert.equal(remoteSubject(remote), 'seed')
})

function pushFromOther(root, remote, files) {
  const other = clone(remote, root, 'other')
  for (const [name, text] of Object.entries(files)) writeFileSync(join(other, name), text)
  sh(other, 'add', '-A')
  sh(other, 'commit', '-q', '-m', 'theirs')
  sh(other, 'push', '-q')
}

test('a conflict with the remote is reported by file name before anything in the folder changes', () => {
  const { root, remote, dir } = setup()
  pushFromOther(root, remote, { 'page.md': 'theirs\n', 'other.md': 'x\n' })
  writeFileSync(join(dir, 'page.md'), 'ours\n')
  const calls = []
  const run = gitRunner(dir)
  const r = autocommit({ dir, trigger: 'test', lint: ok, git: (args, o) => (calls.push(args[0]), run(args, o)) })
  assert.equal(r.status, 'committed-local')
  assert.match(r.detail, /conflict.*: page\.md$/)
  explained(r, 'conflict')
  assert.ok(!calls.includes('merge') && !calls.includes('push'))
  assert.equal(readFileSync(join(dir, 'page.md'), 'utf8'), 'ours\n')
  assert.ok(!existsSync(join(dir, 'other.md')))
  assert.equal(sh(dir, 'status', '--porcelain'), '')
  assert.match(sh(dir, 'log', '-1', '--format=%s'), /^auto\(test\)/)
  assert.equal(remoteSubject(remote), 'theirs')
})

test('commits on both sides are merged and pushed, and the merge still counts as automatic', () => {
  const { root, remote, dir } = setup()
  pushFromOther(root, remote, { 'other.md': 'x\n' })
  writeFileSync(join(dir, 'page.md'), 'ours\n')
  const hook = join(remote, 'hooks', 'pre-receive')
  writeFileSync(hook, '#!/bin/sh\nexit 1\n', { mode: 0o755 })
  assert.match(autocommit({ dir, trigger: 'test', lint: ok }).detail, /^push:/)
  writeFileSync(hook, '#!/bin/sh\nexit 0\n', { mode: 0o755 })
  assert.equal(autocommit({ dir, trigger: 'test', lint: ok }).status, 'pushed')
  assert.ok(existsSync(join(dir, 'other.md')))
  assert.equal(sh(dir, 'rev-parse', 'HEAD'), sh(dir, 'rev-parse', '@{u}'))
})

test('bringing in remote files may take longer than the network limit', () => {
  const { root, remote, dir } = setup()
  pushFromOther(root, remote, { '.gitattributes': '*.slow filter=slow\n', 'a.slow': 'a\n' })
  sh(dir, 'config', 'filter.slow.smudge', 'sleep 3; cat')
  writeFileSync(join(dir, 'page.md'), 'ours\n')
  const r = autocommit({ dir, trigger: 'test', lint: ok, git: gitRunner(dir, 2000) })
  assert.equal(r.status, 'pushed', r.detail)
  assert.equal(readFileSync(join(dir, 'a.slow'), 'utf8'), 'a\n')
  assert.equal(sh(dir, 'status', '--porcelain'), '')
})

test('a merge that fails is undone, so the next run is not blocked', () => {
  const { root, remote, dir } = setup()
  pushFromOther(root, remote, { 'other.md': 'x\n' })
  writeFileSync(join(dir, 'page.md'), 'ours\n')
  writeFileSync(join(dir, '.git', 'hooks', 'pre-merge-commit'), '#!/bin/sh\nexit 1\n', { mode: 0o755 })
  for (let i = 0; i < 2; i++) {
    const r = autocommit({ dir, trigger: 'test', lint: ok })
    assert.equal(r.status, 'committed-local')
    assert.match(r.detail, /^merge:/)
    explained(r, 'merge')
    assert.equal(sh(dir, 'status', '--porcelain'), '')
  }
  assert.equal(remoteSubject(remote), 'theirs')
})

for (const subject of ['auto(daily): removed later', 'removed later']) test(`a commit the remote dropped by a rewrite ("${subject}") is not pushed back, on this run or the next`, () => {
  const { root, remote, dir } = setup()
  const other = clone(remote, root, 'other')
  writeFileSync(join(other, 'removed.md'), 'x\n')
  sh(other, 'add', '-A'); sh(other, 'commit', '-q', '-m', subject); sh(other, 'push', '-q')
  sh(dir, 'pull', '-q')
  sh(other, 'reset', '-q', '--hard', 'HEAD~1')
  writeFileSync(join(other, 'other.md'), 'x\n')
  sh(other, 'add', '-A'); sh(other, 'commit', '-q', '-m', 'rewritten'); sh(other, 'push', '-q', '-f')
  writeFileSync(join(dir, 'page.md'), 'two\n')
  for (let i = 0; i < 2; i++) {
    const r = autocommit({ dir, trigger: 'test', lint: ok })
    assert.equal(r.status, 'committed-local')
    assert.match(r.detail, /rewritten/)
    explained(r, 'rewritten')
    assert.equal(remoteSubject(remote), 'rewritten')
  }
})

test('an expired reflog does not read as a rewrite', () => {
  const { root, remote, dir } = setup()
  pushFromOther(root, remote, { 'other.md': 'x\n' })
  writeFileSync(join(dir, 'page.md'), 'two\n')
  sh(dir, 'reflog', 'expire', '--expire=now', '--all')
  sh(dir, 'config', 'core.logAllRefUpdates', 'false')
  rmSync(join(dir, '.git', 'logs'), { recursive: true })
  assert.equal(autocommit({ dir, trigger: 'test', lint: ok }).status, 'pushed')
})

test('fetch and push run under the network limit, and a step that hits it says so', () => {
  const { dir } = setup()
  writeFileSync(join(dir, 'page.md'), 'two\n')
  const limited = []
  const run = gitRunner(dir)
  autocommit({ dir, trigger: 'test', lint: ok, git: (args, o) => { if (o?.network) limited.push(args[0]); return run(args, o) } })
  assert.deepEqual(limited, ['fetch', 'push'])
  const slow = gitRunner(dir, 300)(['-c', 'alias.slow=!sleep 2', 'slow'], { network: true })
  assert.equal(slow.ok, false)
  assert.match(slow.out, /ETIMEDOUT/)
})

test('a failed fetch is reported and nothing is merged or pushed', () => {
  const { root, remote, dir } = setup()
  writeFileSync(join(dir, 'page.md'), 'two\n')
  sh(dir, 'remote', 'set-url', 'origin', join(root, 'gone.git'))
  const r = autocommit({ dir, trigger: 'test', lint: ok })
  assert.equal(r.status, 'committed-local')
  assert.match(r.detail, /^fetch:/)
  explained(r, 'fetch')
  assert.equal(remoteSubject(remote), 'seed')
})

test('the command line entry point records a failed run', () => {
  const { dir } = setup()
  sh(dir, 'checkout', '-q', '--detach')
  const script = fileURLToPath(new URL('./memory-autocommit.mjs', import.meta.url))
  const r = spawnSync(process.execPath, [script, '--trigger', 'test'], { encoding: 'utf8', env: { ...process.env, MEMORY_DIR: dir } })
  assert.equal(r.status, 1)
  assert.match(r.stderr, /busy/)
  assert.ok(existsSync(join(dir, '.git', 'autocommit-failing-since')))
})

test('the daily run notifies once syncing has failed for ALERT_AFTER_MS, whatever the reason', () => {
  const { dir } = setup()
  const sent = []
  const at = (status, trigger, now) => trackFailure({ dir, trigger, now, result: { status }, notify: (m) => sent.push(m) })
  const t0 = Date.UTC(2026, 11, 16, 12)
  at('committed-local', 'session-end', t0)
  at('committed-local', 'daily', t0 + ALERT_AFTER_MS - 1)
  assert.equal(sent.length, 0)
  at('busy', 'session-end', t0 + ALERT_AFTER_MS)
  assert.equal(sent.length, 0)
  at('locked', 'daily', t0 + ALERT_AFTER_MS)
  assert.equal(sent.length, 0)
  at('busy', 'daily', t0 + ALERT_AFTER_MS)
  at('lint-failed', 'daily', t0 + 2 * ALERT_AFTER_MS)
  assert.equal(sent.length, 2)
  assert.match(sent[0], /2026-12-16부터 .*원인: git 작업이 중간에/)
  for (const good of ['pushed', 'clean']) {
    at(good, 'session-end', t0 + 3 * ALERT_AFTER_MS)
    at('busy', 'daily', t0 + 4 * ALERT_AFTER_MS)
    assert.equal(sent.length, 2)
  }
})

test('the message explains the cause and leaves out the detail', () => {
  const text = failureMessage(0, { status: 'committed-local', cause: 'conflict', detail: 'merge by hand: secret.md' })
  assert.ok(text.includes(`원인: ${CAUSES.conflict}. 로그`))
  assert.doesNotMatch(text, /secret\.md/)
  assert.ok(failureMessage(0, { status: 'lint-failed', detail: 'x' }).includes(CAUSES['lint-failed']))
})

function explained(r, cause) {
  assert.equal(r.cause ?? r.status, cause)
  assert.ok(CAUSES[cause])
}

async function dailyFailure(webhook, script = fileURLToPath(new URL('./memory-autocommit.mjs', import.meta.url))) {
  const { dir } = setup()
  sh(dir, 'checkout', '-q', '--detach')
  writeFileSync(join(dir, '.git', 'autocommit-failing-since'), String(Date.now() - 2 * ALERT_AFTER_MS))
  const env = { ...process.env, MEMORY_DIR: dir, DISCORD_WEBHOOK_URL: webhook }
  if (webhook === undefined) delete env.DISCORD_WEBHOOK_URL
  const child = spawn(process.execPath, [script, '--trigger', 'daily'], { env })
  let stderr = ''
  child.stderr.on('data', (d) => { stderr += d })
  const code = await new Promise((done) => child.on('close', done))
  return { code, stderr }
}

test('the daily command posts to the webhook from the environment or worker/.dev.vars, and a refused post is logged without its address', async () => {
  const posts = []
  let status = 204
  const server = createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    posts.push(JSON.parse(body))
    res.writeHead(status).end()
  })
  await new Promise((done) => server.listen(0, '127.0.0.1', done))
  const url = `http://127.0.0.1:${server.address().port}/secret-token`
  try {
    const sent = await dailyFailure(url)
    assert.equal(sent.code, 1)
    assert.doesNotMatch(sent.stderr, /notification failed/)
    assert.equal(posts.length, 1)
    assert.match(posts[0].content, /원인: git 작업이 중간에/)
    const copy = mkdtempSync(join(tmpdir(), 'memory-autocommit-repo-'))
    cpSync(fileURLToPath(new URL('.', import.meta.url)), join(copy, 'scripts'), { recursive: true })
    mkdirSync(join(copy, 'worker'))
    writeFileSync(join(copy, 'worker', '.dev.vars'), `OTHER=x\nDISCORD_WEBHOOK_URL=${url}\n`)
    assert.doesNotMatch((await dailyFailure(undefined, join(copy, 'scripts', 'memory-autocommit.mjs'))).stderr, /notification failed/)
    assert.equal(posts.length, 2)
    rmSync(copy, { recursive: true, force: true })
    status = 404
    const refused = await dailyFailure(url)
    assert.equal(refused.code, 1)
    assert.match(refused.stderr, /notification failed: HTTP 404/)
    assert.doesNotMatch(refused.stderr, /secret-token/)
  } finally {
    server.close()
  }
})

test('an unusable or missing webhook is logged without its address and keeps the exit code', async () => {
  for (const url of ['not a url secret-token', 'http://127.0.0.1:1/secret-token', '']) {
    const r = await dailyFailure(url)
    assert.equal(r.code, 1)
    assert.match(r.stderr, /\(daily\): busy/)
    assert.match(r.stderr, /notification failed: \S/)
    assert.doesNotMatch(r.stderr, /secret-token/)
  }
})

test('an unpushed auto commit is pushed on a later clean run', () => {
  const { remote, dir } = setup()
  writeFileSync(join(dir, 'page.md'), 'local\n')
  sh(dir, 'commit', '-q', '-am', 'auto(test): left local')
  assert.equal(autocommit({ dir, trigger: 'test', lint: ok }).status, 'pushed')
  assert.equal(remoteSubject(remote), 'auto(test): left local')
})

test('a hand commit ahead is never pushed', () => {
  const { remote, dir } = setup()
  writeFileSync(join(dir, 'page.md'), 'local\n')
  sh(dir, 'commit', '-q', '-am', 'by hand')
  assert.equal(autocommit({ dir, trigger: 'test', lint: ok }).status, 'committed-local')
  writeFileSync(join(dir, 'new.md'), 'x\n')
  const r = autocommit({ dir, trigger: 'test', lint: ok })
  assert.equal(r.status, 'committed-local')
  assert.match(r.detail, /by hand/)
  explained(r, 'by-hand')
  assert.equal(remoteSubject(remote), 'seed')
})

test('a fresh lock skips the run; a stale one is taken over', () => {
  const { remote, dir } = setup()
  writeFileSync(join(dir, 'page.md'), 'two\n')
  const lock = join(dir, '.git', 'autocommit.lock')
  mkdirSync(lock)
  assert.equal(autocommit({ dir, trigger: 'test', lint: ok }).status, 'locked')
  assert.equal(remoteSubject(remote), 'seed')
  const old = (Date.now() - LOCK_STALE_MS - 1000) / 1000
  utimesSync(lock, old, old)
  assert.equal(autocommit({ dir, trigger: 'test', lint: ok }).status, 'pushed')
  assert.ok(!existsSync(lock))
})

test('a rejected push is reported, not called pushed', () => {
  const { remote, dir } = setup()
  writeFileSync(join(remote, 'hooks', 'pre-receive'), '#!/bin/sh\nexit 1\n', { mode: 0o755 })
  writeFileSync(join(dir, 'page.md'), 'two\n')
  const r = autocommit({ dir, trigger: 'test', lint: ok })
  assert.equal(r.status, 'committed-local')
  assert.match(r.detail, /^push:/)
  explained(r, 'push')
})

test('a failed commit stops before pull and push', () => {
  const { remote, dir } = setup()
  writeFileSync(join(dir, '.git', 'hooks', 'pre-commit'), '#!/bin/sh\nexit 1\n', { mode: 0o755 })
  writeFileSync(join(dir, 'page.md'), 'two\n')
  const r = autocommit({ dir, trigger: 'test', lint: ok })
  explained(r, 'commit-failed')
  assert.equal(remoteSubject(remote), 'seed')
})

test('a branch with no upstream is reported, not called clean', () => {
  const { dir } = setup()
  sh(dir, 'checkout', '-q', '-b', 'side')
  explained(autocommit({ dir, trigger: 'test', lint: ok }), 'no-upstream')
})

function conflicted(root, remote, dir) {
  const other = clone(remote, root, 'other')
  writeFileSync(join(other, 'page.md'), 'theirs\n')
  sh(other, 'commit', '-q', '-am', 'theirs')
  sh(other, 'push', '-q')
  sh(dir, 'fetch', '-q')
}

test('a stash pop conflict on a branch is left untouched', () => {
  const { root, remote, dir } = setup()
  conflicted(root, remote, dir)
  writeFileSync(join(dir, 'page.md'), 'wip\n')
  sh(dir, 'stash', '-q')
  sh(dir, 'merge', '-q', '--ff-only', '@{u}')
  try { sh(dir, 'stash', 'pop', '-q') } catch {}
  assert.ok(sh(dir, 'diff', '--name-only', '--diff-filter=U').includes('page.md'))
  assert.ok(sh(dir, 'symbolic-ref', '-q', 'HEAD'))
  assert.equal(autocommit({ dir, trigger: 'test', lint: ok }).status, 'busy')
  assert.equal(remoteSubject(remote), 'theirs')
})

test('a detached HEAD with no conflict is left untouched', () => {
  const { remote, dir } = setup()
  sh(dir, 'checkout', '-q', '--detach')
  writeFileSync(join(dir, 'page.md'), 'two\n')
  assert.equal(autocommit({ dir, trigger: 'test', lint: ok }).status, 'busy')
  assert.equal(remoteSubject(remote), 'seed')
})

function resolvedConflict(root, remote, dir, start) {
  conflicted(root, remote, dir)
  writeFileSync(join(dir, 'page.md'), 'ours\n')
  sh(dir, 'commit', '-q', '-am', 'ours by hand')
  sh(dir, 'branch', '-q', 'mine')
  sh(dir, 'reset', '-q', '--hard', '@{u}')
  try { start(dir) } catch {}
  writeFileSync(join(dir, 'page.md'), 'resolved\n')
  sh(dir, 'add', 'page.md')
  assert.equal(sh(dir, 'diff', '--name-only', '--diff-filter=U'), '')
}

for (const [name, start] of [
  ['merge', (d) => sh(d, 'merge', '-q', 'mine')],
  ['cherry-pick', (d) => sh(d, 'cherry-pick', 'mine')],
  ['revert', (d) => {
    writeFileSync(join(d, 'page.md'), 'a\n'); sh(d, 'commit', '-q', '-am', 'a')
    writeFileSync(join(d, 'page.md'), 'b\n'); sh(d, 'commit', '-q', '-am', 'b')
    sh(d, 'revert', '--no-edit', 'HEAD~1')
  }],
  ['am', (d) => { const patch = sh(d, 'format-patch', '-1', 'mine', '-o', join(d, '.git', 'p')); sh(d, 'am', '-3', patch) }],
]) {
  test(`a ${name} with its conflict resolved but not continued is left untouched`, () => {
    const { root, remote, dir } = setup()
    resolvedConflict(root, remote, dir, start)
    const r = autocommit({ dir, trigger: 'test', lint: ok })
    assert.equal(r.status, 'busy')
    assert.equal(remoteSubject(remote), 'theirs')
  })
}

test('a failed audit sync is reported on a pushed run too', () => {
  const { dir } = setup()
  writeFileSync(join(dir, 'page.md'), 'two\n')
  const r = autocommit({ dir, trigger: 'test', lint: ok, auditSync: () => ({ ok: false, out: 'AUDIT BROKE' }) })
  assert.equal(r.status, 'pushed')
  assert.match(r.detail, /audit sync: AUDIT BROKE/)
})

test('a multi-commit cherry-pick committed by hand mid-sequence is left untouched', () => {
  const { root, remote, dir } = setup()
  writeFileSync(join(dir, 'page.md'), 'p1\n'); sh(dir, 'commit', '-q', '-am', 'auto(daily): p1')
  writeFileSync(join(dir, 'p2.md'), 'p2\n'); sh(dir, 'add', 'p2.md'); sh(dir, 'commit', '-q', '-m', 'auto(daily): p2')
  sh(dir, 'branch', '-q', 'mine')
  sh(dir, 'reset', '-q', '--hard', 'origin/main')
  conflicted(root, remote, dir)
  sh(dir, 'reset', '-q', '--hard', '@{u}')
  try { sh(dir, 'cherry-pick', 'mine~1', 'mine') } catch {}
  writeFileSync(join(dir, 'page.md'), 'resolved\n')
  sh(dir, 'add', 'page.md')
  sh(dir, 'commit', '-q', '--no-edit')
  assert.ok(!existsSync(join(dir, '.git', 'CHERRY_PICK_HEAD')) && existsSync(join(dir, '.git', 'sequencer')))
  writeFileSync(join(dir, 'wip.md'), 'x\n')
  assert.equal(autocommit({ dir, trigger: 'test', lint: ok }).status, 'busy')
  assert.equal(remoteSubject(remote), 'theirs')
})

test('a stopped rebase left behind after checking the branch out again is left untouched', () => {
  const { remote, dir } = setup()
  writeFileSync(join(dir, 'a.md'), 'a\n'); sh(dir, 'add', 'a.md'); sh(dir, 'commit', '-q', '-m', 'auto(x): a')
  writeFileSync(join(dir, 'b.md'), 'b\n'); sh(dir, 'add', 'b.md'); sh(dir, 'commit', '-q', '-m', 'auto(x): b')
  try { sh(dir, 'rebase', '-q', '-x', 'false', 'HEAD~2') } catch {}
  sh(dir, 'checkout', '-q', 'main')
  assert.ok(existsSync(join(dir, '.git', 'rebase-merge')))
  writeFileSync(join(dir, 'wip.md'), 'wip\n')
  assert.equal(autocommit({ dir, trigger: 'test', lint: ok }).status, 'busy')
  assert.ok(existsSync(join(dir, 'wip.md')))
  assert.equal(remoteSubject(remote), 'seed')
})
