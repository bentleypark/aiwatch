// #1664 — an Azure item that leaves the feed ends the incident with no stated end, and stays in the
// 30-day window.
import { describe, it, expect, vi, afterEach } from 'vitest'
import { attachRecordedIncidentHistory, CACHE_KEY, fetchAllServices, fetchService, SERVICES } from '../services'
import { accumulateCurrentAndPreviousMonth, buildMonthlyArchive, type MonthlyIncidentEntry, type MonthlyIncidents } from '../monthly-archive'
import { buildIncidentAlerts } from '../alerts'
import { checkLateResolutions } from '../late-resolution'
import { GONE_HOLD_MS, runGoneCheck } from '../alerted-gone'
import workerModule, { scoreFor } from '../index'
import { TEST_TIMEOUT_MS } from './helpers/unreadable-source'
import { applyDurationOverridesCounted, applyOverridesToIncidents } from '../overrides'
import { isResolvedWithoutEnd, readTrackingState, writeTrackingStateIfChanged, type TrackingStateBlob } from '../utils'
import type { ServiceStatus } from '../types'

const azure = SERVICES.find((s) => s.id === 'azureopenai')!
const START = Date.parse('2026-12-10T10:00:00.000Z')
const ID = `aws-${START}`
const MIN = 60_000

type Item = { title: string; at?: number }
const feed = (items: Item[]) => `<?xml version="1.0"?><rss version="2.0"><channel><title>Azure Status</title>${items.map((i) =>
  `<item><title>${i.title}</title><description>d</description><pubDate>${new Date(i.at ?? START).toUTCString()}</pubDate><guid>${i.title}</guid></item>`).join('')}</channel></rss>`
const OURS: Item = { title: 'Azure OpenAI - Elevated error rates' }
const COSMOS: Item = { title: 'Azure Cosmos DB - Degraded experience', at: START - 5 * 3_600_000 }

/** Runs cron-shaped cycles against one store: fetch, attach, accumulate the current month. */
function world(store: Record<string, string> = {}) {
  const kv = {
    get: async (k: string) => store[k] ?? null,
    put: async (k: string, v: string) => { store[k] = v },
    delete: async (k: string) => { delete store[k] },
    list: async ({ prefix }: { prefix: string }) => ({ keys: Object.keys(store).filter((k) => k.startsWith(prefix)).map((name) => ({ name })), list_complete: true, cacheStatus: null }),
    getWithMetadata: async () => ({ value: null, metadata: null }),
  } as unknown as KVNamespace
  const month = (now: number) => `incidents:monthly:${new Date(now).toISOString().slice(0, 7)}`
  const run = async (now: number, body: Item[] | 'unreadable'): Promise<ServiceStatus> => {
    vi.useFakeTimers({ now, toFake: ['Date'] })
    vi.stubGlobal('fetch', async () => new Response(body === 'unreadable' ? '<html>blocked</html>' : feed(body), { status: 200 }))
    const before = await readTrackingState(kv)
    const tracking = structuredClone(before) as TrackingStateBlob
    const svc = await fetchService(azure, undefined, kv, tracking)
    await attachRecordedIncidentHistory([svc], kv, new Date(now), tracking)
    await writeTrackingStateIfChanged(kv, before, tracking)
    await accumulateCurrentAndPreviousMonth(kv, [svc], new Date(now))
    return svc
  }
  const row = (now: number): MonthlyIncidentEntry | undefined =>
    (JSON.parse(store[month(now)]) as MonthlyIncidents).services.azureopenai?.incidents?.find((e) => e.id === ID)
  return { run, row, store, kv }
}
const incident = (svc: ServiceStatus) => svc.incidents.find((i) => i.id === ID)

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); vi.useRealTimers() })

describe('#1664 — an Azure item that left the feed', () => {
  it('is resolved with no stated end once it has been absent for 15 minutes', async () => {
    const { run, row } = world()
    expect(incident(await run(START + 60 * MIN, [OURS]))?.status).toBe('investigating')
    expect(incident(await run(START + 65 * MIN, []))?.status).toBe('investigating')
    expect(incident(await run(START + 75 * MIN, []))?.status).toBe('investigating')
    const ended = await run(START + 80 * MIN, [])
    expect(ended.status).toBe('operational')
    expect(incident(ended)).toMatchObject({ status: 'resolved', resolvedAt: null, duration: null })
    expect(isResolvedWithoutEnd(incident(ended)!)).toBe(true)
    expect(row(START + 80 * MIN)).toMatchObject({ finalStatus: 'resolved', resolvedAt: null, durationMin: 0 })
  })

  it('is not judged on a cycle whose feed could not be read', async () => {
    const { run } = world()
    await run(START + 60 * MIN, [OURS])
    await run(START + 65 * MIN, [])
    expect(incident(await run(START + 85 * MIN, 'unreadable'))?.status).toBe('investigating')
    expect(incident(await run(START + 90 * MIN, []))?.status).toBe('resolved')
  })

  it('does not start counting on an unreadable cycle', async () => {
    const { run } = world()
    await run(START + 60 * MIN, [OURS])
    await run(START + 65 * MIN, 'unreadable')
    expect(incident(await run(START + 85 * MIN, []))?.status).toBe('investigating')
  })

  it('stays open while the item is in the feed under a title without our keyword', async () => {
    const { run, row } = world()
    await run(START + 60 * MIN, [OURS])
    for (const m of [65, 80, 95]) await run(START + m * MIN, [{ title: 'Cognitive Services - Elevated error rates' }])
    expect(row(START + 95 * MIN)?.finalStatus).toBe('investigating')
  })

  it('ends an item retitled as resolved without our keyword', async () => {
    const { run } = world()
    await run(START + 60 * MIN, [OURS])
    for (const m of [65, 80]) await run(START + m * MIN, [{ title: '[Resolved] Cognitive Services' }])
    expect(incident(await run(START + 85 * MIN, [{ title: '[Resolved] Cognitive Services' }]))?.status).toBe('resolved')
  })

  it('is open again when the item returns, and counts a later absence from its start', async () => {
    const { run, row } = world()
    await run(START + 60 * MIN, [OURS])
    await run(START + 65 * MIN, [])
    await run(START + 80 * MIN, [])
    expect(incident(await run(START + 85 * MIN, [OURS]))?.status).toBe('investigating')
    expect(row(START + 85 * MIN)?.finalStatus).toBe('investigating')
    expect(incident(await run(START + 90 * MIN, []))?.status).toBe('investigating')
    expect(incident(await run(START + 105 * MIN, []))?.status).toBe('resolved')
  })

  it('is resolved rather than pruned while an older Azure OpenAI item is still listed', async () => {
    const { run, row } = world()
    const older: Item = { title: 'Azure OpenAI - Increased latency', at: START - 3_600_000 }
    await run(START + 60 * MIN, [OURS, older])
    for (const m of [65, 70, 75, 80, 85]) await run(START + m * MIN, [older])
    expect(row(START + 85 * MIN)?.finalStatus).toBe('resolved')
  })

  it('stays resolved when the event began in the previous month', async () => {
    const { run } = world()
    const jan = Date.parse('2027-01-01T00:05:00.000Z')
    await run(Date.parse('2026-12-31T23:55:00.000Z'), [OURS])
    await run(jan, [])
    for (const m of [15, 20, 600]) expect(incident(await run(jan + m * MIN, []))?.status).toBe('resolved')
  })

  it('stays resolved when its month was archived while it was still open', async () => {
    const { run, store, kv } = world()
    const jan = Date.parse('2027-01-01T00:05:00.000Z')
    await run(Date.parse('2026-12-31T23:55:00.000Z'), [OURS])
    store['archive:monthly:2026-12'] = JSON.stringify(await buildMonthlyArchive(kv, 2026, 12, [], undefined, [], []))
    await run(jan, [])
    await run(jan + 15 * MIN, [])
    expect(incident(await run(jan + 20 * MIN, 'unreadable'))?.status).toBe('resolved')
    expect(incident(await run(jan + 1440 * MIN, []))?.status).toBe('resolved')
  })

  it('alerts the operator once its month is archived open (#2259)', async () => {
    const { run, store, kv } = world()
    const jan = Date.parse('2027-01-01T00:05:00.000Z')
    await run(Date.parse('2026-12-31T23:55:00.000Z'), [OURS])
    store['archive:monthly:2026-12'] = JSON.stringify(await buildMonthlyArchive(kv, 2026, 12, [], undefined, [], []))
    const sent: string[] = []
    const cycle = async (now: number) =>
      checkLateResolutions(kv, 'https://discord.test', [await run(now, [])], now, async (_, e) => { sent.push(e.description); return true })
    await cycle(jan)
    expect(sent).toEqual([])
    await cycle(jan + 15 * MIN)
    await cycle(jan + 75 * MIN)
    expect(sent).toHaveLength(1)
    expect(sent[0]).toContain(ID)
    expect(sent[0]).toContain('no end time stated')
  })

  it.each([
    ['leaves the feed', [], 'resolved', 0],
    ['is retitled without our keyword', [{ title: 'Cognitive Services - Elevated error rates' }], 'reported', 1],
  ])('an announced incident is not a missing one after its item %s, and is one once the card loses it (#1118)', async (_, body, outcome, sends) => {
    const { run, store, kv } = world()
    const sent: string[] = []
    const check = (now: number, svc: ServiceStatus) =>
      runGoneCheck(kv, async (e) => { sent.push(e.description); return true }, [svc], new Set(), now)
    await run(START, [OURS])
    store[`alerted:new:${ID}`] = JSON.stringify(['azureopenai'])
    const hold = GONE_HOLD_MS / MIN
    let m = 5
    for (; m <= hold + 10; m += 5) expect(await check(START + m * MIN, await run(START + m * MIN, body))).toMatchObject({ candidates: 0 })
    for (const end = m + hold; m <= end; m += 5) {
      await check(START + m * MIN, { ...(await run(START + m * MIN, body)), incidents: [] })
    }
    expect(store[`alerted:gone:${ID}`]).toBe(outcome)
    expect(sent).toHaveLength(sends)
  })

  it('waits again when the item returns and leaves after the month turned', async () => {
    const { run } = world()
    const jan = Date.parse('2027-01-01T00:05:00.000Z')
    const older: Item = { title: 'Azure OpenAI - Increased latency', at: START - 3_600_000 }
    await run(Date.parse('2026-12-31T23:55:00.000Z'), [OURS])
    await run(jan, [older])
    await run(jan + 15 * MIN, [older])
    expect(incident(await run(jan + 20 * MIN, [OURS, older]))?.status).toBe('investigating')
    expect(incident(await run(jan + 25 * MIN, [older]))?.status).toBe('investigating')
    expect(incident(await run(jan + 40 * MIN, [older]))?.status).toBe('resolved')
  })

  it('keeps an end that its archived row states', async () => {
    const end = new Date(START + 355 * MIN).toISOString()
    const open = { id: ID, title: OURS.title, startedAt: new Date(START).toISOString(), resolvedAt: null, durationMin: 0, finalStatus: 'investigating', impact: 'major' }
    const { run } = world({ 'archive:monthly:2026-12': JSON.stringify({ period: '2026-12', services: { azureopenai: { incidentList: [
      { ...open, resolvedAt: end, durationMin: 355, finalStatus: 'resolved' }] } } }),
    'incidents:monthly:2026-12': JSON.stringify({ lastUpdated: '', services: { azureopenai: { count: 1, totalMinutes: 0, longestMinutes: 0, dates: [], incidentIds: [ID], durations: {}, incidents: [open] } } }) })
    const jan = Date.parse('2027-01-02T00:00:00.000Z')
    await run(jan, [])
    expect(incident(await run(jan + 20 * MIN, []))).toMatchObject({ resolvedAt: end, duration: '5h 55m' })
  })

  it('is judged across runs of fetchAllServices', async () => {
    const { run, kv } = world()
    await run(START + 60 * MIN, [OURS])
    for (const m of [65, 80]) {
      vi.setSystemTime(START + m * MIN)
      vi.stubGlobal('fetch', async (url: unknown) => new Response(feed([]), { status: String(url instanceof Request ? url.url : url) === azure.azureRssUrl ? 200 : 503 }))
      vi.spyOn(console, 'warn').mockImplementation(() => {})
      vi.spyOn(console, 'log').mockImplementation(() => {})
      vi.spyOn(console, 'error').mockImplementation(() => {})
      const { raw } = await fetchAllServices(kv)
      expect(incident(raw.find((s) => s.id === 'azureopenai')!)?.status).toBe(m === 65 ? 'investigating' : 'resolved')
    }
  }, TEST_TIMEOUT_MS)

  it.each([['was held for its analysis while listed', false], ['was served while listed', true]])('reaches /feed as resolved only if it %s first', async (_name, servedWhileListed) => {
    const { run, store, kv } = world()
    const poll = async (svc: ServiceStatus) => {
      const services = SERVICES.map((s) => s.id === svc.id ? svc : { id: s.id, name: s.name, provider: s.provider, category: s.category, status: 'operational', incidents: [] })
      store[CACHE_KEY] = JSON.stringify({ services, upstreamFeeds: [], cachedAt: new Date().toISOString() })
      const res = await workerModule.fetch(new Request('https://w.example/feed.xml'), { STATUS_CACHE: kv } as never, { waitUntil() {}, passThroughOnException() {} } as never)
      return res.text()
    }
    const listed = await run(START + 60 * MIN, [OURS])
    await poll(listed)
    if (servedWhileListed) {
      vi.setSystemTime(START + 68 * MIN)
      expect(await poll(listed)).toContain(ID)
    }
    expect(await poll(await run(START + 70 * MIN, []))).not.toContain(ID)
    expect((await poll(await run(START + 85 * MIN, []))).includes(`${ID}:resolved`)).toBe(servedWhileListed)
  })

  it('writes no tracking state on a cycle that changes nothing', async () => {
    const { run, store } = world()
    await run(START + 60 * MIN, [OURS])
    await run(START + 62 * MIN, [OURS])
    expect(store['tracking:state']).toBeUndefined()
    await run(START + 65 * MIN, [])
    const first = store['tracking:state']
    await run(START + 70 * MIN, [])
    expect(store['tracking:state']).toBe(first)
  })

  it('starts the wait over when the stored absence time is unreadable', async () => {
    const { run, store } = world()
    await run(START + 60 * MIN, [OURS])
    store['tracking:state'] = JSON.stringify({ azureopenai: { feedAbsences: { [ID]: { since: 'garbage' } } } })
    expect(incident(await run(START + 65 * MIN, []))?.status).toBe('investigating')
    expect(incident(await run(START + 80 * MIN, []))?.status).toBe('resolved')
  })

  it('counts one affected day for 30 days, then leaves the window', async () => {
    const { run } = world()
    await run(START + 60 * MIN, [OURS])
    await run(START + 65 * MIN, [])
    const day = 86_400_000
    const inside = await run(START + 29 * day, [COSMOS])
    expect(incident(inside)?.status).toBe('resolved')
    expect(scoreFor(inside, undefined).metrics.affectedDays30d).toBe(1)
    expect(scoreFor(inside, undefined).metrics.mttrHours).toBeNull()
    expect(incident(await run(START + 31 * day, [COSMOS]))).toBeUndefined()
  })

  it('closes the alert it opened, with no duration', async () => {
    const { run } = world()
    await run(START + 60 * MIN, [OURS])
    await run(START + 65 * MIN, [])
    const ended = await run(START + 80 * MIN, [])
    const alerts = buildIncidentAlerts([{ ...ended, ...scoreFor(ended, undefined) } as never], new Map([[ID, new Set(['azureopenai'])]]))
    expect(alerts.map((a) => [a.key, a.title])).toEqual([[`alerted:res:${ID}`, '🟢 Azure OpenAI — Incident Resolved']])
  })
})

describe('#1664 — an operator duration on a resolved incident with no end', () => {
  const PIN = [{ id: ID, durationMin: 355 }]
  const end = new Date(START + 355 * MIN).toISOString()
  const live = { id: ID, title: 't', status: 'resolved' as const, impact: 'major' as const, startedAt: new Date(START).toISOString(), resolvedAt: null, duration: null, timeline: [] }
  const stored = (finalStatus: MonthlyIncidentEntry['finalStatus']): MonthlyIncidents => ({
    lastUpdated: '', services: { azureopenai: { count: 1, totalMinutes: 0, longestMinutes: 0, dates: [], incidentIds: [ID], durations: { [ID]: 0 }, incidents: [
      { id: ID, title: 't', startedAt: live.startedAt, resolvedAt: null, durationMin: 0, finalStatus, impact: 'major' }] } },
  })
  it('gets its end from start plus duration on the live list and in the archive', () => {
    expect(applyOverridesToIncidents([live], PIN)[0]).toMatchObject({ resolvedAt: end, duration: '5h 55m', durationPinned: true })
    expect(applyDurationOverridesCounted(stored('resolved'), PIN).data.services.azureopenai.incidents![0]).toMatchObject({ resolvedAt: end, durationMin: 355 })
  })
  it('does not end an incident that is still open', () => {
    const open = [{ ...live, status: 'investigating' as const }]
    expect(applyOverridesToIncidents(open, PIN)).toBe(open)
    expect(applyDurationOverridesCounted(stored('investigating'), PIN).data.services.azureopenai.incidents![0].resolvedAt).toBeNull()
  })
})
