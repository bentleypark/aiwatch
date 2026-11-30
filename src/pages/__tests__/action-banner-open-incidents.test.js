import { describe, it, expect, vi } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

vi.mock('../../components/RssCopyIcon', () => ({ default: () => null }))
vi.mock('../../components/SlackInstallLink', () => ({ default: () => null }))
vi.mock('../../components/StatusPill', () => ({ default: ({ status }) => createElement('span', { 'data-pill': status }) }))

const { ActionBanner } = await import('../Overview')

const t = (k) => k
const inc = (status, id = status) => ({ id, status, title: `title-${id}`, impact: 'major', startedAt: '2026-11-23T20:12:00Z', timeline: [] })
const svc = (id, status, incidents, extra = {}) => ({ id, name: `name-${id}`, category: 'api', status, incidents, ...extra })
const render = (services) => {
  const host = document.createElement('div')
  host.innerHTML = renderToStaticMarkup(createElement(ActionBanner, { services, setPage: () => {}, t }))
  return host
}
const section = (root) => root.querySelector('[data-testid="affected-open"]')
const cardsOutside = (root) => [...root.querySelectorAll('[data-testid="affected-entry"]')].filter((el) => !section(root)?.contains(el))

describe('#2082 — ActionBanner open-incident section', () => {
  it.each([
    ['monitoring', 'overview.incidents.monitoring'],
    ['investigating', 'incidents.status.ongoing'],
  ])('shows an operational service with a %s incident as an entry card under its own label', (status, stateKey) => {
    const root = render([svc('langsmith', 'operational', [inc(status)])])
    const sec = section(root)
    expect(sec.textContent).toContain('overview.affected.open')
    expect(sec.querySelectorAll('[data-testid="affected-entry"]').length).toBe(1)
    expect(sec.textContent).toContain(`title-${status}`)
    expect(sec.textContent).toContain(stateKey)
  })

  it('keeps a degraded service in the affected cards and an operational one in the section', () => {
    const root = render([svc('claudeai', 'degraded', [inc('monitoring', 'c1')]), svc('langsmith', 'operational', [inc('investigating', 'l1')])])
    expect(section(root).textContent).toContain('title-l1')
    expect(section(root).textContent).not.toContain('title-c1')
    expect(cardsOutside(root).map((el) => el.textContent).join()).toContain('title-c1')
    expect(cardsOutside(root).map((el) => el.textContent).join()).not.toContain('title-l1')
  })

  it('anchors a service with a live and a monitoring incident on the live one', () => {
    const root = render([svc('langsmith', 'operational', [inc('monitoring', 'm1'), inc('identified', 'i1')])])
    const header = section(root).querySelector('[data-testid="affected-entry"]').textContent
    expect(header).toContain('title-i1')
    expect(header).toContain('incidents.status.ongoing')
  })

  it('renders no section when no operational service has an open incident', () => {
    expect(section(render([svc('claudeai', 'degraded', [inc('identified')])]))).toBeNull()
  })

  it('puts the stripe on the card, not on the block', () => {
    const root = render([svc('langsmith', 'operational', [inc('monitoring')])])
    const card = section(root).querySelector('[data-testid="affected-entry"]')
    expect(card.getAttribute('style')).toContain('var(--blue)')
    expect(card.querySelector('[data-pill]').getAttribute('data-pill')).toBe('operational')
    expect(root.firstElementChild.getAttribute('style')).not.toContain('border-left')
  })

  it.each([
    ['a stale incident source', { incidentSourceStale: true }, inc('investigating')],
    ['an open incident with no usable start', {}, { ...inc('monitoring'), startedAt: null }],
  ])('renders no banner for %s', (_label, flags, incident) => {
    expect(render([svc('langsmith', 'operational', [incident], flags)]).innerHTML).toBe('')
  })
})
