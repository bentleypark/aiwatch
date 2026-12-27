import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { fetchService, SERVICES } from '../services'

const luma = SERVICES.find((s) => s.id === 'luma')!
const TITLE = 'Luma Agents are undergoing maintenance'

type Status = 'downtime' | 'degraded' | 'maintenance' | 'resolved'
const affected = (status: Status) => ['8475672', '8750972'].map((id) => ({ status_page_resource_id: id, status }))

function indexJson(o: { type: string; updates: Status[] }) {
  const history = [
    { day: '2026-12-26', status: 'downtime', downtime_duration: 10076, maintenance_duration: 0 },
    { day: '2026-12-27', status: 'downtime', downtime_duration: 41000, maintenance_duration: 0 },
  ]
  const last = o.updates[o.updates.length - 1]
  const res = (id: string, name: string, down: boolean) => ({
    type: 'status_page_resource', id,
    attributes: { public_name: name, status: down && last !== 'resolved' ? last : 'operational', availability: 0.99, status_history: down ? history : history.map((h) => ({ ...h, status: 'operational', downtime_duration: 0 })) },
  })
  return JSON.stringify({
    data: { attributes: { aggregate_state: last === 'resolved' ? 'operational' : last, timezone: 'UTC' } },
    included: [
      res('8475672', 'API', true), res('8531280', 'Dream Machine', false), res('8750972', 'Luma Agents', true),
      ...o.updates.map((s, i) => ({ type: 'status_update', id: `u${i}`, attributes: { affected_resources: affected(s) } })),
      {
        type: 'status_report', id: '1167194',
        attributes: { title: TITLE, report_type: o.type, starts_at: '2026-12-26T21:12:03.703Z', aggregate_state: last, affected_resources: affected(last) },
        relationships: { status_updates: { data: o.updates.map((_, i) => ({ id: `u${i}` })) } },
      },
    ],
  })
}

const item = (pubDate: string, desc: string, n: number) => `<item><title>${TITLE}</title>
<link>https://status.lumalabs.ai/incident/1167194</link><pubDate>${pubDate}</pubDate>
<guid isPermaLink="false">https://status.lumalabs.ai/incident/1167194#${n}</guid><description>${desc}</description></item>`
const OPENED = item('Sat, 26 Dec 2026 21:12:03 -0000', TITLE, 1)
const CLOSED = item('Sun, 27 Dec 2026 05:00:00 -0000', 'All systems are operational', 2)

async function fetchLuma(o: { type: string; updates: Status[]; items?: string; indexStatus?: number; indexBody?: string; title?: string }) {
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = String(typeof input === 'string' || input instanceof URL ? input : input.url)
    if (url.endsWith('/index.json')) return new Response(o.indexBody ?? indexJson(o), { status: o.indexStatus ?? 200 })
    if (url.endsWith('/feed')) return new Response(`<rss><channel>${o.items ?? OPENED}</channel></rss>`.replaceAll(TITLE, o.title ?? TITLE), { status: 200 })
    return new Response('<html>ok</html>', { status: 200 })
  }))
  return fetchService(luma, undefined, undefined, {})
}
const run = async (o: Parameters<typeof fetchLuma>[0]) => (await fetchLuma(o)).incidents

beforeEach(() => { vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-12-27T11:24:00Z')) })
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks() })

describe('#2228 — a declared outage whose title ends with "maintenance"', () => {
  it('is published as the open incident, with no rebuilt row for any resource it lists', async () => {
    const incidents = await run({ type: 'manual', updates: ['downtime'] })
    expect(incidents.map((i) => [i.id, i.status, i.derived])).toEqual([['1167194', 'investigating', undefined]])
    expect(incidents[0].startedAt).toBe('2026-12-26T21:12:03.000Z')
  })

  it('counts a degraded report too', async () => {
    expect((await run({ type: 'manual', updates: ['degraded'] })).map((i) => i.id)).toEqual(['1167194'])
  })

  it('stays published after it resolves, when the report lists its resources as resolved', async () => {
    const incidents = await run({ type: 'manual', updates: ['downtime', 'resolved'], items: CLOSED + OPENED })
    expect(incidents.map((i) => [i.id, i.status])).toEqual([['1167194', 'resolved']])
  })

  it('an ordinary title that names one resource also replaces the rows of the others it affects', async () => {
    expect((await run({ type: 'manual', updates: ['downtime'], title: 'Luma Agents are failing' })).map((i) => i.id)).toEqual(['1167194'])
  })

  it('a report of type maintenance is still dropped', async () => {
    expect((await run({ type: 'maintenance', updates: ['downtime'] })).map((i) => i.id)).not.toContain('1167194')
  })

  it('a manual report that only ever put resources in maintenance is still dropped', async () => {
    expect((await run({ type: 'manual', updates: ['maintenance', 'resolved'], items: CLOSED + OPENED })).map((i) => i.id)).not.toContain('1167194')
  })

  it('the title rule still applies when index.json is unreadable', async () => {
    expect(await run({ type: 'manual', updates: ['downtime'], indexStatus: 503 })).toEqual([])
  })

  it('an index.json that answers 200 but does not parse reads as an unreadable source, not as healthy', async () => {
    const svc = await fetchLuma({ type: 'manual', updates: ['downtime'], indexBody: '<html>' })
    expect(svc.incidents).toEqual([])
    expect(svc.sourceUnknown).toBe(true)
  })
})
