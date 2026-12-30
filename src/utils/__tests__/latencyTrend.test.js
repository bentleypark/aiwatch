import { describe, it, expect } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { failedProbes, gapSegment, halfHourSlots, latencyTrendEmptyKey } from '../latencyTrend'
import { responsivenessNoteKey } from '../serviceReliability'
import en from '../../locales/en'
import ko from '../../locales/ko'

const { ServiceLatencyTrend } = await import('../../pages/ServiceDetails')

const timeout = { status: 0, rtt: -1 }
const e503 = { status: 503, rtt: 380 }
const ok = { status: 403, rtt: 540 }
const snaps = (...results) => results.map((r, i) => ({
  t: new Date(Date.UTC(2026, 11, 29, 0, i * 5)).toISOString(),
  data: { claude: { status: 401, rtt: 60 }, ...(r ? { luma: r } : {}) },
}))

describe('#2249 latencyTrendEmptyKey', () => {
  it.each([
    ['no response at all', snaps(timeout, timeout), 'latency.trend.noResponse'],
    ['only server errors', snaps(e503, e503), 'latency.trend.failed'],
    ['errors, then no response', snaps(e503, timeout), 'latency.trend.failed'],
    ['one measured value among failures', snaps(timeout, ok, timeout), null],
    ['a 429, which carries an RTT', snaps({ status: 429, rtt: 3 }), null],
    ['snapshots without this service', snaps(null, null), 'uptime.collecting'],
    ['no snapshots', [], 'uptime.collecting'],
  ])('%s', (_name, snapshots, want) => expect(latencyTrendEmptyKey(snapshots, 'luma')).toBe(want))
})

describe('#2249 ServiceLatencyTrend', () => {
  const render = (snapshots) => renderToStaticMarkup(createElement(ServiceLatencyTrend, { service: { id: 'luma' }, t: (k) => en[k] ?? k, hourlyData: snapshots }))

  it('says why there is nothing to plot instead of drawing an empty chart', () => {
    const html = render(snaps(timeout, timeout))
    expect(html).not.toContain('<canvas')
    expect(html).toContain(en['latency.trend.noResponse'])
  })

  it('draws the chart when a value was measured', () => {
    expect(render(snaps(timeout, ok))).toContain('<canvas')
  })
})

describe('#2249 failedProbes', () => {
  it('names each failed probe and leaves answers, 429s and absent snapshots out', () => {
    expect(failedProbes(snaps(ok, timeout, e503, { status: 429, rtt: 3 }, null), 'luma')).toEqual([
      null, { key: 'latency.trend.mark.noResponse' }, { key: 'latency.trend.mark.http', code: 503 }, null, null,
    ])
  })
  it('the card counts them, and says nothing when there are none', () => {
    const render = (snapshots) => renderToStaticMarkup(createElement(ServiceLatencyTrend, { service: { id: 'luma' }, t: (k) => en[k] ?? k, hourlyData: snapshots }))
    expect(render(snaps(ok, timeout, e503))).toContain('Failed checks: 2')
    expect(render(snaps(ok, ok))).not.toContain('Failed checks')
  })
})

describe('#2249 gapSegment', () => {
  // The joins Chart.js draws, asked the way it asks: for each pair of neighbouring points.
  const drawn = (rtts, points = rtts.length, pointOf) => {
    const seg = gapSegment(rtts, pointOf)
    return Array.from({ length: points - 1 }, (_, i) => {
      const ctx = { p0DataIndex: i, p1DataIndex: i + 1 }
      expect(seg.backgroundColor(ctx)).toBe(seg.borderColor(ctx))
      return seg.borderColor(ctx) === undefined
    })
  }
  it('keeps the line across one or two missed probes', () => {
    expect(drawn([5, null, 6, null, null, 7])).toEqual([true, true, true, true, true])
  })
  it('hides every join across three, and only those', () => {
    expect(drawn([5, 6, null, null, null, 7, 8])).toEqual([true, false, false, false, false, true])
  })

  const halfHours = (start, n) => drawn(Array.from({ length: 30 }, (_, i) => (i >= start && i < start + n ? null : 100)), 5, (i) => Math.floor(i / 6))
  it('breaks a line of 30-minute averages where the probes were missed', () => {
    expect(halfHours(11, 3)).toEqual([true, false, true, true])
    expect(halfHours(7, 10)).toEqual([true, false, true, true])
    expect(halfHours(12, 6)).toEqual([true, false, false, true])
  })
  it('keeps it across two missed probes at a slot edge', () => {
    expect(halfHours(11, 2)).toEqual([true, true, true, true])
  })
})

describe('#2249 halfHourSlots', () => {
  // A full 24h window ends in the clock half hour it began in, unless it starts exactly on one.
  it.each([0, 5, 10, 15, 20, 25])('keeps 288 probes in time order when the window starts at :%s', (offset) => {
    const probes = Array.from({ length: 288 }, (_, i) => ({ t: new Date(new Date(2026, 5, 10, 9, offset).getTime() + i * 300_000).toISOString() }))
    const slots = halfHourSlots(probes)
    expect(slots.flatMap((s) => s.points)).toEqual(probes)
    expect(slots).toHaveLength(offset === 0 ? 48 : 49)
    expect(slots[0]).toMatchObject({ h: 9, half: 0 })
  })
})

describe('#2249 responsivenessNoteKey', () => {
  it.each([[1, 'insufficient'], [7, 'insufficient'], [8, 'excludedDays'], [200, 'excludedDays'], [undefined, 'excludedDays']])(
    '%s days of coverage → %s', (coverageDays, want) => expect(responsivenessNoteKey({ coverageDays })).toBe(`score.responsiveness.${want}`))
})

it('#2249 the new copy exists in both languages', () => {
  for (const key of ['latency.trend.noResponse', 'latency.trend.failed', 'latency.trend.failedCount', 'latency.trend.mark.noResponse', 'latency.trend.mark.http', 'score.responsiveness.excludedDays']) {
    expect([key, !!en[key], !!ko[key]]).toEqual([key, true, true])
  }
})
