import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ServiceStatus } from '../services'
import { TEST_TIMEOUT_MS } from './helpers/unreadable-source'

vi.mock('../services', async () => ({
  ...await vi.importActual<typeof import('../services')>('../services'), fetchAllServices: vi.fn(),
}))
vi.mock('../duration-audit', async () => {
  const actual = await vi.importActual<typeof import('../duration-audit')>('../duration-audit')
  return { ...actual, runDurationAudit: vi.fn(actual.runDurationAudit) }
})
import worker from '../index'
import { SERVICES, CACHE_KEY, fetchAllServices } from '../services'
import { DURATION_AUDIT_KEY, runDurationAudit } from '../duration-audit'
import { OVERRIDES_KEY } from '../overrides'

afterEach(() => vi.restoreAllMocks())

describe('scheduled duration audit integration', () => {
  it('runs independently of the daily summary marker, and its failure cannot block collection', async () => {
    const live: ServiceStatus[] = SERVICES.map(s => ({ id: s.id, name: s.name, provider: s.provider, category: s.category, status: 'operational', incidents: [], latency: null, uptime30d: null, lastChecked: new Date().toISOString() }))
    const store = new Map<string, string>([
      [CACHE_KEY, JSON.stringify({ services: live, cachedAt: new Date().toISOString() })],
      [OVERRIDES_KEY, JSON.stringify([{ id: 'integration', durationMin: 18 }])],
      ['daily-summary:2026-12-12', '1'],
    ])
    const kv = {
      get: async (key: string) => store.get(key) ?? null,
      getWithMetadata: async () => ({ value: null, metadata: null }),
      put: async (key: string, value: string) => { store.set(key, value) },
      delete: async (key: string) => { store.delete(key) },
      list: async ({ prefix }: { prefix: string }) => ({ keys: [...store.keys()].filter(k => k.startsWith(prefix)).map(name => ({ name })), list_complete: true }),
    } as unknown as KVNamespace
    const pending: Promise<unknown>[] = []
    const ctx = { waitUntil: (p: Promise<unknown>) => { pending.push(p) }, passThroughOnException: () => {} } as ExecutionContext
    vi.spyOn(console, 'log').mockImplementation(() => {})
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.mocked(fetchAllServices).mockResolvedValue({ raw: live, enriched: live, pageComponents: {}, upstreamFeeds: [], fetchStats: { maxInFlight: 0, answered: 0, timeouts: 0, httpErrors: 0, otherErrors: 0, waitingAtStartAnswered: 0, waitingAtStartTimeouts: 0 } })
    const request = vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
      const url = String(input)
      if (url.includes('/api/report?')) return Response.json({ period: '2026-12', services: {} })
      if (url.includes('/api/status/cached')) return Response.json({ services: live })
      return new Response(null, { status: url === 'https://example.invalid/hook' ? 204 : 503 })
    })
    const env = { STATUS_CACHE: kv, DISCORD_WEBHOOK_URL: 'https://example.invalid/hook' } as never
    const event = { scheduledTime: Date.parse('2026-12-12T09:00:00Z'), cron: '*/5 * * * *' } as ScheduledEvent
    await worker.scheduled(event, env, ctx)
    await Promise.all(pending)
    expect(runDurationAudit).toHaveBeenCalledTimes(1)
    expect(JSON.parse(store.get(DURATION_AUDIT_KEY)!).results.integration.kind).toBe('mismatch')
    expect(request.mock.calls.some(([, init]) => String(init?.body).includes('보정 기록 불일치'))).toBe(true)
    expect(store.get(OVERRIDES_KEY)).toBe(JSON.stringify([{ id: 'integration', durationMin: 18 }]))
    vi.mocked(runDurationAudit).mockResolvedValueOnce(null)
    vi.mocked(fetchAllServices).mockClear()
    store.delete(CACHE_KEY)
    await worker.scheduled({ ...event, scheduledTime: Date.parse('2026-12-12T10:00:00Z') } as ScheduledEvent, env, ctx)
    expect(fetchAllServices).toHaveBeenCalled()
  }, TEST_TIMEOUT_MS)
})
