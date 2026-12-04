import { describe, it, expect, vi, afterEach } from 'vitest'
import type { StatuspageResponse } from '../parsers/statuspage'
import { incidentIoFiledStatuses } from '../parsers/incident-io'
import { fetchService, downclassifyAdvisoryIncidents, mergeRetainedIncidentHistory, SERVICES } from '../services'
import { buildIncidentAlerts } from '../alerts'
import { buildFeedResponse, dedupeSharedIncidents } from '../rss'
import { accumulateMonthlyIncidents, aggregateIncidentDurations, type MonthlyIncidentEntry } from '../monthly-archive'
import { monthlyScoredImpact } from '../parsers/rootly'
import { hasActiveIncident } from '../fallback'
import { isNonReliabilityAdvisory, severityEmoji, worstBadgeComponentStatus } from '../utils'
import type { Incident, ServiceConfig, ServiceStatus } from '../types'

const QUOTA_ORG = 'Anthropic Org Quota exceeded'
const QUOTA_USERS = 'Possible issues with users quota'

describe('#2105 — the verdict reads the badge component status', () => {
  it.each([
    [QUOTA_USERS, 'partial_outage', false],
    [QUOTA_USERS, 'major_outage', false],
    [QUOTA_USERS, 'degraded_performance', true],
    [QUOTA_USERS, undefined, true],
    [QUOTA_ORG, 'degraded_performance', false],
    [QUOTA_ORG, undefined, true],
    ['Issue with usage based billing', 'major_outage', false],
    ["We've suspended access to Claude Mythos 5 and Claude Fable 5", 'degraded_performance', true],
    ['Codex Usage Limits Depleting Faster Than Expected', 'degraded_performance', true],
    ['Delayed Costs data in the Compliance API', undefined, true],
    ['Increased quota for all Pro tiers', 'degraded_performance', true],
  ] as const)('%s / %s → advisory %s', (title, badgeComponentStatus, advisory) => {
    expect(isNonReliabilityAdvisory({ title, badgeComponentStatus })).toBe(advisory)
  })

  it('worst-of ignores statuses that are not an impact', () => {
    expect(worstBadgeComponentStatus('operational', 'under_maintenance', undefined)).toBeUndefined()
    expect(worstBadgeComponentStatus('partial_outage', 'degraded_performance')).toBe('partial_outage')
    expect(worstBadgeComponentStatus('degraded_performance', 'major_outage', 'operational')).toBe('major_outage')
  })
})

const cfg = (id: string): ServiceConfig => SERVICES.find((s) => s.id === id)!

const esc = (o: unknown) => JSON.stringify(o).replace(/"/g, '\\"')
const pageHtml = (impacts: unknown[]) =>
  `<script>self.__next_f.push([1,"\\"component_impacts\\":${esc(impacts)},\\"component_uptimes\\":[]"])</script>`

const AT = '2026-07-20T12:10:00Z'
const END = '2026-07-20T12:15:00Z'

const raw = (id: string, name: string, extra: Record<string, unknown> = {}) => ({
  id, name, status: 'resolved', impact: 'minor', created_at: AT, resolved_at: END, components: [], ...extra,
})

const page = (components: Array<{ id: string; name: string }>, incidents: unknown[]): { summary: StatuspageResponse; incidents: StatuspageResponse } => ({
  summary: { status: { indicator: 'none', description: 'ok' }, components: components.map((c) => ({ ...c, status: 'operational' })), incidents: [] } as never,
  incidents: { status: { indicator: 'none', description: 'ok' }, incidents } as never,
})

afterEach(() => vi.unstubAllGlobals())

const fetchWith = (id: string, prefetched: unknown) => {
  vi.stubGlobal('fetch', vi.fn(async () => new Response('', { status: 200 })))
  return fetchService(cfg(id), prefetched as never, undefined, {})
}

describe('#2105 — fetchService files the status from either page type', () => {
  it('incident.io: page component_impacts, badge group only (junie)', async () => {
    const config = cfg('junie')
    const badge = config.statusComponentIds![0]
    const impact = (component_id: string, status: string, incident: string) =>
      ({ component_id, status, status_page_incident_id: incident, start_at: AT, end_at: END })
    const html = pageHtml([
      impact(badge, 'partial_outage', 'users'),
      impact('01OUTSIDE', 'full_outage', 'users'),
      impact('01OUTSIDE', 'full_outage', 'org'),
      impact(badge, 'degraded_performance', 'org'),
      impact(badge, 'partial_outage', 'plain'),
    ])
    const { summary, incidents } = page(
      [{ id: badge, name: 'JetBrains AI' }, { id: '01OUTSIDE', name: 'Anthropic' }],
      [raw('users', QUOTA_USERS), raw('org', QUOTA_ORG), raw('plain', 'Elevated error rates')],
    )
    const svc = await fetchWith('junie', { summary, incidents, uptimeHtml: html })
    expect(Object.fromEntries(svc.incidents.map((i) => [i.id, i.badgeComponentStatus]))).toEqual({
      users: 'partial_outage', org: 'degraded_performance', plain: undefined,
    })
    expect(downclassifyAdvisoryIncidents([svc])[0].incidents.map((i) => i.impact)).toEqual(['minor', 'minor', 'minor'])
  })

  it('incident.io full_outage is filed as major_outage', () => {
    expect(incidentIoFiledStatuses(pageHtml([{ component_id: 'c', status: 'full_outage', status_page_incident_id: 'i' }])))
      .toEqual([{ incidentId: 'i', componentId: 'c', status: 'major_outage' }])
  })

  it('Statuspage: update history affected_components, badge group only (claude)', async () => {
    const API = cfg('claude').statusComponentId!
    const update = (code: string, new_status: string) =>
      ({ status: 'resolved', body: 'x', created_at: END, affected_components: [{ code, name: 'Claude API (api.anthropic.com)', new_status }] })
    const named = { components: [{ name: 'Claude API (api.anthropic.com)' }] }
    const { summary, incidents } = page(
      [{ id: API, name: 'Claude API (api.anthropic.com)' }, { id: 'other', name: 'Console' }],
      [
        raw('in', 'Billing issues', { ...named, incident_updates: [update(API, 'operational'), update(API, 'partial_outage')] }),
        raw('out', 'Billing and subscription management issues', { ...named, incident_updates: [update('other', 'partial_outage')] }),
      ],
    )
    const svc = await fetchWith('claude', { summary, incidents })
    expect(Object.fromEntries(svc.incidents.map((i) => [i.id, i.badgeComponentStatus]))).toEqual({
      in: 'partial_outage', out: undefined,
    })
  })
})

const incident = (extra: Partial<Incident> = {}): Incident => ({
  id: 'q1', title: QUOTA_USERS, status: 'investigating', impact: 'minor',
  startedAt: new Date(Date.now() - 60_000).toISOString(), duration: null, timeline: [], ...extra,
})
const service = (id: string, incidents: Incident[]): ServiceStatus => ({
  id, name: id, provider: 'P', category: 'api', status: 'degraded', latency: null, incidents,
}) as unknown as ServiceStatus

describe('#2105 — every consumer reads the same field', () => {
  const outage = incident({ badgeComponentStatus: 'partial_outage' })
  const entry = {
    id: 'q1', title: QUOTA_USERS, startedAt: AT, resolvedAt: END, durationMin: 5, finalStatus: 'resolved',
    impact: 'minor', badgeComponentStatus: 'partial_outage',
  } as MonthlyIncidentEntry

  it('emoji, fallback gate, monthly downtime and monthly Score', () => {
    expect(severityEmoji(service('a', []), outage, 'active')).toBe('🟡')
    expect(hasActiveIncident(service('a', [outage]) as never)).toBe(true)
    expect(aggregateIncidentDurations([entry], 1, 5, 5).totalMin).toBe(5)
    expect(monthlyScoredImpact(entry, false)).toBe('minor')
  })

  it('the archive row stores it, keeps the worst seen, and rehydrates it', () => {
    const svc = (st?: Incident['badgeComponentStatus']) =>
      service('junie', [incident({ status: 'resolved', resolvedAt: new Date().toISOString(), ...(st ? { badgeComponentStatus: st } : {}) })])
    const period = new Date().toISOString().slice(0, 7)
    let acc = accumulateMonthlyIncidents(null, [svc('partial_outage')], period, [])
    acc = accumulateMonthlyIncidents(acc, [svc('degraded_performance')], period, [])
    acc = accumulateMonthlyIncidents(acc, [svc()], period, [])
    const stored = acc.services.junie.incidents![0]
    expect(stored.badgeComponentStatus).toBe('partial_outage')
    expect(mergeRetainedIncidentHistory([], [stored], '2026-01-01T00:00:00Z')[0].badgeComponentStatus).toBe('partial_outage')
  })

  it('a row first stored without the status takes it on a later run', () => {
    const svc = (st?: Incident['badgeComponentStatus']) =>
      service('junie', [incident(st ? { badgeComponentStatus: st } : {})])
    const period = new Date().toISOString().slice(0, 7)
    const first = accumulateMonthlyIncidents(null, [svc()], period, [])
    expect(first.services.junie.incidents![0].badgeComponentStatus).toBeUndefined()
    const second = accumulateMonthlyIncidents(first, [svc('partial_outage')], period, [])
    expect(second.services.junie.incidents![0].badgeComponentStatus).toBe('partial_outage')
  })

  it('the feed item says New Incident, not Advisory', () => {
    const res = buildFeedResponse({ services: [{ ...service('claude', [outage]), name: 'Claude API' }] }, { scope: 'all' })
    expect(res.ok && res.xml).toContain('— New Incident</title>')
  })

  it('the alert is drawn from the service whose copy is the outage', () => {
    const quiet = { ...service('a', [incident({ impact: null })]), status: 'operational' as const }
    const loud = { ...service('b', [outage]), status: 'down' as const }
    expect(buildIncidentAlerts([quiet, loud], new Map(), Date.now())[0].title).toMatch(/^🔴/)
  })

  it('the feed keeps the first copy when it is already the outage', () => {
    const other = incident({ badgeComponentStatus: 'major_outage' })
    const [kept] = dedupeSharedIncidents([outage, other].map((i) => ({ incident: i, kind: 'active' as const })))
    expect(kept.incident).toBe(outage)
  })

  it('a shared resolved incident is not announced as an advisory clearing', () => {
    const done = { status: 'resolved', duration: '5m' } as const
    const quiet = incident({ ...done, impact: null })
    const loud = incident({ ...done, badgeComponentStatus: 'partial_outage' })
    const announced = new Map([['q1', new Set(['a', 'b'])]])
    for (const services of [[service('a', [quiet]), service('b', [loud])], [service('a', [loud]), service('b', [quiet])]]) {
      const [alert] = buildIncidentAlerts(services, announced, Date.now())
      expect(alert.title).toContain('Incident Resolved (5m)')
      expect(alert.advisory).toBeUndefined()
    }
  })

  it('a shared incident is an advisory only when every copy is one', () => {
    const quiet = incident({ impact: null })
    for (const services of [[service('a', [quiet]), service('b', [outage])], [service('a', [outage]), service('b', [quiet])]]) {
      const [alert] = buildIncidentAlerts(services, new Map(), Date.now())
      expect(alert.advisory).toBeUndefined()
      const entries = services.map((s) => ({ svc: s.id, incident: s.incidents[0], kind: 'active' as const }))
      const [kept] = dedupeSharedIncidents(entries)
      expect(kept.svc).toBe('a')
      expect(isNonReliabilityAdvisory(kept.incident)).toBe(false)
    }
  })
})
