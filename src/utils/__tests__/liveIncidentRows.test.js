import { describe, it, expect } from 'vitest'
import { liveIncidentMap, unfilteredIncidentRows, unresolvedIncidentCount } from '../liveIncidentRows'

const rowsOf = (services, archives = {}, months = []) => unfilteredIncidentRows(services, archives, months, (r) => r)

// 2026-09-03, as GET /api/status serves it with #1338: two ids, one crossEventKey.
const KEY = 'xai:53g239'
const API = { id: 'xai-evt:mger3p', title: '[API] Models outage (regions: Global, US)', status: 'resolved', impact: 'major', startedAt: '2026-09-03T13:30:00.000Z', resolvedAt: '2026-09-03T17:09:14.000Z', crossEventKey: KEY }
const GROK = { id: 'xai-grok:53g239', title: '[Grok (Android, Build, grok.com, X, iOS, Office/Workspace Plugins)] Models outage', status: 'resolved', impact: 'major', startedAt: '2026-09-03T13:30:00.000Z', resolvedAt: '2026-09-03T17:09:14.000Z', crossEventKey: KEY }
const xai = (incidents) => ({ id: 'xai', name: 'SpaceXSI API', incidents })
const grok = (incidents) => ({ id: 'grok', name: 'Grok', incidents })

describe('unfilteredIncidentRows (#1338)', () => {
  it('one xAI event on both cards is ONE row naming both services', () => {
    const rows = rowsOf([xai([API]), grok([GROK])])
    expect(rows).toHaveLength(1)
    expect(rows[0].affectedNames).toEqual(['SpaceXSI API', 'Grok'])
  })

  it.each(['investigating', 'identified'])('ranks a raw %s member over a monitoring one, in either order (#2209)', (status) => {
    const a = xai([{ ...API, status: 'monitoring' }]), b = grok([{ ...GROK, status }])
    for (const services of [[a, b], [b, a]]) {
      const rows = new Set(liveIncidentMap(services, (inc, s) => ({ ...inc, serviceName: s.name })).values())
      expect([...rows].map((r) => [r.id, r.status])).toEqual([[GROK.id, status]])
    }
  })

  it('composite ids are the ones the per-service rows had before', () => {
    expect(rowsOf([xai([API]), grok([GROK])])[0].id).toBe('xai:xai-evt:mger3p')
  })

  it('two incidents of ONE service sharing a crossEventKey stay two rows — the worker keeps them apart', () => {
    const twin = { ...GROK, id: 'xai-grok:53g239-2' }
    expect(rowsOf([grok([GROK, twin])])).toHaveLength(2)
    expect(rowsOf([xai([API]), grok([GROK, twin])]).map((r) => r.affectedNames)).toEqual([['SpaceXSI API', 'Grok'], ['Grok']])
    expect(rowsOf([grok([GROK, twin]), xai([API])]).map((r) => [r.id, r.affectedNames])).toEqual([
      ['grok:xai-grok:53g239', ['Grok', 'SpaceXSI API']],
      ['grok:xai-grok:53g239-2', ['Grok']],
    ])
  })

  it('the row shows the more open of the two: a Grok surface still down outranks a resolved API', () => {
    const open = { ...GROK, status: 'investigating', resolvedAt: null }
    const [row] = rowsOf([xai([API]), grok([open])])
    expect(row.status).toBe('ongoing')
    expect(row.resolvedAt).toBeNull()
    expect(row.affectedNames).toEqual(['SpaceXSI API', 'Grok'])
  })

  it('a more open member replaces the row whole — no field of the other member survives', () => {
    const tagged = { ...API, derived: 'status_history' }
    const open = { ...GROK, status: 'investigating', resolvedAt: null }
    const [row] = rowsOf([xai([tagged]), grok([open])])
    expect(row.derived).toBeUndefined()
    expect(row.id).toBe('grok:xai-grok:53g239')
  })

  it('both resolved: the row carries the later resolution', () => {
    const later = { ...GROK, resolvedAt: '2026-09-03T17:30:00.000Z' }
    const [row] = rowsOf([xai([API]), grok([later])])
    expect(row.resolvedAt).toBe('2026-09-03T17:30:00.000Z')
  })

  it('different crossEventKeys stay two rows', () => {
    const rows = rowsOf([xai([API]), grok([{ ...GROK, crossEventKey: 'xai:other' }])])
    expect(rows).toHaveLength(2)
  })

  it('no crossEventKey: rows still group by raw id only', () => {
    const shared = { id: '461yvfrzpwtt', title: 'Elevated errors for multiple models', status: 'resolved', startedAt: '2026-09-03T13:26:04.201Z' }
    const rows = rowsOf([
      { id: 'claude', name: 'Claude API', incidents: [shared] },
      { id: 'claudeai', name: 'claude.ai', incidents: [shared] },
      xai([{ ...API, crossEventKey: undefined }]),
      grok([{ ...GROK, crossEventKey: undefined }]),
    ])
    expect(rows.map((r) => r.affectedNames)).toEqual([['Claude API', 'claude.ai'], ['SpaceXSI API'], ['Grok']])
  })

  it('the archive merge finds the joined row under either raw id and adds no duplicate', () => {
    const archives = { '2026-09': { services: {
      xai: { incidentList: [
        { id: API.id, title: API.title, startedAt: API.startedAt, finalStatus: 'resolved' },
        { id: 'xai-evt:60k8qx', title: '[API] Enterprise Voice Degraded (regions: Global, US)', startedAt: '2026-09-10T07:03:52.000Z', finalStatus: 'resolved' },
      ] },
      grok: { incidentList: [{ id: GROK.id, title: GROK.title, startedAt: GROK.startedAt, finalStatus: 'resolved' }] },
    } } }
    const rows = rowsOf([xai([API]), grok([GROK])], archives, ['2026-09'])
    expect(rows.map((r) => [r.id, r.affectedNames])).toEqual([
      ['xai:xai-evt:mger3p', ['SpaceXSI API', 'Grok']],
      ['xai:xai-evt:60k8qx', ['SpaceXSI API']],
    ])
  })

  describe('archive rows carrying crossEventKey (#1859)', () => {
    const archived = (inc) => ({ id: inc.id, title: inc.title, startedAt: inc.startedAt, resolvedAt: inc.resolvedAt, durationMin: 219, finalStatus: 'resolved', crossEventKey: inc.crossEventKey })
    const sept = (xaiRows, grokRows) => ({ '2026-09': { services: { xai: { incidentList: xaiRows }, grok: { incidentList: grokRows } } } })

    it('an event that left the live feed is still ONE row naming both services', () => {
      const rows = rowsOf([xai([]), grok([])], sept([archived(API)], [archived(GROK)]), ['2026-09'])
      expect(rows.map((r) => [r.id, r.affectedNames, r.fromArchive])).toEqual([['xai:xai-evt:mger3p', ['SpaceXSI API', 'Grok'], true]])
    })

    it('a card still live joins its archived twin from the other card without being replaced', () => {
      const rows = rowsOf([xai([]), grok([GROK])], sept([archived(API)], [archived(GROK)]), ['2026-09'])
      expect(rows.map((r) => [r.id, r.affectedNames, r.fromArchive])).toEqual([['grok:xai-grok:53g239', ['Grok', 'SpaceXSI API'], undefined]])
    })

    it('two archived rows of ONE service sharing a key stay two rows', () => {
      const twin = { ...archived(GROK), id: 'xai-grok:53g239-2' }
      const rows = rowsOf([grok([])], { '2026-09': { services: { grok: { incidentList: [archived(GROK), twin] } } } }, ['2026-09'])
      expect(rows.map((r) => [r.id, r.affectedNames])).toEqual([['grok:xai-grok:53g239', ['Grok']], ['grok:xai-grok:53g239-2', ['Grok']]])
    })

    it('archived rows without a key stay one row per card', () => {
      const rows = rowsOf([xai([]), grok([])], sept([{ ...archived(API), crossEventKey: undefined }], [{ ...archived(GROK), crossEventKey: undefined }]), ['2026-09'])
      expect(rows.map((r) => r.affectedNames)).toEqual([['SpaceXSI API'], ['Grok']])
    })
  })

  it('a shared id keeps the first service\'s row even when another card\'s copy is more open', () => {
    const shared = { id: '461yvfrzpwtt', title: 'Elevated errors for multiple models', status: 'resolved', startedAt: '2026-09-03T13:26:04.201Z', resolvedAt: '2026-09-03T16:00:00.000Z' }
    const [row] = rowsOf([
      { id: 'claude', name: 'Claude API', incidents: [shared] },
      { id: 'claudeai', name: 'claude.ai', incidents: [{ ...shared, status: 'investigating', resolvedAt: null }] },
    ])
    expect(row.id).toBe('claude:461yvfrzpwtt')
    expect(row.status).toBe('resolved')
  })
})

// #2027
describe('unresolvedIncidentCount (#2027)', () => {
  const live = (id, status, extra = {}) => ({ id, title: id, status, impact: 'minor', startedAt: '2026-11-18T01:00:00.000Z', resolvedAt: null, ...extra })
  const costs = { id: '01M7N9VNR6X5SEC90M1YCDB36D', title: 'Costs API data is delayed', status: 'monitoring', impact: 'minor', startedAt: '2026-11-17T17:46:15Z', resolvedAt: null, componentNames: ['Compliance API'] }

  // The payload of #2027: two service incidents and the Costs API delay as a reference incident under two services.
  const observed = [
    { id: 'bfl', name: 'FLUX', provider: 'Black Forest Labs', incidents: [live('237sqzlpytzg', 'monitoring')] },
    { id: 'claudeai', name: 'claude.ai', provider: 'Anthropic', incidents: [live('b5cq662qf2wm', 'identified')] },
    { id: 'openai', name: 'OpenAI', provider: 'OpenAI', incidents: [], referenceIncidents: [costs] },
    { id: 'chatgpt', name: 'ChatGPT', provider: 'OpenAI', incidents: [], referenceIncidents: [costs] },
  ]

  it('counts the reference incident the page lists, once although two services carry it', () => {
    expect(unresolvedIncidentCount(observed)).toBe(3)
  })

  it('a resolved reference incident and a resolved live incident are not counted', () => {
    const svcs = [
      { id: 'a', name: 'A', provider: 'A', incidents: [live('r1', 'resolved', { resolvedAt: '2026-11-18T02:00:00.000Z' })], referenceIncidents: [{ ...costs, id: 'ref-done', status: 'resolved' }] },
    ]
    expect(unresolvedIncidentCount(svcs)).toBe(0)
  })

  it('two open incidents of one xAI event on two cards are ONE row, as on the page', () => {
    const open = (inc) => ({ ...inc, status: 'investigating', resolvedAt: null })
    const svcs = [xai([open(API)]), grok([open(GROK)])]
    expect(rowsOf(svcs).filter((r) => r.status !== 'resolved')).toHaveLength(1)
    expect(unresolvedIncidentCount(svcs)).toBe(1)
  })
})
