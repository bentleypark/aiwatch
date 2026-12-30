import { describe, it, expect, vi } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

vi.mock('../../hooks/useLang', () => ({ useLang: () => ({ t: (k) => k, lang: 'en' }) }))
vi.mock('../../utils/pageContext', () => ({ usePage: () => ({ page: 'service', setPage: () => {} }) }))
vi.mock('../../utils/analytics', () => ({ trackEvent: () => {} }))
vi.mock('../../utils/chartLoader', () => ({ ensureChart: () => Promise.resolve(null) }))

let CURRENT = null
vi.mock('../../hooks/usePolling', () => ({
  usePolling: () => ({
    services: [CURRENT], recentlyRecovered: {}, aiAnalysis: {}, loading: false, error: null,
    lastUpdated: new Date().toISOString(), refresh: () => {}, probeServiceIds: [], probe24h: [],
    reportFeed: [], supplyChainBanner: null, securityAlerts: [],
  }),
}))

const { default: ServiceDetails } = await import('../ServiceDetails')

const at = new Date(Date.now() - 86_400_000).toISOString()
const inc = (fields) => ({ id: 'i', title: 'Outage', status: 'resolved', impact: 'major', timeline: [], startedAt: at, resolvedAt: null, duration: null, ...fields })
const DAY_TOTAL = { id: 'd', resolvedAt: at, duration: '1h 42m', derived: 'status_history', derivedDay: at.slice(0, 10) }
const LABELS = ['svc.mttr.ongoing', 'svc.mttr.dailyOnly', 'incidents.duration.unknown', 'svc.mttr.none']

describe('ServiceDetails Recovery card with no recovery time to show (#1664)', () => {
  it.each([
    ['resolved, no stated end', [inc()], 'incidents.duration.unknown'],
    ['day totals only', [inc(DAY_TOTAL)], 'svc.mttr.dailyOnly'],
    ['a day total beside an unknown duration', [inc(DAY_TOTAL), inc()], 'incidents.duration.unknown'],
    ['still open', [inc({ status: 'investigating' })], 'svc.mttr.ongoing'],
    ['no incident', [], 'svc.mttr.none'],
  ])('%s', (_name, incidents, key) => {
    CURRENT = {
      id: 'azureopenai', name: 'Azure OpenAI', provider: 'Microsoft', category: 'api', status: 'operational',
      latency: null, uptime30d: null, lastChecked: new Date().toISOString(), incidents,
    }
    const html = renderToStaticMarkup(createElement(ServiceDetails, { serviceId: 'azureopenai' }))
    const [from, to] = [html.indexOf('svc.mttr<'), html.indexOf('svc.incidents.history')]
    expect(from).toBeGreaterThan(-1)
    expect(to).toBeGreaterThan(from)
    const card = html.slice(from, to)
    expect(LABELS.filter((k) => card.includes(k))).toEqual([key])
  })
})
