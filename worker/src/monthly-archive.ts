// Monthly Archive — permanent per-month service reliability snapshot
// Triggered on 1st of each month (cron), aggregates previous month's daily data.
// Stored as archive:monthly:{YYYY-MM} with NO TTL (permanent).
//
// Incident data: accumulated daily via accumulateMonthlyIncidents() in daily summary cron,
// stored in incidents:monthly:{YYYY-MM} KV key (60d TTL). This ensures accurate monthly
// incident counts, unlike services:latest which is a point-in-time snapshot.

import type { ProbeDailyData, ProbeFailureCounts } from './probe-archival'
import { summariesFromDailyData } from './probe-archival'
import type { BadgeComponentStatus, ServiceStatus, Incident, ServiceConfig, ProbeSummary, TimelineEntry } from './types'
import { firstUpdate } from './prediction-snapshot'
import { calculateAIWatchScore, classifyProbe, mergeImpactWindows } from './score'
import type { AIWatchScore } from './score'
import { resolveProbeId, PROBE_TARGETS, type ProbeSpike } from './probe'
import { monthlyScoredImpact } from './parsers/rootly'
import { findReissuedDuplicates, type ReissuedPair } from './reissued-duplicates'
import type { OsvTimeline, OsvTimelineEntry } from './security-monitor'
import { osvTimelineKey, isPubliclyVerifiedAlert } from './security-monitor'
import { generateMonthlyNarrative, type MonthlyNarrativeDraft, type NarrativeAiOptions } from './monthly-narrative'
import { SERVICE_ADDED_AT, SERVICE_REMOVED_AT, SERVICES, existedInMonth, removedByMonth } from './services'
import { pageIncidents } from './incident-presence'
import { incidentDay, isEntryWithoutEnd, isResolvedWithoutEnd, normalizeIncidentTimes } from './utils'
import { readIncidentHistory, summarizeAccuracy, type AccuracyStats, type IncidentHistoryRecord } from './incident-history'
import { readSuppressionsFresh, readSuppressionsFreshOrNull, isSuppressedByIdTitle, type SuppressionEntry } from './suppression'
import { readOverridesFresh, applyDurationOverridesCounted, type DurationOverride, type OverrideMatches } from './overrides'
import { compareWithRecoveryBaseline, type BaselineComparison } from './recovery-baseline'
import { kvPut, isNonReliabilityAdvisory, worstBadgeComponentStatus } from './utils'
import { diffPrunedIncidents, appendWithdrawn, type WithdrawnIncident } from './withdrawn'
import { recordWithdrawalsPruned } from './withdrawal-log'

export type ScoreGrade = 'excellent' | 'good' | 'fair' | 'degrading' | 'unstable'
// #951 — mirrors AIWatchScore.confidence. 'high' ⟺ the service had an official uptime% at score
// time, i.e. the Score included the 40-pt uptime component (`score.ts` `hasUptime`).
export type ScoreConfidence = 'high' | 'medium' | 'low'

/** Per-incident snapshot kept in the permanent monthly archive (#375).
 *  Sourced from accumulated incidents:monthly:{period} at archive build time, before its
 *  60d TTL lapses — so the archive becomes a long-window incident-list source for the
 *  dashboard's 90-day filter when the upstream status pages only return ~5-30 days. */
export interface MonthlyIncidentEntry {
  id: string                     // status-page incident id (deduped during accumulation)
  title: string
  startedAt: string              // ISO
  resolvedAt: string | null      // ISO; null if still open at archive time
  durationMin: number            // last-known duration in minutes (0 if unresolved)
  // Last-seen status from the most recent accumulation that touched this entry.
  // Equals the resolution status once the incident is `resolved`; otherwise the most-recent
  // in-progress state (`investigating` / `identified` / `monitoring`).
  finalStatus: 'resolved' | 'monitoring' | 'investigating' | 'identified'
  // #653 — persisted so estimate-uptime services (bedrock/azureopenai) can compute an impact-weighted
  // uptime over the 90-day archive set, not just the short live RSS window. Optional/absent on entries
  // accumulated before #653 and not updated since, in any archive that holds them → consumers treat
  // missing as null (informational), i.e. conservatively contributes no downtime (won't fabricate an
  // outage from pre-#653 data).
  impact?: 'minor' | 'major' | 'critical' | null
  // #989 — persisted because it cannot be re-derived from the stored row: `autoMonitorTitles` matches the
  // ORIGINAL (e.g. Chinese) title, but the archive stores the English `titleMap` output. #1505 — it no
  // longer decides membership in any aggregate or Score.
  autoMonitor?: boolean
  // #1390 — persisted for the same reason `derived` is, and it is equally un-re-derivable from the
  // stored row: `startedAt` here is an ANCHOR on the incident's own `resolvedAt`, written because the
  // provider published a record whose recovery predated its start and its page carried no impact
  // window to recover the real one. `durationMin` is therefore 0 meaning UNKNOWN, not 0 meaning
  // instant — and once frozen, nothing else in the row can tell those apart. Absent on pre-#1390
  // archives → treated as a normal incident, as before.
  startUnknown?: boolean
  // #1480 — persisted for the same reason, and it is NOT re-derivable here either: both populations of
  // `startUnknown` store `startedAt` and `resolvedAt` under a second apart (the #1390 anchor collapses
  // them; a zero-length record had them so already), so the stored row cannot tell which one it is. Only the
  // reader-facing note reads it, and without it an archive-served row is told the #1390 story — that
  // the provider published a recovery before its start — which a zero-length record never did.
  zeroLengthRecord?: boolean
  // #1292 — persisted for the same reason `autoMonitor` is, and it is even less re-derivable: it is a
  // property of HOW the incident was obtained (synthesized from a per-day `status_history` bucket
  // rather than read from a feed item), which nothing in the stored row reveals. Without it every
  // guard the live path applies — the Score's Recovery sample, the published "avg recovery", the
  // dashboard's date precision — is silently bypassed the moment the row round-trips through the
  // archive. Absent on pre-#1292 archives → treated as a normal incident, as before.
  derived?: 'status_history'
  /** #1292 — the page-local day, persisted with the tag: it is the only exact fact these carry and
   *  it cannot be re-derived from the stored timestamp. */
  derivedDay?: string
  /** #1859 — the live `crossEventKey` (#1338), so an archived xAI event still joins across cards. */
  crossEventKey?: string
  /** #1922 — sticky: this incident was kept on the card at least once by `keepCarriedOpenIncidents`. */
  keptAfterComponentRecovery?: true
  /** #2105 — worst `Incident.badgeComponentStatus` seen; never cleared. */
  badgeComponentStatus?: BadgeComponentStatus
  /** #2033 — every live sighting's `compactTimeline`, merged by `mergeCompactTimelines`. */
  timeline?: CompactTimelineEntry[]
  // #975 — consecutive accumulation runs this UNRESOLVED entry has been confidently missing from the
  // upstream feed (see `prunePhantomIncidents`). Absent means zero: the field exists only while an
  // entry is in the missing state, so a resolved or currently-present entry serializes exactly as
  // before and the every-5-min write-skip guard in `accumulateIncidentsOnlyIfChanged` still
  // short-circuits. Deleted the moment the entry reappears, and gone with the entry once pruned.
  //
  // One state DOES add writes: an unresolved incident that flaps in and out of the feed each cycle
  // (the Instatus/Nuxt publish→delete pattern, #929) toggles the field, so each transition persists.
  // Bounded and self-limiting — it stops once the incident resolves or reaches the prune threshold —
  // and only on services that are already the noisy ones. Accepted, not overlooked.
  missedRuns?: number
  // #1951 — `incidentIds.length` when `missedRuns` went from absent to 1. Same lifetime as `missedRuns`.
  idsBankedAtFirstMiss?: number
}

export interface MonthlyServiceData {
  uptime: number | null          // AIWatch-measured uptime% from daily ok/total counters — feeds the Score (null if no data)
  officialUptime: number | null  // #586 — the rolling-30d official uptime (month-end daily snapshot) for the "Official Uptime" DISPLAY table; separate from the daily-counter `uptime` that feeds the Score. #951 — emitted ONLY when the Score actually consumed an official uptime (scoreConfidence 'high'); null otherwise. #1006 — this is AIWatch's OWN computation over the provider's published records, NOT a copy of the % on the provider's page; the report's table caption must say so, and the old "the window varies by page — 30 or 90 days" caveat is now false. #1110 — the Official path is a trailing 30 days with the 1.0/0.3 weighting (except the Instatus Next.js path, which honours a provider-published `customImpactPercentage`), and `platform_avg` is neither (see the `uptimeSource` note below), so do not caption it as one formula for every service
  /** #1006 — WHERE the records `officialUptime` was computed from came from: 'official' = the provider's
   *  own incident/outage records; 'platform_avg' = the status-page platform's own monitors (Better
   *  Stack), which is a measurement rather than the provider declaring an incident. #1110 — the two are
   *  NOT the same computation: `platform_avg` weights severity per day, not per incident (#1580), and drops unmonitored days
   *  from its window, so a report must not present the two columns as like-for-like. Absent on archives written
   *  before #1006, and on a service with no uptime at all. The report's "Uptime Source" column reads this
   *  instead of inferring the taxonomy from a hand-maintained service list (which drifted, aiwatch#951). */
  uptimeSource?: 'official' | 'platform_avg'
  score: number | null           // AIWatch Score at archive time (null if unavailable)
  grade: ScoreGrade | null       // Score grade (null if score unavailable)
  // #993 — Score computed over THIS CALENDAR MONTH (score.ts run on the month's incidents + monthly
  // probe summary), as opposed to `score` which is a build-day snapshot of the rolling live Score.
  // The report's trend chart + Notable Movers read this so the Score delta shares the month window
  // with the MTTR/downtime deltas. CAVEAT: only the Incidents (25) and Recovery (15) components are
  // truly calendar-windowed; the 40-pt Uptime component still uses the month-END rolling-30d
  // official-uptime snapshot (status pages expose no calendar-month uptime), and Responsiveness uses
  // the month's probe summary. Still a strict improvement over the build-day `score`. Absent on
  // archives built before #993 → consumers fall back to `score`.
  monthlyScore?: number | null
  monthlyGrade?: ScoreGrade | null
  monthlyScoreConfidence?: ScoreConfidence | null
  /** #1779 — the component points `monthlyScore` was summed from, as `calculateAIWatchScore` returns
   *  them; same Uptime-window CAVEAT as `monthlyScore`. Absent on archives written before this. */
  monthlyScoreBreakdown?: AIWatchScore['breakdown']
  scoreConfidence?: ScoreConfidence | null // #951 — 'high' = the Score included the 40-pt uptime component; the report labels the uptime source from this instead of a hardcoded service list
  incidents: number              // incident count for the month (from accumulated data) — UNFILTERED, see countedIncidents
  /** #1210 — the divisor `avgResolutionMin` was actually computed over: the impact windows left after
   *  the per-entry exclusions (#1505 — overlapping incidents merge into one window). ALWAYS a number: 0
   *  for a month with no incidents, and equal to `incidents` when nothing was excluded or merged. It is
   *  LESS than `incidents` when a row was excluded or merged, which is the case
   *  where `incidents: 40` beside `avgResolutionMin: 9` reads as "40 incidents, fast recovery" to
   *  anything assuming one divisor — so `countedIncidents !== incidents` is the single predicate a
   *  consumer tests before rendering the two side by side. Absent only on archives written before this
   *  shipped. (Deliberately not a truncation signal: on that branch the accumulator counted everything,
   *  so the two are equal and consistent — the inflation risk there is logged, not encoded.) */
  countedIncidents?: number
  avgResolutionMin: number | null // average resolution time in minutes (null if no resolved incidents)
  totalDowntimeMin: number | null // #1505 — see aggregateIncidentDurations
  longestIncidentMin: number | null // #1505 — longest impact window for the month; overlapping incidents form one window (null if no resolved incidents)
  avgLatencyMs: number | null    // average probe RTT p75 in ms (null if no probe data)
  p95LatencyMs: number | null    // mean of daily probe RTT p95 in ms (#17 — null if no valid p95 data)
  latencySpikes: number | null   // total RTT spikes this month (rtt>3×median or failed probe; #17 — null if no probe data)
  /** #1644 — failed probes this month by kind, summed over the days that recorded them. Null when no
   *  day did; ABSENT on archives written before it. */
  probeFailures?: ProbeFailureCounts | null
  /** #1002 / aiwatch-reports#76 — the two figures **`monthlyScore`'s** Responsiveness component (20 pts)
   *  was scored on: `computeResponsiveness` reads p50 (the `speed` axis) + cvCombined (`stability`).
   *  Both are computed at build time to derive `monthlyScore`, and were then discarded — so a reader
   *  told Responsiveness is 20% of the Score could see neither. Null when it scored no Responsiveness;
   *  ABSENT on archives written before this (a reader must treat both as "—", i.e. test `!= null`).
   *  Not interchangeable with `avgLatencyMs`/`p95LatencyMs` above — see resolveArchiveProbeSummary for
   *  why, and for the display ≡ score rule that decides when these are populated. */
  p50LatencyMs: number | null    // median probe RTT (ms) the Responsiveness `speed` axis scored
  cvCombined: number | null      // combined RTT variance the Responsiveness `stability` axis scored
  // Per-incident detail (#375). Capped at MAX_INCIDENTS_PER_SERVICE_IN_ARCHIVE to bound KV size;
  // when the cap is hit, oldest entries are truncated (the most-recent-N policy keeps the
  // dashboard's 30-90d filter useful even on high-frequency services like Together AI).
  // Optional/null for archives written before this feature shipped — frontend must handle absence.
  incidentList?: MonthlyIncidentEntry[]
  // #591 — the service's incident source was known-stale (frozen feed, e.g. DeepSeek → Flashduty)
  // when this archive was built. The report generator excludes such services from the Score ranking
  // (their empty incident window would inflate the Score). Absent when false / pre-#591 archives.
  incidentSourceStale?: boolean
  // #605 Phase 2 — per-component monthly uptime% (from the accumulated daily component counters),
  // sorted least-reliable first. Present only for multi-component services with accumulated data;
  // absent for single-component services and pre-#605 archives. Feeds the report's per-component
  // reliability table / "weakest component this month" ranking (Phase 3).
  components?: Array<{ id: string; name: string; uptime: number }>
  // #809 — static `addedAt` ISO date (from ServiceConfig), for services that carry one. Lets the
  // report-side coverage gate (aiwatch-reports#45) detect a service added mid-month by comparing this
  // date to the report month. Absent = established service (full coverage). NOT `coverageDays` (live,
  // now-relative → wrong for a historical month).
  addedAt?: string
}

export interface MonthlyArchive {
  period: string                 // YYYY-MM
  generatedAt: string            // ISO timestamp
  daysCollected: number          // number of days with actual uptime data
  services: Record<string, MonthlyServiceData>
  // Optional — null for months before this feature shipped (or no detections).
  // Sourced from security:monthly:{period} at archive build time before its 60d TTL lapses (#290).
  security?: MonthlySecuritySummary | null
  // #679 — the detection-lead (faster-than-official) summary was removed (structurally null).
  // Optional — null for months before this feature shipped (or no degradations recorded).
  // Sourced from probe-degradation:monthly:{period} (60d TTL accumulator, #511) — RTT latency
  // degradations the official status pages often don't report. The `noStatus*` figures are the
  // headline differentiator: degradations flagged while the service's official status was still ok.
  degradation?: MonthlyDegradationSummary | null
  // Optional — AI-generated retrospective draft for the report's Notable Incidents
  // + Observations sections (#426 / aiwatch-reports#4 Phase 3). Generated at archive
  // build time from the incidentList data. null when AI is unavailable, the call
  // failed, or the archive predates this feature — aiwatch-reports generate-report.js
  // must handle absence (falls back to the hand-written placeholder).
  narrative?: MonthlyNarrativeDraft | null
  // #827 Feature 3 — AI recovery-prediction accuracy for the month (predicted vs actual, aggregated
  // from the durable incident:history corpus filtered to this period). null when no predicted+resolved
  // incident fell in the month (or the archive predates this feature) — the report site
  // (aiwatch-reports) renders the "AI Prediction Accuracy" section only when present.
  predictionAccuracy?: AccuracyStats | null
  // #1777 — `predictionAccuracy`'s incidents that had a past-recovery baseline, scored against both.
  // null when none did; ABSENT on archives written before it.
  predictionBaseline?: BaselineComparison | null
}

// ── Monthly security summary ─────────────────────────────────────────
//
// Shape stored in security:monthly:{YYYY-MM} (60d TTL) by the hourly security cron.
// The archive snapshots this into a permanent summary before TTL expiry (#290).

export type SecuritySeverityBucket = 'critical' | 'high' | 'medium' | 'low'

export interface MonthlySecurityEntry {
  title: string
  url: string
  source: string
  severity?: string
  service?: string
  detectedAt: string             // ISO 8601
}

export interface MonthlySecurityTopFinding extends MonthlySecurityEntry {
  // #291: optional per-alert timeline ("detected → fix_released → severity_changed").
  // Populated only for OSV findings that have a permanent security:timeline:osv:{id} KV
  // entry at archive build time; HN findings never carry this field.
  timeline?: OsvTimelineEntry[]
}

export interface MonthlySecuritySummary {
  totalAlerts: number
  bySource: Record<string, number>
  bySeverity: Record<SecuritySeverityBucket, number>
  byService: Record<string, number>                // service name → count
  byServiceSource?: Record<string, Record<string, number>> // #1805; absent from archives built before it
  topFindings: MonthlySecurityTopFinding[]         // sorted by severity desc, max 10
}

// ── Monthly RTT degradation summary (#511, follow-up to #464) ───────
//
// Accumulated in probe-degradation:monthly:{YYYY-MM} (60d TTL), so the archive cron on the 1st
// can carry month-complete figures.
// `noStatus*` = degradations flagged while the service's official status was still
// operational (NOT on the status page) — the headline differentiator from #464.

/** #1778 — one counted degradation, as it was counted. `status` is the cached service status the
 *  `noStatus` verdict was taken from (null when the read missed); `failed` is how many of the
 *  streak's `probes` had no measured RTT (`measuredRtt` null: a timeout or a 5xx). */
export interface DegradationEvent {
  svcId: string
  at: string        // the cron run that counted it
  since: string     // first spiking snapshot of the streak
  noStatus: boolean
  status: string | null
  probes: number
  failed: number
}

/** #1778 — the event the cron records for one counted degradation. */
export function degradationEventFor(spike: ProbeSpike, noStatus: boolean, status: string | null, at: string): DegradationEvent {
  return { svcId: spike.serviceId, at, since: spike.since, noStatus, status, probes: spike.consecutiveCount, failed: spike.failedCount }
}

/** #1778 — events past this many in one month are not kept; the counters still count them. */
export const DEGRADATION_EVENTS_CAP = 3000

/** Raw monthly accumulator shape stored at probe-degradation:monthly:{period}. */
export interface DegradationMonthly {
  byService: Record<string, number>          // svcId → total counted RTT degradations this month
  noStatusByService: Record<string, number>  // svcId → subset not reflected on the official status page
  events?: DegradationEvent[]                // #1778 — absent on accumulators written before it
}

/** #1778 — how many events saw an official incident on the same service start within `windowHours`
 *  of the streak's first spike.
 *  Not followed is not the same as a false positive: the provider may never post. */
export interface DegradationFollowThrough {
  windowHours: number
  eligible: number
  followed: number
  noStatusEligible: number
  noStatusFollowed: number
}

export interface MonthlyDegradationSummary {
  total: number                              // all RTT degradations this month
  noStatusTotal: number                      // subset not on the official status page (headline)
  byService: Record<string, number>          // svcId → total
  noStatusByService: Record<string, number>  // svcId → not-on-status count
  events?: DegradationEvent[]                // #1778 — absent on archives written before it
  followThrough?: DegradationFollowThrough[] // #1778 — one entry per FOLLOW_THROUGH_WINDOWS_HOURS
}

/** Monthly degradation accumulator key (60d TTL), read by the archive cron for month-complete figures
 *  (mirrors the security:monthly pattern). */
export function degradationMonthlyKey(date: Date = new Date()): string {
  const m = String(date.getUTCMonth() + 1).padStart(2, '0')
  return `probe-degradation:monthly:${date.getUTCFullYear()}-${m}`
}

export const DEGRADATION_MONTHLY_TTL_SECONDS = 60 * 86400 // 60 days — covers archive cron + late catch-up

/** Pure: fold one counted degradation into the monthly accumulator. Returns a NEW object
 *  (input not mutated). `existing` null/garbage → start fresh. Increments byService always; also
 *  noStatusByService when the degradation wasn't on the official status page. Unit-testable so the
 *  index.ts read-modify-write stays a thin I/O wrapper. */
export function addDegradationToMonthly(
  existing: DegradationMonthly | null | undefined,
  svcId: string,
  isNoStatus: boolean,
  event?: DegradationEvent,
): DegradationMonthly {
  const byService = { ...(existing?.byService ?? {}) }
  const noStatusByService = { ...(existing?.noStatusByService ?? {}) }
  byService[svcId] = (byService[svcId] ?? 0) + 1
  if (isNoStatus) noStatusByService[svcId] = (noStatusByService[svcId] ?? 0) + 1
  const events = existing?.events
  if (!event) return events ? { byService, noStatusByService, events } : { byService, noStatusByService }
  const prior = events ?? []
  return { byService, noStatusByService, events: prior.length < DEGRADATION_EVENTS_CAP ? [...prior, event] : prior }
}

/** Coerce an unknown parsed value into a well-formed DegradationMonthly, keeping only finite
 *  non-negative integer counts (disposable accumulator — corrupt/foreign value → empty, never throws). */
export function normalizeDegradationMonthly(parsed: unknown): DegradationMonthly {
  const out: DegradationMonthly = { byService: {}, noStatusByService: {} }
  if (!parsed || typeof parsed !== 'object') return out
  for (const field of ['byService', 'noStatusByService'] as const) {
    const m = (parsed as Record<string, unknown>)[field]
    if (!m || typeof m !== 'object') continue
    for (const [k, v] of Object.entries(m as Record<string, unknown>)) {
      if (typeof v === 'number' && Number.isFinite(v) && v >= 0) out[field][k] = Math.floor(v)
    }
  }
  const events = (parsed as Record<string, unknown>).events
  if (Array.isArray(events)) out.events = events.filter(isDegradationEvent)
  return out
}

function isDegradationEvent(e: unknown): e is DegradationEvent {
  if (!e || typeof e !== 'object') return false
  const r = e as Record<string, unknown>
  return typeof r.svcId === 'string' && typeof r.at === 'string' && typeof r.since === 'string'
    && typeof r.noStatus === 'boolean' && (r.status === null || typeof r.status === 'string')
    && typeof r.probes === 'number' && typeof r.failed === 'number'
}

/** #1778 — the windows `joinDegradationFollowThrough` reports, in hours after the streak's first spike. */
export const FOLLOW_THROUGH_WINDOWS_HOURS = [1, 6, 24]

/** The calendar month as the half-open UTC window `computeMonthlyScore` scores over. */
export function monthWindow(period: string): { startISO: string; endISO: string } {
  const [y, m] = period.split('-').map(Number)
  return {
    startISO: new Date(Date.UTC(y, m - 1, 1)).toISOString(),
    endISO: new Date(Date.UTC(y, m, 1)).toISOString(),
  }
}

/** #1778 — `joinDegradationFollowThrough` over an archive document's own events, incident rows and
 *  period: what the builder writes and what `applyArchivePatch` rewrites. */
export function archiveFollowThrough(archive: {
  period?: string
  services?: Record<string, { incidentList?: unknown }>
  degradation?: { events?: DegradationEvent[] } | null
}): DegradationFollowThrough[] | undefined {
  const events = archive.degradation?.events
  if (!events || !archive.period) return undefined
  const incidents = Object.fromEntries(Object.entries(archive.services ?? {})
    .map(([id, svc]) => [id, svc.incidentList as MonthlyIncidentEntry[] | undefined]))
  return joinDegradationFollowThrough(events, incidents, monthWindow(archive.period))
}

/** #1778 — PURE. Join each event to the official incidents on its own service. An event whose window
 *  is not inside `month` is left out of that window's counts: an incident outside it belongs to
 *  another month's list, which this archive does not read. */
export function joinDegradationFollowThrough(
  events: DegradationEvent[],
  incidentsByService: Record<string, { startedAt?: string; derived?: string; startUnknown?: boolean }[] | undefined>,
  month: { startISO: string; endISO: string },
  windowsHours: number[] = FOLLOW_THROUGH_WINDOWS_HOURS,
): DegradationFollowThrough[] {
  const monthStart = Date.parse(month.startISO)
  const monthEnd = Date.parse(month.endISO)
  return windowsHours.map((windowHours) => {
    const out: DegradationFollowThrough = { windowHours, eligible: 0, followed: 0, noStatusEligible: 0, noStatusFollowed: 0 }
    for (const e of events) {
      const from = Date.parse(e.since)
      const to = from + windowHours * 3_600_000
      if (!Number.isFinite(from) || from < monthStart || to > monthEnd) continue
      const followed = (incidentsByService[e.svcId] ?? []).some((inc) => {
        if (inc.derived || inc.startUnknown) return false
        const t = Date.parse(inc.startedAt ?? '')
        return t >= from && t <= to
      })
      out.eligible++
      if (followed) out.followed++
      if (e.noStatus) {
        out.noStatusEligible++
        if (followed) out.noStatusFollowed++
      }
    }
    return out
  })
}

/** Drops the services removed by `period` (SERVICE_REMOVED_AT) from the raw accumulator, so the archive's degradation figures agree with its `services` map. */
export function withoutRemovedServices(raw: DegradationMonthly, period: string): DegradationMonthly {
  const keep = (id: string) => !removedByMonth(SERVICE_REMOVED_AT[id], period)
  const pick = (m: Record<string, number>) => Object.fromEntries(Object.entries(m).filter(([id]) => keep(id)))
  const out: DegradationMonthly = { byService: pick(raw.byService), noStatusByService: pick(raw.noStatusByService) }
  if (raw.events) out.events = raw.events.filter(e => keep(e.svcId))
  return out
}

/** Aggregate the raw monthly accumulator into a permanent archive summary. Returns null on empty
 *  input — caller decides whether to attach `degradation: null`, mirroring how security is handled. */
export function summarizeDegradation(raw: DegradationMonthly | null | undefined): MonthlyDegradationSummary | null {
  if (!raw) return null
  const byService = raw.byService ?? {}
  const noStatusByService = raw.noStatusByService ?? {}
  const total = Object.values(byService).reduce((a, b) => a + b, 0)
  if (total === 0) return null
  const noStatusTotal = Object.values(noStatusByService).reduce((a, b) => a + b, 0)
  return raw.events ? { total, noStatusTotal, byService, noStatusByService, events: raw.events } : { total, noStatusTotal, byService, noStatusByService }
}

// ── Incident accumulation (written daily by daily summary cron) ──────
//
// NOTE: a stale duplicate `MonthlyIncidentEntry` interface used to sit here
// (shape `{ title, startedAt, status, durationMin }`). It was superseded by the
// canonical archive-snapshot shape at the top of this file (#375 — adds `id`,
// `resolvedAt`, `finalStatus`) but never removed. TypeScript declaration-merged
// the two, and the merge stayed latent only because no cross-module import
// forced full resolution. #426's `import type { MonthlyIncidentEntry }` in
// monthly-narrative.ts surfaced it as a TS2345 error. The accumulator pushes the
// canonical shape (see accumulateMonthlyIncidents) so the duplicate was pure
// dead code — removed. `incidents` below reuses the single canonical interface.

export interface MonthlyIncidentServiceData {
  count: number
  totalMinutes: number
  longestMinutes: number
  dates: string[]                // unique affected dates (YYYY-MM-DD)
  incidentIds: string[]          // for dedup
  durations: Record<string, number> // incidentId → last known duration in minutes (for delta updates)
  // Per-incident detail accumulated alongside the aggregates so the permanent archive
  // can carry full incident lists past the upstream status-page response window (#375).
  // Optional for backward compat with existing KV entries written before this field shipped.
  incidents?: MonthlyIncidentEntry[]
}

/** Cap on incidents kept per service in the monthly accumulator (and thus in the archive).
 *  Services emit at most ~140 incidents/month in observed data (Together AI 139 in April).
 *  200 leaves headroom for outliers without inflating KV value size — at ~250B per entry
 *  it caps each service at ~50KB, and the full archive at ~1.5MB even when every service
 *  is at the cap. KV value limit is 25MB, so this is comfortable. */
export const MAX_INCIDENTS_PER_SERVICE_IN_ARCHIVE = 200

export interface MonthlyIncidents {
  lastUpdated: string
  services: Record<string, MonthlyIncidentServiceData>
}

/** #975 — consecutive runs an unresolved entry must be *confidently* missing before it is pruned.
 *  The accumulator runs on the every-5-minute cron, so 3 runs is about 15 minutes: long enough that a
 *  single malformed upstream response can't delete real data, short enough that a phantom doesn't sit
 *  in the dashboard's 30/90-day list for hours. Raising it only delays cleanup; lowering it to 1 would
 *  make one bad parse destructive. */
export const PHANTOM_PRUNE_AFTER_MISSED_RUNS = 3

export interface CompactTimelineEntry {
  at: string
  stage: TimelineEntry['stage']
  text?: string
}

/** #2033 — every update's time and stage, and the first non-empty update text (capped). Undefined
 *  for a `status_history`-derived incident and for an empty timeline. */
export function compactTimeline(inc: Pick<Incident, 'timeline' | 'derived'>): CompactTimelineEntry[] | undefined {
  if (inc.derived || !inc.timeline?.length) return undefined
  const timeline = [...inc.timeline].sort((a, b) => a.at.localeCompare(b.at))
  const first = firstUpdate(timeline)
  return timeline.map((t, i) => ({ at: t.at, stage: t.stage, ...(i === first?.index ? { text: first.text } : {}) }))
}

export function mergeCompactTimelines(stored: CompactTimelineEntry[] | undefined, live: CompactTimelineEntry[]): CompactTimelineEntry[] {
  const byKey = new Map<string, CompactTimelineEntry>()
  for (const e of [...(stored ?? []), ...live]) {
    const key = `${e.at}|${e.stage}`
    const prev = byKey.get(key)
    byKey.set(key, !e.text && prev?.text ? { ...e, text: prev.text } : e)
  }
  const merged = [...byKey.values()].sort((a, b) => a.at.localeCompare(b.at))
  const textAt = merged.findIndex(e => e.text)
  return merged.map(({ text, ...e }, i) => (i === textAt ? { ...e, text } : e))
}

/** #975 — copy an accumulator entry for PUBLIC emission, dropping bookkeeping that exists only to
 *  drive the phantom prune. Both emit sites are trust boundaries: `buildPartialIncidentArchive` feeds
 *  `/api/report` for the current month, and `buildMonthlyArchive` bakes the PERMANENT
 *  `archive:monthly:{YYYY-MM}` the reports site reads. A phantom sitting at `missedRuns: 2` at month
 *  rollover would otherwise freeze an internal counter into an immutable public snapshot forever. */
export function stripInternalFields(e: MonthlyIncidentEntry): MonthlyIncidentEntry {
  const { missedRuns: _missedRuns, idsBankedAtFirstMiss: _idsBankedAtFirstMiss, ...rest } = e
  return rest
}

/** Is this a value we may order lexicographically as an ISO instant? Guards the #975 watermark
 *  comparison: `'2026-01-01T00:00:00Z' < 'pending'` is `true`, so an unvalidated non-ISO string would
 *  satisfy guard 3 and enable a prune. Anything that isn't a 4-digit-year ISO prefix is untrusted. */
function isIsoish(v: unknown): v is string {
  return typeof v === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(v)
}

export interface Guard3Hold { svcId: string; id: string; title: string; startedAt: string; oldestLiveStart: string }

/**
 * #975 — remove entries stranded by an upstream **delete + re-publish**, and recompute the affected
 * service's aggregates. Pure; the input is not mutated.
 *
 * The accumulator is additive and keyed on the upstream incident id: it only ever *updates* a stored
 * entry while that same id is still in the live feed. When a provider retires an id — Pinecone
 * deleted `xqp5fkvlyg6t` and re-published the same outage as `m3wrr6csl9jm` with a reworded title and
 * a backdated start — the old entry is never resolved and never removed. It sits in the dashboard's
 * 30/90-day list forever as `finalStatus: 'monitoring'`, `resolvedAt: null`, `durationMin: 0`, i.e.
 * an eternal "Ongoing" row, and its `count++` inflates the month's incident total. Live-wins-on-id
 * dedup can't help: the ids differ, so the phantom and its replacement never collide.
 *
 * An entry is pruned only when ALL of these hold, re-checked every run:
 *   1. it is UNRESOLVED — a resolved entry is never touched. Resolved incidents legitimately age out
 *      of the upstream feed window, so their absence tells us nothing.
 *   2. its id is absent from the service's live incident list and from `upstreamOnlyIncidentIds`.
 *   3. the live list still contains an incident that started STRICTLY EARLIER. This is the load-bearing
 *      guard, and it is stronger than "the service reported at least one incident this cycle": it
 *      proves the feed window has not truncated *past* our entry, so absence means deletion rather
 *      than truncation. It is also vacuously false when the live list is empty, so a failed fetch —
 *      which yields no incidents — can never prune anything. #1384 — an entry forwarded by a
 *      migration's finite retained-history bridge (`retainedBridge: true`) does not count as evidence
 *      here either, for the same reason a `status_history`-derived entry does not: it did not come
 *      from THIS cycle's feed, so it cannot prove that feed's reach (see the `oldestLiveStart` loop).
 *   4. 1-3 have held for `PHANTOM_PRUNE_AFTER_MISSED_RUNS` consecutive runs (`missedRuns`), so one
 *      transient hiccup cannot delete real data. The counter resets the moment the entry reappears.
 *
 * Entries that were TRUNCATED to `MAX_INCIDENTS_PER_SERVICE_IN_ARCHIVE` have no detail row, and this
 * only walks detail rows — so a counted-but-truncated incident is never mistaken for a phantom.
 * (Truncation drops the OLDEST entries; a phantom is by definition recent.)
 *
 * **Suppressed incidents are never pruned.** `fetchAllServices` returns lists that already had
 * `applySuppressions` applied (#904), so an operator-suppressed incident is missing from the live list
 * *by policy*, not because upstream deleted it. Without this carve-out an unresolved suppressed
 * incident (e.g. OpenAI's FedRAMP one) would be erased from the accumulator ~15 minutes after the
 * suppression is added, and removing the suppression would restore nothing — destroying the
 * reversibility that is the whole point of the suppression layer. `suppressions` is REQUIRED rather
 * than optional so the type-checker forces every call site to decide (an optional param would let a
 * future caller silently reintroduce this).
 *
 * `suppressions === null` means "the list could not be read" and **disables pruning entirely for this
 * run** — fail-closed. Collapsing an unreadable list to `[]` would be fail-open in the destructive
 * direction: three consecutive KV blips would be enough to erase a suppressed incident.
 *
 * Aggregate rollback mirrors `filterSuppressedFromMonthly` exactly — `durations` is the complete,
 * uncapped per-id map, so `count`/`totalMinutes`/`longestMinutes` recompute from it precisely.
 * `dates` is deliberately left alone, as it is there too: it has no consumer, and recomputing it from
 * the capped detail rows would silently drop the dates of truncated incidents.
 *
 * Scope: `accumulateMonthlyIncidents` only ever runs for the CURRENT month, so this self-heals the
 * current month's accumulator. A phantom already stranded in a past month stays until an operator
 * suppression drops it at archive-build time (#904).
 *
 * Known residual false-positive path, accepted: a still-open incident that keeps its upstream id but
 * gets its TITLE reworded such that `filterIncidents` keyword attribution (services.ts) stops
 * matching it would disappear from the live list exactly like a phantom, and could be pruned. It
 * needs a keyword-attributed service, a concurrent older live incident, and the mismatch to persist
 * past the miss threshold — and while it holds, the incident is already invisible on every live
 * surface, so the accumulator row is the lesser loss. The prune logs every deletion so this is
 * reconstructible rather than silent.
 *
 * #1106 raised the stakes of that residual: a prune now also emits a public WITHDRAWAL notice on
 * Discord and Slack/RSS, so a false positive is no longer a quiet internal data loss but a published
 * claim that the provider retracted an incident. `withdrawalHold` (`withdrawn.ts`) is what keeps that
 * in check — it withholds the notice while the service carries an unresolved live incident OR is
 * anything but cleanly `operational`. The second half is what covers THIS residual specifically: a
 * retitled incident is by definition absent from the incident list (that is why it was pruned), so
 * only the service's own status can still see it. The delete-plus-re-publish-under-a-new-id case
 * above is caught by the first half. The prune's own behaviour is unchanged; only the notice is gated.
 */
export function prunePhantomIncidents(
  data: MonthlyIncidents,
  services: ServiceStatus[],
  suppressions: SuppressionEntry[] | null,
  onHold?: (hold: Guard3Hold) => void,
): MonthlyIncidents {
  // Unreadable suppression list → we cannot tell "hidden by policy" from "deleted upstream". Hold.
  // Logged: otherwise the self-heal silently does nothing and no operator can tell it was skipped.
  if (suppressions === null) {
    console.warn('[monthly-archive] #975 phantom prune skipped — suppression list unreadable (fail-closed)')
    return data
  }
  if (!data?.services || typeof data.services !== 'object') return data

  const liveBySvc = new Map<string, Incident[]>()
  const onPageBySvc = new Map<string, Incident[]>()
  const upstreamOnlyBySvc = new Map<string, string[]>()
  // #1510 — services whose THIS-CYCLE live list only ever lists active incidents (`grep -n
  // liveIncidentsActiveOnly worker/src/types.ts` for why absence from a list like that is not
  // evidence of deletion).
  const activeOnlySvcIds = new Set<string>()
  for (const svc of services) {
    liveBySvc.set(svc.id, svc.incidents ?? [])
    onPageBySvc.set(svc.id, pageIncidents(svc))
    upstreamOnlyBySvc.set(svc.id, svc.upstreamOnlyIncidentIds ?? [])
    if (svc.liveIncidentsActiveOnly) activeOnlySvcIds.add(svc.id)
  }

  let touched = false
  const nextServices: Record<string, MonthlyIncidentServiceData> = {}

  for (const [svcId, svc] of Object.entries(data.services)) {
    const details = svc.incidents
    // #1292 — a `status_history`-DERIVED incident is not evidence about the feed. It is synthesized
    // from a different source with its own 30-day reach, so counting it here would (a) make `live`
    // non-empty for precisely the services whose feed died — switching this prune ON for them — and
    // (b) push `oldestLiveStart` back to a watermark the feed never reached, so an entry that merely
    // fell off the feed window reads as CONFIDENTLY absent and gets deleted. That deletion publishes
    // a public ⚪ withdrawal notice for an outage nobody withdrew.
    const live = liveBySvc.get(svcId)?.filter((i) => i?.derived !== 'status_history')
    // A service absent from this cycle's list (removed, or a whole-fetch failure) is never pruned.
    if (!details?.length || !live?.length) { nextServices[svcId] = svc; continue }

    // `String(...)` on both sides: a strict-equality miss would read a PRESENT incident as absent and
    // eventually delete it, so the id comparison must not depend on a parser emitting the declared
    // `string` type. Falsy ids are dropped here and skipped below, never matched by accident.
    //
    // `retainedBridge` entries (services.ts `mergeRetainedIncidentHistory`, #1384) DO count here — a
    // still-open bridged entry must stay `seen` for its OWN accumulator row (that is the round-4 fix:
    // excluding it here would un-attribute it into a false public withdrawal, same as `status_history`
    // above but reached through the bridge). They are however NOT allowed to stand as evidence about
    // how far the CURRENT feed reaches for OTHER entries — see the `oldestLiveStart` loop below, where
    // a round-5 review found a resolved bridged row pushing the watermark back to a date the new
    // source's own (often shallow) feed never covered, satisfying guard 3 for an unrelated,
    // genuinely-unresolved incident that had simply fallen outside that shallow feed.
    const liveIds = new Set([...(onPageBySvc.get(svcId) ?? []).map((i) => i?.id), ...(upstreamOnlyBySvc.get(svcId) ?? [])].filter(Boolean).map(String))
    // Earliest start among live incidents that are actual evidence about the CURRENT feed's reach —
    // excludes `retainedBridge` per the note above, in addition to `status_history` (already excluded
    // from `live` itself). Compared as ISO strings, which sort lexicographically. Non-ISO values are
    // ignored, which can only move the watermark LATER, making guard 3 harder to satisfy — i.e. it
    // fails toward not pruning.
    // #1510 — an active-only live list is never evidence of the feed's reach: skipping this loop
    // leaves `oldestLiveStart` at `null`, which guard 3 below treats as "can't tell deleted from
    // merely absent", so this service is never pruned off an active-only cycle's list. `liveIds`
    // above is unaffected (`grep -n "never prunes off an active-only" worker/src/__tests__/monthly-archive.test.ts`).
    let oldestLiveStart: string | null = null
    if (!activeOnlySvcIds.has(svcId)) {
      for (const i of live) {
        if (i?.retainedBridge) continue
        const s = i?.startedAt
        if (isIsoish(s) && (oldestLiveStart === null || s < oldestLiveStart)) oldestLiveStart = s
      }
    }

    const pruned = new Set<string>()
    const nextDetails: MonthlyIncidentEntry[] = []
    let svcTouched = false

    for (const entry of details) {
      const e = { ...entry }
      const seen = !e.id || liveIds.has(String(e.id))
      // Absent because an operator hid it, not because upstream deleted it — see the doc comment.
      const hidden = suppressions.length > 0 && isSuppressedByIdTitle(e.id, e.title, svcId, suppressions)
      // A malformed stored `startedAt` can't be ordered against the watermark. Holding here makes
      // "malformed → never pruned" TOTAL: without it, a value like `'pending'` sorts after any
      // `'2xxx-…'` ISO string, so guard 3 would pass and a real entry could be deleted.
      const orderable = isIsoish(e.startedAt)

      if (e.finalStatus === 'resolved' || seen || hidden || !orderable) {
        if (e.missedRuns !== undefined) { delete e.missedRuns; delete e.idsBankedAtFirstMiss; svcTouched = true }
        nextDetails.push(e)
        continue
      }
      // Guard 3 — can't tell "deleted upstream" from "fell off the end of the feed window", so hold.
      // Reset the counter too: the threshold means N runs of CONFIDENT absence, and a hold is not
      // one. Without the reset a phantom whose older live sibling ages out freezes mid-count forever.
      if (oldestLiveStart === null || !(oldestLiveStart < e.startedAt)) {
        if (e.missedRuns !== undefined) { delete e.missedRuns; delete e.idsBankedAtFirstMiss; svcTouched = true }
        if (oldestLiveStart !== null) onHold?.({ svcId, id: String(e.id), title: e.title, startedAt: e.startedAt, oldestLiveStart })
        nextDetails.push(e)
        continue
      }

      const misses = (e.missedRuns ?? 0) + 1
      if (misses >= PHANTOM_PRUNE_AFTER_MISSED_RUNS) {
        // This DELETES durable data — the one operation in this module that does. Log it, so a
        // false positive is reconstructible later instead of appearing as a row that silently
        // vanished from the 30/90-day list.
        console.log(`[monthly-archive] #975 pruning phantom ${svcId}/${e.id} after ${misses} confident misses — "${e.title}" (started ${e.startedAt}, oldest live ${oldestLiveStart})`)
        pruned.add(e.id)
        svcTouched = true
        continue // dropped — do not carry into nextDetails
      }
      console.log(`[monthly-archive] #975 phantom candidate ${svcId}/${e.id} missing ${misses}/${PHANTOM_PRUNE_AFTER_MISSED_RUNS} runs`)
      e.missedRuns = misses
      if (misses === 1) e.idsBankedAtFirstMiss = svc.incidentIds.length
      svcTouched = true
      nextDetails.push(e)
    }

    if (!svcTouched) { nextServices[svcId] = svc; continue }
    touched = true

    if (pruned.size === 0) { nextServices[svcId] = { ...svc, incidents: nextDetails }; continue }

    const incidentIds = svc.incidentIds.filter((id) => !pruned.has(id))
    const durations: Record<string, number> = {}
    for (const [id, dur] of Object.entries(svc.durations ?? {})) {
      if (!pruned.has(id)) durations[id] = dur
    }
    const durationVals = Object.values(durations)
    nextServices[svcId] = {
      ...svc,
      count: incidentIds.length,
      totalMinutes: durationVals.reduce((a, b) => a + b, 0),
      longestMinutes: durationVals.reduce((m, d) => Math.max(m, d), 0),
      incidentIds,
      durations,
      incidents: nextDetails,
    }
  }

  return touched ? { ...data, services: nextServices } : data
}

/** Half a day in ms — the reach of the derived anchor to either end of its own local day. */
const HALF_DAY_MS = 12 * 3_600_000

/**
 * #1295 — is this synthesized (resource, day) already accounted for by a FEED-published row?
 *
 * A `status_history`-derived incident is that resource's whole-day downtime TOTAL, so it contains by
 * construction whatever a feed row on the same day covered. Banking both counts one outage twice.
 *
 * The window is `anchor ± 12h`: a derived incident's `startedAt` is local midnight plus twelve hours
 * (`zonedDayStartMs` + 12h), so on a 24-hour day that is exactly the local day the `status_history`
 * bucket is cut on, with no timezone lookup. It is NOT the local day across a DST transition, when the
 * local day is 23 or 25 hours — the window then reaches an hour into the next local day, or stops an
 * hour short of this one. Correcting that needs the page timezone, which this module is not given.
 *
 * **What it does not recognise, by design:** the resource name must be the title's PREFIX. Feed titles
 * are `${component} — down|recovered`, but `component` keeps whatever words the provider wrote around
 * the resource, so a title that does not START with the resource name is not matched and its day stays
 * double-banked. Matching anywhere in the title instead is what the claim-walk does, and it cannot be
 * copied here: the walk disambiguates nested resource names by scanning ALL of them longest-first, and
 * this function holds one name. Failing to match leaves a duplicate; matching the wrong resource
 * deletes a real outage day, so the narrow rule is the safe one.
 *
 * A missing resource name, or an unparseable timestamp on either side, returns `false` and keeps the
 * synthesized row — not evidence that the day is covered. The same is true past
 * `MAX_INCIDENTS_PER_SERVICE_IN_ARCHIVE`, where this reads a `data.incidents` the accumulator has
 * already truncated — the older feed rows are simply gone and a duplicate can be banked.
 */
export function derivedDayAlreadyBankedFromFeed(
  entries: MonthlyIncidentEntry[],
  // Only the two fields this reads. Narrower than `Incident` on purpose: the #1295 archive patch feeds
  // it a STORED row adapted at the boundary, and a wider parameter would have needed a cast there —
  // which is exactly what would hide a mismatch if this ever started reading a third field.
  inc: Pick<Incident, 'componentNames' | 'startedAt'>,
): boolean {
  const resource = inc.componentNames?.[0]
  if (!resource) return false
  const anchor = Date.parse(inc.startedAt)
  if (Number.isNaN(anchor)) return false
  // ANCHORED, not containment. BetterStack resource names NEST, and `services.ts`'s claim-walk sorts
  // longest-first for exactly that reason. A bare `includes` is strictly wider than the walk it mirrors: the walk credits
  // `"eu.api.helicone.ai — down"` to that resource ONLY, so `helicone.ai`'s day stays unclaimed and IS
  // synthesized — and containment would then throw that row away, re-creating #1292's under-report one
  // door down. `parseRssIncidents` writes these titles as `${component} — down|recovered`
  // (`parsers/betterstack.ts`), so the separator is what makes the match exact.
  const needle = resource.toLowerCase() + ' — '
  const dayStart = anchor - HALF_DAY_MS
  const dayEnd = anchor + HALF_DAY_MS
  return entries.some((e) => {
    if (e.derived) return false // another synthesized row is not feed evidence
    const from = Date.parse(e.startedAt)
    if (Number.isNaN(from)) return false
    // The row's INTERVAL, not its start instant. `services.ts`'s claim-walk steps a feed item from
    // `startedAt` to `resolvedAt` and claims every local day it touches; testing only the start missed
    // a live case — together's `Inkling Small — down` ran 06:14:36Z→07:26:37Z against a local day
    // opening at 07:00Z, so it began 45 min outside the window and ended 26 min inside, and the
    // day-total was banked on top of it. An unresolved row collapses to its start, which is the only
    // instant it is known to occupy.
    const to = Date.parse(e.resolvedAt ?? '')
    const until = Number.isNaN(to) ? from : Math.max(from, to)
    if (until < dayStart || from >= dayEnd) return false
    return (e.title ?? '').toLowerCase().startsWith(needle)
  })
}

/** Accumulate current service incidents into monthly totals. Deduplicates by incident ID.
 *  `suppressions` is only consumed by the #975 phantom prune (an operator-hidden incident must never
 *  be pruned); accumulation itself needs no filtering, since `services` arrives already suppressed.
 *  `null` = the list could not be read → the prune is skipped for this run (fail-closed). */
export function accumulateMonthlyIncidents(
  existing: MonthlyIncidents | null,
  services: ServiceStatus[],
  period: string, // YYYY-MM
  suppressions: SuppressionEntry[] | null,
  onGuardSkip?: (svcId: string, inc: Incident) => void,
  onHold?: (hold: Guard3Hold) => void,
): MonthlyIncidents {
  const base: MonthlyIncidents = existing
    ? { lastUpdated: new Date().toISOString(), services: structuredClone(existing.services) }
    : { lastUpdated: new Date().toISOString(), services: {} }
  for (const data of Object.values(base.services)) {
    if (data.incidents) data.incidents = normalizeIncidentTimes(data.incidents)
  }

  // #975 — reconcile BEFORE accumulating, and outside the per-service `continue` below: a phantom must
  // still be prunable on a cycle where the service reports no incident *for this period* (its only
  // remaining live incidents may be from an earlier month). The prune reads the service's FULL live
  // list, not the period-filtered one, because feed truncation is global rather than per-month.
  const result = prunePhantomIncidents(base, services, suppressions, onHold)

  for (const svc of services) {
    const counted = new Set((svc.incidents ?? []).map((i) => i.id))
    const banked = new Set(result.services[svc.id]?.incidentIds ?? [])
    const incidents = pageIncidents(svc).filter(
      i => (counted.has(i.id) || banked.has(i.id))
        && incidentDay(i).startsWith(period) // #1292 — a derived incident's month comes from its day
        // #1623 — today's synthesized row is live state until its day closes.
        && !(i.derived === 'status_history' && i.accruing),
    )
    if (incidents.length === 0) continue

    if (!result.services[svc.id]) {
      result.services[svc.id] = { count: 0, totalMinutes: 0, longestMinutes: 0, dates: [], incidentIds: [], durations: {}, incidents: [] }
    }
    const data = result.services[svc.id]
    // Ensure durations + incidents map/array exist (backward compat with pre-feature data)
    if (!data.durations) data.durations = {}
    if (!data.incidents) data.incidents = []

    for (const inc of incidents) {
      const dur = inc.duration ? parseDurationMin(inc.duration) : 0
      const finalStatus = mapIncidentStatus(inc.status)

      if (data.incidentIds.includes(inc.id)) {
        const held = data.incidents.find(e => e.id === inc.id)
        if (held && isResolvedWithoutEnd(inc) && held.finalStatus === 'resolved') continue
        // A parser correction can lower a previously fabricated `1m` to unknown (`0` in the
        // accumulator), so this is a delta in either direction — not a resolution-only increase.
        const oldDur = data.durations[inc.id] ?? 0
        if (dur !== oldDur) {
          data.totalMinutes += (dur - oldDur)
          data.durations[inc.id] = dur
          data.longestMinutes = Math.max(0, ...Object.values(data.durations))
        }
        // Update detail entry (status / resolvedAt / durationMin) when the incident has progressed.
        // This lets a still-open incident get its resolvedAt + final status snapshotted on a later
        // accumulator run, without changing dedup behavior.
        const existingDetail = data.incidents.find(e => e.id === inc.id)
        if (existingDetail) {
          existingDetail.durationMin = dur
          existingDetail.finalStatus = finalStatus
          existingDetail.resolvedAt = inc.resolvedAt ?? existingDetail.resolvedAt
          existingDetail.impact = inc.impact ?? existingDetail.impact ?? null // #653 — snapshot/refresh impact
          // #1390 — `startedAt` and `startUnknown` belong to the SAME measured shape as the two fields
          // above and must move with them. `correctIncidentIoImpossibleTimes` produces one of two shapes
          // for a given id depending on whether the status-page HTML was readable THAT cycle (a fetch
          // failure at services.ts's `status-page HTML returned/fetch failed` leg is enough), so an
          // incident can arrive repaired on one tick and anchored on the next. Refreshing half the shape
          // freezes a row that is false in whichever direction it flipped: anchored→repaired left a
          // 140-minute duration on a 0.672-second span still flagged `startUnknown` (so excluded from
          // the avg-recovery divisor it had every right to be in), and repaired→anchored left
          // `durationMin: 0` with NO flag — which is the `"0h 0m"` counted as a real recovery that this
          // whole issue exists to remove. Reproduced on perplexity's live September records.
          existingDetail.startedAt = inc.startedAt
          if (inc.startUnknown) existingDetail.startUnknown = true
          else delete existingDetail.startUnknown
          if (inc.zeroLengthRecord) existingDetail.zeroLengthRecord = true
          else delete existingDetail.zeroLengthRecord
          if (inc.crossEventKey) existingDetail.crossEventKey = inc.crossEventKey // #1859
          if (inc.keptAfterComponentRecovery) existingDetail.keptAfterComponentRecovery = true
          const filed = worstBadgeComponentStatus(existingDetail.badgeComponentStatus, inc.badgeComponentStatus)
          if (filed) existingDetail.badgeComponentStatus = filed
          if (inc.autoMonitor && !existingDetail.autoMonitor) {
            existingDetail.autoMonitor = true
            existingDetail.title = inc.title
          }
          const timeline = compactTimeline(inc)
          if (timeline) existingDetail.timeline = mergeCompactTimelines(existingDetail.timeline, timeline)
          // KNOWN LIMIT, two parts. `data.dates` was banked from the FIRST shape's `incidentDay(inc)`
          // and is not revisited, so a flip crossing a UTC day leaves the banked date stale. And a flip
          // crossing a MONTH never reaches this block at all — the period filter above drops the
          // incident, so the row keeps the first shape entirely and the repaired incident is banked in
          // no month. Both need the old day/month to be removable, which this accumulator cannot do.
        }
        continue
      }

      // #1295 — do not bank a synthesized day-total onto a day this accumulator already holds a
      // FEED-published row for, from the same resource. The live claim-walk cannot prevent this: it
      // asks what the feed says NOW, and BetterStack removes its monitor items retroactively, so a day
      // we banked from RSS in early August reads as unspoken-for weeks later and gets synthesized on
      // top. Both rows are `resolved`, so `prunePhantomIncidents` never touches either.
      if (inc.derived === 'status_history' && derivedDayAlreadyBankedFromFeed(data.incidents, inc)) {
        // Never silent: this drops a measured day from a durable record on a judgement, and
        // `docs/reference/status-determination.md` states the rule (#970/#983). It is also how to
        // confirm in production that the guard fires at all — #1295 exists because a duplicate shipped
        // with no signal.
        console.log(`[monthly-archive] #1295 ${svc.id}: skipping synthesized ${inc.id} (day ${inc.derivedDay}) — the accumulator already holds a feed row for that resource on that day`)
        onGuardSkip?.(svc.id, inc)
        continue
      }

      // New incident
      data.incidentIds.push(inc.id)
      data.durations[inc.id] = dur
      data.count++
      data.totalMinutes += dur
      if (dur > data.longestMinutes) data.longestMinutes = dur
      const timeline = compactTimeline(inc)
      data.incidents.push({
        id: inc.id,
        title: inc.title,
        startedAt: inc.startedAt,
        resolvedAt: inc.resolvedAt ?? null,
        durationMin: dur,
        finalStatus,
        impact: inc.impact ?? null, // #653 — for archive-window estimate-uptime weighting
        ...(inc.autoMonitor ? { autoMonitor: true } : {}),
        ...(inc.derived ? { derived: inc.derived, ...(inc.derivedDay ? { derivedDay: inc.derivedDay } : {}) } : {}), // #1292 — guard + the exact day survive the round-trip
        ...(inc.startUnknown ? { startUnknown: true } : {}), // #1390 — so the frozen row can still say "unknown", not "0 minutes"
        ...(inc.zeroLengthRecord ? { zeroLengthRecord: true } : {}), // #1480 — so it is not told the #1390 story on read
        ...(inc.crossEventKey ? { crossEventKey: inc.crossEventKey } : {}), // #1859
        ...(inc.keptAfterComponentRecovery ? { keptAfterComponentRecovery: true as const } : {}),
        ...(inc.badgeComponentStatus ? { badgeComponentStatus: inc.badgeComponentStatus } : {}),
        ...(timeline ? { timeline } : {}),
      })

      const date = incidentDay(inc)
      if (!data.dates.includes(date)) data.dates.push(date)
    }

    // Cap incident detail to the most-recent N (oldest dropped first). Aggregate fields
    // (count / totalMinutes / longestMinutes) intentionally keep counting truncated entries
    // — only the per-incident detail loses tail items when the cap binds. dedup state in
    // incidentIds / durations is also preserved untruncated so a re-accumulation pass for an
    // already-counted-but-truncated incident still updates its aggregate, just without
    // re-adding it to the detail array.
    if (data.incidents.length > MAX_INCIDENTS_PER_SERVICE_IN_ARCHIVE) {
      data.incidents.sort((a, b) => a.startedAt.localeCompare(b.startedAt))
      data.incidents.splice(0, data.incidents.length - MAX_INCIDENTS_PER_SERVICE_IN_ARCHIVE)
    }
  }

  return result
}

/** A synthesized day the #1295 guard declined to bank, kept so the firing outlives the 7-day logs. */
export interface GuardSkipRecord { svc: string; id: string; day: string; firstSeen: string }

export const guardSkipKey = (period: string): string => `incidents:monthly-guard:${period}`
export const GUARD_SKIP_TTL_SECONDS = 90 * 86400
export const GUARD_SKIP_MAX = 200

/** Pure. Adds the skips not already recorded (keyed by service + incident id), up to `GUARD_SKIP_MAX`. */
export function mergeGuardSkips(
  existing: GuardSkipRecord[] | null,
  skips: ReadonlyArray<{ svc: string; id: string; day: string }>,
  nowIso: string,
): { list: GuardSkipRecord[]; added: number } {
  const list = existing ? [...existing] : []
  const seen = new Set(list.map((r) => `${r.svc}|${r.id}`))
  let added = 0
  for (const s of skips) {
    const k = `${s.svc}|${s.id}`
    if (seen.has(k) || list.length >= GUARD_SKIP_MAX) continue
    seen.add(k)
    list.push({ svc: s.svc, id: s.id, day: s.day, firstSeen: nowIso })
    added++
  }
  return { list, added }
}

/** Pure. How many skips a stored record holds; anything unreadable counts as none. */
export function countGuardSkips(raw: string | null): number {
  if (!raw) return 0
  try {
    const parsed: unknown = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed.length : 0
  } catch {
    return 0
  }
}

/** The daily summary's count: this month's record plus last month's, for `today` (YYYY-MM-DD).
 *  null when either read throws. */
export async function readGuardSkipCount(kv: KVNamespace, today: string): Promise<number | null> {
  const lastMonth = new Date(Date.UTC(Number(today.slice(0, 4)), Number(today.slice(5, 7)) - 2, 1)).toISOString().slice(0, 7)
  try {
    const [thisRaw, lastRaw] = await Promise.all([kv.get(guardSkipKey(today.slice(0, 7))), kv.get(guardSkipKey(lastMonth))])
    return countGuardSkips(thisRaw) + countGuardSkips(lastRaw)
  } catch (err) {
    console.warn('[daily-summary] guard-skip read failed:', err instanceof Error ? err.message : err)
    return null
  }
}

export const GUARD3_HOLD_LOG_MAX = 10

export function formatGuard3Holds(holds: ReadonlyArray<Guard3Hold>): string | null {
  if (holds.length === 0) return null
  const shown = holds.slice(0, GUARD3_HOLD_LOG_MAX).map((h) => `${h.svcId}/${h.id} "${h.title}" (started ${h.startedAt}, oldest live start considered ${h.oldestLiveStart})`)
  const more = holds.length > shown.length ? ` … +${holds.length - shown.length} more` : ''
  return `[monthly-archive] #1154 phantom prune held ${holds.length} unresolved ${holds.length === 1 ? 'entry' : 'entries'} absent from the live list: ${shown.join('; ')}${more}`
}

export interface Guard3HoldRecord { svc: string; id: string; title: string; startedAt: string; firstSeen: string }

export const guard3HoldKey = (period: string): string => `incidents:monthly-guard3:${period}`
export const GUARD3_HOLD_TTL_SECONDS = 90 * 86400
export const GUARD3_HOLD_RECORD_MAX = 50

export function mergeGuard3Holds(
  existing: Guard3HoldRecord[] | null,
  holds: ReadonlyArray<Guard3Hold>,
  nowIso: string,
): { list: Guard3HoldRecord[]; added: number } {
  const list = existing ? [...existing] : []
  const seen = new Set(list.map((r) => `${r.svc}|${r.id}`))
  let added = 0
  for (const h of holds) {
    const k = `${h.svcId}|${h.id}`
    if (seen.has(k) || list.length >= GUARD3_HOLD_RECORD_MAX) continue
    seen.add(k)
    list.push({ svc: h.svcId, id: h.id, title: h.title, startedAt: h.startedAt, firstSeen: nowIso })
    added++
  }
  return { list, added }
}

export function parseGuard3HoldRecords(raw: string | null): Guard3HoldRecord[] {
  if (!raw) return []
  try {
    const parsed: unknown = JSON.parse(raw)
    return Array.isArray(parsed)
      ? parsed.filter((r): r is Guard3HoldRecord => !!r && typeof r.svc === 'string' && typeof r.id === 'string' && typeof r.firstSeen === 'string')
      : []
  } catch {
    return []
  }
}

export async function readGuard3Holds(kv: KVNamespace, today: string): Promise<Guard3HoldRecord[] | null> {
  const lastMonth = new Date(Date.UTC(Number(today.slice(0, 4)), Number(today.slice(5, 7)) - 2, 1)).toISOString().slice(0, 7)
  try {
    const [thisRaw, lastRaw] = await Promise.all([kv.get(guard3HoldKey(today.slice(0, 7))), kv.get(guard3HoldKey(lastMonth))])
    return [...parseGuard3HoldRecords(lastRaw), ...parseGuard3HoldRecords(thisRaw)]
  } catch (err) {
    console.warn('[daily-summary] guard-3 hold read failed:', err instanceof Error ? err.message : err)
    return null
  }
}

async function recordGuard3Holds(kv: KVNamespace, period: string, holds: ReadonlyArray<Guard3Hold>, now: Date): Promise<void> {
  if (holds.length === 0) return
  const key = guard3HoldKey(period)
  try {
    const { list, added } = mergeGuard3Holds(parseGuard3HoldRecords(await kv.get(key)), holds, now.toISOString())
    if (added > 0) await kvPut(kv, key, JSON.stringify(list), { expirationTtl: GUARD3_HOLD_TTL_SECONDS })
  } catch (err) {
    console.warn(`[monthly-archive] #1154 guard-3 hold record failed for ${period}:`, err instanceof Error ? err.message : String(err))
  }
}

/** Best-effort: a failure here must never affect the accumulation that called it. Reads once per
 *  cycle that skipped something, writes only when a skip is new. */
async function recordGuardSkips(
  kv: KVNamespace,
  period: string,
  skips: ReadonlyArray<{ svc: string; id: string; day: string }>,
  now: Date,
): Promise<void> {
  if (skips.length === 0) return
  const key = guardSkipKey(period)
  try {
    const raw = await kv.get(key)
    let existing: GuardSkipRecord[] | null = null
    if (raw) {
      try {
        const parsed: unknown = JSON.parse(raw)
        if (Array.isArray(parsed)) existing = parsed as GuardSkipRecord[]
      } catch { /* unreadable → start the record over */ }
    }
    const { list, added } = mergeGuardSkips(existing, skips, now.toISOString())
    if (added > 0) await kvPut(kv, key, JSON.stringify(list), { expirationTtl: GUARD_SKIP_TTL_SECONDS })
  } catch (err) {
    console.warn(`[monthly-archive] #1295 guard-skip record failed for ${period}:`, err instanceof Error ? err.message : String(err))
  }
}

/** #1627 — on the first UTC day of a month, the previous month and each service's synthesized rows
 *  only: a west-of-UTC page closes its last local day after the UTC month has turned, so that row
 *  can only be banked by a pass over the month it belongs to. Feed rows are left out, so the pass
 *  gives `prunePhantomIncidents` no live evidence and it prunes nothing. */
export function previousMonthDerivedPass(services: ServiceStatus[], now: Date): { month: string; services: ServiceStatus[] } | null {
  if (now.getUTCDate() !== 1) return null
  const month = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1)).toISOString().slice(0, 7)
  const derivedOnly = services
    .map((s) => ({ ...s, incidents: (s.incidents ?? []).filter((i) => i.derived === 'status_history') }))
    .filter((s) => s.incidents.length > 0)
  return derivedOnly.length > 0 ? { month, services: derivedOnly } : null
}

/** #1627 — the 5-minute cron's accumulation: the current UTC month, then `previousMonthDerivedPass`. */
export async function accumulateCurrentAndPreviousMonth(kv: KVNamespace, services: ServiceStatus[], now: Date): Promise<void> {
  await accumulateIncidentsOnlyIfChanged(kv, services, now.toISOString().slice(0, 7), now)
  const prev = previousMonthDerivedPass(services, now)
  if (prev) await accumulateIncidentsOnlyIfChanged(kv, prev.services, prev.month, now)
}

/** #1627 — true while the previous month's `archive:monthly` is not built yet: the 1st, until the
 *  12:00Z build and its 13:00Z catch-up have both had their window. */
export function previousMonthArchivePending(now: Date): boolean {
  return now.getUTCDate() === 1 && now.getUTCHours() < 14
}

/** #587 — read `incidents:monthly:{month}`, accumulate the current services onto it, and write
 *  back ONLY when the incident data actually changed.
 *
 *  Designed to run on the every-5-minute alert cron (not just the daily summary), so a short-lived
 *  or RSS-sourced incident (Azure/Bedrock) that fires an alert is captured before it ages out of
 *  the upstream feed — the daily-only cadence missed those, leaving the dashboard 90-day filter +
 *  monthly archive blind to an incident that AIWatch alerted on.
 *
 *  Write-budget guard: `accumulateMonthlyIncidents` always stamps a fresh `lastUpdated`, so a full
 *  JSON compare would never match. We compare the `services` payload only — when no incident data
 *  changed (the overwhelmingly common 5-min case) we skip the write entirely. dedup-by-id inside
 *  `accumulateMonthlyIncidents` keeps it idempotent, so repeated 5-min runs never double-count. */
export async function accumulateIncidentsOnlyIfChanged(
  kv: KVNamespace,
  services: ServiceStatus[],
  month: string, // YYYY-MM
  now: Date = new Date(), // injectable so a test isn't coupled to the real wall-clock month
): Promise<'unchanged' | 'written' | 'failed'> {
  const incKey = `incidents:monthly:${month}`
  // #975 — a THROWN KV get must not be collapsed into "no accumulator yet". `existing = null` makes
  // `accumulateMonthlyIncidents` rebuild the month from this cycle alone, and since the JSON compare
  // then differs, that stripped object is WRITTEN — silently destroying the month's history on a
  // single transient read blip. Only a genuinely absent key (null, first write of the month) may
  // legitimately start from scratch; a read error aborts the cycle and retries in 5 minutes.
  let existingRaw: string | null
  try {
    existingRaw = await kv.get(incKey)
  } catch (err) {
    console.error(`[monthly-archive] ${incKey} read failed — skipping accumulation this cycle:`, err instanceof Error ? err.message : String(err))
    return 'failed'
  }
  let existing: MonthlyIncidents | null = null
  if (existingRaw) {
    try { existing = JSON.parse(existingRaw) } catch { existing = null /* corrupt → rebuild from current */ }
  }
  // #975 — a suppressed-but-unresolved incident is absent from `services` by policy (fetchAllServices
  // applies suppressions), and the prune must not mistake that for an upstream deletion and erase it.
  // `…OrNull` rather than `readSuppressions`/`readSuppressionsFresh` NOT for freshness — the prune
  // needs 3 runs (~15 min) to act, so a 60s-cached list is current enough — but because both siblings
  // collapse a KV read/parse failure to `[]` (or a stale cache), i.e. to "nothing is hidden". A
  // destructive caller must be able to tell that apart, and `null` disables the prune for this run.
  const suppressions = await readSuppressionsFreshOrNull(kv)
  const guardSkips: Array<{ svc: string; id: string; day: string }> = []
  const holds: Guard3Hold[] = []
  const updated = accumulateMonthlyIncidents(existing, services, month, suppressions, (svc, inc) => {
    guardSkips.push({ svc, id: inc.id, day: inc.derivedDay ?? '' })
  }, (hold) => holds.push(hold))
  if (now.getUTCMinutes() < 5) {
    const line = formatGuard3Holds(holds)
    if (line) console.warn(line)
  }
  // A skip by itself changes nothing, so this must run before the `unchanged` return.
  await recordGuardSkips(kv, month, guardSkips, now)
  await recordGuard3Holds(kv, month, holds, now)
  // Compare incident payload only — `lastUpdated` is bumped every call, so a whole-object compare
  // would always differ. No service-payload change → nothing to persist → skip the write.
  const existingServices = existing ? JSON.stringify(existing.services) : null
  if (existingServices === JSON.stringify(updated.services)) return 'unchanged'
  const ok = await kvPut(kv, incKey, JSON.stringify(updated), { expirationTtl: 60 * 86400 })
  if (!ok) return 'failed'
  // #1106 — the prune above is the LAST moment we hold a provider-deleted incident's title + start
  // time, so record a tombstone for the notification channels that already announced it (Discord had
  // no resolved branch to take, and the RSS `:resolved` item has no live incident to render from).
  // Only after the accumulator write LANDED. Not a double-announce guard — `alerted:wd:{incId}` (7d)
  // already prevents that — but a consistency one: an unpersisted prune leaves the incident still
  // present in the accumulator, so `/api/report` and the dashboard's 30/90-day list would keep
  // rendering it as an ongoing row while Discord and Slack announced it withdrawn.
  // Hoisted out of the try so the catch can NAME what was affected. After this cycle those ids exist
  // nowhere else — the accumulator row is already pruned, so `diffPrunedIncidents` can never
  // re-derive them — and a bare "capture failed" would leave the loss unreconstructible.
  let tombstones: WithdrawnIncident[] = []
  try {
    tombstones = diffPrunedIncidents(existing, updated, now.toISOString())
    if (tombstones.length > 0) {
      await appendWithdrawn(kv, tombstones, now.getTime())
      // #1106 Part 5 — the tombstone above is 6d; this is the durable record that the withdrawal
      // happened at all. Written AFTER the roster so a KV failure here can never cost the notice
      // itself, and unconditionally on the roster's own outcome: a withdrawal that failed to notify
      // is precisely the case the log has to preserve.
      await recordWithdrawalsPruned(kv, tombstones)
    }
  } catch (err) {
    // Never let the notification-side bookkeeping fail the accumulation it rides on. Both stages are
    // named because either can throw and the consequences differ — a roster failure costs the ⚪
    // notice itself, a durable-log failure costs only the record of it.
    console.error(
      '[monthly-archive] #1106 withdrawal bookkeeping failed (tombstone roster and/or durable log):',
      tombstones.map((w) => `${w.svcId}/${w.incId}`).join(', ') || '(ids unavailable — the diff itself threw)',
      err instanceof Error ? err.message : err,
    )
  }
  return 'written'
}

/**
 * Reconcile an archive candidate with recovery outcomes retained outside the
 * short-lived monthly accumulator. Incidents stay in their start month: this
 * only fills the final outcome for an already-attributed row.
 */
export function reconcileMonthlyIncidentResolutions(
  existing: MonthlyIncidents,
  historyByService: Record<string, IncidentHistoryRecord[]>,
): MonthlyIncidents {
  let changed = false
  const services: Record<string, MonthlyIncidentServiceData> = {}

  for (const [svcId, data] of Object.entries(existing.services)) {
    const outcomes = new Map((historyByService[svcId] ?? []).map(record => [record.incId, record]))
    const incidents = data.incidents?.map((entry) => {
      if (entry.finalStatus === 'resolved') return entry
      const outcome = outcomes.get(entry.id)
      if (!outcome) return entry
      changed = true
      return {
        ...entry,
        finalStatus: 'resolved' as const,
        resolvedAt: outcome.resolvedAt,
        durationMin: outcome.durationMin,
      }
    })
    if (!incidents || incidents.every((entry, index) => entry === data.incidents?.[index])) {
      services[svcId] = data
      continue
    }
    // Recompute from `durations`, matching the sibling transforms (filterSuppressedFromMonthly,
    // applyDurationOverrides) — correct because `durations` is always the complete population for
    // every input this function sees: the live accumulator's own dedup state (`incidentIds`/
    // `durations`) is never capped, and monthlyIncidentsFromArchive skips recovering any service whose
    // archived detail wasn't the full population to begin with.
    const durations = { ...(data.durations ?? {}) }
    for (const entry of incidents) durations[entry.id] = entry.durationMin
    const durationValues = Object.values(durations)
    services[svcId] = {
      ...data,
      incidents,
      durations,
      totalMinutes: durationValues.reduce((total, duration) => total + duration, 0),
      longestMinutes: durationValues.reduce((longest, duration) => Math.max(longest, duration), 0),
    }
  }

  return changed ? { ...existing, services } : existing
}

/** Rebuild input for an expired `incidents:monthly` key, recovered from the permanent archive's own
 * per-incident rows. A service whose archived detail doesn't cover its full stored count is skipped
 * entirely rather than recovered partially — see the comment at the skip below. */
export function monthlyIncidentsFromArchive(archive: MonthlyArchive | null | undefined): MonthlyIncidents | null {
  const source = archive?.services
  if (!source) return null
  const services: Record<string, MonthlyIncidentServiceData> = {}
  for (const [svcId, svc] of Object.entries(source)) {
    if (!svc.incidentList?.length) continue
    const incidents = svc.incidentList.map(stripInternalFields)
    // #1537 — the archive never stored the live accumulator's UNCAPPED `durations`/`incidentIds` map,
    // only the capped `incidentList` (plus the three summary fields). `filterSuppressedFromMonthly` and
    // `applyDurationOverrides` — shared with the live accumulator, where that map is always complete —
    // have no way to tell a genuinely-complete `durations` apart from one that only covers what fit in
    // the cap, and recompute totals from it unconditionally; handing them a service whose `count`
    // exceeds what `durations` holds corrupts the published total the moment either one touches it
    // (reproduced: a no-op override replaying the archive's own stored value collapsed totalDowntimeMin
    // from 5000 to 15). Rather than trying to make a partial view safe for three different downstream
    // readers, skip recovering this ONE service: no partial object is ever produced, so nothing
    // downstream can read it inconsistently. A late rebuild of a month with such a service falls back
    // to exactly the pre-#1537 behavior for that service alone: the #1260 census guard sees its incidents
    // vanish and refuses (409) unless forced, same as before this function existed.
    if (typeof svc.incidents === 'number' && svc.incidents > incidents.length) {
      console.warn(`[monthly-archive] #1537 ${svcId}: rebuild input skipped — archive truncated to ${incidents.length}/${svc.incidents} incidents, recovering it would hand a later suppression/override/reconcile step an incomplete population`)
      continue
    }
    const durations = Object.fromEntries(incidents.map(entry => [entry.id, entry.durationMin]))
    const durationValues = Object.values(durations)
    services[svcId] = {
      count: incidents.length,
      totalMinutes: durationValues.reduce((total, duration) => total + duration, 0),
      longestMinutes: durationValues.reduce((longest, duration) => Math.max(longest, duration), 0),
      dates: [],
      incidentIds: incidents.map(entry => entry.id),
      durations,
      incidents,
    }
  }
  return Object.keys(services).length > 0 ? { lastUpdated: archive.generatedAt, services } : null
}

async function reconcileWithDurableIncidentHistory(
  kv: KVNamespace,
  incidentData: MonthlyIncidents,
): Promise<MonthlyIncidents> {
  const unresolvedServiceIds = Object.entries(incidentData.services)
    .filter(([, data]) => data.incidents?.some(entry => entry.finalStatus !== 'resolved'))
    .map(([svcId]) => svcId)
  if (unresolvedServiceIds.length === 0) return incidentData
  const histories = await Promise.all(unresolvedServiceIds.map(async (svcId) => [svcId, await readIncidentHistory(kv, svcId)] as const))
  return reconcileMonthlyIncidentResolutions(incidentData, Object.fromEntries(histories))
}

/** #587 mid-month — synthesize a PARTIAL archive (incidentList and completeness) from the live
 *  `incidents:monthly:{month}` accumulator. Lets the dashboard 90-day filter show a CURRENT-month
 *  incident that already rolled out of the upstream live feed, BEFORE the real archive is built
 *  (cron, 1st of next month). Read-only over the accumulator — does NOT write/rebuild
 *  archive:monthly, so it cannot race the daily-summary accumulator write (the reason the frontend
 *  historically excluded the current month). The accumulator already stores per-service
 *  MonthlyIncidentEntry[], so the emitted incidentList shape matches buildMonthlyArchive verbatim
 *  (frontend `mergeArchiveIntoMap` reads `archive.services[id].incidentList`; live wins on id
 *  collision, so an active incident still shown by /api/status is never double-rendered). */
export function buildPartialIncidentArchive(
  period: string,
  incidentData: MonthlyIncidents | null,
): { period: string; partial: true; incidentListComplete: boolean; services: Record<string, { incidentList: MonthlyIncidentEntry[] }> } {
  const services: Record<string, { incidentList: MonthlyIncidentEntry[] }> = {}
  for (const [id, svc] of Object.entries(incidentData?.services ?? {})) {
    if (svc?.incidents && svc.incidents.length > 0) {
      services[id] = { incidentList: svc.incidents.map(stripInternalFields) }
    }
  }
  const incidentListComplete = Object.values(incidentData?.services ?? {}).every(svc => Number.isInteger(svc.count) && svc.count >= 0 && svc.count === (svc.incidents?.length ?? 0))
  return { period, partial: true, incidentListComplete, services }
}

/** Map a runtime ServiceStatus.incidents[].status to the archive's finalStatus enum.
 *  Defaults to 'investigating' when the upstream emits a value the archive doesn't
 *  recognize (defensive against future status-page schema additions). */
function mapIncidentStatus(s: Incident['status']): MonthlyIncidentEntry['finalStatus'] {
  if (s === 'resolved' || s === 'monitoring' || s === 'identified' || s === 'investigating') return s
  return 'investigating'
}

// ── Duration parsing ──────────────────────────────────────────────────

/** Parse duration string (e.g., "2h 30m", "45m", "3h") to minutes. Exported for testing. */
export function parseDurationMin(d: string): number {
  if (!d) return 0
  const h = d.includes('h') ? parseInt(d.split('h')[0]) : 0
  const afterH = d.includes('h') ? d.split('h')[1]?.trim() : d
  const m = afterH && afterH.includes('m') ? parseInt(afterH.replace('m', '').trim()) : 0
  const result = (isNaN(h) ? 0 : h) * 60 + (isNaN(m) ? 0 : m)
  return result
}

// ── Uptime / Latency computation ─────────────────────────────────────

// #605 — the live daily:{date} value also carries per-component daily counters (index.ts
// accumulateComponentCounters); Phase 2 reads them into per-component monthly uptime.
// #1017 — kept manually in sync with index.ts's DailyCounters (not shared/imported — same as before
// this field was added; see that type for the field's full rationale).
type DailyCounters = Record<string, {
  ok: number
  total: number
  officialUptime?: number | null
  officialUptimeWindowDays?: number | null
  components?: Record<string, { ok: number; total: number; name: string }>
  // Declared for type accuracy against the real `daily:`/`history:` KV shape (uptime-archive.ts's
  // readArchivedWeightedOutageSec reads it directly by key, bypassing this file). Not yet consumed by
  // any monthly aggregation in this file.
  weightedOutageSec?: number | null
}>

/** How many of the month's FINAL days may supply the "as of month end" official uptime. A value last
 *  observed earlier than this is not month-end data — it is residue (#951). Three days tolerates a
 *  transient status-page fetch failure on the last day (the snapshot is the day's last cron cycle)
 *  without tolerating a source that went away mid-month. */
export const OFFICIAL_UPTIME_TAIL_DAYS = 3

/** #1835 — the per-cycle daily-counter snapshot `computeMonthlyOfficialUptime` reads back. */
export function officialUptimeSnapshot(s: { uptime30d?: number | null; uptimeWindowDays?: number | null }) {
  return { officialUptime: s.uptime30d ?? null, officialUptimeWindowDays: s.uptimeWindowDays ?? null }
}

/** #586 — per-service "Official Uptime" for the month: the status-page rolling-30d value as of the
 *  LATEST day in the window (≈ the month, since uptime30d trails 30 days). Reads the per-cycle daily
 *  snapshots (DailyCounters.officialUptime) rather than a one-shot build-time snapshot, so it stays
 *  month-accurate and survives a later rebuild. Omits a service when no day carried a value (months
 *  before this shipped, or a service that publishes no metric) → the caller falls back to null.
 *
 *  #951 — "as of the LATEST day" is now what the code actually does. It used to scan every day and keep
 *  the last NON-NULL value, so a figure last seen on the 17th was still reported as the month's official
 *  uptime even though the source published nothing for the final two weeks. That is how the pre-#713
 *  incident-derived ESTIMATE (removed 2026-06-19; the daily counter stores `uptime30d` without its
 *  `uptimeSource`, so an estimate is indistinguishable from an official %) stamped a fabricated
 *  "Official · 100.00%" on Stability/ElevenLabs/Replicate for all of June 2026 — and how Character.AI
 *  kept a real-but-dead 99.58% after its status page was deactivated (#689/#800). Only the final
 *  OFFICIAL_UPTIME_TAIL_DAYS days with data can supply the value now.
 *
 *  #1835 — a snapshot computed over fewer days than the 30-day window (`officialUptimeWindowDays`) is
 *  not that rolling value either, so it supplies nothing. */
export function computeMonthlyOfficialUptime(
  dailyData: Record<string, DailyCounters>,
): Record<string, number> {
  const result: Record<string, number> = {}
  const dates = Object.keys(dailyData).sort()
  const tail = dates.slice(-OFFICIAL_UPTIME_TAIL_DAYS)
  for (const date of tail) { // ascending → later dates overwrite (most-recent wins)
    for (const [id, c] of Object.entries(dailyData[date])) {
      if (c.officialUptime !== null && c.officialUptime !== undefined && c.officialUptimeWindowDays == null) result[id] = c.officialUptime
    }
  }
  return result
}

/** #951 — SECOND line of defence, after `computeMonthlyOfficialUptime` narrowed the value to the
 *  month's final days. The archive's "Official Uptime" DISPLAY must agree with what the Score actually
 *  consumed, or the report prints "Official · 100.00%" beside a score rescaled over /60 as if no
 *  uptime existed. `scoreConfidence === 'high'` ⟺ `score.ts` `hasUptime` ⟺ the 40-pt uptime component
 *  was included.
 *
 *  The two signals can legitimately disagree, and the disagreement is worth surfacing rather than
 *  silently resolving. The month-end value comes from the daily snapshots; `scoreConfidence` comes from
 *  ONE read of `services:latest` on build day. If a status-page fetch happened to fail on that read,
 *  a service that published uptime all month reads `medium` and loses its figure. That is a real way to
 *  discard correct data, so we warn — the same class of silent drop this whole issue is about. We still
 *  withhold the number (a displayed uptime beside a `/60` score is the contradiction #951 exists to
 *  remove), but the operator can see it happened; the archived `score` is wrong in that case too.
 *
 *  `scoreSvc === undefined` means `services:latest` was unreadable (index.ts logs the parse failure and
 *  passes an empty scoreData). Do NOT null everything then: the month-end daily snapshots stand on their
 *  own, and there is no score to contradict. This is what the pre-#951 code did — tying officialUptime
 *  to scoreData would let one parse failure erase every service's uptime from an archive the cron never
 *  rebuilds (it only builds when the entry is absent).
 *
 *  Historical archives written before this shipped still carry the contaminated values and are corrected
 *  out-of-band — do NOT reach for `/api/admin/rebuild-archive`. It is not idempotent (it re-snapshots
 *  `score` from the CURRENT `services:latest`). Patch the `archive:{period}` KV entry directly instead. */
export function resolveArchiveOfficialUptime(
  monthEndValue: number | undefined,
  scoreSvc: ArchiveScoreInput | undefined,
): number | null {
  if (!scoreSvc) return monthEndValue ?? null
  // #1016 — emit the MONTH-END daily snapshot ONLY; never fall back to a live `services:latest` value.
  // The rebuild path re-snapshots today's `uptime30d` into a frozen month, so a null month-end value used
  // to fall back to today's LIVE figure — "Official · 100%" beside a monthlyScore that had dropped the
  // uptime component (openrouter, June 2026). A month with no snapshot now correctly reads null.
  if (scoreSvc.scoreConfidence == null) {
    // Both production callers pass it; this only guards an external caller. Confidence unknown → we can't
    // confirm the Score consumed an uptime, so surface the month-end snapshot at most (never a live value).
    console.warn(`[monthly-archive] ${scoreSvc.id}: scoreData omits scoreConfidence — emitting the month-end snapshot only`)
    return monthEndValue ?? null
  }
  if (scoreSvc.scoreConfidence !== 'high') {
    if (monthEndValue != null) {
      console.warn(
        `[monthly-archive] ${scoreSvc.id}: withholding month-end official uptime ${monthEndValue} — ` +
        `build-time scoreConfidence=${scoreSvc.scoreConfidence} (uptime30d was null when the Score was ` +
        `snapshotted, so the archived score is a /60 rescale). Transient status-page failure on build day?`,
      )
    }
    return null
  }
  return monthEndValue ?? null
}

/** Compute per-service uptime% from daily counters */
export function computeMonthlyUptime(
  dailyData: Record<string, DailyCounters>,
): Record<string, number> {
  const totals: Record<string, { ok: number; total: number }> = {}
  for (const counters of Object.values(dailyData)) {
    for (const [id, { ok, total }] of Object.entries(counters)) {
      if (!totals[id]) totals[id] = { ok: 0, total: 0 }
      totals[id].ok += ok
      totals[id].total += total
    }
  }
  const result: Record<string, number> = {}
  for (const [id, { ok, total }] of Object.entries(totals)) {
    result[id] = total > 0 ? Math.round((ok / total) * 10000) / 100 : 0
  }
  return result
}

/** #605 Phase 2 — per-component monthly uptime%, per service, from the accumulated daily
 *  component counters. Sorted **least-reliable first** (the report's "which component was the
 *  weakest link this month" angle). Services with no per-component data are omitted. */
export function computeMonthlyComponentUptime(
  dailyData: Record<string, DailyCounters>,
): Record<string, Array<{ id: string; name: string; uptime: number }>> {
  // svcId → compId → accumulated {ok,total,name}
  const totals: Record<string, Record<string, { ok: number; total: number; name: string }>> = {}
  for (const counters of Object.values(dailyData)) {
    for (const [svcId, entry] of Object.entries(counters)) {
      if (!entry.components) continue
      const svc = (totals[svcId] ??= {})
      for (const [compId, c] of Object.entries(entry.components)) {
        const cc = (svc[compId] ??= { ok: 0, total: 0, name: c.name })
        cc.ok += c.ok
        cc.total += c.total
        cc.name = c.name // latest display name
      }
    }
  }
  const result: Record<string, Array<{ id: string; name: string; uptime: number }>> = {}
  for (const [svcId, comps] of Object.entries(totals)) {
    const arr = Object.entries(comps)
      // Drop zero-sample components (unlike computeMonthlyUptime's `total===0 → 0`): a component with
      // no samples shouldn't appear as a misleading 0% in the "weakest component" table.
      .filter(([, c]) => c.total > 0)
      .map(([id, c]) => ({ id, name: c.name, uptime: Math.round((c.ok / c.total) * 10000) / 100 }))
      .sort((a, b) => a.uptime - b.uptime || a.name.localeCompare(b.name)) // ties → name asc (stable)
    if (arr.length > 0) result[svcId] = arr
  }
  return result
}

/** #605 Phase 3 — curate the aggregated per-component uptime down to the service's DISPLAY set,
 *  applying the SAME selection `resolveSvcComponents` uses live (services.ts): `displayAllComponents`
 *  → all minus `componentDenylist` (by name); else the `displayComponentIds` / `statusComponentIds`
 *  allowlist. So the report shows only reliability-relevant surfaces, NOT billing/compliance noise
 *  (e.g. OpenAI's FedRAMP component at 42% would otherwise read as "OpenAI 42% uptime"). Returns
 *  `undefined` (→ the `components` field is omitted) when there's no display config or <2 survive —
 *  a one-row breakdown adds nothing. Pure + unit-tested; keeps the least-reliable-first order. */
// Pick (not a hand-written struct) so a rename of any of these fields on ServiceConfig breaks
// the build here instead of silently diverging the report's curation from the dashboard's
// (mirrors StatusResolverConfig in services.ts). #605 Phase 3.
type ComponentDisplayConfig = Pick<ServiceConfig, 'displayComponentIds' | 'statusComponentIds' | 'displayAllComponents' | 'componentDenylist'>
export function curateComponentUptime(
  components: Array<{ id: string; name: string; uptime: number }> | undefined,
  config: ComponentDisplayConfig | undefined,
): Array<{ id: string; name: string; uptime: number }> | undefined {
  if (!components || components.length === 0 || !config) return undefined
  let kept: typeof components
  if (config.displayAllComponents) {
    const deny = new Set((config.componentDenylist ?? []).map((n: string) => n.toLowerCase()))
    kept = components.filter((c) => !deny.has(c.name.toLowerCase()))
  } else {
    const ids = config.displayComponentIds ?? config.statusComponentIds
    if (!ids || ids.length === 0) return undefined
    const idSet = new Set(ids)
    kept = components.filter((c) => idSet.has(c.id))
  }
  return kept.length >= 2 ? kept : undefined
}

const PROBED_IDS = new Set(PROBE_TARGETS.map((t) => t.id))

/**
 * PURE. #1002 / aiwatch-reports#76 — the Responsiveness inputs **`monthlyScore` was computed from**, or
 * null when it scored no Responsiveness component. The canonical rationale for both new fields.
 *
 * WHY NOT the sibling latency fields. `computeMonthlyLatency`/`computeMonthlyLatencyStats` mean every
 * day's p75/p95, dropping only days with a non-positive value, and key by the service's OWN id. The
 * Score never sees those. Responsiveness reads `summariesFromDailyData`, which first drops partial days
 * (<200 snapshots), spike-dominated days (≥50%) and extreme-spread days (p95/p50 > 10×), needs ≥2
 * survivors, and is keyed by the PROBE's id. So the two genuinely differ, and publishing the mean as
 * "the Responsiveness input" — aiwatch-reports#76's original proposal — would relabel a figure the
 * Score never read, which is the defect that issue exists to fix.
 *
 * WHY DELEGATE to `classifyProbe` rather than re-derive "is this probe scorable?" from PROBED_IDS +
 * validDays + p50: the predicate is subtle ('insufficient' means probed-but-unscorable — it costs a
 * confidence penalty yet yields NO component), and computeMonthlyScore asks the identical question
 * further down this file. A second copy would drift silently into publishing a p50 the Score ignored.
 * Sharing it makes display ≡ score true by construction.
 *
 * The anchor is **`monthlyScore`, not `score`** — the archive carries both, and `score` is a build-day
 * snapshot of the LIVE rolling-30d figure whose Responsiveness came from a different (7-day) summary
 * with a different p50. So this is #951's display ≡ score rule pointed at the month-scoped score. It
 * holds for the report only because #993 moved it onto `monthlyScore` — adopted reports-side in
 * aiwatch-reports PR #82, which resolves it at each of the THREE archive-load paths that read services
 * raw. So a fourth read path added later would skip the normalization and render these beside a raw
 * `score`, quietly breaking the guarantee.
 *
 * `resolveProbeId` (#883): an inheriting service (claudecode→claude, codex→openai) is scored on its
 * PARENT's probe, so that is the p50 that moved its Score — even though its own `avgLatencyMs`, keyed
 * by its own id, is null. A consumer filtering the table on `avgLatencyMs` therefore drops the very
 * services this inheritance exists to serve; filter on this field instead.
 */
export function resolveArchiveProbeSummary(
  serviceId: string,
  monthlySummaries: Map<string, ProbeSummary>,
): { p50LatencyMs: number; cvCombined: number } | null {
  const probeId = resolveProbeId(serviceId)
  const probe = classifyProbe(probeId, PROBED_IDS.has(probeId), monthlySummaries)
  if (probe.kind !== 'available') return null
  return { p50LatencyMs: probe.summary.p50, cvCombined: probe.summary.cvCombined }
}

/** Format integer minutes back to the "Xh Ym" string score.ts's MTTR parser expects (lossless). */
function minutesToDurationString(mins: number): string {
  return `${Math.floor(mins / 60)}h ${mins % 60}m`
}

/**
 * A calendar-month AIWatch Score (#993). PURE. Runs the SAME `calculateAIWatchScore` the live path
 * uses, but over an explicit month window: the month's incidents (adapted from the archived
 * per-incident entries), the month's official uptime, and a month-scoped probe summary. This makes
 * the archived Score share the calendar-month window with the MTTR/downtime aggregates beside it, so
 * the report's Notable Movers stops juxtaposing two different windows. Reuses score.ts as the single
 * source of the formula — no reimplementation. (Uptime input is the month-END rolling official
 * uptime, not a calendar-month figure — status pages expose none; incidents + recovery are the
 * calendar-windowed parts.) Returns null when there is nothing to score.
 */
export function computeMonthlyScore(
  id: string,
  monthIncidents: MonthlyIncidentEntry[] | undefined,
  officialUptime: number | null,
  monthlySummaries: Map<string, ProbeSummary>,
  window: { startISO: string; endISO: string },
  svcConfig: ServiceConfig | undefined,
): { score: number | null; grade: ScoreGrade | null; confidence: ScoreConfidence; breakdown: AIWatchScore['breakdown'] } {
  // Adapt the archived incident entries to the minimal Incident shape calculateAIWatchScore reads
  // (startedAt, impact, status, duration). finalStatus → status; durationMin → the "Xh Ym" string
  // its MTTR parser expects (lossless for integer minutes); missing impact → null (informational), except a Rootly row (#1557).
  const incidents: Incident[] = (monthIncidents ?? []).map((e) => ({
    id: e.id,
    title: e.title,
    status: e.finalStatus,
    // #1021 — down-classify a non-reliability advisory (usage-limits/quota/billing/…) to null impact here
    // too, so the monthly Score excludes it (calculateAIWatchScore filters impact == null per #707/#261)
    // over the SAME population aggregateIncidentDurations excludes from downtime. Keyed on the
    // classifier, not stored impact: a REBUILD of a pre-#1021 month (stored impact 'minor') — or an advisory
    // open across the deploy boundary, whose stored 'minor' a later live null never overwrites
    // (accumulateMonthlyIncidents nullish-coalesces impact) — would otherwise drop the advisory from
    // downtime yet still count it in the Score, an internally-contradictory report (the Codex June case).
    impact: monthlyScoredImpact(e, svcConfig?.rootlyFeed),
    // #1292 — same carry-through: without it the MONTHLY Score computes MTTR from day-buckets while
    // the live Score abstains, so the two disagree for the same service and window and the monthly
    // one is what the reports site publishes.
    derived: e.derived,
    derivedDay: e.derivedDay,
    startedAt: e.startedAt,
    resolvedAt: e.resolvedAt,
    // #1390 — `minutesToDurationString(0)` is "0h 0m", which would publish a stated duration for a row
    // whose duration we declined to state. Null is what every reader already renders as unknown, and it
    // is what keeps the monthly Score's Recovery abstaining exactly as the live one does.
    duration: e.startUnknown || e.finalStatus !== 'resolved' || isEntryWithoutEnd(e) ? null : minutesToDurationString(e.durationMin),
    ...(e.startUnknown ? { startUnknown: true } : {}),
    timeline: [],
  }))
  const service: ServiceStatus = {
    id,
    name: svcConfig?.name ?? id,
    provider: svcConfig?.provider ?? '',
    category: svcConfig?.category ?? 'api',
    status: 'operational', // unread by calculateAIWatchScore; the window + incidents drive the score
    latency: null,
    uptime30d: officialUptime, // month official uptime — null drops the Uptime component (as live)
    lastChecked: window.endISO,
    incidents,
  }
  const probeId = resolveProbeId(id) // #883 — inheriting services score against the parent's probe
  const probe = classifyProbe(probeId, PROBED_IDS.has(probeId), monthlySummaries)
  const r = calculateAIWatchScore(service, 30 /* unused when window is set */, probe, window)
  return { score: r.score, grade: r.grade, confidence: r.confidence, breakdown: r.breakdown }
}

/** Compute per-service average probe RTT (p75) from daily probe summaries */
export function computeMonthlyLatency(
  probeData: Record<string, ProbeDailyData>,
): Record<string, number> {
  const sums: Record<string, number> = {}
  const counts: Record<string, number> = {}
  for (const daily of Object.values(probeData)) {
    for (const [id, stat] of Object.entries(daily)) {
      if (stat.p75 <= 0) continue
      sums[id] = (sums[id] ?? 0) + stat.p75
      counts[id] = (counts[id] ?? 0) + 1
    }
  }
  const result: Record<string, number> = {}
  for (const id of Object.keys(sums)) {
    result[id] = Math.round(sums[id] / counts[id])
  }
  return result
}

/**
 * Monthly p95 (mean of valid daily p95) + total spike count per service (#17 follow-up).
 * Same daily probe source as computeMonthlyLatency; kept separate so the existing p75 callers
 * and tests are unaffected. p95 is null when no day had a valid (>0) p95 — a probe-failure-only
 * day stores p95=0, which would otherwise render a misleading "0 ms" in the report. Spikes
 * accumulate across all days (a failed-probe day contributes spikes even with p95=0).
 */
export function computeMonthlyLatencyStats(
  probeData: Record<string, ProbeDailyData>,
): Record<string, { p95: number | null; spikes: number; failures: ProbeFailureCounts | null }> {
  const p95Sums: Record<string, number> = {}
  const p95Counts: Record<string, number> = {}
  const spikeTotals: Record<string, number> = {}
  const failureTotals: Record<string, ProbeFailureCounts> = {}
  for (const daily of Object.values(probeData)) {
    for (const [id, stat] of Object.entries(daily)) {
      if (stat.p95 > 0) {
        p95Sums[id] = (p95Sums[id] ?? 0) + stat.p95
        p95Counts[id] = (p95Counts[id] ?? 0) + 1
      }
      if (typeof stat.spikes === 'number' && stat.spikes > 0) {
        spikeTotals[id] = (spikeTotals[id] ?? 0) + stat.spikes
      }
      if (stat.failures) {
        const t = failureTotals[id] ??= { timeout: 0, http5xx: 0, http429: 0 }
        t.timeout += stat.failures.timeout
        t.http5xx += stat.failures.http5xx
        t.http429 += stat.failures.http429
      }
    }
  }
  const result: Record<string, { p95: number | null; spikes: number; failures: ProbeFailureCounts | null }> = {}
  const ids = new Set([...Object.keys(p95Sums), ...Object.keys(spikeTotals)])
  for (const id of ids) {
    result[id] = {
      p95: p95Counts[id] ? Math.round(p95Sums[id] / p95Counts[id]) : null,
      spikes: spikeTotals[id] ?? 0,
      failures: failureTotals[id] ?? null,
    }
  }
  return result
}

// ── Security summary builder ─────────────────────────────────────────

const SEVERITY_RANK: Record<string, number> = { critical: 4, high: 3, medium: 2, low: 1 }

function normalizeSeverity(raw: string | undefined): SecuritySeverityBucket | null {
  if (!raw) return null
  const lower = raw.toLowerCase()
  return lower === 'critical' || lower === 'high' || lower === 'medium' || lower === 'low'
    ? lower
    : null
}

/**
 * Summarize a month's accumulated security alerts into the permanent archive shape.
 * Pure function — takes the parsed `security:monthly:{period}` contents, returns the summary.
 *
 * Top findings are sorted by severity descending (critical → low); unknown severities rank
 * below "low". Max 10 entries. Stable tie-breaker on detectedAt (more recent first) so a
 * re-generation of the same month always yields the same archive.
 */
export function summarizeSecurityAlerts(entries: MonthlySecurityEntry[]): MonthlySecuritySummary {
  const bySource: MonthlySecuritySummary['bySource'] = { osv: 0, hackernews: 0, nvd: 0 }
  const bySeverity: MonthlySecuritySummary['bySeverity'] = { critical: 0, high: 0, medium: 0, low: 0 }
  const byService: Record<string, number> = {}
  const byServiceSource: NonNullable<MonthlySecuritySummary['byServiceSource']> = {}

  for (const e of entries) {
    bySource[e.source] = (bySource[e.source] ?? 0) + 1
    const sev = normalizeSeverity(e.severity)
    if (sev) bySeverity[sev]++
    if (e.service) {
      byService[e.service] = (byService[e.service] ?? 0) + 1
      const perSource = (byServiceSource[e.service] ??= {})
      perSource[e.source] = (perSource[e.source] ?? 0) + 1
    }
  }

  const topFindings = [...entries]
    .sort((a, b) => {
      const rankA = SEVERITY_RANK[normalizeSeverity(a.severity) ?? ''] ?? 0
      const rankB = SEVERITY_RANK[normalizeSeverity(b.severity) ?? ''] ?? 0
      if (rankA !== rankB) return rankB - rankA
      return b.detectedAt.localeCompare(a.detectedAt) // recent first on severity tie
    })
    .slice(0, 10)

  return { totalAlerts: entries.length, bySource, bySeverity, byService, byServiceSource, topFindings }
}

/**
 * Extract the OSV vuln ID (GHSA-* or CVE-*) from a finding URL.
 * Works for the two shapes our writer currently produces: osv.dev/vulnerability/{id}
 * and github.com/advisories/{id}. Returns null if the URL doesn't carry a recognizable id.
 */
export function extractOsvVulnId(url: string | undefined): string | null {
  if (!url) return null
  const m = url.match(/(GHSA-[a-z0-9-]+|CVE-\d{4}-\d+)/i)
  return m ? m[1] : null
}

/**
 * For each OSV top finding, attach its permanent timeline (#291) when a
 * security:timeline:osv:{id} KV entry exists. HN findings and findings without a
 * resolvable vuln id pass through unchanged.
 */
export async function enrichTopFindingsWithTimelines(
  kv: KVNamespace,
  summary: MonthlySecuritySummary,
): Promise<MonthlySecuritySummary> {
  const enrichedTop = await Promise.all(
    summary.topFindings.map(async (f): Promise<MonthlySecurityTopFinding> => {
      if (f.source !== 'osv') return f
      const vulnId = extractOsvVulnId(f.url)
      if (!vulnId) return f
      const raw = await kv.get(osvTimelineKey(vulnId)).catch(() => null)
      if (!raw) return f
      try {
        const timeline = JSON.parse(raw) as OsvTimeline
        if (Array.isArray(timeline.entries) && timeline.entries.length > 0) {
          return { ...f, timeline: timeline.entries }
        }
      } catch { /* malformed timeline — skip enrichment, don't fail archive */ }
      return f
    }),
  )
  return { ...summary, topFindings: enrichedTop }
}

/** Get all dates in a given month (YYYY-MM-DD strings) */
export function getMonthDates(year: number, month: number): string[] {
  const dates: string[] = []
  const daysInMonth = new Date(year, month, 0).getDate()
  for (let d = 1; d <= daysInMonth; d++) {
    const mm = String(month).padStart(2, '0')
    const dd = String(d).padStart(2, '0')
    dates.push(`${year}-${mm}-${dd}`)
  }
  return dates
}

// ── Archive builder ──────────────────────────────────────────────────

export interface ArchiveScoreInput {
  id: string
  aiwatchScore?: number | null
  scoreGrade?: ScoreGrade | null
  // #951 — the confidence the Score was computed at. 'high' ⟺ an official uptime% was available and
  // the 40-pt uptime component was included. This is what gates the archived `officialUptime` display.
  scoreConfidence?: ScoreConfidence | null
  // #1006 — provenance of the uptime figure ('official' = the provider's own records; 'platform_avg' =
  // the status-page platform's monitors). Carried into the archive so the report labels the source from
  // the data rather than a hand-maintained list.
  uptimeSource?: 'official' | 'platform_avg'
  // #591 — the service's incident source is known-stale (frozen feed). Threaded into the archive so
  // the report generator can exclude it from the Score ranking, parity with the live dashboard.
  incidentSourceStale?: boolean
}

/**
 * Build an `ArchiveScoreInput` from a live `ServiceStatus` + the Score computed for it.
 *
 * ONE constructor, shared by BOTH archive writers (the monthly cron and `/api/admin/rebuild-archive`).
 * It exists because the two call sites were byte-identical copies, and the copies were the bug: neither
 * carried `uptimeSource`, so the field this interface declares (#1006) and `buildMonthlyArchive` reads
 * below had no producer. Nothing failed loudly — `services:latest` carries the provenance, the archive
 * writer asks for it, and the answer was always `undefined`. The 2026-07 archive carries the field on 1
 * of its 45 services; no report has been generated from it yet, and the reports generator's
 * absent → 'Official' fallback means the first one would print its Better Stack rows as
 * provider-declared.
 *
 * So: add new archive-Score fields HERE, never at a call site. A field added to one writer and not the
 * other silently produces two different archive shapes depending on whether the cron or an operator
 * rebuild wrote the month.
 */
export function toArchiveScoreInput(
  svc: Pick<ServiceStatus, 'id' | 'uptimeSource' | 'incidentSourceStale'>,
  score: Pick<AIWatchScore, 'score' | 'grade' | 'confidence'>,
): ArchiveScoreInput {
  return {
    id: svc.id,
    aiwatchScore: score.score,
    scoreGrade: score.grade,
    scoreConfidence: score.confidence,
    // Both are omitted rather than written null when absent: `buildMonthlyArchive` spreads them
    // conditionally, so an explicit null would change the archived JSON shape.
    ...(svc.uptimeSource ? { uptimeSource: svc.uptimeSource } : {}),
    ...(svc.incidentSourceStale ? { incidentSourceStale: true } : {}),
  }
}

/** Build monthly archive from daily KV data + accumulated incident data */
/**
 * #827 Feature 3 — aggregate AI recovery-prediction accuracy for a month. Reads each service's
 * durable `incident:history` corpus, keeps records whose `resolvedAt` falls in `period` (YYYY-MM),
 * and runs `summarizeAccuracy`. Returns null when no PREDICTED+resolved incident landed in the month
 * (the caller sets `MonthlyArchive.predictionAccuracy` to null — the key is still present — and the
 * report site shows nothing rather than "0%").
 *
 * Caveat: the corpus is a rolling per-service cap (HISTORY_CAP), not month-bucketed — a service with
 * a very high incident volume could age old records out before its month is archived. Acceptable for
 * v1 (the archive runs at month-end; the just-completed month's records are recent → present). The
 * sharper case is an `/api/admin/rebuild-archive` of an OLD month: it recomputes from the CURRENT
 * corpus, so a high-volume service's older records may already be gone → the rebuilt value can shrink
 * or go null (same not-time-machine class as that handler's Score caveat).
 */
export async function buildMonthlyAccuracy(
  kv: KVNamespace,
  period: string,
  svcIds: string[],
): Promise<AccuracyStats | null> {
  const all: IncidentHistoryRecord[] = []
  await Promise.all(svcIds.map(async (id) => {
    const recs = await readIncidentHistory(kv, id)
    for (const r of recs) {
      if (typeof r.resolvedAt === 'string' && r.resolvedAt.slice(0, 7) === period) all.push(r)
    }
  }))
  const stats = summarizeAccuracy(all) // ignores prediction-less records in the denominator
  return stats.total > 0 ? stats : null
}

async function buildMonthlyBaselineComparison(
  kv: KVNamespace,
  period: string,
  overrides: DurationOverride[],
): Promise<BaselineComparison | null> {
  const historyBySvc = new Map(await Promise.all(SERVICES.map(async (s) => [s.id, await readIncidentHistory(kv, s.id)] as const)))
  return compareWithRecoveryBaseline(historyBySvc, overrides, SERVICES, period)
}

/** #904 — pure: drop operator-suppressed incidents from a stored monthly accumulator and recompute
 *  each affected service's aggregates (count / totalMinutes / longestMinutes) from the survivors.
 *  `durations` is the complete per-id map (uncapped), so totalMinutes = Σ durations and
 *  longestMinutes = max(durations) recompute exactly; a service with nothing suppressed is returned
 *  by identity. Titles for service-pattern matching come from the (capped) `incidents` detail array;
 *  incident-scope entries match by id even when a detail row is absent. */
export function filterSuppressedFromMonthly(
  data: MonthlyIncidents,
  list: SuppressionEntry[],
): MonthlyIncidents {
  // Identity for a no-op list OR a structurally-corrupt accumulator (parses but lacks `.services`) —
  // so a caller outside a try/catch (the /api/report partial) can't throw on `Object.entries(undefined)`.
  if (!list.length || !data?.services || typeof data.services !== 'object') return data
  const services: Record<string, MonthlyIncidentServiceData> = {}
  for (const [svcId, svc] of Object.entries(data.services)) {
    const details = svc.incidents ?? []
    const titleById = new Map(details.map((d) => [d.id, d.title]))
    const suppressed = new Set<string>()
    for (const id of svc.incidentIds) {
      if (isSuppressedByIdTitle(id, titleById.get(id) ?? '', svcId, list)) suppressed.add(id)
    }
    if (suppressed.size === 0) { services[svcId] = svc; continue }
    const incidentIds = svc.incidentIds.filter((id) => !suppressed.has(id))
    const durations: Record<string, number> = {}
    for (const [id, dur] of Object.entries(svc.durations ?? {})) {
      if (!suppressed.has(id)) durations[id] = dur
    }
    const durationVals = Object.values(durations)
    services[svcId] = {
      ...svc,
      count: incidentIds.length,
      totalMinutes: durationVals.reduce((a, b) => a + b, 0),
      longestMinutes: durationVals.reduce((m, d) => Math.max(m, d), 0),
      incidentIds,
      durations,
      incidents: details.filter((d) => !suppressed.has(d.id)),
    }
  }
  return { ...data, services }
}

/** #915 — the per-service monthly downtime aggregates. Built from the per-incident FINAL durations
 *  (`incidents[].durationMin`) rather than the accumulator's `totalMinutes`/`longestMinutes`, which
 *  before #1480 grew MONOTONICALLY and so locked in a long-open
 *  incident's inflated open-window duration — not corrected down when it resolved shorter (Deepgram
 *  June: 176h42m/141h10m aggregate vs the real 45h33m/27h from the incident list). The per-incident
 *  detail IS updated to the final duration, so it's the source of truth. Falls back to the accumulator
 *  ONLY when the list was TRUNCATED to the per-service cap (`incidents.length < count`), where it is
 *  no longer the full population. Returns both null when there are no incidents. Pure — unit-tested. */
export function aggregateIncidentDurations(
  incidents: MonthlyIncidentEntry[] | undefined,
  count: number,
  accumulatorTotal: number,
  accumulatorLongest: number,
): { totalMin: number | null; countedTotalMin: number | null; longestMin: number | null; countedCount: number | null; excludedDerived: number; excludedDerivedMin: number; excludedStartUnknown: number; mergedRecords: number; excludedUnresolved: number } {
  if (!incidents || incidents.length === 0 || incidents.length < count) {
    // Truncated (>MAX cap) or no detail — the accumulator is the only full-population source. It is a
    // pre-summed total that cannot be re-filtered per-incident, so neither the #1021 advisory exclusion
    // nor the #1505 union is applied on this branch. The caller logs it — silence would make
    // this indistinguishable from a correctly-filtered month.
    // countedCount null tells the caller to keep the full-count avg-resolution divisor.
    return {
      totalMin: accumulatorTotal > 0 ? accumulatorTotal : null,
      // No detail to re-filter, so the counted numerator is the same pre-summed total — matching
      // `countedCount: null`, which tells the caller to use the full count as the divisor.
      countedTotalMin: accumulatorTotal > 0 ? accumulatorTotal : null,
      longestMin: accumulatorLongest > 0 ? accumulatorLongest : null,
      countedCount: null,
      // #1505 — this branch cannot re-filter a pre-summed accumulator, so nothing was merged either.
      mergedRecords: 0,
      excludedDerived: 0,
      excludedDerivedMin: 0,
      excludedStartUnknown: 0,
      excludedUnresolved: 0,
    }
  }
  // #1021 — EXCLUDE non-reliability advisories (usage-limits / quota / billing / deprecation / model-access,
  // no outage signal) from the downtime aggregates: they carry a duration but are NOT availability downtime,
  // so summing one inflates totalDowntimeMin / longestIncidentMin (Codex's June "Usage Limits Depleting
  // Faster Than Expected" 72h was 79% of its archived downtime). Keyed on the shared classifier
  // (isNonReliabilityAdvisory — the same one the live path uses to down-classify impact→null for the Score),
  // NOT on `impact == null`: null is also the lazy default for plain informational entries, and a REBUILD of
  // stored data may carry a pre-down-classification `minor` impact. An
  // OUTAGE_SIGNAL term in the title always wins, so a real fault is never dropped. countedCount → avg.

  let total = 0
  let countedTotal = 0
  let longest = 0
  let countedCount = 0
  // #1292 — each of the three statistics is decided separately for a synthesized entry, because they
  // ask different questions of the same number:
  //   `countedTotalMin` — NO, and it must move WITH `countedCount`. `avgResolutionMin` divides a total
  //                    by a count, so a row that lands in one and not the other inflates the average:
  //                    3 day-buckets plus one 30m incident would publish "50h avg recovery" for the
  //                    30m incident alone. That is the #1210 defect exactly, so the numerator is kept
  //                    over the counted rows and `total` is published separately.
  //   `total`        — YES. `durationMin` is a real day's downtime; excluding it from the whole loop
  //                    (the first attempt) silently dropped the downtime this change exists to publish,
  //                    and made `countedIncidents < incidents` trip the narrative branch that tells the
  //                    model the excess rows were "excluded as non-outage" — the opposite of true here.
  //   `countedCount` — NO. It is `avgResolutionMin`'s divisor, rendered as "avg recovery".
  //   `longest`      — NO. It is published as `MonthlyArchive.longestIncidentMin`, the month's longest
  //                    impact window, and a day bucket is not one: a 59h outage banks as three
  //                    rows and would report a 24h longest, a figure no window ever had.
  let excludedDerived = 0
  let excludedDerivedMin = 0
  let excludedStartUnknown = 0
  let excludedUnresolved = 0
  const countable: MonthlyIncidentEntry[] = []
  const openRows: MonthlyIncidentEntry[] = []
  for (const e of incidents) {
    if (e.derived === 'status_history') {
      const d = typeof e.durationMin === 'number' && e.durationMin > 0 ? e.durationMin : 0
      total += d
      excludedDerived++
      excludedDerivedMin += d
      continue
    }
    if (isNonReliabilityAdvisory(e)) continue
    // #1390 — an anchored row lands in the DIVISOR while contributing 0 to the numerator, which is the
    // exact corruption the block above argues against for day buckets. Its duration is unknown, not
    // zero. So: out of `countedCount` and `longest`, and — like a day bucket — still added to `total`,
    // which is why the increment runs before the `continue` rather than after it. `total` is numerically
    // unchanged while `durationMin` is 0, but an operator #1019 override rewrites that field, so the
    // ordering has to be right before it matters.
    if (e.startUnknown || isEntryWithoutEnd(e)) {
      total += typeof e.durationMin === 'number' && e.durationMin > 0 ? e.durationMin : 0
      excludedStartUnknown++
      continue
    }
    if (e.finalStatus !== 'resolved') {
      openRows.push(e)
      excludedUnresolved++
      continue
    }
    countable.push(e)
  }
  // #1505 — the counted and open rows contribute the union of their impact intervals.
  // The rows themselves stay in the accumulator — its ids are what the
  // prune reads, and an id that vanishes publishes as a withdrawal (#1106).
  const toInterval = (e: MonthlyIncidentEntry) => ({
    startMs: Date.parse(e.startedAt),
    minutes: typeof e.durationMin === 'number' && e.durationMin > 0 ? e.durationMin : 0,
  })
  const countedWindows = mergeImpactWindows(countable.map(toInterval))
  for (const w of countedWindows) {
    countedCount++
    countedTotal += w
    if (w > longest) longest = w
  }
  for (const w of mergeImpactWindows([...countable, ...openRows].map(toInterval))) total += w
  const mergedRecords = countable.length - countedWindows.length
  return {
    mergedRecords,
    totalMin: total > 0 ? total : null,
    countedTotalMin: countedTotal > 0 ? countedTotal : null,
    longestMin: longest > 0 ? longest : null,
    countedCount, excludedDerived, excludedDerivedMin,
    // #1390 — a derived signal that fails toward "everything is fine" needs a scoped diagnostic, the
    // rule this function's own siblings above state. Counted, so an unexplained drop in countedCount is
    // attributable rather than a mystery.
    excludedStartUnknown,
    excludedUnresolved,
  }
}


/** `avgResolutionMin` — the counted total over its divisor, rounded; null with no counted downtime. */
export function averageResolutionMin(countedTotalMin: number | null, divisor: number): number | null {
  return divisor > 0 && countedTotalMin != null && countedTotalMin > 0 ? Math.round(countedTotalMin / divisor) : null
}

export async function buildMonthlyArchive(
  kv: KVNamespace,
  year: number,
  month: number,
  scoreData?: ArchiveScoreInput[],
  // When provided with an AI binding and/or API key, generate the retrospective
  // narrative draft and bake it into the archive (#426). Omitted/empty → archive
  // builds with `narrative: null`; the report falls back to its placeholder.
  narrativeOpts?: NarrativeAiOptions,
  // #1260 — pass the list the caller already read (fail-closed) rather than re-reading it fail-open.
  suppressionsOverride?: SuppressionEntry[],
  // #1274 — same contract, for the override read below. That one's fault is the one the content
  // census is structurally unable to see; see `readOverridesFreshResult`.
  overridesOverride?: DurationOverride[],
  priorArchive?: MonthlyArchive | null,
  onOverrides?: (matches: OverrideMatches) => void,
): Promise<MonthlyArchive> {
  const mm = String(month).padStart(2, '0')
  const period = `${year}-${mm}`
  const dates = getMonthDates(year, month)

  // Read daily uptime counters (history:{date} for past days)
  // #1260 — a fault and an expired key both yield null, but they need opposite operator actions
  // (retry vs accept the loss), and a destructive caller must be able to tell them apart.
  const uptimeResults = await Promise.all(dates.map(d => kv.get(`history:${d}`).catch(() => null)))
  const dailyData: Record<string, DailyCounters> = {}
  let daysCollected = 0
  let parseErrors = 0
  const missingHistoryIdx: number[] = []
  uptimeResults.forEach((raw, i) => {
    if (raw) {
      try {
        dailyData[dates[i]] = JSON.parse(raw)
        daysCollected++
      } catch (err) {
        parseErrors++
        console.warn(`[monthly-archive] corrupt daily data for ${dates[i]}:`, err instanceof Error ? err.message : err)
      }
    } else {
      missingHistoryIdx.push(i)
    }
  })
  // #1355 — `history:{date}` is written lazily by traffic (index.ts writeSnapshot, from the #1910
  // StatusRefresher run or the /api/status cacheWrite), not by cron, so the month's final day(s) can still be missing here when
  // this build runs at 12:00-12:14 UTC on the 1st. `daily:{date}` (2-day TTL) is written directly
  // by every request throughout that day and is very likely still live at that point, so fall back
  // to it for whichever dates `history:` missed rather than let an un-archived day silently shrink
  // `daysCollected`. Scoped to only the missing dates, not every date — `daily:`'s 2-day TTL means
  // this can only ever hit for the last day or two of the range regardless.
  if (missingHistoryIdx.length > 0) {
    const fallbackResults = await Promise.all(missingHistoryIdx.map(i => kv.get(`daily:${dates[i]}`).catch(() => null)))
    let fallbackHits = 0
    fallbackResults.forEach((raw, j) => {
      const i = missingHistoryIdx[j]
      if (raw) {
        try {
          dailyData[dates[i]] = JSON.parse(raw)
          daysCollected++
          fallbackHits++
        } catch (err) {
          parseErrors++
          console.warn(`[monthly-archive] corrupt daily: fallback data for ${dates[i]}:`, err instanceof Error ? err.message : err)
        }
      }
    })
    if (fallbackHits > 0) {
      console.log(`[monthly-archive] ${fallbackHits} day(s) for ${period} recovered via daily: fallback (history: not yet archived)`)
    }
  }
  if (parseErrors > 0) {
    console.error(`[monthly-archive] ${parseErrors} days had corrupt data for ${period}`)
  }

  // Read daily probe summaries (probe:daily:{date})
  const probeResults = await Promise.all(
    dates.map(d => kv.get(`probe:daily:${d}`).catch(() => null)),
  )
  const probeData: Record<string, ProbeDailyData> = {}
  probeResults.forEach((raw, i) => {
    if (raw) {
      try { probeData[dates[i]] = JSON.parse(raw) } catch (err) {
        console.warn(`[monthly-archive] corrupt probe data for ${dates[i]}:`, err instanceof Error ? err.message : err)
      }
    }
  })

  // Read accumulated incident data
  const incRaw = await kv.get(`incidents:monthly:${period}`).catch(() => null)
  let incidentData: MonthlyIncidents | null = null
  if (incRaw) {
    try { incidentData = JSON.parse(incRaw) } catch (err) {
      console.warn(`[monthly-archive] corrupt incident accumulation for ${period}:`, err instanceof Error ? err.message : err)
    }
  }

  // `incidents:monthly` expires after 60 days, but a manual rebuild must still
  // retain and reconcile the rows already frozen in the permanent archive.
  if (!incidentData) incidentData = monthlyIncidentsFromArchive(priorArchive)

  if (incidentData) incidentData = await reconcileWithDurableIncidentHistory(kv, incidentData)

  // #904 — build-time suppression filter. The already-stored accumulator may contain incidents an
  // operator has since suppressed (e.g. OpenAI FedRAMP), so a rebuild-archive of a past month drops
  // them + recomputes count/downtime/longest from the survivors — WITHOUT deleting the accumulator KV
  // (rebuild-safe). The live path is already suppressed upstream in fetchAllServices.
  if (incidentData) {
    // Fresh read (bypass the isolate cache used on the hot /api/status path) — a rebuild is a rare,
    // manual, correctness-critical one-shot, so it must see a just-added suppression immediately.
    // #1260 — the CALLER may already have read this list, fail-closed. Reading it again here with the
    // fail-open sibling meant a KV blip applied NO suppressions while the caller's own read succeeded,
    // so nothing shrank and nothing objected. Prefer what the caller consumed.
    const suppressions = suppressionsOverride ?? await readSuppressionsFresh(kv)
    if (suppressions.length) incidentData = filterSuppressedFromMonthly(incidentData, suppressions)
    // #1019 — build-time duration overrides: pin a paperwork-inflated incident's duration to the
    // operator value, recomputing downtime/longest from the survivors (rebuild-safe, no KV surgery).
    // #1274 — prefer the caller's fail-closed read. BOTH callers that persist an archive supply it
    // now: `rebuild-archive` and the month-end cron. The fail-open fallback survives only for a
    // caller that passes nothing (tests, and any future one), and it is the weaker contract — a KV
    // fault there yields `[]`, which is indistinguishable from "no overrides configured".
    const overrides = overridesOverride ?? await readOverridesFresh(kv)
    const pinned = applyDurationOverridesCounted(incidentData, overrides)
    incidentData = pinned.data
    onOverrides?.(pinned.matches)
  }

  // Snapshot accumulated security alerts before their 60d TTL lapses (#290). Missing
  // or malformed data must not fail the archive — security is optional enrichment.
  const secRaw = await kv.get(`security:monthly:${period}`).catch(() => null)
  let security: MonthlySecuritySummary | null = null
  if (secRaw) {
    try {
      const parsed = JSON.parse(secRaw) as MonthlySecurityEntry[]
      // #892 — the monthly archive is PUBLIC (/api/report → reports site), so gate it to
      // verified findings (OSV, or HN with a CVE id) exactly like the dashboard read;
      // unverified HN chatter must not surface (as a top finding OR in the counts) in the
      // public report either. Filtering the entries flows through to every derived figure.
      const verified = Array.isArray(parsed) ? parsed.filter(isPubliclyVerifiedAlert) : []
      if (verified.length > 0) {
        security = summarizeSecurityAlerts(verified)
        // Attach permanent per-alert timelines to OSV top findings (#291).
        security = await enrichTopFindingsWithTimelines(kv, security)
      }
    } catch (err) {
      console.warn(`[monthly-archive] corrupt security accumulation for ${period}:`, err instanceof Error ? err.message : err)
    }
  }

  // Snapshot RTT-degradation monthly accumulator before its 60d TTL lapses (#511). The archive reads
  // the monthly accumulator (built from the archive's own period string, not "now", so the cron archives the
  // *previous* month). Missing/malformed must not fail the archive.
  const degKey = `probe-degradation:monthly:${period}`
  const degRaw = await kv.get(degKey).catch(() => null)
  let degradation: MonthlyDegradationSummary | null = null
  if (degRaw) {
    try {
      degradation = summarizeDegradation(withoutRemovedServices(normalizeDegradationMonthly(JSON.parse(degRaw)), period))
    } catch (err) {
      console.warn(`[monthly-archive] corrupt degradation accumulation for ${period}:`, err instanceof Error ? err.message : err)
    }
  }

  const uptimeMap = computeMonthlyUptime(dailyData)
  const componentUptimeMap = computeMonthlyComponentUptime(dailyData) // #605 Phase 2 — per-component monthly uptime
  const officialUptimeMap = computeMonthlyOfficialUptime(dailyData) // #586 — month-end status-page value per service
  const latencyMap = computeMonthlyLatency(probeData)
  const latencyStats = computeMonthlyLatencyStats(probeData) // p95 + spikes (#17)

  // Guard: 0 days with data is almost certainly a KV failure
  if (daysCollected === 0) {
    console.error(`[monthly-archive] No daily data found for ${period} (checked ${dates.length} days)`)
  }

  // Build per-service archive
  const services: Record<string, MonthlyServiceData> = {}
  const allIds = new Set([...Object.keys(uptimeMap), ...Object.keys(latencyMap), ...Object.keys(latencyStats)])

  if (scoreData) {
    for (const svc of scoreData) allIds.add(svc.id)
  }
  if (incidentData) {
    for (const id of Object.keys(incidentData.services)) allIds.add(id)
  }

  // #909 — a REBUILD reads the current services:latest roster (scoreData), so a service added AFTER
  // this month would otherwise get a null-data entry that leaks into the report's monitored count /
  // "zero incidents" line / uptime+latency tables. Drop services added after the month's last day;
  // established + genuine mid-month adds are kept (the #802 ranking gate still handles partial coverage).
  const monthEnd = dates[dates.length - 1] // 'YYYY-MM-DD'

  // #993 — a month-scoped probe summary (same cvCombined logic as the live 7-day path) and the
  // calendar-month window, computed ONCE for the monthly-Score pass below. The window uses CLEAN DAY
  // boundaries ([month-01 00:00, next-month-01 00:00)) rather than `...T23:59:59.999Z`: incident
  // `startedAt` values are compared as STRINGS, and a mixed-precision compare ('…59Z' vs '…59.999Z')
  // wrongly excludes a last-second incident because 'Z' > '.' lexically. A next-day midnight bound
  // is precision-agnostic.
  const monthlySummaries = summariesFromDailyData(Object.values(probeData))
  const scoreWindow = monthWindow(period)

  for (const id of allIds) {
    if (!existedInMonth(SERVICE_ADDED_AT[id], monthEnd)) continue
    if (removedByMonth(SERVICE_REMOVED_AT[id], period)) continue
    const scoreSvc = scoreData?.find(s => s.id === id)
    const incSvc = incidentData?.services[id]

    // Snapshot per-incident detail (#375) so the dashboard's 90-day filter can read it
    // post-archive. accumulateMonthlyIncidents already enforces the per-service cap and
    // dedup, so we just defensively-clone the array (avoids accidental mutation downstream).
    const incidentList = incSvc?.incidents && incSvc.incidents.length > 0
      ? incSvc.incidents.map(stripInternalFields)
      : undefined

    // #915 — derive the downtime aggregates from the per-incident FINAL durations (incidentList),
    // NOT the accumulator's `totalMinutes`/`longestMinutes`. Before #1480 those only grew, locking in
    // a long-open incident's inflated open-window duration (Deepgram June read 176h42m/141h10m vs the
    // real 45h33m/27h); they now follow the feed in both directions, but only for an id still in it.
    // The per-incident
    // durationMin is updated to the final value, so it's the source of truth; the accumulator is the
    // fallback only when the list was truncated (>MAX cap, no longer full-population).
    const { totalMin, countedTotalMin, longestMin, countedCount, excludedDerived, excludedDerivedMin, excludedStartUnknown, mergedRecords, excludedUnresolved } = aggregateIncidentDurations(
      incidentList, incSvc?.count ?? 0, incSvc?.totalMinutes ?? 0, incSvc?.longestMinutes ?? 0,
    )
    if (excludedDerived > 0) {
      // Own prefix, distinct from -TRUNCATED below. This one produces a combination that has
      // never existed before — non-zero `totalDowntimeMin` beside `longestIncidentMin: null` and
      // `avgResolutionMin: null` — on a permanent record the reports site publishes. Without the line
      // nothing in the archive explains it.
      console.warn(`[monthly-archive] #1292-EXCLUDED ${id}: ${excludedDerived}/${incidentList?.length ?? 0} status_history-derived day-bucket(s) (${excludedDerivedMin}m) count toward downtime but NOT toward the longest-incident or avg-recovery figures — they carry no recovery time`)
    }
    if (excludedStartUnknown > 0) {
      // Own prefix, same discipline as the two above. Without it the row silently leaves `countedCount`
      // and `longestIncidentMin` while still counting toward `totalDowntimeMin` — the same
      // fails-toward-fine combination #1292 needed a line for, and nothing else in the archive explains
      // a divisor that dropped.
      console.warn(`[monthly-archive] #1390-EXCLUDED ${id}: ${excludedStartUnknown}/${incidentList?.length ?? 0} incident(s) with no derivable duration count toward downtime but NOT toward the longest-incident or avg-recovery figures`)
    }
    if (excludedUnresolved > 0) {
      console.warn(`[monthly-archive] #1536-EXCLUDED ${id}: ${excludedUnresolved}/${incidentList?.length ?? 0} incident(s) with a finalStatus other than resolved count toward downtime but NOT toward the longest-incident or avg-recovery figures`)
    }
    if (mergedRecords > 0) {
      // Own prefix, same discipline as the three above: this one moves `totalDowntimeMin`,
      // `countedIncidents` AND `avgResolutionMin` at once, and a downtime figure that drops with no
      // line in the archive is exactly the fails-toward-fine shape the siblings needed a warn for.
      console.warn(`[monthly-archive] #1505-MERGED ${id}: ${mergedRecords}/${incidentList?.length ?? 0} record(s) overlap another counted record and were merged into its impact window`)
    }
    if (countedCount == null && (incSvc?.count ?? 0) > 0) {
      // Keyed on the BRANCH, not on flags among the surviving rows: truncation splices the OLDEST
      // entries first (accumulateMonthlyIncidents), and an auto-monitor burst is one contiguous block —
      // so the very case this warns about is the one whose evidence gets dropped. It also fires when
      // there is no detail at all, where `.some()` on an empty list would silently say "fine".
      console.warn(`[monthly-archive] #1210-TRUNCATED ${id}: ${incidentList?.length ?? 0} of ${incSvc?.count ?? 0} detail rows retained — downtime aggregates come from the UNFILTERED accumulator, so the per-entry exclusions (#1021, #1292) and the #1505 union did NOT apply — so "avg recovery" on this branch is computed over a population that mixes day-buckets with real recovery times. Flag detection on the retained rows is unreliable here (oldest dropped first).`)
    }
    const totalDowntimeMin = totalMin
    const longestIncidentMin = longestMin
    // #1021 — average over the COUNTED (non-advisory) incidents only: a quota advisory excluded from
    // downtime must not sit in the divisor either (it's what pushed Codex's June avg resolution to 11h25m).
    // Truncated detail (countedCount null) falls back to the full count, matching the accumulator numerator.
    const avgDivisor = countedCount ?? (incSvc?.count ?? 0)
    // #1292 — the numerator is the COUNTED total, not the published one. `totalDowntimeMin` carries the
    // synthesized day-buckets (real downtime), but they are not recovery samples and are not in the
    // divisor; dividing the published total by the counted count mixes the two populations.
    const probeSummary = resolveArchiveProbeSummary(id, monthlySummaries)
    const avgResolutionMin = averageResolutionMin(countedTotalMin, avgDivisor)

    services[id] = {
      uptime: uptimeMap[id] ?? null,
      // #586 — the daily-snapshot month-end value (month-accurate, rebuild-safe); a month with no daily
      // snapshot reads null (#1016 — no live/scoreData fallback; that leaked today's uptime into a frozen
      // month on rebuild). #951 — and only when the Score itself consumed an official uptime, so display ≡ score.
      officialUptime: resolveArchiveOfficialUptime(officialUptimeMap[id], scoreSvc),
      // #1006 — carry the provenance so the report can label Official vs Platform from the DATA rather
      // than from a hand-maintained list. Only meaningful when a figure was actually archived.
      ...(resolveArchiveOfficialUptime(officialUptimeMap[id], scoreSvc) != null && scoreSvc?.uptimeSource
        ? { uptimeSource: scoreSvc.uptimeSource }
        : {}),
      score: scoreSvc?.aiwatchScore ?? null,
      grade: scoreSvc?.scoreGrade ?? null,
      ...(scoreSvc?.scoreConfidence ? { scoreConfidence: scoreSvc.scoreConfidence } : {}),
      ...(() => { // #993 — calendar-month Score (window-aligned with the MTTR/downtime aggregates)
        const m = computeMonthlyScore(id, incSvc?.incidents, officialUptimeMap[id] ?? null, monthlySummaries, scoreWindow, SERVICES.find((s) => s.id === id))
        return { monthlyScore: m.score, monthlyGrade: m.grade, ...(m.confidence ? { monthlyScoreConfidence: m.confidence } : {}), monthlyScoreBreakdown: m.breakdown }
      })(),
      incidents: incSvc?.count ?? 0,
      countedIncidents: avgDivisor, // #1210 — the divisor avgResolutionMin actually used; always a number
      avgResolutionMin,
      totalDowntimeMin,
      longestIncidentMin,
      avgLatencyMs: latencyMap[id] ?? null,
      p95LatencyMs: latencyStats[id]?.p95 ?? null,
      latencySpikes: latencyStats[id]?.spikes ?? null,
      probeFailures: latencyStats[id]?.failures ?? null,
      // #1002 / aiwatch-reports#76 — the p50 + cvCombined monthlyScore's Responsiveness was computed
      // from, off the same `monthlySummaries` computeMonthlyScore reads. Null (not absent) when it
      // scored none, matching how every other later-added measurement here reports "no data"
      // (officialUptime #586, p95LatencyMs #17). See resolveArchiveProbeSummary.
      p50LatencyMs: probeSummary?.p50LatencyMs ?? null,
      cvCombined: probeSummary?.cvCombined ?? null,
      ...(incidentList ? { incidentList } : {}),
      ...(scoreSvc?.incidentSourceStale ? { incidentSourceStale: true } : {}),
      ...(() => { // #605 Phase 2 aggregate + Phase 3 curate to the display set (drops billing/compliance noise)
        const curated = curateComponentUptime(componentUptimeMap[id], SERVICES.find((s) => s.id === id))
        return curated ? { components: curated } : {}
      })(),
      ...(SERVICE_ADDED_AT[id] ? { addedAt: SERVICE_ADDED_AT[id] } : {}), // #809 — report-side coverage gate
    }
  }

  // #827 F3 — AI recovery-prediction accuracy for this month, from the durable incident:history
  // corpus filtered to `period`. Best-effort: a read hiccup must not fail the archive → null.
  const predictionAccuracy = await buildMonthlyAccuracy(kv, period, SERVICES.map(s => s.id))
    .catch((err) => { console.warn(`[monthly-archive] accuracy aggregate failed for ${period}:`, err instanceof Error ? err.message : err); return null })
  const predictionBaseline = await buildMonthlyBaselineComparison(kv, period, overridesOverride ?? await readOverridesFresh(kv))
    .catch((err) => { console.warn(`[monthly-archive] baseline comparison failed for ${period}:`, err instanceof Error ? err.message : err); return null })

  const archive: MonthlyArchive = {
    period,
    generatedAt: new Date().toISOString(),
    daysCollected,
    services,
    security,
    degradation,
    predictionAccuracy,
    predictionBaseline,
  }
  const followThrough = archiveFollowThrough(archive)
  if (followThrough) archive.degradation!.followThrough = followThrough

  await attachMonthlyNarrative(archive, narrativeOpts)
  return archive
}

export async function attachMonthlyNarrative(archive: MonthlyArchive, narrativeOpts?: NarrativeAiOptions): Promise<void> {
  // AI retrospective narrative (#426). Best-effort — generateMonthlyNarrative
  // never throws (catches internally and returns null), but the extra guard
  // here is defense-in-depth: a narrative-generation hiccup must never lose the
  // deterministic archive. Only attempt when an AI binding or API key is given.
  if (narrativeOpts && (narrativeOpts.ai || narrativeOpts.apiKey)) {
    try {
      archive.narrative = await generateMonthlyNarrative(archive, narrativeOpts)
    } catch (err) {
      console.error(`[monthly-archive] narrative generation threw for ${archive.period}:`, err instanceof Error ? err.message : err)
      archive.narrative = null
    }
  }
}

/** `expiredDaysInMonth` sentinel: `month` is a real calendar month that has not ended, so it is not
 *  rebuildable (#1274). Any negative is a refusal, so a caller testing only `< 0` stays correct. */
export const MONTH_NOT_ENDED = -2

/**
 * How many days of `month` (YYYY-MM) can no longer be read back from `history:{date}` (#1260).
 *
 * `buildMonthlyArchive` sources every day of uptime from those keys, and they expire. A rebuild of a
 * month with expired days therefore produces an archive that is *worse* than the one already stored —
 * and `archive:monthly` is TTL-less, so the write is not recoverable. `0` means a full rebuild.
 *
 * Two distinct negatives (#1274): `-1` = not a month this function can score (unparseable, or a
 * month number outside 1-12), `MONTH_NOT_ENDED` = a real month that has not finished. Both are
 * refusals, so a caller testing only `< 0` stays correct; the split exists so the one caller that
 * reports back to a human can say which. Note a far-future year is `MONTH_NOT_ENDED`, not `-1` —
 * literally true, and the reason the two are worth telling apart is the CURRENT month, not a typo.
 *
 * `retentionDays` is passed in rather than imported so this stays pure and free of a cycle back to
 * the writer. Deliberately conservative: a day is counted expired at exactly `retentionDays` old,
 * one day before the key's own expiry, because the caller is guarding a destructive write.
 */
export function expiredDaysInMonth(month: string, retentionDays: number, nowMs: number): number {
  const [year, monthNum] = month.split('-').map(Number)
  // -1, not 0: 0 is the value that means "full rebuild, proceed", so an unparseable month must not
  // report the safest possible answer. The caller 400s on a negative.
  if (!year || !monthNum) return -1
  // #1274 — an out-of-range month must stay `-1`. `Date.UTC` rolls `2026-13` over into 2027-01, so
  // the not-ended check below would otherwise classify it as a real month still running. Defence in
  // depth on an exported pure function: the one production caller rejects it on a format check
  // first, so nothing reaches this today.
  if (monthNum < 1 || monthNum > 12) return -1
  const now = new Date(nowMs)
  const todayMs = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())
  // #1274 — a month that has not ENDED is not rebuildable, and the current month is the dangerous
  // half of that. It used to return `0`, which is indistinguishable from a legitimate full rebuild
  // of a completed recent month, so a mid-month rebuild froze a PARTIAL archive — and the month-end
  // cron then never replaces it, because it writes the previous month only when nothing is stored
  // (`index.ts`: `if (!existing)`). The #1260 `:prev:` backup does not cover this either: a
  // first-ever write has no prior bytes to copy, so no `:prev:` key is created.
  // One condition covers both cases: the first day of the FOLLOWING month is still in the future.
  if (Date.UTC(year, monthNum, 1) > todayMs) return MONTH_NOT_ENDED
  const daysInMonth = new Date(Date.UTC(year, monthNum, 0)).getUTCDate()
  let expired = 0
  for (let day = 1; day <= daysInMonth; day++) {
    const ageDays = Math.floor((todayMs - Date.UTC(year, monthNum - 1, day)) / 86_400_000)
    if (ageDays >= retentionDays) expired++
  }
  return expired
}

/** #1504 — per-service field groups whose presence a rebuild decides from today's `scoreData` and `SERVICES`
 *  config. Where the rebuild produces no value for any field the stored group holds, the stored group is kept whole. */
export const BUILD_DAY_FIELD_GROUPS = [
  ['officialUptime', 'uptimeSource', 'score', 'grade', 'scoreConfidence'],
  ['components'],
  ['incidentSourceStale'],
] as const satisfies readonly (readonly (keyof MonthlyServiceData)[])[]

export interface CarriedFieldGroup {
  service: string
  fields: string[]
}

export function mergeRebuiltArchive(
  prior: MonthlyArchive,
  rebuilt: MonthlyArchive,
): { archive: MonthlyArchive; carried: CarriedFieldGroup[] } {
  const carried: CarriedFieldGroup[] = []
  const services: Record<string, MonthlyServiceData> = {}
  for (const [id, next] of Object.entries(rebuilt.services)) {
    const stored = (prior.services as Record<string, unknown>)?.[id]
    if (typeof stored !== 'object' || stored === null || Array.isArray(stored)) {
      services[id] = next
      continue
    }
    const from = stored as Record<string, unknown>
    let out: Record<string, unknown> = next as unknown as Record<string, unknown>
    for (const group of BUILD_DAY_FIELD_GROUPS) {
      if (!group.some((f) => out[f] == null && from[f] != null)) continue
      out = { ...out }
      for (const f of group) {
        if (f in from) out[f] = from[f]
        else delete out[f]
      }
      carried.push({ service: id, fields: [...group] })
    }
    services[id] = out as unknown as MonthlyServiceData
  }
  for (const [id, stored] of Object.entries(prior.services ?? {})) {
    if (SERVICE_REMOVED_AT[id] && !removedByMonth(SERVICE_REMOVED_AT[id], rebuilt.period)) services[id] = stored
  }
  return { archive: { ...rebuilt, services }, carried }
}

/**
 * What a stored archive actually holds (#1260). A rebuild must not hold less.
 *
 * Counted structurally rather than field-by-field: every optional top-level section and every
 * per-service measurement comes from a KV source with its own TTL — `history:` 90d, `incidents:` /
 * `security:` / `probe-degradation:` 60d, `probe:daily:` 90d — so any of them can drop to null
 * without the two counters named in the bug report moving. Enumerating the ones we happen to know
 * about is how the first version of this guard missed four of six sources.
 *
 * `incidentIds` is a set rather than a count because a shrink is not always a loss: a suppression
 * removes ids.
 * The caller subtracts the ids it can explain; whatever is left vanished for a reason nobody chose.
 */
export interface ArchiveCensus {
  daysCollected: number
  services: number
  servicesWithUptime: number
  servicesWithScore: number
  servicesWithLatency: number
  servicesWithOfficialUptime: string[]
  servicesWithComponents: string[]
  sectionKeys: string[]
  incidentIds: string[]
}

export function archiveContentCensus(raw: unknown): ArchiveCensus | null {
  // Not a plausible archive object → `null`, which the caller treats as UNREADABLE rather than as an
  // empty census. An array, a string, or `null` itself must not census as "holds nothing".
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null
  const archive = raw as {
    daysCollected?: unknown
    services?: Record<string, Record<string, unknown>>
    [k: string]: unknown
  }
  if (typeof archive.services !== 'object' || archive.services === null || Array.isArray(archive.services)) return null
  // A wrong-typed required scalar is "not a plausible archive", not "held nothing" — coercing it to 0
  // is the same fail-open the null return exists to prevent.
  if (typeof archive.daysCollected !== 'number') return null

  const entries = Object.values(archive.services)
  const incidentIds: string[] = []
  const servicesWithOfficialUptime: string[] = []
  const servicesWithComponents: string[] = []
  let servicesWithUptime = 0
  let servicesWithScore = 0
  let servicesWithLatency = 0
  for (const [id, svc] of Object.entries(archive.services)) {
    if (svc?.uptime != null) servicesWithUptime++
    if (svc?.score != null) servicesWithScore++
    if (svc?.avgLatencyMs != null) servicesWithLatency++
    if (svc?.officialUptime != null) servicesWithOfficialUptime.push(id)
    if (Array.isArray(svc?.components)) servicesWithComponents.push(id)
    const list = svc?.incidentList
    if (Array.isArray(list)) {
      for (const inc of list) {
        const id = (inc as { id?: unknown } | null)?.id
        if (typeof id === 'string') incidentIds.push(id)
      }
    }
  }
  // Optional top-level sections, collected generically so a section added later is covered without
  // anyone remembering to widen this. Compared as a KEY SET rather than a count: a count lets a
  // gained section mask a lost one, which is reachable on any rebuild (the narrative regenerates and
  // predictionAccuracy may newly resolve). `narrative` is excluded outright — it is a regenerable AI
  // draft that returns null on any gateway blip, so guarding it refuses rebuilds that lose nothing.
  const NOT_A_SECTION = new Set(['period', 'generatedAt', 'daysCollected', 'services', 'narrative'])
  const sectionKeys = Object.entries(archive)
    .filter(([k, v]) => !NOT_A_SECTION.has(k) && v != null)
    .map(([k]) => k)
    .sort()

  return {
    daysCollected: archive.daysCollected,
    services: entries.length,
    servicesWithUptime,
    servicesWithScore,
    servicesWithLatency,
    servicesWithOfficialUptime,
    servicesWithComponents,
    sectionKeys,
    incidentIds,
  }
}

/**
 * Which census entries a rebuild would shrink, ignoring incident ids the caller can account for.
 * Empty = the rebuild is not a downgrade.
 */
export function censusRegressions(
  prior: ArchiveCensus,
  next: ArchiveCensus,
  explainedMissingIds: Set<string> = new Set(),
): string[] {
  const out: string[] = []
  for (const key of ['daysCollected', 'services', 'servicesWithUptime', 'servicesWithScore', 'servicesWithLatency'] as const) {
    if (next[key] < prior[key]) out.push(key)
  }
  const lostSections = prior.sectionKeys.filter((k) => !next.sectionKeys.includes(k))
  if (lostSections.length > 0) out.push(`sections:${lostSections.join('+')}`)
  for (const key of ['servicesWithOfficialUptime', 'servicesWithComponents'] as const) {
    const lost = prior[key].filter((id) => !next[key].includes(id))
    if (lost.length > 0) out.push(`${key}:${lost.join('+')}`)
  }
  const nextIds = new Set(next.incidentIds)
  const unexplained = prior.incidentIds.filter((id) => !nextIds.has(id) && !explainedMissingIds.has(id))
  if (unexplained.length > 0) out.push('incidents')
  return out
}

/** Check if we should run monthly archive (1st of month, UTC 12:00-12:14 or catch-up 13:00-13:14) */
export function isInMonthlyArchiveWindow(
  utcDate: number,
  utcHours: number,
  utcMinutes: number,
): { inWindow: boolean; isCatchUp: boolean } {
  if (utcDate !== 1) return { inWindow: false, isCatchUp: false }
  // #1627 — not 00:00Z: a status page west of UTC is still on the month's last LOCAL day then (to
  // 12:00Z for UTC−12), and that day's synthesized row is banked only once it closes.
  const isNormal = utcHours === 12 && utcMinutes < 15
  const isCatchUp = utcHours === 13 && utcMinutes < 15
  if (!isNormal && !isCatchUp) return { inWindow: false, isCatchUp: false }
  return { inWindow: true, isCatchUp: !isNormal }
}

// ── Archive-ready Discord notification (aiwatch-reports#4) ───────────
//
// The aiwatch-reports `generate-report.yml` workflow is `workflow_dispatch`-only,
// so operators have to remember to click "Run workflow" on the 1st. This hook fires
// a one-shot Discord ping with the workflow URL the moment the monthly archive lands.

export const REPORTS_WORKFLOW_URL =
  'https://github.com/bentleypark/aiwatch-reports/actions/workflows/generate-report.yml'

export function archiveNotifiedKey(period: string): string {
  return `archive:notified:${period}`
}

// ── Short-archive verdict (#1355) ────────────────────────────────────
//
// "Is this archive short of the month it claims to cover?" — in ONE place. Two consumers ask it, and
// they are deliberately different in cadence: the month-end "archive ready" ping asks once, at build
// time; the daily summary asks every day until it is repaired. Computing it twice off the same two
// numbers is the second-copy point `feedback_shared_primitive_over_parallel_copies` names, so it is a
// primitive rather than an inline comparison at each site.
//
// Returns `null` — no verdict — rather than a "not short" record, so a caller cannot accidentally
// render a reassuring line from a period it could not evaluate. An unparseable or out-of-range period
// is one such case: `getMonthDates` happily answers for month 13 (`new Date(y, 13, 0)` rolls into the
// next year), and inventing an `expectedDays` from that would manufacture a mismatch out of a typo.
export interface ShortArchive {
  period: string
  daysCollected: number
  /** The month's calendar-day count — what `daysCollected` should equal for a complete archive. */
  expectedDays: number
  missingDays: number
}

// What the daily check found about the previous month's permanent record. `missing` is a SEPARATE
// state, not an absence of verdict: a read fault on the archive key skips the build, and a cron that
// misses both windows never revisits the month, so the archive-build `catch` — the only thing that
// writes `archive:failed:{period}` and pings Discord — is not entered on those paths. A month that was
// never written can therefore reach this check unannounced, and it is worse than one short by a day.
export type ArchiveHealth =
  | ({ state: 'short' } & ShortArchive)
  | { state: 'missing'; period: string }

// #1355 — the rebuild tradeoff, stated ONCE. Two operator messages carry it (the month-end embed
// below and the daily summary line), and they contradicted each other the moment one was corrected in
// isolation. `buildMonthlyArchive` re-reads the same source keys, and the #1260 guard refuses only a
// result that DECREASED, so an equal-and-still-short rebuild is accepted and written — after
// re-snapshotting score/uptime from current data (`resolveArchiveOfficialUptime`).
export const ARCHIVE_REBUILD_CAVEAT =
  '`POST /api/admin/rebuild-archive` re-reads the same source keys, so it only helps while the lost day is still readable — and it re-snapshots score/uptime from CURRENT data into that month, so over a stored month it needs `resnapshot: true`. Check before running one.'

export function shortArchiveOf(period: string, daysCollected: number): ShortArchive | null {
  const match = /^(\d{4})-(\d{2})$/.exec(period)
  if (!match) return null
  const year = Number(match[1])
  const month = Number(match[2])
  if (month < 1 || month > 12) return null
  if (!Number.isFinite(daysCollected)) return null
  const expectedDays = getMonthDates(year, month).length
  if (expectedDays === 0) return null
  if (daysCollected >= expectedDays) return null
  return { period, daysCollected, expectedDays, missingDays: expectedDays - daysCollected }
}

/**
 * Build the Discord embed for "monthly archive ready — go generate the draft" pings.
 * Pure function for testability; the cron handler owns KV dedup + the send itself.
 *
 * `period` is the YYYY-MM covered by the archive (e.g. `"2026-04"` for April).
 * Invalid periods fall back to the raw string so a malformed call still produces a
 * readable embed rather than `"Invalid Date"`.
 */
// #1355 — `expectedDays` defaults to `daysCollected` (no mismatch reported) so an existing 3-arg
// caller is unaffected; the cron call site passes the month's actual calendar-day count. Stays a
// pure string-then-compare so the embed shape is testable independently of how the caller derives
// `expectedDays` (see `maybeNotifyArchiveReady` in index.ts for that derivation's own rationale).
export function buildArchiveReadyEmbed(
  period: string,
  serviceCount: number,
  daysCollected: number,
  expectedDays: number = daysCollected,
  reissued: ReissuedPair[] = [],
): { title: string; description: string; color: number } {
  let monthLabel = period
  const match = /^(\d{4})-(\d{2})$/.exec(period)
  if (match) {
    const y = Number(match[1])
    const m = Number(match[2])
    if (m >= 1 && m <= 12) {
      monthLabel = new Date(Date.UTC(y, m - 1, 1)).toLocaleDateString('en-US', {
        month: 'long', year: 'numeric', timeZone: 'UTC',
      })
    }
  }
  const isShort = daysCollected < expectedDays
  const description = [
    `**${monthLabel}** archive is now available in KV (\`archive:monthly:${period}\`).`,
    ``,
    `• Services: ${serviceCount}`,
    `• Days collected: ${daysCollected}${isShort ? ` of ${expectedDays}` : ''}`,
    // `rebuild-archive` is safe here ONLY while acted on promptly (#1260's `:prev:` backup +
    // regression refusal protect the overwrite itself, but `resolveArchiveOfficialUptime`'s
    // docstring and kv-schema.md both warn it is NOT idempotent on an OLDER month — it re-snapshots
    // score/uptime from CURRENT `services:latest`, which can shift figures for a service whose
    // source has since changed). Said explicitly rather than a bare pointer at the endpoint, so this
    // message does not read as contradicting those two warnings.
    ...(isShort ? [``, `⚠️ Short by ${expectedDays - daysCollected} day(s) — a day this month failed to archive. ${ARCHIVE_REBUILD_CAVEAT}`] : []),
    ...(reissued.length > 0 ? [``, formatReissuedPairs(reissued, period)] : []),
    ``,
    `🚀 [**Generate report draft →**](${REPORTS_WORKFLOW_URL})`,
    ``,
    `*Click the link, press "Run workflow", enter month \`${period}\`, and a draft PR will open for review.*`,
  ].join('\n')
  return {
    title: `📦 Monthly Archive Ready — ${period}`,
    description,
    color: isShort || reissued.length > 0 ? 0xd29922 : 0x9B59B6, // amber when short or flagged, purple otherwise (daily summary / monthly ops)
  }
}

const REISSUED_LISTED = 5

export function formatReissuedPairs(pairs: ReissuedPair[], period: string): string {
  const lines = pairs.slice(0, REISSUED_LISTED).map((p) => `• ${p.svcId} — ${p.title.slice(0, 80)}: \`${p.reissuedId}\` replaces ${p.olderIds.map((id) => `\`${id}\``).join(', ')}`)
  if (pairs.length > REISSUED_LISTED) lines.push(`• … and ${pairs.length - REISSUED_LISTED} more`)
  return [
    `⚠️ ${pairs.length} incident(s) banked under two ids — the newer id was minted after the incident resolved (looks like a provider re-issue):`,
    ...lines,
    `Check the provider's page, then correct the month with a \`ROW_REPLACEMENTS\` entry (\`npx tsx scripts/patch-archive-derived-dupes.ts --period ${period} --correction <name>\`).`,
  ].join('\n')
}

/** The archive-ready notice for a stored archive, or null when the stored JSON does not parse. */
export function archiveReadyEmbedFromRaw(
  archiveRaw: string,
  period: string,
): { title: string; description: string; color: number } | null {
  let parsed: { services?: Record<string, { incidentList?: MonthlyIncidentEntry[] }>; daysCollected?: unknown } | null
  try {
    parsed = JSON.parse(archiveRaw)
  } catch {
    return null
  }
  if (!parsed) return null
  const services = parsed.services ?? {}
  const daysCollected = typeof parsed.daysCollected === 'number' ? parsed.daysCollected : 0
  const short = shortArchiveOf(period, daysCollected)
  let reissued: ReissuedPair[] = []
  try {
    reissued = findReissuedDuplicates(services)
  } catch (err) {
    console.warn(`[monthly-archive] re-issued-id check failed for ${period} — sending the notice without it:`, err instanceof Error ? err.message : err)
  }
  return buildArchiveReadyEmbed(period, Object.keys(services).length, daysCollected, short?.expectedDays ?? daysCollected, reissued)
}
