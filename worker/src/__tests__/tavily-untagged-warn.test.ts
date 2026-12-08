import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, it, expect, vi, afterEach } from 'vitest'
import { SERVICES, fetchService } from '../services'
import { noIncidentTaggedInWindow } from '../parsers/incident-io'
import type { Incident } from '../types'

const DAY = 86_400_000
const NOW = Date.parse('2026-12-20T00:00:00Z')
const inc = (startedAt: string, status: Incident['status'] = 'resolved', componentNames: string[] = []): Incident =>
  ({ id: startedAt, title: 't', status, impact: 'minor', startedAt, duration: null, timeline: [], componentNames }) as Incident
const daysAgo = (n: number) => new Date(NOW - n * DAY).toISOString()

describe('noIncidentTaggedInWindow', () => {
  it('stays quiet when every untagged incident is older than the page window', () => {
    expect(noIncidentTaggedInWindow([inc(daysAgo(91)), inc(daysAgo(400))], NOW)).toBe(false)
  })
  it('fires on an untagged incident inside the window', () => {
    expect(noIncidentTaggedInWindow([inc(daysAgo(89)), inc(daysAgo(400))], NOW)).toBe(true)
  })
  it('fires on an unresolved incident that started before the window', () => {
    expect(noIncidentTaggedInWindow([inc(daysAgo(120), 'investigating')], NOW)).toBe(true)
  })
  it('stays quiet when any incident carries a tag, and on no incidents', () => {
    expect(noIncidentTaggedInWindow([inc(daysAgo(10)), inc(daysAgo(20), 'resolved', ['Tavily API Service'])], NOW)).toBe(false)
    expect(noIncidentTaggedInWindow([], NOW)).toBe(false)
  })
})

describe('fetchService — the untagged warn reads the window', () => {
  const tv = SERVICES.find((s) => s.id === 'tavily')!
  const summary = JSON.parse(
    readFileSync(fileURLToPath(new URL('./fixtures/tavily-summary-2026-12-08.json', import.meta.url)), 'utf8'),
  )
  const feed = (startedAt: string) => ({
    incidents: [{
      id: '01K1X4Y3VR0K96K7YZERD5R9TD', name: 'API service disruption', status: 'resolved', impact: 'minor',
      created_at: startedAt, updated_at: startedAt, resolved_at: startedAt, shortlink: '', components: null, incident_updates: [],
    }],
  })
  const kv = { get: async () => null, put: async () => {}, delete: async () => {} } as unknown as KVNamespace
  const run = async (startedAt: string) => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.stubGlobal('fetch', vi.fn(async (u: string | URL | Request) => {
      const url = String(u instanceof Request ? u.url : u)
      if (url.endsWith('/summary.json')) return new Response(JSON.stringify({ ...summary, status: { indicator: 'none' }, incidents: [] }), { status: 200 })
      if (url.endsWith('/incidents.json')) return new Response(JSON.stringify(feed(startedAt)), { status: 200 })
      return new Response('nope', { status: 404 })
    }))
    await fetchService(tv, undefined, kv, {})
    return warn.mock.calls.map((c) => String(c[0])).filter((m) => m.includes('NO incident could be tagged'))
  }
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks() })

  it('an incident older than the window raises no warn', async () => {
    expect(await run(daysAgo(400))).toEqual([])
  })
  it('an untagged incident inside the window raises it', async () => {
    expect(await run(daysAgo(10))).toHaveLength(1)
  })
})
