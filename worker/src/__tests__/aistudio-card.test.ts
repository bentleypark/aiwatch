import { describe, it, expect, vi, afterEach } from 'vitest'
import { SERVICES, fetchService, mergeAistudioIncidents } from '../services'
import { AISTUDIO_ENDPOINT, AISTUDIO_SCOPE, parseAistudioIncidents } from '../parsers/aistudio'
import type { TrackingStateBlob } from '../utils'

// Real ids and titles from the AI Studio status feed (read 2026-12-13). Component 3 is the whole Google
// AI Studio web app: Build and everything else Google files under it. The card keeps all of them.
const BUILD: Array<[string, string]> = [
  ['AIStudio-applets-outage-20251118', 'Apps in Build may not load due to global Cloudflare outage. Mitigations are underway.'],
  ['AIStudio-applets-outage-20260107', 'Apps in Build may not load due to esm.sh outage. Investigation is underway.'],
  ['AIStudio-applets-outage-20260218', 'AI Studio Build outage. Apps may not load. Mitigations are underway.'],
  ['AIStudio-applets-outage-20260219', 'AI Studio Build outage. Apps may not load. Mitigations are underway.'],
  ['AIStudio-applets-outage-index-20260219', 'AI Studio Build outage. Apps may not load. Mitigations are underway.'],
  ['AIStudio-applets-outage-index-20260220', 'AI Studio Build outage. 10% of agent requests are hanging.'],
  ['AIStudio-applets-loading-20260223', 'AI Studio Build experiencing intermittent issues.'],
  ['AIStudio-build-fixes-20260224', 'AI Studio Build experiencing intermittent issues.'],
  ['AIStudio-applets-issues-20260302', 'Increased error rates for Build requests.'],
  ['AIStudio-applets-outage-20260429', 'AI Studio Build outage'],
  ['AIStudio-latency-issue-20260402', 'AI Studio Build experiencing latency issues.'],
  ['AIStudio-build-environments-20260714', 'Issues with apps in AI Studio Build.'],
  ['AIStudio-build-apps-20261022', 'Issues with apps in AI Studio Build'],
]
const NOT_BUILD: Array<[string, string]> = [
  ['AIStudio-api-keys-outage-20261030', 'Major outage affecting API key traffic in AI Studio'],
  ['AIStudio-billing-issues-20260916', 'Issues with AI Studio Billing and payment settings'],
  ['AIStudio-partial-outage-20260530', 'Partial outage impacting some AI Studio features'],
  ['AIStudio-create-dataset-failures-20260503', 'CreateDataset failures in AI Studio'],
  ['AIStudio-model-errors-20260417', 'AI Studio experiencing increased error rates.'],
  ['AIStudio-spend-cap-issue-20260321', 'AI Studio Spend Cap experiencing intermittent issues.'],
  ['AIStudio-model-quota-issues-20260303', 'Increased error rates for model quota.'],
  ['AIStudio-logs-and-datasets-outage-20251111', 'Gemini API Logs may not appear for some users. Investigation is underway.'],
  ['AIStudio-code-assistant-outage-20251016', 'AI Studio Code Assistant outage.'],
  ['AIStudio-initial-load-issue-20250904', 'AI Studio may not load for some users.'],
  ['AIStudio-listmodels-outage-20250904', 'ListModels requests fail for all users. Investigation is underway.'],
  ['AIStudio-apikeys-quota-issue-20250903', 'API key requests may fail for some users. Investigation is underway.'],
  ['AIStudio-video-extraction-failures-20250506', 'Video processing failures in AI Studio'],
  ['AI-Studio-Drive-Link-Issue-20250117', 'AI Studio Drive Link Issue'],
]

type Entry = [string, string, number, unknown[], number, number[]]
const entry = (id: string, title: string, components: number[], resolved = true): Entry => [
  id, title, 1,
  resolved
    ? [[1, 't', ['1776466800'], 'Detected'], [4, 't', ['1776470400'], 'Resolved']]
    : [[1, 't', ['1776466800'], 'Detected']],
  0, components,
]
const wrap = (entries: Entry[]) => [[entries]]

describe('#2179 — the AI Studio scope keeps every component-3 incident', () => {
  it('keeps Build and non-Build component-3 incidents alike', () => {
    const all = [...BUILD, ...NOT_BUILD]
    const data = wrap(all.map(([id, title]) => entry(id, title, [3])))
    const kept = parseAistudioIncidents(data, AISTUDIO_SCOPE).map((i) => i.id.replace('aistudio:', ''))
    expect(kept).toEqual(all.map(([id]) => id))
  })

  it('keeps a component-3 incident that Google also files under the Gemini API', () => {
    const data = wrap([entry('Spanner-outage-20260521', 'Infrastructure outage', [3, 1])])
    expect(parseAistudioIncidents(data, AISTUDIO_SCOPE)).toHaveLength(1)
  })

  it('drops an incident that names Build but is not filed under component 3', () => {
    const data = wrap([entry('GeminiAPI-build-failure-20260101', 'Build failures on the Gemini API', [1])])
    expect(parseAistudioIncidents(data, AISTUDIO_SCOPE)).toEqual([])
  })

  it('drops an incident with no components at all', () => {
    const data = wrap([entry('AIStudio-untagged-20260101', 'Issues with apps in AI Studio Build', [])])
    expect(parseAistudioIncidents(data, AISTUDIO_SCOPE)).toEqual([])
  })
})

function mockResponse(opts: { ok: boolean; status?: number; json?: () => Promise<unknown> }): Response {
  return {
    ok: opts.ok,
    status: opts.status ?? (opts.ok ? 200 : 500),
    json: opts.json ?? (() => Promise.resolve([])),
    body: { cancel: vi.fn().mockResolvedValue(undefined) },
  } as unknown as Response
}

describe('#2179 — mergeAistudioIncidents reports how a read failed, and leaves Gemini\'s scope alone', () => {
  const warn = () => vi.spyOn(console, 'warn').mockImplementation(() => {})
  const info = () => vi.spyOn(console, 'info').mockImplementation(() => {})

  afterEach(() => vi.restoreAllMocks())

  it.each([
    ['a fetch that threw', null, { source: 'aistudio', phase: 'transport' }],
    ['an HTTP 403', mockResponse({ ok: false, status: 403 }), { source: 'aistudio', phase: 'http', httpStatus: 403 }],
    ['a body that is not JSON', mockResponse({ ok: true, json: () => Promise.reject(new SyntaxError('bad')) }), { source: 'aistudio', phase: 'decode' }],
    ['a 200 whose body holds no entries', mockResponse({ ok: true, json: () => Promise.resolve([[[]]]) }), { source: 'aistudio', phase: 'shape' }],
  ])('%s is a failure', async (_label, res, failure) => {
    warn(); info()
    const out = await mergeAistudioIncidents([], res, 'aistudio', undefined, AISTUDIO_SCOPE)
    expect(out.failure).toEqual(failure)
  })

  it('a read that returned entries is not a failure, even when none of them is component 3', async () => {
    info()
    const res = mockResponse({ ok: true, json: () => Promise.resolve(wrap([entry('GeminiAPI-batch-20260101', 'Gemini API batch', [1])])) })
    const out = await mergeAistudioIncidents([], res, 'aistudio', undefined, AISTUDIO_SCOPE)
    expect(out.failure).toBeUndefined()
    expect(out.incidents).toEqual([])
  })

  it('the default scope still takes API incidents and not a component-3-only one', async () => {
    info()
    const payload = wrap([entry('GeminiAPI-batch-20260101', 'Gemini API batch', [1]), entry(BUILD[0][0], BUILD[0][1], [3])])
    const out = await mergeAistudioIncidents([], mockResponse({ ok: true, json: () => Promise.resolve(payload) }), 'gemini')
    expect(out.incidents.map((i) => i.id)).toEqual(['aistudio:GeminiAPI-batch-20260101'])
  })
})

describe('#2179 — the aistudio card through fetchService', () => {
  const card = SERVICES.find((s) => s.id === 'aistudio')!

  afterEach(() => vi.unstubAllGlobals())

  function stubFeed(respond: () => Response) {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url === AISTUDIO_ENDPOINT) return respond()
      if (url === card.statusUrl) return new Response('', { status: 200 })
      throw new Error(`unexpected fetch: ${url}`)
    }))
  }

  it('an ongoing component-3 incident degrades the card, and no API / Multimodal Live rows are attached', async () => {
    stubFeed(() => new Response(JSON.stringify(wrap([entry(BUILD[2][0], BUILD[2][1], [3], false), entry('GeminiAPI-batch-20260101', 'Gemini API batch', [1], false)])), { status: 200 }))
    vi.spyOn(console, 'info').mockImplementation(() => {})
    const result = await fetchService(card, undefined, undefined, {})
    expect(result.status).toBe('degraded')
    expect(result.incidents.map((i) => i.id)).toEqual([`aistudio:${BUILD[2][0]}`])
    expect(result.components ?? []).toEqual([])
    expect(result.sourceUnknown).toBeUndefined()
  })

  it('an ongoing incident that does not name Build still counts against the card', async () => {
    stubFeed(() => new Response(JSON.stringify(wrap([entry('AIStudio-api-keys-outage-20261030', 'Major outage affecting API key traffic in AI Studio', [3], false)])), { status: 200 }))
    vi.spyOn(console, 'info').mockImplementation(() => {})
    const result = await fetchService(card, undefined, undefined, {})
    expect(result.status).not.toBe('operational')
    expect(result.incidents.map((i) => i.id)).toEqual(['aistudio:AIStudio-api-keys-outage-20261030'])
    expect(result.sourceUnknown).toBeUndefined()
  })

  it.each([
    ['an HTTP 403', () => new Response('', { status: 403 }), { source: 'aistudio', phase: 'http', httpStatus: 403 }],
    ['an empty feed', () => new Response(JSON.stringify([[[]]]), { status: 200 }), { source: 'aistudio', phase: 'shape' }],
  ])('%s is flagged sourceUnknown at once and becomes unknown on the third cycle', async (_label, respond, failure) => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.spyOn(console, 'info').mockImplementation(() => {})
    stubFeed(respond)
    const tracking: TrackingStateBlob = {}
    const first = await fetchService(card, undefined, undefined, tracking)
    expect(first.status).toBe('operational')
    expect(first.sourceUnknown).toBe(true)
    const second = await fetchService(card, undefined, undefined, tracking)
    expect(second.sourceUnknown).toBe(true)
    const third = await fetchService(card, undefined, undefined, tracking)
    expect(third.status).toBe('unknown')
    expect(third.sourceUnknown).toBe(true)
    expect(tracking.aistudio?.sourceReadFailure).toEqual(failure)
    vi.restoreAllMocks()
  })

  it('a thrown fetch records the transport failure with its error kind', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.spyOn(console, 'info').mockImplementation(() => {})
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url === AISTUDIO_ENDPOINT) throw new Error('connection reset')
      return new Response('', { status: 200 })
    }))
    const tracking: TrackingStateBlob = {}
    const result = await fetchService(card, undefined, undefined, tracking)
    expect(result.sourceUnknown).toBe(true)
    expect(tracking.aistudio?.sourceReadFailure).toEqual({ source: 'aistudio', phase: 'transport', errorKind: 'network' })
    vi.restoreAllMocks()
  })

  it('Gemini does not become sourceUnknown on a failed AI Studio read (its Vertex feed still stands)', async () => {
    const gemini = SERVICES.find((s) => s.id === 'gemini')!
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url === AISTUDIO_ENDPOINT) return new Response('', { status: 403 })
      if (url === gemini.statusUrl) return new Response('', { status: 200 })
      if (url === 'https://status.cloud.google.com/incidents.json') return new Response(JSON.stringify([]), { status: 200 })
      throw new Error(`unexpected fetch: ${url}`)
    }))
    const result = await fetchService(gemini, undefined, undefined, {})
    expect(result.sourceUnknown).toBeUndefined()
    vi.restoreAllMocks()
  })
})
