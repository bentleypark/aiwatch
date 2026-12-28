// #2050 — drives the real `scheduled()` handler: a daily report Discord rejects is not marked sent.

import { describe, it, expect, vi, afterEach } from 'vitest'
import type { ServiceStatus } from '../types'

vi.mock('../services', async () => {
  const actual = await vi.importActual<typeof import('../services')>('../services')
  return { ...actual, fetchAllServices: vi.fn() }
})

import workerModule from '../index'
import { SERVICES, fetchAllServices } from '../services'

const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext
const OPERATIONAL: ServiceStatus[] = SERVICES.map((s) => ({ id: s.id, name: s.name, status: 'operational', incidents: [] } as unknown as ServiceStatus))
const RUN_AT = '2026-09-15T09:02:00.000Z'
const HOOK = 'https://example.invalid/hook'

async function runCron(reportStatus: number | ((title: string) => number), runAt = RUN_AT, store = new Map<string, string>(), failPut: (key: string) => boolean = () => false, failGet: (key: string) => boolean = () => false) {
  const kv = {
    get: async (key: string) => {
      if (failGet(key)) throw new Error('get failed')
      return key === 'services:latest' ? JSON.stringify(OPERATIONAL) : store.get(key) ?? null
    },
    getWithMetadata: async () => ({ value: null, metadata: null }),
    put: async (key: string, value: string) => { if (failPut(key)) throw new Error('put failed'); store.set(key, value) },
    delete: async (key: string) => { store.delete(key) },
    list: async () => ({ keys: [], list_complete: true, cacheStatus: null }),
  } as unknown as KVNamespace
  vi.mocked(fetchAllServices).mockResolvedValue({ raw: OPERATIONAL, enriched: OPERATIONAL, pageComponents: {}, upstreamFeeds: [], fetchStats: { maxInFlight: 0, answered: 0, timeouts: 0, httpErrors: 0, otherErrors: 0, waitingAtStartAnswered: 0, waitingAtStartTimeouts: 0 } })
  const posted: string[] = []
  const descriptions: string[] = []
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    const body = typeof init?.body === 'string' ? init.body : ''
    if (url === HOOK) {
      const title = (JSON.parse(body).embeds?.[0]?.title as string | undefined) ?? ''
      posted.push(title)
      if (title.includes('AIWatch Daily Report')) {
        descriptions.push(JSON.parse(body).embeds[0].description)
        const status = typeof reportStatus === 'number' ? reportStatus : reportStatus(title)
        return status < 300 ? new Response(null, { status }) : new Response('{"embeds": ["0"]}', { status })
      }
      return new Response(null, { status: 204 })
    }
    return new Response('{}', { status: 200 })
  })
  const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
  await workerModule.scheduled({ scheduledTime: Date.parse(runAt), cron: '*/5 * * * *' } as ScheduledEvent, {
    STATUS_CACHE: kv,
    DISCORD_WEBHOOK_URL: HOOK,
  } as never, ctx)
  return { store, marker: store.get('daily-summary:2026-09-15'), posted, descriptions, errors: errors.mock.calls.map((c) => c.map(String).join(' ')) }
}

describe('#2050 a daily report Discord rejects is not marked sent', () => {
  afterEach(() => { vi.restoreAllMocks() })

  it('a delivered report writes the marker', async () => {
    const r = await runCron(200)
    expect(r.posted.some((t) => t.includes('AIWatch Daily Report'))).toBe(true)
    expect(r.marker).toBe('1')
  })

  it('a rejected report writes no marker and the short fallback goes out', async () => {
    const r = await runCron(400)
    expect(r.marker).toBeUndefined()
    expect(r.posted).toContain('📊 Daily Summary')
  })

  it('after a rejected 09:00Z report, the 10:00Z catch-up run sends it again and marks it', async () => {
    const first = await runCron(400)
    vi.restoreAllMocks()
    const retry = await runCron(200, '2026-09-15T10:02:00.000Z', first.store)
    expect(retry.posted.some((t) => t.includes('AIWatch Daily Report'))).toBe(true)
    expect(retry.marker).toBe('1')
  })

  it('the failure log names the rejected description length', async () => {
    const r = await runCron(400)
    expect(r.errors.some((e) => /\[daily-summary\] Expanded report failed: .*description \d+ chars/.test(e))).toBe(true)
  })
})

describe('#2124 a report over the embed cap is sent in parts', () => {
  afterEach(() => { vi.restoreAllMocks() })

  const storedRow = (date: string, over: Record<string, unknown>) => ({ date, subscribers: 4, referralTotal: 0, subscriberNewToday: 0, alertedIncidents: 0, alertedResolved: 0, audienceTotal: null, audienceActiveTotal: null, audienceBySource: null, ...over })

  it('when today\'s growth write fails, the trend still shows this run\'s measurement, not the stale stored row', async () => {
    const store = new Map([['growth:daily:2026-09', JSON.stringify([storedRow('2026-09-15', { subscribers: 4 })])]])
    const r = await runCron(204, '2026-09-15T10:02:00.000Z', store, (key) => key.startsWith('growth:daily:'))
    expect(r.descriptions[0]).toMatch(/subscribers: 0\n/)
  })

  it('an unreadable growth series still sends the full report and says the history was unreadable', async () => {
    const r = await runCron(204, RUN_AT, new Map(), () => false, (key) => key.startsWith('growth:daily:'))
    expect(r.posted).not.toContain('📊 Daily Summary')
    expect(r.descriptions[0]).toMatch(/^📈 \*\*Growth\*\* \(today · 7-day history unreadable\)/)
    expect(r.marker).toBe('1')
  })

  it('early in a month, the 7-day mean includes the previous month\'s rows', async () => {
    const store = new Map([['growth:daily:2026-09', JSON.stringify([storedRow('2026-09-30', { subscribers: 4 })])]])
    const r = await runCron(204, '2026-10-02T09:02:00.000Z', store)
    expect(r.descriptions[0]).toMatch(/subscribers: \d+ · 7d avg 4 \(1d\)/)
  })

  it('on a catch-up run, today\'s value is the stored row, which keeps the earlier run\'s measurement', async () => {
    const store = new Map([['growth:daily:2026-09', JSON.stringify([storedRow('2026-09-15', { extPolls: 500, extPollsRead: 'ok' })])]])
    const r = await runCron(204, '2026-09-15T10:02:00.000Z', store)
    expect(r.descriptions[0]).toContain('extension polls: 500')
  })

  it('leads with the growth block, compared against the stored rows of the prior week', async () => {
    // 09-07 is the 8th day back: outside the window, so its 100 must not move the mean.
    const store = new Map([['growth:daily:2026-09', JSON.stringify([storedRow('2026-09-07', { subscribers: 100 }), storedRow('2026-09-14', { subscribers: 4 })])]])
    const r = await runCron(204, RUN_AT, store)
    expect(r.descriptions[0]).toMatch(/^📈 \*\*Growth\*\* \(today · 7-day avg\)\n   subscribers: \d+ · 7d avg 4 \(1d\)/)
  })

  // Every polled service over its fetch-failure threshold with a long reason: the needs-action
  // section alone runs past 4,096 characters.
  function oversizedStore(): Map<string, string> {
    const store = new Map<string, string>()
    const counts: Record<string, Record<string, number>> = {}
    for (const s of SERVICES.filter((x) => x.apiUrl)) {
      store.set(`fetch-fail:daily:${s.id}:2026-09-15`, '3')
      counts[s.id] = { [`unexpected response shape from the status source for ${s.id} ${'x'.repeat(60)}`]: 1 }
    }
    store.set('instatus-parse-fail:2026-09-15', JSON.stringify({ counts, slots: {} }))
    return store
  }

  it('posts every part under the cap, drops no line, and marks the day sent', async () => {
    const r = await runCron(204, RUN_AT, oversizedStore())
    const parts = r.posted.filter((t) => t.includes('AIWatch Daily Report'))
    expect(parts.length).toBeGreaterThan(1)
    expect(parts[0]).toContain(`(1/${parts.length})`)
    for (const d of r.descriptions) expect(d.length).toBeLessThanOrEqual(4096)
    const sent = r.descriptions.join('\n')
    for (const s of SERVICES.filter((x) => x.apiUrl)) expect(sent).toContain(`for ${s.id} `)
    expect(r.marker).toBe('1')
  })

  it('a rejected later part leaves no marker, so the catch-up run retries the day', async () => {
    const r = await runCron((title) => (title.includes('(2/') ? 400 : 204), RUN_AT, oversizedStore())
    expect(r.marker).toBeUndefined()
    expect(r.posted).toContain('📊 Daily Summary')
    expect(r.errors.some((e) => /part 2\/\d+, description \d+ chars/.test(e))).toBe(true)
  })
})

describe('#2126 the daily report reads the AI usage of the last complete UTC day', () => {
  afterEach(() => { vi.restoreAllMocks() })

  it('shows a failure booked after the previous 09:00Z run, and ignores the partial current day', async () => {
    const store = new Map([
      ['ai:usage:2026-09-14', JSON.stringify({ calls: 4, success: 3, failed: 1, gemma: 3, gemmaAttempts: 4 })],
      ['ai:usage:2026-09-15', JSON.stringify({ calls: 9, success: 7, failed: 2, gemma: 7, gemmaAttempts: 9 })],
    ])
    const sent = (await runCron(204, RUN_AT, store)).descriptions.join('\n')
    expect(sent).toContain('🤖 **AI Analysis Usage**\n   Yesterday: 4 calls (3 success, 1 failed)')
    expect(sent).not.toContain('9 calls')
  })

  it('stays quiet when only the current day has a failure', async () => {
    const store = new Map([['ai:usage:2026-09-15', JSON.stringify({ calls: 9, success: 7, failed: 2 })]])
    expect((await runCron(204, RUN_AT, store)).descriptions.join('\n')).not.toContain('AI Analysis Usage')
  })
})
