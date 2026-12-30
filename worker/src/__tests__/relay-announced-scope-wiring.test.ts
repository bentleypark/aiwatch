// #1043 — a subscriber who chose services is not told an incident ended when none of those services was
// ever announced for it. Driven through the real `scheduled()` handler to each subscriber's webhook.

import { describe, it, expect, vi, afterEach } from 'vitest'
import type { ServiceStatus } from '../services'
import { TEST_TIMEOUT_MS } from './helpers/unreadable-source'

vi.mock('../services', async () => {
  const actual = await vi.importActual<typeof import('../services')>('../services')
  return { ...actual, fetchAllServices: vi.fn() }
})

import workerModule from '../index'
import { SERVICES, CACHE_KEY, fetchAllServices } from '../services'
import { encryptUrl, SUB_PREFIX } from '../webhook-subscriptions'
import { WITHDRAWN_KEY } from '../withdrawn'

const HOOK = 'https://example.invalid/hook'
const KEY = 'ab'.repeat(32)
const NOW = '2026-08-12T12:07:00.000Z'
const INC = 'join-1'
const event = { scheduledTime: Date.parse(NOW), cron: '*/5 * * * *' } as ScheduledEvent
const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext
const SUBSCRIBERS: Record<string, string[] | null> = { chatgptOnly: ['chatgpt'], openaiOnly: ['openai'], both: ['openai', 'chatgpt'], xaiOnly: ['xai'], cursorOnly: ['cursor'], everything: null }
const hookOf = (who: string) => `https://discord.com/api/webhooks/123456789012345678/${who}`

const incident = (status: string, startedAt = '2026-08-12T11:30:00.000Z') => ({
  id: INC, title: 'Elevated errors across OpenAI services', status, impact: 'major',
  startedAt, resolvedAt: status === 'resolved' ? '2026-08-12T12:03:00.000Z' : null, duration: status === 'resolved' ? '33m' : null,
  timeline: [{ stage: 'investigating', text: 'We are investigating elevated error rates.', at: startedAt }],
})
const board = (incidents: Record<string, unknown[]>) => SERVICES.map((s) => ({
  id: s.id, name: s.name, provider: s.provider, category: s.category, status: 'operational', incidents: incidents[s.id] ?? [],
})) as unknown as ServiceStatus[]

async function run(services: ServiceStatus[], seed: Record<string, string>) {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(Date.parse(NOW))
  for (const m of ['log', 'warn', 'error'] as const) vi.spyOn(console, m).mockImplementation(() => {})
  const store = new Map<string, string>(Object.entries(seed))
  store.set(CACHE_KEY, JSON.stringify({ services, upstreamFeeds: [], cachedAt: NOW }))
  for (const [i, [who, ids]] of Object.entries(SUBSCRIBERS).entries()) {
    store.set(`${SUB_PREFIX}${String(i).repeat(64)}`, JSON.stringify({
      encUrl: await encryptUrl(hookOf(who), KEY),
      filters: { alertCondition: 'all', alertTarget: ids ? 'custom' : 'all', alertServices: ids ?? [], alertIncidents: true, alertMaintenance: false },
      createdAt: NOW,
    }))
  }
  const kv = {
    get: async (key: string) => store.get(key) ?? null,
    getWithMetadata: async () => ({ value: null, metadata: null }),
    put: async (key: string, value: string) => { store.set(key, value) },
    delete: async (key: string) => { store.delete(key) },
    list: async ({ prefix }: { prefix: string }) => ({ keys: [...store.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })), list_complete: true, cacheStatus: null }),
  } as unknown as KVNamespace
  const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: RequestInfo | URL) => {
    const url = String(input)
    if (url.startsWith(HOOK)) return new Response(JSON.stringify({ id: '1' }), { status: 200 })
    if (url.startsWith('https://discord.com/')) return new Response(null, { status: 204 })
    return new Response('', { status: 503 })
  })
  vi.mocked(fetchAllServices).mockResolvedValue({ raw: services, enriched: services, pageComponents: {}, upstreamFeeds: [], fetchStats: { maxInFlight: 0, answered: 0, timeouts: 0, httpErrors: 0, otherErrors: 0, waitingAtStartAnswered: 0, waitingAtStartTimeouts: 0 } })
  await workerModule.scheduled(event, { STATUS_CACHE: kv, DISCORD_WEBHOOK_URL: HOOK, WEBHOOK_ENC_KEY: KEY } as never, ctx)
  const sentTo = (url: string): Embed[] => fetchSpy.mock.calls
    .filter(([u]) => String(u).startsWith(url))
    .flatMap(([, init]) => (JSON.parse(String((init as RequestInit).body)).embeds ?? []) as Embed[])
  const matching = (word: string) => ({
    operator: sentTo(HOOK).filter((e) => e.title.includes(word)),
    ...Object.fromEntries(Object.keys(SUBSCRIBERS).map((who) => [who, sentTo(hookOf(who)).filter((e) => e.title.includes(word))])),
  }) as Record<string, Embed[]>
  return { store, matching }
}

const received = (m: Record<string, Embed[]>) => Object.keys(m).filter((who) => m[who].length > 0).sort()
type Embed = { title: string; description: string }

describe('#1043 — the per-user relay follows the announced services', () => {
  afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers() })

  it('a resolution reaches the announced service only, while the operator embed and the records keep both', async () => {
    const services = board({ openai: [incident('resolved')], chatgpt: [incident('resolved')] })
    const { matching, store } = await run(services, { [`alerted:new:${INC}`]: JSON.stringify(['chatgpt']) })
    const m = matching('Incident Resolved')
    expect(received(m)).toEqual(['both', 'chatgptOnly', 'everything', 'operator'])
    expect(m.operator[0].title).toBe('🟢 OpenAI (OpenAI API, ChatGPT) — Incident Resolved (33m)')
    expect(m.chatgptOnly[0].description).toContain('/is-openai-down')
    for (const id of ['openai', 'chatgpt']) expect(store.get(`incident:history:${id}`), id).toContain(INC)
  }, TEST_TIMEOUT_MS)

  it('an incident announced for both services and longer than the 2h sent marker resolves for both', async () => {
    const long = { ...incident('resolved', '2026-08-12T07:00:00.000Z'), duration: '5h 3m' }
    const { matching } = await run(board({ openai: [long], chatgpt: [long] }), { [`alerted:new:${INC}`]: JSON.stringify(['openai', 'chatgpt']) })
    expect(received(matching('Incident Resolved'))).toEqual(['both', 'chatgptOnly', 'everything', 'openaiOnly', 'operator'])
  }, TEST_TIMEOUT_MS)

  it('a withdrawal reaches the announced service only', async () => {
    const tombstone = (svcId: string) => ({ svcId, incId: INC, title: 'Elevated errors', startedAt: '2026-08-12T10:30:00.000Z', prunedAt: '2026-08-12T12:00:00.000Z' })
    const { matching } = await run(board({}), {
      [`alerted:new:${INC}`]: JSON.stringify(['chatgpt']),
      [WITHDRAWN_KEY]: JSON.stringify([tombstone('openai'), tombstone('chatgpt')]),
    })
    expect(received(matching('Incident Withdrawn'))).toEqual(['both', 'chatgptOnly', 'everything', 'operator'])
  }, TEST_TIMEOUT_MS)

  it('a withdrawal whose roster value is unreadable still reaches every withdrawn service', async () => {
    const tombstone = (svcId: string) => ({ svcId, incId: INC, title: 'Elevated errors', startedAt: '2026-08-12T10:30:00.000Z', prunedAt: '2026-08-12T12:00:00.000Z' })
    const { matching } = await run(board({}), {
      [`alerted:new:${INC}`]: '{broken',
      [WITHDRAWN_KEY]: JSON.stringify([tombstone('openai'), tombstone('chatgpt')]),
    })
    expect(received(matching('Incident Withdrawn'))).toEqual(['both', 'chatgptOnly', 'everything', 'openaiOnly', 'operator'])
  }, TEST_TIMEOUT_MS)

  it('one event resolved under two incident ids reaches the subscribers of each', async () => {
    const half = (id: string) => ({ ...incident('resolved'), id, crossEventKey: 'event-1' })
    const { matching } = await run(board({ xai: [half('x-1')], cursor: [half('c-1')] }), {
      'alerted:new:x-1': JSON.stringify(['xai']), 'alerted:new:c-1': JSON.stringify(['cursor']),
    })
    const m = matching('Incident Resolved')
    expect(m.operator).toHaveLength(1)
    expect(received(m)).toEqual(['cursorOnly', 'everything', 'operator', 'xaiOnly'])
  }, TEST_TIMEOUT_MS)
})
