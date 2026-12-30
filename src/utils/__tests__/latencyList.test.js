import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest'
import { DEFAULT_PICKS, latencyRows, latencySummary, readPicks, savePicks, sortLatencyRows, togglePick } from '../latencyList'
import { halfHourSlots } from '../latencyTrend'
import { LATENCY_PICKS_STORAGE_KEY } from '../constants'

const timeout = { status: 0, rtt: -1 }
const e503 = { status: 503, rtt: 20 }
const ok = (rtt) => ({ status: 401, rtt })
const svc = (id, latency, category = 'api') => ({ id, name: id, category, latency })

// One snapshot per 5 minutes; each service gets its own list of results.
const snapshotsOf = (byId) => Array.from({ length: Math.max(...Object.values(byId).map((r) => r.length)) }, (_, i) => ({
  t: new Date(Date.UTC(2026, 11, 29, 0, i * 5)).toISOString(),
  data: Object.fromEntries(Object.entries(byId).filter(([, r]) => r[i]).map(([id, r]) => [id, r[i]])),
}))
const rowsOf = (services, byId) => {
  const snapshots = snapshotsOf(byId)
  return latencyRows(services, Object.keys(snapshots.at(-1).data), snapshots, halfHourSlots(snapshots))
}

describe('latencyRows (#2250)', () => {
  it('lists directly probed non-app services with their 24h median beside the latest probe', () => {
    const rows = rowsOf(
      [svc('claude', 900), svc('cursor', 50, 'agent'), svc('chatgpt', 70, 'app'), svc('modal', 88)],
      { claude: [ok(100), ok(120), ok(900)], cursor: [ok(40), ok(60), ok(50)], chatgpt: [ok(70), ok(70), ok(70)] },
    )
    expect(rows.map((r) => [r.id, r.median, r.current])).toEqual([['claude', 120, 900], ['cursor', 50, 50]])
  })

  it('keeps a service whose latest probe failed, and leaves timeouts and 5xx out of its median', () => {
    const [row] = rowsOf([svc('luma', null)], { luma: [ok(300), e503, ok(500), ok(400), timeout] })
    expect(row).toMatchObject({ median: 400, current: null, failure: { status: 0 }, points: [400], failed: [2] })
  })

  it('a service with no measured probe at all has no median and still has a row', () => {
    const [row] = rowsOf([svc('luma', null)], { luma: [e503, e503] })
    expect(row).toMatchObject({ median: null, current: null, failure: { status: 503 }, points: [null], failed: [2] })
  })

  it('no probe snapshot (mock/dev) → every non-app service with a latency, without a median', () => {
    expect(latencyRows([svc('claude', 180), svc('luma', null), svc('chatgpt', 90, 'app')], [], [], []))
      .toEqual([{ id: 'claude', name: 'claude', median: null, current: 180, failure: null, points: [], failed: [] }])
  })
})

describe('sortLatencyRows / latencySummary (#2250)', () => {
  const row = (id, median, failure = null) => ({ id, name: id, median, failure })
  const rows = [row('b', 300), row('down', 200, { status: 0 }), row('new', null), row('a', 100)]

  it.each([
    ['fast', ['down', 'a', 'b', 'new']],
    ['slow', ['down', 'b', 'a', 'new']],
    ['name', ['a', 'b', 'down', 'new']],
  ])('%s', (sort, want) => expect(sortLatencyRows(rows, sort).map((r) => r.id)).toEqual(want))

  it('summarises the medians, counting a service that is failing right now by its own median', () => {
    const s = latencySummary([row('b', 300), row('down', 50, { status: 0 }), row('new', null)])
    expect([s.fastest.id, s.slowest.id, s.average, s.count]).toEqual(['down', 'b', 175, 2])
  })

  it('is null when nothing has a median', () => expect(latencySummary([row('new', null)])).toBeNull())
})

describe('picks (#2250)', () => {
  const ids = (picks) => picks.map((p) => p.id)

  it('a fifth pick drops the oldest and takes its colour; the others keep theirs', () => {
    const four = ['a', 'b', 'c', 'd'].reduce(togglePick, [])
    expect(togglePick(four, 'e')).toEqual([{ id: 'b', color: 1 }, { id: 'c', color: 2 }, { id: 'd', color: 3 }, { id: 'e', color: 0 }])
  })

  it('picking a picked service removes it, and the next pick takes the free colour', () => {
    const picks = togglePick(['a', 'b', 'c'].reduce(togglePick, []), 'b')
    expect(picks).toEqual([{ id: 'a', color: 0 }, { id: 'c', color: 2 }])
    expect(togglePick(picks, 'd').at(-1)).toEqual({ id: 'd', color: 1 })
  })

  beforeEach(() => localStorage.clear())
  afterEach(() => vi.restoreAllMocks())

  it('a first visit starts with the defaults', () => {
    expect(DEFAULT_PICKS).toEqual(['claude', 'openai', 'gemini', 'xai'])
    expect(ids(readPicks())).toEqual(DEFAULT_PICKS)
  })

  it('reads back what was saved, an empty choice included', () => {
    savePicks([{ id: 'luma', color: 0 }, { id: 'groq', color: 1 }])
    expect(ids(readPicks())).toEqual(['luma', 'groq'])
    savePicks([])
    expect(readPicks()).toEqual([])
  })

  it.each([['broken JSON', '{oops'], ['another shape', '{"a":1}']])('%s in storage → defaults', (_n, raw) => {
    localStorage.setItem(LATENCY_PICKS_STORAGE_KEY, raw)
    expect(ids(readPicks())).toEqual(DEFAULT_PICKS)
  })

  it('a stored list with repeats, junk or too many ids is cut to four distinct ids', () => {
    localStorage.setItem(LATENCY_PICKS_STORAGE_KEY, '["a","a",3,null,"b","c","d","e"]')
    expect(ids(readPicks())).toEqual(['a', 'b', 'c', 'd'])
  })

  it('blocked storage neither throws on read nor on save', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new DOMException('no') })
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new DOMException('no') })
    expect(ids(readPicks())).toEqual(DEFAULT_PICKS)
    expect(() => savePicks([])).not.toThrow()
  })
})
