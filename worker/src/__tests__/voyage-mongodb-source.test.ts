import { describe, it, expect, vi, afterEach } from 'vitest'
import { compactTimeline, mergeCompactTimelines, type CompactTimelineEntry, type MonthlyIncidentEntry } from '../monthly-archive'
import { attachRecordedIncidentHistory, fetchService, maintenanceScopeFor, mergeRetainedIncidentHistory, SERVICES } from '../services'
import { applySuppressions } from '../suppression'
import type { ServiceConfig, ServiceStatus } from '../types'

// #2239 — incidents and component ids from status.mongodb.com, read 2026-12-29; the maintenance windows are made up.
const cfg = (id: string) => SERVICES.find((s) => s.id === id) as ServiceConfig
const NOW = new Date('2026-12-29T01:00:00.000Z')
const VOYAGE = { id: 'qm4sbrwb7nys', name: 'VoyageAI Embedding and Reranking Models' }
const CLOUD = { id: '98lbmdz85yp0', name: 'MongoDB Cloud' }

const incident = (id: string, name: string, impact: string, at: string, resolvedAt: string, components: Array<{ id: string; name: string }>) => ({
  id, name, impact, status: 'resolved', created_at: at, started_at: at, updated_at: resolvedAt, resolved_at: resolvedAt, components,
  shortlink: `https://stspg.io/${id}`,
  incident_updates: [{ id: `${id}-u`, status: 'resolved', body: 'Resolved.', created_at: resolvedAt, updated_at: resolvedAt, display_at: resolvedAt }],
})
const UNTAGGED_VOYAGE = incident('5h65j8n6hzvq', 'Voyage rerank and AWS endpoint outage', 'major', '2026-12-28T18:00:00.000Z', '2026-12-28T18:00:00.000Z', [])
const TAGGED_VOYAGE = incident('2zp8gbb9dtf7', 'Elevated errors on VoyageAI APIs', 'major', '2026-08-03T18:47:47.659Z', '2026-08-03T21:18:54.577Z', [VOYAGE])
const ATLAS = incident('n19p01twhchp', 'MongoDB Atlas: Clusters in Azure may be unavailable', 'minor', '2026-12-13T21:45:21.085Z', '2026-12-14T14:49:32.370Z', [CLOUD])
const UNTAGGED_ATLAS = incident('844wt28jx8z4', 'MongoDB Atlas Log Integration service degraded', 'minor', '2026-08-28T14:30:00.000Z', '2026-08-28T14:30:00.000Z', [])

const window = (id: string, components: Array<{ id: string; name: string }>) => ({
  id, name: `${id} maintenance`, status: 'scheduled', components, incident_updates: [],
  scheduled_for: '2026-12-30T04:00:00.000Z', scheduled_until: '2026-12-30T10:00:00.000Z',
})

const read = (voyageStatus = 'operational', cloudStatus = 'operational', incidents = [UNTAGGED_VOYAGE, ATLAS, UNTAGGED_ATLAS, TAGGED_VOYAGE]): Promise<ServiceStatus> => {
  vi.stubGlobal('fetch', vi.fn(async () => new Response('', { status: 200 })))
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.useFakeTimers({ now: NOW, toFake: ['Date'] })
  return fetchService(cfg('voyageai'), {
    summary: {
      status: { indicator: cloudStatus === 'operational' ? 'none' : 'major', description: '' },
      components: [{ ...CLOUD, status: cloudStatus }, { ...VOYAGE, status: voyageStatus }],
      incidents: [], scheduled_maintenances: [window('atlas', [CLOUD]), window('voyage', [VOYAGE])],
    },
    incidents: { incidents },
    uptimeHtml: '<html></html>',
  } as never, undefined, {})
}

const row = (id: string, title: string, startedAt: string, resolvedAt: string) =>
  ({ id, title, startedAt, resolvedAt, durationMin: 18, finalStatus: 'resolved', impact: null })
const OLD_PAGE = [
  row('mstt3zng3y8v', 'Elevated 5XX status codes across all models', '2026-12-07T00:40:00.000Z', '2026-12-07T01:21:00.000Z'),
  row('0wpm84r9yvd9', 'Elevated 503 status codes across all models in US region', '2026-12-08T20:54:12.000Z', '2026-12-08T21:11:55.000Z'),
  row('dzq94nw609s2', 'Rerank and AWS endpoints partial outage', '2026-12-28T18:00:00.000Z', '2026-12-28T18:00:00.000Z'),
]
const kv = {
  get: vi.fn(async (key: string) => key === 'incidents:monthly:2026-12'
    ? JSON.stringify({ period: '2026-12', services: { voyageai: { incidents: OLD_PAGE } } }) : null),
} as unknown as KVNamespace

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); vi.useRealTimers() })

describe('#2239 Voyage AI read from the MongoDB status page', () => {
  it('keeps Voyage incidents and no other MongoDB incident', async () => {
    expect((await read()).incidents.map((i) => i.id)).toEqual(['5h65j8n6hzvq', '2zp8gbb9dtf7'])
  })

  it('keeps an incident tagged to the Voyage component whose title does not name Voyage', async () => {
    const svc = await read('operational', 'operational', [{ ...TAGGED_VOYAGE, name: 'Elevated 5xx errors' }, ATLAS])
    expect(svc.incidents.map((i) => i.id)).toEqual(['2zp8gbb9dtf7'])
  })

  it('takes the badge from the Voyage component, not from the page', async () => {
    expect((await read('operational', 'major_outage')).status).toBe('operational')
    expect((await read('major_outage', 'operational')).status).toBe('down')
  })

  it('shows only maintenance naming the Voyage component', async () => {
    expect((await read()).scheduledMaintenances?.map((m) => m.id)).toEqual(['voyage'])
  })

  it('publishes no uptime when the page carries no record for the component', async () => {
    const svc = await read()
    expect(svc.uptime30d ?? null).toBeNull()
    expect(svc.uptimeSource).toBeUndefined()
  })

  it('keeps the old page records in the window, and the re-filed incident once when its new id is suppressed', async () => {
    const svc = await read()
    await attachRecordedIncidentHistory([svc], kv, NOW, {})
    const [shown] = applySuppressions([svc], [{ scope: 'incident', incId: '5h65j8n6hzvq', svcId: 'voyageai' }])
    expect(shown.incidents.map((i) => i.id)).toEqual(['dzq94nw609s2', '0wpm84r9yvd9', 'mstt3zng3y8v', '2zp8gbb9dtf7'])
  })

  it('shows the stored updates of an old page record, and re-storing them changes nothing', async () => {
    const stored: CompactTimelineEntry[] = [
      { at: '2026-12-08T20:54:12.000Z', stage: 'investigating', text: 'Elevated levels of 503 status codes across all models in US region. We are investigating the issue.' },
      { at: '2026-12-08T20:54:12.926Z', stage: 'investigating' },
      { at: '2026-12-08T21:04:01.641Z', stage: 'monitoring' },
      { at: '2026-12-08T21:11:55.000Z', stage: 'resolved' },
      { at: '2026-12-08T21:11:55.439Z', stage: 'resolved' },
    ]
    const entry: MonthlyIncidentEntry = { ...OLD_PAGE[1], finalStatus: 'resolved', timeline: stored }
    const [shown] = mergeRetainedIncidentHistory([], [entry], '2026-12-01T00:00:00.000Z')
    expect(shown.timeline.map((t) => [t.stage, t.text])).toEqual([['investigating', stored[0].text], ['monitoring', null], ['resolved', null]])
    expect(mergeCompactTimelines(stored, compactTimeline(shown) ?? [])).toEqual(stored)
    const minuteApart: MonthlyIncidentEntry = { ...entry, timeline: [{ at: '2026-12-08T21:00:00.000Z', stage: 'monitoring' }, { at: '2026-12-08T21:01:00.000Z', stage: 'monitoring' }] }
    expect(mergeRetainedIncidentHistory([], [minuteApart], '2026-12-01T00:00:00.000Z')[0].timeline).toHaveLength(2)
    const twoStages: MonthlyIncidentEntry = { ...entry, timeline: [{ at: '2026-12-08T21:00:00.000Z', stage: 'investigating' }, { at: '2026-12-08T21:00:00.947Z', stage: 'resolved' }] }
    expect(mergeRetainedIncidentHistory([], [twoStages], '2026-12-01T00:00:00.000Z')[0].timeline.map((t) => t.stage)).toEqual(['investigating', 'resolved'])
    expect(mergeRetainedIncidentHistory([], [{ ...entry, timeline: undefined }], '2026-12-01T00:00:00.000Z')[0].timeline).toEqual([])
  })

  it('stops adding old page records once they are out of the window', async () => {
    expect(cfg('voyageai').retainIncidentHistoryUntil).toBe('2027-01-28T00:00:00.000Z')
    const svc = await read()
    await attachRecordedIncidentHistory([svc], kv, new Date('2027-01-28T00:00:00.000Z'), {})
    expect(svc.incidents.map((i) => i.id)).toEqual(['5h65j8n6hzvq', '2zp8gbb9dtf7'])
  })

  it('does not alert the operator about the uptime the page never publishes', () => {
    expect(cfg('voyageai').uptimeKnownAbsent).toBe(true)
  })
})

it('#2239 — a service that scopes a shared page\'s incidents scopes its maintenance too', () => {
  expect(maintenanceScopeFor(cfg('copilot'))).toEqual(['pjmpxvq2cmr2', 'cnnb39dkkk82'])
  expect(maintenanceScopeFor(cfg('junie'))).toEqual(cfg('junie').statusComponentIds)
  expect(maintenanceScopeFor(cfg('voyageai'))).toEqual(['qm4sbrwb7nys'])
})
