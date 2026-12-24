import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { REPORT_NEW_CLIENT_JS, REPORT_NEW_CSS, parseReportNotice, reportClickBeacon, reportLinkHtml } from '../report-notice'
import { parseReportClickBody } from '../../../worker/src/report-click'
import { buildStatusView } from '../../../worker/src/status-view'
import { renderPage, renderDelegatedListeners } from '../../_is-down/html-template'
import { getSEOContent } from '../../_is-down/seo-content'
// @ts-expect-error — JS module, no types
import { isReportNew, markReportRead, REPORT_READ_KEY } from '../../../src/utils/reportNotice.js'
// @ts-expect-error — JS module, no types
import { makeLocalStorage, makeThrowingLocalStorage } from '../../../src/utils/__tests__/localStorageStub.js'

const SEEN = '2026-12-23T08:00:00.000Z'
const NOTICE = { month: '2026-11', seenAt: SEEN }
const DAY = 86_400_000

const mount = (html: string) => {
  document.body.innerHTML = html
  return new Function(`${REPORT_NEW_CLIENT_JS}\nreturn {reportIsNew,reportMarkRead}`)() as {
    reportIsNew: (month: string, seenAt: string) => boolean
    reportMarkRead: (month: string) => void
  }
}
const link = (badge = true) => reportLinkHtml({ notice: NOTICE, badge, fallbackLabel: 'Monthly Reports', location: 'l', source: 's' })
const badgeShown = () => {
  const b = document.querySelector('.report-new') as HTMLElement | null
  return !!b && !b.hidden
}

beforeEach(() => {
  vi.stubGlobal('localStorage', makeLocalStorage())
  vi.useFakeTimers()
  vi.setSystemTime(Date.parse(SEEN) + DAY)
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  document.body.innerHTML = ''
})

describe('NEW badge rule: the is-down script and the dashboard agree (#2224)', () => {
  it.each([
    ['unread, 1 day old', '', DAY, true],
    ['unread, 1 ms before 14 days', '', 14 * DAY - 1, true],
    ['unread, 14 days old', '', 14 * DAY, false],
    ['this month read', '2026-11', DAY, false],
    ['an earlier month read', '2026-10', DAY, true],
    ['a later month read', '2026-12', DAY, false],
    ['read mark across a year boundary', '2027-01', DAY, false],
  ])('%s', (_name, read, age, expected) => {
    if (read) localStorage.setItem(REPORT_READ_KEY, read)
    vi.setSystemTime(Date.parse(SEEN) + age)
    expect(mount('').reportIsNew(NOTICE.month, NOTICE.seenAt)).toBe(expected)
    expect(isReportNew(NOTICE)).toBe(expected)
  })

  it('each surface honours the mark the other one wrote, and neither moves it back', () => {
    const edge = mount('')
    edge.reportMarkRead('2026-11')
    expect(isReportNew(NOTICE)).toBe(false)
    markReportRead('2026-12')
    expect(edge.reportIsNew('2026-12', SEEN)).toBe(false)
    edge.reportMarkRead('2026-11')
    markReportRead('2026-11')
    expect(localStorage.getItem(REPORT_READ_KEY)).toBe('2026-12')
  })

  it('blocked storage throws on neither surface', () => {
    vi.stubGlobal('localStorage', makeThrowingLocalStorage())
    const edge = mount('')
    expect(() => { edge.reportMarkRead('2026-11'); markReportRead('2026-11') }).not.toThrow()
    expect(edge.reportIsNew('2026-11', SEEN)).toBe(true)
    expect(isReportNew(NOTICE)).toBe(true)
  })
})

describe('the is-down link', () => {
  it('names the month, links to it, and hides the badge until the script decides', () => {
    document.body.innerHTML = link()
    const a = document.querySelector('a')!
    expect(a.getAttribute('href')).toBe('/reports/2026-11/')
    expect(a.textContent).toBe('November 2026 report NEW →')
    expect(badgeShown()).toBe(false)
  })

  it('shows the badge to a new reader, tags the click, and hides it once opened', () => {
    mount(link())
    const a = document.querySelector('a')!
    expect(badgeShown()).toBe(true)
    expect(a.dataset.gaBadge).toBe('new')
    a.addEventListener('click', (e) => e.preventDefault())
    a.click()
    expect(badgeShown()).toBe(false)
    expect(a.dataset.gaBadge).toBe('new')
    a.click()
    expect(a.dataset.gaBadge).toBeUndefined()
    mount(link())
    expect(badgeShown()).toBe(false)
    expect(document.querySelector('a')!.dataset.gaBadge).toBeUndefined()
  })

  it('the badge styling keeps a hidden badge out of view', () => {
    document.body.innerHTML = `<style>${REPORT_NEW_CSS}</style>${link()}`
    const b = document.querySelector('.report-new') as HTMLElement
    expect(getComputedStyle(b).display).toBe('none')
    b.hidden = false
    expect(getComputedStyle(b).display).toBe('inline-block')
  })

  it('a link without a badge still records the read', () => {
    mount(link(false))
    const a = document.querySelector('a')!
    a.addEventListener('click', (e) => e.preventDefault())
    a.click()
    expect(localStorage.getItem(REPORT_READ_KEY)).toBe('2026-11')
  })

  it('without a known month it stays the index link', () => {
    const html = reportLinkHtml({ notice: null, badge: true, fallbackLabel: 'Monthly Reports', location: 'l', source: 's' })
    expect(html).toContain('href="/reports/"')
    expect(html).not.toContain('report-new')
  })

  it.each([undefined, null, {}, { month: '2026-13', seenAt: SEEN }, { month: '2026-11' }, { month: '2026-11', seenAt: '"><script>' }])('rejects %j', (v) => {
    expect(parseReportNotice(v)).toBeNull()
  })
})

function clickTwice(script: string) {
  const gtag = vi.fn()
  const fetchMock = vi.fn(async (_url: string, _init?: { body: string }) => new Response(''))
  vi.stubGlobal('gtag', gtag)
  vi.stubGlobal('fetch', fetchMock)
  mount(link())
  const handlers: EventListener[] = []
  const add = document.addEventListener.bind(document)
  const spy = vi.spyOn(document, 'addEventListener').mockImplementation((type: string, fn: unknown) => {
    if (type === 'click') { handlers.push(fn as EventListener); add(type, fn as EventListener) }
  })
  new Function(script)()
  spy.mockRestore()
  const a = document.querySelector('a')!
  a.addEventListener('click', (e) => e.preventDefault())
  a.click()
  a.click()
  handlers.forEach((h) => document.removeEventListener('click', h))
  return {
    ga: gtag.mock.calls.filter(([, name]) => name === 'click_reports').map(([, , p]) => p),
    sent: fetchMock.mock.calls.filter(([url]) => String(url).endsWith('/api/report-click')).map(([, init]) => JSON.parse(init!.body)),
  }
}

describe('wiring', () => {
  const payload = { services: [{ id: 'claude', name: 'Claude', category: 'api', status: 'operational' }], lastUpdated: SEEN, cached: true, latestReport: NOTICE } as never
  it.each([
    [{ kind: 'is-down', id: 'claude' }],
    [{ kind: 'is-down-group', ids: ['claude'], statusIds: [] }],
  ])('the %j view carries the notice', (view) => {
    expect((buildStatusView(view as never, payload) as { latestReport?: unknown }).latestReport).toEqual(NOTICE)
  })

  it('the service page counts each click, with the badge on the first one only, in GA and in the beacon', () => {
    const { ga, sent } = clickTwice(renderDelegatedListeners('claude', false).replace(/^<script>/, '').replace(/<\/script>$/, ''))
    expect(ga).toEqual([{ location: 'l', source: 's', badge: 'new' }, { location: 'l', source: 's' }])
    expect(sent).toEqual([{ surface: 'service', badge: true }, { surface: 'service', badge: false }])
  })

  it.each(['service', 'group'] as const)('the %s beacon sends a surface the worker accepts', (surface) => {
    const { sent } = clickTwice(reportClickBeacon(surface))
    expect(sent.map(parseReportClickBody)).toEqual([{ surface, badge: true }, { surface, badge: false }])
  })

  const page = (service: Record<string, unknown>) => {
    const svc = { id: 'claude', name: 'Claude', category: 'api', latency: null, uptime30d: null, lastChecked: SEEN, incidents: [], ...service }
    const args = [undefined, undefined, [], null, null, null, [], null, undefined, null, false, undefined, null, [], NOTICE]
    return (renderPage as (...a: unknown[]) => string)('claude', svc, getSEOContent('claude-api') ?? getSEOContent('claude'), [], ...args)
  }
  it.each([
    ['operational', { status: 'operational' }, true],
    ['partial', { status: 'operational', partialCount: 2 }, false],
    ['degraded', { status: 'degraded' }, false],
    ['down', { status: 'down' }, false],
    ['unreadable', { status: 'operational', sourceDead: true }, false],
  ])('service page, %s: names the month, badge %s', (_n, service, badge) => {
    const html = page(service as Record<string, unknown>)
    expect(html).toContain('href="/reports/2026-11/"')
    expect(html.includes('class="report-new"')).toBe(badge)
    expect(html).toContain('function reportIsNew')
    expect(html).toContain(REPORT_NEW_CSS)
  })
})
