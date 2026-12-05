import { describe, it, expect, vi, afterEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { fetchService, SERVICES } from '../services'
import type { KVLike } from '../utils'

// #1634 — status.x.ai/feed.xml as published on 2026-10-07, after xAI changed its tag shapes:
// `[Global (api.x.ai)]` / `[US (us.api.x.ai)]` region tags, `[grok.com]` for Grok on the web, and one
// shared guid for every tag of an event.

const FEED = readFileSync(new URL('./fixtures/xai-feed-2026-10-07.xml', import.meta.url), 'utf8')
const grok = SERVICES.find((s) => s.id === 'grok')!
const xai = SERVICES.find((s) => s.id === 'xai')!

function mockKV(): KVNamespace {
  const store: Record<string, string> = {}
  return {
    get: async (k: string) => store[k] ?? null,
    put: async (k: string, v: string) => { store[k] = v },
    delete: async (k: string) => { delete store[k] },
    list: async () => ({ keys: [], list_complete: true, cursor: undefined }),
  } as unknown as KVLike as unknown as KVNamespace
}

function stubFeed() {
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = String(typeof input === 'string' || input instanceof URL ? input : input.url)
    return new Response(url.endsWith('/feed.xml') ? FEED : '<html>ok</html>', { status: 200 })
  }))
}

afterEach(() => { vi.unstubAllGlobals() })

describe('#1634 — the 2026-10-07 status.x.ai feed shape', () => {
  it('xAI API card: one incident per event, regions merged, no Grok-tagged items, unique ids', async () => {
    stubFeed()
    const svc = await fetchService(xai, undefined, mockKV(), {})
    const titles = svc.incidents.map((i) => i.title)

    expect(titles).toEqual([
      '[API] Outages across API, Grok.com, and Grok Build (regions: Global, US)',
      '[API] Enterprise Voice Degraded (regions: Global, US)',
      '[API] Models outage (regions: Global, US)',
      '[API] grok-4.6 and grok-4.5 high error rate (regions: Global, US)',
    ])
    expect(new Set(svc.incidents.map((i) => i.id)).size).toBe(svc.incidents.length)
  })

  it('Grok card: grok.com joins the same-event surface group, unique ids', async () => {
    stubFeed()
    const svc = await fetchService(grok, undefined, mockKV(), {})
    const titles = svc.incidents.map((i) => i.title)

    expect(titles).toEqual([
      '[grok.com] grok.com',
      '[Grok (Build, grok.com)] Outages across API, Grok.com, and Grok Build',
      '[Grok (Android, Build, grok.com, X, iOS, Office/Workspace Plugins)] Models outage',
    ])
    expect(new Set(svc.incidents.map((i) => i.id)).size).toBe(svc.incidents.length)
  })

  it('#1338 — one event on both cards carries one crossEventKey; ids are unchanged', async () => {
    stubFeed()
    const api = await fetchService(xai, undefined, mockKV(), {})
    const app = await fetchService(grok, undefined, mockKV(), {})

    expect(api.incidents.map((i) => i.id)).toEqual(['xai-evt:w28qgm', 'xai-evt:60k8qx', 'xai-evt:mger3p', 'xai-evt:5fnog2'])
    expect(app.incidents.map((i) => i.id)).toEqual(['xai-grok:1am6s3t', 'xai-grok:1ffbseu', 'xai-grok:53g239'])

    const keys = (incs: typeof api.incidents) => incs.map((i) => i.crossEventKey)
    const [outages, voice, models, highError] = keys(api.incidents)
    const [grokCom, appOutages, appModels] = keys(app.incidents)
    expect(appOutages).toBe(outages)
    expect(appModels).toBe(models)
    expect(new Set([outages, voice, models, highError, grokCom]).size).toBe(5)
  })
})

// #2116 — the 2026-12-05 shape: `[Grok API: <product> (<region>, <host>)]`, `[Grok API: <product>]`,
// `[Grok: <surface>]`, alongside `[Grok Bot]` / `[Grok Build: …]` that belong to neither card.
const FEED_1205 = readFileSync(new URL('./fixtures/xai-feed-2026-12-05.xml', import.meta.url), 'utf8')

function stubFeed1205() {
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = String(typeof input === 'string' || input instanceof URL ? input : input.url)
    return new Response(url.endsWith('/feed.xml') ? FEED_1205 : '<html>ok</html>', { status: 200 })
  }))
}

describe('#2116 — the 2026-12-05 status.x.ai feed shape', () => {
  it('xAI API card: [Grok API: …] items admitted, one incident per event, unique ids', async () => {
    stubFeed1205()
    const svc = await fetchService(xai, undefined, mockKV(), {})

    expect(svc.incidents.map((i) => i.title)).toEqual([
      '[API] API model outage (regions: Global, US)',
      '[Grok API: Chat (Global, api.x.ai)] API Document Search Outage',
      '[API] Outages across API, Grok.com, and Grok Build (regions: Global, US)',
      '[Grok API: Voice] Enterprise Voice Degraded',
    ])
    expect(new Set(svc.incidents.map((i) => i.id)).size).toBe(svc.incidents.length)
  })

  it('Grok card: [Grok: …] surfaces admitted and merged per event; Grok Bot / Grok Build stay off', async () => {
    stubFeed1205()
    const svc = await fetchService(grok, undefined, mockKV(), {})

    expect(svc.incidents.map((i) => i.title)).toEqual([
      '[Grok: grok.com] API model outage',
      '[Grok: grok.com] Usage data slow or unavailable for some users.',
      '[Grok (Android, grok.com, Imagine, iOS, Voice)] Grok Degradation',
      '[Grok (Build, grok.com)] Outages across API, Grok.com, and Grok Build',
      '[Grok: Voice] Enterprise Voice Degraded',
    ])
    expect(new Set(svc.incidents.map((i) => i.id)).size).toBe(svc.incidents.length)
  })

  it('one event keeps one crossEventKey on both cards, and the 2026-09-22 event keeps its id across the rename', async () => {
    stubFeed1205()
    const api = await fetchService(xai, undefined, mockKV(), {})
    const app = await fetchService(grok, undefined, mockKV(), {})
    const byTitle = (incs: typeof api.incidents, prefix: string) => incs.find((i) => i.title.startsWith(prefix))!

    expect(byTitle(app.incidents, '[Grok: grok.com] API model outage').crossEventKey)
      .toBe(byTitle(api.incidents, '[API] API model outage').crossEventKey)
    expect(byTitle(api.incidents, '[API] Outages across API').id).toBe('xai-evt:w28qgm')
  })
})
