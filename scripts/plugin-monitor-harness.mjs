// #1238 — test harness for `plugin/aiwatch/bin/aiwatch-monitor.sh`.
//
// The monitor is a session-lifetime `sh` loop that, until this harness, had no automated test of any
// kind: `test:scripts` covers `scripts/*.mjs`, nothing covered `plugin/**/*.sh`, and `sh -n` only
// parses.
//
// Shape: stub `curl` on PATH serving one fixture body per poll, run the REAL script, assert stdout.
// Nothing inside the script is mocked, so what runs is what ships.
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawn, spawnSync } from 'node:child_process'

const HERE = dirname(fileURLToPath(import.meta.url))
export const MONITOR_SH = join(HERE, '..', 'plugin', 'aiwatch', 'bin', 'aiwatch-monitor.sh')

// Two deadlines, because the two waits fail for different reasons.
//
// STARTUP bounds getting the FIRST poll served — process creation under load, which says nothing
// about the monitor's logic. #1254 tripped this: adding one more process-heavy suite to
// `test:scripts` starved this file's first test into a flat 20s deadline (`0/1 polls`, empty
// stdout) while the same two files alone pass.
//
// POLL bounds NO FURTHER PROGRESS once polling has begun, and it must stay SMALL: the long-interval
// SIGTERM test runs at `pollSeconds: '30'` and catches a deferred trap handler precisely by that
// handler being unable to answer before this fires. Raise it past 30s and the bug ships green.
// Separating the two is what lets startup absorb contention without lengthening that silence.
const STARTUP_DEADLINE_MS = 60_000
const POLL_DEADLINE_MS = 20_000

// Serves fixture N on the Nth invocation, and records the argv it was called with so a test can pin
// the flags the monitor's correctness depends on. It emulates the curl surface the monitor actually
// uses — `-o <file>` writes the body there, `-w '%{http_code}'` prints the status to stdout, and
// `-f` turns a >=400 into a failure with NO body, which is what makes #1227's 503 take the
// fail-silent path. Fixture kinds:
//   <body>            — a 200 carrying that body
//   httpStatus(c, b)  — status `c` carrying body `b` (the >=400 ones are what `-f` must reject)
//   (missing)         — the poll list is exhausted, or the test asked for a network failure; prints
//                       `000` and exits 7, as real curl does when it cannot connect
// Real curl, probed (#1242): under `-sf -w '%{http_code}'` a 503 prints `503` and exits 22.
const CURL_STUB = `#!/bin/sh
root=$(dirname "$0")/..
out=
wants_code=
prev=
for a in "$@"; do
  printf '%s\\n' "$a" >> "$root/argv"
  [ "$prev" = "-o" ] && out=$a
  case "$a" in -w) wants_code=1 ;; esac
  prev=$a
done
printf -- '--\\n' >> "$root/argv"
n=$(cat "$root/count")
n=$((n + 1))
# Reap the SCRIPT's state (see runMonitor's reapState) from inside the poll it names, so the test
# never has to race a wall clock against the poll body.
[ -n "$REAP_AT" ] && [ "$n" = "$REAP_AT" ] && rm -f "$TMPDIR"/aiwatch-monitor.*
# via a rename: a plain redirect truncates first, and a reader catching that window sees 0 polls —
# which reads as "timed out" in one place and satisfies a "stopped early" assertion in another.
printf '%s' "$n" > "$root/count.tmp"
mv "$root/count.tmp" "$root/count"
bodyf="$root/polls/$n"
[ -f "$bodyf" ] || { [ -n "$wants_code" ] && printf '000'; exit 7; }
code=200
[ -f "$bodyf.status" ] && code=$(cat "$bodyf.status")
[ -f "$bodyf.rc" ] && { [ -n "$wants_code" ] && printf '%s' "$code"; exit "$(cat "$bodyf.rc")"; }
case "$code" in
  4*|5*) case " $* " in *\\ -sf\\ *|*\\ -f\\ *) [ -n "$wants_code" ] && printf '%s' "$code"; exit 22 ;; esac ;;
esac
if [ -n "$out" ]; then cat "$bodyf" > "$out"; else cat "$bodyf"; fi
[ -n "$wants_code" ] && printf '%s' "$code"
exit 0
`

/** The external utilities `aiwatch-monitor.sh` and the curl stub call; `isolatedPath` links these. */
const TOOLBOX = ['awk', 'sort', 'comm', 'mktemp', 'rm', 'mv', 'sleep', 'cat', 'dirname', 'ps']

/** The host in `hostChain`: a node process that starts the monitor under a wrapper shell and idles. */
const HOST_JS = `
const { spawn } = require('node:child_process')
const [wrapper, pidFile, ...argv] = process.argv.slice(1)
spawn(wrapper, ['-c', '"$@" & echo $! > "' + pidFile + '"; wait', 'sh', ...argv], { stdio: 'inherit' })
setInterval(() => {}, 1000)
`

/** Build a down-list body: rows of `[status, name]` → the `status<TAB>name` lines the endpoint
 *  serves (`renderStatuslineDownList`). `[]` is the all-clear (an empty 200 body). */
export function downList(rows) {
  return rows.map(([status, name]) => `${status}\t${name}`).join('\n')
}

/** A poll answering with an explicit HTTP status and body. See CURL_STUB. */
export const httpStatus = (status, body) => ({ status, body })
/** Headers arrived (`200`), then `--max-time` expired: curl prints the status and exits 28. */
export const curlTimeout = () => ({ status: 200, body: '', rc: 28 })
/** The #1227 shape: a 503 carrying `no status snapshot available`. */
export const httpError = (body) => httpStatus(503, body)

/** Shells to run the script under: `/bin/sh` is bash-in-POSIX-mode on macOS and dash on CI, and the
 *  two disagree about plenty (`local`, `echo`, arithmetic, `read` semantics). Running each shell
 *  installed here makes that divergence a failure on the author's machine rather than on someone
 *  else's.
 *
 *  It does NOT vary the UTILITIES the script calls (awk, sort, comm, curl): all three shells here
 *  reach the same binaries. For `awk` — the one the script leans on hardest — that axis is covered
 *  by the `awk-matrix` job in .github/workflows/test.yml, not by this loop. The other three are
 *  covered only by the suite running on macOS locally AND on Linux in CI.
 *
 *  This looks for exactly `/bin/sh`, `dash` and `bash` — not "every shell on the machine". */
export function availableShells() {
  const shells = []
  const seen = new Set()
  for (const name of ['/bin/sh', 'dash', 'bash']) {
    const found = spawnSync('sh', ['-c', `command -v ${name}`], { encoding: 'utf8' })
    if (found.status !== 0) continue
    // Deduped by RESOLVED binary, so CI (where `/bin/sh` is dash) runs two shells instead of three.
    // Safe on macOS in the other direction: `/bin/sh` there is its own binary that runs bash in
    // POSIX mode, so it does not collide with `bash` and the sh-mode coverage is kept.
    let real = found.stdout.trim()
    try { real = realpathSync(real) } catch { /* keep the unresolved path — worst case, no dedupe */ }
    if (seen.has(real)) continue
    seen.add(real)
    shells.push([name])
  }
  return shells
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/**
 * Drive the monitor through a fixed sequence of polls and return everything it said.
 *
 * @param polls  one entry per poll, in order: a string body (curl succeeds and serves it),
 *               `httpError(body)` (a non-2xx carrying a body), or `null` (curl fails outright).
 * @param opts.shell        argv of the shell to run it under (default: execute the file directly,
 *                          via its shebang — which also pins the exec bit the plugin runner needs).
 * @param opts.pollSeconds  `AIWATCH_POLL_SECONDS` for the run.
 * @param opts.stopSignal   signal used to stop the run (default SIGKILL). SIGTERM is the monitor's
 *                          REAL exit path — this is a session-lifetime process the host terminates.
 * @param opts.midRunSignal `{ afterPolls, afterLines, signal, delayMs }` — deliver a signal partway through and KEEP
 *                          WATCHING, so a test can assert what the monitor does AFTER it. A
 *                          stop-then-inspect run cannot answer that: a `trap` handler that returns
 *                          resumes the loop rather than ending the process, and the difference is
 *                          only visible in what happens next. `timedOut` is true for such a run by
 *                          construction (the process is gone before the fixtures are), so read
 *                          `polls`/`lines` instead of asserting on it.
 *                          `afterLines` also waits for that many lines on stdout.
 *                          `delayMs` waits that long AFTER the poll count is reached before
 *                          signalling — necessary to land the signal inside the `sleep` rather than
 *                          inside the poll body, which is the only state where a foreground `sleep`
 *                          would defer the handler.
 * @param opts.reapState  `{ atPoll }` — delete the script's temp files as the stub serves that poll,
 *                          reproducing a tmp reaper collecting them out from under a long-lived
 *                          session (the monitor's only cross-poll state lives there). The stub does
 *                          the deletion so it lands at a fixed point in the poll body, rather than
 *                          racing the poll body from here.
 * @param opts.closeStdoutAfter  destroy the read end of the child's stdout once that many polls have
 *                          been served, reproducing the plugin host going away while the monitor is
 *                          still running. The next `printf` then raises SIGPIPE. Nothing after this
 *                          point can be read from `stdout`/`lines`; read `leakedTempFiles` instead.
 * @param opts.isolatedPath  `{ curl: boolean }` — run with a PATH holding only the utilities the script
 *                          uses (symlinked), plus the curl stub when `curl` is true. `{ curl: false }`
 *                          is a machine with no curl; `{ curl: true }` is its positive control.
 *                          Not combinable with truncateSortAt/failCommAt.
 * @param opts.orphanAfter  run the monitor under an intermediate shell and SIGKILL that shell once
 *                          this many polls have been served. The monitor keeps the stdout pipe's
 *                          write end, so no SIGPIPE is raised. `orphaned` says the kill happened;
 *                          an orphan still running afterwards is killed by pid.
 * @param opts.hostChain    `{ wrapper?, killAfter? }` — host -> wrapper shell (`wrapper`, default
 *                          `/bin/sh`) -> monitor. `killAfter` SIGKILLs the host after that many polls;
 *                          the wrapper stays up. Without it the host lives for the whole run.
 * @param opts.backslashTmp put a literal `\\` in the TMPDIR handed to the script. The script's temp
 *                          paths derive from it, so this is what makes an `awk -v path=…` mangle the
 *                          value — the reason those paths go through `ENVIRON` instead.
 * @param opts.truncateSortAt 1-based index of a `sort` call, across the whole run, that should
 *                          truncate its `-o` target and THEN fail. Four `sort` calls per poll, in
 *                          order: `$aff`, `$unk`, `$listed`, and the `owed` commit.
 * @param opts.sortKeepsEmptyTarget make `sort -o` leave its target untouched when every input is
 *                          empty, as uutils `sort` 0.12 does.
 * @param opts.failCommAt   1-based index of a `comm` call that should fail (silently, exit 1) across
 *                          the whole run. Poll 1 calls `comm` three times in order: `-12` (carry),
 *                          `-13` (the 🔴 set), `-23` (the ✅ set).
 */
export async function runMonitor(polls, opts = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'aiwatch-monitor-'))
  try {
    mkdirSync(join(dir, 'bin'))
    mkdirSync(join(dir, 'polls'))
    // The script's own `mktemp` files land here rather than in the real TMPDIR, so (a) a SIGKILLed
    // run cannot leak them — the EXIT trap never runs — and (b) "a clean exit leaves no state
    // behind" becomes assertable.
    const scriptTmp = join(dir, opts.backslashTmp ? 'script\\tmp' : 'scripttmp')
    mkdirSync(scriptTmp)
    writeFileSync(join(dir, 'count'), '0')
    writeFileSync(join(dir, 'argv'), '')
    polls.forEach((entry, i) => {
      const at = join(dir, 'polls', String(i + 1))
      if (typeof entry === 'string') writeFileSync(at, entry)
      else if (entry && typeof entry.status === 'number' && typeof entry.body === 'string') {
        writeFileSync(at, entry.body)
        writeFileSync(`${at}.status`, String(entry.status))
        if (entry.rc !== undefined) writeFileSync(`${at}.rc`, String(entry.rc))
      } else if (entry !== null && entry !== undefined) {
        throw new TypeError(`poll ${i + 1}: expected a body string, httpStatus(...), or null — got ${JSON.stringify(entry)}`)
      }
    })
    if (opts.isolatedPath && (opts.truncateSortAt || opts.failCommAt || opts.sortKeepsEmptyTarget)) {
      throw new TypeError('isolatedPath cannot be combined with truncateSortAt/failCommAt/sortKeepsEmptyTarget')
    }
    if (opts.truncateSortAt && opts.sortKeepsEmptyTarget) {
      throw new TypeError('truncateSortAt cannot be combined with sortKeepsEmptyTarget')
    }
    if (!opts.isolatedPath || opts.isolatedPath.curl) {
      const curl = join(dir, 'bin', 'curl')
      writeFileSync(curl, CURL_STUB)
      chmodSync(curl, 0o755)
    }
    if (opts.isolatedPath) {
      for (const tool of TOOLBOX) {
        const found = spawnSync('sh', ['-c', `command -v ${tool}`], { encoding: 'utf8' })
        if (found.status !== 0) throw new Error(`isolatedPath: ${tool} not found on this machine`)
        symlinkSync(found.stdout.trim(), join(dir, 'bin', tool))
      }
    }
    // `failCommAt` shadows `comm` the same way `curl` is shadowed — the script calls both
    // unqualified and this dir is first on PATH. It is the only way to reach the `|| return 0` on
    // either `comm`, and those two branches decide whether a failure loses a debt or just skips a
    // poll. The stub exits SILENTLY so `expectQuiet` still means something.
    // `truncateSortAt` models a partial write: `sort -o` opens with O_TRUNC, so a failure PARTWAY
    // leaves the target empty AND reports non-zero. A clean failure is harmless; only this shape
    // can destroy state the script is committing.
    if (opts.truncateSortAt) {
      const sort = join(dir, 'bin', 'sort')
      writeFileSync(sort, `#!/bin/sh
c="$(dirname "$0")/../sortcount"
n=$(cat "$c" 2>/dev/null || echo 0)
n=$((n + 1))
printf '%s' "$n" > "$c"
if [ "$n" = "${opts.truncateSortAt}" ]; then
  prev=
  for a in "$@"; do [ "$prev" = "-o" ] && : > "$a"; prev=$a; done
  exit 1
fi
exec /usr/bin/sort "$@"
`)
      chmodSync(sort, 0o755)
    }
    if (opts.sortKeepsEmptyTarget) {
      const sort = join(dir, 'bin', 'sort')
      writeFileSync(sort, `#!/bin/sh
prev=
out=
for a in "$@"; do
  case "$prev" in -o) out=$a; prev=; continue ;; esac
  case "$a" in -*) prev=$a; continue ;; esac
  [ -s "$a" ] && exec /usr/bin/sort "$@"
  prev=
done
printf '%s\\n' "$out" >> "$(dirname "$0")/../sortskipped"
exit 0
`)
      chmodSync(sort, 0o755)
    }
    if (opts.failCommAt) {
      const comm = join(dir, 'bin', 'comm')
      writeFileSync(comm, `#!/bin/sh
c="$(dirname "$0")/../commcount"
n=$(cat "$c" 2>/dev/null || echo 0)
n=$((n + 1))
printf '%s' "$n" > "$c"
[ "$n" = "${opts.failCommAt}" ] && exit 1
exec /usr/bin/comm "$@"
`)
      chmodSync(comm, 0o755)
    }

    // Resolved here because an isolated PATH cannot find a shell by name.
    const shellBin = opts.shell && opts.isolatedPath
      ? spawnSync('sh', ['-c', `command -v ${opts.shell[0]}`], { encoding: 'utf8' }).stdout.trim()
      : opts.shell?.[0]
    const monitorArgv = opts.shell ? [shellBin, ...opts.shell.slice(1), MONITOR_SH] : [MONITOR_SH]
    const pidFile = join(dir, 'monitor.pid')
    // The monitor is the intermediate's child, so killing the intermediate orphans it.
    const spawnOptions = {
      env: {
        ...process.env,
        PATH: opts.isolatedPath ? join(dir, 'bin') : `${join(dir, 'bin')}:${process.env.PATH}`,
        TMPDIR: scriptTmp,
        // Fractional so a multi-poll case costs milliseconds, not seconds.
        AIWATCH_POLL_SECONDS: opts.pollSeconds ?? '0.02',
        AIWATCH_BASE: 'http://aiwatch-monitor-harness.invalid',
        REAP_AT: opts.reapState ? String(opts.reapState.atPoll) : '',
        // A HOSTILE ambient locale, so the script's own `export LC_ALL=C` is the thing deciding the
        // ordering rather than the runner's environment agreeing with it by luck. `LANG`, never
        // `LC_ALL` — the script's export must win, and that is exactly what is under test.
        // Honest limitation: on an image carrying only `C.UTF-8` this collates identically to `C`,
        // and the case-crossing test in plugin-monitor.test.mjs is then vacuous rather than red.
        LANG: 'en_US.UTF-8',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    }
    const child = opts.hostChain
      ? spawn(process.execPath, ['-e', HOST_JS, opts.hostChain.wrapper ?? '/bin/sh', pidFile, ...monitorArgv], spawnOptions)
      : opts.orphanAfter
        ? spawn('/bin/sh', ['-c', `"$@" & echo $! > "${pidFile}"; wait`, 'sh', ...monitorArgv], spawnOptions)
        : spawn(monitorArgv[0], monitorArgv.slice(1), spawnOptions)
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (d) => { stdout += d })
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (d) => { stderr += d })
    // `close` rather than `exit`: `exit` can fire before the pipes drain, and every #1238 assertion
    // is about ABSENCE — a dropped tail would turn a regression that emits a bogus ✅ into a pass.
    const closed = new Promise((resolve) => child.on('close', (code, signal) => resolve({ code, signal })))

    // Wait for the poll AFTER the last fixture to be requested. That request can only happen once
    // poll N's transition lines have been printed and flushed, so it is the completion signal —
    // no output-quiescence guessing.
    // A process that is already gone will never serve another poll, so stop waiting for it — that
    // turns either deadline into an immediate result both for a mid-run signal and for a crash.
    let dead = false
    closed.then(() => { dead = true })

    const count = () => Number(readFileSync(join(dir, 'count'), 'utf8') || 0)
    let seen = 0
    let deadline = Date.now() + STARTUP_DEADLINE_MS
    let pending = opts.midRunSignal ?? null
    let closeAt = opts.closeStdoutAfter ?? null
    let orphanAt = opts.orphanAfter ?? opts.hostChain?.killAfter ?? null
    let orphaned = false
    while (!dead && count() < polls.length + 1 && Date.now() < deadline) {
      if (count() > seen) {          // progress: from here on, silence is the monitor's, not the machine's
        seen = count()
        deadline = Date.now() + POLL_DEADLINE_MS
      }
      if (closeAt !== null && count() >= closeAt) {
        closeAt = null
        child.stdout.destroy()
      }
      if (pending && count() >= pending.afterPolls && stdout.split('\n').length > (pending.afterLines ?? 0)) {
        const { signal, delayMs } = pending
        pending = null
        if (delayMs) await sleep(delayMs)
        child.kill(signal)
      }
      if (orphanAt !== null && count() >= orphanAt) {
        orphanAt = null
        orphaned = true
        child.kill('SIGKILL')          // the intermediate shell; `closed` now waits on the MONITOR
      }
      await sleep(5)
    }
    const served = count()

    // An orphan still running is killed by pid.
    if (opts.orphanAfter && !dead) {
      try { process.kill(Number(readFileSync(pidFile, 'utf8')), 'SIGKILL') } catch { /* already gone */ }
    }
    // The monitor gets a grace period to end on its own once the host is gone.
    if (opts.hostChain && !dead) {
      child.kill('SIGKILL')
      await Promise.race([closed, sleep(1000)])
      // SIGTERM first: sh reports a SIGKILLed job on stderr (`Killed: 9`), which expectQuiet rejects.
      for (const signal of ['SIGTERM', 'SIGKILL']) {
        if (dead) break
        try { process.kill(Number(readFileSync(pidFile, 'utf8')), signal) } catch { /* already gone */ }
        await Promise.race([closed, sleep(500)])
      }
    }
    child.kill(opts.stopSignal ?? 'SIGKILL')
    const exit = await Promise.race([closed, sleep(400).then(() => null)])
    if (!exit) {
      child.kill('SIGKILL')
      await closed
    }
    return {
      stdout,
      stderr,
      lines: stdout.split('\n').filter((l) => l !== ''),
      polls: Math.max(0, served - 1),
      // The run ended on the deadline, not on the fixture list. Every assertion below is then
      // meaningless in the SAME direction — a monitor that never started emits no lines, which is
      // what most of these tests expect — so callers must check this before reading `lines`.
      timedOut: served < polls.length + 1,
      // false = the process was still alive a grace period after `stopSignal` and had to be
      // SIGKILLed. `exitCode`/`exitSignal` say HOW it went, which is what pins the trap's own codes.
      stoppedCleanly: exit !== null,
      // The intermediate shell was actually killed (false if the monitor ended before its first poll).
      orphaned,
      exitCode: exit?.code ?? null,
      exitSignal: exit?.signal ?? null,
      // Temp files the SCRIPT created and did not clean up. Non-empty after a signalled stop means
      // the EXIT trap did not run.
      leakedTempFiles: readdirSync(scriptTmp),
      sortSkippedWrites: opts.sortKeepsEmptyTarget
        ? readFileSync(join(dir, 'sortskipped'), { encoding: 'utf8', flag: 'a+' }).split('\n').filter((l) => l !== '').length
        : 0,
      // One entry per curl invocation, each the argv it received.
      requests: readFileSync(join(dir, 'argv'), 'utf8')
        .split('--\n')
        .filter((b) => b !== '')
        .map((b) => b.split('\n').filter((a) => a !== '')),
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}
