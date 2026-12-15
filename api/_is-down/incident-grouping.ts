// Server-side incident grouping for /is-X-down SSR pages.
//
// Keep in sync with src/utils/incidentGrouping.js (SPA side). The SPA groups by the viewer's local
// day; the SSR page must be deterministic across visitors, so it renders UTC days and
// `regroupClientJs` (html-template.ts) regroups in the browser.
//
// Background (same as SPA): BetterStack-backed feeds (Together, HuggingFace, Modal;
// fireworks left this group in #1198 — migrated to incident.io) emit a separate
// "<model> — recovered" entry per transient blip. Same-day
// normalized-title clusters of ≥2 collapse into a single group row so the visible list
// stays readable while the underlying data remains intact for downstream pipelines.
//
// Threshold lowered from ≥3 to ≥2 in #373 (in lockstep with SPA) so Mistral's auto-monitoring
// 2-3-per-day-per-endpoint pattern clusters too — previously they fell just under the old cap.
//
// See #282 (SPA grouping), #321 (SSR 30-day window + grouping), #373 (≥3 → ≥2 retune).

export const GROUP_THRESHOLD = 2

// Generic auto-monitoring title patterns — anchored to match only bare
// Statuspage placeholders. Real human-curated copy must NOT match. See
// `GENERIC_TITLE_PATTERNS` in `worker/src/ai-analysis.ts` (source of truth)
// and `src/utils/incidentGrouping.js` (SPA mirror). #387.
const GENERIC_TITLE_PATTERNS: RegExp[] = [
  /^investigating (an |the |this )?issue\.?$/i,
  /^(service |system )?(disruption|outage|issue|incident)\.?$/i,
  /^we are (currently )?(investigating|aware)( (of )?(an?|this|the) (issue|incident|problem))?\.?$/i,
  /^(scheduled |planned )?maintenance\.?$/i,
  /^(partial |minor |major )?(service )?(degradation|interruption)\.?$/i,
]

/** Stable serialized form for cross-file parity assertions. See worker mirror. */
export const GENERIC_TITLE_PATTERNS_SOURCES: readonly string[] = GENERIC_TITLE_PATTERNS.map(
  (p) => `${p.source}::${p.flags}`,
)

export function isGenericTitle(title: string | null | undefined): boolean {
  const t = String(title ?? '').trim()
  return GENERIC_TITLE_PATTERNS.some((p) => p.test(t))
}

// Latest-activity timestamp in ms for sort ordering — resolved incidents prefer
// `resolvedAt` so a recently-resolved entry outranks an older resolved one,
// matching `getLatestActivity` in `src/utils/incidentSort.js`, except that the
// active branch uses `startedAt` only — the SPA's timeline-based promotion
// ("last timeline entry post-dates startedAt → use that") is not mirrored here.
// Used as the cross-row sort key in `groupIncidents`
// so the visible Incidents / ServiceDetails / Is X Down order matches Overview
// (#411 follow-up to #406).
export function getLatestActivityMs(inc: { status: string; startedAt: string; resolvedAt?: string | null; derived?: string; continuing?: true }): number {
  // #1623 — a continuing day row has not resolved; its `resolvedAt` is only its day total's end.
  if (inc.status === 'resolved' && inc.resolvedAt && !(inc.derived === 'status_history' && inc.continuing)) {
    return new Date(inc.resolvedAt).getTime()
  }
  return new Date(inc.startedAt).getTime()
}

/** #2193 — the instant a closed incident is placed in a recency window by. Mirrors `isWithinPeriod`
 *  (`src/utils/archiveMerge.js`) for a resolved incident (`period-window-parity.test.js`); a day row's
 *  `resolvedAt` is synthesized, so it stays on its day. */
export function periodActivityMs(inc: { status: string; startedAt: string; resolvedAt?: string | null; derived?: string; timeline?: Array<{ stage: string; at: string }> }): number {
  if (inc.derived === 'status_history' || inc.status !== 'resolved') return new Date(inc.startedAt).getTime()
  const tl = inc.timeline ?? []
  const at = inc.resolvedAt ?? [...tl].reverse().find((t) => t.stage === 'resolved')?.at ?? tl[tl.length - 1]?.at ?? inc.startedAt
  return new Date(at).getTime()
}

/** #2193 — whether an incident belongs to a trailing window: an open one always does, a closed one by
 *  `periodActivityMs`. */
export function inRecencyWindow(inc: Parameters<typeof periodActivityMs>[0], cutoff: number): boolean {
  return inc.status !== 'resolved' || periodActivityMs(inc) >= cutoff
}

/** Whole minutes as DISPLAYED. Mirrors `formatDuration` (`worker/src/utils.ts`) and
 *  `displayedMinutes` (`src/utils/incidentSort.js`) — a comparator on a different rounding splits two
 *  rows that read identically and ties two that do not. */
function displayedMinutes(ms: number): number {
  return Math.max(1, Math.ceil(ms / 60_000))
}

/** The length `compareDerivedSameDay` orders by; null for a record with no end. */
export function derivedSpanMinutes(i: GroupingIncident): number | null {
  if (!i.startedAt || !i.resolvedAt) return null
  const ms = new Date(i.resolvedAt).getTime() - new Date(i.startedAt).getTime()
  return Number.isFinite(ms) ? displayedMinutes(ms) : null
}

/**
 * #1292 — `status_history`-derived incidents on the SAME day: a record with no end first, then longest
 * first, then resource name.
 *
 * MIRROR of `compareDerivedSameDay` in `src/utils/incidentSort.js`; the Edge bundle cannot import from
 * `src/`. Pinned against the SPA copy by `src/utils/__tests__/derived-same-day-order.test.js`, which
 * drives BOTH through their real grouping pipelines.
 */
function compareDerivedSameDay(a: GroupingIncident, b: GroupingIncident): number {
  const aMin = derivedSpanMinutes(a)
  const bMin = derivedSpanMinutes(b)
  if (aMin !== bMin) {
    if (aMin === null) return -1
    if (bMin === null) return 1
    return bMin - aMin
  }
  return (a.title ?? '').localeCompare(b.title ?? '')
}

export interface GroupingIncident {
  id: string
  title: string
  startedAt: string
  status: string
  // Non-optional to match the ServiceData.incidents[].impact shape emitted by the worker
  // (`string | null` — never undefined). The JS reference in src/utils/incidentGrouping.js
  // relies on `impact != null` which accepts both — keeping this required here prevents
  // the SSR entry from drifting from the upstream contract.
  impact: string | null
  duration?: string | null
  resolvedAt?: string | null
  // #983 — worker-stamped: the provider's auto-monitor opened this incident, so `impact` is
  // component-derived rather than a human severity call. Optional because only opted-in services
  // (ServiceConfig.autoMonitorTitles) emit it.
  autoMonitor?: boolean
  timeline?: Array<{ stage: string; text: string | null; at: string }>
  // #1292 — worker-synthesized from a per-day `status_history` bucket. Declared, not merely present at
  // runtime: an undeclared optional makes TypeScript's weak-type check prove the guards below can never
  // fire. Kept in lockstep with `src/utils/incidentGrouping.js`.
  derived?: 'status_history'
  /** #1292 — the page-local day; see `worker/src/types.ts`. */
  derivedDay?: string
  /** #1622 — a `derived` row whose resource is still down now; see `worker/src/types.ts`. */
  continuing?: true
  /** #1623 — the multi-day outage this day row belongs to; see `OutageRun` in `worker/src/types.ts`. */
  outageRun?: { id: string; startDay: string; endDay: string; days: number; downSec: number; ongoing: boolean }
  /** #1390 — `startedAt` is an ANCHOR on this incident's own `resolvedAt`; no elapsed time is
   *  derivable. Declared for the same reason `derived` above is: an undeclared optional lets
   *  TypeScript's weak-type check prove the guards that read it can never fire. */
  startUnknown?: boolean
}

export interface GroupRow {
  kind: 'group'
  dayKey: string
  normalizedTitle: string
  heading: string
  count: number
  rangeStart: string
  rangeEnd: string
  statusCounts: Record<string, number>
  uniformStatus: boolean
  entries: GroupingIncident[]
  /** #1623 — one multi-day outage (entries share `outageRun`); mirror of the SPA row. */
  run?: true
  startDay?: string
  endDay?: string
  ongoing?: boolean
  downSec?: number
}

export interface SingleRow {
  kind: 'single'
  incident: GroupingIncident
}

export type GroupedRow = GroupRow | SingleRow

export function normalizeTitle(title: string | null | undefined): string {
  return String(title ?? '').replace(/\s*—\s*(recovered|down)\s*$/i, '').trim()
}

// #1947 — a worker-tagged title that leads with a state ("Partial outage: s.jina.ai"). The state
// changes during one episode, so the group key is what follows it and the row names the states seen.
// Lockstep with the SPA.
const AUTO_MONITOR_STATE_PREFIX_RE = /^(degraded performance|partial outage|service outage):\s*/i
export const AUTO_MONITOR_STATES = ['Degraded performance', 'Partial outage', 'Service outage']
export function autoMonitorState(inc: GroupingIncident): string | undefined {
  const found = inc.autoMonitor ? AUTO_MONITOR_STATE_PREFIX_RE.exec(inc.title)?.[1].toLowerCase() : undefined
  return AUTO_MONITOR_STATES.find((s) => s.toLowerCase() === found)
}
function groupTitle(inc: GroupingIncident): string {
  const title = normalizeTitle(inc.title)
  return inc.autoMonitor ? title.replace(AUTO_MONITOR_STATE_PREFIX_RE, '') : title
}
function groupHeading(entries: GroupingIncident[], key: string): string {
  const seen = new Set(entries.map(autoMonitorState))
  const states = AUTO_MONITOR_STATES.filter((s) => seen.has(s))
  return states.length ? `${states.join(' / ')}: ${key}` : key
}

// BetterStack auto-recovery flap marker — "<model> — recovered" / "<model> — down".
// BetterStack tags these transient model blips with a `minor` impact (not null), so the
// `impact != null` guard alone leaves them ungrouped and they swamp the history (#597,
// Together/Fireworks). The suffix is machine-emitted (human-curated incidents don't title
// themselves "X — recovered"), and the ≥2 same-(day, normalized-title) GROUP_THRESHOLD
// guards against folding a genuine one-off. Kept in lockstep with the SPA copy
// (`src/utils/incidentGrouping.js`); the alert-side `FLAP_TITLE_RE` in
// `worker/src/alerts.ts` matches the same suffix but is case-sensitive — this display
// copy adds the `/i` flag as a deliberate (BetterStack emits lowercase) widening.
const FLAP_TITLE_RE = /\s*—\s*(recovered|down)\s*$/i
export function isFlapTitle(title: string | null | undefined): boolean {
  return FLAP_TITLE_RE.test(String(title ?? ''))
}

// Instatus auto-monitor noise marker — "<Component> Degraded" / "<Component> Degraded
// Performance", optionally trailed by a "- <model>" or "· <service>" tail. Instatus maps
// DEGRADEDPERFORMANCE → `minor` (not null) by design (#564), so these auto-monitor blips
// escape the `impact != null` guard and swamp the history the same way BetterStack flaps do
// (#599, Mistral). The status word must sit at the end (or before the "-"/"·" tail) so prose
// like "API degraded due to upstream" does NOT match; with the minor gate + ≥2 same-(day,
// normalized-title) GROUP_THRESHOLD this stays tight. "Down" is deliberately excluded
// (broader false-positive surface; the observed noise is all "Degraded"). Lockstep with SPA.
const AUTOMONITOR_TITLE_RE = /\bdegraded(\s+performance)?\b\s*(?:[·\-]\s.*)?$/i
// #1200 — Fireworks' templated incident.io title: "Service Degradation for <model>", with a U+00A0 after
// "for" (hence `\s`). Anchored, so it cannot match prose that merely mentions a degradation. Lockstep with SPA.
const SERVICE_DEGRADATION_FOR_RE = /^Service\s+Degradation\s+for\s+\S.*$/i
export function isAutoMonitorTitle(title: string | null | undefined): boolean {
  const t = String(title ?? '')
  return AUTOMONITOR_TITLE_RE.test(t) || SERVICE_DEGRADATION_FOR_RE.test(t)
}

/** The title `inc` groups under with others of its day; null when it never groups by day. */
export function bucketKey(inc: GroupingIncident): string | null {
  // Real human-curated incidents (impact != null) skip clustering — EXCEPT
  // (a) Statuspage auto-monitoring placeholders (Character.AI, #387),
  // (b) machine-emitted `minor` auto-monitor noise: BetterStack flap markers
  // "<model> — recovered/down" (#597, Together/Fireworks) + Instatus "<X> Degraded"
  // blips (#599, Mistral), and (c) worker-tagged `autoMonitor` incidents (#983, Twelve Labs),
  // whose `impact` may be 'major' purely because one sub-component read `major_outage`.
  // All cluster because the impact is boilerplate, not curation.
  // Lockstep with src/utils/incidentGrouping.js.
  const isMinorAutoNoise = inc.impact === 'minor' && (isFlapTitle(inc.title) || isAutoMonitorTitle(inc.title))
  // #1292 — never group a synthesized incident. Kept in lockstep with the SPA copy in
  // `src/utils/incidentGrouping.js`: it wears the "<resource> — down" suffix `isFlapTitle`
  // keys on but is one whole DAY of downtime, and grouping buckets on the VIEWER's local day, so it
  // could merge with a real feed item and print the reconstructed anchor at minute precision (a
  // group range carries no `dayOnly`).
  if (inc.derived === 'status_history'
    || (inc.impact != null && !inc.autoMonitor && !isGenericTitle(inc.title) && !isMinorAutoNoise)) {
    return null
  }
  return groupTitle(inc)
}

function localDayKey(iso: string, timeZone: string): string {
  return new Date(iso).toLocaleDateString('en-CA', { timeZone })
}

export function groupIncidents(
  incidents: GroupingIncident[],
  options: { timeZone?: string } = {},
): GroupedRow[] {
  if (!Array.isArray(incidents) || incidents.length === 0) return []
  const { timeZone = 'UTC' } = options

  const buckets = new Map<string, { dayKey: string; normalizedTitle: string; entries: GroupingIncident[]; firstIdx: number }>()
  const ungroupable: Array<{ idx: number; inc: GroupingIncident }> = []
  const runs = new Map<string, { info: NonNullable<GroupingIncident['outageRun']>; entries: GroupingIncident[]; firstIdx: number }>()

  incidents.forEach((inc, idx) => {
    // #1623 — consecutive day rows the worker proved to be ONE outage group on that key, across days.
    const info = inc.derived === 'status_history' ? inc.outageRun : undefined
    if (info) {
      const run = runs.get(info.id) ?? { info, entries: [], firstIdx: idx }
      run.entries.push(inc)
      runs.set(info.id, run)
      return
    }
    const nt = bucketKey(inc)
    if (nt === null) {
      ungroupable.push({ idx, inc })
      return
    }
    const dayKey = localDayKey(inc.startedAt, timeZone)
    const key = `${dayKey}::${nt}`
    let bucket = buckets.get(key)
    if (!bucket) {
      bucket = { dayKey, normalizedTitle: nt, entries: [], firstIdx: idx }
      buckets.set(key, bucket)
    }
    bucket.entries.push(inc)
  })

  const rows: Array<{ row: GroupedRow; sortKey: number; idx: number }> = []

  for (const { dayKey, normalizedTitle: nt, entries, firstIdx } of buckets.values()) {
    if (entries.length >= GROUP_THRESHOLD) {
      const startedAtTimes = entries.map((e) => e.startedAt)
      const rangeStart = startedAtTimes.reduce((a, b) => (a < b ? a : b))
      // rangeEnd stays as the displayed time *range* (max startedAt across the
      // bucket). Cross-row sort uses latest activity computed separately so a
      // group's most-recently-resolved entry ranks the group correctly even when
      // startedAt-rangeEnd would have placed it elsewhere (#411).
      const rangeEnd = startedAtTimes.reduce((a, b) => (a > b ? a : b))
      const statusCounts: Record<string, number> = {}
      for (const e of entries) statusCounts[e.status] = (statusCounts[e.status] ?? 0) + 1
      const latestActivityMs = entries.reduce((m, e) => Math.max(m, getLatestActivityMs(e)), 0)
      rows.push({
        row: {
          kind: 'group',
          dayKey,
          normalizedTitle: nt,
          heading: groupHeading(entries, nt),
          count: entries.length,
          rangeStart,
          rangeEnd,
          statusCounts,
          uniformStatus: Object.keys(statusCounts).length === 1,
          entries,
        },
        sortKey: latestActivityMs,
        idx: firstIdx,
      })
    } else {
      entries.forEach((inc) => {
        const idx = incidents.indexOf(inc)
        rows.push({ row: { kind: 'single', incident: inc }, sortKey: getLatestActivityMs(inc), idx })
      })
    }
  }

  for (const { idx, inc } of ungroupable) {
    rows.push({ row: { kind: 'single', incident: inc }, sortKey: getLatestActivityMs(inc), idx })
  }

  for (const { info, entries, firstIdx } of runs.values()) {
    const status = info.ongoing ? 'ongoing' : 'resolved'
    const newestFirst = [...entries].sort((a, b) => (b.derivedDay ?? '').localeCompare(a.derivedDay ?? ''))
    rows.push({
      row: {
        kind: 'group',
        run: true,
        dayKey: info.startDay,
        startDay: info.startDay,
        endDay: info.endDay,
        ongoing: info.ongoing,
        downSec: info.downSec,
        normalizedTitle: `${normalizeTitle(entries[0].title)} — down`,
        heading: `${normalizeTitle(entries[0].title)} — down`,
        count: info.days,
        rangeStart: newestFirst[newestFirst.length - 1].startedAt,
        rangeEnd: newestFirst[0].startedAt,
        statusCounts: { [status]: entries.length },
        uniformStatus: true,
        entries: newestFirst,
      },
      sortKey: entries.reduce((m, e) => Math.max(m, getLatestActivityMs(e)), 0),
      idx: firstIdx,
    })
  }

  rows.sort((a, b) => {
    if (a.sortKey !== b.sortKey) return b.sortKey - a.sortKey
    return a.idx - b.idx
  })

  const daySlots = new Map<string, number[]>()
  rows.forEach(({ row }, slot) => {
    if (row.kind !== 'single' || row.incident.derived !== 'status_history' || row.incident.derivedDay === undefined) return
    daySlots.set(row.incident.derivedDay, [...(daySlots.get(row.incident.derivedDay) ?? []), slot])
  })
  for (const slots of daySlots.values()) {
    const ordered = slots.map((slot) => rows[slot]).sort((a, b) => compareDerivedSameDay((a.row as SingleRow).incident, (b.row as SingleRow).incident))
    slots.forEach((slot, i) => { rows[slot] = ordered[i] })
  }

  return rows.map((r) => r.row)
}
