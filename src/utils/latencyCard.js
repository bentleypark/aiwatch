// #883 — Latency metric-card state resolver (ServiceDetails, and the Overview service card since #1661).
//
// Three states, in priority order:
//   'probe'      — the service is directly probed (own endpoint) → show its own latest RTT.
//   'inherited'  — the service runs on an already-probed PARENT API (Claude Code→claude, Codex→openai,
//                  via worker PROBE_INHERIT, surfaced as `service.probeInheritedFrom`). It has no own
//                  probe, but its Score's Responsiveness inherits the parent's — so show the PARENT's
//                  current RTT, labeled, instead of a contradictory "Not provided". Stays OUT of the
//                  Latency page list (not in probeServiceIds) — the distinction lives on the service cards.
//   'none'       — neither: not measured (#1633 — status-page fetch timing is never shown as latency).
//
// Pure + presentation-free (returns kind/rtt/parentName; the component maps those to label/color).

import { measuredRtt, probeFailureKind } from '../../worker/src/probe'

/** #1644 — the latest probe's failure, when it measured no RTT: `{ status }` (0 = no response). */
function failureOf(result) {
  const kind = result ? probeFailureKind(result) : null
  return kind === 'timeout' || kind === 'http5xx' ? { status: kind === 'timeout' ? 0 : result.status } : null
}

/**
 * @param {object}   service          the ServiceStatus being shown (needs id, latency, probeInheritedFrom)
 * @param {string[]} probeServiceIds  ids with a direct probe snapshot this cycle
 * @param {object}   latestProbe      latest probe snapshot `data` map: { id: { status, rtt } }
 * @param {object[]} services         all services (to resolve the parent's display name)
 * @returns {{ kind: 'probe'|'inherited'|'none', rtt: number|null, parentName: string|null, failure: { status: number }|null }}
 */
export function latencyCardState(service, probeServiceIds, latestProbe, services) {
  const isDirectProbe = (probeServiceIds ?? []).includes(service.id)
  const inheritedFrom = service.probeInheritedFrom

  if (!isDirectProbe && inheritedFrom) {
    const parentName = (services ?? []).find((s) => s.id === inheritedFrom)?.name ?? inheritedFrom
    const probe = latestProbe?.[inheritedFrom]
    return { kind: 'inherited', rtt: measuredRtt(probe), parentName, failure: failureOf(probe) }
  }
  if (isDirectProbe) {
    const probe = latestProbe?.[service.id]
    return { kind: 'probe', rtt: probe ? measuredRtt(probe) : service.latency ?? null, parentName: null, failure: failureOf(probe) }
  }
  return { kind: 'none', rtt: null, parentName: null, failure: null }
}

/** #1644 — the card's sub-line for a `latencyCardState` result. */
export function latencyCardSub(card, t) {
  if (card.kind === 'none') return t('svc.latency.notMeasured')
  if (card.rtt != null) return card.kind === 'probe' ? t('svc.latency.sub') : t('svc.latency.inherited.sub').replace('{p}', card.parentName)
  if (card.failure) return card.failure.status === 0 ? t('svc.latency.failed.noResponse') : t('svc.latency.failed.http').replace('{code}', String(card.failure.status))
  return t('uptime.collecting')
}

/** #2175 — whether ServiceDetails draws the 24h latency chart. */
export function showsLatencyTrend(service, probeServiceIds) {
  return service.category !== 'app' && (probeServiceIds ?? []).includes(service.id)
}

/** The newest snapshot's `{ id: { status, rtt } }` map from `probe24h` (oldest first), or `{}`. */
export function latestProbeData(probe24h) {
  return probe24h.length > 0 ? (probe24h[probe24h.length - 1].data ?? {}) : {}
}

/** The one speed-tier rule for a probe RTT, as a text colour class. */
export function latencyTextClass(ms) {
  if (ms <= 500) return 'text-[var(--green)]'
  if (ms <= 800) return 'text-[var(--amber)]'
  return 'text-[var(--red)]'
}

/** A failed probe in a few characters: "No response" or "HTTP 503". */
export function failureText(failure, t) {
  return failure.status === 0 ? t('latency.trend.mark.noResponse') : `HTTP ${failure.status}`
}

/** #1661 — the Overview service card's latency cell, from the same `latencyCardState` as the detail card. */
export function overviewLatencyCell(card, t) {
  const rtt = card.rtt
  const failed = rtt == null && card.failure != null
  const colorClass = failed ? 'text-[var(--red)]'
    : rtt == null ? 'text-[var(--text2)]'
    : card.kind === 'inherited' ? 'text-[var(--teal)]'
    : latencyTextClass(rtt)
  const label = card.kind === 'inherited' ? t('overview.card.latency.via').replace('{p}', card.parentName) : t('overview.card.latency.api')
  return { text: failed ? failureText(card.failure, t) : rtt != null ? `${rtt}ms` : '—', colorClass, label, failed }
}
