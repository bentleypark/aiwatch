import { describe, it, expect, vi, afterEach } from 'vitest'
import { fetchService, stripComponentPrefix, SERVICES } from '../services'
import type { ServiceConfig } from '../types'

// #2094 — real ids/names from status.x.ai/api/compat/summary.json, read 2026-12-02.
const NAME: Record<string, string> = {
  rflc60xp5jp2: 'IDE',
  vsny1qv7v86c: 'Grok Build: Terminal UI',
  'cursor-ios': 'Grok Build: iOS',
  jh0714rgjgt4: 'Grok Build: cursor.com',
  mwv1g9sc7kdh: 'Grok Build: Cloud Agents',
  k0trcq273dr6: 'Grok Build: Automations',
  '2x2chyqwmkzl': 'Grok Build: Review Agents',
  'enterprise-dashboard': 'Grok Build: Dashboard',
  sm5wkcnqkvr9: 'Grok Bot',
  xwjpvdf81qh9: 'Origin',
  'third-party-models': 'Third-party Model Providers',
}
const COMPONENTS = Object.entries(NAME).map(([id, name]) => ({ id, name, status: 'operational' }))

const cursor = (): ServiceConfig => {
  const c = SERVICES.find((s) => s.id === 'cursor')
  if (!c) throw new Error('missing SERVICES config: cursor')
  return c
}

afterEach(() => { vi.restoreAllMocks() })

const fetchCursor = (componentStatus: Record<string, string> = {}, incidents: unknown[] = [], scheduledMaintenances: unknown[] = []) => {
  vi.stubGlobal('fetch', vi.fn(async () => new Response('', { status: 200 })))
  const summary = {
    status: { indicator: 'none', description: 'All Systems Operational' },
    components: COMPONENTS.map((c) => ({ ...c, status: componentStatus[c.id] ?? c.status })),
    incidents,
    scheduled_maintenances: scheduledMaintenances,
  }
  return fetchService(cursor(), { summary: summary as never, incidents: { incidents } as never } as never, undefined, {})
}

const incidentOn = (id: string, componentId: string, status: string) => ({
  id, name: 'Elevated errors', status: 'investigating', impact: 'minor',
  created_at: '2026-12-02T01:00:00.000Z', updated_at: '2026-12-02T01:05:00.000Z', started_at: '2026-12-02T01:00:00.000Z',
  monitoring_at: null, resolved_at: null, page_id: '0tp9ssgtptvs',
  components: COMPONENTS.filter((c) => c.id === componentId).map((c) => ({ ...c, status })),
  incident_updates: [{
    id: `evt_${id}`, status: 'investigating', body: 'We are investigating elevated errors.', incident_id: id,
    created_at: '2026-12-02T01:00:00.000Z', updated_at: '2026-12-02T01:00:00.000Z', display_at: '2026-12-02T01:00:00.000Z',
    affected_components: [{ code: componentId, name: NAME[componentId], old_status: 'operational', new_status: status }],
  }],
})

describe('#2094 stripComponentPrefix', () => {
  const row = (name: string) => ({ id: name, name, status: 'operational' as const })
  it.each([
    ['Grok Build: Cloud Agents', 'Cloud Agents'],
    ['IDE', 'IDE'],
    ['Origin', 'Origin'],
    ['Grok Build: ', 'Grok Build: '],
    ['Grok Build:Cloud Agents', 'Grok Build:Cloud Agents'],
    ['grok build: Cloud Agents', 'grok build: Cloud Agents'],
    ['Cloud Agents (Grok Build: beta)', 'Cloud Agents (Grok Build: beta)'],
  ])('%s → %s', (input, expected) => {
    expect(stripComponentPrefix([row(input)], 'Grok Build: ')[0].name).toBe(expected)
  })

  it('returns the same list when no prefix is configured', () => {
    const list = [row('Grok Build: iOS')]
    expect(stripComponentPrefix(list, undefined)).toBe(list)
  })

  it('keeps every other field and does not mutate its input', () => {
    const input = { id: 'x', name: 'Grok Build: iOS', status: 'degraded' as const, group: 'Apps' }
    const [out] = stripComponentPrefix([input], 'Grok Build: ')
    expect(out).toEqual({ id: 'x', name: 'iOS', status: 'degraded', group: 'Apps' })
    expect(input.name).toBe('Grok Build: iOS')
  })
})

describe('#2094 the cursor card publishes component names without the provider prefix', () => {
  it('components carry no "Grok Build: " prefix and keep their order and ids', async () => {
    const svc = await fetchCursor()
    const names = (svc.components ?? []).map((c) => c.name)
    expect(names.length).toBeGreaterThanOrEqual(2)
    expect(names.some((n) => n.startsWith('Grok Build: '))).toBe(false)
    expect(names).toContain('Cloud Agents')
    expect(names).toContain('IDE')
    expect((svc.components ?? []).find((c) => c.name === 'Cloud Agents')?.id).toBe('mwv1g9sc7kdh')
  })

  it('a down component keeps its id and status under the published name', async () => {
    const svc = await fetchCursor({ mwv1g9sc7kdh: 'major_outage' })
    expect(svc.status).not.toBe('operational')
    expect((svc.components ?? []).find((c) => c.id === 'mwv1g9sc7kdh')).toMatchObject({ name: 'Cloud Agents', status: 'down' })
  })

  it('an open incident on a prefixed component stays on the card with its raw component name', async () => {
    const inc = incidentOn('ps_cloud', 'mwv1g9sc7kdh', 'degraded_performance')
    const svc = await fetchCursor({ mwv1g9sc7kdh: 'degraded_performance' }, [inc])
    expect(svc.status).not.toBe('operational')
    expect(svc.incidents.map((i) => i.id)).toEqual(['ps_cloud'])
    expect(svc.incidents[0].componentNames).toEqual(['Grok Build: Cloud Agents'])
  })

  it('rows that merge with sibling cards on the shared page keep the provider name', async () => {
    const dash = incidentOn('ps_dash', 'enterprise-dashboard', 'major_outage')
    const maint = {
      id: 'maint_ios', name: 'iOS release window', status: 'scheduled', impact: 'maintenance',
      scheduled_for: new Date(Date.now() - 3_600_000).toISOString(), scheduled_until: new Date(Date.now() + 3_600_000).toISOString(),
      components: COMPONENTS.filter((c) => c.id === 'cursor-ios'), incident_updates: [],
    }
    const svc = await fetchCursor({ 'enterprise-dashboard': 'major_outage' }, [dash], [maint])
    expect(svc.referenceComponents?.map((c) => c.name).sort()).toEqual(['Grok Build: Dashboard', 'Grok Build: cursor.com'])
    expect(svc.referenceIncidents?.[0].componentNames).toEqual(['Grok Build: Dashboard'])
    expect(svc.scheduledMaintenances?.map((m) => m.componentNames)).toEqual([['Grok Build: iOS']])
  })
})

describe('#2094 the provider renaming the IDE component keeps the cursor badge and incident scope', () => {
  const RENAMED = 'Grok Build: Desktop'
  const rename = <T extends { id: string; name: string }>(list: T[]) =>
    list.map((c) => (c.id === 'rflc60xp5jp2' ? { ...c, name: RENAMED } : c))
  const renamedIncident = (id: string, status: string) => {
    const inc = incidentOn(id, 'rflc60xp5jp2', status)
    return {
      ...inc,
      components: rename(inc.components),
      incident_updates: inc.incident_updates.map((u) => ({
        ...u, affected_components: u.affected_components.map((a) => ({ ...a, name: RENAMED })),
      })),
    }
  }
  const fetchRenamed = (componentStatus: Record<string, string>, incidents: unknown[]) => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('', { status: 200 })))
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const summary = {
      status: { indicator: 'none', description: 'All Systems Operational' },
      components: rename(COMPONENTS).map((c) => ({ ...c, status: componentStatus[c.id] ?? c.status })),
      incidents,
    }
    return fetchService(cursor(), { summary: summary as never, incidents: { incidents } as never } as never, undefined, {})
  }

  it('an outage on the renamed component alone turns the badge and stays on the card', async () => {
    const svc = await fetchRenamed({ rflc60xp5jp2: 'partial_outage' }, [renamedIncident('ps_desktop', 'partial_outage')])
    expect(svc.status).not.toBe('operational')
    expect(svc.incidents.map((i) => i.id)).toEqual(['ps_desktop'])
    expect((svc.components ?? []).find((c) => c.id === 'rflc60xp5jp2')?.name).toBe('Desktop')
  })

  it('an incident still tagged with the old name stays on the card', async () => {
    const svc = await fetchRenamed({ mwv1g9sc7kdh: 'degraded_performance' }, [incidentOn('ps_old', 'rflc60xp5jp2', 'degraded_performance')])
    expect(svc.incidents.map((i) => i.id)).toEqual(['ps_old'])
  })
})
