// #2209 — one SpaceXSI event published on status.x.ai and on Cursor's page raises one alert.
import { describe, it, expect, vi, afterEach } from 'vitest'
import type { Incident, ServiceConfig, ServiceStatus } from '../types'
import { TEST_TIMEOUT_MS } from './helpers/unreadable-source'

vi.mock('../services', async () => {
  const actual = await vi.importActual<typeof import('../services')>('../services')
  return { ...actual, fetchAllServices: vi.fn() }
})

import workerModule from '../index'
import { SERVICES, CACHE_KEY, fetchAllServices, fetchService } from '../services'
import { buildIncidentAlerts, mergeCrossEventAlerts } from '../alerts'
import { mergeXaiRegionalIncidents, stampXaiCrossEventKeys } from '../xai-regions'

const START = '2026-12-21T06:42:03.000Z'
const NOW = Date.parse('2026-12-21T06:47:00.000Z')
const EVENT = 'Degraded performance on Grok 4.7 Coding'
const TEXT = 'We are investigating degraded performance and elevated errors on Grok 4.7 Coding.'

const inc = (id: string, title: string, over: Partial<Incident> = {}): Incident => ({
  id, title, status: 'investigating', impact: 'minor', startedAt: START, resolvedAt: null, duration: null,
  timeline: [{ stage: 'investigating', text: TEXT, at: START }], ...over,
} as Incident)
const xaiInc = (over: Partial<Incident> = {}) => mergeXaiRegionalIncidents([inc('raw', `[Grok API: Chat] ${EVENT}`, over)])[0]
const cursorInc = (over: Partial<Incident> = {}) => stampXaiCrossEventKeys([inc('ps_50d85c976539a3d4', EVENT, { impact: null, ...over })])[0]

const roster = (incidents: Record<string, Incident[]>, status = 'degraded'): ServiceStatus[] => SERVICES.map((s) => ({
  id: s.id, name: s.name, provider: s.provider, category: s.category, latency: null, uptime30d: null,
  status: incidents[s.id] ? status : 'operational', incidents: incidents[s.id] ?? [], lastChecked: START,
} as unknown as ServiceStatus))
const alertsFor = (services: ServiceStatus[], alerted = new Map<string, Set<string>>()) =>
  mergeCrossEventAlerts(buildIncidentAlerts(services as never, alerted, NOW), services as never)
const resolved = (min: number): Partial<Incident> => ({
  status: 'resolved', resolvedAt: new Date(Date.parse(START) + min * 60_000).toISOString(), duration: `${min}m`,
})
const announced = () => new Map([[xaiInc().id, new Set(['xai'])], [cursorInc().id, new Set(['cursor'])]])

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks() })

describe('mergeCrossEventAlerts (#2209)', () => {
  it('sends one New Incident alert naming both cards and keeping both dedup keys', () => {
    const alerts = alertsFor(roster({ xai: [xaiInc()], cursor: [cursorInc()] }))
    expect(alerts).toHaveLength(1)
    expect(alerts[0].title).toBe('🟡 SpaceXSI API, Grok Build (Cursor) — New Incident')
    expect(alerts[0].svcIds).toEqual(['xai', 'cursor'])
    expect(alerts[0].key).toBe(`alerted:new:${xaiInc().id}`)
    expect(alerts[0]._mergedKeys).toEqual([`alerted:new:${xaiInc().id}`, `alerted:new:${cursorInc().id}`])
    expect(alerts[0]._eventRosters).toEqual({ [`alerted:new:${xaiInc().id}`]: ['xai'], [`alerted:new:${cursorInc().id}`]: ['cursor'] })
  })

  it('takes the dot, colour and impact line from the worst member', () => {
    const [alert] = alertsFor(roster({ xai: [xaiInc()], cursor: [cursorInc({ impact: 'major' })] }))
    expect(alert.title.startsWith('🔴')).toBe(true)
    expect(alert.color).toBe(0xED4245)
    expect(alert.impactText).toContain('🔴')
  })

  it('suggests a fallback for every affected card', () => {
    const [alert] = alertsFor(roster({ xai: [xaiInc()], cursor: [cursorInc()] }))
    expect(alert.fallbackText).toContain('LLM')
    expect(alert.fallbackText).toContain('Coding Agent')
  })

  it('suggests nothing for a card that still reads operational', () => {
    const services = roster({ xai: [xaiInc()], cursor: [cursorInc()] }).map((s) => (s.id === 'cursor' ? { ...s, status: 'operational' as const } : s))
    const [alert] = alertsFor(services)
    expect(alert.svcIds).toEqual(['xai', 'cursor'])
    expect(alert.fallbackText).toContain('LLM')
    expect(alert.fallbackText).not.toContain('Coding Agent')
  })

  it('suggests none while every affected card still reads operational', () => {
    const [alert] = alertsFor(roster({ xai: [xaiInc()], cursor: [cursorInc()] }, 'operational'))
    expect(alert.svcIds).toEqual(['xai', 'cursor'])
    expect(alert.fallbackText).toBe('')
  })

  it('omits an unknown duration from the merged resolution', () => {
    const unknown = (i: Incident) => ({ ...i, duration: null })
    const alerts = alertsFor(roster({ xai: [unknown(xaiInc(resolved(30)))], cursor: [unknown(cursorInc(resolved(30)))] }), announced())
    expect(alerts.map((x) => x.title)).toEqual(['🟢 SpaceXSI API, Grok Build (Cursor) — Incident Resolved'])
  })

  it('leaves a different title or a different start as two alerts', () => {
    const later = '2026-12-21T06:42:04.000Z'
    expect(alertsFor(roster({ xai: [xaiInc()], cursor: [cursorInc({ startedAt: later })] }))).toHaveLength(2)
    expect(alertsFor(roster({ xai: [xaiInc()], cursor: [cursorInc({ title: 'IDE sign-in errors' })] }))).toHaveLength(2)
  })

  it('does not merge two incidents of one service', () => {
    const twin = { ...cursorInc(), id: 'ps_twin' }
    expect(alertsFor(roster({ cursor: [cursorInc(), twin] }))).toHaveLength(2)
  })

  it('names only the half that resolved while the other is still open', () => {
    const alerts = alertsFor(roster({ xai: [xaiInc(resolved(30))], cursor: [cursorInc()] }), announced())
    expect(alerts.map((a) => a.title)).toEqual(['🟢 SpaceXSI API — Incident Resolved (30m)'])
    expect(alerts[0]._mergedKeys).toBeUndefined()
  })

  it('merges two resolutions of one cycle and reports the later end', () => {
    const alerts = alertsFor(roster({ xai: [xaiInc(resolved(30))], cursor: [cursorInc(resolved(33))] }), announced())
    expect(alerts.map((a) => a.title)).toEqual(['🟢 SpaceXSI API, Grok Build (Cursor) — Incident Resolved (33m)'])
  })
})

describe('mergeCrossEventAlerts keeps apart (#2209)', () => {
  it('a resolved half and a half first seen in the same cycle', () => {
    const alerts = alertsFor(roster({ xai: [xaiInc(resolved(4))], cursor: [cursorInc()] }), new Map([[xaiInc().id, new Set(['xai'])]]))
    expect(alerts.map((a) => a.title).sort()).toEqual(['🟡 Grok Build (Cursor) — New Incident', '🟢 SpaceXSI API — Incident Resolved (4m)'].sort())
  })

  it('advisories', () => {
    const title = 'Usage limits depleting faster than expected'
    const alerts = alertsFor(roster({
      xai: [mergeXaiRegionalIncidents([inc('raw', `[Grok API: Chat] ${title}`)])[0]],
      cursor: stampXaiCrossEventKeys([inc('ps_adv', title)]),
    }))
    expect(alerts.map((a) => a.title)).toEqual(['ℹ️ SpaceXSI API — Advisory', 'ℹ️ Grok Build (Cursor) — Advisory'])
  })

  it('a card joining an incident already alerted on another card', () => {
    const alerts = alertsFor(roster({ xai: [xaiInc()], grokbot: [cursorInc()], cursor: [cursorInc()] }), new Map([[cursorInc().id, new Set(['grokbot'])]]))
    expect(alerts.map((a) => a.title)).toEqual(['🟡 SpaceXSI API — New Incident', '🟡 Grok Build (Cursor) — Now Affected'])
  })

  it('an alert another merge already collapsed, with its keys intact', () => {
    const services = roster({ xai: [xaiInc()], cursor: [cursorInc()] }) as never
    const [xai, cursor] = buildIncidentAlerts(services, new Map(), NOW)
    const collapsed = { ...xai, _mergedKeys: [xai.key, 'alerted:new:other-region'] }
    expect(mergeCrossEventAlerts([collapsed, cursor], services)).toEqual([collapsed, cursor])
  })
})

describe('#2209 — wiring', () => {
  it.each(['cursor', 'grokbot'])('fetchService gives %s incidents the key the xAI card carries', async (id) => {
    const cfg = SERVICES.find((s) => s.id === id) as ServiceConfig
    const component = { id: cfg.statusComponentId!, name: id === 'cursor' ? 'IDE' : 'Grok Bot', status: 'degraded_performance' }
    const raw = {
      id: 'ps_50d85c976539a3d4', name: EVENT, status: 'investigating', impact: 'minor',
      created_at: START, started_at: START, updated_at: START, resolved_at: null, components: [component],
      incident_updates: [{ id: 'u1', status: 'investigating', body: TEXT, created_at: START, display_at: START, affected_components: [{ code: component.id, name: component.name, old_status: 'operational', new_status: 'degraded_performance' }] }],
    }
    vi.stubGlobal('fetch', vi.fn(async () => new Response('', { status: 200 })))
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const svc = await fetchService(cfg, {
      summary: { status: { indicator: 'minor', description: '' }, components: [component], incidents: [raw] } as never,
      incidents: { incidents: [raw] } as never,
    } as never, undefined, {})
    expect(svc.incidents.map((i) => i.crossEventKey)).toEqual([xaiInc().crossEventKey])
  })

  it('scheduled() posts one alert and rosters each incident under its own card only', async () => {
    const start = new Date(Date.now() - 4 * 60_000).toISOString()
    const xai = xaiInc({ startedAt: start })
    const cursor = cursorInc({ startedAt: start })
    const live = roster({ xai: [xai], cursor: [cursor] })
    const hook = 'https://example.invalid/hook'
    const store = new Map([[CACHE_KEY, JSON.stringify({ services: live, upstreamFeeds: [], cachedAt: new Date().toISOString() })]])
    const kv = {
      get: async (k: string) => store.get(k) ?? null,
      getWithMetadata: async () => ({ value: null, metadata: null }),
      put: async (k: string, v: string) => { store.set(k, v) },
      delete: async (k: string) => { store.delete(k) },
      list: async ({ prefix }: { prefix: string }) => ({ keys: [...store.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })), list_complete: true, cacheStatus: null }),
    }
    for (const m of ['log', 'warn', 'error'] as const) vi.spyOn(console, m).mockImplementation(() => {})
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (u) =>
      String(u).startsWith(hook) ? new Response(null, { status: 204 }) : new Response('', { status: 503 }))
    vi.mocked(fetchAllServices).mockResolvedValue({ raw: live, enriched: live, pageComponents: {}, upstreamFeeds: [], fetchStats: { maxInFlight: 0, answered: 0, timeouts: 0, httpErrors: 0, otherErrors: 0, waitingAtStartAnswered: 0, waitingAtStartTimeouts: 0 } })
    const cycle = () => workerModule.scheduled(
      { scheduledTime: Date.now(), cron: '*/5 * * * *' } as ScheduledEvent,
      { STATUS_CACHE: kv, DISCORD_WEBHOOK_URL: hook } as never,
      { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext)
    const posts = () => fetchSpy.mock.calls.filter(([u]) => String(u).startsWith(hook)).map(([, i]) => String((i as RequestInit).body)).filter((b) => b.includes('New Incident'))
    await cycle()
    expect(posts()).toHaveLength(1)
    expect(posts()[0]).toContain('SpaceXSI API, Grok Build (Cursor) — New Incident')
    expect(JSON.parse(store.get(`alerted:new:${xai.id}`)!)).toEqual(['xai'])
    expect(JSON.parse(store.get(`alerted:new:${cursor.id}`)!)).toEqual(['cursor'])
    await cycle()
    expect(posts()).toHaveLength(1)
  }, TEST_TIMEOUT_MS)
})
