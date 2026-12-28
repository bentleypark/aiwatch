import { describe, it, expect } from 'vitest'
import { SERVICES, SERVICE_REMOVED_AT, removedByMonth } from '../services'
import { buildMonthlyArchive, mergeRebuiltArchive, type MonthlyArchive } from '../monthly-archive'
import { buildGoodbyeMessage, parseInstallFilters } from '../slack'

/** Daily counters holding a removed and a monitored service. */
const kv = {
  get: async (key: string) =>
    key.startsWith('history:')
      ? JSON.stringify({ characterai: { ok: 288, total: 288 }, claude: { ok: 288, total: 288 } })
      : null,
} as unknown as KVNamespace

describe('removed services (#2127)', () => {
  it('a removed id is no longer monitored', () => {
    for (const id of Object.keys(SERVICE_REMOVED_AT)) expect(SERVICES.some((s) => s.id === id), id).toBe(false)
  })

  it('removedByMonth is true from the removal month on', () => {
    expect(removedByMonth('2026-12-06', '2026-11')).toBe(false)
    expect(removedByMonth('2026-12-06', '2026-12')).toBe(true)
    expect(removedByMonth('2026-12-06', '2027-01')).toBe(true)
    expect(removedByMonth(undefined, '2027-01')).toBe(false)
  })

  it('the archive of the removal month leaves the service out, an earlier month keeps it', async () => {
    const december = await buildMonthlyArchive(kv, 2026, 12)
    expect(december.services.characterai).toBeUndefined()
    expect(december.services.claude).toBeDefined()

    const november = await buildMonthlyArchive(kv, 2026, 11)
    expect(november.services.characterai).toBeDefined()
  })

  it('the archive degradation figures of the removal month leave the service out too, an earlier month keeps it', async () => {
    const deg = (period: string) => JSON.stringify({
      byService: { characterai: 3, claude: 2 },
      noStatusByService: { characterai: 3 },
      events: [
        { svcId: 'characterai', at: `${period}-03T00:00:00Z`, since: `${period}-03T00:00:00Z`, noStatus: true, status: 'operational', probes: 3, failed: 3 },
        { svcId: 'claude', at: `${period}-04T00:00:00Z`, since: `${period}-04T00:00:00Z`, noStatus: false, status: 'degraded', probes: 3, failed: 3 },
      ],
    })
    const withDeg = {
      get: async (key: string) => key.startsWith('probe-degradation:monthly:') ? deg(key.slice(-7)) : (kv as unknown as { get: (k: string) => Promise<string | null> }).get(key),
    } as unknown as KVNamespace
    const december = await buildMonthlyArchive(withDeg, 2026, 12)
    expect(december.degradation?.byService).toEqual({ claude: 2 })
    expect(december.degradation?.noStatusByService).toEqual({})
    expect(december.degradation?.total).toBe(2)
    expect(december.degradation?.events?.map((e) => e.svcId)).toEqual(['claude'])
    const november = await buildMonthlyArchive(withDeg, 2026, 11)
    expect(november.degradation?.byService.characterai).toBe(3)
  })

  it('rebuilding an earlier month keeps the stored entry instead of recomputing it', () => {
    const stored = { monthlyScore: 80, p50LatencyMs: 319, incidentSourceStale: true }
    const recomputed = { monthlyScore: 100, p50LatencyMs: null }
    const archiveOf = (period: string, characterai?: object) =>
      ({ period, services: characterai ? { characterai } : {} }) as unknown as MonthlyArchive

    expect(mergeRebuiltArchive(archiveOf('2026-11', stored), archiveOf('2026-11', recomputed)).archive.services.characterai).toEqual(stored)
    expect(mergeRebuiltArchive(archiveOf('2026-11', stored), archiveOf('2026-11')).archive.services.characterai).toEqual(stored)
    expect(mergeRebuiltArchive(archiveOf('2026-12', stored), archiveOf('2026-12')).archive.services.characterai).toBeUndefined()
  })

  it('a Slack goodbye offers no one-click re-add when every selected service is gone', () => {
    const only = { ...parseInstallFilters(new URLSearchParams()), alertTarget: 'custom' as const, alertServices: ['characterai'] }
    const gone = buildGoodbyeMessage('https://ai-watch.dev', 'https://w/install', only).text
    expect(gone).not.toContain('https://w/install')
    expect(gone).toContain('AIWatch settings')

    const kept = buildGoodbyeMessage('https://ai-watch.dev', 'https://w/install', { ...only, alertServices: ['characterai', 'claude'] }).text
    expect(kept).toContain('https://w/install?services=claude')
  })
})
