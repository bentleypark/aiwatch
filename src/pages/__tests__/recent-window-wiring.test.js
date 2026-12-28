import { describe, it, expect, vi } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

// #2193 — Overview "Recent Incidents" and ServiceDetails "Incident History" keep an outage that started
// before the 7 days but resolved inside them.

vi.mock('../../hooks/useLang', () => ({ useLang: () => ({ t: (k) => k, lang: 'en' }) }))
vi.mock('../../utils/pageContext', () => ({ usePage: () => ({ page: 'service', setPage: () => {} }) }))
vi.mock('../../utils/analytics', () => ({ trackEvent: () => {} }))
vi.mock('../../utils/chartLoader', () => ({ ensureChart: () => Promise.resolve(null) }))
vi.mock('../../hooks/useSettings', () => ({ useSettings: () => ({ settings: { enabledServices: ['perplexity'] } }) }))

let CURRENT = null
vi.mock('../../hooks/usePolling', () => ({
  usePolling: () => ({
    services: [CURRENT], recentlyRecovered: {}, aiAnalysis: {}, loading: false, error: null,
    lastUpdated: new Date().toISOString(), refresh: () => {}, probeServiceIds: [], probe24h: [],
    reportFeed: [], supplyChainBanner: null, securityAlerts: [],
  }),
}))

const { default: Overview } = await import('../Overview')
const { default: ServiceDetails } = await import('../ServiceDetails')

const DAY = 86_400_000
const TITLE = 'Third-party connectors unavailable'
const withOutage = (resolvedAgoMs) => ({
  id: 'perplexity', name: 'Perplexity', provider: 'Perplexity', category: 'api', status: 'operational',
  latency: null, uptime30d: 99, lastChecked: new Date().toISOString(),
  incidents: [{
    id: 'long', title: TITLE, status: 'resolved', impact: 'minor', timeline: [], duration: '240h',
    startedAt: new Date(Date.now() - 10 * DAY).toISOString(), resolvedAt: new Date(Date.now() - resolvedAgoMs).toISOString(),
  }],
})

describe.each([
  ['Overview', () => renderToStaticMarkup(createElement(Overview))],
  ['ServiceDetails', () => renderToStaticMarkup(createElement(ServiceDetails, { serviceId: 'perplexity' }))],
])('%s', (_name, render) => {
  it('lists an outage resolved inside the 7 days that started before them', () => {
    CURRENT = withOutage(3_600_000)
    expect(render()).toContain(TITLE)
  })

  it('CONTROL — drops it once the resolution is older than 7 days', () => {
    CURRENT = withOutage(8 * DAY)
    expect(render()).not.toContain(TITLE)
  })
})
