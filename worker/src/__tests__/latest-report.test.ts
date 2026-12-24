import { describe, it, expect, vi } from 'vitest'
import {
  reportCandidates,
  buildLatestReportSummary,
  readLatestReportSummary,
  readReportNotice,
  refreshLatestReportSummary,
  isReportPublished,
  LATEST_REPORT_KEY,
} from '../latest-report'
import type { KVLike } from '../utils'

const IDS = ['claude', 'claudeai', 'claudecode'] as const
const NOW = new Date('2026-10-16T05:00:00Z')

function makeKV(initial?: Record<string, string>) {
  const store = new Map<string, string>(Object.entries(initial ?? {}))
  return {
    get: vi.fn(async (k: string) => store.get(k) ?? null),
    put: vi.fn(async (k: string, v: string) => { store.set(k, v) }),
    delete: vi.fn(async (k: string) => { store.delete(k) }),
    _store: store,
  } as unknown as KVLike & { _store: Map<string, string>; put: ReturnType<typeof vi.fn> }
}

const archive = (n: number) => JSON.stringify({ services: {
  claude: { incidents: n, totalDowntimeMin: 687 },
  claudeai: { incidents: 9, totalDowntimeMin: 635 },
  claudecode: { incidents: 7 },
  openai: { incidents: 3, totalDowntimeMin: 1 },
} })

const SEEN = '2026-10-02T03:00:00.000Z'
const stored = (month: string) => JSON.stringify({ ...buildLatestReportSummary(JSON.parse(archive(18)), month, IDS), seenAt: SEEN })

const published = (months: string[]) => async (url: string) => months.some((m) => url.endsWith(`/${m}/`))

describe('reportCandidates', () => {
  it('lists the last two closed months, newest first, across a year boundary', () => {
    expect(reportCandidates(NOW)).toEqual(['2026-09', '2026-08'])
    expect(reportCandidates(new Date('2027-01-03T00:00:00Z'))).toEqual(['2026-12', '2026-11'])
  })
})

describe('buildLatestReportSummary', () => {
  it('takes the report\'s incidents and total downtime for the requested surfaces only', () => {
    expect(buildLatestReportSummary(JSON.parse(archive(9)), '2026-09', IDS)).toEqual({
      month: '2026-09',
      url: 'https://ai-watch.dev/reports/2026-09/',
      services: [
        { id: 'claude', incidents: 9, downtimeMin: 687 },
        { id: 'claudeai', incidents: 9, downtimeMin: 635 },
        { id: 'claudecode', incidents: 7, downtimeMin: null },
      ],
    })
  })

  it('returns null for an archive without the surfaces', () => {
    expect(buildLatestReportSummary({ services: {} }, '2026-09', IDS)).toBeNull()
    expect(buildLatestReportSummary(null, '2026-09', IDS)).toBeNull()
  })
})

describe('refreshLatestReportSummary', () => {
  it('skips an unpublished month and writes the newest published one', async () => {
    const kv = makeKV({ 'archive:monthly:2026-09': archive(9), 'archive:monthly:2026-08': archive(18) })
    expect(await refreshLatestReportSummary(kv, NOW, IDS, published(['2026-08']))).toBe('written')
    expect(JSON.parse(kv._store.get(LATEST_REPORT_KEY)!).month).toBe('2026-08')
  })

  it('checks publication on the GitHub Pages origin, not through the ai-watch.dev proxy, and still links the summary to ai-watch.dev (#2022)', async () => {
    const kv = makeKV({ 'archive:monthly:2026-09': archive(9), 'archive:monthly:2026-08': archive(18) })
    const check = vi.fn(published(['2026-08']))
    expect(await refreshLatestReportSummary(kv, NOW, IDS, check)).toBe('written')
    expect(check.mock.calls.map(([u]) => u)).toEqual([
      'https://bentleypark.github.io/aiwatch-reports/2026-09/',
      'https://bentleypark.github.io/aiwatch-reports/2026-08/',
    ])
    expect(JSON.parse(kv._store.get(LATEST_REPORT_KEY)!).url).toBe('https://ai-watch.dev/reports/2026-08/')
  })

  it('moves to the new month once it is published', async () => {
    const kv = makeKV({ 'archive:monthly:2026-09': archive(9), [LATEST_REPORT_KEY]: stored('2026-08') })
    expect(await refreshLatestReportSummary(kv, NOW, IDS, published(['2026-09', '2026-08']))).toBe('written')
    expect(JSON.parse(kv._store.get(LATEST_REPORT_KEY)!).services[0].incidents).toBe(9)
  })

  it('does not fetch again or write when the newest published month is already stored', async () => {
    const kv = makeKV({ [LATEST_REPORT_KEY]: stored('2026-08') })
    const check = vi.fn(published(['2026-08']))
    expect(await refreshLatestReportSummary(kv, NOW, IDS, check)).toBe('current')
    expect(check).toHaveBeenCalledTimes(1)
    expect(kv.put).not.toHaveBeenCalled()
  })

  it('stops at an unanswerable page check instead of falling back to the older month', async () => {
    const previous = stored('2026-07')
    const kv = makeKV({ [LATEST_REPORT_KEY]: previous, 'archive:monthly:2026-08': archive(18) })
    const check = async (url: string) => (url.endsWith('/2026-09/') ? null : true)
    expect(await refreshLatestReportSummary(kv, NOW, IDS, check)).toBe('unreadable')
    expect(kv._store.get(LATEST_REPORT_KEY)).toBe(previous)
  })

  it('stops when a published month\'s archive cannot be read, instead of falling back to the older month', async () => {
    const kv = makeKV({ 'archive:monthly:2026-08': archive(18) })
    const get = kv.get
    kv.get = vi.fn(async (k: string) => { if (k === 'archive:monthly:2026-09') throw new Error('kv down'); return get(k) })
    expect(await refreshLatestReportSummary(kv, NOW, IDS, published(['2026-09', '2026-08']))).toBe('unreadable')
    expect(kv.put).not.toHaveBeenCalled()
  })

  it('rewrites a stored value the reader would reject', async () => {
    const kv = makeKV({ [LATEST_REPORT_KEY]: JSON.stringify({ month: '2026-08' }), 'archive:monthly:2026-08': archive(18) })
    expect(await refreshLatestReportSummary(kv, NOW, IDS, published(['2026-08']))).toBe('written')
    expect(await readLatestReportSummary(kv)).not.toBeNull()
  })

  it('leaves the stored value when it cannot be read', async () => {
    const kv = makeKV({ [LATEST_REPORT_KEY]: 'not json', 'archive:monthly:2026-08': archive(18) })
    expect(await refreshLatestReportSummary(kv, NOW, IDS, published(['2026-08']))).toBe('unreadable')
    expect(kv._store.get(LATEST_REPORT_KEY)).toBe('not json')
  })

  it('reports none-published and writes nothing when neither month is out', async () => {
    const kv = makeKV({ 'archive:monthly:2026-09': archive(9) })
    expect(await refreshLatestReportSummary(kv, NOW, IDS, published([]))).toBe('none-published')
    expect(kv.put).not.toHaveBeenCalled()
  })
})

describe('isReportPublished', () => {
  const answering = (status: number) => async () => new Response('', { status })

  it('reads 200 as published, 404 as not yet, and anything else or no answer as unknown', async () => {
    expect(await isReportPublished('u', answering(200))).toBe(true)
    expect(await isReportPublished('u', answering(404))).toBe(false)
    for (const status of [403, 429, 500, 503]) expect(await isReportPublished('u', answering(status))).toBeNull()
    expect(await isReportPublished('u', async () => { throw new Error('timeout') })).toBeNull()
  })
})

describe('readLatestReportSummary', () => {
  it('round-trips a written summary and rejects a malformed one', async () => {
    const kv = makeKV({ 'archive:monthly:2026-08': archive(18) })
    await refreshLatestReportSummary(kv, NOW, IDS, published(['2026-08']))
    expect((await readLatestReportSummary(kv))!.month).toBe('2026-08')
    expect(await readLatestReportSummary(makeKV({ [LATEST_REPORT_KEY]: JSON.stringify({ month: '2026-08', url: 'https://evil.example/', services: [{}] }) }))).toBeNull()
    expect(await readLatestReportSummary(makeKV({ [LATEST_REPORT_KEY]: '{' }))).toBeNull()
  })
})

describe('readReportNotice (#2224)', () => {
  it('a newly recorded month carries the time of the run that recorded it', async () => {
    const kv = makeKV({ 'archive:monthly:2026-09': archive(9) })
    expect(await refreshLatestReportSummary(kv, NOW, IDS, published(['2026-09']))).toBe('written')
    expect(await readReportNotice(kv)).toEqual({ month: '2026-09', seenAt: NOW.toISOString() })
  })

  it('a record without the time gets it once, and a later run keeps it', async () => {
    const legacy = JSON.stringify(buildLatestReportSummary(JSON.parse(archive(9)), '2026-09', IDS))
    const kv = makeKV({ [LATEST_REPORT_KEY]: legacy })
    expect(await readReportNotice(kv)).toBeNull()
    expect(await refreshLatestReportSummary(kv, NOW, IDS, published(['2026-09']))).toBe('written')
    expect(await refreshLatestReportSummary(kv, new Date(NOW.getTime() + 3_600_000), IDS, published(['2026-09']))).toBe('current')
    expect(await readReportNotice(kv)).toEqual({ month: '2026-09', seenAt: NOW.toISOString() })
    expect((await readLatestReportSummary(kv))!.services).toHaveLength(3)
  })

  it('is null when nothing is recorded', async () => {
    expect(await readReportNotice(makeKV())).toBeNull()
  })
})
