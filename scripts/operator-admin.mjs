// Shared by the operator CLIs for the whole-list admin endpoints (suppress-incident.mjs,
// duration-override.mjs). Both endpoints read-modify-write one KV value, and KV is eventually
// consistent, so a 200 does not prove the entry survived a concurrent write (#1740).

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const WORKER_URL = process.env.WORKER_URL ?? 'https://aiwatch-worker.p2c2kbf.workers.dev'
export const CONFIRM_WAIT_MS = Number(process.env.OPERATOR_CONFIRM_WAIT_MS || 130_000)
const CONFIRM_ATTEMPTS = 3

export async function adminRequest(path, adminKey, method, body) {
  const res = await fetch(`${WORKER_URL}${path}`, {
    method,
    headers: {
      'X-Admin-Key': adminKey,
      'Content-Type': 'application/json',
      // Browser-like UA — workers.dev routes reject the default fetch UA with Cloudflare error 1010.
      'User-Agent': 'Mozilla/5.0 AIWatch-AdminCLI',
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  })
  const text = await res.text()
  let json
  try { json = JSON.parse(text) } catch { /* e.g. Cloudflare error 1010 HTML page */ }
  return { status: res.status, ok: res.ok, json, text }
}

export async function reportRequest(month) {
  const res = await fetch(`${WORKER_URL}/api/report?month=${month}`, { headers: { 'User-Agent': 'Mozilla/5.0 AIWatch-AdminCLI' } })
  if (!res.ok) return null
  try { return await res.json() } catch { return null }
}

// Re-sends the same mutation until the endpoint answers `changed: false`, i.e. the list it read
// already holds the requested state.
export async function confirmMutation({ send, sleep, waitMs = CONFIRM_WAIT_MS, attempts = CONFIRM_ATTEMPTS, log = () => {} }) {
  let resends = 0
  for (let i = 1; i <= attempts; i++) {
    await sleep(waitMs)
    const res = await send()
    if (!res.ok) return { confirmed: false, resends, last: res }
    if (res.json?.changed === false) {
      log(`check ${i}/${attempts}: confirmed`)
      return { confirmed: true, resends, last: res }
    }
    resends++
    log(`check ${i}/${attempts}: the list did not hold this change; sent again`)
  }
  return { confirmed: false, resends, last: null }
}

export function printResponse(res, started, hint400) {
  console.log(`HTTP ${res.status}  (${Date.now() - started}ms)`)
  console.log(res.json ? JSON.stringify(res.json, null, 2) : res.text)
  if (res.status === 400 && hint400) console.error(`\nHint: 400 — ${hint400}`)
  else if (res.status === 401) console.error('\nHint: 401 means the secret is missing or wrong. Re-check ADMIN_API_KEY.')
  else if (res.status === 502) console.error('\nHint: 502 — KV read/write failed. Check Worker logs.')
}

// Parse --flag value pairs (strict, like admin-analyze.mjs).
/** #2162 — the POST body for `duration-override add`, or the usage error. */
export function durationOverrideAddBody(flags) {
  if (!/^\d+(\.\d+)?$/.test(flags.minutes ?? '')) return { error: `--minutes must be a finite number >= 0 (got: ${flags.minutes ?? '(none)'})` }
  const evidence = flags.evidence?.trim()
  if (!evidence) return { error: '--evidence is required: quote the provider\'s own record (or its URL) that the pinned value rests on' }
  const body = { action: 'add', id: flags.id, durationMin: Number(flags.minutes) }
  if (flags['started-at'] !== undefined) body.startedAt = flags['started-at']
  body.reason = flags.reason ? `${flags.reason} | evidence: ${evidence}` : `evidence: ${evidence}`
  if (flags['provider-shows'] === undefined) return { body, providerShowsMin: null }
  const providerShowsMin = parseDurationText(flags['provider-shows'])
  if (providerShowsMin === null) return { error: `--provider-shows must be a duration such as "21h 9m", "23m" or "1d 2h" (got: ${flags['provider-shows']})` }
  body.reason += ` | provider shows: ${fmtMin(providerShowsMin)}`
  return { body, providerShowsMin }
}

/** Minutes in a duration written as the status pages show it ("21h 9m", "23m", "1d 2h"), or null. */
export function parseDurationText(text) {
  const m = /^\s*(?:(\d+)\s*d)?\s*(?:(\d+)\s*h)?\s*(?:(\d+)\s*m(?:in)?)?\s*$/i.exec(String(text ?? ''))
  if (!m || (m[1] === undefined && m[2] === undefined && m[3] === undefined)) return null
  return Number(m[1] ?? 0) * 1440 + Number(m[2] ?? 0) * 60 + Number(m[3] ?? 0)
}

/** The UTC months `/api/admin/duration-override` searches, newest first. */
export function recentMonths(now, count = 3) {
  const months = []
  for (let i = 0; i < count; i++) {
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i, 1))
    months.push(d.toISOString().slice(0, 7))
  }
  return months
}

/** The incident row with this id in `/api/report` payloads keyed by month, or null. */
export function findReportRow(reportsByMonth, id) {
  for (const [month, report] of Object.entries(reportsByMonth)) {
    for (const [svcId, svc] of Object.entries(report?.services ?? {})) {
      const row = (svc?.incidentList ?? []).find((r) => r?.id === id)
      if (row) return { month, svcId, row }
    }
  }
  return null
}

function fmtMin(min) {
  if (typeof min !== 'number' || !Number.isFinite(min)) return '?'
  const total = Math.round(min)
  const h = Math.floor(total / 60)
  const m = total - h * 60
  return h > 0 ? `${h}h ${m}m` : `${m}m`
}

/** Lines that put the served value beside the value about to be pinned. */
export function overrideComparisonLines({ found, alreadyOverridden, body, months, readMonths, providerShowsMin = null }) {
  const lines = []
  if (!found) {
    const unread = months.filter((m) => !readMonths.includes(m))
    lines.push(`Served now: no incident ${body.id} in /api/report for ${readMonths.join(', ') || '(no month read)'}${unread.length ? `; could not read ${unread.join(', ')}` : ''}`)
  } else {
    const { month, svcId, row } = found
    lines.push(`Served now: ${svcId} ${month}  ${row.startedAt} → ${row.resolvedAt ?? '(open)'}  ${fmtMin(row.durationMin)}`)
  }
  if (alreadyOverridden) lines.push(`The override list already holds ${body.id}; this add replaces it.`)
  lines.push(`Sending: ${fmtMin(body.durationMin)}${body.startedAt ? `, --started-at ${body.startedAt} (applied only when it is in the same UTC month as the incident's stored start)` : ''}`)
  lines.push(`Stored reason: ${body.reason}`)
  if (providerShowsMin === null) {
    lines.push('Not written. Open the provider\'s status page for this incident and re-run with --provider-shows "<the duration that page displays>".')
  } else if (providerShowsMin !== Math.round(body.durationMin)) {
    lines.push(`The provider displays ${fmtMin(providerShowsMin)}; this pins ${fmtMin(body.durationMin)}.`)
  }
  return lines
}

export function parseFlagPairs(rest) {
  if (rest.length % 2 !== 0) return { error: `Flag args must come in --flag value pairs (got ${rest.length} tokens): ${rest.join(' ')}` }
  const flags = {}
  for (let i = 0; i < rest.length; i += 2) {
    const key = rest[i]?.replace(/^--/, '')
    if (!key) return { error: `Flag parse error near: ${rest.slice(i).join(' ')}` }
    flags[key] = rest[i + 1]
  }
  return { flags }
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return err.code === 'EPERM'
  }
}

// One run per endpoint at a time on this machine: runs serialised this way each confirm before the
// next one reads the list. The lock appears with its pid already in it (link of a complete file), so
// a reader never sees it empty. A lock whose process is gone is reported, never taken over.
export async function acquireLock(lockPath, { sleep, log = () => {}, pollMs = 1_000 }) {
  const mine = String(process.pid)
  const tmp = `${lockPath}.${mine}`
  fs.writeFileSync(tmp, mine)
  let announced = false
  try {
    for (;;) {
      try {
        fs.linkSync(tmp, lockPath)
        return {
          release: () => {
            try {
              if (fs.readFileSync(lockPath, 'utf8') === mine) fs.rmSync(lockPath)
            } catch { /* already gone */ }
          },
        }
      } catch (err) {
        if (err.code !== 'EEXIST') throw err
      }
      let holder
      try {
        holder = fs.readFileSync(lockPath, 'utf8')
      } catch (err) {
        if (err.code === 'ENOENT') continue
        throw err
      }
      if (!pidAlive(Number(holder))) return { staleHolder: holder }
      if (!announced) log(`Waiting for another run of this command to finish (pid ${holder}, lock ${lockPath})...`)
      announced = true
      await sleep(pollMs)
    }
  } finally {
    fs.rmSync(tmp, { force: true })
  }
}

// Runs the POST, then the confirm loop unless `--confirm off`. Returns the process exit code.
export async function runMutation(apiPath, adminKey, body, confirm, hint400) {
  const lockPath = path.join(os.tmpdir(), `aiwatch-admin${apiPath.replace(/\//g, '-')}.lock`)
  const got = await acquireLock(lockPath, {
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    log: (line) => console.log(line),
  })
  if (!got.release) {
    console.error(`${lockPath} names pid ${got.staleHolder}, which is not running. If no other run of this command is in progress, delete that file and run the command again.`)
    return 2
  }
  const onSignal = (sig) => {
    got.release()
    process.exit(sig === 'SIGINT' ? 130 : 143)
  }
  process.once('SIGINT', onSignal)
  process.once('SIGTERM', onSignal)
  try {
    return await runLockedMutation(apiPath, adminKey, body, confirm, hint400)
  } finally {
    process.off('SIGINT', onSignal)
    process.off('SIGTERM', onSignal)
    got.release()
  }
}

async function runLockedMutation(path, adminKey, body, confirm, hint400) {
  const started = Date.now()
  let res
  try {
    res = await adminRequest(path, adminKey, 'POST', body)
  } catch (err) {
    console.error(`Network error: ${err instanceof Error ? err.message : err}`)
    return 1
  }
  printResponse(res, started, hint400)
  if (!res.ok) return 1
  if (confirm === 'off') return 0

  console.log(`\nConfirming: re-sending the same request every ${CONFIRM_WAIT_MS / 1000}s until the list already holds it (up to ${CONFIRM_ATTEMPTS} checks)...`)
  let result
  try {
    result = await confirmMutation({
      send: () => adminRequest(path, adminKey, 'POST', body),
      sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
      log: (line) => console.log(line),
    })
  } catch (err) {
    console.error(`\nNOT CONFIRMED: a confirm request failed (${err instanceof Error ? err.message : err}). Run \`list\` and re-run the same command.`)
    return 1
  }
  if (result.confirmed) return 0
  if (result.last) {
    printResponse(result.last, started, hint400)
    console.error(`\nNOT CONFIRMED: a confirm request failed (HTTP ${result.last.status}). Run \`list\` and re-run the same command.`)
    return 1
  }
  console.error(`\nNOT CONFIRMED: the list still did not hold this change after ${CONFIRM_ATTEMPTS} checks. Run \`list\` and re-run the same command.`)
  return 1
}
