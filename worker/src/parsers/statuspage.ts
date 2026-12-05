// Statuspage API Parser (Atlassian format)

import type { TimelineEntry, Incident, DailyImpactLevel } from '../types'
import { formatDuration } from '../utils'
import { MAJOR_WEIGHT, MINOR_WEIGHT, classifyWeightedDay } from './impact-weights'

export interface StatuspageResponse {
  status: { indicator: string; description: string }
  // `id` is the Atlassian component UUID — read by resolveSvcStatus / resolveSvcComponents
  // (#379, #604) for statusComponentIds matching. Present in every real summary.json
  // component; declared here so those id-based lookups are type-sound.
  components?: Array<{ id: string; name: string; status: string }>
  incidents?: Array<{
    id: string
    name: string
    status: string
    impact: string
    created_at: string
    resolved_at: string | null
    shortlink?: string
    components?: Array<{ name: string }>
    incident_updates?: Array<{
      status: string; body: string; created_at: string; display_at?: string
      // `| null` is not defensive padding: status.claude.com really sends `affected_components: null`
      // on an update that touched no component (9 such updates on the page as of 2026-07-17, including
      // `kqbd7wm6hnnr`'s own resolve). Declaring it non-nullable made the type lie about the payload
      // `resolveComponentNames` reads (#1047).
      affected_components?: Array<{ code: string; name: string; new_status: string }> | null
    }>
  }>
  scheduled_maintenances?: Array<{
    id: string
    name: string
    status: string
    scheduled_for: string
    scheduled_until: string | null
    components?: Array<{ id?: string; name: string }>
    incident_updates?: Array<{ body?: string; created_at?: string }>
  }>
}

/** A window naming components keeps only when one of them is in `scope`; an empty scope, or a window
 *  naming no component, keeps it. */
export function maintenanceInScope(componentIds: readonly string[], scope: readonly string[]): boolean {
  return scope.length === 0 || componentIds.length === 0 || componentIds.some((id) => scope.includes(id))
}

export const MAINTENANCE_DESCRIPTION_MAX = 280

export const withDescription = (description: string | undefined) => description ? { description } : {}

/** githubstatus.com update bodies carry `<br />`. Other `<…>` text can be the provider's own words
 *  and is left as written. */
export function breaksToNewlines(text: string): string {
  return text.replace(/<br\s*\/?>/gi, '\n').trim()
}

/** #1405 — the provider's latest note on a window, on one line, capped at MAINTENANCE_DESCRIPTION_MAX.
 *  Undefined when there is no text. */
export function maintenanceDescription(updates: ReadonlyArray<{ text: unknown; at: unknown }>): string | undefined {
  const latest = updates
    .map((u) => ({ ...u, text: typeof u.text === 'string' ? breaksToNewlines(u.text) : '' }))
    .filter((u) => u.text !== '')
    .sort((a, b) => (Date.parse(String(b.at)) || 0) - (Date.parse(String(a.at)) || 0))[0]
  if (!latest) return undefined
  const plain = latest.text.replace(/\s+/g, ' ').trim()
  return plain.length > MAINTENANCE_DESCRIPTION_MAX ? `${plain.slice(0, MAINTENANCE_DESCRIPTION_MAX - 1).trimEnd()}…` : plain
}

/** Planned maintenance is a disclosure, never an Incident. Keep only active/upcoming, well-formed
 * entries so completed history cannot appear as a current notice. */
export function parseScheduledMaintenances(data: StatuspageResponse, scope: readonly string[] = [], now = Date.now()) {
  return (data.scheduled_maintenances ?? []).flatMap((m) => {
    const start = Date.parse(m.scheduled_for)
    const end = m.scheduled_until ? Date.parse(m.scheduled_until) : NaN
    if (!m.id || !m.name || !Number.isFinite(start)) return []
    if (m.status === 'completed' || (Number.isFinite(end) && end < now)) return []
    if (!maintenanceInScope((m.components ?? []).flatMap((c) => c.id ? [c.id] : []), scope)) return []
    return [{
      id: m.id,
      title: m.name,
      scheduledFor: new Date(start).toISOString(),
      scheduledUntil: Number.isFinite(end) ? new Date(end).toISOString() : null,
      componentNames: (m.components ?? []).map((c) => c.name).filter(Boolean),
      ...withDescription(maintenanceDescription((m.incident_updates ?? []).map((u) => ({ text: u.body, at: u.created_at })))),
    }]
  })
}

export function normalizeStatus(indicator: string): 'operational' | 'degraded' | 'down' {
  switch (indicator) {
    case 'none':
    case 'operational':
      return 'operational'
    case 'minor':
    case 'degraded_performance':
    case 'partial_outage':
      return 'degraded'
    case 'major':
    case 'critical':
    case 'major_outage':
    case 'full_outage':
      return 'down'
    default:
      return 'operational'
  }
}

type RawIncident = NonNullable<StatuspageResponse['incidents']>[number]

/**
 * The component names an incident affected (#1047).
 *
 * `inc.components` can be EMPTY on an incident that really did degrade components: a provider may
 * UNLINK them all as it resolves (Anthropic's 2026-07-16 `kqbd7wm6hnnr` went out tagged with 4 and
 * resolved with `components: []`). That destroys attribution for a service scoped by `incidentKeywords`
 * — `filterIncidents` matches those keywords against the title OR these names, so an incident whose
 * title carries no token silently stops being theirs at the moment it resolves. The update history
 * still names the components, so recover from there.
 *
 * ONLY when the live list is empty. Same empty-only rule, and the same deference to a source that
 * starts populating the field again, as `attachIncidentIoComponentNames` (#1004,
 * parsers/incident-io.ts) — the two are the house convention for this field; keep them in step. Do NOT
 * turn it into a union with the history: `filterIncidents` reads these names on EVERY incident, so a
 * union broadens attribution page-wide (the #361 cross-attribution class) to "fix" incidents that were
 * never broken.
 *
 * Updates arrive newest-first, so walk them in reverse. Every consumer that GATES on these names is a
 * membership test, so none is order-sensitive — this is determinism, not correctness. (`supply-chain.ts`
 * joins them into a text blob instead, but only to regex out region tokens, and it skips resolved
 * incidents outright.) It unions ACROSS updates because each one names only the components IT touched,
 * so no single update is guaranteed complete.
 *
 * Two deliberate residuals: a PARTIAL unlink leaves a non-empty list, so this never fires (unobserved —
 * don't widen on speculation); and `new_status` is ignored, so a component named only as `operational`
 * still counts as affected — the alternative loses attribution outright when the resolve update is the
 * only one carrying components, and losing attribution is the bug this exists to fix.
 *
 * Measured blast radius, the downstream emptiness-coupling this reclassifies (#970 / #934 / #359 /
 * `includeUntaggedIncidents`), and why it is inert for incident.io — all with their numbers and dates:
 * docs/reference/status-determination.md, the #1047 bullet.
 */
export function resolveComponentNames(inc: RawIncident): string[] {
  const live = inc.components?.map((c) => c.name) ?? []
  if (live.length > 0) return live

  const recovered: string[] = []
  for (const update of [...(inc.incident_updates ?? [])].reverse()) {
    for (const comp of update.affected_components ?? []) {
      if (comp?.name && !recovered.includes(comp.name)) recovered.push(comp.name)
    }
  }
  return recovered
}

/** One component status a provider filed on one incident, in the Atlassian vocabulary. */
export interface FiledComponentStatus { incidentId: string; componentId: string; status: string }

export function statuspageFiledStatuses(data: StatuspageResponse): FiledComponentStatus[] {
  return (data.incidents ?? []).flatMap((inc) =>
    (inc.incident_updates ?? []).flatMap((u) =>
      (u.affected_components ?? []).map((c) => ({ incidentId: inc.id, componentId: c.code, status: c.new_status }))))
}

export function parseIncidents(data: StatuspageResponse): Incident[] {
  return (data.incidents ?? []).map((inc) => {
    const duration = inc.resolved_at
      ? formatDuration(new Date(inc.created_at), new Date(inc.resolved_at))
      : null
    const rawTimeline: TimelineEntry[] = (inc.incident_updates ?? [])
      .map((u) => ({
        stage: u.status === 'resolved' ? 'resolved' as const
          : u.status === 'monitoring' ? 'monitoring' as const
          : u.status === 'identified' ? 'identified' as const
          : 'investigating' as const,
        text: breaksToNewlines(u.body ?? '') || null,
        at: u.display_at ?? u.created_at,
      }))
      .reverse() // oldest first
    // Deduplicate: keep one entry per stage+time (removes duplicate updates)
    const seen = new Set<string>()
    const timeline = rawTimeline.filter((t) => {
      const key = `${t.stage}:${t.at}`
      if (seen.has(key)) return false
      seen.add(key)
      return true
    })

    const impact = inc.impact === 'critical' ? 'critical' as const
      : inc.impact === 'major' ? 'major' as const
      : inc.impact === 'minor' ? 'minor' as const
      : null

    const componentNames = resolveComponentNames(inc)

    return {
      id: inc.id,
      title: inc.name,
      status: (inc.status === 'resolved' || inc.status === 'postmortem') ? 'resolved'
        : inc.status === 'monitoring' ? 'monitoring'
        : inc.status === 'identified' ? 'identified'
        : 'investigating',
      impact,
      ...(componentNames.length > 0 ? { componentNames } : {}),
      startedAt: inc.created_at,
      resolvedAt: inc.resolved_at ?? null,
      duration,
      timeline,
    }
  })
}

interface UptimeDayEntry {
  date: string
  outages?: { p?: number; m?: number }
  related_events?: Array<{ name: string }>
}


export interface UptimeDataResult {
  dailyImpact: Record<string, DailyImpactLevel>
  /** #1006 — AIWatch's TRAILING-30-DAY uptime. The `days` array Atlassian embeds carries **90 days**
   *  (verified live on status.claude.com / status.cursor.com: 2026-04-16 → 2026-07-14), and the
   *  pre-#1006 code divided by all of them — so the field named `uptime30d` held a NINETY-day figure for
   *  every Atlassian service, and the Score fed it into a 40-point component whose sibling components
   *  (Incidents 25 / Recovery 15) are computed over 30 days. #654 spotted the mismatch and removed the
   *  "30-day" LABEL; it did not touch the number, or the Score that consumes it. */
  uptimePercent: number | null
  /** Days the figure above actually covers — 30 unless the page carries fewer. */
  windowDays: number | null
  /** #1006 — the figure the page shows a DESKTOP visitor (≈90 days). Verified: status.claude.com renders
   *  "90 days ago … 99.58% uptime" on a wide screen. Read from the showcase's own `ninety` when the
   *  response carries one (#1741), else the same formula over every day the payload embeds. Shown beside
   *  our 30-day number so the reader can check us against the provider — which is what #41 built AIWatch
   *  to do. */
  uptimeReported: number | null
  /** Days `uptimeReported` covers (≈90) — stated in the UI, because the provider's own page does not
   *  commit to one: it renders 30 / 60 / 90 days depending on the viewport. */
  uptimeReportedDays: number | null
  /** #1017 — TODAY's (UTC calendar day) weighted outage seconds, the exact `weighted(day)` value the
   *  loop below already computes per published day — just read off today's entry instead of summed
   *  into the 30-day total. `null` when the page has no entry for today yet (first cycle of the day,
   *  before the provider publishes it) or the component wasn't found. Same weight scheme as
   *  `uptimePercent` (MAJOR_WEIGHT/MINOR_WEIGHT) — the durable per-day archive input, see
   *  ServiceStatus.todayWeightedOutageSec. NOT computed for Better Stack (`platform_avg`), whose
   *  weighting is a genuinely different computation (#1110) — mixing them into one field would be
   *  exactly the "not the same window and weights" mistake that doc warns against. */
  todayWeightedOutageSec: number | null
}

// #1006 — WHY the trailing 30 and not all 90.
//
// An Atlassian page embeds 90 days of per-day records but RENDERS a window that depends on the viewport:
// status.claude.com shows "90 days ago … 99.58% uptime" on a wide screen and "30 days ago … 99.75%" on a
// narrow one. So there is no single figure "the provider publishes" — the window is a rendering choice,
// and BOTH numbers are theirs. The pre-#1006 code divided by all 90 days, i.e. it happened to reproduce
// the wide-screen figure; the field was nonetheless called `uptime30d` and fed a Score whose other
// components (Incidents 25 / Recovery 15) are computed over 30 days. #654 spotted the label was wrong and
// removed the "30-day" wording — it did not touch the number, or the Score that consumes it.
//
// AIWatch picks the trailing 30 days deliberately: it is the window the Score's other components already
// use, and it is the only way services from DIFFERENT sources can be ranked against each other at all.
// It is a choice from the provider's own data, using the provider's own weights — not a copy of a figure
// whose window the provider never commits to.

/** #1006 — `componentId` accepts a LIST (the service's `statusComponentIds` badge scope): the result is
 *  the WORST-OF across them, matching the badge convention (#379) and the impact calendar. Reading a
 *  single component while the badge spans several is what let LangSmith show a partial outage in its
 *  incident list beside a spotless 100% uptime; the same gap exists on the Atlassian side for every
 *  multi-component service (cursor / copilot / windsurf / bfl / runway). */
export function parseUptimeData(html: string, componentId: string | string[], windowDays = 30, nowMs: number = Date.now()): UptimeDataResult {
  return computeUptimeData(extractInlineUptimeData(html), componentId, windowDays, nowMs)
}

/** #1389 — the same computation, over timelines that did NOT come from the page's inline blob.
 *  Atlassian's `LAZY_UPTIME_SHOWCASE` rollout (2026-09-10) moved that payload to a separate
 *  `/uptime_showcase` endpoint whose `timelines` object has the identical `{code: {days:[…]}}` shape,
 *  so the two sources differ only in TRANSPORT (and in `ninety`, which only the showcase carries, #1741). Split here rather than at the call site so there is
 *  exactly one implementation of the window/weights/worst-of rules — a second copy is where the
 *  Atlassian and showcase numbers would start to drift. `null` in (no payload at all) is the same
 *  "nothing to compute" as an empty object: an all-null result. */
export function computeUptimeData(data: UptimeTimelines | null, componentId: string | string[], windowDays = 30, nowMs: number = Date.now()): UptimeDataResult {
  const ids = Array.isArray(componentId) ? componentId : [componentId]
  if (ids.length > 1) {
    const results = ids.map((id) => computeUptimeDataSingle(data, id, windowDays, false, nowMs)).filter((r) => r.uptimePercent != null)
    if (results.length === 0) return { dailyImpact: {}, uptimePercent: null, windowDays: null, uptimeReported: null, uptimeReportedDays: null, todayWeightedOutageSec: null }
    if (results.length < ids.length) {
      // A configured badge component no longer resolves on the page (renamed/rotated id, page
      // restructure). The worst-of then shrinks to the survivors → a too-optimistic uptime with no
      // fetch-failure signal. Warn — same guard incident.io's worst-of already carries (#1006).
      console.warn(
        `[parseUptimeData] ${ids.length - results.length}/${ids.length} configured components absent from ` +
        `the status page (upstream id rotation?) — uptime is a worst-of over the ${results.length} that resolved`,
      )
    }
    const worst = results.reduce((a, b) => (b.uptimePercent! < a.uptimePercent! ? b : a))
    // The impact CALENDAR is the union across the scope (a bad day on ANY badge component is a bad day),
    // while the PERCENT is the worst single component — the same split the badge already makes.
    const dailyImpact: Record<string, DailyImpactLevel> = {}
    const rank = { minor: 0, major: 1, critical: 2 }
    for (const r of results) {
      for (const [day, level] of Object.entries(r.dailyImpact)) {
        const cur = dailyImpact[day]
        if (!cur || rank[level] > rank[cur]) dailyImpact[day] = level
      }
    }
    const reported = results.map((r) => r.uptimeReported).filter((v): v is number => v != null)
    // #1017 — worst-of independently like the dailyImpact union above (NOT tied to `worst`, the
    // 30-day-worst component — the most-affected-TODAY component can differ from it).
    const todaySecs = results.map((r) => r.todayWeightedOutageSec).filter((v): v is number => v != null)
    return {
      dailyImpact,
      uptimePercent: worst.uptimePercent,
      windowDays: worst.windowDays,
      uptimeReported: reported.length > 0 ? Math.min(...reported) : null,
      uptimeReportedDays: worst.uptimeReportedDays,
      todayWeightedOutageSec: todaySecs.length > 0 ? Math.max(...todaySecs) : null,
    }
  }
  // #989 — warnOnMiss only on the genuine single-component path; the multi-id branch above owns its own
  // aggregate "N/M configured components absent" warn, so per-id warns here would double-count it.
  return computeUptimeDataSingle(data, ids[0], windowDays, true, nowMs)
}

/**
 * The per-component uptime timelines an Atlassian status page publishes, keyed by component code.
 * Shape: `{ componentId: { component: {...}, days: [{date, outages: {p, m}}] } }` — `outages.p`/`.m`
 * are SECONDS of partial / major outage on that UTC day. Identical whether it arrives inline in the
 * page (`window.uptimeData`) or from `/uptime_showcase`'s `timelines` (#1389).
 */
export type UptimeTimelines = Record<string, { days?: UptimeDayEntry[]; ninety?: number }>

/**
 * Pull the inline `window.uptimeData` blob out of a status page, or `null` when the page carries none.
 *
 * #868 — Atlassian Statuspage embeds it as `window.uptimeData = {…}` with a
 * `var uptimeData = window.uptimeData;` ALIAS line. The old `html.indexOf('var uptimeData = ')`
 * matched the alias, so JSON.parse got `window.uptimeData;…` → "Unexpected token 'w'" → uptime null
 * (claude.ai, Cursor, Windsurf, Junie, Voyage AI all dropped from the ranking). Match the assignment
 * whose RHS is the JSON object — `\s*=\s*\{` requires `{` (modulo whitespace) right after `=`, so the
 * alias (RHS `window…`, not `{`) never matches, and legacy `var uptimeData = {…}` still does. The
 * whitespace-tolerant identifier match also survives a minified `window.uptimeData={…}`.
 *
 * #1389 — since the `LAZY_UPTIME_SHOWCASE` rollout there is normally NO blob to find: the only
 * `window.uptimeData` left on the page is the loader's `= window.uptimeData || {}` seed, whose RHS is
 * not `{`, so this correctly returns null rather than parsing the loader's own scratch object. Returning
 * null is not an error here — `hasLazyUptimeShowcase` is what distinguishes "this page moved its data"
 * from "this is not an Atlassian page at all" (parseUptimeData runs against incident.io HTML too, where
 * finding nothing is the expected, silent outcome).
 */
export function extractInlineUptimeData(html: string): UptimeTimelines | null {
  const assign = /(?:window\.|var\s+)uptimeData\s*=\s*\{/.exec(html)
  if (!assign) return null
  // Locate the uptimeData JSON object, then extract it by brace counting (50KB+ object).
  const jsonStart = assign.index + assign[0].length - 1  // index of the opening `{`
  let depth = 0
  let jsonEnd = -1
  for (let i = jsonStart; i < html.length; i++) {
    if (html[i] === '{') depth++
    else if (html[i] === '}') { depth--; if (depth === 0) { jsonEnd = i + 1; break } }
  }
  if (jsonEnd === -1) return null
  try {
    return JSON.parse(html.substring(jsonStart, jsonEnd)) as UptimeTimelines
  } catch (err) {
    console.warn('[parseUptimeData] failed to parse uptimeData:', err instanceof Error ? err.message : err)
    return null
  }
}

/**
 * #1389 — does this page defer its uptime timelines to the `/uptime_showcase` endpoint?
 *
 * Atlassian's lazy showcase renders each eligible component as `[data-uptime-lazy="<code>"]` and has
 * the browser fetch the bars on scroll. This is the STRUCTURAL marker of that page shape — deliberately
 * not a list of which providers rolled it out, which would be a hand-maintained mirror of someone
 * else's deploy schedule.
 *
 * The attribute value is required to look like a component code, because the pages that shipped this
 * inline the loader's own ES5 source in the same document, and it contains the literals
 * `data-uptime-lazy="<code>"` and `data-uptime-lazy="' + code + '"` (observed on status.claude.com,
 * 2026-09-10). Both carry characters no component code does, so the charset check is what separates a
 * real placeholder from the script that builds one. `helpers/lazy-status-page.ts` reproduces both
 * literals in its fixture, which is what makes that rule load-bearing rather than decorative.
 */
const LAZY_UPTIME_PLACEHOLDER = /data-uptime-lazy="([A-Za-z0-9_-]+)"/
export function hasLazyUptimeShowcase(html: string): boolean {
  return LAZY_UPTIME_PLACEHOLDER.test(html)
}

/**
 * #1389 — read the `timelines` map out of an `/uptime_showcase` response body.
 *
 * The response also carries `components` (pre-rendered SVG) and `values` (the provider's own
 * 30/60/90-day percentages). Only `ninety` is read, onto the matching component as `ninety`, and only
 * `uptimeReported` takes it (#1741): #1006/#1110 — `uptime30d` is a figure AIWatch computes from the
 * per-day outage seconds, and dropping a provider-computed aggregate into it would put a
 * differently-defined number in a field the Reliability Ranking compares across services.
 *
 * Returns null unless `timelines` is present and is an object, so an error envelope or a future
 * response that drops the field reads as "we could not read this" rather than as an empty timeline set.
 * The distinction is load-bearing at the call site: an EMPTY `{}` is a real answer (the page publishes
 * nothing for the requested components, and the inline blob should still be consulted), whereas null
 * means the transport failed and deserves a warn.
 */
export function parseUptimeShowcase(payload: unknown): UptimeTimelines | null {
  if (!payload || typeof payload !== 'object') return null
  const timelines = (payload as Record<string, unknown>).timelines
  if (!timelines || typeof timelines !== 'object' || Array.isArray(timelines)) return null
  const values = (payload as Record<string, unknown>).values
  if (!Array.isArray(values)) return timelines as UptimeTimelines
  const merged = { ...(timelines as UptimeTimelines) }
  for (const v of values) {
    const { component, ninety } = (v ?? {}) as { component?: string; ninety?: unknown }
    if (typeof ninety === 'number' && component != null && Object.hasOwn(merged, component)) {
      merged[component] = { ...merged[component], ninety }
    }
  }
  return merged
}

/**
 * #1518 — every component `summary.json`/`componentsUrl` carries, as a roster-audit entry:
 * `dataAvailableSince` is the component's own `created_at`, verified present on every component on every
 * page checked live 2026-09-27 (bfl, runway, cursor).
 *
 * NOT derived from `/uptime_showcase`'s day-by-day timelines — that endpoint pads every requested
 * component to a FIXED 90-day window regardless of the component's real age (verified live: a component
 * created 2026-08-17 still returns a chart starting 2026-06-30, with the pre-creation days carrying
 * `outages: {}` — a defined-but-empty object indistinguishable from a genuinely clean real day). A
 * component's age is therefore not decidable from its timeline at all; `created_at` is the actual answer
 * the page publishes, and reading it needs no request beyond the ONE `componentsUrl`/`apiUrl` fetch this
 * roster audit already makes for names.
 */
export function atlassianRosterEntries(components: Array<{ id: string; created_at?: unknown; group_id?: unknown }>): { id: string; dataAvailableSince: string | null; groupId?: string | null }[] {
  return components.map((c) => ({
    id: c.id,
    dataAvailableSince: typeof c.created_at === 'string' && !Number.isNaN(Date.parse(c.created_at)) ? c.created_at : null,
    ...('group_id' in c ? { groupId: typeof c.group_id === 'string' ? c.group_id : null } : {}),
  }))
}

function computeUptimeDataSingle(data: UptimeTimelines | null, componentId: string, windowDays = 30, warnOnMiss = false, nowMs: number = Date.now()): UptimeDataResult {
  const result: UptimeDataResult = { dailyImpact: {}, uptimePercent: null, windowDays: null, uptimeReported: null, uptimeReportedDays: null, todayWeightedOutageSec: null }
  if (!data) return result
  try {
    const comp = data[componentId]
    if (!comp?.days || !Array.isArray(comp.days)) {
      // #989 — a configured single `statusComponentId` that resolves to nothing (typo, or upstream id
      // rotation) silently yields null uptime → confidence 'low' → the Score is withheld, with no
      // operator signal (the #956/#958 silent-null trap). The multi-id branch already warns on a missed
      // id; mirror it here. Guarded on a non-empty parse so a genuinely empty uptimeData stays quiet.
      if (warnOnMiss && Object.keys(data).length > 0) {
        console.warn(`[parseUptimeData] component id '${componentId}' absent from the page's uptime timelines (${Object.keys(data).length} components present) — uptime will be null; check statusComponentId for upstream id rotation`)
      }
      return result
    }

    // The impact CALENDAR still spans every published day (it renders 30/90-day history), so it is
    // built from the whole array; only the uptime WINDOW is trimmed.
    const weighted = (day: UptimeDayEntry) => {
      const m = day.outages?.m ?? 0
      const p = day.outages?.p ?? 0
      // Atlassian weights — see ./impact-weights.ts (shared with incident-io.ts)
      return MAJOR_WEIGHT * m + MINOR_WEIGHT * p
    }
    for (const day of comp.days) {
      if (!day.date || !day.outages) continue
      const level = classifyWeightedDay(weighted(day), (day.outages.m ?? 0) > 0)
      if (level) result.dailyImpact[day.date] = level
    }

    // Compute uptime%: (1 - weightedOutage / windowSec) × 100
    // Use floor to avoid overstating uptime (e.g. 99.998% should not round to 100%)
    const pctOver = (days: UptimeDayEntry[]) => {
      const valid = days.filter((d) => d.date && d.outages !== undefined)
      if (valid.length === 0) return null
      const sec = valid.reduce((acc, d) => acc + weighted(d), 0)
      return Math.floor((1 - sec / (valid.length * 86400)) * 10000) / 100
    }
    // `days` is chronological (oldest first), so the trailing window is the tail.
    const scored = comp.days.filter((d) => d.date && d.outages !== undefined)
    const trailing = scored.slice(-windowDays)
    result.uptimePercent = pctOver(trailing)
    result.windowDays = trailing.length > 0 ? trailing.length : null
    if (scored.length > trailing.length) {
      result.uptimeReported = comp.ninety ?? pctOver(scored)
      result.uptimeReportedDays = scored.length
    }
    // #1017 — the LAST scored day is USUALLY today's (same "tail = trailing window ending today"
    // assumption `trailing` above relies on for windowDays), but verified rather than assumed: if the
    // provider hasn't published today's bucket yet this cycle, the last entry is yesterday's, and
    // silently mislabeling it as today's would bake a stale figure into the `history:{date}`
    // archive (index.ts `cacheWrite`). `weighted()` is the exact per-day figure already computed for
    // the pct sum, just read off the single most-recent entry instead of summed over the window.
    const latest = scored[scored.length - 1]
    const todayStr = new Date(nowMs).toISOString().split('T')[0]
    if (latest && latest.date === todayStr) result.todayWeightedOutageSec = weighted(latest)
  } catch (err) {
    // The JSON.parse moved out to `extractInlineUptimeData` (#1389), but this is NOT therefore dead: the
    // timelines are upstream JSON of an unpinned shape, and the guards above only check that `days` is
    // an array — `{days: [null]}` passes `Array.isArray` and then dereferences a null element right
    // here. Without the catch, `fetchService`'s outer catch would turn that into a whole-service
    // failure (one bad component blanking the badge and the incident list) instead of one null field.
    console.warn('[parseUptimeData] failed to compute uptime from timelines:', err instanceof Error ? err.message : err)
  }
  return result
}
