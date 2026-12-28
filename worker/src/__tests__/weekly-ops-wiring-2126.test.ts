// #2126 — drives the real `scheduled()` handler at the Sunday 00:00Z briefing run: the Ops section is
// built from the 7-day sources, and a rejected part writes no `weekly-briefing:{date}` marker.

import { describe, it, expect, vi, afterEach } from 'vitest'
import type { ServiceStatus } from '../types'
import type { IncidentHistoryRecord } from '../incident-history'

vi.mock('../services', async () => {
  const actual = await vi.importActual<typeof import('../services')>('../services')
  return { ...actual, fetchAllServices: vi.fn() }
})

import workerModule from '../index'
import { SERVICES, fetchAllServices } from '../services'
import { CSP_VIOLATION_INDEX } from '../csp-violation'

const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext
const UPTIME: Record<string, number> = { claude: 99.9, openai: 99.5, gemini: 98.25 }
const LATEST: ServiceStatus[] = SERVICES.map((s) => ({ id: s.id, name: s.name, status: 'operational', incidents: [], uptime30d: UPTIME[s.id] ?? null } as unknown as ServiceStatus))
const RUN_AT = '2026-12-06T00:02:00.000Z' // a Sunday; window 2026-11-29 ~ 2026-12-05

const probeDay = (claude: number) => JSON.stringify({
  claude: { p50: claude, p75: claude, p95: claude, min: claude, max: claude, count: 288, spikes: 3 },
  openai: { p50: 300, p75: 300, p95: 300, min: 300, max: 300, count: 288, spikes: 0 },
  gemini: { p50: 400, p75: 400, p95: 400, min: 400, max: 400, count: 288, spikes: 0 },
})
const event = (svcId: string, at: string, noStatus: boolean) => ({ svcId, at, since: at, noStatus, status: 'operational', probes: 3, failed: 0 })
const rec = (incId: string, over: Partial<IncidentHistoryRecord> = {}): IncidentHistoryRecord => ({
  svcId: 'claude', incId, title: 'Elevated errors', provider: 'Anthropic', category: 'api', impact: 'major',
  startedAt: '2026-12-03T04:00:00.000Z', resolvedAt: '2026-12-03T05:00:00.000Z', durationMin: 60, predictedRecoveryHours: 2, ...over,
})
const snapshot = { at: '2026-12-03T04:10:00.000Z', elapsedMin: 10, stage: 'investigating', updates: 1, sinceLastUpdateMin: 5, impact: 'major', estimateHours: 2, historyMatches: 1 }

const SEED: Record<string, string> = {
  'services:latest': JSON.stringify(LATEST),
  'probe:daily:2026-11-30': probeDay(100),
  'probe:daily:2026-12-01': probeDay(200),
  'probe:daily:2026-11-20': probeDay(9000), // outside the window
  'probe-degradation:monthly:2026-11': JSON.stringify({ byService: { claude: 2 }, noStatusByService: { claude: 1 }, events: [event('claude', '2026-11-30T03:00:00Z', true), event('claude', '2026-11-20T03:00:00Z', false)] }),
  'probe-degradation:monthly:2026-12': JSON.stringify({ byService: { openai: 1 }, noStatusByService: {}, events: [event('openai', '2026-12-02T03:00:00Z', false)] }),
  'vitals:history:2026-12-01': JSON.stringify({ count: 10, p75: { LCP: 1000 } }),
  'vitals:history:2026-12-02': JSON.stringify({ count: 30, p75: { LCP: 2000 } }),
  // 2026-12-05 (the window's last day) is not archived yet: it is built from the archiver's sources.
  'probe:24h': JSON.stringify({ snapshots: Array.from({ length: 12 }, (_, i) => ({
    t: `2026-12-05T${String(i).padStart(2, '0')}:00:00.000Z`,
    data: { claude: { status: 200, rtt: 150 }, openai: { status: 200, rtt: 300 }, gemini: { status: 200, rtt: 400 } },
  })) }),
  'vitals:2026-12-05': JSON.stringify({ count: 20, allValues: { LCP: Array(20).fill(3000) } }),
  'incident:history:claude': JSON.stringify([rec('a', { predictionSnapshots: [snapshot] as never }), rec('b'), rec('old', { resolvedAt: '2026-11-10T05:00:00.000Z' })]),
}

interface RunOpts { hookStatus?: number; cspStatus?: number; throwPrefix?: string; seed?: Record<string, string | null> }

async function runWeekly({ hookStatus = 200, cspStatus = 200, throwPrefix, seed = {} }: RunOpts = {}) {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(Date.parse(RUN_AT))
  const store = new Map<string, string>(Object.entries(SEED))
  for (const [k, v] of Object.entries(seed)) if (v === null) store.delete(k); else store.set(k, v)
  const kv = {
    get: async (key: string) => {
      if (throwPrefix && key.startsWith(throwPrefix)) throw new Error('kv down')
      return store.get(key) ?? null
    },
    getWithMetadata: async () => ({ value: null, metadata: null }),
    put: async (key: string, value: string) => { store.set(key, value) },
    delete: async (key: string) => { store.delete(key) },
    list: async () => ({ keys: [], list_complete: true, cacheStatus: null }),
  } as unknown as KVNamespace
  vi.mocked(fetchAllServices).mockResolvedValue({ raw: LATEST, enriched: LATEST, pageComponents: {}, upstreamFeeds: [], fetchStats: { maxInFlight: 0, answered: 0, timeouts: 0, httpErrors: 0, otherErrors: 0, waitingAtStartAnswered: 0, waitingAtStartTimeouts: 0 } })
  const cspSql: string[] = []
  const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    const body = typeof init?.body === 'string' ? init.body : ''
    if (body.includes(`index1 = '${CSP_VIOLATION_INDEX}'`)) {
      cspSql.push(body)
      if (cspStatus !== 200) return new Response('', { status: cspStatus })
      return new Response(JSON.stringify({ data: [{ directive: 'connect-src', blocked: 'www.google.com', n: 4 }] }))
    }
    if (url === 'https://example.invalid/hook' && body.includes('Weekly Briefing')) return new Response('', { status: hookStatus })
    return new Response('{}', { status: 200 })
  })
  await workerModule.scheduled({ scheduledTime: Date.parse(RUN_AT), cron: '*/5 * * * *' } as ScheduledEvent, {
    STATUS_CACHE: kv,
    DISCORD_WEBHOOK_URL: 'https://example.invalid/hook',
    CF_ACCOUNT_ID: 'acct',
    CF_ANALYTICS_TOKEN: 'tok',
  } as never, ctx)
  const briefings = fetchMock.mock.calls
    .filter((c) => c[0] === 'https://example.invalid/hook')
    .map((c) => (c[1] as RequestInit | undefined)?.body)
    .filter((b): b is string => typeof b === 'string' && b.includes('Weekly Briefing'))
    .map((b) => JSON.parse(b).embeds[0] as { title: string; description: string })
  return { briefing: briefings.map((e) => e.description).join('\n'), parts: briefings.map((e) => e.description), titles: briefings.map((e) => e.title), cspSql, marker: store.get('weekly-briefing:2026-12-06') }
}

describe('#2126 the weekly briefing carries the Ops section', () => {
  afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers() })

  it('builds each Ops line from its 7-day source', async () => {
    const { briefing, cspSql, marker } = await runWeekly()
    expect(briefing).toContain('🔧 **Ops**')
    expect(briefing).toContain('📈 **Uptime** (30d)\n   Best: Claude API 99.90%')
    expect(briefing).toContain('**API Response Time** (3d, daily p75 averaged)\n   Fastest: Claude API 150ms · OpenAI API 300ms')
    expect(briefing).toContain('Spikes: Claude API (6)')
    expect(briefing).toContain('**RTT Degradations (7d)** — 2 total · 1 not on official status pages')
    expect(briefing).toContain('LCP 2.17s')
    expect(briefing).toContain('n=60 over 3d')
    expect(briefing).toContain('🛡️ **CSP Violations** (7d): 4 — connect-src www.google.com ×4')
    expect(cspSql.some((sql) => sql.includes("INTERVAL '7' DAY"))).toBe(true)
    expect(briefing).toContain('Prediction snapshots: 1 of 2 resolved forecasts (7d)')
    expect(briefing).toContain('**AI Recovery Prediction Accuracy**')
    expect(marker).toBe('1')
  })

  it('writes no marker when Discord rejects the briefing', async () => {
    const { marker } = await runWeekly({ hookStatus: 400 })
    expect(marker).toBeUndefined()
  })

  it('says a failed CSP query and unreadable vitals are unreadable, not zero', async () => {
    expect((await runWeekly({ cspStatus: 500 })).briefing).toContain('🛡️ **CSP Violations** (7d): unreadable')
    expect((await runWeekly({ throwPrefix: 'vitals:' })).briefing).toContain('📊 **Web Vitals** (7d): unreadable')
  })

  it.each<[string, string]>([
    ['probe-degradation:', '📈 **RTT Degradations** (7d): unreadable'],
    ['incident:history:', '🎯 **AI Recovery Prediction Accuracy**: unreadable'],
  ])('says %s that cannot be read is unreadable', async (prefix, line) => {
    expect((await runWeekly({ throwPrefix: prefix })).briefing).toContain(line)
  })

  it('still sends the briefing when the probe window behind the last day cannot be read', async () => {
    const { briefing, marker } = await runWeekly({ throwPrefix: 'probe:24h' })
    expect(briefing).toContain('**API Response Time** (2d, daily p75 averaged)')
    expect(marker).toBe('1')
  })

  it('still sends the briefing when the archived probe days cannot be read', async () => {
    const { briefing, marker } = await runWeekly({ throwPrefix: 'probe:daily:' })
    expect(briefing).toContain('**API Response Time** (1d, daily p75 averaged)')
    expect(marker).toBe('1')
  })

  it('says vitals are unreadable when a day could not be read and the rest had no samples', async () => {
    const { briefing } = await runWeekly({ throwPrefix: 'vitals:history:2026-12-01', seed: { 'vitals:history:2026-12-02': null, 'vitals:2026-12-05': null } })
    expect(briefing).toContain('📊 **Web Vitals** (7d): unreadable')
  })

  it('says a week without vitals samples has none', async () => {
    const { briefing } = await runWeekly({ seed: { 'vitals:history:2026-12-01': null, 'vitals:history:2026-12-02': null, 'vitals:2026-12-05': null } })
    expect(briefing).toContain('📊 **Web Vitals** (7d): no samples')
  })

  it('sends a briefing over the description cap in parts, each within it, and then writes the marker', async () => {
    const events = SERVICES.flatMap((svc) => Array.from({ length: 2 }, (_, i) => event(svc.id, `2026-12-0${i + 1}T03:00:00Z`, i === 0)))
    const { parts, titles, briefing, marker } = await runWeekly({ seed: { 'probe-degradation:monthly:2026-12': JSON.stringify({ byService: {}, noStatusByService: {}, events }) } })
    expect(parts.length).toBeGreaterThan(1)
    expect(titles).toEqual(parts.map((_, i) => `📋 Weekly Briefing (2026-11-29 ~ 2026-12-05) (${i + 1}/${parts.length})`))
    for (const p of parts) expect(p.length).toBeLessThanOrEqual(4096)
    for (const svc of SERVICES) expect([svc.id, briefing.includes(`   ${svc.name}: `)]).toEqual([svc.id, true])
    expect(marker).toBe('1')
  })
})
