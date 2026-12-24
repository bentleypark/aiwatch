// #2224 — the newest report reaches both is-down pages through their handlers.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import service from '../is-down'
import group from '../is-down-group'
import { REPORT_NEW_CSS, reportClickBeacon } from '../_shared/report-notice'
import { spyFetchWithEmptyReportFeed } from './fetch-stub'

const svc = (id: string, status = 'operational', extra = {}) => ({
  id, name: id, category: 'api', status, latency: 200, uptime30d: 99.9, lastChecked: new Date().toISOString(), incidents: [], ...extra,
})
const NOTICE = { month: '2026-11', seenAt: '2026-12-23T08:00:00.000Z' }
const claude = (overrides: Record<string, unknown> = {}) => ['claude', 'claudeai', 'claudecode'].map((id) => svc(id, 'operational', id === 'claudeai' ? overrides : {}))

describe('newest report on the is-down pages (#2224)', () => {
  let fetchMock: ReturnType<typeof vi.spyOn>
  beforeEach(() => { fetchMock = spyFetchWithEmptyReportFeed() })
  afterEach(() => { fetchMock.mockRestore() })

  const render = async (page: 'service' | 'group', services: unknown[], latestReport?: unknown) => {
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ services, fallbacks: [], latestReport }), { status: 200, headers: { 'Content-Type': 'application/json' } }))
    const res = page === 'service'
      ? await service(new Request('https://ai-watch.dev/api/is-down?slug=chatgpt'))
      : await group(new Request('https://ai-watch.dev/api/is-down-group?family=claude'))
    return res.text()
  }
  const badge = (html: string) => html.includes('class="report-new"')

  it.each([
    ['service', [svc('chatgpt')]],
    ['group', claude()],
  ] as const)('%s page: month link and badge, and a single changed link', async (page, services) => {
    const html = await render(page, services as unknown[], NOTICE)
    expect(html.match(/href="\/reports\/2026-11\/"/g)).toHaveLength(1)
    expect(html).toContain('November 2026 report')
    expect(badge(html)).toBe(true)
    expect(html).toContain('function reportIsNew')
    expect(html).toContain(REPORT_NEW_CSS)
    expect(html).toContain(reportClickBeacon(page))
  })

  it.each([
    ['degraded', { status: 'degraded' }],
    ['partial', { partialCount: 1 }],
    ['unknown', { status: 'unknown' }],
  ])('group page: one %s member hides the badge and keeps the link', async (_n, overrides) => {
    const html = await render('group', claude(overrides), NOTICE)
    expect(html).toContain('href="/reports/2026-11/"')
    expect(badge(html)).toBe(false)
  })

  it.each(['service', 'group'] as const)('%s page: a worker without the field leaves the index link', async (page) => {
    const html = await render(page, page === 'service' ? [svc('chatgpt')] : claude())
    expect(html).not.toContain('data-report-month="')
    expect(html).toContain('href="/reports/"')
  })
})
