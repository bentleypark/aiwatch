// #2188 — the real cron keeps refreshing the analysis of a service whose only open incident is `monitoring`.
// Same harness as reference-resolved-wiring.test.ts.

import { describe, it, expect, vi, afterEach } from 'vitest'
import type { ServiceStatus } from '../services'
import { TEST_TIMEOUT_MS } from './helpers/unreadable-source'

vi.mock('../services', async () => {
  const actual = await vi.importActual<typeof import('../services')>('../services')
  return { ...actual, fetchAllServices: vi.fn() }
})

import workerModule from '../index'
import { SERVICES, CACHE_KEY, fetchAllServices } from '../services'
import { analysisKey } from '../ai-analysis'

const HOOK = 'https://example.invalid/hook'
const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext

describe('#2188 scheduled() refreshes a monitoring-only service\'s analysis', () => {
  afterEach(() => { vi.restoreAllMocks() })

  it('rewrites the analysis key with a fresh TTL', async () => {
    const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000).toISOString()
    const inc = {
      id: 'incMon', title: 'Elevated error rates in ChatGPT, Codex', status: 'monitoring', impact: 'minor',
      startedAt: minutesAgo(50), resolvedAt: null, duration: null,
      timeline: [{ stage: 'monitoring', text: 'We applied a mitigation and are monitoring recovery.', at: minutesAgo(45) }],
    }
    const live = SERVICES.map((s) => ({
      id: s.id, name: s.name, provider: s.provider, category: s.category,
      status: 'operational',
      incidents: s.id === 'chatgpt' ? [inc] : [],
    })) as unknown as ServiceStatus[]
    const key = analysisKey('chatgpt', 'incMon')
    const store = new Map<string, string>([
      [CACHE_KEY, JSON.stringify({ services: live, upstreamFeeds: [], cachedAt: new Date().toISOString() })],
      [key, JSON.stringify({ summary: 'Error spike', estimatedRecovery: '1-2h', affectedScope: ['Conversations'], needsFallback: false, analyzedAt: minutesAgo(40), incidentId: 'incMon' })],
    ])
    const ttls = new Map<string, number | undefined>()
    const kv = {
      get: async (k: string) => store.get(k) ?? null,
      getWithMetadata: async () => ({ value: null, metadata: null }),
      put: async (k: string, v: string, o?: { expirationTtl?: number }) => { store.set(k, v); ttls.set(k, o?.expirationTtl) },
      delete: async (k: string) => { store.delete(k) },
      list: async ({ prefix }: { prefix: string }) => ({ keys: [...store.keys()].filter(k => k.startsWith(prefix)).map(name => ({ name })), list_complete: true, cacheStatus: null }),
    } as unknown as KVNamespace
    vi.spyOn(console, 'log').mockImplementation(() => {})
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: RequestInfo | URL) =>
      String(input) === HOOK ? new Response(null, { status: 204 }) : new Response('', { status: 503 }))
    vi.mocked(fetchAllServices).mockResolvedValue({ raw: live, enriched: live, pageComponents: {}, upstreamFeeds: [], fetchStats: { maxInFlight: 0, answered: 0, timeouts: 0, httpErrors: 0, otherErrors: 0, waitingAtStartAnswered: 0, waitingAtStartTimeouts: 0 } })

    await workerModule.scheduled({ scheduledTime: Date.now(), cron: '*/5 * * * *' } as ScheduledEvent, { STATUS_CACHE: kv, DISCORD_WEBHOOK_URL: HOOK } as never, ctx)

    expect(ttls.get(key)).toBe(3600)
    expect(JSON.parse(store.get(key)!)._lastRefresh).toBeTruthy()
  }, TEST_TIMEOUT_MS)
})
