import { describe, it, expect } from 'vitest'
import { isWithinPeriod } from '../archiveMerge'
import { periodActivityMs } from '../../../api/_is-down/incident-grouping'

// #2193 — the dashboard (Incidents / Overview / ServiceDetails) and the is-down "Recent Incidents" list
// place a closed incident in the 7-day window on the same instant.
const cutoff = Date.parse('2026-12-08T10:00:00Z')
const CASES = [
  ['started before, resolved inside', { status: 'resolved', startedAt: '2026-12-04T18:40:00Z', resolvedAt: '2026-12-15T02:59:01Z' }, true],
  ['started and resolved before', { status: 'resolved', startedAt: '2026-12-04T18:40:00Z', resolvedAt: '2026-12-08T09:00:00Z' }, false],
  ['started and resolved inside', { status: 'resolved', startedAt: '2026-12-10T00:00:00Z', resolvedAt: '2026-12-10T01:00:00Z' }, true],
  ['day row before the cutoff, synthesized end inside', { status: 'resolved', derived: 'status_history', startedAt: '2026-12-07T12:00:00Z', resolvedAt: '2026-12-08T11:00:00Z' }, false],
  ['resolved with no resolvedAt, resolved timeline entry inside', { status: 'resolved', startedAt: '2026-12-04T18:40:00Z', resolvedAt: null, timeline: [{ stage: 'investigating', at: '2026-12-04T18:40:00Z' }, { stage: 'resolved', at: '2026-12-10T00:00:00Z' }] }, true],
  ['day row inside', { status: 'resolved', derived: 'status_history', startedAt: '2026-12-09T12:00:00Z', resolvedAt: '2026-12-09T13:00:00Z' }, true],
]

describe('recency window parity: SPA isWithinPeriod ↔ Edge periodActivityMs (#2193)', () => {
  it.each(CASES)('%s', (_name, inc, expected) => {
    expect(isWithinPeriod(inc, cutoff)).toBe(expected)
    expect(periodActivityMs(inc) >= cutoff).toBe(expected)
  })
})

describe('recency window parity over every resolved shape (#2193)', () => {
  const BEFORE = '2026-12-05T00:00:00Z'
  const AFTER = '2026-12-10T00:00:00Z'
  const timelines = [
    [],
    [{ stage: 'investigating', at: BEFORE }],
    [{ stage: 'investigating', at: BEFORE }, { stage: 'monitoring', at: AFTER }],
    [{ stage: 'investigating', at: BEFORE }, { stage: 'resolved', at: AFTER }],
    [{ stage: 'resolved', at: BEFORE }, { stage: 'monitoring', at: AFTER }],
  ]
  const shapes = []
  for (const startedAt of [BEFORE, AFTER])
    for (const resolvedAt of [null, BEFORE, AFTER])
      for (const timeline of timelines)
        for (const derived of [undefined, 'status_history'])
          shapes.push({ status: 'resolved', startedAt, resolvedAt, timeline, ...(derived ? { derived } : {}) })

  it.each(shapes.map((s) => [JSON.stringify(s), s]))('%s', (_name, inc) => {
    expect(periodActivityMs(inc) >= cutoff).toBe(isWithinPeriod(inc, cutoff))
  })
})
