// #1019 — Operator incident duration-OVERRIDE layer.
//
// Sibling of the #904 suppression layer, for a different problem. An incident's `duration` is derived
// from the provider's PAPERWORK timestamps (`resolved_at − created_at`; parsers/statuspage.ts). When a
// provider leaves an incident open long AFTER the affected component actually recovered, that duration
// massively overstates real impact — e.g. Cursor `h71m65my586h` (2026-07-14): IDE went
// `degraded_performance` at 19:52 UTC and was already `operational` well before the formal 09:11 UTC
// resolve, yet our stored duration is 13h 20m (the sibling "- Sol" incident on the same component
// resolved in 18 min — the best proxy for when the shared degradation actually cleared).
//
// Suppression HIDES an incident; an override KEEPS it but PINS its duration to an operator-stated value.
// It corrects the monthly-report duration stats a paperwork-inflated duration distorts
// (`longestIncidentMin`, `totalDowntimeMin`, `avgResolutionMin`, AND the calendar-month `monthlyScore`
// whose MTTR reads the same per-incident durations — #993) and the per-incident duration on the read
// surfaces, WITHOUT deleting the incident (which suppression would). It corrects BOTH `durationMin` AND
// the derived `resolvedAt` (= `startedAt + durationMin`), so timestamp-derived consumers — the grouped-
// incident row duration (`sumGroupDuration`) and the Uptime calendar span — agree with `durationMin`
// rather than still painting the paperwork span.
//
// WHY A DEDICATED MECHANISM, NOT A ONE-OFF KV EDIT: `accumulateMonthlyIncidents` rewrites a stored duration
// whenever the feed's differs (`dur !== oldDur`), overwriting a manually-lowered value on the
// next cron while the incident is still in the live feed. An override is applied on READ/BUILD instead
// (the same rebuild-safe shape as `filterSuppressedFromMonthly`), so it never fights the accumulator.
//
// APPLY POINTS — search for the callers of `readOverridesFresh`, `readOverridesFreshResult` and
// `readOverrides`. The last is the live serving path (#2165): the snapshot `cacheRead` returns and the
// list `GET /api/status` serves, with the Score computed over them. The cron's own list, its alerts and
// the accumulator keep the provider's values.

import type { MonthlyIncidents, MonthlyIncidentServiceData } from './monthly-archive'
import { classifyOperatorList, type OperatorListRead } from './suppression'
import type { Incident, ServiceStatus } from './types'
import { formatDuration, isEntryWithoutEnd, isResolvedWithoutEnd } from './utils'

/** KV key holding the operator duration-override list (single JSON array, no TTL — permanent). */
export const OVERRIDES_KEY = 'incident:duration-overrides'

/** Pin ONE incident's duration (by id) to an operator-stated minute value. */
export interface DurationOverride {
  id: string
  durationMin: number
  /** #2162 — the start the operator means (ISO). Absent: the row keeps its stored `startedAt`. */
  startedAt?: string
  reason?: string
  createdAt?: string
  by?: string
}

const ISO_DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/

/** #2162 — a stated start as ISO Z, or null when the value is not an ISO date-time with a zone. */
export function parseOverrideStart(v: unknown): string | null {
  if (typeof v !== 'string' || !ISO_DATE_TIME.test(v)) return null
  const [y, mo, d, h] = v.slice(0, 13).split(/[-T]/).map(Number)
  const day = new Date(Date.UTC(y, mo - 1, d))
  if (day.getUTCMonth() !== mo - 1 || h > 23) return null
  const ms = Date.parse(v)
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null
}

/** Pure: validate/normalize a parsed KV value into well-formed entries, ALSO reporting how many rows
 *  were rejected. A row needs a non-empty `id` and a finite `durationMin >= 0` (0 zeroes the
 *  incident's downtime, allowed).
 *
 *  #1274 — the count exists because a dropped row is indistinguishable from an absent one downstream.
 *  `readOverridesFreshResult` refuses on a non-zero count; `readOverridesFresh` still ignores it.
 *  `dropped` counts ROWS, so a value that is not an array at all reports 0 — reporting 1 there would
 *  let "the list was replaced" masquerade as "one bad row". */
export function normalizeOverridesCounted(parsed: unknown): { list: DurationOverride[]; dropped: number } {
  if (!Array.isArray(parsed)) return { list: [], dropped: 0 }
  const out: DurationOverride[] = []
  let dropped = 0
  for (const raw of parsed) {
    if (!raw || typeof raw !== 'object') { dropped++; continue }
    const e = raw as Record<string, unknown>
    if (typeof e.id !== 'string' || !e.id) { dropped++; continue }
    if (typeof e.durationMin !== 'number' || !Number.isFinite(e.durationMin) || e.durationMin < 0) { dropped++; continue }
    const o: DurationOverride = { id: e.id, durationMin: e.durationMin }
    if (e.startedAt !== undefined) {
      const start = parseOverrideStart(e.startedAt)
      if (!start) { dropped++; continue }
      o.startedAt = start
    }
    if (typeof e.reason === 'string') o.reason = e.reason
    if (typeof e.createdAt === 'string') o.createdAt = e.createdAt
    if (typeof e.by === 'string') o.by = e.by
    out.push(o)
  }
  return { list: out, dropped }
}

/** Pure: validate/normalize a parsed KV value into well-formed entries (drops malformed rows). A row
 *  needs a non-empty `id` and a finite `durationMin >= 0` (0 zeroes the incident's downtime, allowed). */
export function normalizeOverrides(parsed: unknown): DurationOverride[] {
  return normalizeOverridesCounted(parsed).list
}

/** Pure: id → durationMin map for the current list. Last entry wins on a duplicate id. */
export function overrideMap(list: DurationOverride[]): Map<string, number> {
  const m = new Map<string, number>()
  for (const o of list) m.set(o.id, o.durationMin)
  return m
}

/** Pure: return the monthly-accumulator data with overridden incidents' durations PINNED to the
 *  operator value, recomputing each affected service's `totalMinutes`/`longestMinutes` from the
 *  `durations` map (the exact pattern `filterSuppressedFromMonthly` uses) and updating the per-incident
 *  detail: `incidents[].durationMin` (the #915 `aggregateIncidentDurations` source of truth) AND, for an
 *  already-resolved entry with a parseable `startedAt`, `incidents[].resolvedAt = startedAt + durationMin`
 *  so timestamp-derived surfaces (grouped-row duration, uptime calendar span) agree. `count` and
 *  `incidentIds` are unchanged — the incident stays; only its duration is corrected.
 *
 *  Identity-preserving when nothing applies (no needless object churn). Structurally-corrupt input is
 *  returned as-is, mirroring `filterSuppressedFromMonthly`, so a caller outside a try/catch can't throw. */
export function applyDurationOverrides(data: MonthlyIncidents, list: DurationOverride[]): MonthlyIncidents {
  return applyDurationOverridesCounted(data, list).data
}

export interface OverrideMatches { matched: string[]; unmatched: string[]; startNotApplied: string[] }

/** The ids in `list`, each once, as an outcome in which none was applied. */
export function noOverridesApplied(list: DurationOverride[]): OverrideMatches {
  return { matched: [], unmatched: [...new Set(list.map((o) => o.id))], startNotApplied: [] }
}

/** `applyDurationOverrides` and the ids it actually pinned: `matched` is every listed id whose
 *  `durations` entry or `incidents` row it rewrote, so the count comes from the apply step itself. */
export function applyDurationOverridesCounted(data: MonthlyIncidents, list: DurationOverride[]): { data: MonthlyIncidents; matches: OverrideMatches } {
  if (!list.length || !data?.services || typeof data.services !== 'object') return { data, matches: noOverridesApplied(list) }
  const byId = overrideMap(list)
  const startById = new Map<string, string | undefined>(list.map((o) => [o.id, o.startedAt]))
  const applied = new Set<string>()
  const startPinned = new Set<string>()
  const services: Record<string, MonthlyIncidentServiceData> = {}
  let anyChange = false
  for (const [svcId, svc] of Object.entries(data.services)) {
    const ids = svc.incidentIds ?? []
    if (!ids.some((id) => byId.has(id))) { services[svcId] = svc; continue }
    anyChange = true
    const durations: Record<string, number> = { ...(svc.durations ?? {}) }
    for (const id of Object.keys(durations)) {
      if (byId.has(id)) { durations[id] = byId.get(id)!; applied.add(id) }
    }
    const incidents = (svc.incidents ?? []).map((e) => {
      if (!byId.has(e.id)) return e
      applied.add(e.id)
      const durationMin = byId.get(e.id)!
      const pinnedStart = pinnedStartFor(startById.get(e.id), e.startedAt)
      if (pinnedStart) startPinned.add(e.id)
      const next = pinnedStart ? { ...e, durationMin, startedAt: pinnedStart } : { ...e, durationMin }
      if (pinnedStart) { delete next.startUnknown; delete next.zeroLengthRecord }
      // #1390 — an override on a `startUnknown` row is discarded downstream (the Score's Recovery
      // sample, the avg-recovery divisor, the narrative candidates all skip the row). Clearing the flag
      // without a start is worse: `startedAt` on such a row is the instant the outage ENDED, so the
      // `resolvedAt` rewrite below would shift BOTH endpoints forward by the pinned duration.
      // Keep resolvedAt consistent with the pinned duration so consumers that derive length from
      // `resolvedAt − startedAt` (not `durationMin`) agree. Only for an already-resolved entry with a
      // parseable start — never fabricate a resolution for a still-open incident.
      const startMs = next.startedAt ? Date.parse(next.startedAt) : NaN
      if ((e.resolvedAt || isEntryWithoutEnd(e)) && !Number.isNaN(startMs)) {
        next.resolvedAt = new Date(startMs + durationMin * 60_000).toISOString()
      }
      return next
    })
    const durationVals = Object.values(durations)
    services[svcId] = {
      ...svc,
      totalMinutes: durationVals.reduce((a, b) => a + b, 0),
      longestMinutes: durationVals.reduce((m, d) => Math.max(m, d), 0),
      durations,
      incidents,
    }
  }
  const ids = [...new Set(list.map((o) => o.id))]
  return {
    data: anyChange ? { ...data, services } : data,
    matches: { matched: ids.filter((id) => applied.has(id)), unmatched: ids.filter((id) => !applied.has(id)), startNotApplied: ids.filter((id) => applied.has(id) && startById.get(id) && !startPinned.has(id)) },
  }
}

/** #2162 — the stated start, when it falls in the same UTC month as the stored one; otherwise none. */
function pinnedStartFor(stated: string | undefined, storedStart: string | undefined): string | undefined {
  return stated && stated.slice(0, 7) === storedStart?.slice(0, 7) ? stated : undefined
}

/** #2165 — the live incident list with each listed, resolved incident pinned as the archive pins it:
 *  `resolvedAt` = start + `durationMin`, `duration` from the same span, and the stated start when
 *  `pinnedStartFor` takes it. A still-open incident, and a `startUnknown` one with no stated start,
 *  are left as they are. Identity-preserving when nothing applies. */
export function applyOverridesToIncidents(incidents: Incident[], list: DurationOverride[]): Incident[] {
  if (!list.length) return incidents
  const byId = new Map(list.map((o) => [o.id, o]))
  let changed = false
  const out = incidents.map((i) => {
    const o = byId.get(i.id)
    if (!o || !(i.resolvedAt || isResolvedWithoutEnd(i))) return i
    const pinnedStart = pinnedStartFor(o.startedAt, i.startedAt)
    if (i.startUnknown && !pinnedStart) return i
    const startMs = Date.parse(pinnedStart ?? i.startedAt)
    if (Number.isNaN(startMs)) return i
    const start = new Date(startMs)
    const end = new Date(startMs + o.durationMin * 60_000)
    const next: Incident = { ...i, startedAt: pinnedStart ?? i.startedAt, resolvedAt: end.toISOString(), duration: formatDuration(start, end), durationPinned: true }
    if (pinnedStart) { delete next.startUnknown; delete next.zeroLengthRecord }
    changed = true
    return next
  })
  return changed ? out : incidents
}

/** #2165 — `applyOverridesToIncidents` over each service's `incidents` and `incidentsBeyondFeed`. */
export function applyOverridesToServices<T extends ServiceStatus>(services: T[], list: DurationOverride[]): T[] {
  if (!list.length) return services
  let changed = false
  const out = services.map((svc) => {
    const incidents = applyOverridesToIncidents(svc.incidents, list)
    const beyond = svc.incidentsBeyondFeed ? applyOverridesToIncidents(svc.incidentsBeyondFeed, list) : undefined
    if (incidents === svc.incidents && beyond === svc.incidentsBeyondFeed) return svc
    changed = true
    return { ...svc, incidents, ...(beyond ? { incidentsBeyondFeed: beyond } : {}) }
  })
  return changed ? out : services
}

/** The current UTC month and the two before it, newest first — the months whose `incidents:monthly`
 *  accumulator is still inside its 60-day TTL. */
export function recentAccumulatorMonths(now: Date): string[] {
  return [0, 1, 2].map((back) => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - back, 1)).toISOString().slice(0, 7))
}

export interface OverrideIdLookup { searched: string[]; months: string[]; startApplied?: boolean }

/** Which of the recent accumulators name `id`. null when any read throws or holds an unparseable value,
 *  since "not found" would then be a guess. */
export async function findOverrideId(kv: Pick<KVNamespace, 'get'>, id: string, now: Date = new Date(), startedAt?: string): Promise<OverrideIdLookup | null> {
  const searched = recentAccumulatorMonths(now)
  const months: string[] = []
  let startApplied: boolean | undefined
  try {
    for (const month of searched) {
      const raw = await kv.get(`incidents:monthly:${month}`)
      if (!raw) continue
      const { matches } = applyDurationOverridesCounted(JSON.parse(raw) as MonthlyIncidents, [{ id, durationMin: 0, startedAt }])
      if (!matches.matched.length) continue
      months.push(month)
      if (startedAt) startApplied = !matches.startNotApplied.length
    }
  } catch {
    return null
  }
  return { searched, months, ...(startApplied !== undefined ? { startApplied } : {}) }
}

// ── Admin mutation (mirrors mutateSuppressions) ──────────────────────────────

export interface OverrideMutation {
  action: 'add' | 'remove'
  id?: string
  durationMin?: number
  startedAt?: string
  reason?: string
  by?: string
  createdAt?: string
}

export type OverrideMutationResult =
  | { ok: true; list: DurationOverride[]; changed: boolean }
  | { ok: false; error: string }

/** Pure: apply an add/remove mutation to the override list. Add is keyed by `id` (re-adding the same id
 *  UPDATES its durationMin/metadata — an override is a correction, so the latest value should win, unlike
 *  a suppression which is idempotent). Remove drops the id. */
export function mutateOverrides(list: DurationOverride[], m: OverrideMutation): OverrideMutationResult {
  if (!m.id) return { ok: false, error: 'id is required' }
  if (m.action === 'remove') {
    const next = list.filter((e) => e.id !== m.id)
    return { ok: true, list: next, changed: next.length !== list.length }
  }
  if (m.action === 'add') {
    if (typeof m.durationMin !== 'number' || !Number.isFinite(m.durationMin) || m.durationMin < 0) {
      return { ok: false, error: 'durationMin must be a finite number >= 0' }
    }
    const start = m.startedAt === undefined ? null : parseOverrideStart(m.startedAt)
    if (m.startedAt !== undefined && !start) return { ok: false, error: 'startedAt must be an ISO date-time with a zone' }
    const entry: DurationOverride = {
      id: m.id,
      durationMin: m.durationMin,
      ...(start ? { startedAt: start } : {}),
      ...(m.reason ? { reason: m.reason } : {}),
      ...(m.by ? { by: m.by } : {}),
      ...(m.createdAt ? { createdAt: m.createdAt } : {}),
    }
    const existing = list.find((e) => e.id === m.id)
    const next = existing ? list.map((e) => (e.id === m.id ? entry : e)) : [...list, entry]
    const changed = !existing || existing.durationMin !== entry.durationMin || existing.startedAt !== entry.startedAt || existing.reason !== entry.reason
    return { ok: true, list: next, changed }
  }
  return { ok: false, error: 'action must be "add" or "remove"' }
}

/** Fresh (uncached) read of the override list from KV — the apply sites are the rare, correctness-
 *  critical archive-build / report-partial / weekly-briefing reads (same callers as
 *  `readSuppressionsFresh`). Best-effort → [] on absent kv / read / parse error (never breaks caller).
 *
 *  A caller that must tell a fault apart from an empty list has to use `readOverridesFreshResult`
 *  below; this one cannot express the difference. */
export async function readOverridesFresh(kv?: KVNamespace): Promise<DurationOverride[]> {
  if (!kv) return []
  try {
    const raw = await kv.get(OVERRIDES_KEY)
    return raw ? normalizeOverrides(JSON.parse(raw)) : []
  } catch {
    return []
  }
}

let liveCache: { at: number; list: DurationOverride[] } | null = null
const LIVE_CACHE_MS = 60_000

export function invalidateOverrideCache(): void {
  liveCache = null
}

/** #2165 — the list for the live serving path, cached per isolate for `LIVE_CACHE_MS` as
 *  `readSuppressions` is. A failed read returns the last list this isolate held, else none. */
export async function readOverrides(kv?: KVNamespace, nowMs: number = Date.now()): Promise<DurationOverride[]> {
  if (!kv) return []
  if (liveCache && nowMs - liveCache.at < LIVE_CACHE_MS) return liveCache.list
  try {
    const raw = await kv.get(OVERRIDES_KEY)
    const list = raw ? normalizeOverrides(JSON.parse(raw)) : []
    liveCache = { at: nowMs, list }
    return list
  } catch {
    return liveCache?.list ?? []
  }
}

/** #1274 — like `readOverridesFresh`, but distinguishes a KV FAULT, an unusable value, and a
 *  genuinely absent one, so a caller that PERSISTS can refuse instead of writing.
 *
 *  Why this read needs it: `applyDurationOverrides` rewrites `durations[id]` and deliberately leaves
 *  `incidentIds` untouched (#1019 keeps the incident and only corrects its length). So a read that
 *  yields `[]` when it should not moves no field the #1260 content census counts — the rebuild
 *  answers `200 ok:true` and the archive carries the un-corrected duration, with nothing anywhere
 *  saying so.
 *
 *  Three ways to be unusable, all refused, because none of them clears on a retry:
 *   - `not-json`      — the value does not parse.
 *   - `not-an-array`  — it parses to something else. `mutateOverrides` only ever writes an array, so
 *                       this means the list was replaced, and it would otherwise normalize to `[]`.
 *   - `unusable-rows` — rows present that `normalizeOverridesCounted` rejects. Reachable with no KV
 *                       fault at all: `[{"id":"x","durationMin":"18"}]` — a QUOTED number — is valid
 *                       JSON that normalizes to nothing.
 *  `unreadable` stays separate from all three because it IS worth retrying. */
export async function readOverridesFreshResult(kv?: KVNamespace): Promise<
  OperatorListRead<DurationOverride> | { state: 'unreadable' }
> {
  if (!kv) return { state: 'unreadable' }
  let raw: string | null
  try {
    raw = await kv.get(OVERRIDES_KEY)
  } catch {
    return { state: 'unreadable' }
  }
  return classifyOperatorList(raw, normalizeOverridesCounted)
}
