// Shared utility functions for AIWatch Worker

import type { BadgeComponentStatus, Incident, PlacementSource, ServiceConfig, ServiceStatus } from './types'
import { isUnreadableStatus } from './status-verdict'

const IMPACT_RANK: Record<string, number> = { critical: 3, major: 2, minor: 1 }

export function worseImpact(a: Incident['impact'], b: Incident['impact']): Incident['impact'] {
  return (IMPACT_RANK[b ?? ''] ?? 0) > (IMPACT_RANK[a ?? ''] ?? 0) ? b : a
}

/** Worst impact among a service's UNRESOLVED incidents, or null if none. */
export function worstUnresolvedImpact(
  incidents: Incident[] | undefined,
): 'critical' | 'major' | 'minor' | null {
  let worst: 'critical' | 'major' | 'minor' | null = null
  let rank = 0
  for (const inc of incidents ?? []) {
    if (inc.status === 'resolved') continue
    const imp = inc.impact
    if (imp !== 'critical' && imp !== 'major' && imp !== 'minor') continue
    const r = IMPACT_RANK[imp]
    if (r > rank) { rank = r; worst = imp }
  }
  return worst
}

/**
 * #733 — does this status snapshot count as UP for the daily uptime counter (ok/total)?
 *
 * `operational` → up; `down` → down. A `degraded` snapshot counts as DOWN only when a
 * **major/critical** unresolved incident backs it. A `degraded` from a minor/partial-scope
 * incident (e.g. OpenAI's FedRAMP "degraded performance", Deepgram's Voice-Agent downstream
 * component) — or from a transient no-incident fetch hiccup — is NOT a real service-wide outage, so it
 * counts as up. #1233 — that includes the `unknown` an unreadable source now publishes: it takes the
 * same path a no-incident `degraded` used to, and counts as up. Not because that is right (the poll
 * observed nothing, so neither answer is), but because the alternative — recording no sample — makes
 * `total === 0` reachable, and `computeMonthlyUptime` publishes that as 0%. See the note in `cacheWrite`
 * (`index.ts`), where the counter is written. This mirrors the official rolling-uptime weighting (minor impact
 * barely dents uptime) and stops a single sticky minor incident from cratering weekly uptime to
 * ~50% while the status page's own uptime reads ~100%. The counter feeds /api/uptime, the weekly
 * Stability Trend, AND the AIWatch Score's uptime component, so all three align with official.
 */
export function countsAsUptimeOk(status: string, incidents: Incident[] | undefined): boolean {
  if (status === 'operational') return true
  if (status === 'down') return false
  // degraded: down for uptime only when a major/critical unresolved incident justifies it
  const worst = worstUnresolvedImpact(incidents)
  return worst !== 'major' && worst !== 'critical'
}

/**
 * The whole minutes a duration is DISPLAYED as. Exported because #1292's same-day comparator orders
 * rows by what the reader sees: a comparator on a different rounding splits two rows that read
 * identically and ties two that do not (both reproduced in review). Mirrored by `displayedMinutes` in
 * `src/utils/incidentSort.js` and `api/_is-down/incident-grouping.ts`.
 */
export function displayedMinutes(ms: number): number {
  return Math.max(1, Math.ceil(ms / 60_000))
}

/** #1390 — is this published incident record self-contradictory, i.e. does it claim to have recovered
 *  BEFORE it started?
 *
 *  Not hypothetical, and not one provider's mistake. incident.io's Atlassian-compat `incidents.json`
 *  sets `created_at` to when the incident was DECLARED, which for a retroactively-filed incident (or a
 *  whole history imported by a status-page migration) is long after the outage it describes. Several
 *  such records were live on the published `/api/status` when this shipped (#1390).
 *
 *  Why it cannot be ignored: `formatDuration` floors a negative interval to `1m` via
 *  `displayedMinutes`, so a 2-hour outage publishes as a one-minute one — and `score.ts` computes MTTR
 *  from exactly that figure, so the Recovery component reads a fabricated near-perfect recovery.
 *
 *  Parsed, never string-compared. These payloads mix fractional-second precision, and WITHIN ONE SECOND
 *  lexical order is wrong in both directions (`…03.123Z` sorts below `…03Z` because `.` < `Z`) — a
 *  false positive on an ordinary pair and a miss on a genuinely backwards one. An unparseable or absent
 *  timestamp is NOT impossible — it is unknown — so this returns false and leaves the record alone. */
export function isTimeOrderImpossible(startedAt: string | undefined, resolvedAt: string | null | undefined): boolean {
  if (!startedAt || !resolvedAt) return false
  const start = Date.parse(startedAt)
  const end = Date.parse(resolvedAt)
  if (!Number.isFinite(start) || !Number.isFinite(end)) return false
  return end < start
}

/** A resolved incident with no end, no duration and no `resolved` update: its duration is unknown, not zero. */
export function isResolvedWithoutEnd(inc: { status: string; resolvedAt?: string | null; duration?: string | null; timeline?: { stage: string }[] }): boolean {
  return inc.status === 'resolved' && !inc.duration && !Number.isFinite(Date.parse(inc.resolvedAt ?? ''))
    && !(inc.timeline ?? []).some((t) => t.stage === 'resolved')
}

/** `isResolvedWithoutEnd` for an archived row, whose duration is `durationMin` (0 when unknown). */
export function isEntryWithoutEnd(e: { finalStatus: string; resolvedAt: string | null; durationMin: number }): boolean {
  return isResolvedWithoutEnd({ status: e.finalStatus, resolvedAt: e.resolvedAt, duration: e.durationMin > 0 ? String(e.durationMin) : null })
}

/** #2219 — the widest span of a record posted already resolved. */
const POSTED_RESOLVED_MAX_SPAN_MS = 1000

export function isZeroLengthResolvedInterval(inc: { startedAt?: string; resolvedAt?: string | null; timeline?: { stage: string }[] }): boolean {
  if (!inc.startedAt || !inc.resolvedAt) return false
  const start = Date.parse(inc.startedAt)
  const end = Date.parse(inc.resolvedAt)
  if (start === end) return true
  return inc.timeline?.[0]?.stage === 'resolved'
    && end > start && end - start < POSTED_RESOLVED_MAX_SPAN_MS
}

/**
 * Equal endpoints state no duration: `formatDuration` only floors the display to `1m`.
 *
 * One step over every parser's output rather than a call inside each: the judgement needs nothing a
 * parser knows and the sources that could disagree cannot produce the shape — BetterStack's
 * `status_history` synthesis skips a row whose `downtime_duration` is 0 or below its floor.
 */
export function markZeroLengthResolvedIncidentsUnknown(incidents: Incident[]): Incident[] {
  let changed = false
  const marked = incidents.map((inc) => {
    if (inc.status !== 'resolved' || inc.startUnknown || !isZeroLengthResolvedInterval(inc)) return inc
    changed = true
    return { ...inc, startUnknown: true, zeroLengthRecord: true, duration: null }
  })
  return changed ? marked : incidents
}

const OFFSET_SUFFIX_RE = /[+-]\d{2}:?\d{2}$/

/**
 * #1602 — an incident timestamp with an explicit UTC offset (`…+08:00`), rewritten as the same
 * instant in `Z` form. Every other string is returned unchanged, so a value that is already `Z`, or
 * not a timestamp at all, keeps its exact text.
 */
export function toUtcIso(value: string): string {
  if (!OFFSET_SUFFIX_RE.test(value)) return value
  const ms = Date.parse(value)
  return Number.isNaN(ms) ? value : new Date(ms).toISOString()
}

/**
 * #1602 — `startedAt`/`resolvedAt` in `Z` form, so the text comparisons and `slice(0, 10)` day reads
 * downstream see the UTC instant rather than a provider-local wall clock. Returns the input array
 * when nothing changed.
 */
export function normalizeIncidentTimes<T extends { startedAt: string; resolvedAt?: string | null }>(incidents: T[]): T[] {
  let changed = false
  const out = incidents.map((inc) => {
    const startedAt = toUtcIso(inc.startedAt)
    const resolvedAt = inc.resolvedAt ? toUtcIso(inc.resolvedAt) : inc.resolvedAt
    if (startedAt === inc.startedAt && resolvedAt === inc.resolvedAt) return inc
    changed = true
    return { ...inc, startedAt, resolvedAt }
  })
  return changed ? out : incidents
}

export function formatDuration(start: Date, end: Date): string {
  const diffMs = end.getTime() - start.getTime()
  const totalMin = displayedMinutes(diffMs)
  const hours = Math.floor(totalMin / 60)
  const minutes = totalMin % 60
  if (hours > 0) return `${hours}h ${minutes}m`
  return `${minutes}m`
}

export function sanitize(s: string, maxLen = 1000): string {
  return s
    .replace(/@(everyone|here)/g, '@\u200b$1')
    .replace(/<@[!&]?\d+>/g, '[mention]')
    .replace(/```/g, '\\`\\`\\`')
    .slice(0, maxLen)
}

// SSRF allow-list for the /api/alert webhook proxy: HTTPS Discord webhook URLs only (#467 \u2014
// Slack moved to native /feed RSS, so the proxy no longer forwards to hooks.slack.com).
//
// Host (#468): `discordapp.com` (legacy host, still issued/saved) exact-match, plus `discord.com`
// and any real `*.discord.com` subdomain (`canary.`/`ptb.` beta clients hand these out), matched by
// DISCORD_HOST. Every name in Discord's zone is controlled by Discord's DNS, so the wildcard is
// safe; the regex requires non-empty labels + an exact `discord.com` suffix, so look-alikes
// (`evildiscord.com`, `discord.com.evil.tld`), the label-less `.discord.com`, and trailing-dot
// FQDNs (`discord.com.`) are all rejected. `URL.hostname` is already lowercased and strips any
// userinfo (`discord.com@evil.tld` \u2192 host `evil.tld`), so authority-confusion bypasses fail here.
//
// Path (#468): a webhook path, optionally version-prefixed \u2014 `/api/webhooks/...` or
// `/api/v{N}/webhooks/...` (some SDKs/tools emit the versioned form).
//
// Extracted as a pure predicate so the boundary is unit-testable (the rest of the proxy is inline
// in the fetch handler). HTTPS-only + the proxy's rate limit are unchanged.
const DISCORD_HOST = /^([a-z0-9-]+\.)*discord\.com$/
export function isAllowedAlertWebhook(webhookUrl: string): boolean {
  let parsed: URL
  try {
    parsed = new URL(webhookUrl)
  } catch {
    return false
  }
  const host = parsed.hostname
  const hostAllowed = host === 'discordapp.com' || DISCORD_HOST.test(host)
  return (
    parsed.protocol === 'https:' &&
    hostAllowed &&
    /^\/api\/(v\d+\/)?webhooks\//.test(parsed.pathname)
  )
}

export interface KVLike {
  get(key: string): Promise<string | null>
  put(key: string, value: string, opts?: { expirationTtl?: number; metadata?: unknown }): Promise<void>
  delete(key: string): Promise<void>
}

/** Safe KV write with error logging. Returns true on success, false on failure. */
export async function kvPut(kv: KVLike | KVNamespace, key: string, value: string, opts?: { expirationTtl?: number; metadata?: unknown }): Promise<boolean> {
  try {
    await kv.put(key, value, opts)
    return true
  } catch (err) {
    console.warn('[kv] write failed:', key, err instanceof Error ? err.message : err)
    return false
  }
}

/** Safe KV delete with error logging. */
export async function kvDel(kv: KVLike | KVNamespace, key: string): Promise<void> {
  try {
    await kv.delete(key)
  } catch (err) {
    console.warn('[kv] delete failed:', key, err instanceof Error ? err.message : err)
  }
}

// ── #1224 — consolidated per-service tracking state ─────────────────────────────────────────────
//
// `trackFetchFailure`/`resetFetchFailure`/`trackComponentMiss`/`resetComponentMiss` sit on the hot
// per-service path (`fetchServiceUntagged`, `services.ts`), reached on every live run — since #1910
// mostly the StatusRefresher's, which a stale `/api/status/cached` read triggers. Cron rarely reaches it
// independently — `cronAlertCheck` only re-runs `fetchAllServices` when the cache is >10min stale — so
// traffic is effectively the primary driver. Previously each of the 45 services read up to 3 separate
// KV keys per invocation (`fetch-fail:{id}`, `fetch-fail:since:{id}`, `component-missing:{id}`) — an
// estimated dominant share of the account's ~1.9M KV reads/day (measured via Cloudflare's GraphQL
// Analytics API at the namespace level, not per call site; #1224's issue body has the derivation).
//
// An isolate-local read cache (an earlier version of this fix) cuts *repeated* reads within a warm
// isolate, but its ceiling still scales with distinct-keys × concurrently-warm-isolates — Cloudflare
// can spread this account's modest traffic (~11-14k requests/day) across many colos, each with its
// own cold isolate, so the achievable reduction is traffic-topology-dependent and not something this
// code can guarantee to land under a target. This design removes the dependency instead of mitigating
// it: ALL services' tracking state lives in ONE aggregate KV value (`TRACKING_STATE_KEY`, mirroring
// how `services:latest` already aggregates all services into one key), read ONCE and written AT MOST
// once per `fetchAllServices` invocation — 1 read + ≤1 write per request, regardless of isolate
// residency or service count. `readTrackingState`/`writeTrackingStateIfChanged` are the only two real
// KV operations; every function below operates purely on the in-memory object passed through them.
//
// The daily crossing-counter (`fetch-fail:daily:{id}:{date}`) stays a SEPARATE, un-consolidated KV
// key — it's written only on the rare threshold-crossing edge (once per failure episode, not once
// per request), so it was never part of the read-volume problem, and folding a per-DATE key into an
// evergreen blob would tangle two different expiry semantics for no benefit.
//
// A lost update under two concurrent writers is possible (isolate A and B each read the blob, each
// mutates its own copy, whichever writes LAST wins) — and unlike the pre-#1224 per-key design, this
// is not merely "narrower blast radius, same risk": a per-key write only ever touched keys IT
// mutated, so two invocations touching different services never interfered. Here the loser's write
// carries whatever it read at its OWN read time — so any service A recorded that B's read predates
// is silently ERASED by B's write, not just left stale. Given `/api/status` runs `fetchAllServices`
// per request and invocations regularly overlap, this is the common case, not an edge case. The
// practical cost stays bounded — a climbing streak is retried on the next overlapping cycle, so the
// visible effect is a delayed escalation — and, since #1232, a `degraded` that was already published
// can be withdrawn to `operational` for the cycles the streak takes to re-climb (the clobbered write
// loses `failSince` with the count). A real behavioral difference from the old design, not just a
// relabeling of the same risk.
export interface ServiceTrackingState {
  failCount?: number
  // ISO timestamp of the last `failCount` write. Mirrors the pre-#1224 `fetch-fail:{id}` key's 30-min
  // `expirationTtl` — see `TRACKING_COUNT_DECAY_MS` below for why this exists. Doubles as the ONLY
  // liveness signal for `failSince`, which otherwise has no expiry of its own — see
  // `TRACKING_ALERT_STALE_MS` and its callers.
  failCountAt?: string
  failSince?: string
  componentMissCount?: number
  // Same role as `failCountAt`, for `componentMissCount` — mirrors the pre-#1224
  // `component-missing:{id}` key's own 30-min `expirationTtl`, and is what `detectComponentMismatches`
  // checks so a miss count frozen by a dead source doesn't re-alert forever either.
  componentMissAt?: string
  // #1389/#957 — the pair that makes "this service STOPPED publishing uptime" detectable.
  //
  // Why a pair and not just the null: an absent value alone cannot tell a REGRESSION from a service
  // that has never published uptime at all, and alerting on those would page forever about a
  // documented, permanent state (#713). `uptimeSeenAt` is the evidence that there was something to
  // lose, and it is OBSERVED rather than configured — so a new service, a source migration, and a
  // provider that starts publishing are all judged correctly with no list to maintain.
  //
  // `uptimeSeenAt` is the last DAY a reading was published (`YYYY-MM-DD`), not a timestamp: the
  // decision only needs "was there recently something to lose", and a full timestamp refreshed every
  // cycle would make the blob differ on every poll (see `trackUptimeReading`).
  uptimeSeenAt?: string
  // When the nulls started — a full ISO timestamp, because the alert threshold is measured in hours.
  uptimeMissingSince?: string
  sourceReadFailure?: StatusSourceReadFailure
  // #1664 — by incident id, for a feed that no longer carries it.
  feedAbsences?: Record<string, FeedAbsence>
}
/** `since`: the first readable cycle without the item. `ended`: it was judged over. */
export interface FeedAbsence { since: string; ended?: true }
export type TrackingStateBlob = Record<string, ServiceTrackingState>

export const STATUS_SOURCE_READ_FAILURE_SOURCES = ['aws-health', 'datadog-config', 'instatus-scrape', 'rss', 'gcloud', 'betterstack', 'rootly-feed', 'aistudio'] as const
const STATUS_SOURCE_READ_FAILURE_PHASES = ['transport', 'http', 'decode', 'shape', 'absent'] as const
type StatusSourceReadFailureSource = typeof STATUS_SOURCE_READ_FAILURE_SOURCES[number]

export type StatusSourceReadFailure = {
  source: StatusSourceReadFailureSource
  phase: typeof STATUS_SOURCE_READ_FAILURE_PHASES[number]
  httpStatus?: number
  errorKind?: 'timeout' | 'network' | 'unknown'
}

const TRACKING_STATE_KEY = 'tracking:state'

/** A stored value that parses as an object but carries the wrong field TYPES (a hand-edited KV
 *  value, a future field rename, `wrangler kv put` typo) must not silently corrupt arithmetic —
 *  `"3" + 1 === "31"` would cross any threshold instantly and never self-heal, since a value that
 *  never gets a numeric write back stays a string forever. Coerces per-entry; an entry that fails
 *  entirely becomes `{}` rather than dropping the whole blob (mirrors `parsePartialResolve`'s
 *  per-record tolerance). */
function sanitizeTrackingState(parsed: Record<string, unknown>): TrackingStateBlob {
  const clean: TrackingStateBlob = {}
  for (const [svcId, value] of Object.entries(parsed)) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue
    const v = value as Record<string, unknown>
    const entry: ServiceTrackingState = {}
    // failCount and failCountAt are written together by trackFetchFailure and cleared together by
    // resetFetchFailure — in normal operation they can never appear separately, so a stored value
    // carrying one without the other is itself evidence of corruption. Reject BOTH rather than keep
    // the numeric half: a `failCount` with no `failCountAt` would read as never-decaying (trusted
    // forever) instead of self-healing on the next write, reintroducing the sticky-count bug this
    // sanitizer exists to prevent. Same reasoning for componentMissCount/componentMissAt.
    if (typeof v.failCount === 'number' && Number.isFinite(v.failCount) && typeof v.failCountAt === 'string') {
      entry.failCount = v.failCount
      entry.failCountAt = v.failCountAt
    }
    if (typeof v.failSince === 'string') entry.failSince = v.failSince
    if (typeof v.componentMissCount === 'number' && Number.isFinite(v.componentMissCount) && typeof v.componentMissAt === 'string') {
      entry.componentMissCount = v.componentMissCount
      entry.componentMissAt = v.componentMissAt
    }
    // #1389 — sanitized independently, unlike the count/timestamp pairs above, because there is no
    // arithmetic here to corrupt: both are plain strings, and `uptimeSeenAt` alone is the steady state
    // of a healthy service. (`trackUptimeReading` never produces `uptimeMissingSince` without
    // `uptimeSeenAt` — every delete path removes both — but a hand-edited KV value can, and
    // `shouldAlertUptimeMissing` reads only the former, so such an entry would alert with an unknown
    // last-reading date rather than be rejected.)
    if (typeof v.uptimeSeenAt === 'string') entry.uptimeSeenAt = v.uptimeSeenAt
    if (typeof v.uptimeMissingSince === 'string') entry.uptimeMissingSince = v.uptimeMissingSince
    if (v.sourceReadFailure && typeof v.sourceReadFailure === 'object' && !Array.isArray(v.sourceReadFailure)) {
      const failure = v.sourceReadFailure as Record<string, unknown>
      if (STATUS_SOURCE_READ_FAILURE_SOURCES.includes(failure.source as StatusSourceReadFailureSource) && (STATUS_SOURCE_READ_FAILURE_PHASES as readonly string[]).includes(String(failure.phase)) &&
        (failure.httpStatus === undefined || (typeof failure.httpStatus === 'number' && Number.isInteger(failure.httpStatus))) &&
        (failure.errorKind === undefined || ['timeout', 'network', 'unknown'].includes(String(failure.errorKind)))) {
        entry.sourceReadFailure = failure as StatusSourceReadFailure
      }
    }
    if (v.feedAbsences && typeof v.feedAbsences === 'object') {
      const absences = Object.entries(v.feedAbsences as Record<string, FeedAbsence | null>).filter(([, a]) => Number.isFinite(Date.parse(a?.since ?? '')))
      if (absences.length > 0) entry.feedAbsences = Object.fromEntries(absences) as Record<string, FeedAbsence>
    }
    if (Object.keys(entry).length > 0) clean[svcId] = entry
  }
  return clean
}

/** Reads the aggregate tracking blob. Fail-open to `{}` on a missing/corrupt/unreadable value — every
 *  service's streak restarts at 0, the same fail-open posture the pre-#1224 per-key reads already had
 *  (a failed `kv.get` there also defaulted to count=0 via `?? '0'`). Since #1232 that also drops
 *  `failSince`, and the blob is written back without it — so a mid-outage read hiccup publishes
 *  `operational` + `sourceUnknown` for the cycles the streak takes to re-climb. It withdraws the
 *  verdict; it does not just delay an escalation.
 *
 *  #1389 — it also drops every `uptimeSeenAt`, and the blob is written back without it. For a service
 *  still publishing, the same cycle re-stamps it. For one whose uptime is GENUINELY gone — the state
 *  this detector exists to catch — it does not: with no `uptimeSeenAt`, `trackUptimeReading` takes its
 *  never-published early return, and no later reading can restore it, because the missing reading IS
 *  the condition. That service becomes permanently unalertable until it publishes again. Same
 *  fail-toward-silence direction as the rest of this function, and not self-healing; the operator-facing
 *  consequence of a corrupt or unreadable `tracking:state` is one detector going quiet, not a wrong
 *  alert. */
export async function readTrackingState(kv: KVLike | undefined): Promise<TrackingStateBlob> {
  if (!kv) return {}
  try {
    const raw = await kv.get(TRACKING_STATE_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? sanitizeTrackingState(parsed) : {}
  } catch (err) {
    console.warn('[kv] tracking state read failed, starting fresh:', err instanceof Error ? err.message : err)
    return {}
  }
}

/** Writes the blob back ONLY if it changed since `before`.
 *
 *  #1389 changed the steady-state cost, which used to be zero on an all-healthy cycle: `uptimeSeenAt`
 *  flips for every uptime-publishing service on the first cycle after each UTC midnight, so a fully
 *  healthy DAY now costs at least one write (plus a small burst from invocations that overlap the
 *  rollover, each reading the pre-rollover blob). A transient one-cycle uptime blank costs two — arm
 *  and clear — where it previously cost none. Both are bounded and day-scaled; the day granularity of
 *  `uptimeSeenAt` is the reason it is not per-poll.
 *
 *  No TTL on the KEY itself: `failCount`/`componentMissCount` decay
 *  in-value against their own `*At` timestamp (see `TRACKING_COUNT_DECAY_MS`), `failSince` is bounded
 *  by the same `*At` field going stale (see `TRACKING_ALERT_STALE_MS`), and an orphaned per-service
 *  entry (a retired/renamed service id) is pruned by the caller before this ever sees it — see
 *  `fetchAllServices`'s `currentIds` filter. */
export async function writeTrackingStateIfChanged(kv: KVLike | undefined, before: TrackingStateBlob, after: TrackingStateBlob): Promise<void> {
  if (!kv) return
  if (JSON.stringify(before) === JSON.stringify(after)) return
  await kvPut(kv, TRACKING_STATE_KEY, JSON.stringify(after))
}

function entryFor(store: TrackingStateBlob, svcId: string): ServiceTrackingState {
  return store[svcId] ?? (store[svcId] = {})
}

/** A service with no state left is dropped from the blob entirely.
 *
 *  #1389 narrowed what that buys: a healthy service still carries `uptimeSeenAt` (a `YYYY-MM-DD`
 *  string), because "this service was publishing uptime yesterday" is only knowable from a record kept
 *  while things were fine. So the blob now holds one small entry per uptime-publishing service instead
 *  of being empty on a quiet day — a bounded, day-granular cost, which is why that field stores a DATE
 *  and not a timestamp. Pruning still governs everything else, and a service that publishes no uptime
 *  and is not failing is still absent entirely. */
function pruneIfEmpty(store: TrackingStateBlob, svcId: string): void {
  const entry = store[svcId]
  if (entry && Object.keys(entry).length === 0) delete store[svcId]
}

export function setFeedAbsences(store: TrackingStateBlob, svcId: string, absences: Record<string, FeedAbsence>): void {
  const entry = entryFor(store, svcId)
  if (Object.keys(absences).length > 0) entry.feedAbsences = absences
  else delete entry.feedAbsences
  pruneIfEmpty(store, svcId)
}

/** Mirrors the pre-#1224 `fetch-fail:{id}`/`component-missing:{id}` KV keys' `expirationTtl: 1800`
 *  (30 min): the old keys stopped being refreshed once their tracker stopped writing (past
 *  threshold, `next <= threshold` goes false), so each expired ~30 min after its crossing write, and
 *  the NEXT failure restarted the climb at 1 — which is what makes `fetch-fail:daily` count distinct
 *  EPISODES (one crossing per ~45-min cycle) instead of one permanent crossing. Losing this silently
 *  would make a day-2+ failure episode invisible to the daily summary (`daily-summary.ts` only lists
 *  a service `if (failCount > 0)`, and a sticky sub-threshold-of-1 sitting at the cap is
 *  indistinguishable from a single blip). */
export const TRACKING_COUNT_DECAY_MS = 1_800_000 // 30 min

/** Has a COUNT (`failCount`/`componentMissCount`) decayed relative to `nowMs`? A MISSING `at` counts
 *  as NOT decayed — trust the stored count as-is. This is deliberately permissive: `failCount` and
 *  `failCountAt` are always written together by `trackFetchFailure` and always cleared together by
 *  `resetFetchFailure` (same for the component-miss pair), and `sanitizeTrackingState` rejects a count
 *  read from KV whose paired timestamp didn't survive — so in normal operation this function is never
 *  actually asked to judge a genuinely orphaned count. Only an unparseable (corrupt) timestamp counts
 *  as decayed. */
function isCountDecayed(at: string | undefined, nowMs: number, maxAgeMs: number): boolean {
  if (at === undefined) return false
  const t = new Date(at).getTime()
  return isNaN(t) || nowMs - t > maxAgeMs
}

/** Is a TIMESTAMP-ONLY signal (no paired count to fall back on) still fresh? Used only for the
 *  alert-liveness gates (`isFailSinceLive`, `detectComponentMismatches`'s miss-count gate) — there, a
 *  MISSING `at` must count as stale (fail toward NOT alerting), the opposite bias from
 *  `isCountDecayed` above: an absent corroborating timestamp is not evidence an alert should fire. */
function isTimestampStale(at: string | undefined, nowMs: number, maxAgeMs: number): boolean {
  if (at === undefined) return true
  const t = new Date(at).getTime()
  return isNaN(t) || nowMs - t > maxAgeMs
}

/**
 * Track consecutive fetch failures per service.
 * Returns true when the service should publish the UNREADABLE verdict (`status: 'unknown'` since
 * #1233 — this used to be `degraded`, and the local `shouldDegrade` variable names at the call sites
 * still carry the old word) — either this call reached the threshold, or an earlier crossing's
 * `failSince` is still live (`isFailSinceLive`).
 * Returns false while still climbing toward the first crossing (treat as operational / no data).
 */
export async function trackFetchFailure(store: TrackingStateBlob, kv: KVLike | undefined, svcId: string, threshold = 3, nowMs = Date.now(), sourceReadFailure?: StatusSourceReadFailure): Promise<boolean> {
  const entry = entryFor(store, svcId)
  // #1232 — the published verdict follows `failSince`, not the decaying count below. The count cannot
  // answer "is this source still unread?": its `failCountAt` stops being refreshed once the count
  // reaches the threshold (`next <= threshold`) while the decay clock keeps running from that frozen
  // stamp, so ~30 min later the count resets to 0 and `next` is 1 again — which published
  // `operational` with `sourceUnknown` still set, in a loop, for a source that never came back
  // (2026-08-14, `status.claude.com`; #1232). The count keeps its exact decay behaviour because a
  // SECOND consumer depends on it — `fetch-fail:daily` counts distinct EPISODES, which is what the
  // TRACKING_COUNT_DECAY_MS comment above protects — so this splits the two consumers rather than
  // retuning one number for both.
  //
  // Read BEFORE the crossing block below sets it, and gated by `isFailSinceLive` — the SAME rule the
  // #500 alert already applies to this field, reused rather than duplicated. A bare
  // `failSince !== undefined` would inherit what that gate exists to exclude: the field has no expiry
  // of its own, and the paths that stop calling `trackFetchFailure`/`resetFetchFailure` altogether (the
  // #689 dead-source and flashduty-feed early returns) leave it frozen, so a single later failure would
  // degrade on strike 1 for the rest of that source's life. During a genuine ongoing outage
  // `failCountAt` is rewritten at least every ~31 min (the decay → `next = 1` write), inside
  // TRACKING_ALERT_STALE_MS.
  //
  // KNOWN RESIDUAL, deliberately not paid for here: `failSince` is shared with the #500 alert, and any
  // crossing arms it — including one reached only by a failing SECONDARY leg (`services.ts`'
  // `parseErrors > 0` sites, whose verdict is discarded). A service whose secondary leg fails every
  // cycle therefore keeps `failSince` armed and `failCountAt` fresh without `resetFetchFailure` ever
  // running, so its next primary failure degrades earlier than the third strike. That errs toward the
  // neutral "we cannot read this source" badge, never toward a green one. #1268 — that cost assessment
  // is now understated, not wrong: `services.ts`' `withUnreadFeedFlag` derives `incidentSourceStale`
  // from this verdict, so an early degrade also blanks uptime, drops the service from rankings, flips
  // the cached is-down page and is stamped into the month-end archive. Still unpaid; re-evaluate here,
  // not at the consumer, if it starts firing. Separating the two consumers
  // needs a second timestamp written on the per-request path, which would cost a `tracking:state` write
  // per request for the whole outage and break #1224's steady-state-zero invariant.
  const stillUnrecovered = isFailSinceLive(entry, nowMs)
  // #1650 — a `failSince` that is not live is a frozen leftover; the episode starting now times its own hour.
  if (!stillUnrecovered) delete entry.failSince
  const decayed = isCountDecayed(entry.failCountAt, nowMs, TRACKING_COUNT_DECAY_MS)
  const count = decayed ? 0 : (entry.failCount ?? 0)
  const next = count + 1
  if (next <= threshold) {
    entry.failCount = next
    entry.failCountAt = new Date(nowMs).toISOString()
    if (sourceReadFailure) entry.sourceReadFailure = sourceReadFailure
    else delete entry.sourceReadFailure
  }
  const shouldDegrade = next >= threshold || stillUnrecovered
  if (next === threshold) {
    // Daily accumulator: counts threshold *crossings* (distinct failure episodes), not polling cycles.
    // Fires only on the rising edge (count going from threshold-1 → threshold) — the TRACKING_COUNT_DECAY_MS
    // comment above is what keeps that true now that the counter lives in a TTL-less blob. Expected scale:
    //   transient: 1–3 crossings/day  (occasional blips that recover quickly)
    //   persistent: 10+ crossings/day (one crossing per ~45-min cycle all day)
    // Deliberately NOT part of the consolidated blob above — rare enough that a direct KV
    // read/write here was never the read-volume problem.
    if (kv) {
      const date = new Date(nowMs).toISOString().split('T')[0]
      const dailyKey = `fetch-fail:daily:${svcId}:${date}`
      const dailyCount = parseInt(await kv.get(dailyKey).catch(() => null) ?? '0', 10) || 0
      await kvPut(kv, dailyKey, String(dailyCount + 1), { expirationTtl: 172800 }) // 48h
    }

    // #500: record the FIRST-failure timestamp for the persistent (1h+) unreadable-source alert.
    // Set only if absent so it survives re-climb cycles — immune to call frequency by construction,
    // since it's a wall-clock timestamp, not a cycle count. resetFetchFailure clears it on recovery.
    // Unlike the pre-#1224 key, `failSince` itself has no expiry — `checkPersistentFetchFailures`
    // (persistent-failure.ts) and, since #1232, the degraded verdict above are what bound its
    // lifetime — both through `isFailSinceLive`, i.e. by requiring `failCountAt` to still be fresh
    // (TRACKING_ALERT_STALE_MS below) before trusting this timestamp at all.
    if (!entry.failSince) entry.failSince = new Date(nowMs).toISOString()
  }
  // A threshold <= 0 (no production call site does this) writes nothing above, so `entryFor` could
  // otherwise leave a bare `{}` behind — a spurious diff against `trackingBefore` that forces a write
  // for a service nothing actually happened to.
  pruneIfEmpty(store, svcId)
  return shouldDegrade
}

/**
 * Reset fetch failure counter on successful fetch. Also clears the #500 persistent
 * first-failure timestamp so a later failure episode times its own fresh hour.
 */
export function resetFetchFailure(store: TrackingStateBlob, svcId: string): void {
  const entry = store[svcId]
  if (!entry) return
  delete entry.failCount
  delete entry.failCountAt
  delete entry.failSince
  delete entry.sourceReadFailure
  pruneIfEmpty(store, svcId)
}

/** Bounds how long a frozen `failSince`/`componentMissCount` may still trigger an alert — and, since
 *  #1232, a published `degraded` — once its
 *  paired `*At` timestamp stops being refreshed — the case a dead/unreachable source produces, since
 *  neither `trackFetchFailure`/`resetFetchFailure` nor `trackComponentMiss`/`resetComponentMiss` is
 *  called again for it (`services.ts`'s #689 dead-source and flashduty-feed early-return paths).
 *  Sized at 2× `TRACKING_COUNT_DECAY_MS`, not 1×: a service that is GENUINELY still failing every
 *  cycle only refreshes its `*At` field on writes at-or-below threshold, so `*At` can legitimately sit
 *  up to ~`TRACKING_COUNT_DECAY_MS` old mid-way through its own decay-and-reclimb cycle — gating on
 *  exactly that window would flicker the #500 alert off during an unbroken outage. The 2x margin
 *  covers one full decay window plus the reclimb back to threshold. */
export const TRACKING_ALERT_STALE_MS = 2 * TRACKING_COUNT_DECAY_MS // 60 min

/** Is `entry`'s `failSince` still corroborated by a recently-refreshed `failCountAt`? Without one it
 *  is a frozen leftover from a path (dead source, feed failure) that stopped calling
 *  `trackFetchFailure` entirely. */
export function isFailSinceLive(entry: ServiceTrackingState | undefined, nowMs: number): boolean {
  if (!entry?.failSince) return false
  return !isTimestampStale(entry.failCountAt, nowMs, TRACKING_ALERT_STALE_MS)
}

/** Threshold for the #500 persistent unreadable-source alert: a source unreadable this long is past
 *  a transient blip. #1391 — it does not establish a structural block; the streak carries no cause. */
export const PERSISTENT_FAILURE_THRESHOLD_MS = 3_600_000 // 1h

/**
 * Pure: has a condition first observed at `sinceIso` persisted for >= `thresholdMs`?
 *
 * Frequency-INDEPENDENT — it keys off a first-observation wall-clock timestamp, not a count of
 * polling cycles. That property is the whole point: `fetchAllServices` runs on every `/api/status`
 * request and StatusRefresher run (#1910), as well as the cron when its snapshot is stale, so a
 * consecutive-cycle counter measures traffic, not duration. Absent/unparseable timestamp → false:
 * it never alerts off a garbage timestamp (the caller is responsible for repairing the record).
 *
 * Two named callers share this: #500 persistent status-page failure and #1179 partial component
 * resolve. Extracted at the second one rather than copied.
 */
export function elapsedAtLeast(
  sinceIso: string | null | undefined,
  nowMs: number,
  thresholdMs: number,
): boolean {
  if (!sinceIso) return false
  const sinceMs = new Date(sinceIso).getTime()
  if (isNaN(sinceMs)) return false
  return nowMs - sinceMs >= thresholdMs
}

/** Pure decision: has the source been continuously unreadable for >= threshold? Frequency-
 *  independent — keys off the first-failure wall-clock timestamp, not a count of polling cycles. */
export function shouldAlertPersistentFailure(
  sinceIso: string | null | undefined,
  nowMs: number,
  thresholdMs: number = PERSISTENT_FAILURE_THRESHOLD_MS,
): boolean {
  return elapsedAtLeast(sinceIso, nowMs, thresholdMs)
}

/** #1391 — what produced the `failSince` streak the #500 alert is about to report. `reasons` is every
 *  reason booked for the service that UTC day, because the record carries no per-reason recency. */
export type PersistentFailureCause = {
  /** Reasons booked for the service today, when the last booking is recent enough to be current. */
  reasons?: string[]
  /** The read failure retained in `tracking:state`. */
  failure?: StatusSourceReadFailure
}

/** #1391 — what the alert adds after its fixed first sentence. Both signals are reported when both
 *  exist: electing one discards a current observation, and neither is a claim about the cause. */
function persistentFailureClause(cause: PersistentFailureCause): string {
  const parts: string[] = []
  if (cause.reasons?.length) parts.push(`Booked today: ${cause.reasons.map((r) => `\`${r}\``).join(', ')}.`)
  if (cause.failure) parts.push(`Observed: ${formatSourceReadFailure(cause.failure)}.`)
  return parts.length > 0 ? parts.join(' ') : 'Check both the configured status-page URL and whether the provider changed status-page vendors.'
}

/** Operator Discord alert body for a persistently unreadable status source (#500/#1391). */
export function formatPersistentFailureAlert(serviceName: string, sinceIso: string, nowMs: number, cause: PersistentFailureCause): string {
  const elapsedH = Math.floor((nowMs - new Date(sinceIso).getTime()) / 3_600_000)
  return `⚠️ **${serviceName}** status source has been unreadable for **${elapsedH}h+**. ${persistentFailureClause(cause)}`
}

function formatSourceReadFailure(failure: StatusSourceReadFailure): string {
  const source = {
    'aws-health': 'AWS Health',
    'datadog-config': 'Datadog config.json',
    'instatus-scrape': 'Instatus scrape',
    rss: 'RSS feed',
    gcloud: 'Google Cloud incidents.json',
    betterstack: 'Better Stack index.json',
    'rootly-feed': 'Rootly scrape feed (KV, pushed by the mistral-reader Worker)',
    aistudio: 'AI Studio status feed (aistudio.google.com/status)',
  }[failure.source]
  if (failure.phase === 'absent') return `${source} absent`
  if (failure.phase === 'transport') return `${source} transport ${failure.errorKind ?? 'unknown'}`
  if (failure.phase === 'http') return `${source} HTTP ${failure.httpStatus ?? 'unknown'}`
  return `${source} response ${failure.phase} failed`
}

/**
 * Track consecutive component ID misses per service.
 * Returns true if miss count has reached the threshold (alert should fire).
 */
export function trackComponentMiss(store: TrackingStateBlob, svcId: string, threshold = 3, nowMs = Date.now()): boolean {
  const entry = entryFor(store, svcId)
  const decayed = isCountDecayed(entry.componentMissAt, nowMs, TRACKING_COUNT_DECAY_MS)
  const count = decayed ? 0 : (entry.componentMissCount ?? 0)
  const next = count + 1
  if (next <= threshold) {
    entry.componentMissCount = next
    entry.componentMissAt = new Date(nowMs).toISOString()
  }
  pruneIfEmpty(store, svcId) // see trackFetchFailure's identical guard — threshold <= 0 only
  return next >= threshold
}

/** #1389 — how long `uptime30d` must be CONTINUOUSLY absent from a service that was publishing it
 *  before the operator is told. Wall-clock, not a cycle count: this tracker runs on every live fetch
 *  (`/api/status`, the #1910 StatusRefresher) as well as on the five-minute cron, so a count would mean something different on a busy
 *  day than on a quiet one.
 *
 *  6h is sized against the known false-positive class, not against detection speed: a single status-page
 *  HTML fetch losing its race blanks `uptime30d` for ONE cycle and self-heals immediately (observed
 *  2026-08-14 — four consecutive re-queries returned the value). 6h is ~72 consecutive failed cron
 *  cycles, which no transient produces, while still surfacing a real shape change the same day. The
 *  2026-09-10 Atlassian rollout would have paged within 6h of its first null instead of being noticed a
 *  day later by a human looking at the dashboard. */
export const UPTIME_MISSING_ALERT_MS = 21_600_000 // 6h

/** #1389 — after this long with no reading at all, a service stops being tracked as "lost its uptime"
 *  and becomes simply a service that does not publish one.
 *
 *  This is the ONLY bound on the alert loop, which is what makes it load-bearing rather than tidy-up:
 *  `uptimeMissingSince` is never cleared except by a real reading, and the sweep re-fires whenever its
 *  7-day dedup key expires — so without this prune a permanently-stopped source is alerted every 7 days
 *  forever. With it the operator gets roughly five (≈6h, then 7/14/21/28 days) and then silence, which
 *  is the right shape for something whose fix is a code change: loud enough not to be missed, bounded
 *  enough not to be muted. */
export const UPTIME_SEEN_RETENTION_MS = 2_592_000_000 // 30d

/**
 * #1389/#957 — record whether this cycle produced an uptime figure, so that a service which STOPS
 * publishing becomes detectable. Called on every fetch, cron and live poll alike, unconditionally.
 *
 * `hasUptime` is the service's final `uptime30d` for this read, before `carryForwardUptime` (#1489), not
 * any one parser's opinion: what matters is whether this run READ a number, whichever of the six sources
 * produced it. That is what makes this catch a vendor
 * migration with the same machinery as a payload shape change, and why it lives here rather than in any
 * single parser.
 *
 * It records only WHEN the number went missing, never why. Whether an absence is worth reporting — in
 * particular whether another alert is already carrying the service — is decided at alert time by
 * `checkUptimeLiveness`. Do not move that judgement back in here; see its header.
 *
 * `uptimeSeenAt` is stored at DAY granularity on purpose. The decision only needs "was there recently
 * something to lose", and a full timestamp refreshed every cycle would make the tracking blob differ on
 * every single poll — `writeTrackingStateIfChanged` would then write it to KV on every `/api/status`
 * request rather than once a day.
 */
export function trackUptimeReading(store: TrackingStateBlob, svcId: string, hasUptime: boolean, nowMs: number = Date.now()): void {
  const today = new Date(nowMs).toISOString().split('T')[0]
  if (hasUptime) {
    const entry = entryFor(store, svcId)
    if (entry.uptimeSeenAt !== today) entry.uptimeSeenAt = today
    delete entry.uptimeMissingSince
    pruneIfEmpty(store, svcId)
    return
  }
  const entry = store[svcId]
  // Never seen publishing → nothing was lost. This is the whole reason a service that simply does not
  // publish uptime is silent here, with no allowlist to maintain — and why that set is never named in
  // this file: it is an external, rotating fact, and a written copy of it goes stale the day a provider
  // starts or stops publishing.
  if (!entry?.uptimeSeenAt) return
  const seenMs = new Date(entry.uptimeSeenAt).getTime()
  if (isNaN(seenMs) || nowMs - seenMs > UPTIME_SEEN_RETENTION_MS) {
    delete entry.uptimeSeenAt
    delete entry.uptimeMissingSince
    pruneIfEmpty(store, svcId)
    return
  }
  // Set once, on the leading edge — this is a "since", so re-stamping it every cycle would reset the
  // clock the alert reads and the threshold could never be crossed.
  if (!entry.uptimeMissingSince) entry.uptimeMissingSince = new Date(nowMs).toISOString()
}

/** #1389 — pure decision: has this service's uptime been missing long enough to tell the operator? */
export function shouldAlertUptimeMissing(
  entry: ServiceTrackingState,
  nowMs: number,
  thresholdMs: number = UPTIME_MISSING_ALERT_MS,
): boolean {
  return elapsedAtLeast(entry.uptimeMissingSince, nowMs, thresholdMs)
}

/** #1389 — operator Discord alert body for a service that stopped publishing uptime.
 *
 *  `missingSinceIso` is a parameter rather than read off the entry, mirroring `formatPersistentFailureAlert`:
 *  the caller has already established it is set (that is what `shouldAlertUptimeMissing` decides), and
 *  passing it makes the precondition a type instead of a non-null assertion that a second caller could
 *  violate into a `NaN h+` operator alert.
 *
 *  WHAT is missing, since when, and where to look. Nothing about why it is missing or what it cost the
 *  Score — four review rounds each found the added clause false (the source's readability is not
 *  established here, and an unprobed service's Score is WITHHELD rather than rescaled, `score.ts`), so
 *  the clause is gone and a test pins its absence rather than its wording. */
export function formatUptimeMissingAlert(serviceName: string, missingSinceIso: string, lastSeenDay: string | undefined, statusUrl: string, nowMs: number): string {
  const elapsedH = Math.floor((nowMs - new Date(missingSinceIso).getTime()) / 3_600_000)
  return `📉 **${serviceName}** has published no uptime figure for **${elapsedH}h+** (last reading ${lastSeenDay ?? 'unknown'}). ` +
    `Check the status page — moved, payload shape changed, or component id rotated: ${statusUrl}`
}

/**
 * Reset component miss counter on successful component lookup.
 */
export function resetComponentMiss(store: TrackingStateBlob, svcId: string): void {
  const entry = store[svcId]
  if (!entry) return
  delete entry.componentMissCount
  delete entry.componentMissAt
  pruneIfEmpty(store, svcId)
}

/**
 * Detect component ID mismatches that need alerting.
 * Returns list of services that have reached the miss threshold and haven't been alerted yet.
 * Reads the consolidated tracking blob directly (ground truth, #1224) plus the separate per-service
 * alert-dedup key (`alerted:component-missing:{id}`, unaffected by the consolidation) — this runs
 * once per cron cycle, not per service per invocation, so a fresh `readTrackingState` call here costs
 * one extra KV read per cron cycle, not per service. A miss count whose `componentMissAt` has gone
 * stale (TRACKING_ALERT_STALE_MS — the dead-source path stops calling trackComponentMiss/
 * resetComponentMiss entirely, so nothing else would ever clear it) is treated as 0, the same
 * liveness gate `checkPersistentFetchFailures` applies to `failSince`.
 */
export async function detectComponentMismatches(
  services: { id: string; name: string; statusComponentId: string }[],
  kv: KVLike,
  threshold = 3,
  nowMs = Date.now(),
): Promise<{ id: string; name: string; statusComponentId: string; missCount: number; alertKey: string }[]> {
  const store = await readTrackingState(kv)
  const results: { id: string; name: string; statusComponentId: string; missCount: number; alertKey: string }[] = []
  for (const svc of services) {
    const entry = store[svc.id]
    const missCount = isTimestampStale(entry?.componentMissAt, nowMs, TRACKING_ALERT_STALE_MS) ? 0 : (entry?.componentMissCount ?? 0)
    if (missCount < threshold) continue
    const alertKey = `alerted:component-missing:${svc.id}`
    const alreadyAlerted = await kv.get(alertKey).catch(() => null)
    if (alreadyAlerted) continue
    results.push({ ...svc, missCount, alertKey })
  }
  return results
}

// ── Partial component resolve (#1179, extended #957) ────────────────────────────────────────────
//
// Two independent checks feed this one mechanism (see `PartialResolveEntry`'s `scope` field): the
// original `statusComponentIds`/`breakdownComponents` badge check (#1179), and the
// `computeIncidentIoUptime` uptime check (#957). Neither is visible to the
// #135 alert, which watches the primary `statusComponentId` only. Rationale, and why this is not an
// extension of #135: docs/reference/discord-alert-paths.md.
//
// The record is REFRESHED while the drift is live and EXPIRES on its own; nothing deletes it. A
// design that cleared on the first clean cycle could not fire on a flapping `components.json` at
// all, because every clean poll reset a clock the previous partial poll had just started.

export const PARTIAL_RESOLVE_THRESHOLD_MS = 6 * 3_600_000
/** Minimum gap between refresh writes for one service, so a drift does not write on every poll. A
 *  cycle in which every id resolves neither reads nor writes. */
export const PARTIAL_RESOLVE_REFRESH_MS = 10 * 60_000
/** A record not refreshed for this long is not evidence of a live drift and must not page. Above the
 *  worst-case gap between two `fetchAllServices` runs — the cron re-fetches on a >10min-stale
 *  snapshot, so ~15min — with room for a missed cycle. */
export const PARTIAL_RESOLVE_STALE_MS = 40 * 60_000
/**
 * Expiry is what retires a record once reports stop. It is ALSO the longest gap between two reports
 * that still counts as one condition: further apart than this and the record expires between them,
 * so `since` restarts. Both directions bite, which is why it sits just above
 * PARTIAL_RESOLVE_THRESHOLD_MS rather than far above it — below, a real-but-sparse drift could never
 * reach the threshold at any duration; well above, two isolated blips hours apart merge into one
 * reported span.
 */
export const PARTIAL_RESOLVE_TTL_S = 7 * 3600

/**
 * `history:<date>` retention (#988). Three consumers in `index.ts`, which must not drift apart: the
 * `expirationTtl` on the write, the `expiredDaysInMonth` bound the archive rebuild reads (#1260), and
 * the `?days=` clamp on /api/uptime.
 *
 * Lives outside `index.ts` for a runtime reason, not a stylistic one — a value export from the entry
 * module stops `wrangler dev` starting. The rule and its history are on
 * `worker/src/__tests__/entrypoint-exports.test.ts` (#1264), which guards it (#416 first hit it and
 * `edge-fallback-alert-keys.ts` carries the original note).
 */
export const HISTORY_RETENTION_DAYS = 90

/**
 * `since` — when the service was FIRST seen resolving incompletely, preserved across every refresh.
 * `updatedAt` — the most recent cycle that observed it, which is what makes "still happening"
 * decidable. `missing` — the union of every id seen unresolved since `since` (a union, not the
 * latest snapshot, so a page rotating which ids it serves does not rewrite the record every poll).
 * `viaSummary` — whether the resolve was EVER observed falling back to `summary.json` on a service
 * that configures a `componentsUrl`, i.e. a recorded #1175 revert rather than a guess from config.
 * Monotone within a record's life for the same reason `missing` is.
 *
 * `scope` (#957) — which SYMPTOM this drift produces, so `formatPartialResolveAlert` can describe the
 * right one: `'badge'` for the `statusComponentIds`/`breakdownComponents` check (#1179's original
 * case, drives `resolveSvcStatus`'s worst-of badge), `'uptime'` for the `computeIncidentIoUptime`
 * check (#957, affects everything that function returns — not only the displayed uptime figure —
 * never the badge). Held stable on refresh so a config change mid-record does not retroactively
 * relabel an in-flight drift.
 * Absent on a record written before this field existed → `parsePartialResolve` defaults it to
 * `'badge'`, the only scope that existed then.
 */
export type PartialResolveEntry = { since: string; updatedAt: string; missing: string[]; viaSummary: boolean; scope: 'badge' | 'uptime' }

const partialResolveKey = (svcId: string, scope: 'badge' | 'uptime' = 'badge') =>
  scope === 'uptime' ? `component-partial:${svcId}:uptime` : `component-partial:${svcId}`

/**
 * Pure: parse a stored record. Returns null on absent/corrupt/wrong-shape/empty-`missing`, and on a
 * `since` or `updatedAt` that is not a parseable date — that last one matters: `elapsedAtLeast`
 * would answer false on a bad timestamp forever while the refresh throttle declined to rewrite it,
 * so one bad value would make the service permanently unalertable. Null makes the next partial cycle
 * write a fresh record instead, so the record self-heals.
 *
 * Every rejection warns. Silently dropping a record is the failure mode this mechanism exists to
 * remove, so it must not be reintroduced in the mechanism's own parser.
 */
export function parsePartialResolve(raw: string | null, svcId?: string): PartialResolveEntry | null {
  if (!raw) return null
  const reject = (why: string): null => {
    console.warn(`[partial-resolve] discarding ${svcId ?? 'unknown'}'s component-partial record (${why}) — the ${PARTIAL_RESOLVE_THRESHOLD_MS / 3_600_000}h clock restarts: ${raw.slice(0, 120)}`)
    return null
  }
  let parsed: Partial<PartialResolveEntry>
  try {
    parsed = JSON.parse(raw) as Partial<PartialResolveEntry>
  } catch {
    return reject('unparseable JSON')
  }
  if (typeof parsed?.since !== 'string' || !Array.isArray(parsed.missing)) return reject('wrong shape')
  // `updatedAt` defaults to `since` so a record written before this field existed still reads.
  const updatedAt = typeof parsed.updatedAt === 'string' ? parsed.updatedAt : parsed.since
  if (!Number.isFinite(new Date(parsed.since).getTime())) return reject('unparseable `since`')
  if (!Number.isFinite(new Date(updatedAt).getTime())) return reject('unparseable `updatedAt`')
  const missing = parsed.missing.filter((id): id is string => typeof id === 'string')
  if (missing.length === 0) return reject('no usable missing ids')
  if (missing.length !== parsed.missing.length) {
    console.warn(`[partial-resolve] ${svcId ?? 'unknown'}'s record carried ${parsed.missing.length - missing.length} non-string id(s); they were dropped rather than rendered into an alert`)
  }
  // #957 — absent on a record written before `scope` existed, and 'badge' was the only scope then.
  const scope = parsed.scope === 'uptime' ? 'uptime' : 'badge'
  return { since: parsed.since, updatedAt, missing, viaSummary: parsed.viaSummary === true, scope }
}

/** Pure: is every id in `next` already in `prev`? When true the stored union needs no growth. */
export function coversIdSet(prev: string[], next: string[]): boolean {
  const have = new Set(prev)
  return next.every((id) => have.has(id))
}

/** Pure: the stored union plus anything newly unresolved, in a stable (sorted) order. */
export function unionIds(prev: string[], next: string[]): string[] {
  return [...new Set([...prev, ...next])].sort()
}

/**
 * Pure: given the stored record (or null) and this cycle's observation, the record to write — or
 * `null` for "nothing to write this cycle". Split out from the KV plumbing so the write-bound rule,
 * which is the whole reason this mechanism is affordable, is directly testable.
 *
 * Writes on: a first sighting, a newly-unresolved id, a first observed `summary.json` fallback, or
 * the refresh throttle elapsing. `since` and the monotone `missing`/`viaSummary` all survive; only
 * `updatedAt` moves. (The throttle is evaluated against the `updatedAt` this cycle READ, so
 * concurrent readers of a not-yet-visible write can each refresh once — it bounds the cadence, not
 * the exact count.)
 */
export function nextPartialResolveEntry(
  prev: PartialResolveEntry | null,
  missing: string[],
  viaSummary: boolean,
  nowMs: number,
  scope: 'badge' | 'uptime' = 'badge',
): PartialResolveEntry | null {
  const nowIso = new Date(nowMs).toISOString()
  if (!prev) return { since: nowIso, updatedAt: nowIso, missing: [...missing].sort(), viaSummary, scope }
  const grewMissing = !coversIdSet(prev.missing, missing)
  const grewViaSummary = viaSummary && !prev.viaSummary
  const dueForRefresh = elapsedAtLeast(prev.updatedAt, nowMs, PARTIAL_RESOLVE_REFRESH_MS)
  if (!grewMissing && !grewViaSummary && !dueForRefresh) return null
  return {
    since: prev.since,
    updatedAt: nowIso,
    missing: unionIds(prev.missing, missing),
    viaSummary: prev.viaSummary || viaSummary,
    // #957 — held from `prev`, not re-derived, so a config change mid-record cannot retroactively
    // relabel an in-flight drift (see PartialResolveEntry's docblock).
    scope: prev.scope,
  }
}

/**
 * Record that this cycle resolved a service incompletely — its badge or its uptime, per `scope`
 * (`PartialResolveEntry`'s docblock).
 *
 * Call ONLY on a genuine partial resolve. There is deliberately no "clear" call: a clean cycle does
 * nothing at all (no read, no write, so the steady state is free), and the record retires by TTL
 * once refreshes stop. Clearing eagerly is what made an earlier revision of this unable to fire on a
 * flapping `components.json`.
 *
 * Fails CLOSED on a KV read fault. Treating a rejected `get` as "no record" would rewrite `since` to
 * now on every failing cycle — the clock could never mature, the alert would never fire, and the
 * write bound would be lost. Same posture as the #992 detector's `component-seen` read.
 */
export async function trackPartialResolve(
  kv: KVLike | undefined,
  svcId: string,
  missing: string[],
  nowMs: number,
  viaSummary = false,
  scope: 'badge' | 'uptime' = 'badge',
): Promise<void> {
  if (!kv || missing.length === 0) return
  const key = partialResolveKey(svcId, scope)
  let readFailed = false
  const raw = await kv.get(key).catch((err) => {
    readFailed = true
    console.warn(`[partial-resolve] KV read failed for ${svcId} — skipping this cycle, clock NOT restarted:`, err instanceof Error ? err.message : err)
    return null
  })
  if (readFailed) return
  const entry = nextPartialResolveEntry(parsePartialResolve(raw, svcId), missing, viaSummary, nowMs, scope)
  if (!entry) return
  const wrote = await kvPut(kv, key, JSON.stringify(entry), { expirationTtl: PARTIAL_RESOLVE_TTL_S })
  if (!wrote) {
    console.error(`[partial-resolve] could not record ${svcId}'s partial resolve — the ${PARTIAL_RESOLVE_THRESHOLD_MS / 3_600_000}h alert clock did not start or advance (missing: ${missing.join(', ')})`)
  }
}

/**
 * Which services have been resolving incompletely for >= the threshold and are STILL doing so, with
 * no live alert dedup. Mirrors `detectComponentMismatches`' shape (the cron sends + writes `alertKey`).
 *
 * The two reads take deliberately opposite postures. A fault on the RECORD read is reported and
 * skips the service — treating it as "no drift" would silently disarm the alert this whole mechanism
 * is. A fault on the DEDUP read is fail-open: it re-pages rather than dropping the page, so it is
 * also reported, since a read that keeps faulting re-pages every cron tick.
 */
export async function detectPartialResolves(
  services: { id: string; name: string; scope: 'badge' | 'uptime'; field: 'statusComponentIds' | 'incidentIoComponentId' }[],
  kv: KVLike,
  nowMs: number,
  thresholdMs = PARTIAL_RESOLVE_THRESHOLD_MS,
): Promise<{ id: string; name: string; since: string; missing: string[]; viaSummary: boolean; scope: 'badge' | 'uptime'; field: 'statusComponentIds' | 'incidentIoComponentId'; alertKey: string }[]> {
  const results: { id: string; name: string; since: string; missing: string[]; viaSummary: boolean; scope: 'badge' | 'uptime'; field: 'statusComponentIds' | 'incidentIoComponentId'; alertKey: string }[] = []
  for (const svc of services) {
    const { scope, field } = svc
    // The `.catch` is load-bearing twice over: it stops one faulting key from rejecting the whole
    // cron pass (this runs at the top level of `cronAlertCheck`, ahead of the #992 detector), and it
    // reports the fault, which a bare `?? null` would not. Returning null then skips the service via
    // the `!entry` guard below — no separate flag, which would be a branch no mutation can reach.
    const raw = await kv.get(partialResolveKey(svc.id, scope)).catch((err) => {
      console.error(`[partial-resolve] KV read failed for ${svc.id} — cannot tell a drift record from none, so it is UNCHECKED this cycle:`, err instanceof Error ? err.message : err)
      return null
    })
    const entry = parsePartialResolve(raw, svc.id)
    if (!entry) continue
    if (!elapsedAtLeast(entry.since, nowMs, thresholdMs)) continue
    // Still live? A record whose last observation is old means the drift stopped (or polling did);
    // TTL will retire it shortly, and until then it must not page.
    if (elapsedAtLeast(entry.updatedAt, nowMs, PARTIAL_RESOLVE_STALE_MS)) continue
    const alertKey = scope === 'uptime' ? `alerted:component-partial:${svc.id}:uptime` : `alerted:component-partial:${svc.id}`
    const alreadyAlerted = await kv.get(alertKey).catch((err) => {
      console.warn(`[partial-resolve] dedup read failed for ${svc.id} — paging again rather than dropping it; a repeating fault here re-pages every cron tick:`, err instanceof Error ? err.message : err)
      return null
    })
    if (alreadyAlerted) continue
    results.push({ id: svc.id, name: svc.name, since: entry.since, missing: entry.missing, viaSummary: entry.viaSummary, scope: entry.scope, field, alertKey })
  }
  return results
}

/**
 * Operator Discord body for a persistent partial resolve (#1179, extended #957).
 *
 * Every claim is scoped to the window, because the record is a union over it: `missing` lists every
 * id seen unresolved since `since`, so some may be resolving again right now — the body says so
 * rather than asserting a present-tense blind spot for all of them, which would invite the operator
 * to delete a healthy id from the config.
 *
 * `scope` picks which SYMPTOM the body names: `'badge'` when the drift was found via
 * `breakdownComponents` (drives `resolveSvcStatus`'s worst-of), `'uptime'` when found via
 * `computeIncidentIoUptime`'s own resolution (affects everything that function returns, never the
 * badge). Getting this wrong is not
 * cosmetic — #957's own review round 1 caught exactly that: turbopuffer/fireworks have no badge id list
 * at all, so a body claiming "resolving its badge from an incomplete component list" / naming
 * `statusComponentIds` would send the operator to grep a field that does not exist in their config.
 *
 * The `viaSummary` line is likewise a window claim, gated on the OBSERVATION recorded at resolve
 * time rather than on the presence of a `componentsUrl` in config: a provider deleting one id from a
 * perfectly readable `components.json` produces the same missing set, and sending the operator to
 * debug a working fetch would be the wrong root cause. It is a `'badge'`-only concern (the #1175
 * revert it names is about `resolveSvcStatus`'s own summary.json fallback) — irrelevant, and never
 * rendered, for a `'uptime'`-scoped record.
 */
export function formatPartialResolveAlert(
  serviceName: string,
  missing: string[],
  sinceIso: string,
  nowMs: number,
  viaSummary: boolean,
  scope: 'badge' | 'uptime',
  field: 'statusComponentIds' | 'incidentIoComponentId',
): string {
  const elapsedH = Math.floor((nowMs - new Date(sinceIso).getTime()) / 3_600_000)
  const idList = missing.map((id) => `\`${id}\``).join(', ')
  if (scope === 'uptime') {
    return `⚠️ **${serviceName}** has been computing UPTIME from an INCOMPLETE component list since **${elapsedH}h+** ago.\n\n\`${field}\` seen unresolved in that window (some may resolve again intermittently): ${idList}\n\nWhile an id is unresolved, uptime is a worst-of over the ones that still are — a degraded or down component among the missing ones is invisible to the reported percentage, which can then look healthier than reality.\n\n**Action**: check the provider's component list and reconcile \`worker/src/services.ts\`.`
  }
  const cause = viaSummary
    ? `\n\nAt least once in that window it resolved off \`summary.json\` despite configuring a \`componentsUrl\` — check whether that read is failing, which would mean the #1175 fix has reverted.`
    : ''
  return `⚠️ **${serviceName}** has been resolving its badge from an INCOMPLETE component list since **${elapsedH}h+** ago.\n\n\`statusComponentIds\` seen unresolved in that window (some may resolve again intermittently): ${idList}\n\nWhile an id is unresolved the badge is a worst-of over the others, so an outage on it reads as operational.${cause}\n\n**Action**: check the provider's component list and reconcile \`worker/src/services.ts\`.`
}

/**
 * #992 — new-status-page-component change detection (the inverse of the #135 component-MISS alert:
 * that fires when a CONFIGURED id disappears; this fires when an UNSEEN id appears). Pure so it is
 * fully unit-testable; the cron does the KV read/write + Discord around it.
 *
 * Given a page's CURRENT components and `seen` (every component id ever recorded for this page; `null`
 * = first-ever sight), return the components that are genuinely NEW (id never seen) plus the next
 * `seen` set to persist. Semantics:
 *   - **bootstrap** (`seen === null`): record the current ids but flag NOTHING new — we only alert on
 *     components that appear AFTER we start watching a page, never on the initial snapshot (which would
 *     otherwise dump every existing component of a rich shared page like status.openai.com as "new").
 *   - `seen` UNIONS current ids (never shrinks), so a component removed then re-added does not re-alert,
 *     and a component we already alerted on stays suppressed forever (one alert per component, ever).
 * Provider component renames keep the Atlassian UUID → no false alert; a genuine id swap reads as new.
 */
export function diffPageComponents(
  current: Array<{ id: string; name: string }>,
  seen: string[] | null,
): { newComponents: Array<{ id: string; name: string }>; nextSeen: string[]; bootstrap: boolean } {
  const currentIds = current.map((c) => c.id)
  if (seen === null) {
    return { newComponents: [], nextSeen: [...new Set(currentIds)], bootstrap: true }
  }
  const seenSet = new Set(seen)
  const newComponents = current.filter((c) => !seenSet.has(c.id))
  const nextSeen = [...new Set([...seen, ...currentIds])]
  return { newComponents, nextSeen, bootstrap: false }
}

/**
 * #1125 — split the components `diffPageComponents` reports as never-before-seen into the ones worth an
 * operator's attention and the ones AIWatch already reads (`TRACKED_COMPONENT_IDS`).
 *
 * The alert's whole ask is "decide whether to track it", so an already-tracked id is not a quieter
 * alert — it is a question with no answer, and it is what fired on `Images` (2026-07-22) and `Sora`
 * (2026-07-27). Kept out of `diffPageComponents` on purpose: `seen` must still union EVERY current id
 * (that is what makes the alert once-per-component-ever), so this splits what we SAY, not what we
 * record. Consequently an id that is untracked today and tracked tomorrow does not re-alert.
 *
 * Returns both halves because the cron needs both: `alertable` decides whether to send, `absorbed` is
 * the only record that a suppression happened at all.
 */
export function partitionFirstSeen<T extends { id: string }>(
  newComponents: T[],
  trackedIds: ReadonlySet<string>,
): { alertable: T[]; absorbed: T[] } {
  const alertable: T[] = []
  const absorbed: T[] = []
  for (const c of newComponents) (trackedIds.has(c.id) ? absorbed : alertable).push(c)
  return { alertable, absorbed }
}

/**
 * #992 — operator Discord body for a page that gained ≥1 new component. `pageServices` are the AIWatch
 * service names monitoring the page (context: which service's config to update).
 */
export type NewComponentPlacement =
  | { kind: 'row'; source?: PlacementSource }
  | { kind: 'group'; name: string; source?: PlacementSource }
  | { kind: 'not-shown' }
  | { kind: 'unread' }

export type NewComponentAlertItem = {
  id: string
  name: string
  placement?: NewComponentPlacement
}

export function placeNewComponents<T extends { id: string; name: string }>(
  components: T[],
  pageServices: Array<Pick<ServiceConfig, 'id' | 'displayAllComponents'>>,
  statuses: Array<Pick<ServiceStatus, 'id' | 'components'>>,
): Array<T & { placement?: NewComponentPlacement }> {
  if (!pageServices.some((s) => s.displayAllComponents)) return components
  const breakdown = statuses.filter((s) => pageServices.some((p) => p.id === s.id)).flatMap((s) => s.components ?? [])
  if (breakdown.length === 0) return components.map((component) => ({ ...component, placement: { kind: 'unread' } }))
  return components.map((component) => {
    const shown = breakdown.find((c) => c.id === component.id)
    const placement: NewComponentPlacement = !shown
      ? { kind: 'not-shown' }
      : shown.group
        ? { kind: 'group', name: shown.group, source: shown.placementSource }
        : { kind: 'row', source: shown.placementSource }
    return { ...component, placement }
  })
}

const PLACEMENT_ORIGIN: Record<PlacementSource, string> = {
  'page-structure': 'page structure',
  'models-fallback': 'Models fallback',
  configured: 'AIWatch config',
}

export function formatNewComponentAlert(
  pageServices: string[],
  newComponents: NewComponentAlertItem[],
): string {
  const placementText = (placement: NewComponentPlacement) => {
    if (placement.kind === 'not-shown') return 'not shown in the breakdown'
    if (placement.kind === 'unread') return 'no breakdown this cycle'
    const where = placement.kind === 'row' ? 'individual row' : `${placement.name} group`
    return `${where} (${placement.source ? PLACEMENT_ORIGIN[placement.source] : 'not in the page structure'})`
  }
  const list = newComponents.map((c) => `• \`${c.name}\` (\`${c.id}\`)${c.placement ? ` — ${placementText(c.placement)}` : ''}`).join('\n')
  const who = pageServices.length > 0 ? pageServices.join(', ') : '(no AIWatch service)'
  const header = `Status page for **${who}** added ${newComponents.length} new component${newComponents.length === 1 ? '' : 's'}:\n${list}`
  const placements = newComponents.flatMap((c) => (c.placement ? [c.placement] : []))
  if (placements.length === 0) {
    return `${header}\n\n**Action**: decide whether to track it. To include, add the id to \`statusComponentIds\`/\`displayComponentIds\` for the relevant service in \`worker/src/services.ts\`; otherwise ignore (this fires once per component, ever).`
  }
  const shown = placements.filter((p) => p.kind !== 'not-shown')
  const actions: string[] = []
  if (shown.some((p) => p.kind !== 'unread' && p.source === 'models-fallback')) actions.push('Confirm it is a model. If not, add it to `componentSurfaces` (or `componentDenylist`).')
  if (shown.some((p) => p.kind === 'unread' || !p.source)) actions.push('Check its placement on the status page — AIWatch did not read it from the page this cycle.')
  return `${header}\n\n**Action**: ${actions.length > 0 ? actions.join(' ') : 'no display action.'}`
}

/** Parse a stored `{ snapshots: [...] }` rolling window (#1256).
 *
 * `null` = the value is present but unusable; the caller MUST skip its write, which replaces the
 * whole value. `[]` = the key is absent, so bootstrapping is safe.
 *
 * Elements are validated too, not just the container: the pre-#1256 code re-persisted junk it
 * could not use, and every reader dereferences `.data`. */
export function parseSnapshotWindow<T>(raw: string | null): T[] | null {
  if (raw === null) return []
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  const snapshots = (parsed as { snapshots?: unknown } | null)?.snapshots
  // An object without a `snapshots` array is malformed, not empty — the writer only ever emits
  // `{ snapshots: [...] }`, so `?? []` here would silently reset the window.
  if (!Array.isArray(snapshots)) return null
  const wellFormed = snapshots.every((s) => {
    const e = s as { t?: unknown; data?: unknown } | null
    return typeof e?.t === 'string' && typeof e.data === 'object' && e.data !== null
  })
  return wellFormed ? (snapshots as T[]) : null
}

/** Check if cached data is stale (strictly older than threshold, or missing cachedAt).
 *
 *  Also returns the snapshot's `upstreamFeeds` (#1072). This function is the cron's ONLY parser of the
 *  snapshot shape, and the cron's #488 alert-edge refresh REWRITES that snapshot — so without the feeds
 *  here, a fresh-cache cron (which never live-fetches) would have nothing to write back and would erase
 *  the feeds from KV on the very write that fires when an incident starts. Reading them out alongside
 *  `services` keeps the read and the write symmetric in the one place that parses the shape.
 *
 *  `[]` when absent — a snapshot written by a pre-#1072 worker (manual, batched deploys) legitimately
 *  has no such key, and an empty feed list is also the normal healthy state, so the two are correctly
 *  indistinguishable to every consumer: both mean "claim no upstream". */
export function isCacheStale(raw: string | null, thresholdMs: number, now = Date.now()): { stale: boolean; services: unknown[]; upstreamFeeds: unknown[] } {
  if (!raw) return { stale: true, services: [], upstreamFeeds: [] }
  try {
    const parsed = JSON.parse(raw)
    const services = Array.isArray(parsed) ? parsed : parsed?.services
    // A bare-array snapshot (the legacy shape the line above still tolerates) has no room for feeds.
    const upstreamFeeds = (!Array.isArray(parsed) && Array.isArray(parsed?.upstreamFeeds)) ? parsed.upstreamFeeds : []
    if (!Array.isArray(services) || services.length === 0) return { stale: true, services: [], upstreamFeeds: [] }
    const cachedAt = parsed?.cachedAt ? new Date(parsed.cachedAt).getTime() : 0
    return { stale: now - cachedAt > thresholdMs, services, upstreamFeeds }
  } catch {
    return { stale: true, services: [], upstreamFeeds: [] }
  }
}

/**
 * Append a status/event hint to a public is-X-down share URL (#539). Social platforms
 * (Slack/Discord/KakaoTalk) cache the OG unfurl by PAGE URL, so a static `is-X-down` link shows a
 * stale card after a status flip (e.g. recovery still shows the cached outage card). Giving the
 * outage vs recovery share links DISTINCT URLs (`?e=degraded` vs `?e=resolved`) makes each a fresh
 * URL → fresh unfurl. The canonical page URL stays clean (this is only on shared message links);
 * the is-down Edge ignores unknown query params. Already-posted messages can't be fixed (external
 * cache) — this only affects future messages.
 */
export function appendStatusHint(url: string, hint: string): string {
  const sep = url.includes('?') ? '&' : '?'
  return `${url}${sep}e=${encodeURIComponent(hint)}`
}

// #548/#936 — UTM tags for the links WE emit, so GA4 (and the #842-B outage-audience classifier)
// attribute consent-free, channel-specific inflow instead of collapsing it to (direct). The X tweet
// path carries its own `X_UTM` in alerts.ts; this covers RSS feed items + Reddit (#548) AND the three
// #936 leaks: the Discord alert "View on AIWatch" link, and statusline OSC-8 links. `campaign=outage`
// groups the outage-driven share/alert channels under one campaign; the always-on statusline nav link
// carries no outage campaign (it's not incident-scoped). The Chrome extension tags its own links in
// plain JS (extension/config.js) — it can't import worker code.
type UtmSource = 'rss' | 'reddit' | 'bsky' | 'hn' | 'discord' | 'statusline' | 'slack'
const UTM_CONFIG: Record<UtmSource, { medium: string; campaign?: string }> = {
  rss: { medium: 'feed', campaign: 'outage' },
  reddit: { medium: 'social', campaign: 'outage' },
  bsky: { medium: 'social', campaign: 'outage' },
  hn: { medium: 'social', campaign: 'outage' },
  discord: { medium: 'notification', campaign: 'outage' },
  slack: { medium: 'notification', campaign: 'outage' }, // #1581 — Add-to-Slack subscriber alerts
  statusline: { medium: 'referral' },
}
export function appendUtm(url: string, source: UtmSource): string {
  const { medium, campaign } = UTM_CONFIG[source]
  const params = `utm_source=${source}&utm_medium=${medium}${campaign ? `&utm_campaign=${campaign}` : ''}`
  // A hash-routed dashboard link (ai-watch.dev/#claude) needs the query BEFORE the '#' or GA4 — which
  // reads location.search — never sees it. Insert ahead of the fragment; is-down/root links have none.
  const hashIdx = url.indexOf('#')
  const base = hashIdx === -1 ? url : url.slice(0, hashIdx)
  const frag = hashIdx === -1 ? '' : url.slice(hashIdx)
  const sep = base.includes('?') ? '&' : '?'
  return `${base}${sep}${params}${frag}`
}

// #707/#811/#1021 — classify an incident's TEXT as a NON-reliability advisory (compliance / export-control /
// access revocation OR SUSPENSION / deprecation / scheduled change / usage-limit / quota / billing) rather
// than a service fault. Three uses:
//   (a) #707 — down-classify an AWS Health advisory to `null` impact (aws.ts) so it doesn't tank the Score
//   (b) #811 — keep an operational service whose ONLY unresolved incident is such an advisory eligible as a
//       fallback candidate (a Claude model-access SUSPENSION must not exclude Claude Code when ChatGPT is
//       down).
//   (c) #1021 — generalize the #707 AWS carve-out to ALL providers: down-classify a usage-limits / quota /
//       billing advisory to `null` impact at the live-fetch choke point (fetchAllServices) so it never
//       inflates `totalDowntimeMin` or drops the Score (the Codex June "Usage Limits Depleting Faster Than
//       Expected" 72h case — 79% of its archived downtime, dropped its Score 86→76 — was a quota notice).
// An OUTAGE_SIGNAL term ALWAYS wins (never down-classify a real fault — the false-positive that would HIDE
// an outage is the dangerous direction). `suspend` (the #811 incident.io wording) joins #707's `revoke`;
// `usage limit|quota|deplet|billing|invoice` (#1021) join them. `model access` is deliberately NOT included
// — its concrete case (an access SUSPENSION) is already caught by `suspend`, and a bare "model access …"
// title collides too readily with a real access outage. #1021 also added `errors?` to OUTAGE_SIGNAL so a
// genuine fault titled "Quota errors" / "Billing errors" (no other outage word) still wins over the advisory.
export const NON_RELIABILITY_RE =
  /export control|compliance|regulatory|revoke|revoked|revoking|suspend(?:ed|ing|s)?|deprecat|end[ -]of[ -]life|retir(?:e|ed|ing|ement)|sunset|discontinu|scheduled (?:maintenance|change)|usage limit|quota|deplet|billing|invoice/i
export const OUTAGE_SIGNAL_RE =
  /error rate|elevated error|errors?|5xx|disruption|outage|partial outage|degraded|unable to|throttl|increased latency|timeouts?|failure|not responding|impair/i
// #2105 — the provider's filed component status overrides the title: `partial_outage` or worse always,
// `degraded_performance` only when the title says a quota was exceeded. No status → title only.
const QUOTA_EXCEEDED_RE = /quota exceeded/i
export function isNonReliabilityAdvisory(inc: { title?: string; badgeComponentStatus?: BadgeComponentStatus }): boolean {
  const { title, badgeComponentStatus: filed } = inc
  if (!title || !NON_RELIABILITY_RE.test(title) || OUTAGE_SIGNAL_RE.test(title)) return false
  if (filed === 'partial_outage' || filed === 'major_outage') return false
  return !(filed === 'degraded_performance' && QUOTA_EXCEEDED_RE.test(title))
}

const BADGE_STATUS_RANK: Record<BadgeComponentStatus, number> = { degraded_performance: 1, partial_outage: 2, major_outage: 3 }

/** #2105 — the worst impact among component statuses; anything that is not an impact is ignored. */
export function worstBadgeComponentStatus(...statuses: Array<string | undefined>): BadgeComponentStatus | undefined {
  let worst: BadgeComponentStatus | undefined
  for (const s of statuses) {
    if (!s || !Object.hasOwn(BADGE_STATUS_RANK, s)) continue
    const status = s as BadgeComponentStatus
    if (!worst || BADGE_STATUS_RANK[status] > BADGE_STATUS_RANK[worst]) worst = status
  }
  return worst
}

/** #1489 — Workers let one invocation hold 6 connections waiting for response headers and queue the
 *  rest. The tracker never delays a fetch; it records how many other fetches of the same run were
 *  waiting for headers when each one started, summed separately over the fetches that timed out and the
 *  ones that answered. Create one per invocation: isolate-level state is shared by concurrent
 *  invocations. */
export interface FetchRunStats {
  maxInFlight: number
  answered: number
  timeouts: number
  httpErrors: number
  otherErrors: number
  waitingAtStartAnswered: number
  waitingAtStartTimeouts: number
  /** Present on every real tracker's `stats()`. */
  legs?: FetchLegStats[]
  /** Every fetch of the run in start order, up to `FETCH_TRACE_MAX`. Present on every real tracker's `stats()`. */
  trace?: FetchTraceEntry[]
  /** Which order `fetchAllServices` launched the page prefetch in. Set there, not by the tracker. */
  launchOrder?: LaunchOrder
}

export type LaunchOrder = 'fixed' | 'shuffled'

/** `a` answered 2xx, `h` answered non-2xx, `t` timeout, `e` other error. */
export type FetchOutcome = 'a' | 'h' | 't' | 'e'

export interface FetchTraceEntry {
  host: string
  leg: FetchLeg
  budgetMs: number
  /** Other fetches of the run waiting for headers when this one started. */
  waiting: number
  /** Unset while the fetch is still in flight. */
  outcome?: FetchOutcome
  /** Time from the `fetch()` call to headers or to the failure. */
  ms?: number
}

export const FETCH_TRACE_MAX = 300

export type FetchLeg = 'summary' | 'incidents' | 'components' | 'showcase' | 'html' | 'other'

/** Which leg of a page's fetch chain a URL belongs to, read off the path. Anything unrecognised is `other`. */
export function fetchLegOf(url: string): FetchLeg {
  let path: string
  try { path = new URL(url).pathname } catch { return 'other' }
  if (path.endsWith('/uptime_showcase')) return 'showcase'
  if (path.endsWith('/api/v2/summary.json')) return 'summary'
  if (path.endsWith('/api/v2/incidents.json')) return 'incidents'
  if (path.endsWith('/api/v2/components.json')) return 'components'
  return path === '/' ? 'html' : 'other'
}

export function fetchHostOf(url: string | undefined): string {
  if (!url) return ''
  try { return new URL(url).hostname } catch { return '' }
}

/** The order a run launches its page prefetch in: as listed, or shuffled. The shuffle is Fisher-Yates over a copy. */
export function launchOrderOf<T>(items: readonly T[], order: LaunchOrder, random: () => number = Math.random): T[] {
  const out = [...items]
  if (order === 'fixed') return out
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1))
    ;[out[i], out[j]] = [out[j], out[i]]
  }
  return out
}

/** Which fifth of its timeout an answer used: 0 is under 20%, 4 is 80% or more. */
export const BUDGET_SHARE_BUCKETS = 5
export function budgetShareBucket(elapsedMs: number, budgetMs: number): number {
  if (!(budgetMs > 0)) return 0
  return Math.min(BUDGET_SHARE_BUCKETS - 1, Math.max(0, Math.floor((elapsedMs / budgetMs) * BUDGET_SHARE_BUCKETS)))
}

/** One leg at one timeout. */
export interface FetchLegStats {
  leg: FetchLeg
  /** The timeout the fetch was given; 0 when the caller did not say. */
  budgetMs: number
  answered: number
  timeouts: number
  httpErrors: number
  otherErrors: number
  /** Time to response headers, summed and maximised over the answered fetches. */
  answeredMs: number
  maxAnsweredMs: number
  answeredByBudgetShare: number[]
}

function emptyLeg(leg: FetchLeg, budgetMs: number): FetchLegStats {
  return { leg, budgetMs, answered: 0, timeouts: 0, httpErrors: 0, otherErrors: 0, answeredMs: 0, maxAnsweredMs: 0, answeredByBudgetShare: Array<number>(BUDGET_SHARE_BUCKETS).fill(0) }
}

export interface FetchTracker {
  track(send: () => Promise<Response>, url?: string, budgetMs?: number): Promise<Response>
  stats(): FetchRunStats
}

export function createFetchTracker(now: () => number = Date.now): FetchTracker {
  let inFlight = 0
  const stats: FetchRunStats = { maxInFlight: 0, answered: 0, timeouts: 0, httpErrors: 0, otherErrors: 0, waitingAtStartAnswered: 0, waitingAtStartTimeouts: 0 }
  const legs = new Map<string, FetchLegStats>()
  const trace: FetchTraceEntry[] = []
  return {
    async track(send, url, budgetMs = 0) {
      const name = url ? fetchLegOf(url) : 'other'
      const key = `${name}@${budgetMs}`
      let leg = legs.get(key)
      if (!leg) { leg = emptyLeg(name, budgetMs); legs.set(key, leg) }
      const othersWaiting = inFlight
      const startedAt = now()
      const entry: FetchTraceEntry | null = trace.length < FETCH_TRACE_MAX ? { host: fetchHostOf(url), leg: name, budgetMs, waiting: othersWaiting } : null
      if (entry) trace.push(entry)
      inFlight++
      stats.maxInFlight = Math.max(stats.maxInFlight, inFlight)
      try {
        const res = await send()
        const elapsed = now() - startedAt
        stats.answered++
        stats.waitingAtStartAnswered += othersWaiting
        leg.answered++
        leg.answeredMs += elapsed
        leg.maxAnsweredMs = Math.max(leg.maxAnsweredMs, elapsed)
        leg.answeredByBudgetShare[budgetShareBucket(elapsed, budgetMs)]++
        if (!res.ok) { stats.httpErrors++; leg.httpErrors++ }
        if (entry) { entry.outcome = res.ok ? 'a' : 'h'; entry.ms = elapsed }
        return res
      } catch (err) {
        const timedOut = (err as { name?: unknown } | null)?.name === 'AbortError'
        if (timedOut) {
          stats.timeouts++
          stats.waitingAtStartTimeouts += othersWaiting
          leg.timeouts++
        } else { stats.otherErrors++; leg.otherErrors++ }
        if (entry) { entry.outcome = timedOut ? 't' : 'e'; entry.ms = now() - startedAt }
        throw err
      } finally {
        inFlight--
      }
    },
    stats: () => ({
      ...stats,
      legs: [...legs.values()].map((l) => ({ ...l, answeredByBudgetShare: [...l.answeredByBudgetShare] })),
      trace: trace.map((e) => ({ ...e })),
    }),
  }
}

export async function fetchWithTimeout(
  url: string,
  timeoutMs = 8000,
  init?: RequestInit,
  tracker?: FetchTracker,
): Promise<Response> {
  const send = async () => {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      return await fetch(url, { ...init, signal: controller.signal, redirect: 'follow' })
    } finally {
      clearTimeout(timer)
    }
  }
  return tracker ? tracker.track(send, url, timeoutMs) : send()
}

/** #1531 — `work`'s result, or `timedOut` once `ms` passes first. `work` keeps running; a rejection passes through. */
export function settleWithin<T, F>(work: Promise<T>, ms: number, timedOut: F): Promise<T | F> {
  let timer!: ReturnType<typeof setTimeout>
  const deadline = new Promise<F>((resolve) => { timer = setTimeout(() => resolve(timedOut), ms) })
  return Promise.race([work, deadline]).finally(() => clearTimeout(timer))
}

export function fetchTracked(
  url: string,
  timeoutMs: number | undefined,
  init: RequestInit | undefined,
  tracker: FetchTracker,
): Promise<Response> {
  return fetchWithTimeout(url, timeoutMs, init, tracker)
}

/**
 * #1292 — the calendar day an incident belongs to, as `YYYY-MM-DD`.
 *
 * For a provider-published incident that is the UTC day of `startedAt`, which is what every
 * day-bucketing consumer read before. The slice reads the UTC day only because `startedAt` is in `Z`
 * form: `fetchService`, `mergeRetainedIncidentHistory` and `accumulateMonthlyIncidents` rewrite
 * offset timestamps with `normalizeIncidentTimes` (#1602). A `status_history`-derived incident, though, has no start
 * INSTANT to read: its source is one day's downtime-seconds bucket on the provider's status page,
 * stated in that page's own timezone, and `startedAt` is only an anchor placed inside that day so
 * ordering and windowing work. Reading the day back off that anchor re-derives a fact we already
 * know exactly, and gets it wrong whenever the reader's zone differs from the page's — which is
 * every consumer here, since they all slice in UTC.
 *
 * So: prefer the day the incident carries. This is the one place that rule lives; day-bucketing
 * consumers call it rather than each re-deriving `startedAt.slice(0, 10)`.
 */
export function incidentDay(inc: { startedAt: string; derived?: string; derivedDay?: string }): string {
  return statedDay(inc) ?? inc.startedAt.slice(0, 10)
}

/**
 * The day an incident STATES it covers, or `null` when it states none (every provider-published one).
 *
 * The pair rule lives here and nowhere else: keyed on the TAG, not on the mere presence of
 * `derivedDay`. Every producer and forwarder writes the two together, so a lone `derivedDay` means
 * something upstream split them — and reading it anyway would silently re-date a provider-published
 * incident by a field nothing vouched for.
 *
 * Separate from `incidentDay` because two callers need the *absence* as a signal rather than a
 * fallback: `calculateAIWatchScore` windows by DAY when there is a stated day and by INSTANT when
 * there is not, and those are different comparisons — not two ways of writing the same one.
 */
export function statedDay(inc: { derived?: string; derivedDay?: string }): string | null {
  return inc.derived === 'status_history' && inc.derivedDay ? inc.derivedDay : null
}

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/
const DAY_MS = 86_400_000

export function incidentDays(
  inc: { startedAt: string; resolvedAt?: string | null; startUnknown?: boolean; derived?: string; derivedDay?: string },
  lastDay: string,
): string[] {
  const first = incidentDay(inc)
  if (statedDay(inc) || inc.startUnknown || !inc.resolvedAt || !DAY_RE.test(first)) return [first]
  const end = inc.resolvedAt.slice(0, 10)
  if (!DAY_RE.test(end)) return [first]
  const last = end > lastDay ? lastDay : end
  if (last <= first) return [first]
  const days: string[] = []
  for (let t = Date.parse(`${first}T00:00:00Z`); t <= Date.parse(`${last}T00:00:00Z`); t += DAY_MS) {
    days.push(new Date(t).toISOString().slice(0, 10))
  }
  return days
}

// #1531 — `/api/status/cached?series=0` omits the probe time series.
export function omitsTimeSeries(searchParams: URLSearchParams): boolean {
  return searchParams.get('series') === '0'
}

// #1674 — the severity dot and impact label an incident is announced with, shared by the Slack /feed
// item (rss.ts) and the new-incident alert (alerts.ts → Discord, per-user Discord, Slack direct).
export type SeverityKind = 'active' | 'resolved' | 'withdrawn'

// Severity dot for the title + meta line (#467).
export function severityEmoji(svc: Pick<ServiceStatus, 'status'>, inc: Pick<Incident, 'title' | 'impact' | 'badgeComponentStatus'>, kind: SeverityKind): string {
  // #1106 — a withdrawal is neither an outage (🔴/🟡) nor a recovery (🟢): the record was retracted,
  // and we learned nothing about whether the service recovered. Neutral, ahead of every other branch
  // so no impact/status value can colour it into a claim we can't support.
  if (kind === 'withdrawn') return '⚪'
  const isResolved = kind === 'resolved'
  // #1021 — a non-reliability advisory (usage-limits/quota/…) is informational, not an outage severity, so
  // the public feed shows ℹ️ (matching the Discord/webhook "ℹ️ Advisory" reframe) instead of 🟡/🟢. Keyed
  // on that classifier (OUTAGE_SIGNAL guard inside), so a real outage that reuses a quota word stays red/amber.
  if (isNonReliabilityAdvisory(inc)) return 'ℹ️'
  if (isResolved) return '🟢'
  if (inc.impact === 'critical' || inc.impact === 'major' || svc.status === 'down') return '🔴'
  // #1233 — an unreadable source falls to ⚪, not to the 🟡 degradation claim. The feed is a PUSH
  // surface (Slack re-notifies), so a wrong severity here is delivered, not merely displayed. ⚪ is
  // already the neutral marker for a withdrawn item above.
  if (isUnreadableStatus(svc.status)) return '⚪'
  return '🟡'
}

function capitalize(s: string): string {
  return s.length > 0 ? s.charAt(0).toUpperCase() + s.slice(1) : s
}

// The impact word for an active incident, or null when there is nothing true to say.
export function impactLabel(svc: Pick<ServiceStatus, 'status'>, inc: Pick<Incident, 'impact'>): string | null {
  if (inc.impact === 'minor' && svc.status === 'down') return 'Minor · Service down'
  return inc.impact ? capitalize(inc.impact)
    : svc.status === 'down' ? 'Down'
    : isUnreadableStatus(svc.status) ? 'Status unknown'
    : svc.status === 'degraded' ? 'Degraded'
    : null
}
