// #2158 — a new Mistral incident driven through the real `scheduled()` handler: it alerts on first
// sight, and an operator alert follows when no mail-woken read preceded it.

import { describe, it, expect, vi, afterEach } from 'vitest'
import type { ServiceStatus } from '../services'
import { TEST_TIMEOUT_MS } from './helpers/unreadable-source'

vi.mock('../services', async () => {
  const actual = await vi.importActual<typeof import('../services')>('../services')
  return { ...actual, fetchAllServices: vi.fn() }
})

import workerModule from '../index'
import { SERVICES, CACHE_KEY, fetchAllServices } from '../services'
import { MISTRAL_WAKE_READ_KEY } from '../mistral-email'

const HOOK = 'https://example.invalid/hook'
const NOW = Date.parse('2026-12-10T15:50:00.000Z')
const event = { scheduledTime: NOW, cron: '*/5 * * * *' } as ScheduledEvent
const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext
const OPERATIONAL: ServiceStatus[] = SERVICES.map(s => ({ id: s.id, name: s.name, status: 'operational', incidents: [] } as unknown as ServiceStatus))
const active = {
  id: 'c98f0978-bea6-4f0a-8916-d98c859c0d77', title: 'Increased network latency on models', status: 'investigating', impact: 'minor',
  startedAt: '2026-12-10T15:23:00.000Z', resolvedAt: null, duration: null,
  timeline: [{ stage: 'investigating', text: "We're observing degraded model latency and are working to address performance", at: '2026-12-10T15:23:00.000Z' }],
}
const services = OPERATIONAL.map(s => (s.id === 'mistral' ? { ...s, status: 'degraded', incidents: [active] } : s)) as unknown as ServiceStatus[]

async function run(seed: Record<string, string>, unreadable: string[] = []) {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(NOW)
  const store = new Map<string, string>(Object.entries(seed))
  store.set(CACHE_KEY, JSON.stringify({ services, upstreamFeeds: [], cachedAt: new Date().toISOString() }))
  const kv = {
    get: async (key: string) => { if (unreadable.includes(key)) throw new Error('KV 503'); return store.get(key) ?? null },
    getWithMetadata: async () => ({ value: null, metadata: null }),
    put: async (key: string, value: string) => { store.set(key, value) },
    delete: async (key: string) => { store.delete(key) },
    list: async ({ prefix }: { prefix: string }) => ({ keys: [...store.keys()].filter(k => k.startsWith(prefix)).map(name => ({ name })), list_complete: true, cacheStatus: null }),
  } as unknown as KVNamespace
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
  const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: RequestInfo | URL) => {
    const url = String(input)
    if (url === `${HOOK}?wait=true`) return new Response(JSON.stringify({ id: '1' }), { status: 200 })
    if (url.startsWith(HOOK)) return new Response(null, { status: 204 })
    return new Response('', { status: 503 })
  })
  vi.mocked(fetchAllServices).mockResolvedValue({ raw: services, enriched: services, pageComponents: {}, upstreamFeeds: [], fetchStats: { maxInFlight: 0, answered: 0, timeouts: 0, httpErrors: 0, otherErrors: 0, waitingAtStartAnswered: 0, waitingAtStartTimeouts: 0 } })
  await workerModule.scheduled(event, { STATUS_CACHE: kv, DISCORD_WEBHOOK_URL: HOOK } as never, ctx)
  return fetchSpy.mock.calls
    .filter(([u]) => String(u).startsWith(HOOK))
    .map(([, init]) => JSON.parse(String((init as RequestInit).body)).embeds?.[0] as { title: string; description: string } | undefined)
    .filter((e): e is { title: string; description: string } => e !== undefined)
}

describe('#2158 — Mistral new incident through the cron', () => {
  afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers() })

  it('alerts a minor incident on first sight, and reports the missing mail wake', async () => {
    const embeds = await run({})
    expect(embeds.filter((e) => e.title.includes('Mistral API — New Incident'))).toHaveLength(1)
    const miss = embeds.filter((e) => e.title === '⚠️ Mistral mail wake missed')
    expect(miss).toHaveLength(1)
    expect(miss[0].description).toContain(active.id)
  }, TEST_TIMEOUT_MS)

  it('sends no wake-miss alert when a mail-woken read ran in the hour before', async () => {
    const embeds = await run({ [MISTRAL_WAKE_READ_KEY]: new Date(NOW - 26 * 60_000).toISOString() })
    expect(embeds.filter((e) => e.title.includes('Mistral API — New Incident'))).toHaveLength(1)
    expect(embeds.filter((e) => e.title === '⚠️ Mistral mail wake missed')).toHaveLength(0)
  }, TEST_TIMEOUT_MS)

  it('sends no wake-miss alert when the marker cannot be read', async () => {
    const embeds = await run({}, [MISTRAL_WAKE_READ_KEY])
    expect(embeds.filter((e) => e.title.includes('Mistral API — New Incident'))).toHaveLength(1)
    expect(embeds.filter((e) => e.title === '⚠️ Mistral mail wake missed')).toHaveLength(0)
  }, TEST_TIMEOUT_MS)

  it('reports the wake as missed when the last woken read is over an hour old', async () => {
    const embeds = await run({ [MISTRAL_WAKE_READ_KEY]: new Date(NOW - 61 * 60_000).toISOString() })
    expect(embeds.filter((e) => e.title === '⚠️ Mistral mail wake missed')).toHaveLength(1)
  }, TEST_TIMEOUT_MS)
})
