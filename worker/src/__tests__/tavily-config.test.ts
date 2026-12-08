import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, it, expect } from 'vitest'
import { SERVICES, filterIncidents } from '../services'

// status.tavily.com/api/v2/summary.json components, read 2026-12-08.
const page: Array<{ id: string; name: string }> = JSON.parse(
  readFileSync(fileURLToPath(new URL('./fixtures/tavily-summary-2026-12-08.json', import.meta.url)), 'utf8'),
).components
const nameOf = (id: string) => page.find((c) => c.id === id)?.name
const tv = SERVICES.find((s) => s.id === 'tavily')!

describe('#392 — Tavily component scope', () => {
  it('every configured id exists on the page, and the scope plus the audit exclusions are the whole page', () => {
    const scope = tv.statusComponentIds as string[]
    for (const id of [...scope, ...(tv.rosterAuditExclude ?? []), ...(tv.incidentIoComponentId as string[])]) expect(nameOf(id), id).toBeDefined()
    expect(new Set([...scope, ...(tv.rosterAuditExclude ?? [])])).toEqual(new Set(page.map((c) => c.id)))
  })

  it('counts the API and the MCP server, and excludes the website', () => {
    expect((tv.statusComponentIds as string[]).map(nameOf).sort()).toEqual(['Tavily API Service', 'Tavily MCP'])
    expect((tv.incidentIoComponentId as string[]).map(nameOf).sort()).toEqual(['Tavily API Service', 'Tavily MCP'])
    expect([...(tv.incidentComponents ?? [])].sort()).toEqual(['Tavily API Service', 'Tavily MCP'])
    expect((tv.rosterAuditExclude ?? []).map(nameOf)).toEqual(['Tavily Website'])
  })
})

describe('#392 — Tavily incidents: only those the page tags onto the API or MCP', () => {
  const inc = (id: string, title: string, componentNames: string[] = []) =>
    ({ id, title, status: 'resolved', impact: 'minor', startedAt: '2026-09-17T00:00:00Z', duration: null, timeline: [], componentNames })

  it('keeps an API or MCP incident and drops the website one', () => {
    const kept = filterIncidents([
      inc('a', 'API service disruption', ['Tavily API Service']),
      inc('m', 'MCP service disruption', ['Tavily MCP']),
      inc('w', 'Tavily website degraded performance ', ['Tavily Website']),
    ] as never, tv)
    expect(kept.map((i) => i.id)).toEqual(['a', 'm'])
  })

  it('drops an incident the page HTML could not tag, so a website incident cannot slip in untagged', () => {
    expect(filterIncidents([inc('w', 'Tavily website degraded performance '), inc('a', 'API service disruption')] as never, tv)).toEqual([])
  })
})
