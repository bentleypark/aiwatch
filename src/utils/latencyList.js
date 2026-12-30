// #2250 — the Latency page's service list: which services it holds, their 24h numbers, and the reader's picks.

import { measuredRtt } from '../../worker/src/probe'
import { latencyCardState, latestProbeData } from './latencyCard'
import { slotSeries } from './latencyTrend'
import { LATENCY_PICKS_STORAGE_KEY } from './constants'

export const MAX_PICKS = 4
export const DEFAULT_PICKS = ['claude', 'openai', 'gemini', 'xai']

function median(values) {
  if (values.length === 0) return null
  return [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]
}

/** One row per directly probed, non-app service (#1633, #921). `snapshots` are the last 24h, `slots` their
 *  `halfHourSlots`. With no probe ids at all (mock/dev) every non-app service with a latency is listed. */
export function latencyRows(services, probeServiceIds, snapshots, slots) {
  const ids = probeServiceIds ?? []
  const latest = latestProbeData(snapshots)
  return services
    .filter((s) => s.category !== 'app' && (ids.length > 0 ? ids.includes(s.id) : s.latency != null))
    .map((s) => {
      const { rtt, failure } = latencyCardState(s, [s.id], latest, services)
      return {
        id: s.id,
        name: s.name,
        median: median(snapshots.map((snap) => measuredRtt(snap.data?.[s.id])).filter((rtt) => rtt != null)),
        current: rtt,
        failure,
        ...slotSeries(slots, s.id),
      }
    })
}

/** `sort`: 'fast' | 'slow' | 'name'. The first two put services whose latest probe failed on top. */
export function sortLatencyRows(rows, sort) {
  const byName = (a, b) => a.name.localeCompare(b.name)
  if (sort === 'name') return [...rows].sort(byName)
  const dir = sort === 'slow' ? -1 : 1
  return [...rows].sort((a, b) =>
    (b.failure ? 1 : 0) - (a.failure ? 1 : 0)
    || (a.median == null ? 1 : 0) - (b.median == null ? 1 : 0)
    || dir * ((a.median ?? 0) - (b.median ?? 0))
    || byName(a, b))
}

/** Fastest, slowest and mean of the 24h medians, or null when no service has one. */
export function latencySummary(rows) {
  const ranked = sortLatencyRows(rows.filter((r) => r.median != null).map((r) => ({ ...r, failure: null })), 'fast')
  if (ranked.length === 0) return null
  return {
    fastest: ranked[0],
    slowest: ranked[ranked.length - 1],
    average: Math.round(ranked.reduce((sum, r) => sum + r.median, 0) / ranked.length),
    count: ranked.length,
  }
}

/** A pick is `{ id, color }`, oldest first. `color` is a slot 0–3. */
export function togglePick(picks, id) {
  if (picks.some((p) => p.id === id)) return picks.filter((p) => p.id !== id)
  const kept = picks.length >= MAX_PICKS ? picks.slice(1) : picks
  const color = Array.from({ length: MAX_PICKS }, (_, i) => i).find((c) => !kept.some((p) => p.color === c))
  return [...kept, { id, color }]
}

export function readPicks() {
  let ids = DEFAULT_PICKS
  try {
    const stored = JSON.parse(localStorage.getItem(LATENCY_PICKS_STORAGE_KEY))
    if (Array.isArray(stored)) ids = [...new Set(stored.filter((id) => typeof id === 'string'))].slice(0, MAX_PICKS)
  } catch { /* unreadable storage → defaults */ }
  return ids.reduce(togglePick, [])
}

export function savePicks(picks) {
  try {
    localStorage.setItem(LATENCY_PICKS_STORAGE_KEY, JSON.stringify(picks.map((p) => p.id)))
  } catch { /* storage unavailable: the picks last for this visit */ }
}
