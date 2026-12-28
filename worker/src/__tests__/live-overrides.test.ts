// #2165 — operator duration overrides on the live serving path: the incident list the dashboard
// reads and the Score computed over it, while the cron's own list and the accumulator keep the
// provider's values.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import type { Incident, ServiceStatus } from '../types'
import { TEST_TIMEOUT_MS } from './helpers/unreadable-source'

vi.mock('../services', async () => {
  const actual = await vi.importActual<typeof import('../services')>('../services')
  return { ...actual, fetchAllServices: vi.fn() }
})

import workerModule from '../index'
import { SERVICES, CACHE_KEY, fetchAllServices } from '../services'
import { readStatusAnalyses } from '../analysis-reads'
import { OVERRIDES_KEY, applyOverridesToIncidents, applyOverridesToServices, readOverrides, invalidateOverrideCache, type DurationOverride } from '../overrides'

const ID = 'c98f0978-bea6-4f0a-8916-d98c859c0d77'
// Production `/api/status/cached` row on 2026-12-11: the first update backdated to the internal start.
const BACKDATED: Incident = {
  id: ID, title: 'Increased network latency on models', status: 'resolved', impact: 'minor',
  startedAt: '2026-12-09T19:45:00.000Z', resolvedAt: '2026-12-10T16:54:00.000Z', duration: '21h 9m',
  timeline: [{ stage: 'investigating', text: "We're observing degraded model latency and are working to address performance", at: '2026-12-09T19:45:00.000Z' }],
} as Incident
const PIN: DurationOverride = { id: ID, durationMin: 23, startedAt: '2026-12-10T16:31:00.000Z' }

describe('applyOverridesToIncidents', () => {
  it.each<[string, Partial<Incident>, DurationOverride, Partial<Incident>]>([
    ['stated start in the same month moves the start', {}, PIN,
      { startedAt: '2026-12-10T16:31:00.000Z', resolvedAt: '2026-12-10T16:54:00.000Z', duration: '23m', durationPinned: true }],
    ['no stated start keeps the stored start', {}, { id: ID, durationMin: 23 },
      { startedAt: '2026-12-09T19:45:00.000Z', resolvedAt: '2026-12-09T20:08:00.000Z', duration: '23m' }],
    ['a stated start in another month is not taken', {}, { id: ID, durationMin: 90, startedAt: '2026-11-30T23:00:00.000Z' },
      { startedAt: '2026-12-09T19:45:00.000Z', resolvedAt: '2026-12-09T21:15:00.000Z', duration: '1h 30m' }],
    ['a stated start clears startUnknown and zeroLengthRecord', { startUnknown: true, zeroLengthRecord: true }, PIN,
      { startedAt: '2026-12-10T16:31:00.000Z', resolvedAt: '2026-12-10T16:54:00.000Z', duration: '23m', startUnknown: undefined, zeroLengthRecord: undefined }],
  ])('%s', (_name, patch, override, expected) => {
    const [out] = applyOverridesToIncidents([{ ...BACKDATED, ...patch }], [override])
    for (const [k, v] of Object.entries(expected)) expect(out[k as keyof Incident]).toEqual(v)
    expect(out.timeline).toEqual(BACKDATED.timeline)
  })

  it.each<[string, Partial<Incident>, DurationOverride[]]>([
    ['an empty list', {}, []],
    ['an unlisted id', {}, [{ id: 'other', durationMin: 5 }]],
    ['a still-open incident', { status: 'investigating', resolvedAt: null, duration: null }, [PIN]],
    ['a startUnknown incident with no stated start', { startUnknown: true }, [{ id: ID, durationMin: 23 }]],
    ['an unparseable startedAt', { startedAt: 'not a date' }, [{ id: ID, durationMin: 23 }]],
  ])('returns the same array for %s', (_name, patch, list) => {
    const input = [{ ...BACKDATED, ...patch }]
    expect(applyOverridesToIncidents(input, list)).toBe(input)
  })
})

describe('applyOverridesToServices', () => {
  it('pins an incident in incidentsBeyondFeed and leaves other services as the same objects', () => {
    const other = { id: 'claude', incidents: [] } as unknown as ServiceStatus
    const mistral = { id: 'mistral', incidents: [], incidentsBeyondFeed: [BACKDATED] } as unknown as ServiceStatus
    const out = applyOverridesToServices([other, mistral], [PIN])
    expect(out[0]).toBe(other)
    expect(out[1].incidents).toBe(mistral.incidents)
    expect(out[1].incidentsBeyondFeed?.[0].duration).toBe('23m')
    const unchanged = [other]
    expect(applyOverridesToServices(unchanged, [PIN])).toBe(unchanged)
  })
})

describe('readStatusAnalyses on a pinned incident', () => {
  it('serves the pinned end as the analysis resolvedAt, and leaves an unpinned one as stored', async () => {
    const stamped = '2026-12-10T16:55:12.000Z'
    const kv = { get: async (k: string) => (k.startsWith('ai:analysis:') ? JSON.stringify({ summary: 's', resolvedAt: stamped }) : null) } as unknown as KVNamespace
    const at = Date.parse('2026-12-10T17:30:00.000Z')
    const svc = (incidents: Incident[]) => [{ id: 'mistral', status: 'operational', incidents }]
    const pinned = await readStatusAnalyses(kv, svc(applyOverridesToIncidents([BACKDATED], [PIN])), at)
    const plain = await readStatusAnalyses(kv, svc([BACKDATED]), at)
    expect(pinned.aiAnalysis.mistral[0].resolvedAt).toBe('2026-12-10T16:54:00.000Z')
    expect(plain.aiAnalysis.mistral[0].resolvedAt).toBe(stamped)
  })
})

describe('readOverrides', () => {
  beforeEach(() => invalidateOverrideCache())

  function kvWith(values: Array<string | Error>) {
    let n = 0
    const get = vi.fn(async () => { const v = values[Math.min(n++, values.length - 1)]; if (v instanceof Error) throw v; return v })
    return { kv: { get } as unknown as KVNamespace, get }
  }

  it('reads KV once per 60 s and again after', async () => {
    const { kv, get } = kvWith([JSON.stringify([PIN]), '[]'])
    expect(await readOverrides(kv, 0)).toEqual([PIN])
    expect(await readOverrides(kv, 59_999)).toEqual([PIN])
    expect(get).toHaveBeenCalledTimes(1)
    expect(await readOverrides(kv, 60_000)).toEqual([])
    expect(get).toHaveBeenCalledTimes(2)
  })

  it('drops a row the list normalizer rejects, so a corrupt value cannot reach the apply step', async () => {
    const { kv } = kvWith([JSON.stringify([{ id: ID }, PIN])])
    expect(await readOverrides(kv, 0)).toEqual([PIN])
  })

  it('keeps the last list on a failed read, and returns none when there is no last list', async () => {
    const { kv } = kvWith([JSON.stringify([PIN]), new Error('KV 503')])
    expect(await readOverrides(kv, 0)).toEqual([PIN])
    expect(await readOverrides(kv, 60_000)).toEqual([PIN])
    invalidateOverrideCache()
    expect(await readOverrides(kvWith([new Error('KV 503')]).kv, 0)).toEqual([])
  })
})

const OPERATIONAL: ServiceStatus[] = SERVICES.map(s => ({ id: s.id, name: s.name, status: 'operational', incidents: [] } as unknown as ServiceStatus))
const SERVICES_WITH_INCIDENT = OPERATIONAL.map(s => (s.id === 'mistral' ? { ...s, incidents: [BACKDATED] } : s)) as unknown as ServiceStatus[]

function makeKv(seed: Record<string, string>, unreadable: string[] = []) {
  const store = new Map<string, string>(Object.entries(seed))
  const kv = {
    get: async (key: string) => { if (unreadable.includes(key)) throw new Error('KV 503'); return store.get(key) ?? null },
    getWithMetadata: async (key: string) => ({ value: store.get(key) ?? null, metadata: null }),
    put: async (key: string, value: string) => { store.set(key, value) },
    delete: async (key: string) => { store.delete(key) },
    list: async ({ prefix }: { prefix: string }) => ({ keys: [...store.keys()].filter(k => k.startsWith(prefix)).map(name => ({ name })), list_complete: true, cacheStatus: null }),
  } as unknown as KVNamespace
  return { kv, store }
}

function quietConsole() {
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
}

const NOW = Date.parse('2026-12-11T03:00:00.000Z')

describe('#2165 — served routes', () => {
  beforeEach(() => {
    invalidateOverrideCache()
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
    ;(globalThis as unknown as { caches: unknown }).caches = { default: { match: async () => undefined, put: async () => {} } }
    quietConsole()
  })
  afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers() })

  async function get(path: string, seed: Record<string, string>, unreadable: string[] = [], kvIn?: KVNamespace) {
    const kv = kvIn ?? makeKv({ [CACHE_KEY]: JSON.stringify({ services: SERVICES_WITH_INCIDENT, cachedAt: new Date(NOW).toISOString() }), ...seed }, unreadable).kv
    const pending: Promise<unknown>[] = []
    const res = await workerModule.fetch(
      new Request(`https://example.com${path}`),
      { ALLOWED_ORIGIN: '*', STATUS_CACHE: kv } as never,
      { waitUntil: (p: Promise<unknown>) => { pending.push(p.catch(() => {})) }, passThroughOnException: () => {} } as never,
    )
    await Promise.all(pending)
    const body = await res.json() as { services: Array<ServiceStatus & { scoreBreakdown?: { incidents: number } }> }
    return body.services.find((s) => s.id === 'mistral')!
  }

  it('/api/status/cached serves the pinned incident and scores it', async () => {
    const plain = await get('/api/status/cached', {})
    invalidateOverrideCache()
    const pinned = await get('/api/status/cached', { [OVERRIDES_KEY]: JSON.stringify([PIN]) })
    expect(plain.incidents[0]).toMatchObject({ startedAt: BACKDATED.startedAt, duration: '21h 9m' })
    expect(pinned.incidents[0]).toMatchObject({ startedAt: '2026-12-10T16:31:00.000Z', resolvedAt: '2026-12-10T16:54:00.000Z', duration: '23m' })
    expect(pinned.scoreBreakdown!.incidents).toBeGreaterThan(plain.scoreBreakdown!.incidents)
  }, TEST_TIMEOUT_MS)

  it('an admin add shows on this isolate\'s next cached read, inside the 60 s cache', async () => {
    const { kv } = makeKv({ [CACHE_KEY]: JSON.stringify({ services: SERVICES_WITH_INCIDENT, cachedAt: new Date(NOW).toISOString() }) })
    expect((await get('/api/status/cached', {}, [], kv)).incidents[0].duration).toBe('21h 9m')
    const res = await workerModule.fetch(
      new Request('https://example.com/api/admin/duration-override', {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Admin-Key': 'k' },
        body: JSON.stringify({ action: 'add', id: ID, durationMin: 23, startedAt: PIN.startedAt }),
      }),
      { ALLOWED_ORIGIN: '*', STATUS_CACHE: kv, ADMIN_API_KEY: 'k' } as never,
      { waitUntil: () => {}, passThroughOnException: () => {} } as never,
    )
    expect(res.status).toBe(200)
    expect((await get('/api/status/cached', {}, [], kv)).incidents[0].duration).toBe('23m')
  }, TEST_TIMEOUT_MS)

  it('/api/status/cached serves the provider values when the list cannot be read', async () => {
    const svc = await get('/api/status/cached', {}, [OVERRIDES_KEY])
    expect(svc.incidents[0]).toMatchObject({ startedAt: BACKDATED.startedAt, duration: '21h 9m' })
  }, TEST_TIMEOUT_MS)

  it('/api/status serves the pinned incident', async () => {
    vi.mocked(fetchAllServices).mockResolvedValue({ raw: SERVICES_WITH_INCIDENT, enriched: SERVICES_WITH_INCIDENT, pageComponents: {}, upstreamFeeds: [], fetchStats: { maxInFlight: 0, answered: 0, timeouts: 0, httpErrors: 0, otherErrors: 0, waitingAtStartAnswered: 0, waitingAtStartTimeouts: 0 } })
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response('', { status: 503 }))
    const svc = await get('/api/status', { [OVERRIDES_KEY]: JSON.stringify([PIN]) })
    expect(svc.incidents[0]).toMatchObject({ startedAt: '2026-12-10T16:31:00.000Z', duration: '23m' })
  }, TEST_TIMEOUT_MS)
})

describe('#2165 — the cron keeps the provider values', () => {
  afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers() })

  it('accumulates the unpinned duration into incidents:monthly', async () => {
    invalidateOverrideCache()
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
    quietConsole()
    const { kv, store } = makeKv({ [OVERRIDES_KEY]: JSON.stringify([PIN]), [CACHE_KEY]: JSON.stringify({ services: SERVICES_WITH_INCIDENT, upstreamFeeds: [], cachedAt: new Date(NOW).toISOString() }) })
    const HOOK = 'https://example.invalid/hook'
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: RequestInfo | URL) => (
      String(input).startsWith(HOOK) ? new Response(JSON.stringify({ id: '1' }), { status: 200 }) : new Response('', { status: 503 })
    ))
    vi.mocked(fetchAllServices).mockResolvedValue({ raw: SERVICES_WITH_INCIDENT, enriched: SERVICES_WITH_INCIDENT, pageComponents: {}, upstreamFeeds: [], fetchStats: { maxInFlight: 0, answered: 0, timeouts: 0, httpErrors: 0, otherErrors: 0, waitingAtStartAnswered: 0, waitingAtStartTimeouts: 0 } })
    await workerModule.scheduled({ scheduledTime: NOW, cron: '*/5 * * * *' } as ScheduledEvent, { STATUS_CACHE: kv, DISCORD_WEBHOOK_URL: HOOK } as never, { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext)
    const monthly = JSON.parse(store.get('incidents:monthly:2026-12')!) as { services: Record<string, { durations: Record<string, number> }> }
    expect(monthly.services.mistral.durations[ID]).toBe(1269)
  }, TEST_TIMEOUT_MS)
})

describe('#2165 — the month-end archive scores the pinned list', () => {
  afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers() })

  async function archivedMistralScore(overrides: DurationOverride[]) {
    invalidateOverrideCache()
    const at = Date.parse('2027-01-01T12:07:00.000Z')
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(at)
    quietConsole()
    const services = SERVICES_WITH_INCIDENT.map(s => (s.id === 'mistral' ? { ...s, uptime30d: 99.5 } : s)) as ServiceStatus[]
    const { kv, store } = makeKv({
      [OVERRIDES_KEY]: JSON.stringify(overrides),
      [CACHE_KEY]: JSON.stringify({ services, upstreamFeeds: [], cachedAt: new Date(at).toISOString() }),
    })
    const HOOK = 'https://example.invalid/hook'
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response('{}', { status: 200 }))
    vi.mocked(fetchAllServices).mockResolvedValue({ raw: services, enriched: services, pageComponents: {}, upstreamFeeds: [], fetchStats: { maxInFlight: 0, answered: 0, timeouts: 0, httpErrors: 0, otherErrors: 0, waitingAtStartAnswered: 0, waitingAtStartTimeouts: 0 } })
    await workerModule.scheduled({ scheduledTime: at, cron: '*/5 * * * *' } as ScheduledEvent, { STATUS_CACHE: kv, DISCORD_WEBHOOK_URL: HOOK } as never, { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext)
    const archive = JSON.parse(store.get('archive:monthly:2026-12')!) as { services: Record<string, { score: number | null }> }
    vi.restoreAllMocks()
    vi.useRealTimers()
    return archive.services.mistral.score
  }

  async function rebuiltMistralScore(overrides: DurationOverride[]) {
    invalidateOverrideCache()
    const at = Date.parse('2027-01-01T12:07:00.000Z')
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(at)
    quietConsole()
    const services = SERVICES_WITH_INCIDENT.map(s => (s.id === 'mistral' ? { ...s, uptime30d: 99.5 } : s)) as ServiceStatus[]
    const { kv, store } = makeKv({
      [OVERRIDES_KEY]: JSON.stringify(overrides),
      [CACHE_KEY]: JSON.stringify({ services, upstreamFeeds: [], cachedAt: new Date(at).toISOString() }),
    })
    const res = await workerModule.fetch(
      new Request('https://example.com/api/admin/rebuild-archive', {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Admin-Key': 'k' },
        body: JSON.stringify({ month: '2026-12', resnapshot: true, force: true }),
      }),
      { ALLOWED_ORIGIN: '*', STATUS_CACHE: kv, ADMIN_API_KEY: 'k' } as never,
      { waitUntil: () => {}, passThroughOnException: () => {} } as never,
    )
    expect(res.status).toBe(200)
    const archive = JSON.parse(store.get('archive:monthly:2026-12')!) as { services: Record<string, { score: number | null }> }
    vi.restoreAllMocks()
    vi.useRealTimers()
    return archive.services.mistral.score
  }

  it('the rebuilt score moves with the override too', async () => {
    const plain = await rebuiltMistralScore([])
    const pinned = await rebuiltMistralScore([PIN])
    expect(plain).not.toBeNull()
    expect(pinned!).toBeGreaterThan(plain!)
  }, TEST_TIMEOUT_MS)

  it('the archived score moves with the override, as the live Score does', async () => {
    const plain = await archivedMistralScore([])
    const pinned = await archivedMistralScore([PIN])
    expect(plain).not.toBeNull()
    expect(pinned!).toBeGreaterThan(plain!)
  }, TEST_TIMEOUT_MS)
})
