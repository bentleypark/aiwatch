import { describe, it, expect } from 'vitest'
import { mergeProbeDaily, weeklyDegradation, summarizeWeeklyVitals, formatWeeklyOpsSection, type WeeklyOpsData } from '../weekly-briefing'
import { vitalsHistoryRow } from '../vitals'
import { readIncidentHistory, readIncidentHistoryOrThrow } from '../incident-history'
import { formatResponseTimeSection } from '../daily-summary'
import type { ProbeDailyData } from '../probe-archival'
import type { DegradationMonthly } from '../monthly-archive'
import type { ServiceStatus } from '../types'

const stat = (p75: number, spikes = 0, failures?: { timeout: number; http5xx: number; http429: number }) =>
  ({ p50: p75, p75, p95: p75 * 2, min: p75 - 10, max: p75 * 3, count: 100, spikes, ...(failures ? { failures } : {}) })

describe('mergeProbeDaily', () => {
  it('averages percentiles over the days a service has and sums the counts', () => {
    const merged = mergeProbeDaily([
      { claude: stat(100, 2, { timeout: 1, http5xx: 0, http429: 0 }), openai: stat(300) } as ProbeDailyData,
      null,
      { claude: stat(201, 1) } as ProbeDailyData,
    ])
    expect(merged?.days).toBe(2)
    expect(merged?.data.claude).toMatchObject({ p75: 151, min: 90, max: 603, count: 200, spikes: 3, failures: { timeout: 1, http5xx: 0, http429: 0 } })
    expect(merged?.data.openai.p75).toBe(300)
    expect(Object.keys(merged!.data.openai)).not.toContain('failures')
  })

  it('is null when no day could be read', () => {
    expect(mergeProbeDaily([null, null])).toBeNull()
  })
})

describe('weeklyDegradation', () => {
  const ev = (svcId: string, at: string, noStatus: boolean) => ({ svcId, at, since: at, noStatus, status: null, probes: 3, failed: 0 })
  const month = (events: ReturnType<typeof ev>[]): DegradationMonthly => ({ byService: {}, noStatusByService: {}, events })

  it('counts only events inside the window, across both month keys, inclusive of both ends', () => {
    const out = weeklyDegradation([
      month([ev('claude', '2026-11-28T23:59:00Z', true), ev('claude', '2026-11-29T00:00:00Z', true), ev('openai', '2026-11-30T12:00:00Z', false)]),
      month([ev('claude', '2026-12-05T23:59:00Z', false), ev('claude', '2026-12-06T00:00:00Z', true)]),
    ], '2026-11-29', '2026-12-05')
    expect(out).toEqual({ counts: { claude: 2, openai: 1 }, noStatus: { claude: 1 } })
  })

  it('tolerates an accumulator written before events existed', () => {
    expect(weeklyDegradation([{ byService: { claude: 4 }, noStatusByService: {} }], '2026-11-29', '2026-12-05')).toEqual({ counts: {}, noStatus: {} })
  })
})

describe('summarizeWeeklyVitals', () => {
  it('weights each day\'s p75 by that metric\'s samples', () => {
    const out = summarizeWeeklyVitals([
      { count: 10, p75: { LCP: 1000, INP: 100 }, n: { LCP: 10, INP: 4 } },
      null,
      { count: 30, p75: { LCP: 2000 }, n: { LCP: 30, INP: 0 } },
    ])
    expect(out).toEqual({ count: 40, days: 2, p75: { LCP: 1750, INP: 100 } })
  })

  it('reads a 0 in a row stored without sample counts as no samples, not as a measurement', () => {
    const out = summarizeWeeklyVitals([{ count: 100, p75: { INP: 400 } }, { count: 100, p75: { INP: 0 } }])
    expect(out?.p75.INP).toBe(400)
  })

  it('averages a measured 0 when the row records its samples', () => {
    const out = summarizeWeeklyVitals([{ count: 10, p75: { CLS: 100 }, n: { CLS: 10 } }, { count: 10, p75: { CLS: 0 }, n: { CLS: 10 } }])
    expect(out?.p75.CLS).toBe(50)
  })

  it('rounds the weighted mean to a whole value', () => {
    expect(summarizeWeeklyVitals([{ count: 1, p75: { INP: 100 }, n: { INP: 1 } }, { count: 2, p75: { INP: 200 }, n: { INP: 2 } }])?.p75.INP).toBe(167)
  })

  it('is null with no sampled day', () => {
    expect(summarizeWeeklyVitals([null, { count: 0, p75: {} }])).toBeNull()
  })
})

describe('vitalsHistoryRow', () => {
  it('records samples per metric and leaves out the p75 of a metric with none', () => {
    expect(vitalsHistoryRow(JSON.stringify({ count: 3, allValues: { LCP: [1000, 2000, 3000], INP: [] } })))
      .toEqual({ count: 3, p75: { LCP: 3000 }, n: { LCP: 3, FCP: 0, TTFB: 0, CLS: 0, INP: 0 } })
  })
})

describe('formatWeeklyOpsSection', () => {
  const svc = (id: string, uptime30d: number) => ({ id, name: id.toUpperCase(), status: 'operational', uptime30d } as unknown as ServiceStatus)
  const readable: WeeklyOpsData = {
    services: [svc('a', 99.9), svc('b', 99), svc('c', 98)],
    accuracy: { total: 2, accurate: 1, underPredicted: 1, overPredicted: 0, hitRate: 0.5, medianAbsErrorHours: 1 },
    snapshotCoverage: { forecasts: 2, withSnapshot: 1 },
    responseTime: { data: { a: stat(100), b: stat(200), c: stat(300) }, days: 7 },
    degradation: { counts: {}, noStatus: {} },
    vitals: { count: 0, days: 0, p75: {} },
    csp: { total: 0, rows: [] },
  }

  it('states a quiet week as none / no samples / 0', () => {
    const out = formatWeeklyOpsSection(readable)
    expect(out).toContain('**API Response Time** (7d, daily p75 averaged)')
    expect(out).toContain('**RTT Degradations** (7d): none')
    expect(out).toContain('**Web Vitals** (7d): no samples')
    expect(out).toContain('**CSP Violations** (7d): 0')
    expect(out).toContain('Prediction snapshots: 1 of 2 resolved forecasts (7d)')
  })

  it('says when too few services publish an uptime or are probed, instead of dropping the line', () => {
    const out = formatWeeklyOpsSection({ ...readable, services: readable.services!.slice(0, 2), responseTime: { data: { a: stat(100) }, days: 7 } })
    expect(out).toContain('📈 **Uptime** (30d): fewer than 3 services publish an uptime')
    expect(out).toContain('⚡ **API Response Time** (7d): fewer than 3 probed services')
  })

  it.each<[keyof WeeklyOpsData, string]>([
    ['services', '📈 **Uptime** (30d): unreadable'],
    ['responseTime', '⚡ **API Response Time** (7d): unreadable'],
    ['degradation', '📈 **RTT Degradations** (7d): unreadable'],
    ['vitals', '📊 **Web Vitals** (7d): unreadable'],
    ['csp', '🛡️ **CSP Violations** (7d): unreadable'],
    ['accuracy', '🎯 **AI Recovery Prediction Accuracy**: unreadable'],
  ])('says %s could not be read instead of rendering it as empty', (field, line) => {
    expect(formatWeeklyOpsSection({ ...readable, [field]: null })).toContain(line)
  })

  it('labels a response time read on fewer than 7 days with its day count', () => {
    expect(formatWeeklyOpsSection({ ...readable, responseTime: { ...readable.responseTime!, days: 3 } })).toContain('**API Response Time** (3d, daily p75 averaged)')
  })
})

describe('formatResponseTimeSection', () => {
  it('lists the five services with the most slow responses, most first, and counts the rest', () => {
    const data: ProbeDailyData = Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`s${i}`, stat(100 + i, i + 1)]))
    const out = formatResponseTimeSection(data, new Map(), '7d')
    expect(out).toContain('Spikes: s7 (8), s6 (7), s5 (6), s4 (5), s3 (4) · +3 more')
  })
})

describe('readIncidentHistoryOrThrow', () => {
  const kv = (get: () => Promise<string | null>) => ({ get, put: async () => {} }) as never
  it('throws on a KV error, where readIncidentHistory returns []', async () => {
    const down = kv(async () => { throw new Error('kv down') })
    await expect(readIncidentHistoryOrThrow(down, 'claude')).rejects.toThrow('kv down')
    expect(await readIncidentHistory(down, 'claude')).toEqual([])
  })
  it('reads a missing or corrupt value as empty', async () => {
    expect(await readIncidentHistoryOrThrow(kv(async () => null), 'claude')).toEqual([])
    expect(await readIncidentHistoryOrThrow(kv(async () => '{not json'), 'claude')).toEqual([])
  })
})
