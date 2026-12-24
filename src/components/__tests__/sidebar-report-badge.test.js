import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { createElement, act } from 'react'
import { createRoot } from 'react-dom/client'
import { makeLocalStorage } from '../../utils/__tests__/localStorageStub'
import { REPORT_READ_KEY } from '../../utils/reportNotice'
import { t } from '../../utils/lang'

const state = { lang: 'en', latestReport: null }
const trackEvent = vi.fn()
vi.mock('../../hooks/useLang', () => ({ useLang: () => ({ t: (k) => t(k, state.lang), lang: state.lang }) }))
vi.mock('../../hooks/usePolling', () => ({ usePolling: () => ({ services: [], latestReport: state.latestReport }) }))
vi.mock('../../utils/pageContext', () => ({ usePage: () => ({ page: { name: 'overview' }, setPage: () => {}, categoryFilter: 'all', setCategoryFilter: () => {} }) }))
vi.mock('../../utils/analytics', () => ({ trackEvent: (...a) => trackEvent(...a) }))
vi.mock('../SlackInstallLink', () => ({ default: () => null }))

const { default: Sidebar } = await import('../Sidebar')

let container, root
const render = () => {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  act(() => root.render(createElement(Sidebar, {})))
  const link = container.querySelector('a[href^="/reports/"]')
  link.addEventListener('click', (e) => e.preventDefault())
  return link
}

beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  vi.stubGlobal('localStorage', makeLocalStorage())
  vi.stubGlobal('__APP_VERSION__', '0')
  vi.stubGlobal('fetch', vi.fn(async () => new Response('')))
  Object.assign(state, { lang: 'en', latestReport: { month: '2026-11', seenAt: new Date(Date.now() - 86_400_000).toISOString() } })
  trackEvent.mockClear()
})
afterEach(() => {
  act(() => root.unmount())
  container.remove()
  vi.unstubAllGlobals()
})

describe('sidebar report link (#2224)', () => {
  it.each([['en', 'November report'], ['ko', '11월 리포트']])('%s: names the newest month and links to it', (lang, label) => {
    state.lang = lang
    const link = render()
    expect(link.getAttribute('href')).toBe('/reports/2026-11/')
    expect(link.textContent).toBe(`${label}NEW`)
  })

  it('opening it records the read, tags the click and removes the badge', () => {
    const link = render()
    act(() => link.click())
    expect(localStorage.getItem(REPORT_READ_KEY)).toBe('2026-11')
    expect(trackEvent).toHaveBeenCalledWith('click_reports', { badge: 'new' })
    expect(link.textContent).toBe('November report')
    act(() => link.click())
    expect(trackEvent).toHaveBeenLastCalledWith('click_reports', {})
    const sent = fetch.mock.calls.filter(([url]) => url.endsWith('/api/report-click')).map(([, init]) => JSON.parse(init.body))
    expect(sent).toEqual([{ surface: 'dashboard', badge: true }, { surface: 'dashboard', badge: false }])
  })

  it('without a known month it stays the index link', () => {
    state.latestReport = null
    const link = render()
    expect(link.getAttribute('href')).toBe('/reports/')
    expect(link.textContent).toBe('Reports')
  })
})
