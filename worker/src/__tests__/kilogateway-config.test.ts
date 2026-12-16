// #2197 — Kilo AI Gateway against status.kilo.ai as served 2026-12-16 (summary.json + incidents.json, unedited).

import { describe, it, expect, vi, afterEach } from 'vitest'
import { fetchService, SERVICES, uptimeScopeOf } from '../services'
import { API_TIER } from '../fallback'
import type { ServiceConfig } from '../types'
import summary from './fixtures/kilo-summary-2026-12-16.json'
import incidentsFeed from './fixtures/kilo-incidents-2026-12-16.json'

const config = SERVICES.find((s) => s.id === 'kilogateway') as ServiceConfig

const fetchKilo = (incidents: unknown[], componentStatus: Record<string, string> = {}) => {
  vi.stubGlobal('fetch', vi.fn(async () => new Response('', { status: 200 })))
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  const components = summary.components.map((c) => ({ ...c, status: componentStatus[c.id] ?? c.status }))
  return fetchService(config, {
    summary: { ...summary, components, incidents: incidents.filter((i) => (i as { status: string }).status !== 'resolved') } as never,
    incidents: { incidents } as never,
  } as never, undefined, {})
}

const byTitle = (needle: string) => incidentsFeed.incidents.find((i) => i.name.includes(needle))!

describe('kilogateway config (#2197)', () => {
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks() })

  it('is held out of the ranking from its add date and shares tier 3 with OpenRouter', () => {
    expect(config.addedAt).toBe('2026-12-16')
    expect(API_TIER.kilogateway).toBe(API_TIER.openrouter)
  })

  it('badges and measures uptime on the one Kilo AI Gateway component, which is on the page', () => {
    expect(config.statusComponentId).toBe('kdk5t7ljzmm1')
    expect(uptimeScopeOf(config)).toEqual(['kdk5t7ljzmm1'])
    const onPage = new Set(summary.components.map((c) => c.id))
    expect([config.statusComponentId, ...(config.referenceComponentIds ?? [])].filter((id) => !onPage.has(id!))).toEqual([])
  })

  it('counts the gateway incidents, including the one filed with no component, and none of the other products\'', async () => {
    const svc = await fetchKilo(incidentsFeed.incidents)
    expect(svc.incidents.map((i) => i.title).sort()).toEqual([
      'Anthropic models temporarily unavailable',
      'Kilo AI Gateway & API Degraded',
      'Ling 3.0 Flash (inclusionai/ling-3.0-flash) unavailable',
      'Users may be required to re-authenticate',
    ])
  })

  it('keeps an incident tagged only to Kilo Cloud Platform as a reference incident, even one about inference', async () => {
    const svc = await fetchKilo(incidentsFeed.incidents)
    const reference = (svc.referenceIncidents ?? []).map((i) => i.title)
    expect(reference).toContain(byTitle('BYOK').name)
    expect(reference).toContain(byTitle('Usage page').name)
    expect(svc.incidents.map((i) => i.id)).not.toContain(byTitle('BYOK').id)
  })

  it('drops Kilo Bot and website-only incidents entirely', async () => {
    const svc = await fetchKilo(incidentsFeed.incidents)
    const shown = [...svc.incidents, ...(svc.referenceIncidents ?? [])].map((i) => i.title)
    for (const needle of ['Kilo Bot for Slack degraded', 'Analytics unavailable']) {
      expect(shown).not.toContain(byTitle(needle).name)
    }
  })

  it('a degraded Kilo Cloud Platform alone leaves the badge operational', async () => {
    const svc = await fetchKilo([], { rkvq7kvz2zlh: 'major_outage' })
    expect(svc.status).toBe('operational')
  })

  it('a degraded Kilo AI Gateway component turns the badge non-operational', async () => {
    const svc = await fetchKilo([], { kdk5t7ljzmm1: 'partial_outage' })
    expect(svc.status).not.toBe('operational')
  })
})
