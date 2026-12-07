// Weekly Briefing — Discord summary every Sunday UTC 00:00 (KST 09:00)
// Combines changelog RSS detection + incident summary + stability trends

import type { ChangelogEntry, StaleSourceInfo } from './changelog'
import { formatChangelogSection, formatStaleSourcesWarning } from './changelog'
import type { MonthlyIncidentEntry } from './monthly-archive'
import type { AiUsageTrend } from './ai-analysis'
import { formatAiUsageTrendLine } from './ai-analysis'
import type { BadgeRepoDiscoveryDiff } from './badge-repo-discovery'
import { formatBadgeRepoDiscoverySection } from './badge-repo-discovery'
import type { ServiceStatus } from './types'
import type { AccuracyStats } from './incident-history'
import type { SnapshotCoverage } from './prediction-snapshot'
import type { ProbeDailyData, ProbeFailureCounts } from './probe-archival'
import type { DegradationMonthly } from './monthly-archive'
import type { CspViolationCounts } from './csp-violation'
import { formatCspViolationLine } from './csp-violation'
import { VITAL_NAMES, formatVitalValue, vitalsEmoji, vitalsGrade, type VitalName, type VitalsHistoryRow } from './vitals'
import { formatAccuracyLine, formatDegradationSection, formatResponseTimeSection, formatSnapshotCoverageLine, formatUptimeBestWorst } from './daily-summary'

export interface WeeklyIncidentSummary {
  serviceId: string
  serviceName: string
  count: number
  totalDurationMin: number
}

export interface WeeklyStabilityChange {
  serviceId: string
  serviceName: string
  prevUptime: number
  currUptime: number
}

export interface WeeklySecuritySummary {
  hnCount: number
  osvCount: number
  nvdCount: number // #949 — first-party product CVEs
  highlights: string[] // top security alert titles (max 5)
}

/** #917 — operator-authored strategy status, mirroring the active initiative page's `Status` +
 *  `Next action`. Lives in the `strategy:brief` KV key (the worker cannot read the memory bundle
 *  the initiative page lives in). Deliberately carries NO metrics: the growth counters already ship
 *  in the daily summary (#986); this is the judgment layer above them, which moves on the ~monthly
 *  cadence the weekly briefing matches. */
export interface StrategyBrief {
  status: string
  nextAction: string
  updatedAt: string // ISO date the operator last set it (YYYY-MM-DD)
}

/** A brief older than this (relative to the briefing's week-end) renders a refresh nudge instead of
 *  reading as current — the initiative-thread cadence is ~30d, so a note that hasn't moved in a
 *  month is likely stale, not stable. */
export const STRATEGY_STALE_DAYS = 30

/** Tolerant parse of the `strategy:brief` KV value. Returns null on any missing/empty/non-string
 *  required field so a malformed write omits the section rather than throwing the whole briefing. */
export function parseStrategyBrief(raw: string): StrategyBrief | null {
  let obj: unknown
  try {
    obj = JSON.parse(raw)
  } catch {
    return null
  }
  if (!obj || typeof obj !== 'object') return null
  const o = obj as Record<string, unknown>
  const { status, nextAction, updatedAt } = o
  if (typeof status !== 'string' || typeof nextAction !== 'string' || typeof updatedAt !== 'string') return null
  if (!status.trim() || !nextAction.trim() || !updatedAt.trim()) return null
  return { status: status.trim(), nextAction: nextAction.trim(), updatedAt: updatedAt.trim() }
}

/** True when the brief is older than `horizonDays` relative to `refDateISO` (the briefing's
 *  week-end). An unparseable date counts as stale — fail toward surfacing the nudge rather than
 *  silently presenting a possibly-frozen note as current (#733 principle). */
export function isStrategyBriefStale(updatedAt: string, refDateISO: string, horizonDays = STRATEGY_STALE_DAYS): boolean {
  const updated = Date.parse(updatedAt)
  const ref = Date.parse(refDateISO)
  if (Number.isNaN(updated) || Number.isNaN(ref)) return true
  return (ref - updated) / 86_400_000 > horizonDays
}

export interface WeeklyBriefingData {
  weekStart: string // ISO date, first day of the window
  weekEnd: string   // ISO date, last day of the window
  changelog: ChangelogEntry[]
  incidents: WeeklyIncidentSummary[]
  stabilityChanges: WeeklyStabilityChange[]
  /** #733 — false when the comparison inputs were unavailable (services:latest unreadable, or no
   *  prev-week history baseline). Distinguishes "data couldn't be compared" from a genuinely calm
   *  week so the section never silently reads as "No significant changes." Defaults to available. */
  stabilityDataAvailable?: boolean
  security?: WeeklySecuritySummary
  /** Per-source last-fetch staleness — surfaces silent collection gaps (#274) */
  staleSources?: StaleSourceInfo[]
  /** #995 — 7-day AI-analysis usage roll-up (Gemma/Sonnet/timedOut/failed), from the retained
   *  `ai:usage:{date}` keys. Absent/null → the section is omitted (no analyses that week). */
  aiUsageTrend?: AiUsageTrend | null
  /** #917 — operator-authored strategy status from the `strategy:brief` KV key. Absent/null → the
   *  section is omitted; stale (>STRATEGY_STALE_DAYS) → rendered with a refresh nudge. */
  strategyBrief?: StrategyBrief | null
  /** #917 — true when the `strategy:brief` key WAS set but `parseStrategyBrief` rejected it (bad
   *  JSON / missing field). Surfaces a fix nudge instead of a silent omission — a present-but-broken
   *  write is operator error worth showing, distinct from an unset key. Ignored when strategyBrief
   *  is non-null. */
  strategyBriefMalformed?: boolean
  /** #1158 — GitHub repo discovery for badge embeds (Code Search, weekly sweep). Absent/null → the
   *  section is omitted (token not configured, search failed, or nothing new this week). */
  badgeRepoDiscovery?: BadgeRepoDiscoveryDiff | null
  /** The Ops section. `null` on a field = its source could not be read; the section says so. */
  ops?: WeeklyOpsData
}

export interface WeeklyVitals { count: number; days: number; p75: Partial<Record<VitalName, number>> }

export interface WeeklyOpsData {
  services: ServiceStatus[] | null
  accuracy: AccuracyStats | null
  snapshotCoverage: SnapshotCoverage | null
  responseTime: { data: ProbeDailyData; days: number } | null
  degradation: { counts: Record<string, number>; noStatus: Record<string, number> } | null
  vitals: WeeklyVitals | null
  csp: CspViolationCounts | null
}

/** Merge per-day `probe:daily` values: percentiles averaged over the days a service has, counts summed.
 *  `days` counts the days that were readable. */
export function mergeProbeDaily(rows: Array<ProbeDailyData | null>): { data: ProbeDailyData; days: number } | null {
  const present = rows.filter((r): r is ProbeDailyData => r != null)
  if (present.length === 0) return null
  const acc: Record<string, ProbeDailyData[string][]> = {}
  for (const row of present) for (const [id, stat] of Object.entries(row)) (acc[id] ??= []).push(stat)
  const mean = (xs: number[]) => Math.round(xs.reduce((a, b) => a + b, 0) / xs.length)
  const data: ProbeDailyData = {}
  for (const [id, stats] of Object.entries(acc)) {
    const withFailures = stats.filter((s) => s.failures)
    const failures = withFailures.length
      ? withFailures.reduce<ProbeFailureCounts>((f, s) => ({ timeout: f.timeout + (s.failures!.timeout ?? 0), http5xx: f.http5xx + (s.failures!.http5xx ?? 0), http429: f.http429 + (s.failures!.http429 ?? 0) }), { timeout: 0, http5xx: 0, http429: 0 })
      : undefined
    data[id] = {
      p50: mean(stats.map((s) => s.p50)),
      p75: mean(stats.map((s) => s.p75)),
      p95: mean(stats.map((s) => s.p95)),
      min: Math.min(...stats.map((s) => s.min)),
      max: Math.max(...stats.map((s) => s.max)),
      count: stats.reduce((a, s) => a + s.count, 0),
      spikes: stats.reduce((a, s) => a + s.spikes, 0),
      ...(failures ? { failures } : {}),
    }
  }
  return { data, days: present.length }
}

/** Degradations counted in [weekStart, weekEnd] (UTC dates), from the monthly accumulators' events. */
export function weeklyDegradation(
  monthlies: DegradationMonthly[],
  weekStart: string,
  weekEnd: string,
): { counts: Record<string, number>; noStatus: Record<string, number> } {
  const counts: Record<string, number> = {}
  const noStatus: Record<string, number> = {}
  for (const m of monthlies) {
    for (const e of m.events ?? []) {
      const day = e.at.slice(0, 10)
      if (day < weekStart || day > weekEnd) continue
      counts[e.svcId] = (counts[e.svcId] ?? 0) + 1
      if (e.noStatus) noStatus[e.svcId] = (noStatus[e.svcId] ?? 0) + 1
    }
  }
  return { counts, noStatus }
}

/** Samples behind one day's p75 of a metric. A row without `n` stored 0 for a metric with no samples,
 *  so there a 0 counts as none and the day's beacon count stands in for the metric's samples. */
export function vitalsSamples(row: VitalsHistoryRow, name: VitalName): number {
  if (row.n) return row.n[name] ?? 0
  return (row.p75[name] ?? 0) > 0 ? row.count : 0
}

/** `vitals:history:{date}` rows → per metric, the sample-weighted mean of the daily p75s. null when no day had samples. */
export function summarizeWeeklyVitals(rows: Array<VitalsHistoryRow | null>): WeeklyVitals | null {
  const present = rows.filter((r): r is VitalsHistoryRow => r != null && r.count > 0)
  if (present.length === 0) return null
  const count = present.reduce((a, r) => a + r.count, 0)
  const p75: Partial<Record<VitalName, number>> = {}
  for (const name of VITAL_NAMES) {
    const weights = present.map((r) => vitalsSamples(r, name))
    const total = weights.reduce((a, w) => a + w, 0)
    if (total > 0) p75[name] = Math.round(present.reduce((a, r, i) => a + (r.p75[name] ?? 0) * weights[i], 0) / total)
  }
  return { count, days: present.length, p75 }
}

export function formatWeeklyVitalsLine(v: WeeklyVitals): string {
  const cells = VITAL_NAMES.filter((n) => v.p75[n] != null).map((n) => `${n} ${formatVitalValue(n, v.p75[n]!)} ${vitalsEmoji(vitalsGrade(n, v.p75[n]!))}`)
  return `\n📊 **Web Vitals** (7d, n=${v.count} over ${v.days}d, daily p75 averaged)\n   ${cells.join(' · ')}`
}

const unreadable = (label: string, window: string | null = '7d') => `\n${label}${window ? ` (${window})` : ''}: unreadable`

export function formatWeeklyOpsSection(ops: WeeklyOpsData): string {
  const lines: string[] = ['\n🔧 **Ops**']
  const services = ops.services ?? []
  const nameMap = new Map(services.map((s) => [s.id, s.name]))
  lines.push(ops.services ? formatUptimeBestWorst(ops.services) || '\n📈 **Uptime** (30d): fewer than 3 services publish an uptime' : unreadable('📈 **Uptime**', '30d'))
  lines.push(ops.responseTime
    ? formatResponseTimeSection(ops.responseTime.data, nameMap, ops.responseTime.days < 7 ? `${ops.responseTime.days}d` : '7d') || '\n⚡ **API Response Time** (7d): fewer than 3 probed services'
    : unreadable('⚡ **API Response Time**'))
  lines.push(ops.degradation
    ? formatDegradationSection(ops.degradation.counts, ops.degradation.noStatus, services, '7d') || '\n📈 **RTT Degradations** (7d): none'
    : unreadable('📈 **RTT Degradations**'))
  lines.push(!ops.vitals ? unreadable('📊 **Web Vitals**') : ops.vitals.count > 0 ? formatWeeklyVitalsLine(ops.vitals) : '\n📊 **Web Vitals** (7d): no samples')
  lines.push(ops.csp ? `\n${formatCspViolationLine(ops.csp, '7d')}` : unreadable('🛡️ **CSP Violations**'))
  if (ops.accuracy) {
    lines.push(formatAccuracyLine(ops.accuracy))
    lines.push(formatSnapshotCoverageLine(ops.snapshotCoverage, '7d'))
  } else {
    lines.push(unreadable('🎯 **AI Recovery Prediction Accuracy**', null))
  }
  return lines.filter(Boolean).join('\n')
}

/**
 * Filter accumulated changelog entries to the given week window (weekStart 00:00Z – weekEnd 23:59:59Z).
 * changelog:entries KV keeps the last 50 entries over 14 days; without this filter
 * the briefing would include entries from before the current week.
 */
export function filterChangelogToWeek(entries: ChangelogEntry[], weekStart: string, weekEnd: string): ChangelogEntry[] {
  const startMs = new Date(weekStart).getTime()
  const endMs = new Date(weekEnd + 'T23:59:59Z').getTime()
  return entries.filter((e) => {
    if (!e.date) return false
    const ts = new Date(e.date).getTime()
    return !isNaN(ts) && ts >= startMs && ts <= endMs
  })
}

/**
 * Flatten incidents:monthly:YYYY-MM KV value into the flat array expected by
 * buildIncidentSummary. The KV format is { services: { [svcId]: { incidents: [] } } }
 * — incidents are nested per service, not at the root level.
 */
export function parseMonthlyIncidents(
  raw: unknown,
  serviceNames: Record<string, string>,
): Parameters<typeof buildIncidentSummary>[0] {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    console.warn('[weekly-briefing] parseMonthlyIncidents: unexpected root type', typeof raw)
    return []
  }
  const services = (raw as Record<string, unknown>).services
  if (services !== undefined && (typeof services !== 'object' || Array.isArray(services) || services === null)) {
    console.warn('[weekly-briefing] parseMonthlyIncidents: services is not an object', typeof services)
    return []
  }
  const out: Parameters<typeof buildIncidentSummary>[0] = []
  for (const [svcId, svcData] of Object.entries((services ?? {}) as Record<string, { incidents?: MonthlyIncidentEntry[] }>)) {
    for (const inc of (svcData.incidents ?? [])) {
      if (!inc.id || !inc.startedAt || !inc.title) {
        console.warn(`[weekly-briefing] parseMonthlyIncidents: skipping ${svcId} incident with missing required fields`, { id: inc.id, startedAt: inc.startedAt })
        continue
      }
      const dm = inc.durationMin ?? 0
      const h = Math.floor(dm / 60), m = dm % 60
      const duration = dm > 0 ? (h > 0 && m > 0 ? `${h}h ${m}m` : h > 0 ? `${h}h` : `${m}m`) : null
      out.push({ id: inc.id, serviceId: svcId, serviceName: serviceNames[svcId] ?? svcId, title: inc.title, startedAt: inc.startedAt, duration })
    }
  }
  return out
}

/**
 * The briefing window for a run at `date`: the 7 complete UTC days before `date`'s day. The run is
 * Sunday 00:00–00:04, so a calendar Mon–Sun week would stop at 00:04 and no later run would read the
 * rest of that Sunday; two consecutive runs' windows are contiguous instead.
 */
export function getBriefingWindow(date: Date): { start: string; end: string } {
  const day = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate())
  const iso = (offsetDays: number) => new Date(day + offsetDays * 86_400_000).toISOString().split('T')[0]
  return { start: iso(-7), end: iso(-1) }
}

/** The days of the window before `weekStart`'s, most recent first. */
export function previousWindowDates(weekStart: string): string[] {
  const { start, end } = getBriefingWindow(new Date(`${weekStart}T00:00:00Z`))
  return weekDateStrings(start, end).reverse()
}

/**
 * #995 — enumerate every `YYYY-MM-DD` from `weekStart`..`weekEnd` INCLUSIVE (used to read the week's
 * `ai:usage:{date}` keys for the trend line). Pure + UTC-only (no DST/local drift). Returns `[]` when
 * the range is inverted, so a bad range yields an empty (omitted) trend rather than a hang.
 */
export function weekDateStrings(weekStart: string, weekEnd: string): string[] {
  const dates: string[] = []
  const end = new Date(`${weekEnd}T00:00:00Z`)
  for (let d = new Date(`${weekStart}T00:00:00Z`); d <= end; d.setUTCDate(d.getUTCDate() + 1)) {
    dates.push(d.toISOString().split('T')[0])
  }
  return dates
}

function formatDateRange(start: string, end: string): string {
  const s = new Date(start)
  const e = new Date(end)
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
  return `${months[s.getUTCMonth()]} ${s.getUTCDate()} – ${months[e.getUTCMonth()]} ${e.getUTCDate()}`
}

/**
 * Build incident summary from incidents:monthly KV data.
 * Filters to incidents that started within the week range.
 */
export function buildIncidentSummary(
  monthlyIncidents: Array<{ id: string; serviceId: string; serviceName: string; title: string; startedAt: string; duration: string | null }>,
  weekStart: string,
  weekEnd: string,
): WeeklyIncidentSummary[] {
  const startMs = new Date(weekStart).getTime()
  const endMs = new Date(weekEnd + 'T23:59:59Z').getTime()

  const byService = new Map<string, { name: string; count: number; totalMin: number }>()
  for (const inc of monthlyIncidents) {
    const ts = new Date(inc.startedAt).getTime()
    if (ts < startMs || ts > endMs) continue
    const entry = byService.get(inc.serviceId) ?? { name: inc.serviceName, count: 0, totalMin: 0 }
    entry.count++
    if (inc.duration) {
      const match = inc.duration.match(/(?:(\d+)h\s*)?(?:(\d+)m)?/)
      if (match && (match[1] || match[2])) entry.totalMin += (parseInt(match[1] ?? '0') * 60) + parseInt(match[2] ?? '0')
    }
    byService.set(inc.serviceId, entry)
  }

  return Array.from(byService.entries())
    .map(([id, v]) => ({ serviceId: id, serviceName: v.name, count: v.count, totalDurationMin: v.totalMin }))
    .sort((a, b) => b.count - a.count)
}

/**
 * Build stability changes from daily uptime counters.
 * Compares this week's uptime vs previous week.
 */
export interface WeeklyUptimeCounter {
  ok: number
  total: number
  // #733 — most-recent non-null status-page rolling-30d uptime snapshot in the week window.
  officialUptime?: number | null
}

/** One service's row in a `history:{date}` value, as far as the Stability Trend reads it. */
export interface HistoryUptimeRow {
  ok: number
  total: number
  officialUptime?: number | null
  officialUptimeWindowDays?: number | null
}

/** #733 — the live "this week" figure per service; `null` excludes it from the comparison. */
export function liveStabilityUptime(
  live: Pick<ServiceStatus, 'id' | 'uptime30d' | 'incidentSourceStale' | 'uptimeWindowDays'>[],
): Record<string, number | null> {
  const out: Record<string, number | null> = {}
  for (const s of live) {
    const unreliable = s.uptime30d == null || !!s.incidentSourceStale || s.uptimeWindowDays != null
    out[s.id] = unreliable ? null : s.uptime30d!
  }
  return out
}

/** #733 — the previous week's counters from `history:{date}` rows given most-recent day first. */
export function accumulatePrevWeekCounters(rows: Record<string, HistoryUptimeRow>[]): Record<string, WeeklyUptimeCounter> {
  const out: Record<string, WeeklyUptimeCounter> = {}
  for (const row of rows) {
    for (const [svcId, counts] of Object.entries(row)) {
      const c = out[svcId] ?? { ok: 0, total: 0, officialUptime: null }
      c.ok += counts.ok; c.total += counts.total
      if (c.officialUptime == null && counts.officialUptime != null && counts.officialUptimeWindowDays == null) {
        c.officialUptime = counts.officialUptime
      }
      out[svcId] = c
    }
  }
  return out
}

/**
 * #733 — Weekly stability = change in OFFICIAL status-page uptime (rolling-30d), NOT the AIWatch
 * ok/total served-status counter (which is noise for incident-only / probeless / sticky-degraded
 * services — Bedrock logged 0–5% on flap days, ElevenLabs 72% vs an official 99%).
 *
 * `currentUptime` is the LIVE `uptime30d` per service read from `services:latest` (`null` = excluded,
 * see `liveStabilityUptime`). Using the live value as "this week" — rather than a historical snapshot — is what reliably
 * excludes a service like Bedrock whose past `officialUptime` snapshots were intermittently non-null
 * (a pre-#713 estimate residue) even though it currently publishes no uptime. `prevWeek` supplies the
 * ~7-day-ago official snapshot. A service is reported only when BOTH figures exist and differ > 0.5%.
 */
export function buildStabilityChanges(
  currentUptime: Record<string, number | null>,
  prevWeek: Record<string, WeeklyUptimeCounter>,
  serviceNames: Record<string, string>,
): WeeklyStabilityChange[] {
  const changes: WeeklyStabilityChange[] = []
  for (const [id, currUptime] of Object.entries(currentUptime)) {
    if (currUptime == null) continue
    const prevUptime = prevWeek[id]?.officialUptime
    if (prevUptime == null) continue
    const diff = currUptime - prevUptime
    // Only report changes > 0.5% (a meaningful move in a slow rolling-30d figure)
    if (Math.abs(diff) > 0.5) {
      changes.push({
        serviceId: id,
        serviceName: serviceNames[id] ?? id,
        prevUptime,
        currUptime,
      })
    }
  }
  return changes.sort((a, b) => (a.currUptime - a.prevUptime) - (b.currUptime - b.prevUptime))
}

/**
 * Format the weekly briefing as a Discord embed description.
 */
export function buildWeeklyBriefing(data: WeeklyBriefingData): string {
  const lines: string[] = []
  const dateRange = formatDateRange(data.weekStart, data.weekEnd)

  // Section 1: Changelog (with stale-source warning when applicable, #274)
  lines.push(`\n🔄 **Service Changes**`)
  const staleWarning = formatStaleSourcesWarning(data.staleSources ?? [])
  if (staleWarning) lines.push(staleWarning)
  lines.push(formatChangelogSection(data.changelog))

  // Section 2: Incident Summary
  lines.push(`\n⚠️ **Incident Summary**`)
  if (data.incidents.length === 0) {
    lines.push('No incidents this week.')
  } else {
    const totalInc = data.incidents.reduce((s, i) => s + i.count, 0)
    const totalMin = data.incidents.reduce((s, i) => s + i.totalDurationMin, 0)
    const svcCount = data.incidents.length
    // #1292 — a `status_history`-derived row is one downtime DAY, not one event, so this total counts
    // days for a service whose feed died. The downtime sum below stays correct either way; the count
    // is the part that changes meaning, so it is labelled rather than silently restated as events.
    lines.push(`${totalInc} incident records across ${svcCount} services`)
    const top3 = data.incidents.slice(0, 3).map((i) => `${i.serviceName} (${i.count})`).join(', ')
    lines.push(`Most affected: ${top3}`)
    if (totalMin > 0) {
      const h = Math.floor(totalMin / 60)
      const m = totalMin % 60
      lines.push(`Total downtime: ${h > 0 && m > 0 ? `${h}h ${m}m` : h > 0 ? `${h}h` : `${m}m`}`)
    }
  }

  // Section 3: Stability Trend
  lines.push(`\n📊 **Stability Trend**`)
  if (data.stabilityDataAvailable === false) {
    // #733 — inputs missing (services:latest unreadable / no prev-week baseline). Don't print the
    // reassuring "No significant changes." which would hide a possible decline (same principle as
    // the changelog stale-source warning).
    lines.push('Stability data unavailable this week.')
  } else if (data.stabilityChanges.length === 0) {
    lines.push('No significant changes.')
  } else {
    const improved = data.stabilityChanges.filter((c) => c.currUptime > c.prevUptime)
    const declined = data.stabilityChanges.filter((c) => c.currUptime < c.prevUptime)
    if (improved.length > 0) {
      const list = improved.slice(0, 3).map((c) => `${c.serviceName} (${c.prevUptime.toFixed(1)}% → ${c.currUptime.toFixed(1)}%)`).join(', ')
      lines.push(`Improved: ${list}`)
    }
    if (declined.length > 0) {
      const list = declined.slice(0, 3).map((c) => `${c.serviceName} (${c.prevUptime.toFixed(1)}% → ${c.currUptime.toFixed(1)}%)`).join(', ')
      lines.push(`Declined: ${list}`)
    }
  }

  // Section 3.5: AI Analysis usage trend (#995) — only when there were analyses this week.
  if (data.aiUsageTrend) {
    const aiLine = formatAiUsageTrendLine(data.aiUsageTrend)
    if (aiLine) lines.push(`\n${aiLine}`)
  }

  // Section 4: Security
  if (data.security && (data.security.hnCount > 0 || data.security.osvCount > 0 || data.security.nvdCount > 0)) {
    lines.push(`\n🔒 **Security**`)
    const parts: string[] = []
    if (data.security.osvCount > 0) parts.push(`${data.security.osvCount} SDK vulnerabilities`)
    if (data.security.nvdCount > 0) parts.push(`${data.security.nvdCount} first-party CVEs`)
    if (data.security.hnCount > 0) parts.push(`${data.security.hnCount} security news`)
    lines.push(parts.join(', '))
    if (data.security.highlights.length > 0) {
      for (const h of data.security.highlights.slice(0, 5)) {
        lines.push(`• ${h}`)
      }
    }
  }

  // Section 4.5: Badge Adopters (#1158) — new GitHub repos found embedding an AIWatch badge this
  // week. Omitted when there's nothing new (see formatBadgeRepoDiscoverySection).
  const badgeSection = formatBadgeRepoDiscoverySection(data.badgeRepoDiscovery ?? null)
  if (badgeSection) lines.push(badgeSection)

  if (data.ops) lines.push(formatWeeklyOpsSection(data.ops))

  // Section 5: Strategy (#917) — operator-authored initiative status, NOT derived metrics (those
  // ship daily via #986). This is the judgment layer above the numbers; it moves on a ~monthly
  // cadence, which is why it rides the weekly briefing rather than the daily summary.
  if (data.strategyBrief) {
    const b = data.strategyBrief
    lines.push(`\n📈 **Strategy**`)
    if (isStrategyBriefStale(b.updatedAt, data.weekEnd)) {
      lines.push(`⚠️ Brief last updated ${b.updatedAt} (>${STRATEGY_STALE_DAYS}d ago) — refresh the \`strategy:brief\` KV key.`)
    }
    // Cap each field: the fields are operator-authored and unbounded, but Discord's embed
    // description hard-caps at 4096 chars across ALL sections — an over-long brief would make the
    // send fail and drop the ENTIRE briefing, not just this section.
    lines.push(capField(b.status))
    lines.push(`**Next:** ${capField(b.nextAction)}`)
  } else if (data.strategyBriefMalformed) {
    lines.push(`\n📈 **Strategy**`)
    lines.push('⚠️ `strategy:brief` is set but malformed — check the JSON (see kv-schema.md).')
  }

  return lines.join('\n')
}

/** Max chars per operator-authored strategy field before ellipsis — bounds the Strategy section
 *  well under Discord's 4096-char embed-description cap so one long brief can't drop the briefing. */
export const STRATEGY_FIELD_MAX = 600
function capField(s: string): string {
  return s.length > STRATEGY_FIELD_MAX ? s.slice(0, STRATEGY_FIELD_MAX - 1) + '…' : s
}

/**
 * Build security summary from KV keys list (security:seen:hn:*, security:seen:osv:*,
 * security:seen:nvd:*). Called by cron with the list of security KV keys created this week.
 */
export function buildSecuritySummary(
  keys: Array<{ name: string; metadata?: unknown }>,
  highlights: string[],
): WeeklySecuritySummary {
  let hnCount = 0
  let osvCount = 0
  let nvdCount = 0
  for (const k of keys) {
    if (k.name.startsWith('security:seen:hn:')) hnCount++
    else if (k.name.startsWith('security:seen:osv:')) osvCount++
    else if (k.name.startsWith('security:seen:nvd:')) nvdCount++
  }
  return { hnCount, osvCount, nvdCount, highlights: highlights.slice(0, 5) }
}
