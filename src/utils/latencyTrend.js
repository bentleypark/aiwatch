// #2249 — what the 24h latency charts draw when probes failed.

import { measuredRtt, probeFailureKind } from '../../worker/src/probe'

/** Consecutive missed probes at which the line breaks. */
const TREND_GAP_POINTS = 3

/** The locale key shown instead of the chart, or null when the service has a value to draw. */
export function latencyTrendEmptyKey(snapshots, serviceId) {
  const results = (snapshots ?? []).map((s) => s.data?.[serviceId]).filter(Boolean)
  if (results.some((r) => measuredRtt(r) != null)) return null
  if (results.length === 0) return 'uptime.collecting'
  return results.every((r) => probeFailureKind(r) === 'timeout') ? 'latency.trend.noResponse' : 'latency.trend.failed'
}

/** One entry per snapshot: how the probe failed, as a locale key plus HTTP code, or null when it did not fail. */
export function failedProbes(snapshots, serviceId) {
  return (snapshots ?? []).map((s) => {
    const result = s.data?.[serviceId]
    if (!result || measuredRtt(result) != null) return null
    return probeFailureKind(result) === 'timeout'
      ? { key: 'latency.trend.mark.noResponse' }
      : { key: 'latency.trend.mark.http', code: result.status }
  })
}

/** Chart.js `segment` options: with `spanGaps: true`, hides the line across `TREND_GAP_POINTS` or more missed
 *  probes in a row. `rtts` holds one value per probe, `pointOf` the chart point each probe belongs to. */
export function gapSegment(rtts, pointOf = (i) => i) {
  const hidden = new Set()
  let prev = -1
  rtts.forEach((rtt, i) => {
    if (rtt == null) return
    if (prev >= 0 && i - prev > TREND_GAP_POINTS) for (let p = pointOf(prev); p < pointOf(i); p++) hidden.add(p)
    prev = i
  })
  const hide = (ctx) => (hidden.has(ctx.p0DataIndex) ? 'transparent' : undefined)
  return { borderColor: hide, backgroundColor: hide }
}

/** A service's mean RTT (`points`) and failed-probe count (`failed`) per `halfHourSlots` slot. */
export function slotSeries(slots, serviceId) {
  const series = { points: [], failed: [] }
  for (const { points } of slots) {
    const rtts = points.map((s) => measuredRtt(s.data?.[serviceId])).filter((rtt) => rtt != null)
    series.points.push(rtts.length > 0 ? Math.round(rtts.reduce((a, b) => a + b, 0) / rtts.length) : null)
    series.failed.push(failedProbes(points, serviceId).filter(Boolean).length)
  }
  return series
}

/** Groups snapshots into clock half hours, in the order given. */
export function halfHourSlots(snapshots) {
  const slots = []
  for (const s of snapshots) {
    const d = new Date(s.t)
    const h = d.getHours()
    const half = d.getMinutes() < 30 ? 0 : 30
    const last = slots[slots.length - 1]
    if (last?.h === h && last.half === half) last.points.push(s)
    else slots.push({ points: [s], h, half })
  }
  return slots
}

/** Chart.js datasets for the picked services: one line each, then one row of failure marks each on the hidden
 *  `failed` axis. `picked` rows carry `slotSeries` and a `color` slot into `colors.series`. */
export function trendDatasets(picked, slots, snapshots, colors) {
  const slotOfProbe = slots.flatMap(({ points }, slot) => points.map(() => slot))
  const lines = picked.map((row) => ({
    label: row.name,
    data: row.points,
    borderColor: colors.series[row.color],
    backgroundColor: colors.series[row.color],
    borderWidth: 2,
    pointRadius: 1,
    pointHoverRadius: 4,
    tension: 0.3,
    spanGaps: true,
    segment: gapSegment(snapshots.map((s) => measuredRtt(s.data?.[row.id])), (i) => slotOfProbe[i]),
  }))
  const marks = picked.map((row, i) => ({
    label: row.name,
    data: row.failed.map((n) => (n > 0 ? i * 0.06 : null)),
    failed: row.failed,
    yAxisID: 'failed',
    showLine: false,
    clip: false,
    pointStyle: 'rect',
    pointRadius: colors.markRadius,
    pointHoverRadius: colors.markRadius + 2,
    borderColor: colors.failed,
    backgroundColor: colors.failed,
  }))
  return [...lines, ...marks]
}

export function trendTooltipLabel(dataset, index, y, t) {
  return dataset.failed
    ? `${dataset.label}: ${t('latency.trend.failedCount').replace('{n}', dataset.failed[index])}`
    : `${dataset.label}: ${y}ms`
}
