// #2175 — drives the real `scheduled()` handler: the roster audit's unreadable-page warning.

import { describe, it, expect, vi, afterEach } from 'vitest'

vi.mock('../services', async () => {
  const actual = await vi.importActual<typeof import('../services')>('../services')
  return { ...actual, fetchAllServices: vi.fn() }
})

import workerModule from '../index'
import { fetchAllServices } from '../services'

const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext
const EMPTY_LIST = '<script>self.__next_f.push([1,"\\"component_uptimes\\":[]"])</script>'

async function auditWarnings() {
  const kv = {
    get: async () => null,
    getWithMetadata: async () => ({ value: null, metadata: null }),
    put: async () => {},
    delete: async () => {},
    list: async () => ({ keys: [], list_complete: true, cacheStatus: null }),
  } as unknown as KVNamespace
  vi.mocked(fetchAllServices).mockResolvedValue({ raw: [], enriched: [], pageComponents: {}, upstreamFeeds: [], fetchStats: { maxInFlight: 0, answered: 0, timeouts: 0, httpErrors: 0, otherErrors: 0, waitingAtStartAnswered: 0, waitingAtStartTimeouts: 0 } })
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) =>
    new Response(String(url) === 'https://status.lovable.dev' ? EMPTY_LIST : '<html></html>', { status: 200 }))
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
  await workerModule.scheduled({ scheduledTime: Date.parse('2026-12-12T06:02:00Z'), cron: '*/5 * * * *' } as ScheduledEvent, {
    STATUS_CACHE: kv,
    DISCORD_WEBHOOK_URL: 'https://example.invalid/hook',
  } as never, ctx)
  return warn.mock.calls.map((c) => String(c[0])).filter((m) => m.includes('yielded no component_uptimes'))
}

describe('#2175 roster audit over a page that publishes no component uptimes', () => {
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks() })

  it('warns about an unreadable page, but not about one whose list is published empty', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-12-12T06:02:00Z'))
    const warnings = await auditWarnings()
    expect(warnings.some((m) => m.includes('https://status.fireworks.ai'))).toBe(true)
    expect(warnings.filter((m) => m.includes('https://status.lovable.dev'))).toEqual([])
  })
})
