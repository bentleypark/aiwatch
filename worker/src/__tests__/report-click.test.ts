// #2224 — the monthly report link counter: ingest route → WAE point, and the daily read.
import { describe, it, expect, vi } from 'vitest'
import workerModule from '../index'
import { parseReportClickResponse, queryReportClicks, REPORT_CLICK_SURFACES } from '../report-click'
import { formatReportClickLine } from '../daily-summary'

const ORIGIN = 'https://ai-watch.dev'
const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext
function send(body: string, { origin = ORIGIN, headers = {} }: { origin?: string; headers?: Record<string, string> } = {}) {
  const writeDataPoint = vi.fn()
  const env = { ALLOWED_ORIGIN: ORIGIN, ANALYTICS: { writeDataPoint } } as never
  const req = new Request('https://worker.example/api/report-click', { method: 'POST', headers: { Origin: origin, ...headers }, body })
  return workerModule.fetch(req, env, ctx).then((res) => ({ status: res.status, points: writeDataPoint.mock.calls.map(([p]) => p) }))
}

describe('POST /api/report-click → WAE', () => {
  it.each(REPORT_CLICK_SURFACES)('records a %s click with and without the badge', async (surface) => {
    expect(await send(JSON.stringify({ surface, badge: true }))).toEqual({ status: 204, points: [{ blobs: [surface, 'new', 'unflagged'], doubles: [1], indexes: ['report-click'] }] })
    expect((await send(JSON.stringify({ surface, badge: false }))).points[0].blobs).toEqual([surface, 'plain', 'unflagged'])
  })

  it('tags a declared bot', async () => {
    const { points } = await send(JSON.stringify({ surface: 'service', badge: true }), { headers: { 'User-Agent': 'Googlebot/2.1' } })
    expect(points[0].blobs[2]).toBe('bot')
  })

  it.each([
    ['another origin', JSON.stringify({ surface: 'service' }), 'https://evil.example', 403],
    ['an unknown surface', JSON.stringify({ surface: 'made-up', badge: true }), ORIGIN, 400],
    ['a null body', 'null', ORIGIN, 400],
    ['a body that is not JSON', '{', ORIGIN, 400],
  ])('rejects %s without recording', async (_n, body, origin, status) => {
    expect(await send(body, { origin })).toEqual({ status, points: [] })
  })
})

describe('daily read', () => {
  const rows = [
    { surface: 'dashboard', badge: 'new', n: '2' }, { surface: 'dashboard', badge: 'plain', n: 3 },
    { surface: 'service', badge: 'plain', n: 1 }, { surface: 'other', badge: 'new', n: 9 },
  ]
  const COUNTS = { dashboard: { total: 5, badge: 2 }, service: { total: 1, badge: 0 }, group: { total: 0, badge: 0 } }

  it('sums per surface, bots excluded', async () => {
    const fetchImpl = vi.fn(async (_url: string, _init: { body: string }) => new Response(JSON.stringify({ data: rows })))
    expect(await queryReportClicks('acc', 'tok', fetchImpl as never)).toEqual(COUNTS)
    expect(fetchImpl.mock.calls[0][1].body).toContain("index1 = 'report-click' AND blob3 != 'bot'")
  })

  it('is null without credentials, on a failed query and on an unreadable answer', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect(await queryReportClicks(undefined, 'tok')).toBeNull()
    expect(await queryReportClicks('acc', 'tok', (async () => new Response('', { status: 500 })) as never)).toBeNull()
    expect(parseReportClickResponse({})).toBeNull()
    vi.restoreAllMocks()
  })

  it('prints both numbers per screen, zero days included, and nothing when unread', () => {
    expect(formatReportClickLine(COUNTS)).toBe('📊 **Monthly Report Links** (24h): dashboard 5 clicks (2 with NEW) · service pages 1 (0 with NEW) · group pages 0 (0 with NEW)')
    expect(formatReportClickLine(null)).toBe('')
  })
})
