import { describe, it, expect, vi } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

vi.mock('../../components/RssCopyIcon', () => ({ default: () => null }))
vi.mock('../../components/SlackInstallLink', () => ({ default: () => null }))
vi.mock('../../components/StatusPill', () => ({ default: ({ status }) => createElement('span', { 'data-pill': status }) }))

const { ActionBanner } = await import('../Overview')

const t = (k) => k
const inc = (status, id = status) => ({ id, status, title: `title-${id}`, impact: 'major', startedAt: '2026-11-23T20:12:00Z', timeline: [] })
const render = (services) => {
  const host = document.createElement('div')
  host.innerHTML = renderToStaticMarkup(createElement(ActionBanner, { services, setPage: () => {}, t }))
  return host
}
const section = (root) => root.querySelector('[data-testid="affected-monitoring"]')

describe('#2082 — ActionBanner monitoring section', () => {
  it('shows an operational monitoring-only service as an entry card under its own label', () => {
    const root = render([{ id: 'langsmith', name: 'LangSmith', category: 'api', status: 'operational', incidents: [inc('monitoring')] }])
    const sec = section(root)
    expect(sec.textContent).toContain('overview.affected.monitoring')
    expect(sec.querySelectorAll('[data-testid="affected-entry"]').length).toBe(1)
    expect(sec.textContent).toContain('title-monitoring')
    expect(sec.textContent).toContain('LangSmith')
    expect(root.textContent).toContain('overview.banner.viewIncidents')
  })

  it('keeps a degraded service with a monitoring incident in the affected cards, not the monitoring section', () => {
    const root = render([
      { id: 'claudeai', name: 'claude.ai', category: 'app', status: 'degraded', incidents: [inc('monitoring', 'c1')] },
      { id: 'langsmith', name: 'LangSmith', category: 'api', status: 'operational', incidents: [inc('monitoring', 'l1')] },
    ])
    const sec = section(root)
    expect(sec.textContent).toContain('title-l1')
    expect(sec.textContent).not.toContain('title-c1')
    const affectedCards = [...root.querySelectorAll('[data-testid="affected-entry"]')].filter((el) => !sec.contains(el))
    expect(affectedCards.map((el) => el.textContent).join()).toContain('title-c1')
    expect(affectedCards.map((el) => el.textContent).join()).not.toContain('title-l1')
  })

  it('lists a service with a live incident beside its monitoring one under investigating, not in the section', () => {
    const root = render([{ id: 'langsmith', name: 'LangSmith', category: 'api', status: 'operational', incidents: [inc('monitoring'), inc('ongoing')] }])
    expect(root.textContent).toContain('overview.banner.investigatingCount')
    expect(section(root)).toBeNull()
  })

  it('renders no section when nothing is monitoring-only', () => {
    expect(section(render([{ id: 'claudeai', name: 'claude.ai', category: 'app', status: 'degraded', incidents: [inc('identified')] }]))).toBeNull()
  })

  it('draws the monitoring card with the neutral border, not the degraded one', () => {
    const root = render([{ id: 'langsmith', name: 'LangSmith', category: 'api', status: 'operational', incidents: [inc('monitoring')] }])
    const card = section(root).querySelector('[data-testid="affected-entry"]')
    expect(card.getAttribute('style')).toContain('var(--blue)')
    expect(card.querySelector('[data-pill]').getAttribute('data-pill')).toBe('operational')
    expect(root.firstElementChild.getAttribute('style')).not.toContain('border-left')
  })

  it.each([
    ['a stale incident source', { incidentSourceStale: true }, inc('monitoring')],
    ['a monitoring incident with no usable start', {}, { ...inc('monitoring'), startedAt: null }],
  ])('renders no incident-less monitoring card for %s', (_label, flags, incident) => {
    const root = render([{ id: 'langsmith', name: 'LangSmith', category: 'api', status: 'operational', incidents: [incident], ...flags }])
    expect(section(root)).toBeNull()
    expect(root.innerHTML).toBe('')
  })
})
