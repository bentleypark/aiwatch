import { describe, it, expect } from 'vitest'
import type { Incident } from '../../types'
import { impactedComponentIds, scopeRootlyIncidents, normalizeRootlyIncidents, type RootlyFeed } from '../rootly'

// #2215 — component names as status.mistral.ai listed them on 2026-12-22; Agents API's id is the configured one, Vibe's is a placeholder.
const AGENTS = { id: '040448d1-a48a-46a2-b902-738630eb3dc0', name: 'Agents API' }
const VIBE = { id: 'vibe-0000', name: 'Vibe' }
const COMPONENTS = [AGENTS, VIBE]

const inc = (id: string, title: string, componentIds?: string[]): Incident => ({
  id, title, status: 'resolved', impact: null, startedAt: '2026-10-19T17:00:00.000Z',
  resolvedAt: '2026-10-19T18:00:00.000Z', duration: '1h 0m', timeline: [],
  ...(componentIds ? { componentIds } : {}),
})
const excludeVibe = (list: Incident[]) => list.filter((i) => !i.title.toLowerCase().includes('vibe'))

describe('#2215 impactedComponentIds', () => {
  it('resolves every name to its page component id', () => {
    expect(impactedComponentIds(['Agents API', 'Vibe'], COMPONENTS)).toEqual({ ids: [AGENTS.id, VIBE.id], unresolved: 0 })
  })
  it('keeps the names that resolve when one does not', () => {
    expect(impactedComponentIds(['Agents API', 'Renamed API'], COMPONENTS)).toEqual({ ids: [AGENTS.id], unresolved: 1 })
  })
  it('is null when no name resolves, so the incident falls back to the title filter', () => {
    expect(impactedComponentIds(['Renamed API'], COMPONENTS)).toEqual({ ids: null, unresolved: 1 })
  })
  it('is null for an absent or empty list', () => {
    expect(impactedComponentIds(undefined, COMPONENTS).ids).toBeNull()
    expect(impactedComponentIds([], COMPONENTS).ids).toBeNull()
  })
})

describe('#2215 scopeRootlyIncidents', () => {
  const scope = [AGENTS.id]
  it('drops an incident that impacts only components outside the scope, whatever its title says', () => {
    const kong = inc('99b360a5', 'Kong connections dropped twice on 22.12.2026', [VIBE.id])
    expect(scopeRootlyIncidents([kong], scope, excludeVibe)).toEqual([])
  })
  it('keeps an in-scope incident whose title carries an excluded word', () => {
    const vibeTitled = inc('060f69a5', 'Vibe Code Web sessions failing', [AGENTS.id, VIBE.id])
    expect(scopeRootlyIncidents([vibeTitled], scope, excludeVibe)).toEqual([vibeTitled])
  })
  it('sends an untagged incident through the title filter', () => {
    const untaggedApi = inc('a', 'Agents API Degraded')
    const untaggedVibe = inc('b', 'Vibe web is degraded')
    expect(scopeRootlyIncidents([untaggedApi, untaggedVibe], scope, excludeVibe)).toEqual([untaggedApi])
  })
})

describe('#2215 normalizeRootlyIncidents tags impacted components', () => {
  const feed = (impacted?: string[]): RootlyFeed => ({
    fetchedAt: '2026-10-20T00:00:00.000Z',
    components: COMPONENTS.map((c) => ({ ...c, status: 'Operational' })),
    incidents: [{
      id: '060f69a5', title: 'Vibe Code Web sessions failing',
      updates: [{ status: 'Resolved', at: 'Oct 19, 2026 6:00 PM UTC', body: 'done' }],
      ...(impacted ? { impacted } : {}),
    }],
    coverage: { listed: 1, fetched: 1 },
  })
  it('sets componentIds from the Impacted names', () => {
    expect(normalizeRootlyIncidents(feed(['Agents API', 'Vibe'])).incidents[0].componentIds).toEqual([AGENTS.id, VIBE.id])
  })
  it('counts Impacted names that match no page component', () => {
    expect(normalizeRootlyIncidents(feed(['Agents API', 'Renamed API'])).unresolvedImpactedNames).toBe(1)
  })
  it('leaves componentIds unset when the page gave no list', () => {
    expect(normalizeRootlyIncidents(feed()).incidents[0]).not.toHaveProperty('componentIds')
  })
})
