import { parseOverrideStart, readOverridesFreshResult, type DurationOverride } from './overrides'
import { formatDuration } from './utils'
import { SERVICES } from './services'

export const DURATION_AUDIT_KEY = 'diagnostic:duration-audit'
const TTL = 90 * 86_400
const BASE = 'https://aiwatch-worker.p2c2kbf.workers.dev'
type Row = Record<string, unknown>
type LocatedRow = { row: Row; service: string; surface: string; live: boolean }
type Outcome = { kind: 'healthy' | 'mismatch' | 'unknown'; details: string[] }
type State = { version: 1; day: string; warned: Record<string, string>; results: Record<string, Outcome> }
type Embed = { title: string; description: string; color: number }

function object(value: unknown): value is Row {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

/** Compare the served row, never a locally re-applied override. */
export function compareDurationRow(approval: DurationOverride, row: Row, live = false): Outcome {
  const start = typeof row.startedAt === 'string' ? row.startedAt : ''
  const pinned = approval.startedAt && approval.startedAt.slice(0, 7) === start.slice(0, 7)
    ? approval.startedAt : undefined
  if (!parseOverrideStart(start) || (row.startUnknown && !pinned)) {
    return { kind: 'unknown', details: ['missing or unknown incident start'] }
  }
  if (!parseOverrideStart(row.resolvedAt)) {
    return { kind: 'unknown', details: ['missing or invalid recovery timestamp'] }
  }
  const expectedStart = pinned ?? start
  const endMs = Date.parse(expectedStart) + approval.durationMin * 60_000
  if (!Number.isFinite(endMs) || Math.abs(endMs) > 8.64e15) return { kind: 'unknown', details: ['recovery timestamp out of range'] }
  const expectedEnd = new Date(endMs).toISOString()
  const details: string[] = []
  if (Date.parse(start) !== Date.parse(expectedStart)) details.push(`start: ${start} != ${expectedStart}`)
  if (Date.parse(String(row.resolvedAt)) !== Date.parse(expectedEnd)) details.push(`recovery: ${String(row.resolvedAt)} != ${expectedEnd}`)
  if (live) {
    const expected = formatDuration(new Date(expectedStart), new Date(endMs))
    if (row.duration !== expected) details.push(`duration: ${String(row.duration)} != ${expected}`)
    if (row.durationPinned !== true) details.push('durationPinned is not true')
  } else if (row.durationMin !== approval.durationMin) {
    details.push(`durationMin: ${String(row.durationMin)} != ${approval.durationMin}`)
  }
  return { kind: details.length ? 'mismatch' : 'healthy', details }
}

function rowsFromReport(value: unknown, period: string): { rows: LocatedRow[]; complete: boolean } {
  if (!object(value) || value.period !== period || !object(value.services)) throw new Error(`invalid report ${period}`)
  const rows: LocatedRow[] = []
  let complete = value.partial !== true || value.incidentListComplete === true
  for (const [id, svc] of Object.entries(value.services)) {
    if (!object(svc)) throw new Error(`invalid report service ${period}`)
    if (svc.incidentList !== undefined && !Array.isArray(svc.incidentList)) throw new Error(`invalid report rows ${period}`)
    const list = svc.incidentList ?? []
    if (!list.every((r: unknown) => object(r) && typeof r.id === 'string')) throw new Error(`invalid report row ${period}`)
    rows.push(...list.map((row: Row) => ({ row, service: SERVICES.find(s => s.id === id)?.name ?? id, surface: `${period} 월별 기록`, live: false })))
    if (typeof svc.incidents === 'number' && svc.incidents > list.length) complete = false
  }
  return { rows, complete }
}

function rowsFromLive(value: unknown): LocatedRow[] {
  if (!object(value) || !Array.isArray(value.services) || !value.services.length || value.stale === true) throw new Error('invalid or stale live response')
  const rows: LocatedRow[] = []
  for (const svc of value.services) {
    if (!object(svc) || !Array.isArray(svc.incidents)) throw new Error('invalid live service')
    for (const list of [svc.incidents, svc.incidentsBeyondFeed ?? []]) {
      if (!Array.isArray(list) || !list.every((r: unknown) => object(r) && typeof r.id === 'string')) throw new Error('invalid live rows')
      const service = SERVICES.find(s => s.id === svc.id)?.name ?? (typeof svc.name === 'string' ? svc.name : typeof svc.id === 'string' ? svc.id : '서비스 확인 불가')
      rows.push(...list.map((row: Row) => ({ row, service, surface: '현재 상태 목록', live: true })))
    }
  }
  return rows
}

function koreanTime(value: unknown): string {
  if (typeof value !== 'string' || !Number.isFinite(Date.parse(value))) return '확인 불가'
  return new Date(Date.parse(value) + 9 * 3_600_000).toISOString().replace('T', ' ').replace('.000Z', '').replace('Z', '') + ' KST'
}

function minuteLabel(value: unknown): string {
  return typeof value === 'number' && Number.isFinite(value) ? `${value.toLocaleString('ko-KR', { maximumFractionDigits: 20 })}분` : '확인 불가'
}

function displayDuration(value: unknown): string {
  return typeof value === 'string' ? value.replace(/(\d+)h/g, '$1시간').replace(/(\d+)m/g, '$1분') : '확인 불가'
}

function comparisonText(approval: DurationOverride, entry: LocatedRow): string {
  const { row, service, surface, live } = entry
  const start = approval.startedAt && approval.startedAt.slice(0, 7) === String(row.startedAt).slice(0, 7) ? approval.startedAt : String(row.startedAt)
  const end = new Date(Date.parse(start) + approval.durationMin * 60_000).toISOString()
  const expectedDisplay = displayDuration(formatDuration(new Date(start), new Date(end)))
  return [
    `**${service} · ${surface}**`,
    '장애 시간',
    `• 승인: ${minuteLabel(approval.durationMin)}${live ? ` (화면 표시: ${expectedDisplay})` : ''}`,
    `• 현재: ${live ? displayDuration(row.duration) : minuteLabel(row.durationMin)}`,
    '복구 시각 (한국 시간)',
    `• 승인: ${koreanTime(end)}`,
    `• 현재: ${koreanTime(row.resolvedAt)}`,
    ...(Date.parse(start) !== Date.parse(String(row.startedAt)) ? ['시작 시각 (한국 시간)', `• 승인: ${koreanTime(start)}`, `• 현재: ${koreanTime(row.startedAt)}`] : []),
    ...(live && row.durationPinned !== true ? ['보정 적용 표시: 승인 — 적용됨 / 현재 — 미적용'] : []),
  ].join('\n')
}

async function readPublicJson(path: string, request: typeof fetch, signal: AbortSignal): Promise<unknown> {
  const response = await request(`${BASE}${path}`, { method: 'GET', signal, redirect: 'manual', headers: { 'User-Agent': 'Mozilla/5.0 AIWatch-duration-audit' } })
  if (!response.ok || !response.body) throw new Error(`HTTP ${response.status}: ${path}`)
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > 4 * 1024 * 1024) throw new Error(`response too large: ${path}`)
      chunks.push(value)
    }
  } finally {
    await reader.cancel().catch(() => {})
  }
  const bytes = new Uint8Array(size)
  let offset = 0
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length }
  return JSON.parse(new TextDecoder().decode(bytes))
}

async function archivePeriods(kv: KVNamespace, current: string): Promise<string[]> {
  const periods = new Set([current])
  let cursor: string | undefined
  for (let page = 0; page < 4; page++) {
    const result = await kv.list({ prefix: 'archive:monthly:', limit: 1000, cursor })
    for (const key of result.keys) {
      const period = key.name.slice('archive:monthly:'.length)
      if (/^\d{4}-(0[1-9]|1[0-2])$/.test(period)) periods.add(period)
    }
    if (periods.size > 60) throw new Error('archive scan exceeds 60 months')
    if (result.list_complete) return [...periods].sort()
    if (!result.cursor || result.cursor === cursor) throw new Error('incomplete archive listing')
    cursor = result.cursor
  }
  throw new Error('archive listing exceeds four pages')
}

function failureReason(scope: string, err: unknown): string {
  return `${scope}: ${String(err)}`
}

function decodeState(raw: string | null): State {
  if (raw === null) return { version: 1, day: '', warned: {}, results: {} }
  const s: unknown = JSON.parse(raw)
  if (!object(s) || s.version !== 1 || typeof s.day !== 'string' || !object(s.warned) || !Object.values(s.warned).every(v => typeof v === 'string')) throw new Error('invalid diagnostic state')
  return { version: 1, day: s.day, warned: s.warned as Record<string, string>, results: {} }
}

export async function runDurationAudit(
  kv: KVNamespace,
  send: (embed: Embed) => Promise<boolean>,
  now: Date,
  request: typeof fetch = fetch,
): Promise<State | null> {
  try {
    const state = decodeState(await kv.get(DURATION_AUDIT_KEY))
    const day = now.toISOString().slice(0, 10)
    if (state.day === day) return state
    const approved = await readOverridesFreshResult(kv)
    if (approved.state !== 'ok') throw new Error(`approval list ${approved.state}`)
    const approvals = [...new Map(approved.list.map(o => [o.id, o])).values()]
    const approvedIds = new Set(approvals.map(o => o.id))
    const next: State = { version: 1, day, warned: {}, results: {} }
    let reportRows: LocatedRow[] = [], liveRows: LocatedRow[] = []
    let reportsKnown = true, liveKnown = true, detailsComplete = true
    const scanFailures: string[] = [], reportFailures: string[] = []
    const deadline = AbortSignal.timeout(20_000)
    if (approvals.length) {
      let periods: string[] = []
      try {
        periods = await archivePeriods(kv, day.slice(0, 7))
        if (now.getUTCDate() === 1 && now.getUTCHours() < 12) {
          const previous = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1)).toISOString().slice(0, 7)
          if (!periods.includes(previous)) periods.push(previous)
        }
        if (periods.length > 60) throw new Error('archive scan exceeds 60 months')
      } catch (err) { reportsKnown = false; periods = []; scanFailures.push(failureReason('archive listing', err)) }
      // Four requests at a time, at most 60 reports plus the live response per run.
      for (let start = 0; start < periods.length; start += 4) {
        await Promise.all(periods.slice(start, start + 4).map(async period => {
          try {
            const report = rowsFromReport(await readPublicJson(`/api/report?month=${period}&partial=1`, request, deadline), period)
            reportRows.push(...report.rows.filter(entry => approvedIds.has(String(entry.row.id))))
            detailsComplete &&= report.complete
          } catch (err) { reportsKnown = false; reportFailures.push(failureReason(`report ${period}`, err)) }
        }))
      }
      try { liveRows = rowsFromLive(await readPublicJson('/api/status/cached?series=0', request, deadline)) } catch (err) { liveKnown = false; scanFailures.push(failureReason('live', err)) }
    }
    let retry = false
    for (const approval of approvals) {
      const report = reportRows.filter(r => r.row.id === approval.id)
      const live = liveRows.filter(r => r.row.id === approval.id)
      const comparisons = [...report, ...live].map(entry => ({ ...compareDurationRow(approval, entry.row, entry.live), entry }))
      const problems = comparisons.filter(r => r.kind === 'mismatch').flatMap(r => r.details)
      if (!report.length && reportsKnown && detailsComplete) problems.push('approved incident absent from all available monthly reports')
      const unknown = !reportsKnown || !liveKnown || (!report.length && !detailsComplete) || comparisons.some(r => r.kind === 'unknown')
      const unknownReasons = [
        ...scanFailures,
        ...reportFailures.slice(0, 5),
        ...(reportFailures.length > 5 ? [`${reportFailures.length - 5} more report failures`] : []),
        ...(!report.length && !detailsComplete ? ['monthly report incident list incomplete'] : []),
        ...comparisons.filter(r => r.kind === 'unknown').flatMap(r => r.details.map(d => `${r.entry.surface}: ${d}`)),
      ]
      const result: Outcome = { kind: problems.length ? 'mismatch' : unknown ? 'unknown' : 'healthy', details: problems.length ? problems : unknown ? unknownReasons : [] }
      next.results[approval.id] = result
      const fingerprint = JSON.stringify([approval.durationMin, approval.startedAt ?? null])
      if (result.kind === 'healthy') continue
      if (result.kind === 'unknown') {
        if (state.warned[approval.id]) next.warned[approval.id] = state.warned[approval.id]
        continue
      }
      if (state.warned[approval.id] === fingerprint) { next.warned[approval.id] = fingerprint; continue }
      const mismatches = comparisons.filter(r => r.kind === 'mismatch')
      const services = [...new Set([...report, ...live].map(r => r.service))].join(', ') || '서비스 확인 불가'
      const sections = mismatches.map(r => comparisonText(approval, r.entry))
      if (!report.length && reportsKnown && detailsComplete) sections.push(`**월별 기록에서 사건을 찾을 수 없습니다.**\n• 승인된 장애 시간: ${minuteLabel(approval.durationMin)}\n• 현재: 확인한 모든 월별 기록에 사건 없음`)
      const sent = await send({
        title: `🧾 ${services} — 보정 기록 불일치`.slice(0, 256),
        description: `사건 ID: \`${approval.id}\`\n\n${sections.join('\n\n')}`.slice(0, 3900),
        color: 0xf39c12,
      }).catch(() => false)
      if (sent) next.warned[approval.id] = fingerprint
      else retry = true
    }
    if (retry) next.day = ''
    await kv.put(DURATION_AUDIT_KEY, JSON.stringify(next), { expirationTtl: TTL })
    console.log('[duration-audit]', JSON.stringify(next.results))
    return next
  } catch (err) {
    console.error('[duration-audit] unverifiable:', err instanceof Error ? err.message : err)
    return null
  }
}
