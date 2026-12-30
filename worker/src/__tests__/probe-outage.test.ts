import { describe, it, expect, vi, afterEach } from 'vitest'
import workerModule from '../index'
import {
  PROBE_OUTAGE_KEY, currentProbeOutages, officialStatusOf, probeOutageOf, runProbeOutageCycle,
} from '../probe-outage'
import { PROBE_TARGETS, type ProbeResult, type ProbeSnapshot } from '../probe'
import { buildDailySummaryGroups, type DailySummaryData } from '../daily-summary'
import type { ServiceStatus } from '../types'
import { mockKV } from './helpers/unreadable-source'

// Shapes from prod `probe:24h`, 2026-12-27: Luma answered 403, then 503, then nothing.
const ok: ProbeResult = { status: 403, rtt: 540 }
const e503: ProbeResult = { status: 503, rtt: 380 }
const none: ProbeResult = { status: 0, rtt: -1 }
const limited: ProbeResult = { status: 429, rtt: 3 }

const T0 = Date.UTC(2026, 11, 27, 4, 45)
const at = (i: number) => new Date(T0 + i * 300_000).toISOString()
const snaps = (luma: ProbeResult[], extra: Record<string, ProbeResult[]> = {}): ProbeSnapshot[] => luma.map((r, i) => ({
  t: at(i),
  data: { luma: r, claude: { status: 401, rtt: 60 }, ...Object.fromEntries(Object.entries(extra).map(([id, rs]) => [id, rs[i]])) },
}))
const endOf = (snapshots: ProbeSnapshot[]) => Date.parse(snapshots[snapshots.length - 1].t)
const times = <T>(n: number, r: T): T[] => Array.from({ length: n }, () => r)

const svc = (id: string, name: string, over: Partial<ServiceStatus> = {}) => ({ id, name, status: 'operational', category: 'api', incidents: [], ...over }) as unknown as ServiceStatus
const lumaDown = svc('luma', 'Luma (Dream Machine)', {
  status: 'degraded',
  components: [{ id: '1', name: 'API', status: 'down' }, { id: '2', name: 'Dream Machine', status: 'operational' }],
} as Partial<ServiceStatus>)

describe('#2249 probeOutageOf', () => {
  it('needs 12 failed probes in a row', () => {
    expect(probeOutageOf(snaps([ok, ...times(11, none)]), 'luma')).toBeNull()
    expect(probeOutageOf(snaps([ok, ...times(12, none)]), 'luma')).toEqual({
      serviceId: 'luma', since: at(1), durationMs: 3_600_000, openStart: false, lastStatus: 0,
    })
  })
  it('one answer restarts the count', () => {
    expect(probeOutageOf(snaps([...times(20, none), ok, ...times(11, none)]), 'luma')).toBeNull()
  })
  it('a 429 is an answer', () => {
    expect(probeOutageOf(snaps([...times(11, none), limited]), 'luma')).toBeNull()
  })
  it('counts 5xx and timeouts together and names the latest', () => {
    const run = [ok, ...times(8, none), ...times(8, e503)]
    expect(probeOutageOf(snaps(run), 'luma')).toMatchObject({ since: at(1), lastStatus: 503 })
  })
  it('marks a run that fills the whole window', () => {
    expect(probeOutageOf(snaps(times(12, none)), 'luma')!.openStart).toBe(true)
  })
  it('counts a service added part-way from its first probe', () => {
    const late = snaps(times(20, ok)).map((s, i) => (i < 8 ? s : { ...s, data: { ...s.data, jina: none } }))
    expect(probeOutageOf(late, 'jina')).toMatchObject({ since: at(8), openStart: false })
  })
  it('lists only the services in an outage', () => {
    const series = snaps([ok, ...times(12, none)])
    expect(currentProbeOutages(series, endOf(series)).map((o) => o.serviceId)).toEqual(['luma'])
    expect(currentProbeOutages([])).toEqual([])
  })
})

describe('#2249 officialStatusOf', () => {
  it('names the affected components', () => {
    expect(officialStatusOf(lumaDown)).toEqual({ text: 'degraded (API down)', unreported: false })
  })
  it('is unreported only when the page is read and healthy', () => {
    expect(officialStatusOf(svc('jina', 'Jina AI'))).toEqual({ text: 'operational', unreported: true })
  })
  it.each([
    ['its own open incident', { incidents: [{ status: 'investigating', title: 'Elevated API errors' }] }, false],
    ['an open incident tagged to a component we do not count', { referenceIncidents: [{ status: 'identified', title: 'API down' }] }, false],
    ['a resolved incident only', { incidents: [{ status: 'resolved', title: 'Elevated API errors' }] }, true],
  ])('an operational page with %s', (_n, over, unreported) => {
    const s = officialStatusOf(svc('x', 'X', over as unknown as Partial<ServiceStatus>))
    expect(s).toEqual({ text: unreported ? 'operational' : 'operational, with an open incident', unreported })
  })
  it('announced maintenance counts as reported while it lasts', () => {
    const window = (from: number, to: number | null) => svc('x', 'X', { scheduledMaintenances: [{
      id: 'm', title: 'API maintenance', scheduledFor: new Date(Date.now() + from * 3_600_000).toISOString(),
      scheduledUntil: to === null ? null : new Date(Date.now() + to * 3_600_000).toISOString(), componentNames: ['API'],
    }] } as unknown as Partial<ServiceStatus>)
    const reported = { text: 'operational, with maintenance in progress', unreported: false }
    expect(officialStatusOf(window(-1, 1))).toEqual(reported)
    expect(officialStatusOf(window(-1, null))).toEqual(reported)
    expect(officialStatusOf(window(1, 2))).toEqual({ text: 'operational', unreported: true })
    expect(officialStatusOf(window(-2, -1))).toEqual({ text: 'operational', unreported: true })
  })
  it('an affected component is a report even when the service reads operational', () => {
    const s = officialStatusOf(svc('x', 'X', { components: [{ id: '1', name: 'API', status: 'down' }] } as Partial<ServiceStatus>))
    expect(s).toEqual({ text: 'operational (API down)', unreported: false })
  })
  it('a degraded page without an affected component is still a report', () => {
    expect(officialStatusOf(svc('x', 'X', { status: 'degraded' }))).toEqual({ text: 'degraded', unreported: false })
  })
  it.each<[string, ServiceStatus | undefined]>([
    ['no cached service', undefined],
    ['unknown', svc('x', 'X', { status: 'unknown' })],
    ['an operational verdict over an unreadable page', svc('x', 'X', { sourceUnknown: true })],
    ['a degraded verdict that came from our own probe', svc('x', 'X', { status: 'degraded', probeContradicted: true })],
    ['a frozen feed', svc('x', 'X', { incidentSourceStale: true })],
  ])('claims nothing for %s', (_n, s) => expect(officialStatusOf(s)).toEqual({ text: 'could not be read', unreported: false }))
})

describe('#2249 runProbeOutageCycle', () => {
  const run = async (kv: ReturnType<typeof mockKV>, snapshots: ProbeSnapshot[], accept = true) => {
    const send = vi.fn(async (_e: { title: string; description: string; color: number }) => accept)
    await runProbeOutageCycle(kv as never, send, snapshots, [lumaDown, svc('jina', 'Jina AI'), svc('claude', 'Claude API')], endOf(snapshots))
    return send.mock.calls.map(([e]) => e)
  }

  it('alerts once, stays quiet while it lasts, and sends one recovery', async () => {
    const kv = mockKV()
    const series = [ok, ...times(12, none)]
    const [alert, ...rest] = await run(kv, snaps(series))
    expect(rest).toEqual([])
    expect(alert.title).toBe('🚫 API not responding for 1h — Luma (Dream Machine)')
    expect(alert.description).toContain(`no response since <t:${(T0 + 300_000) / 1000}:f> (1h)`)
    expect(alert.description).toContain('Official status: degraded (API down)')
    expect(await run(kv, snaps([...series, none]))).toEqual([])
    expect(await run(kv, snaps([...series, none, ok, none, ok, ok]))).toEqual([])
    const [recovery] = await run(kv, snaps([...series, none, ok, none, ok, ok, ok]))
    expect(recovery.title).toBe('🟢 API answering again — Luma (Dream Machine)')
    expect(recovery.description).toContain('after 1h 15m')
    expect(await run(kv, snaps([...series, none, ok, none, ok, ok, ok, ok]))).toEqual([])
  })

  it('marks an outage the provider does not report', async () => {
    const [alert] = await run(mockKV(), snaps(times(13, ok), { jina: [ok, ...times(12, e503)] }))
    expect(alert.title).toBe('🚫 API returning HTTP 503 for 1h — Jina AI')
    expect(alert.description).toContain('Not reported by the provider')
  })

  it('puts the services that cross the line together in one message', async () => {
    const alerts = await run(mockKV(), snaps([ok, ...times(12, none)], { jina: [ok, ...times(12, e503)] }))
    expect(alerts).toHaveLength(1)
    expect(alerts[0].title).toBe('🚫 2 APIs are failing our probe')
    expect(alerts[0].description).toContain('Luma')
    expect(alerts[0].description).toContain('Jina AI')
  })

  it('retries a message Discord did not accept', async () => {
    const kv = mockKV()
    const series = [ok, ...times(12, none)]
    expect(await run(kv, snaps(series), false)).toHaveLength(1)
    expect(kv.store[PROBE_OUTAGE_KEY]).toBeUndefined()
    expect(await run(kv, snaps([...series, none]))).toHaveLength(1)
    const back = [...series, none, ok, ok, ok]
    expect(await run(kv, snaps(back), false)).toHaveLength(1)
    expect(await run(kv, snaps([...back, ok]))).toHaveLength(1)
  })

  it('sends nothing when the stored state cannot be read', async () => {
    const kv = mockKV()
    kv.get = (async () => { throw new Error('KV down') }) as never
    const send = vi.fn(async () => true)
    await expect(runProbeOutageCycle(kv as never, send, snaps(times(12, none)), [], Date.parse(at(11)))).rejects.toThrow('KV down')
    expect(send).not.toHaveBeenCalled()
  })

  it('sends nothing from a probe window that has stopped updating', async () => {
    const send = vi.fn(async () => true)
    const series = snaps([ok, ...times(12, none)])
    const last = Date.parse(at(12))
    await runProbeOutageCycle(mockKV() as never, send, series, [], last + 600_000)
    expect(send).not.toHaveBeenCalled()
    await runProbeOutageCycle(mockKV() as never, send, series, [], last + 599_999)
    expect(send).toHaveBeenCalledTimes(1)

    const held = mockKV({ [PROBE_OUTAGE_KEY]: JSON.stringify({ luma: at(0) }) })
    await runProbeOutageCycle(held as never, send, snaps(times(3, ok)), [], Date.parse(at(2)) + 600_000)
    expect(send).toHaveBeenCalledTimes(1)
  })

  it('writes the state once per cycle, whatever Discord answers', async () => {
    const kv = mockKV()
    const put = vi.spyOn(kv, 'put')
    await run(kv, snaps([ok, ...times(12, none)]), false)
    expect(put).not.toHaveBeenCalled()
    await run(kv, snaps([ok, ...times(12, none)]))
    expect(put).toHaveBeenCalledTimes(1)
  })

  it('starts over from a corrupt stored state', async () => {
    expect(await run(mockKV({ [PROBE_OUTAGE_KEY]: '{oops' }), snaps([ok, ...times(12, none)]))).toHaveLength(1)
  })

  it('forgets a service that is no longer probed', async () => {
    const kv = mockKV({ [PROBE_OUTAGE_KEY]: JSON.stringify({ gone: at(0) }) })
    expect(await run(kv, snaps([ok]))).toEqual([])
    expect(kv.store[PROBE_OUTAGE_KEY]).toBe('{}')
  })

  it('names every service when all probes fail, and again when all recover, within the Discord limit', async () => {
    const kv = mockKV()
    const long = PROBE_TARGETS.map(({ id }) => svc(id, `${id} ${'n'.repeat(30)}`, {
      status: 'degraded', components: times(4, { id: '1', name: 'c'.repeat(60), status: 'down' }),
    } as Partial<ServiceStatus>))
    const all = (n: number, r: ProbeResult, from: number): ProbeSnapshot[] =>
      Array.from({ length: n }, (_, i) => ({ t: at(from + i), data: Object.fromEntries(PROBE_TARGETS.map(({ id }) => [id, r])) }))
    const send = vi.fn(async (_e: { title: string; description: string; color: number }) => true)
    const named = () => PROBE_TARGETS.filter(({ id }) => send.mock.calls.some(([e]) => e.description.includes(`**${id} n`))).length

    await runProbeOutageCycle(kv as never, send, all(12, none, 0), long, Date.parse(at(11)))
    expect(named()).toBe(PROBE_TARGETS.length)
    expect(Math.max(...send.mock.calls.map(([e]) => e.description.length))).toBeLessThanOrEqual(4096)
    send.mockClear()
    await runProbeOutageCycle(kv as never, send, [...all(12, none, 0), ...all(3, ok, 12)], long, Date.parse(at(14)))
    expect(named()).toBe(PROBE_TARGETS.length)
    expect(kv.store[PROBE_OUTAGE_KEY]).toBe('{}')
  })
})

describe('#2249 daily report', () => {
  const base = { aiUsage: null, incidentCountToday: { newCount: 0, resolvedCount: 0 }, redditCount: 0 }
  afterEach(() => { vi.useRealTimers() })
  const action = (data: Partial<DailySummaryData>, ageMs = 0) => {
    vi.setSystemTime(endOf(data.probeSnapshots!) + ageMs)
    return buildDailySummaryGroups({ ...base, services: [lumaDown, svc('jina', 'Jina AI')], ...data } as DailySummaryData).find((g) => g.key === 'action')?.text ?? ''
  }

  it('lists an outage in progress first and leaves it out of the failures line', () => {
    const luma = [ok, ...times(299, none)]
    const text = action({ probeSnapshots: snaps(luma, { jina: luma.map((_, i) => (i > 100 && i < 280 ? e503 : ok)) }) })
    expect(text.trimStart().split('\n').slice(0, 2)).toEqual([
      '🚫 **API not answering now**',
      '🔴 Luma (Dream Machine) — no response for 1d · official: degraded (API down)',
    ])
    const failures = text.slice(text.indexOf('Probe failures'))
    expect(failures).toContain('Jina AI 5xx')
    expect(failures).not.toContain('Luma')
  })

  it('claims nothing current from a probe window that has stopped updating', () => {
    const text = action({ probeSnapshots: snaps([ok, ...times(12, none)]) }, 600_000)
    expect(text).not.toContain('not answering')
    expect(text).toContain('Luma (Dream Machine) timeout 12/13')
  })

  it('marks an outage the provider does not report', () => {
    expect(action({ services: [svc('luma', 'Luma')], probeSnapshots: snaps([ok, ...times(12, none)]) })).toContain('official: operational ⚠️ not reported')
  })

  it('adds no line when every API answers', () => {
    expect(action({ probeSnapshots: snaps(times(20, ok)) })).not.toContain('not answering')
  })
})

describe('#2249 the cron sends it', () => {
  afterEach(() => { vi.restoreAllMocks() })

  it('posts to the operator channel once the 12th probe fails', async () => {
    for (const m of ['log', 'warn', 'error'] as const) vi.spyOn(console, m).mockImplementation(() => {})
    const now = Date.now()
    const slot = Math.floor(now / 300_000) * 300_000
    const past = Array.from({ length: 12 }, (_, i) => ({
      t: new Date(slot - (12 - i) * 300_000).toISOString(), data: { luma: i === 0 ? ok : none, claude: ok },
    }))
    const kv = mockKV({ 'probe:24h': JSON.stringify({ snapshots: past }), 'services:latest': JSON.stringify({ services: [lumaDown] }) })
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      if (String(input).includes('api.lumalabs.ai')) throw new Error('timeout')
      return new Response('{}', { status: 200 })
    })
    const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext
    await workerModule.scheduled({ scheduledTime: now, cron: '*/5 * * * *' } as ScheduledEvent, { STATUS_CACHE: kv, DISCORD_WEBHOOK_URL: 'https://example.invalid/hook' } as never, ctx)
    const titles = fetchSpy.mock.calls.filter(([u]) => String(u).startsWith('https://example.invalid')).map(([, init]) => JSON.parse(String((init as RequestInit).body)).embeds?.[0]?.title)
    expect(titles.filter((t) => t?.includes('not responding'))).toEqual(['🚫 API not responding for 1h — Luma (Dream Machine)'])
    expect(Object.keys(JSON.parse(kv.store[PROBE_OUTAGE_KEY]))).toEqual(['luma'])
  }, 60_000)
})
