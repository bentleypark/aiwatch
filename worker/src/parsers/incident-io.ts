// incident.io Parsers — uptime, component impacts, incident text enrichment

import { unescapeJsString, decodeJsonString, JSON_STRING_CHAR } from './js-string'
import type { TimelineEntry, Incident, DailyImpactLevel } from '../types'
import { type FiledComponentStatus, maintenanceDescription, maintenanceInScope, withDescription, type StatuspageResponse } from './statuspage'
import { fetchTracked, formatDuration, isTimeOrderImpossible, type FetchTracker } from '../utils'
import { INCIDENT_IO_STATUS_WEIGHTS } from './impact-weights'
import { weightedDowntimeSeconds, startOfTodayUTC, type OutageInterval } from './uptime-interval'
import { INCIDENT_IO_HISTORY_WINDOW_DAYS } from './incident-io-proxy'

// ── Uptime (#1006) ────────────────────────────────────────────────────────────────────────────────
//
// AIWatch computes uptime ITSELF, from the provider's own published impact records, using the weights
// documented on /methodology — for BOTH parser families. Atlassian already worked this way
// (`parseUptimeData` sums the per-day outage SECONDS the page publishes); incident.io was the anomaly:
// it copied the page's published `component_uptimes[].uptime` aggregate straight into `uptime30d`.
//
// That aggregate is not a 30-day figure, and it is not even the same figure page to page. Measured
// 2026-07-14 against the live pages:
//   · LangSmith publishes 98.48% while its component had ZERO impacts in the last 30 days (its true
//     30-day uptime is 100.00%) — the number tracks a ~90-day window and is driven by MAY outages.
//     AIWatch ranked it `Score 67 / fair` on that basis.
//   · Langfuse: same shape (99.96% published, zero impacts in 30 days).
//   · OpenAI's page publishes 100.00% for components with 3-5 impacts in the last 30 days — no window
//     explains that, so that page evidently excludes degraded/partial states from its uptime entirely.
// So the windows AND the downtime definitions differ per page. The Reliability Ranking was comparing
// numbers that are not comparable.
//
// The fix is to stop reading their aggregate and compute from their RAW records (`component_impacts`:
// start_at / end_at / status), which every incident.io page publishes — including the `chart_only`
// pages (ElevenLabs / Replicate / Stability) that hide the percentage and therefore had NO uptime at
// all under the old path. That puts every incident.io page on the same trailing 30 days and the same
// 1.0/0.3 weighting as the other Official sources — NOT "every service" (#1110): `platform_avg` measures each resource only over its monitored days.

export interface IncidentIoUptime {
  /** Uptime % over the window below, floor-rounded to 2dp (never overstate). */
  pct: number
  /** Days the computation actually covers — `windowDays` unless the OLDEST tracked component is younger
   *  than that (#1601).
   *  A status-page migration creates a NEW component, so this can drop to a handful of days (#1004):
   *  the figure is then honest for the days it has, and the UI says which. */
  days: number
  /** #1017 — today's (UTC calendar day) weighted outage seconds, from the SAME intervals/weights as
   *  `pct` above, just windowed to [startOfTodayUTC, nowMs] instead of the trailing 30 days. The
   *  durable per-day archive input — see ServiceStatus.todayWeightedOutageSec. */
  todayWeightedOutageSec: number
  /** #957 — configured ids that did NOT resolve this cycle (no `data_available_since`, or no
   *  impact-window result), for a multi-id `componentId`. Empty when every id resolved, or when
   *  `componentId` was a single string (a lone id resolving to nothing returns `null` instead — see
   *  the function's own docblock on why that case stays silent). Lets a caller with `ids.length > 1`
   *  report a live PARTIAL resolve the same way `services.ts` already does for `statusComponentIds`
   *  (#1179) — the risk `computeIncidentIoUptime`'s own docblock already named: a shrinking worst-of
   *  can report a healthy number while a vanished region is actually down, with nothing to say so. */
  missing: string[]
}

function unescapeRsc(s: string): string {
  return unescapeJsString(s).replace(/"\$undefined"/g, 'null')
}

/** The page-level `component_impacts` array of one RSC chunk, unescaped for `JSON.parse`. `undefined` when
 *  the chunk carries none, `null` when the marker is there but no array follows it. Anchored on the marker
 *  nearest `component_uptimes` because maintenance and incident objects embed arrays of the same name
 *  (#1474). */
function pageImpactsJson(chunk: string): string | null | undefined {
  const idx2 = chunk.indexOf('component_uptimes')
  if (idx2 === -1) return undefined
  const idx1 = chunk.lastIndexOf('component_impacts', idx2)
  if (idx1 === -1) return undefined
  const segment = chunk.substring(idx1, idx2)
  const arrStart = segment.indexOf('[')
  const arrEnd = segment.lastIndexOf(']')
  if (arrStart === -1 || arrEnd === -1) return null
  return unescapeRsc(segment.substring(arrStart, arrEnd + 1))
}

/** Every `component_impacts` entry on the page, parsed once. Returns [] when the page has no impacts
 *  array — which callers MUST treat as "no information", never as "no downtime". */
// Returns [] ONLY when the page carries no `component_impacts` at all (a genuinely clean page). When a
// `component_impacts` marker WAS present but its array could not be parsed, returns null — callers must
// then WITHHOLD uptime (#713), never read the empty list as "no downtime" and fabricate a 100%. The
// `data_available_since` gate is a separate regex, so without this signal a component resolves `since`,
// gets [], and reports a phantom 100% while its real impacts sat behind an unparseable blob.
export function parseIncidentIoImpacts(html: string): IncidentIoImpact[] | null {
  const chunks = html.match(/self\.__next_f\.push\(\[1,([\s\S]*?)\]\)\s*<\/script/g) ?? []
  let sawMarker = false
  let failed = false
  const all: IncidentIoImpact[] = []
  // ACCUMULATE across every qualifying chunk: incident.io can split `component_impacts` across RSC
  // pushes, and reading only the first would silently undercount the tail → inflated uptime. Duplicate
  // impacts across chunks are harmless — the sweep-line accumulator merges identical intervals.
  for (const chunk of chunks) {
    const raw = pageImpactsJson(chunk)
    if (raw === undefined) continue
    sawMarker = true
    if (raw === null) { failed = true; continue }
    try {
      all.push(...(JSON.parse(raw) as IncidentIoImpact[]))
    } catch (err) {
      console.warn('[parseIncidentIoImpacts] parse failed:', err instanceof Error ? err.message : err)
      failed = true
    }
  }
  if (!sawMarker) return [] // no component_impacts on the page at all → genuinely clean
  // A marker was present but a chunk was unreadable → withhold (#713), never fabricate a clean 100%.
  return failed ? null : all
}

export interface IncidentIoImpact {
  component_id?: string
  start_at?: string
  end_at?: string
  status?: string
  status_page_incident_id?: string
}

type ReportedSource = { id: string } | { group: string }

function readIncidentIoReported(
  html: string,
  componentId: string | string[],
  groupId?: string,
): { pct: number; source: ReportedSource } | null {
  const ids = Array.isArray(componentId) ? componentId : [componentId]
  const chunks = html.match(/self\.__next_f\.push\(\[1,([\s\S]*?)\]\)\s*<\/script/g) ?? []
  let worst: { pct: number; source: ReportedSource } | null = null
  for (const chunk of chunks) {
    if (!chunk.includes('component_uptimes')) continue
    const section = chunk.substring(chunk.indexOf('component_uptimes'))
    // A page that groups its components DISPLAYS the group aggregate, not the member's own figure
    // (status.openai.com: "APIs 99.97%" while the API component itself publishes 100.00%). Reading the
    // member would put a number on the page that the provider never shows — the very thing this field
    // exists to avoid. Group entries carry component_id=$undefined + status_page_component_group_id.
    if (groupId) {
      const groupMatch = section.match(new RegExp(
        `\\\\"component_id\\\\":\\\\"\\$undefined\\\\"[\\s\\S]{0,300}?\\\\"status_page_component_group_id\\\\":\\\\"${groupId}\\\\"[\\s\\S]{0,300}?\\\\"uptime\\\\":\\\\"([^\\\\"]*)\\\\"`,
      ))
      if (groupMatch) {
        const pct = parseFloat(groupMatch[1])
        if (!Number.isNaN(pct) && pct >= 0 && pct <= 100) return { pct, source: { group: groupId } }
      }
    }
    for (const id of ids) {
      const match = section.match(new RegExp(`\\\\"component_id\\\\":\\\\"${id}\\\\"[\\s\\S]{0,300}?\\\\"uptime\\\\":\\\\"([^\\\\"]*)\\\\"`))
      if (!match) continue
      const raw = match[1]
      if (raw === '$undefined' || raw === '') continue
      const pct = parseFloat(raw)
      if (Number.isNaN(pct) || pct < 0 || pct > 100) continue
      if (worst === null || pct < worst.pct) worst = { pct, source: { id } }
    }
  }
  return worst
}

/** #1006 — the percentage the page ITSELF displays for a component (`component_uptimes[].uptime`).
 *  This is NOT the metric any more — it is not a 30-day figure and its downtime definition differs page
 *  to page, which is the whole bug. It is kept as a DISCLOSURE: #41 deliberately made AIWatch reproduce
 *  the provider's published number, and the detail page still shows it beside our own 30-day measure
 *  rather than dropping it silently. null on a `chart_only` page (`$undefined` — Stability / ElevenLabs
 *  / Replicate publish the impact records but hide the %). */
export function parseIncidentIoReportedUptime(
  html: string,
  componentId: string | string[],
  groupId?: string,
): number | null {
  return readIncidentIoReported(html, componentId, groupId)?.pct ?? null
}

const INCIDENT_IO_REPORTED_WINDOW_DAYS = 90

export function parseIncidentIoReportedDays(
  html: string,
  componentId: string | string[],
  groupId: string | undefined,
  nowMs: number,
): number | null {
  const reported = readIncidentIoReported(html, componentId, groupId)
  if (!reported) return null
  const since = 'group' in reported.source
    ? parseIncidentIoGroupDataAvailableSince(html, reported.source.group)
    : parseIncidentIoDataAvailableSince(html, reported.source.id)
  const sinceMs = Date.parse(since ?? '')
  if (Number.isNaN(sinceMs)) return null
  const ageDays = Math.floor((nowMs - sinceMs) / 86_400_000)
  return ageDays < 1 ? null : Math.min(INCIDENT_IO_REPORTED_WINDOW_DAYS, ageDays)
}

function parseIncidentIoGroupDataAvailableSince(html: string, groupId: string): string | null {
  const chunks = html.match(/self\.__next_f\.push\(\[1,([\s\S]*?)\]\)\s*<\/script/g) ?? []
  for (const chunk of chunks) {
    if (!chunk.includes('component_uptimes')) continue
    const section = chunk.substring(chunk.indexOf('component_uptimes'))
    const match = section.match(new RegExp(
      `\\\\"component_id\\\\":\\\\"\\$undefined\\\\"[^{}]{0,300}?\\\\"data_available_since\\\\":\\\\"([^\\\\"]*)\\\\"[^{}]{0,200}?\\\\"status_page_component_group_id\\\\":\\\\"${groupId}\\\\"`,
    ))
    if (match) return match[1]
  }
  return null
}

/** How far back a component's own records reach (`component_uptimes[].data_available_since`). incident.io
 *  starts that clock when the COMPONENT is created, so a page migration resets it. Also the only proof
 *  that the page TRACKS this component at all — an id absent here yields null, and the caller must then
 *  withhold uptime rather than read "no impacts" as "no downtime". */
export function parseIncidentIoDataAvailableSince(html: string, componentId: string): string | null {
  const chunks = html.match(/self\.__next_f\.push\(\[1,([\s\S]*?)\]\)\s*<\/script/g) ?? []
  for (const chunk of chunks) {
    if (!chunk.includes('component_uptimes')) continue
    const section = chunk.substring(chunk.indexOf('component_uptimes'))
    // Bounded gap: data_available_since sits a few fields from component_id in the SAME entry. An
    // unbounded `[\s\S]*?` would walk into the next entry when this one omits the field.
    const match = section.match(
      new RegExp(`\\\\"component_id\\\\":\\\\"${componentId}\\\\"[\\s\\S]{0,200}?\\\\"data_available_since\\\\":\\\\"([^\\\\"]*)\\\\"`),
    )
    if (!match) continue
    const raw = match[1]
    if (raw === '$undefined' || raw === '' || Number.isNaN(Date.parse(raw))) return null
    return raw
  }
  return null
}

/** Every `component_uptimes` entry on the page: id + `data_available_since` (#1518 roster audit — a
 *  multi-id generalization of `parseIncidentIoDataAvailableSince` above, which resolves one KNOWN id at
 *  a time and so cannot discover an id AIWatch does not already ask for). Group entries
 *  (`component_id: "$undefined"`, a page-grouped aggregate) carry no per-component id and are skipped.
 *  `dataAvailableSince` is `null` for the same reasons the single-id reader returns null: absent, empty,
 *  or unparseable. Deduplicated by id — a page can repeat an entry across RSC chunks; the FIRST chunk
 *  to name an id wins, whether or not it resolves, matching the single-id reader's own first-match
 *  behavior (it also returns on the first chunk it finds the id in, null included). */
export function parseIncidentIoAllComponentUptimes(html: string): { id: string; dataAvailableSince: string | null }[] {
  const chunks = html.match(/self\.__next_f\.push\(\[1,([\s\S]*?)\]\)\s*<\/script/g) ?? []
  const byId = new Map<string, string | null>()
  for (const chunk of chunks) {
    if (!chunk.includes('component_uptimes')) continue
    const section = chunk.substring(chunk.indexOf('component_uptimes'))
    // Same bounded gap as parseIncidentIoDataAvailableSince, made global across every entry in the
    // section instead of anchored to one id.
    const re = /\\"component_id\\":\\"([^\\"]+)\\"[\s\S]{0,200}?\\"data_available_since\\":\\"([^\\"]*)\\"/g
    let m: RegExpExecArray | null
    while ((m = re.exec(section))) {
      const id = m[1]
      if (id === '$undefined') continue
      if (byId.has(id)) continue // first chunk to resolve this id wins
      const raw = m[2]
      byId.set(id, raw === '$undefined' || raw === '' || Number.isNaN(Date.parse(raw)) ? null : raw)
    }
  }
  return [...byId.entries()].map(([id, dataAvailableSince]) => ({ id, dataAvailableSince }))
}

export function publishesNoComponentUptimes(html: string): boolean {
  return html.includes('\\"component_uptimes\\":[]') && parseIncidentIoAllComponentUptimes(html).length === 0
}

/** Uptime for ONE component over the service's common trailing window (`coveredDays`), from its impact
 *  records — divided by the whole common window even when the component is younger than it: before a
 *  component existed, it could not take the service down.
 *  `missing` is a `computeIncidentIoUptime`-level (multi-id) concept, not a per-component one — this
 *  internal helper's result excludes it rather than always populating an empty array. */
function componentUptime(
  impacts: IncidentIoImpact[],
  componentId: string,
  nowMs: number,
  coveredDays: number,
): Omit<IncidentIoUptime, 'missing' | 'days'> {
  const windowStart = nowMs - coveredDays * 86_400_000
  const windowSec = coveredDays * 86_400

  const intervals: OutageInterval[] = []
  for (const impact of impacts) {
    if (impact.component_id !== componentId) continue
    const weight = impact.status ? INCIDENT_IO_STATUS_WEIGHTS[impact.status] : undefined
    if (weight === undefined) {
      // A status incident.io added since this was written. Warn rather than silently score it as zero
      // downtime — a new "major_outage"-like state would otherwise inflate every affected service.
      console.warn(`[incidentIoUptime] unknown component_impacts status "${impact.status}" — ignored`)
      continue
    }
    if (weight === 0) continue // under_maintenance: announced, not downtime
    // An ongoing impact has end_at null (parseIncidentIoImpacts rewrote "$undefined"→null); the shared
    // accumulator clamps that to now and merges overlaps (worst-weight-wins) so an escalation isn't
    // summed on top of itself.
    intervals.push({ start: Date.parse(impact.start_at ?? ''), end: Date.parse(impact.end_at ?? ''), weight })
  }
  const weightedSec = weightedDowntimeSeconds(intervals, windowStart, nowMs)
  // Floor, like parseUptimeData: never round 99.998% up to a clean 100%.
  const pct = Math.max(0, Math.floor((1 - weightedSec / windowSec) * 10000) / 100)
  // #1017 — cheap second call over the SAME intervals, today's window instead of 30d.
  const todayWeightedOutageSec = weightedDowntimeSeconds(intervals, startOfTodayUTC(nowMs), nowMs)
  return { pct, todayWeightedOutageSec }
}

/** #1006 — the trailing-30-day uptime for a service, computed from the provider's impact records.
 *
 *  A LIST of ids is a WORST-OF (the badge convention for a multi-component service, #379/#857 —
 *  turbopuffer's API components have no group aggregate, so the honest headline is the worst
 *  component, not an arbitrary one). #1601 — every component is measured over ONE common window, the
 *  OLDEST resolved component's (capped at `windowDays`), so a component created days ago neither
 *  shortens the service's window nor has its outage divided by only its own few days. An all-young
 *  scope (a whole-page migration) still yields the short window, disclosed as `days`.
 *
 *  null when NO configured id is tracked by the page. Warns when only some resolve: an incident.io ULID
 *  rotation silently stops matching on a 200-OK page, and a shrinking worst-of could then report a
 *  healthy 100% while a vanished region is down. */
export function computeIncidentIoUptime(
  html: string,
  componentId: string | string[],
  nowMs: number,
  windowDays = 30,
): IncidentIoUptime | null {
  const ids = Array.isArray(componentId) ? componentId : [componentId]
  const impacts = parseIncidentIoImpacts(html)
  // null = a component_impacts marker was present but unreadable → withhold, never fabricate 100% (#713).
  if (impacts === null) {
    console.warn('[computeIncidentIoUptime] component_impacts present but unparseable — withholding uptime')
    return null
  }
  let worstPct = Infinity
  let worstTodaySec = 0
  const missing: string[] = []
  const tracked: { id: string; sinceMs: number }[] = []

  for (const id of ids) {
    // the page doesn't track this component — withhold, don't assume 100%
    const sinceMs = Date.parse(parseIncidentIoDataAvailableSince(html, id) ?? '')
    if (Number.isNaN(sinceMs) || sinceMs >= nowMs) { missing.push(id); continue }
    tracked.push({ id, sinceMs })
  }
  const resolved = tracked.length
  const coveredDays = Math.min(windowDays, (nowMs - Math.min(...tracked.map((t) => t.sinceMs))) / 86_400_000)

  for (const { id } of tracked) {
    const result = componentUptime(impacts, id, nowMs, coveredDays)
    worstPct = Math.min(worstPct, result.pct)
    // #1017 — worst-of: the most-affected component's TODAY figure, not a sum
    // (a sum across components would double-count a shared outage worst-of'd elsewhere in this file).
    worstTodaySec = Math.max(worstTodaySec, result.todayWeightedOutageSec)
  }

  // A multi-id config (turbopuffer) losing ALL of its ids in one cycle is a stronger signal
  // than a single-id config resolving nothing (which stays silent — "this page doesn't track that
  // component" is the ordinary, expected reason there). For N>1 ids configured together, expecting
  // SOME subset to keep resolving, a simultaneous total loss reads as an upstream reorg/rotation the
  // partial-loss warn below would otherwise never surface (it only fires when 0 < resolved < ids.length).
  // Total loss is not reported via `missing` (the function returns null, no object to carry it on) —
  // deliberately: it already drives `uptime30d` to null, which #1389's checkUptimeLiveness alerts on.
  if (resolved === 0) {
    if (ids.length > 1 && !publishesNoComponentUptimes(html)) {
      console.warn(
        `[computeIncidentIoUptime] 0/${ids.length} configured components resolved (upstream id rotation / page reorg?) — withholding uptime`,
      )
    }
    return null
  }
  if (ids.length > 1 && resolved < ids.length) {
    console.warn(
      `[computeIncidentIoUptime] ${ids.length - resolved}/${ids.length} configured components absent from ` +
      `component_uptimes (upstream id rotation?) — uptime is a worst-of over the ${resolved} that resolved`,
    )
  }
  return { pct: worstPct, days: Math.floor(coveredDays), todayWeightedOutageSec: worstTodaySec, missing }
}


// ── incident.io "global" / multi-region page adapter (#1066) ────────────────────────────────────────
//
// incident.io moved LangSmith from a single statuspage-compatible page to a multi-region "global" page
// (status.smith.langchain.com now 301s to global.status.smith.langchain.com/gcp-us). That format DOES
// NOT serve the Atlassian v2 compat API: summary.json / components.json / status.json all return
// `components: []` for every region. So the badge worst-of found none of its configured ids →
// permanent "Component ID Mismatch" alert + an unresolvable status. The live data is present only in the
// page-root RSC (`self.__next_f` pushes), which we already fetch as `uptimeHtml`.
//
// This adapter reconstructs the summary.json shape (components + overall indicator + active incidents)
// from that RSC, so the ENTIRE existing pipeline (resolveSvcStatus / parseIncidents / filterIncidents /
// the impact calendar / the #135 miss-tracker) works unchanged. Uptime is unaffected — it already reads
// the same RSC via computeIncidentIoUptime / parseIncidentIoComponentImpacts.
//
// Component statuses in the RSC use incident.io's vocabulary (operational / degraded_performance /
// partial_outage / full_outage / under_maintenance). We EMIT the Atlassian vocabulary the rest of the
// pipeline (normalizeStatus, parseIncidents) expects.

export function incidentIoFiledStatuses(html: string): FiledComponentStatus[] {
  return (parseIncidentIoImpacts(html) ?? []).flatMap((i) =>
    i.status_page_incident_id && i.component_id
      ? [{ incidentId: i.status_page_incident_id, componentId: i.component_id, status: ioComponentStatusToAtlassian(i.status) }]
      : [])
}

/** Rank incident.io component statuses so a worst-of can pick the most severe. Higher = worse. */
const IO_STATUS_RANK: Record<string, number> = {
  operational: 0,
  under_maintenance: 0, // announced maintenance is not a live outage for the badge
  degraded_performance: 1,
  partial_outage: 2,
  full_outage: 3,
}

/** incident.io component status → the Atlassian component-status string the pipeline normalizes. */
function ioComponentStatusToAtlassian(io: string | undefined): string {
  switch (io) {
    case 'degraded_performance': return 'degraded_performance'
    case 'partial_outage': return 'partial_outage'
    case 'full_outage': return 'major_outage'
    default: return 'operational' // operational / under_maintenance / unknown
  }
}

/** incident.io impact status → Atlassian incident impact (parseIncidents reads critical/major/minor). */
function ioImpactToAtlassian(io: string | undefined): 'critical' | 'major' | 'minor' | 'none' {
  switch (io) {
    case 'full_outage': return 'critical'
    case 'partial_outage': return 'major'
    case 'degraded_performance': return 'minor'
    default: return 'none'
  }
}

// The `"$undefined"`→null unescape (parseIncidentIoGlobalPage) means a present-but-undefined RSC field
// arrives as JSON `null`, not `undefined` — so every string field below is `string | null` at runtime, not
// just `?: string`. Modelled honestly (matching `end_at`) so a consumer can't assume `.startsWith` is safe.
interface RscAffectedComponent { component_id?: string | null; current_status?: string | null; status?: string | null }
interface RscUpdate { message_string?: string | null; published_at?: string | null; to_status?: string | null }
interface RscIncident {
  id?: string | null
  name?: string | null
  status?: string | null
  type?: string | null
  published_at?: string | null
  affected_components?: RscAffectedComponent[] | null
  status_summaries?: Array<{ start_at?: string | null; end_at?: string | null; worst_component_status?: string | null }> | null
  updates?: RscUpdate[] | null
}

/** One entry of the page's `incident_links` — the FULL incident history (the `incidents` array carries
 *  only the recent/active feed). Lightweight: no affected_components / updates; the timing + component
 *  attribution come from `component_impacts` (joined by `status_page_incident_id`), the text from the
 *  detail page (enrichIncidentIoText scrapes it over cycles). */
interface RscIncidentLink { id?: string | null; name?: string | null; status?: string | null; published_at?: string | null }
interface RscImpact { component_id?: string | null; start_at?: string | null; end_at?: string | null; status?: string | null; status_page_incident_id?: string | null }

/** Depth-scan the JSON array or object whose opening `[`/`{` is at `start`. Skips string contents so a
 *  bracket inside a value can't unbalance the count. Returns the text (incl. brackets) or null. */
function sliceArray(s: string, start: number): string | null {
  const open = s[start]
  const close = open === '{' ? '}' : ']'
  let depth = 0
  for (let i = start; i < s.length; i++) {
    const ch = s[i]
    if (ch === open) depth++
    else if (ch === close) { depth--; if (depth === 0) return s.substring(start, i + 1) }
    else if (ch === '"') {
      i++
      while (i < s.length && s[i] !== '"') { if (s[i] === '\\') i++; i++ }
    }
  }
  return null
}

/** Bracket-match the JSON array that starts at the FIRST `"<key>":[`, from an already-unescaped RSC
 *  string. Returns the array text or null. */
function extractJsonArray(s: string, key: string): string | null {
  const marker = s.indexOf(`"${key}":[`)
  if (marker === -1) return null
  return sliceArray(s, s.indexOf('[', marker))
}

interface RscStructureItem {
  component?: { component_id?: string | null } | null
  group?: { name?: string | null; components?: Array<{ component_id?: string | null }> | null } | null
}

/** One rendered row of the page: a standalone component, or a named group with its member ids. */
export type IncidentIoPageItem = { group: string | null; ids: string[] }

/** The page's rendered structure from the RSC `structure.items` list — the Statuspage-compat
 *  `components.json` carries neither this order nor group membership. [] when absent or unparseable. */
export function parseIncidentIoPageStructure(html: string): IncidentIoPageItem[] {
  const s = unescapeRsc(html)
  const at = s.indexOf('"structure":{')
  if (at === -1) return []
  const arr = extractJsonArray(s.substring(at), 'items')
  if (!arr) return []
  let items: RscStructureItem[]
  try { items = JSON.parse(arr) as RscStructureItem[] } catch { return [] }
  const out: IncidentIoPageItem[] = []
  for (const it of items) {
    const ids = (it.component ? [it.component] : (it.group?.components ?? []))
      .map((c) => c.component_id)
      .filter((id): id is string => !!id)
    if (ids.length > 0) out.push({ group: it.component ? null : (it.group?.name ?? null), ids })
  }
  return out
}

type PageShapedComponent = { id: string; name: string; status: string; group?: boolean; group_id?: string; position?: number; unplaced?: true }

/**
 * #1528 — rewrite `components` into the Atlassian group shape `resolveSvcComponents` reads (#1525):
 * a synthetic `group: true` header per page group, members tagged `group_id`, everything in page order
 * with `position`. Components the structure does not list follow, in their original order. With no
 * structure the list is returned unchanged.
 */
export function applyIncidentIoPageStructure(
  components: Array<{ id: string; name: string; status: string }>,
  structure: IncidentIoPageItem[],
): PageShapedComponent[] {
  if (structure.length === 0) return components
  const byId = new Map(components.map((c) => [c.id, c]))
  const placed = new Set<string>()
  const out: PageShapedComponent[] = []
  structure.forEach((item, i) => {
    const members = item.ids.filter((id) => byId.has(id) && !placed.has(id))
    members.forEach((id) => placed.add(id))
    if (item.group === null) {
      for (const id of members) out.push({ ...byId.get(id)!, position: out.length })
      return
    }
    const groupId = `page-group-${i}`
    out.push({ id: groupId, name: item.group, status: 'operational', group: true, position: out.length })
    for (const id of members) out.push({ ...byId.get(id)!, group_id: groupId })
  })
  for (const c of components) if (!placed.has(c.id)) out.push({ ...c, position: out.length, unplaced: true })
  return out
}


/** #1405 — an incident.io maintenance note is markdown; keep its words, drop its marks. */
export function flattenMaintenanceMarkdown(md: string): string {
  return md
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/^[ \t]*(?:#{1,6}|>|[-*•])[ \t]+/gm, '')
}

/** Parse the FIRST `"<key>":[…]` array from an unescaped RSC string into a typed list, [] on absence/error. */
function parseRscArray<T>(s: string, key: string): T[] {
  const arr = extractJsonArray(s, key)
  if (!arr) return []
  try { return JSON.parse(arr) as T[] }
  catch (err) { console.warn(`[parseIncidentIoGlobalPage] "${key}" array unparseable:`, err instanceof Error ? err.message : err); return [] }
}

export function parseIncidentIoScheduledMaintenances(
  html: string,
  components: ReadonlyArray<{ id: string; name: string }>,
  scope: readonly string[] = [],
  now = Date.now(),
) {
  const s = unescapeRsc(html)
  const nameById = new Map(components.map((c) => [c.id, c.name]))
  return parseRscArray<Record<string, unknown>>(s, 'scheduled_maintenances').flatMap((m) => {
    const id = typeof m.id === 'string' ? m.id : null
    const title = typeof m.name === 'string' ? m.name.trim() : null
    if (!id || !title || m.status === 'maintenance_complete') return []
    const impacts = (Array.isArray(m.component_impacts) ? m.component_impacts : []).flatMap((i) => {
      const r = i as { component_id?: unknown; start_at?: unknown; end_at?: unknown }
      const start = typeof r.start_at === 'string' ? Date.parse(r.start_at) : NaN
      const end = typeof r.end_at === 'string' ? Date.parse(r.end_at) : NaN
      return typeof r.component_id === 'string' && Number.isFinite(start) ? [{ componentId: r.component_id, start, end }] : []
    })
    if (impacts.length === 0) return []
    const start = Math.min(...impacts.map((i) => i.start))
    const ends = impacts.map((i) => i.end)
    const end = ends.every(Number.isFinite) ? Math.max(...ends) : NaN
    if (Number.isFinite(end) && end < now) return []
    const componentIds = [...new Set(impacts.map((i) => i.componentId))]
    if (!maintenanceInScope(componentIds, scope)) return []
    const componentNames = componentIds.flatMap((cid) => nameById.has(cid) ? [nameById.get(cid)!] : [])
    const updates = (Array.isArray(m.updates) ? m.updates : []).map((u) => {
      const r = u as { message?: { markdown?: unknown }; published_at?: unknown }
      return { text: typeof r.message?.markdown === 'string' ? flattenMaintenanceMarkdown(r.message.markdown) : undefined, at: r.published_at }
    })
    return [{ id: `incidentio:${id}`, title, scheduledFor: new Date(start).toISOString(), scheduledUntil: Number.isFinite(end) ? new Date(end).toISOString() : null, componentNames, ...withDescription(maintenanceDescription(updates)) }]
  })
}

/** Every `component_impacts` entry on the page, grouped by the incident it belongs to
 *  (`status_page_incident_id`). Scans ALL such arrays (incident.io splits them across RSC pushes), so an
 *  incident's impacts aren't undercounted. Used to give each history incident its start/end + components. */
function collectImpactsByIncident(s: string): Map<string, RscImpact[]> {
  const map = new Map<string, RscImpact[]>()
  for (let from = s.indexOf('"component_impacts":['); from !== -1; from = s.indexOf('"component_impacts":[', from + 1)) {
    const arrText = sliceArray(s, s.indexOf('[', from))
    // Warn rather than silently skip — every sibling parser here warns, and a swallowed shape change would
    // silently empty an incident's impacts (→ wrong outage window + lost component attribution, no log).
    if (!arrText) { console.warn('[collectImpactsByIncident] component_impacts array unterminated — skipped'); continue }
    let impacts: RscImpact[]
    try { impacts = JSON.parse(arrText) as RscImpact[] }
    catch (err) { console.warn('[collectImpactsByIncident] component_impacts parse failed:', err instanceof Error ? err.message : err); continue }
    for (const imp of impacts) {
      const incId = imp.status_page_incident_id
      if (!incId) continue
      const list = map.get(incId)
      if (list) list.push(imp); else map.set(incId, [imp])
    }
  }
  return map
}

/** incident.io marks announced maintenance with a `maintenance*` status (or `type:"maintenance"`). It is
 *  not an outage and belongs in the maintenance track, not the incident list (Atlassian keeps
 *  scheduled_maintenances separate too). */
function isMaintenanceStatus(status: string | null | undefined): boolean {
  return !!status && (status.startsWith('maintenance') || status === 'under_maintenance')
}

/**
 * #1066 — reconstruct a summary.json-shaped `StatuspageResponse` from an incident.io "global"/multi-
 * region page's RSC payload.
 *
 * Returns null when the page cannot be rebuilt. The caller (fetchService) then treats
 * this like an unreadable source: it does NOT fabricate an operational badge from the empty reconstruction
 * — it flags `sourceUnknown` + trackFetchFailure, so the badge withholds (→ `unknown` after the strike
 * threshold, the #1004 display rule), the #713 no-invention rule. A missing/`[]` `incidents` array is a
 * VALID "no active incidents" state (not a failure); only a present-but-unparseable one withholds.
 *
 * Components: every `{component_id,name,…}` object (standalone or a group member), default `operational`, overridden by the
 * worst live status any ACTIVE (non-resolved) incident reports for it via `affected_components`.
 *
 * Incidents: the UNION of `incident_links` (the FULL ~90-day history — id/name/status/published_at),
 * `ongoing_incidents` and the `incidents` array (the recent/active feed, which alone drives live
 * `current_status`). Timeline updates come from `incidents`, else `ongoing_incidents` (#2137). Each is
 * joined with `component_impacts` (by `status_page_incident_id`) for its start/end + affected components,
 * then mapped to the Atlassian incident shape so parseIncidents consumes it unchanged. Maintenance entries
 * are dropped (announced maintenance is not an outage). No `shortlink` is emitted: the
 * `statuspage.incident.io` permalink carries no update text, so enrichIncidentIoText reads `incidentIoBaseUrl/{id}`.
 */
export function parseIncidentIoGlobalPage(html: string): StatuspageResponse | null {
  // The RSC is JS-string-escaped inside `self.__next_f.push([1,"…"])`. Unescape once; `"$undefined"` is
  // incident.io's null sentinel. (Matches the per-segment unescaping the sibling parsers do.)
  const s = unescapeRsc(html)

  // 1) Component catalog: id → display name. `[^{}]` keeps the match inside a single component object.
  const nameById = new Map<string, string>()
  const compRe = new RegExp(`\\{"component_id":"([0-9A-Z]{26})"[^{}]*?"name":"(${JSON_STRING_CHAR}+)"[^{}]*\\}`, 'g')
  for (let m = compRe.exec(s); m !== null; m = compRe.exec(s)) nameById.set(m[1], decodeJsonString(m[2]))
  if (nameById.size === 0) return null // no components on the page → withhold (shape change / not this format)

  // 2) Data sources. The `incidents` array is LOAD-BEARING (it drives live component status in step 3), so
  //    it gets the #713 present-but-unparseable → withhold discipline: if its RSC marker is there but the
  //    array can't be parsed, return null rather than read `[]` as "no active incidents" and fabricate an
  //    all-operational badge. A genuinely absent/`[]` array is the valid "nothing active" state.
  //    `incident_links` (history only) and `component_impacts` (timing) are NOT load-bearing for status, so
  //    they degrade to `[]` with a warn — the badge stays correct, only the incident LIST is thinner.
  let detailed: RscIncident[] = []
  const detailedArr = extractJsonArray(s, 'incidents')
  if (detailedArr !== null) {
    try { detailed = JSON.parse(detailedArr) as RscIncident[] }
    catch (err) { console.warn('[parseIncidentIoGlobalPage] "incidents" array present but unparseable — withholding:', err instanceof Error ? err.message : err); return null }
  } else if (s.includes('"incidents":[')) {
    // marker present but bracket-match failed (unterminated array — a shape change) → withhold, don't read as empty
    console.warn('[parseIncidentIoGlobalPage] "incidents" marker present but array unterminated — withholding')
    return null
  }
  const links = parseRscArray<RscIncidentLink>(s, 'incident_links')
  const ongoing = parseRscArray<RscIncident>(s, 'ongoing_incidents')
  const impactsByIncident = collectImpactsByIncident(s)
  if (!s.includes('"component_uptimes":[')) return null

  // 3) Live component status = worst-of the current_status any ACTIVE detailed incident reports for it. A
  //    resolved incident reports current_status:"operational", so it never degrades the badge.
  const worstIoByComp = new Map<string, string>()
  for (const inc of detailed) {
    if (inc.type && inc.type !== 'incident') continue
    if (inc.status === 'resolved') continue
    for (const ac of inc.affected_components ?? []) {
      if (!ac.component_id) continue
      const cur = ac.current_status ?? ac.status ?? 'operational'
      const prev = worstIoByComp.get(ac.component_id)
      if (prev === undefined || (IO_STATUS_RANK[cur] ?? 0) > (IO_STATUS_RANK[prev] ?? 0)) worstIoByComp.set(ac.component_id, cur)
    }
  }

  const components = [...nameById.entries()].map(([id, name]) => ({
    id,
    name,
    status: ioComponentStatusToAtlassian(worstIoByComp.get(id)),
  }))

  // 4) Overall indicator = worst live component (a fallback; a badge-scoped service reads its own
  //    statusComponentIds worst-of, not this).
  let worstIndicatorRank = 0
  for (const io of worstIoByComp.values()) worstIndicatorRank = Math.max(worstIndicatorRank, IO_STATUS_RANK[io] ?? 0)
  const indicator = worstIndicatorRank >= 3 ? 'critical' : worstIndicatorRank >= 1 ? 'minor' : 'none'

  // 5) Incident list = history links ∪ detailed feed, deduped by id (detailed wins — it's richer), with
  //    maintenance dropped, each joined with its component_impacts.
  interface Merged { id: string; name?: string | null; status?: string | null; published_at?: string | null; detailed?: RscIncident }
  const byId = new Map<string, Merged>()
  for (const l of links) if (l.id) byId.set(l.id, { id: l.id, name: l.name, status: l.status, published_at: l.published_at })
  for (const d of [...ongoing, ...detailed]) if (d.id) {
    const ex = byId.get(d.id)
    byId.set(d.id, { id: d.id, name: d.name ?? ex?.name, status: d.status ?? ex?.status, published_at: d.published_at ?? ex?.published_at, detailed: d })
  }

  const worstOf = (statuses: Array<string | null | undefined>): string | undefined =>
    statuses.reduce<string | undefined>((worst, st) => (
      (IO_STATUS_RANK[st ?? ''] ?? 0) > (IO_STATUS_RANK[worst ?? ''] ?? 0) ? (st ?? undefined) : worst
    ), undefined)
  const validDate = (d: string | null | undefined): d is string => !!d && !Number.isNaN(Date.parse(d))

  const incidents = [...byId.values()]
    .filter((m) => !isMaintenanceStatus(m.status) && (!m.detailed?.type || m.detailed.type === 'incident'))
    .map((m) => {
      const imps = impactsByIncident.get(m.id) ?? []
      const det = m.detailed
      // Active from the merged status (detailed feed OR the history link), not `det` alone: a hypothetical
      // active incident present only in incident_links would otherwise be emitted as `resolved`. (In
      // practice active incidents always carry a detailed-feed entry — that's the only source of
      // affected_components, so step 3's component degrade still needs `det`; this keeps the ROW honest.)
      const incStatus = det?.status ?? m.status
      const active = !!incStatus && incStatus !== 'resolved'

      // Severity + affected components: prefer the impact records (present for every history incident),
      // fall back to the detailed feed's affected_components.
      const worstImpact = worstOf([...imps.map((i) => i.status), ...(det?.affected_components ?? []).map((ac) => ac.status)])
      const compIds = new Set<string>()
      for (const i of imps) if (i.component_id) compIds.add(i.component_id)
      for (const ac of det?.affected_components ?? []) if (ac.component_id) compIds.add(ac.component_id)
      const componentNames = [...compIds].map((id) => nameById.get(id)).filter((n): n is string => !!n)

      // Outage window comes from the IMPACT records, not `published_at`: incident.io's published_at is
      // when the status post went up, which can be MINUTES AFTER a short impact already ended (a
      // retroactively-logged blip) — using it as the start yields a negative duration. So start = the
      // earliest impact start, end = the latest impact end; this also matches the window computeIncidentIoUptime
      // measures. Fall back to published_at / status_summaries only when no impact records exist.
      const impactStart = imps.map((i) => i.start_at).filter(validDate)
        .reduce<string | null>((earliest, e) => (earliest === null || Date.parse(e) < Date.parse(earliest) ? e : earliest), null)
      const impactEnd = imps.map((i) => i.end_at).filter(validDate)
        .reduce<string | null>((latest, e) => (latest === null || Date.parse(e) > Date.parse(latest) ? e : latest), null)
      const detEnd = det?.status_summaries?.[det.status_summaries.length - 1]?.end_at
      // An incident with neither an impact start nor a published_at can't be placed in time; emitting it
      // with the `new Date(0)` fallback would inject a 1970 timestamp (a ~56yr duration) into the calendar
      // and MTTR/Score aggregates. Drop it with a warn instead (filtered out below).
      if (!impactStart && !validDate(m.published_at)) {
        console.warn(`[parseIncidentIoGlobalPage] incident ${m.id} has no impact start and no published_at — skipping (cannot place in time)`)
        return null
      }
      const startedAt = impactStart ?? m.published_at!
      const resolvedAt = active ? null : (impactEnd ?? (validDate(detEnd) ? detEnd : null) ?? m.published_at ?? null)

      return {
        id: m.id,
        name: m.name ?? 'Incident',
        // parseIncidents maps resolved/postmortem → resolved, else investigating/identified/monitoring.
        status: active ? (incStatus ?? 'investigating') : 'resolved',
        impact: ioImpactToAtlassian(worstImpact),
        created_at: startedAt,
        resolved_at: resolvedAt,
        components: componentNames.map((name) => ({ name })),
        // RSC updates are oldest-first; the Atlassian `incident_updates` parseIncidents reads are
        // newest-first (it reverses them back to oldest-first), so reverse here to match. A history-only
        // incident has none here; enrichIncidentIoText scrapes its detail page.
        incident_updates: (det?.updates ?? [])
          .filter((u) => u.published_at)
          .map((u) => ({
            status: u.to_status ?? 'investigating',
            body: u.message_string ?? '',
            created_at: u.published_at!,
          }))
          .reverse(),
      }
    })
    .filter((inc): inc is NonNullable<typeof inc> => inc !== null) // drop un-timeable incidents (guard above)

  incidents.sort((a, b) => (Number(b.status !== 'resolved') - Number(a.status !== 'resolved')) || Date.parse(b.created_at) - Date.parse(a.created_at))

  return { status: { indicator, description: '' }, components, incidents }
}


// componentId accepts a single id OR a list (the service's statusComponentIds group): the per-day
// result is the WORST impact across all matched components — so a service whose badge spans several
// components (e.g. the OpenAI "APIs" group) gets a calendar reflecting the whole group, not just the
// primary component, matching the official group calendar (#693 follow-up).
export function parseIncidentIoComponentImpacts(html: string, componentId: string | string[]): Record<string, DailyImpactLevel> {
  const idSet = new Set(Array.isArray(componentId) ? componentId : [componentId])
  const result: Record<string, DailyImpactLevel> = {}
  const chunks = html.match(/self\.__next_f\.push\(\[1,([\s\S]*?)\]\)\s*<\/script/g) ?? []
  for (const chunk of chunks) {
    const raw = pageImpactsJson(chunk)
    if (raw == null) continue

    try {
      const impacts = JSON.parse(raw) as Array<{
        component_id: string; start_at: string; end_at: string; status: string
      }>
      // Filter to the target component(s); worst-of per day across them (loop below escalates).
      const mine = impacts.filter((i) => idSet.has(i.component_id))
      // Mirrors computeIncidentIoUptime's total-loss warn: a multi-id config (turbopuffer)
      // matching NONE of its ids against a non-empty impacts array is a stronger signal than a single-id
      // config resolving nothing (silently normal there — "this page just has no impacts for it"). Total
      // loss across several configured ids reads as an upstream reorg/rotation, and unlike the uptime
      // path this function has NO partial-loss warn either, so this is the only diagnostic trail at all.
      if (mine.length === 0 && idSet.size > 1 && impacts.length > 0) {
        console.warn(
          `[parseIncidentIoComponentImpacts] 0/${idSet.size} configured components matched ${impacts.length} parsed impact(s) (upstream id rotation / page reorg?) — calendar withheld`,
        )
      }
      for (const impact of mine) {
        const start = new Date(impact.start_at)
        const end = new Date(impact.end_at)
        if (isNaN(start.getTime()) || isNaN(end.getTime())) continue
        // Skip impacts shorter than 10 minutes (matches official calendar threshold)
        if (end.getTime() - start.getTime() < 600_000) continue

        // #1390 — announced maintenance is NOT an outage, and every other reader of these same rows
        // already knows it: `INCIDENT_IO_STATUS_WEIGHTS.under_maintenance` is 0 so uptime excludes it,
        // `parseIncidentIoGlobalPage` drops maintenance entries outright, and /methodology publishes
        // the exclusion as a rule. Only this mapping disagreed — its trailing branch is a CATCH-ALL
        // whose comment says `degraded_performance`, so `under_maintenance` fell into it and painted a
        // cell. Nothing explains that cell to a reader either: maintenance is not published as an
        // incident, so the list beside the calendar is empty for that day. Reported on perplexity's
        // 2026-09-10 status-page migration window (36min, KST 09-11) after #1390 moved it to
        // incident.io; junie already carried two such days (2026-06-20, 2026-09-11).
        if (isMaintenanceStatus(impact.status)) continue
        // Driven off the SAME vocabulary `computeIncidentIoUptime` weights (`INCIDENT_IO_STATUS_WEIGHTS`),
        // so the two readers of these rows cannot disagree about what a status means. The old form ended
        // in a CATCH-ALL — `: 'minor' // degraded_performance` — which is how `under_maintenance` came to
        // paint a cell at all; deleting that one member would have left the next vocabulary incident.io
        // adds doing the same thing, silently, while uptime warned about it and excluded it.
        const weight = impact.status ? INCIDENT_IO_STATUS_WEIGHTS[impact.status] : undefined
        if (weight === undefined) {
          console.warn(`[parseIncidentIoComponentImpacts] unknown component_impacts status "${impact.status}" — no calendar cell painted (uptime ignores it too)`)
          continue
        }
        const level: DailyImpactLevel =
          impact.status === 'full_outage' ? 'critical'
          : impact.status === 'partial_outage' ? 'major'
          : 'minor' // degraded_performance — the only remaining weighted status

        // Emit one entry per UTC day the impact spans, keyed by an ISO TIMESTAMP within the impact's
        // coverage (NOT a bare UTC date) so the client buckets each to the correct LOCAL day — fixing
        // the UTC-vs-local off-by-one for impacts in the UTC evening, which fall on the next local day
        // for east-of-UTC viewers (#693 follow-up). Start day → real start; end day → real end; full
        // middle days → noon. The client merges worst-of per local day, so no pre-merge needed here;
        // escalate only guards the rare exact-key collision.
        const dayMs = 86_400_000
        const startDayMs = Date.parse(start.toISOString().slice(0, 10) + 'T00:00:00.000Z')
        const endDayMs = Date.parse(end.toISOString().slice(0, 10) + 'T00:00:00.000Z')
        const escalate = (key: string) => {
          const existing = result[key]
          if (!existing || level === 'critical' || (level === 'major' && existing === 'minor')) result[key] = level
        }
        for (let d = startDayMs; d <= endDayMs; d += dayMs) {
          // Single-day impact (startDayMs === endDayMs) → start key only; its end is the same local
          // day, so no separate end key is needed. Multi-day → start ISO + noon(middle) + end ISO.
          const key = d === startDayMs ? start.toISOString()
            : d === endDayMs ? end.toISOString()
            : new Date(d + dayMs / 2).toISOString() // noon of a fully-covered middle day
          escalate(key)
        }
      }
    } catch (err) {
      console.warn('[parseIncidentIoComponentImpacts] parse failed:', err instanceof Error ? err.message : err)
    }
    break
  }
  return result
}

// #1004 — incident.io's Statuspage-compatible API returns `components: []` on EVERY incident. Verified
// on four pages: status.jetbrains.cloud 0/14, status.smith.langchain.com
// 0/25, status.langfuse.com 0/25, status.openai.com 0/25. So `parseIncidents` yields no
// `componentNames`, and a service scoped by `incidentComponents` (an exact component-NAME allowlist,
// #683) drops EVERY incident — permanently and silently, since the `includeUntaggedIncidents` valve is
// gated on `incidentKeywords`, which such a service does not set. Junie hit exactly this when JetBrains
// moved to incident.io: it would have traded a false `degraded` for a service that could never report
// an incident again (no dashboard list, no Discord alert, no RSS, and a spotless Score).
//
// The mapping is not lost, just not in the JSON: the page HTML's `component_impacts` carries
// `status_page_incident_id` → `component_id`, and that incident id is the SAME id the v2 API returns
// (verified: 13/14 of the JetBrains incidents join). So rebuild the tags from the HTML.
//
// Returns incidentId → component ids (deduped). Empty when the page has no impacts array — callers
// must treat that as "no information", never as "no components".

export function parseIncidentIoIncidentComponentIds(html: string): Record<string, string[]> {
  const result: Record<string, string[]> = {}
  const chunks = html.match(/self\.__next_f\.push\(\[1,([\s\S]*?)\]\)\s*<\/script/g) ?? []
  for (const chunk of chunks) {
    const raw = pageImpactsJson(chunk)
    if (raw == null) continue
    try {
      const impacts = JSON.parse(raw) as Array<{ component_id?: string; status_page_incident_id?: string }>
      for (const impact of impacts) {
        const incId = impact.status_page_incident_id
        const compId = impact.component_id
        if (!incId || !compId) continue
        const ids = (result[incId] ??= [])
        if (!ids.includes(compId)) ids.push(compId)
      }
    } catch (err) {
      // `continue`, not `break`: a malformed first chunk must not hide a well-formed later one. (The
      // sibling parsers break here; this one carries incident SCOPING, where a silent empty result
      // drops every incident — so it keeps scanning.)
      console.warn('[parseIncidentIoIncidentComponentIds] parse failed:', err instanceof Error ? err.message : err)
      continue
    }
    break
  }
  return result
}

/** #1390 — repair an incident whose published timestamps establish an impossible outage window.
 *
 *  `isTimeOrderImpossible` (utils.ts) documents where these come from and how many there are. The
 *  repair material is on the SAME page we already fetched for uptime: `component_impacts` carries the
 *  real window, keyed by `status_page_incident_id`. That is the record our impact CALENDAR already
 *  renders, so a corrected incident agrees with the calendar cell beside it instead of contradicting
 *  it — the state this function exists to end (perplexity's `Investigating API issue` sat on the list
 *  as 2026-08-24 while the calendar marked 2026-08-13).
 *
 *  Deliberately narrow, in two ways that matter:
 *
 *  1. It fires ONLY on an inverted published interval. A provider that merely backdates
 *     its impact window relative to declaration is not wrong, and several do it by hours — a blanket
 *     "impacts win" would re-time real incidents and their Scores. That is a different decision from
 *     this one, and it is not this issue's.
 *  2. It accepts a window only when that window is INTERNALLY ordered (`start < end`), and never by
 *     checking it against the record's own `resolved_at` — see the comment on the `windows` map below
 *     for the record that made that distinction load-bearing.
 *
 *  Unrepairable (no impact row joined — the majority of perplexity's imports) → `startUnknown`,
 *  `duration: null`, and `startedAt` anchored on `resolvedAt`. Two separate harms, neither optional:
 *    - the duration must not stay the `1m` `formatDuration` floors a negative interval to, because
 *      `score.ts` computes MTTR from exactly that figure;
 *    - the start must not stay the DECLARATION time either. A migration stamps every imported record
 *      with the import date, so outages from months or years earlier would land inside the 30-day
 *      window `score.ts` filters on `startedAt` and be counted as this month's incidents.
 *  Collapsing onto `resolvedAt` is NOT a claim that the remaining instant is the end — it is the one
 *  timestamp the provider published closest to the event, which is enough to place the incident on the
 *  right DAY. That the result reads as a zero-length event is why `startUnknown` is set rather than left
 *  implicit: `buildHistoryRecord` refuses it, and no reader may derive an elapsed time from a start we
 *  are openly saying we do not have. */
export function correctIncidentIoImpossibleTimes(incidents: Incident[], html: string | undefined): Incident[] {
  const needsRepair = (i: Incident) => isTimeOrderImpossible(i.startedAt, i.resolvedAt)
  if (!incidents.some(needsRepair)) return incidents
  const impacts = html ? parseIncidentIoImpacts(html) : null
  // Three states, and the operator needs to tell them apart: no HTML at all, HTML whose
  // `component_impacts` marker was present but UNPARSEABLE (`null` — the window very likely exists and
  // WE could not read it, which `computeIncidentIoUptime` already words that way), and a readable page
  // that genuinely carries no row for this incident. None of them yields repair material, but blaming
  // the provider for our own parse failure sends the operator to the wrong page.
  const material = !html ? 'no-html' : impacts === null ? 'unparseable' : 'readable'
  // The WHOLE window per incident, both endpoints. Taking only the start and keeping the record's own
  // `resolved_at` was wrong in the way that matters: on an impossible record `resolved_at` is precisely
  // the field we have declared untrustworthy, and it is not always the end. ElevenLabs'
  // `Increased Error Rate in US Region` publishes `created_at 17:42:12` / `resolved_at 17:04:00` while
  // its own update text and its impact rows both say the outage ran `17:04 → 17:13` — so its
  // `resolved_at` is the START. Repairing half the pair from a trustworthy source and keeping the other
  // half from an untrustworthy one produced a `start === end` comparison, which the strict check below
  // then rejected, discarding a real 9-minute window that was sitting on the page.
  const windows = incidentImpactWindows(impacts)
  return incidents.map((inc) => {
    if (!needsRepair(inc)) return inc
    const w = windows.get(inc.id)
    const startMs = w ? Date.parse(w.start) : NaN
    const endMs = w ? Date.parse(w.end) : NaN
    // The window has to be internally ordered — that is the only consistency this branch can check, and
    // it is checked against the window's OWN endpoints rather than against the record's discredited
    // `resolved_at`. A zero-length or inverted window buys nothing, so it falls through to the anchor.
    if (w && Number.isFinite(startMs) && Number.isFinite(endMs) && startMs < endMs) {
      // The REPAIR is the branch that silently moves a published start by up to months, on a join
      // against a hand-rolled RSC extraction. It is the one that has to leave a trail: a wrong join
      // produces a plausible window with nothing to grep for. The anchored branch below merely
      // declines to act.
      console.log(`[correctIncidentIoImpossibleTimes] ${inc.id}: repaired from component_impacts — ${inc.startedAt}→${inc.resolvedAt} becomes ${w.start}→${w.end}, duration ${inc.duration ?? 'null'} -> ${formatDuration(new Date(startMs), new Date(endMs))}`)
      return { ...inc, startedAt: w.start, resolvedAt: w.end, duration: formatDuration(new Date(startMs), new Date(endMs)) }
    }
    warnAnchored(inc.id, material, inc.startedAt, inc.duration)
    return { ...inc, startedAt: inc.resolvedAt as string, duration: null, startUnknown: true }
  })
}

function incidentImpactWindows(impacts: IncidentIoImpact[] | null): Map<string, { start: string; end: string }> {
  const windows = new Map<string, { start: string; end: string }>()
  for (const im of impacts ?? []) {
    const id = im.status_page_incident_id
    const start = im.start_at
    const end = im.end_at
    if (!id || !start || !end) continue
    // An announced maintenance window is not outage evidence — the same decision
    // `parseIncidentIoComponentImpacts` below and `INCIDENT_IO_STATUS_WEIGHTS` already make about these
    // very rows. `parseIncidentIoImpacts` does not filter by status, so without this the repair could
    // take a "real start" from a maintenance window and the two halves of one change would disagree.
    if (isMaintenanceStatus(im.status)) continue
    const prev = windows.get(id)
    windows.set(id, prev === undefined
      ? { start, end }
      : {
          start: Date.parse(start) < Date.parse(prev.start) ? start : prev.start,
          end: Date.parse(end) > Date.parse(prev.end) ? end : prev.end,
        })
  }
  return windows
}

/** #2044 — a resolved incident starts at the earliest record of it the provider published: its first post
 *  or the start of its own impact window, whichever is earlier. Runs after `correctIncidentIoImpossibleTimes`.
 *  A window starting in an earlier UTC month than the stored start is not taken: the monthly accumulator
 *  keeps a row in the month it was first stored under (#2042). */
export function preferEarlierImpactStart(incidents: Incident[], html: string | undefined): Incident[] {
  if (!html) return incidents
  const windows = incidentImpactWindows(parseIncidentIoImpacts(html))
  return incidents.map((inc) => {
    if (inc.startUnknown) return inc
    const w = windows.get(inc.id)
    if (!w) return inc
    const winStart = Date.parse(w.start)
    const start = Date.parse(inc.startedAt)
    const end = inc.resolvedAt ? Date.parse(inc.resolvedAt) : NaN
    if (!(start < end) || !(winStart < Date.parse(w.end)) || !(winStart < start)) return inc
    const startedAt = new Date(winStart).toISOString()
    if (startedAt.slice(0, 7) !== new Date(start).toISOString().slice(0, 7)) {
      warnOnce(`month:${inc.id}`, `[preferEarlierImpactStart] ${inc.id}: impact window opens ${w.start}, in an earlier month than the stored start ${inc.startedAt} — start left unchanged`)
      return inc
    }
    warnOnce(`moved:${inc.id}`, `[preferEarlierImpactStart] ${inc.id}: start ${inc.startedAt} -> ${startedAt} from component_impacts, duration ${inc.duration ?? 'null'} -> ${formatDuration(new Date(winStart), new Date(end))}`)
    return { ...inc, startedAt, duration: formatDuration(new Date(winStart), new Date(end)) }
  })
}

const warnedEarlierStart = new Set<string>()
function warnOnce(key: string, line: string): void {
  if (warnedEarlierStart.has(key)) return
  if (warnedEarlierStart.size >= 500) warnedEarlierStart.clear()
  warnedEarlierStart.add(key)
  console.log(line)
}

/** Warn-once per incident. `correctIncidentIoImpossibleTimes` runs on the WHOLE pre-filter incident list
 *  on every `fetchService` pass — which is every `/api/status` request, not once per cron tick — and a
 *  permanently-unrepairable record (perplexity holds 17) never becomes repairable, so an unthrottled
 *  line here is thousands a day, forever, burying the warns an operator is actually looking for. Same
 *  convention and same reason as `warnNextUptimeShape` in `parsers/instatus.ts`. */
const warnedAnchored = new Set<string>()
function warnAnchored(incId: string, material: 'no-html' | 'unparseable' | 'readable', startedAt: string | undefined, duration: string | null): void {
  if (warnedAnchored.has(incId)) return
  if (warnedAnchored.size >= 500) warnedAnchored.clear()
  warnedAnchored.add(incId)
  const why = material === 'unparseable'
    ? 'component_impacts present but unparseable — the window may exist and we could not read it'
    : material === 'no-html'
      ? 'no page HTML this cycle, so no window could be consulted'
      : 'the page carries no usable component_impacts window for it'
  console.warn(`[correctIncidentIoImpossibleTimes] ${incId}: incident timestamps establish no usable outage window and ${why} — anchoring on resolvedAt with duration: null (was ${duration ?? 'null'}, startedAt ${startedAt})`)
}

/** Test-only: reset the warn-once set so a test can assert the warn fires. */
export function __resetAnchoredWarnings(): void {
  warnedAnchored.clear()
}

/** #1004 — restore the `componentNames` that incident.io's JSON API drops, from the page HTML (see
 *  `parseIncidentIoIncidentComponentIds`). Only fills incidents that have NO names — an API that starts
 *  populating them again wins. Unknown component ids are skipped rather than emitted raw, so a name
 *  allowlist can never match a ULID. Pure; must run BEFORE `filterIncidents` (#940 — a transform after
 *  the filter is a no-op on already-dropped incidents). */
export function attachIncidentIoComponentNames(
  incidents: Incident[],
  html: string,
  components: ReadonlyArray<{ id: string; name: string }>,
): Incident[] {
  const idsByIncident = parseIncidentIoIncidentComponentIds(html)
  if (Object.keys(idsByIncident).length === 0) return incidents
  const nameById = new Map(components.map((c) => [c.id, c.name]))
  return incidents.map((inc) => {
    if ((inc.componentNames ?? []).length > 0) return inc
    const names = (idsByIncident[inc.id] ?? []).map((id) => nameById.get(id)).filter((n): n is string => !!n)
    return names.length > 0 ? { ...inc, componentNames: names } : inc
  })
}

export function noIncidentTaggedInWindow(tagged: Incident[], nowMs: number): boolean {
  const since = nowMs - INCIDENT_IO_HISTORY_WINDOW_DAYS * 86_400_000
  const inWindow = tagged.filter((i) => i.status !== 'resolved' || Date.parse(i.startedAt) >= since)
  return inWindow.length > 0 && !tagged.some((i) => (i.componentNames ?? []).length > 0)
}

/** #1032 — tag each incident with the component IDS it affects, from the page HTML's `component_impacts`
 *  (see `parseIncidentIoIncidentComponentIds`). The id-axis twin of `attachIncidentIoComponentNames`,
 *  and deliberately NOT a variant of it: names collide on this page (status.openai.com has two
 *  components both named "Login"), so only ids can tell the APIs-group Login from the ChatGPT one.
 *
 *  Writes ONLY `componentIds` — never `componentNames`, whose emptiness `filterByComponentStatus`
 *  (#970) reads as "untagged → drop". Unknown-to-us ids are kept as-is: BOTH readers
 *  (`filterIncidents`' #1032 exclude-bypass and `filterByComponentStatus`' #1104 active-keep) intersect
 *  them with this service's badge group, so an id we don't configure simply never matches. Never write
 *  an empty array — absent `componentIds` is what #1104's drop warn reads as "the join MISSED", as
 *  distinct from "the provider says it is a sibling's". Pure; must run BEFORE `filterIncidents` (#940 — a transform after the filter is a no-op on
 *  already-dropped incidents). Returns the SAME array reference when the page has no impacts. */
export function attachIncidentIoComponentIds(incidents: Incident[], html: string): Incident[] {
  const idsByIncident = parseIncidentIoIncidentComponentIds(html)
  if (Object.keys(idsByIncident).length === 0) return incidents
  return incidents.map((inc) => {
    const ids = idsByIncident[inc.id]
    return ids?.length ? { ...inc, componentIds: ids } : inc
  })
}

interface IncidentIoUpdate {
  stage: TimelineEntry['stage']
  text: string
  at: string
}

function ioUpdateStage(toStatus: string | null | undefined): TimelineEntry['stage'] {
  return toStatus === 'resolved' ? 'resolved'
    : toStatus === 'monitoring' ? 'monitoring'
    : toStatus === 'identified' ? 'identified'
    : 'investigating'
}

/** #2137 — the updates of one incident, read from a detail page's `"incident":{…}` object with that id.
 *  null when the page carries no incident object with this id. */
export function parseIncidentIoDetailUpdates(html: string, incidentId: string): TimelineEntry[] | null {
  const s = unescapeRsc(html)
  for (const m of s.matchAll(/"incident":\{/g)) {
    const objText = sliceArray(s, m.index + m[0].length - 1)
    if (!objText) continue
    let obj: RscIncident
    try { obj = JSON.parse(objText) as RscIncident } catch { continue }
    if (obj.id !== incidentId) continue
    return (obj.updates ?? [])
      .filter((u): u is RscUpdate & { published_at: string; message_string: string } => !!u.published_at && !!u.message_string)
      .map((u) => ({ stage: ioUpdateStage(u.to_status), at: u.published_at, text: u.message_string }))
  }
  return null
}

export function parseIncidentIoUpdates(html: string): IncidentIoUpdate[] {
  const results: IncidentIoUpdate[] = []
  const chunks = html.match(/self\.__next_f\.push\(\[1,([\s\S]*?)\]\)\s*<\/script/g) ?? []
  for (const chunk of chunks) {
    const json = unescapeRsc(chunk)
    const re = new RegExp(`"message_string":"(${JSON_STRING_CHAR}*)","published_at":"([^"]+)","to_status":"([^"]+)"`, 'g')
    let m
    while ((m = re.exec(json)) !== null) {
      const [, rawText, at, toStatus] = m
      if (!rawText) continue
      results.push({ stage: ioUpdateStage(toStatus), text: decodeJsonString(rawText), at })
    }
  }
  return results
}

export interface IncidentTextCache {
  textByKey: Record<string, string | null>  // key = "stage:at" (matches parseIncidents dedup key)
  cachedAt: string
}

async function readIncidentTextCache(kv: KVNamespace, incidentIds: string[]): Promise<Map<string, IncidentTextCache>> {
  const results = await Promise.all(
    incidentIds.map((id) =>
      kv.get(`inctext:${id}`).catch((err) => {
        console.error(`[inctext cache] KV read failed for ${id}:`, err instanceof Error ? err.message : err)
        return null
      })
    )
  )
  const map = new Map<string, IncidentTextCache>()
  results.forEach((raw, i) => {
    if (!raw) return
    try {
      const parsed = JSON.parse(raw)
      // Runtime shape check — guards against schema changes or corrupt entries causing applyTextCache to throw
      if (parsed && typeof parsed === 'object' && typeof parsed.textByKey === 'object' && parsed.textByKey !== null) {
        map.set(incidentIds[i], parsed as IncidentTextCache)
      } else {
        console.warn(`[inctext cache] unexpected shape for incident ${incidentIds[i]} — discarding`)
      }
    } catch {
      console.warn(`[inctext cache] corrupt KV entry for incident ${incidentIds[i]} — discarding`)
    }
  })
  return map
}

export function applyTextCache(inc: Incident, cache: IncidentTextCache): Incident {
  if (inc.timeline.length === 0) {
    const timeline: TimelineEntry[] = []
    for (const [key, text] of Object.entries(cache.textByKey)) {
      const sep = key.indexOf(':')
      if (text === null) continue
      timeline.push({ stage: key.slice(0, sep) as TimelineEntry['stage'], at: key.slice(sep + 1), text })
    }
    timeline.sort((a, b) => Date.parse(a.at) - Date.parse(b.at))
    return { ...inc, timeline }
  }
  return {
    ...inc,
    timeline: inc.timeline.map((entry) => {
      if (entry.text !== null) return entry
      const cached = cache.textByKey[`${entry.stage}:${entry.at}`]
      // cached===undefined means key absent (not yet scraped); null means scraped but no text found
      return cached !== undefined ? { ...entry, text: cached } : entry
    }),
  }
}

export function buildTextCache(inc: Incident): IncidentTextCache {
  const textByKey: Record<string, string | null> = {}
  for (const entry of inc.timeline) textByKey[`${entry.stage}:${entry.at}`] = entry.text
  return { textByKey, cachedAt: new Date().toISOString() }
}

// pageUrls: incidentId → direct detail page URL (from Atlassian API shortlink).
// Constructing URLs from inc.id is unreliable because incident.io Atlassian-compat IDs
// may differ from the native ULID used in detail page URLs.
export async function enrichIncidentIoText(incidents: Incident[], baseUrl: string, pageUrls: Map<string, string>, kv: KVNamespace | undefined, tracker: FetchTracker, fillEmptyTimelines = false): Promise<Incident[]> {
  // Phase 1: Apply cached text from KV for all incidents that have null-text entries.
  // KV reads do not count against the per-invocation subrequest cap, so we read for all candidates freely.
  let workingIncidents = incidents
  const needsEntries = (inc: Incident) => fillEmptyTimelines && inc.timeline.length === 0 && inc.status === 'resolved'
  const needsText = incidents.filter((inc) => inc.timeline.some((t) => !t.text) || needsEntries(inc))
  const cachedIds = new Set<string>()
  if (kv && needsText.length > 0) {
    const cacheMap = await readIncidentTextCache(kv, needsText.map((i) => i.id))
    for (const id of cacheMap.keys()) cachedIds.add(id)
    if (cacheMap.size > 0) {
      workingIncidents = incidents.map((inc) => {
        const cached = cacheMap.get(inc.id)
        return cached ? applyTextCache(inc, cached) : inc
      })
    }
  }

  // Phase 2: Scrape incidents still missing text after cache application (up to budget=1).
  // Budget = 1 per service: SERVICES.length base requests + one per incident.io service enriched
  // here (kept as a self-imposed cap for CPU-time hygiene — far under the 1,000 subrequest cap on
  // Workers Paid / Standard).
  // Prioritise: non-resolved first (may get new updates), then most recently started.
  const toEnrich = workingIncidents
    .filter((inc) => inc.timeline.some((t) => !t.text) || (needsEntries(inc) && !cachedIds.has(inc.id)))
    .sort((a, b) => {
      const resolvedDiff = (a.status === 'resolved' ? 1 : 0) - (b.status === 'resolved' ? 1 : 0)
      if (resolvedDiff !== 0) return resolvedDiff
      return new Date(b.startedAt).getTime() - new Date(a.startedAt).getTime()
    })
    .slice(0, 1)

  if (toEnrich.length === 0) return workingIncidents

  const enriched = new Map<string, Incident>()
  await Promise.all(toEnrich.map(async (inc) => {
    try {
      const url = pageUrls.get(inc.id) ?? `${baseUrl}/${inc.id}`
      const res = await fetchTracked(url, 5000, undefined, tracker)
      if (!res.ok) {
        console.warn(`[enrichIncidentIoText] ${inc.id} returned HTTP ${res.status}`)
        res.body?.cancel()
        return
      }
      const html = await res.text()
      if (inc.timeline.length === 0) {
        const own = parseIncidentIoDetailUpdates(html, inc.id)
        if (own === null) {
          console.warn(`[enrichIncidentIoText] ${inc.id} — page fetched OK but carries no incident object with this id`)
          return
        }
        const built: Incident = { ...inc, timeline: own }
        enriched.set(inc.id, built)
        if (kv) {
          await kv.put(`inctext:${inc.id}`, JSON.stringify(buildTextCache(built)), { expirationTtl: 90 * 86_400 })
            .catch((err) => console.error(`[inctext cache] write failed for ${inc.id}:`, err))
        }
        return
      }
      const allUpdates = parseIncidentIoUpdates(html)
      if (allUpdates.length === 0) {
        console.warn(`[enrichIncidentIoText] ${inc.id} — page fetched OK but no updates parsed (HTML structure may have changed)`)
        return
      }

      // The incident.io SSR payload may include updates from multiple incidents.
      // Scope to updates within the target incident's time window (±1h) to avoid
      // cross-incident pollution (e.g., Pinned chats entries appearing in SSO incident).
      const entryTimes = inc.timeline.map((t) => new Date(t.at).getTime())
      const windowStart = Math.min(...entryTimes) - 3_600_000
      const windowEnd   = Math.max(...entryTimes) + 3_600_000
      const updates = allUpdates.filter((u) => {
        const t = new Date(u.at).getTime()
        return t >= windowStart && t <= windowEnd
      })
      if (updates.length === 0) {
        console.warn(`[enrichIncidentIoText] ${inc.id} — ${allUpdates.length} updates found but all filtered by time window`)
        return
      }

      const STAGE_ORDER: Record<string, number> = { investigating: 0, identified: 1, monitoring: 2, resolved: 3 }
      const usedUpdateIndices = new Set<number>()

      const enrichedIncident: Incident = {
        ...inc,
        timeline: inc.timeline.map((entry) => {
          if (entry.text) return entry
          const entryMs = new Date(entry.at).getTime()
          // 1st: exact match — same stage + within 10 min (handles most cases)
          const exactIdx = updates.findIndex((u, i) =>
            !usedUpdateIndices.has(i) &&
            u.stage === entry.stage &&
            Math.abs(new Date(u.at).getTime() - entryMs) < 600_000
          )
          if (exactIdx !== -1) {
            usedUpdateIndices.add(exactIdx)
            return { ...entry, text: updates[exactIdx].text }
          }
          // 2nd: timestamp-only match within 10 min — handles stage label mismatch between
          // incident.io HTML and Atlassian-compat API (they use different status vocabularies).
          // Only allow adjacent stages (investigating↔identified, identified↔monitoring,
          // monitoring↔resolved) to avoid assigning clearly wrong text across distant stages.
          const candidates = updates
            .map((u, i) => ({ u, i }))
            .filter(({ u, i }) => {
              if (usedUpdateIndices.has(i)) return false
              const dist = Math.abs((STAGE_ORDER[entry.stage] ?? 0) - (STAGE_ORDER[u.stage] ?? 0))
              return dist <= 1 && Math.abs(new Date(u.at).getTime() - entryMs) < 600_000
            })
            .sort((a, b) => Math.abs(new Date(a.u.at).getTime() - entryMs) - Math.abs(new Date(b.u.at).getTime() - entryMs))
          if (candidates.length > 0) {
            usedUpdateIndices.add(candidates[0].i)
            return { ...entry, text: candidates[0].u.text }
          }
          return entry
        }),
      }
      enriched.set(inc.id, enrichedIncident)

      // Phase 3: Persist scraped text to KV. Must be awaited — unawaited KV writes are cancelled
      // when the Worker terminates after the response. Latency is negligible (~10-50ms).
      // A single write failure is non-critical
      // (next invocation re-scrapes), but persistent failures exhaust the enrichment budget.
      // Resolved: 90-day TTL (rarely changes). Active: 30-min TTL (may receive new updates).
      if (kv) {
        const ttl = enrichedIncident.status === 'resolved' ? 90 * 86_400 : 30 * 60
        try {
          const payload = JSON.stringify(buildTextCache(enrichedIncident))
          await kv.put(`inctext:${inc.id}`, payload, { expirationTtl: ttl })
            .catch((err) => console.error(`[inctext cache] write failed for ${inc.id}:`, err))
        } catch (buildErr) {
          console.error(`[inctext cache] failed to serialize cache for ${inc.id}:`, buildErr instanceof Error ? buildErr.message : buildErr)
        }
      }
    } catch (err) {
      const isTimeout = err instanceof Error && err.name === 'AbortError'
      if (isTimeout) {
        console.error(`[enrichIncidentIoText] timeout enriching ${inc.id}`)
      } else {
        console.warn(`[enrichIncidentIoText] failed to enrich ${inc.id}:`, err instanceof Error ? err.message : err)
      }
    }
  }))

  return workingIncidents.map((inc) => enriched.get(inc.id) ?? inc)
}
