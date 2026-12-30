// Canonical alert feed (#475) — single source of truth for per-user webhook content.
//
// The cron (cronAlertCheck) builds one rich Discord embed per operator alert (incident / status /
// recovery), assembling AI analysis, Detection Lead, fallback, region hint, and multi-service
// grouping server-side. The cron appends every embed it sends to a short rolling KV feed, then (since
// #486 PR3) fans those same entries out to confirmed per-user subscriptions server-side
// (deliverToSubscribers in webhook-subscriptions.ts), applying the per-user filter (alertTarget/
// alertCondition/alertIncidents) there. So operator and user alerts are byte-identical, future format
// changes propagate for free, and duplicate suppression (incl. the #473 cross-poll status/incident
// race) is resolved once, server-side. (#467/#475 originally relayed this from the browser; PR3
// retired that relay.) `alertFeed` is still surfaced on /api/status for external readers.
//
// Privacy: this feed stores no webhook URL — only the subscription store (webhook:sub:*) holds the
// user URL, AES-GCM-encrypted (#486 reversed #467's hash-only posture).

import { kvPut } from './utils'
import type { ServiceStatus } from './services'

// #1106 — `withdrawn` closes a `new` thread the way `resolved` does, but is NOT a recovery: the
// provider deleted the incident from its status page instead of resolving it. It is a distinct kind
// precisely so a downstream reader cannot mistake it for one (an external /api/status consumer
// filtering on 'resolved' must not pick this up as "the outage ended").
export type AlertKind = 'new' | 'resolved' | 'down' | 'degraded' | 'recovered' | 'withdrawn' | 'maintenance' | 'maintenance-started'

export function isMaintenanceKind(kind: AlertKind | null): boolean {
  return kind === 'maintenance' || kind === 'maintenance-started'
}

/** The verbatim Discord embed core shared by the operator send and the per-user relay (the #475
 *  "byte-identical" contract). Footer + timestamp are added at delivery, not stored here.
 *  Per-user exceptions (deliberate deviations from byte-identical): the operator-only tweet draft is
 *  never in the feed, and #726 rewrites the "View on AIWatch" link to the is-down page (general
 *  subscribers) via `toPerUserEntry` in the relay — the stored embed keeps the operator dashboard link. */
export interface AlertEmbed {
  title: string
  description: string
  color: number
}

export interface AlertFeedEntry {
  /** Operator dedup key, e.g. `alerted:new:{incId}` / `alerted:down:{svcId}`. Invariant:
   *  `kind === kindFromKey(key)` (guaranteed by `buildFeedEntry`, the sole producer). */
  key: string
  kind: AlertKind
  /** Services this alert covers. The per-user alertTarget/alertServices filter reads these unless `announcedSvcIds` is set. */
  svcIds: string[]
  /** #1043 — closing alerts only: the `svcIds` that were announced for the incident. When set, the
   *  per-user service filter reads this instead of `svcIds`. */
  announcedSvcIds?: string[]
  /** The exact embed sent to the operator. */
  embed: AlertEmbed
  /** When the alert was produced (cron send time), ms epoch — also the relayed Discord timestamp. */
  ts: number
}

export const ALERT_FEED_KEY = 'alert:feed:recent'
const FEED_TTL_S = 7200             // 2h — outlives any reasonable browser poll gap
const FEED_PRUNE_MS = 2 * 3600_000  // drop entries older than 2h on write
const FEED_MAX = 50                 // hard cap on stored entries (response-size guard)
const DEFAULT_WINDOW_MS = 30 * 60_000 // entries surfaced in /api/status (≫ hidden-tab 5min poll)

const KEY_PREFIXES: ReadonlyArray<readonly [string, AlertKind]> = [
  ['alerted:new:', 'new'],
  ['alerted:res:', 'resolved'],
  ['alerted:down:', 'down'],
  ['alerted:degraded:', 'degraded'],
  ['alerted:recovered:', 'recovered'],
  ['alerted:wd:', 'withdrawn'], // #1106
  ['alerted:mnt:', 'maintenance'], // #1405
  ['alerted:mnt-start:', 'maintenance-started'],
]

export function kindFromKey(key: string): AlertKind | null {
  for (const [prefix, kind] of KEY_PREFIXES) {
    if (key.startsWith(prefix)) return kind
  }
  return null
}

/** Services covered by an alert, for the per-user alertTarget filter.
 *  - status (down/degraded/recovered): the `{svcId}` tail of each key.
 *  - incident (new/resolved): services whose incidents include the `{incId}` tail(s).
 *  `keys` is alert.key plus any `_mergedKeys` (Together AI model grouping).
 *  #1106 — a `withdrawn` alert resolves to `[]` here BY CONSTRUCTION: its incident was deleted
 *  upstream, so no service still carries it. That is why `buildWithdrawalAlerts` always sets
 *  `svcIds` explicitly (the tombstone remembers them) — a caller that lets this derive the set for a
 *  withdrawal would silently drop it from every per-user filter. */
export function svcIdsForAlert(keys: string[], kind: AlertKind, services: ServiceStatus[]): string[] {
  // Tail after "alerted:{kind}:" — svcId for status, incId for incidents. slice(2) rejoins ids that
  // themselves contain ':' (e.g. aistudio:/vertex: incident ids).
  const tails = keys.map((k) => k.split(':').slice(2).join(':')).filter(Boolean)
  if (kind === 'down' || kind === 'degraded' || kind === 'recovered') {
    return [...new Set(tails)]
  }
  const incIds = new Set(tails)
  const out: string[] = []
  for (const svc of services) {
    if ((svc.incidents ?? []).some((i) => incIds.has(i.id))) out.push(svc.id)
  }
  return out
}

/** Build a feed entry from a sent operator alert + its final rendered description. Returns null for
 *  alert keys that aren't per-user-relevant (unknown prefix — e.g. operator-only digests). */
export function buildFeedEntry(
  alert: { key: string; title: string; color: number; _mergedKeys?: string[]; svcIds?: string[] },
  description: string,
  services: ServiceStatus[],
  ts: number = Date.now(),
): AlertFeedEntry | null {
  const kind = kindFromKey(alert.key)
  if (!kind) return null
  return {
    key: alert.key,
    kind,
    // #545: incident alerts carry `svcIds` — the exact services this alert represents (new-incident:
    // the not-yet-alerted joiners; resolved: the full affected set, narrowed for the relay by `withAnnouncedScope`) — so the per-user
    // relay targets only those services, not every service sharing the incidentId. A late joiner thus relays to the
    // newly-affected service alone, not the ones that already fired. Status alerts have no svcIds →
    // resolve the key tail the legacy way.
    svcIds: alert.svcIds ?? svcIdsForAlert(alert._mergedKeys ?? [alert.key], kind, services),
    embed: { title: alert.title, description, color: alert.color },
    ts,
  }
}

/** #1043 — narrow a closing alert (resolved / withdrawn) to the services the incident's `alerted:new:`
 *  roster holds. `keys` is alert.key plus any `_mergedKeys`; `rosters` is keyed by incident id. With no
 *  roster for any of the keys the entry is returned unchanged, so it still reaches every `svcIds`. */
export function withAnnouncedScope(
  entry: AlertFeedEntry,
  keys: string[],
  rosters: ReadonlyMap<string, ReadonlySet<string>>,
): AlertFeedEntry {
  if (entry.kind !== 'resolved' && entry.kind !== 'withdrawn') return entry
  const announced = keys.map((k) => rosters.get(k.split(':').slice(2).join(':'))).filter((r) => r !== undefined)
  if (announced.length === 0) return entry
  return { ...entry, announcedSvcIds: entry.svcIds.filter((id) => announced.some((r) => r.has(id))) }
}

/** Append entries to the rolling feed (single read-modify-write per cron). Prunes >2h and caps size.
 *  Best-effort: a feed write failure must never break operator alerting (caller ignores false). */
export async function appendAlertFeed(
  kv: KVNamespace,
  entries: AlertFeedEntry[],
  now: number = Date.now(),
): Promise<boolean> {
  if (entries.length === 0) return true
  let existing: AlertFeedEntry[] = []
  try {
    const raw = await kv.get(ALERT_FEED_KEY)
    if (raw) existing = JSON.parse(raw) as AlertFeedEntry[]
  } catch (err) {
    console.warn('[alert-feed] read failed, starting fresh:', err instanceof Error ? err.message : err)
  }
  const merged = [...existing, ...entries]
    .filter((e) => now - e.ts < FEED_PRUNE_MS)
    .slice(-FEED_MAX)
  return kvPut(kv, ALERT_FEED_KEY, JSON.stringify(merged), { expirationTtl: FEED_TTL_S })
}

/** Read recent feed entries (last `windowMs`) for the /api/status response. */
export async function readAlertFeed(
  kv: KVNamespace,
  windowMs: number = DEFAULT_WINDOW_MS,
  now: number = Date.now(),
): Promise<AlertFeedEntry[]> {
  try {
    const raw = await kv.get(ALERT_FEED_KEY)
    if (!raw) return []
    const entries = JSON.parse(raw) as AlertFeedEntry[]
    return entries.filter((e) => now - e.ts < windowMs)
  } catch (err) {
    console.warn('[alert-feed] read failed:', err instanceof Error ? err.message : err)
    return []
  }
}
