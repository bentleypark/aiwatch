import { describe, it, expect } from 'vitest'
import {
  parseOverrideStart,
  normalizeOverrides,
  normalizeOverridesCounted,
  overrideMap,
  applyDurationOverrides,
  mutateOverrides,
  readOverridesFresh,
  readOverridesFreshResult,
  type DurationOverride,
} from '../overrides'
import {
  accumulateMonthlyIncidents,
  aggregateIncidentDurations,
  type MonthlyIncidents,
} from '../monthly-archive'
import type { ServiceStatus } from '../types'

// A monthly accumulator holding Cursor's real July shape: the 13h20m paperwork incident + a couple of
// short ones. 799 min = 13h 19m ≈ the observed h71m65my586h open→close span.
function cursorMonthly(): MonthlyIncidents {
  return {
    lastUpdated: '2026-07-15T10:00:00Z',
    services: {
      cursor: {
        count: 3,
        totalMinutes: 799 + 18 + 92,
        longestMinutes: 799,
        dates: ['2026-07-14', '2026-07-06'],
        incidentIds: ['h71m65my586h', '96m8j04k15r5', 'aaa'],
        durations: { h71m65my586h: 799, '96m8j04k15r5': 18, aaa: 92 },
        incidents: [
          { id: 'h71m65my586h', title: 'Investigating service degradation', startedAt: '2026-07-14T19:52:29Z', resolvedAt: '2026-07-15T09:11:48Z', durationMin: 799, finalStatus: 'resolved', impact: 'minor' },
          { id: '96m8j04k15r5', title: 'Investigating service degradation - Sol', startedAt: '2026-07-14T19:55:36Z', resolvedAt: '2026-07-14T20:10:38Z', durationMin: 18, finalStatus: 'resolved', impact: 'minor' },
          { id: 'aaa', title: 'Investigating service degradation', startedAt: '2026-07-06T00:00:00Z', resolvedAt: '2026-07-06T01:32:00Z', durationMin: 92, finalStatus: 'resolved', impact: 'minor' },
        ],
      },
    },
  }
}

describe('normalizeOverrides', () => {
  it('keeps well-formed rows and drops malformed ones', () => {
    const parsed = [
      { id: 'a', durationMin: 18, reason: 'paperwork left open' },
      { id: 'b', durationMin: 0 },                 // 0 is valid (zeroes downtime)
      { id: '', durationMin: 10 },                 // empty id → drop
      { id: 'c', durationMin: -5 },                // negative → drop
      { id: 'd', durationMin: 'nope' },            // non-number → drop
      { id: 'e' },                                 // missing durationMin → drop
      { durationMin: 10 },                         // missing id → drop
      null, 'x', 42,                               // non-objects → drop
    ]
    expect(normalizeOverrides(parsed)).toEqual([
      { id: 'a', durationMin: 18, reason: 'paperwork left open' },
      { id: 'b', durationMin: 0 },
    ])
  })
  it('returns [] for non-array input', () => {
    expect(normalizeOverrides(null)).toEqual([])
    expect(normalizeOverrides({})).toEqual([])
  })
})

describe('overrideMap', () => {
  it('last entry wins on duplicate id', () => {
    const m = overrideMap([{ id: 'a', durationMin: 10 }, { id: 'a', durationMin: 18 }])
    expect(m.get('a')).toBe(18)
  })
})

describe('applyDurationOverrides', () => {
  it('pins the paperwork incident and recomputes total + longest from survivors', () => {
    const out = applyDurationOverrides(cursorMonthly(), [{ id: 'h71m65my586h', durationMin: 18 }])
    const svc = out.services.cursor
    // Incident stays; only its duration is corrected.
    expect(svc.count).toBe(3)
    expect(svc.incidentIds).toContain('h71m65my586h')
    expect(svc.durations.h71m65my586h).toBe(18)
    expect(svc.incidents!.find(e => e.id === 'h71m65my586h')!.durationMin).toBe(18)
    // Aggregates recompute from the durations map: 18 + 18 + 92 = 128, longest now 92 (not 799).
    expect(svc.totalMinutes).toBe(128)
    expect(svc.longestMinutes).toBe(92)
  })

  it('recomputes resolvedAt = startedAt + durationMin so timestamp-derived surfaces agree', () => {
    const out = applyDurationOverrides(cursorMonthly(), [{ id: 'h71m65my586h', durationMin: 18 }])
    const e = out.services.cursor.incidents!.find(x => x.id === 'h71m65my586h')!
    // startedAt 2026-07-14T19:52:29Z + 18 min → 20:10:29Z (was the provider's next-day 09:11:48Z).
    expect(e.resolvedAt).toBe('2026-07-14T20:10:29.000Z')
    // resolvedAt − startedAt now equals the pinned duration.
    expect((Date.parse(e.resolvedAt!) - Date.parse(e.startedAt)) / 60000).toBe(18)
  })

  it('leaves resolvedAt untouched for an unresolved (open) entry — never fabricates a resolution', () => {
    const data = cursorMonthly()
    const open = data.services.cursor.incidents!.find(x => x.id === 'aaa')!
    open.resolvedAt = null
    open.finalStatus = 'monitoring'
    const out = applyDurationOverrides(data, [{ id: 'aaa', durationMin: 5 }])
    const e = out.services.cursor.incidents!.find(x => x.id === 'aaa')!
    expect(e.durationMin).toBe(5)      // duration still pinned
    expect(e.resolvedAt).toBeNull()    // but no synthetic resolution
  })

  it('corrects aggregates when the override id is TRUNCATED out of incidents[] (accumulator fallback)', () => {
    // A busy service caps its detail array (#375) but keeps the full `durations` map, so an override on
    // a truncated id must still correct totalMinutes/longestMinutes (aggregateIncidentDurations then
    // reads the corrected accumulator totals, since incidents.length < count).
    const data: MonthlyIncidents = {
      lastUpdated: '2026-07-15T10:00:00Z',
      services: {
        cursor: {
          count: 2,
          totalMinutes: 799 + 30,
          longestMinutes: 799,
          dates: ['2026-07-14'],
          incidentIds: ['h71m65my586h', 'kept'],
          durations: { h71m65my586h: 799, kept: 30 },
          // detail truncated: only 'kept' survived the cap, 'h71m65my586h' is gone from incidents[]
          incidents: [
            { id: 'kept', title: 'x', startedAt: '2026-07-14T00:00:00Z', resolvedAt: '2026-07-14T00:30:00Z', durationMin: 30, finalStatus: 'resolved', impact: 'minor' },
          ],
        },
      },
    }
    const out = applyDurationOverrides(data, [{ id: 'h71m65my586h', durationMin: 18 }])
    const svc = out.services.cursor
    expect(svc.durations.h71m65my586h).toBe(18)
    expect(svc.totalMinutes).toBe(48)     // 18 + 30
    expect(svc.longestMinutes).toBe(30)   // no longer 799
    const agg = aggregateIncidentDurations(svc.incidents, svc.count, svc.totalMinutes, svc.longestMinutes)
    expect(agg.longestMin).toBe(30)       // truncated → falls back to the corrected accumulator total
    expect(agg.totalMin).toBe(48)
  })

  it('flows through aggregateIncidentDurations (#915) — report longest/total corrected', () => {
    const out = applyDurationOverrides(cursorMonthly(), [{ id: 'h71m65my586h', durationMin: 18 }])
    const svc = out.services.cursor
    const agg = aggregateIncidentDurations(svc.incidents, svc.count, svc.totalMinutes, svc.longestMinutes)
    expect(agg.longestMin).toBe(92)   // was 799 before the override
    expect(agg.totalMin).toBe(113)  // #1505 — the two 07-14 records overlap: one 21m window + 92
  })

  it('is identity when no id matches or the list is empty', () => {
    const data = cursorMonthly()
    expect(applyDurationOverrides(data, [])).toBe(data)
    expect(applyDurationOverrides(data, [{ id: 'not-here', durationMin: 5 }])).toBe(data)
  })

  it('returns structurally-corrupt input as-is (no throw)', () => {
    const bad = { lastUpdated: 'x' } as unknown as MonthlyIncidents
    expect(applyDurationOverrides(bad, [{ id: 'a', durationMin: 1 }])).toBe(bad)
  })

  it('REGRESSION: survives a re-accumulation cycle that would re-inflate a raw KV edit', () => {
    // The duration-sync in accumulateMonthlyIncidents (`if (dur !== oldDur)`) re-inflates any lowered
    // stored duration back to the provider value while the incident is still in the live feed. The
    // override is applied AFTER accumulation, so it wins regardless of what the accumulator holds.
    const stored = cursorMonthly()
    // Simulate the next cron re-seeing the still-live 799-min incident.
    const liveSvc: ServiceStatus = {
      id: 'cursor', name: 'Cursor', provider: 'Anysphere', category: 'agent',
      status: 'operational', uptime: null, uptime30d: null, latency: null,
      incidents: [{ id: 'h71m65my586h', title: 'Investigating service degradation', status: 'resolved', impact: 'minor', startedAt: '2026-07-14T19:52:29Z', resolvedAt: '2026-07-15T09:11:48Z', duration: '13h 19m', timeline: [] }],
    } as unknown as ServiceStatus
    const reAccumulated = accumulateMonthlyIncidents(stored, [liveSvc], '2026-07', [])
    expect(reAccumulated.services.cursor.durations.h71m65my586h).toBe(799) // guard re-inflated
    // Applying the override on read/build corrects it back down.
    const corrected = applyDurationOverrides(reAccumulated, [{ id: 'h71m65my586h', durationMin: 18 }])
    expect(corrected.services.cursor.durations.h71m65my586h).toBe(18)
    expect(corrected.services.cursor.longestMinutes).toBe(92)
  })
})

describe('mutateOverrides', () => {
  const base: DurationOverride[] = [{ id: 'a', durationMin: 10 }]
  it('add appends a new id', () => {
    const r = mutateOverrides(base, { action: 'add', id: 'b', durationMin: 18, reason: 'x' })
    expect(r.ok && r.changed).toBe(true)
    expect(r.ok && r.list).toEqual([{ id: 'a', durationMin: 10 }, { id: 'b', durationMin: 18, reason: 'x' }])
  })
  it('re-adding an id UPDATES its duration (a correction, not idempotent)', () => {
    const r = mutateOverrides(base, { action: 'add', id: 'a', durationMin: 18 })
    expect(r.ok && r.changed).toBe(true)
    expect(r.ok && r.list).toEqual([{ id: 'a', durationMin: 18 }])
  })
  it('re-adding the SAME value is a no-op change', () => {
    const r = mutateOverrides(base, { action: 'add', id: 'a', durationMin: 10 })
    expect(r.ok && r.changed).toBe(false)
  })
  it('remove drops the id', () => {
    const r = mutateOverrides(base, { action: 'remove', id: 'a' })
    expect(r.ok && r.changed).toBe(true)
    expect(r.ok && r.list).toEqual([])
  })
  it('rejects a missing id and an invalid durationMin', () => {
    expect(mutateOverrides(base, { action: 'add', durationMin: 5 }).ok).toBe(false)
    expect(mutateOverrides(base, { action: 'add', id: 'z', durationMin: -1 }).ok).toBe(false)
    expect(mutateOverrides(base, { action: 'add', id: 'z' }).ok).toBe(false)
  })
})

describe('readOverridesFresh', () => {
  const kvOf = (val: string | null, throwOn = false): KVNamespace =>
    ({ get: async () => { if (throwOn) throw new Error('kv down'); return val } }) as unknown as KVNamespace

  it('parses a stored list', async () => {
    const kv = kvOf(JSON.stringify([{ id: 'a', durationMin: 18 }, { id: 'bad' }]))
    expect(await readOverridesFresh(kv)).toEqual([{ id: 'a', durationMin: 18 }])
  })
  it('returns [] for absent kv / empty key / read error / bad JSON', async () => {
    expect(await readOverridesFresh(undefined)).toEqual([])
    expect(await readOverridesFresh(kvOf(null))).toEqual([])
    expect(await readOverridesFresh(kvOf('not json'))).toEqual([])
    expect(await readOverridesFresh(kvOf(null, true))).toEqual([])
  })

  // #1274 — the display paths keep this collapsing behaviour on purpose. Pinned so a later change
  // cannot make `/api/report` or the weekly briefing throw or blank out over one bad row.
  it('still collapses a fault and a junk row to [], because its callers only render', async () => {
    expect(await readOverridesFresh(kvOf('[{"id":"a","durationMin":"18"}]'))).toEqual([])
    expect(await readOverridesFresh(kvOf(null, true))).toEqual([])
  })
})

describe('normalizeOverridesCounted (#1274)', () => {
  it('reports every rejected row, so a caller that persists can refuse', () => {
    // A quoted number is the shape a hand-edit produces, and the one that used to read as
    // "no overrides configured" all the way through to a 200.
    expect(normalizeOverridesCounted(JSON.parse('[{"id":"a","durationMin":"18"}]')))
      .toEqual({ list: [], dropped: 1 })
    expect(normalizeOverridesCounted([{ id: 'a', durationMin: 18 }, { id: 'b' }, null, 'x']))
      .toEqual({ list: [{ id: 'a', durationMin: 18 }], dropped: 3 })
  })

  it('reports nothing dropped for a clean list — dropped is not a proxy for length', () => {
    expect(normalizeOverridesCounted([{ id: 'a', durationMin: 18 }, { id: 'b', durationMin: 0 }]).dropped).toBe(0)
    expect(normalizeOverridesCounted([]).dropped).toBe(0)
  })

  it('counts ROWS, so a non-array reports 0 and is left for the reader to classify', () => {
    // Reporting 1 here would let "the list is gone" masquerade as "one bad row".
    expect(normalizeOverridesCounted({ id: 'a', durationMin: 18 })).toEqual({ list: [], dropped: 0 })
    expect(normalizeOverridesCounted(null)).toEqual({ list: [], dropped: 0 })
  })

  it('is what normalizeOverrides delegates to, so the two can never disagree', () => {
    const input = [{ id: 'a', durationMin: 18 }, { id: 'b', durationMin: 'x' }]
    expect(normalizeOverrides(input)).toEqual(normalizeOverridesCounted(input).list)
  })
})

describe('readOverridesFreshResult (#1274)', () => {
  const kvOf = (val: string | null, throwOn = false): KVNamespace =>
    ({ get: async () => { if (throwOn) throw new Error('kv down'); return val } }) as unknown as KVNamespace

  it('tells a fault apart from a genuinely empty list', async () => {
    expect(await readOverridesFreshResult(kvOf(null, true))).toEqual({ state: 'unreadable' })
    expect(await readOverridesFreshResult(undefined)).toEqual({ state: 'unreadable' })
    // Absent key is a real answer, not a fault — the whole point of the type.
    expect(await readOverridesFreshResult(kvOf(null))).toEqual({ state: 'ok', list: [] })
    expect(await readOverridesFreshResult(kvOf('[]'))).toEqual({ state: 'ok', list: [] })
  })

  it('names which kind of malformed, because they need different repairs', async () => {
    expect(await readOverridesFreshResult(kvOf('{ not json')))
      .toEqual({ state: 'malformed', reason: 'not-json', dropped: 0, list: [] })
    expect(await readOverridesFreshResult(kvOf('{"id":"a","durationMin":18}')))
      .toEqual({ state: 'malformed', reason: 'not-an-array', dropped: 0, list: [] })
    expect(await readOverridesFreshResult(kvOf('[{"id":"a","durationMin":"18"}]')))
      .toEqual({ state: 'malformed', reason: 'unusable-rows', dropped: 1, list: [] })
  })

  it('passes a well-formed list through unchanged', async () => {
    expect(await readOverridesFreshResult(kvOf('[{"id":"a","durationMin":18}]')))
      .toEqual({ state: 'ok', list: [{ id: 'a', durationMin: 18 }] })
  })
})

// #2162 — Mistral c98f0978: Rootly backdated the first public update's display_at to the internal
// incident start (2026-12-09T19:45Z); the update was published 2026-12-10T15:23Z and the page's own
// component bar covers 16:31–16:54Z. Stored as 21h 9m.
describe('an override that carries startedAt (#2162)', () => {
  function mistralMonthly(extra: Record<string, unknown> = {}): MonthlyIncidents {
    return {
      lastUpdated: '2026-12-11T00:00:00Z',
      services: {
        mistral: {
          count: 1, totalMinutes: 1269, longestMinutes: 1269, dates: ['2026-12-09'],
          incidentIds: ['c98f0978'], durations: { c98f0978: 1269 },
          incidents: [{ id: 'c98f0978', title: 'Latency regression resolved', startedAt: '2026-12-09T19:45:00.000Z', resolvedAt: '2026-12-10T16:54:00.000Z', durationMin: 1269, finalStatus: 'resolved', impact: 'minor', ...extra }],
        },
      },
    }
  }

  it('moves the row to the stated start and derives resolvedAt from it', () => {
    const out = applyDurationOverrides(mistralMonthly(), [{ id: 'c98f0978', durationMin: 23, startedAt: '2026-12-10T16:31:00.000Z' }])
    const svc = out.services.mistral
    expect(svc.incidents![0]).toMatchObject({ startedAt: '2026-12-10T16:31:00.000Z', resolvedAt: '2026-12-10T16:54:00.000Z', durationMin: 23 })
    expect(svc.durations).toEqual({ c98f0978: 23 })
    expect([svc.totalMinutes, svc.longestMinutes]).toEqual([23, 23])
  })

  it('without startedAt keeps the stored start, as before', () => {
    const row = applyDurationOverrides(mistralMonthly(), [{ id: 'c98f0978', durationMin: 23 }]).services.mistral.incidents![0]
    expect(row).toMatchObject({ startedAt: '2026-12-09T19:45:00.000Z', resolvedAt: '2026-12-09T20:08:00.000Z' })
  })

  it('clears startUnknown and zeroLengthRecord only when the override states a start', () => {
    const flags = { startUnknown: true, zeroLengthRecord: true }
    const withStart = applyDurationOverrides(mistralMonthly(flags), [{ id: 'c98f0978', durationMin: 23, startedAt: '2026-12-10T16:31:00Z' }]).services.mistral.incidents![0]
    expect([withStart.startUnknown, withStart.zeroLengthRecord]).toEqual([undefined, undefined])
    const without = applyDurationOverrides(mistralMonthly(flags), [{ id: 'c98f0978', durationMin: 23 }]).services.mistral.incidents![0]
    expect([without.startUnknown, without.zeroLengthRecord]).toEqual([true, true])
  })

  it('ignores a stated start in another UTC month — the row stays in its own month, the duration is still pinned', () => {
    const row = applyDurationOverrides(mistralMonthly({ startUnknown: true }), [{ id: 'c98f0978', durationMin: 23, startedAt: '2027-01-01T09:00:00Z' }]).services.mistral.incidents![0]
    expect(row).toMatchObject({ startedAt: '2026-12-09T19:45:00.000Z', resolvedAt: '2026-12-09T20:08:00.000Z', durationMin: 23, startUnknown: true })
  })

  it('normalize keeps a parseable startedAt as ISO and rejects any other value as a dropped row', () => {
    const r = normalizeOverridesCounted([
      { id: 'a', durationMin: 23, startedAt: '2026-12-10T08:31:00-08:00' },
      { id: 'b', durationMin: 5, startedAt: 'yesterday' },
      { id: 'c', durationMin: 5, startedAt: 1796917807892 },
      { id: 'e', durationMin: 5, startedAt: 'Dec 10' },
      { id: 'd', durationMin: 5 },
    ])
    expect(r.list).toEqual([{ id: 'a', durationMin: 23, startedAt: '2026-12-10T16:31:00.000Z' }, { id: 'd', durationMin: 5 }])
    expect(r.dropped).toBe(3)
  })

  it('mutate stores startedAt as ISO, rejects an unparseable one, and a changed start alone is a change', () => {
    const base: DurationOverride[] = [{ id: 'a', durationMin: 23 }]
    const r = mutateOverrides(base, { action: 'add', id: 'a', durationMin: 23, startedAt: '2026-12-10T16:31Z' })
    expect(r.ok && r.changed).toBe(true)
    expect(r.ok && r.list).toEqual([{ id: 'a', durationMin: 23, startedAt: '2026-12-10T16:31:00.000Z' }])
    expect(mutateOverrides(base, { action: 'add', id: 'a', durationMin: 23, startedAt: 'nope' }).ok).toBe(false)
  })
})

describe('parseOverrideStart', () => {
  it('normalizes an ISO date-time with a zone to UTC', () => {
    expect(parseOverrideStart('2026-12-10T16:31:00Z')).toBe('2026-12-10T16:31:00.000Z')
    expect(parseOverrideStart('2026-12-31T20:00:00-08:00')).toBe('2027-01-01T04:00:00.000Z')
  })

  it('refuses a calendar date or time that does not exist instead of rolling it over', () => {
    for (const v of ['2026-02-31T00:00:00Z', '2026-04-31T10:00:00Z', '2026-02-29T00:00:00Z', '2026-12-10T24:00:00Z', '2026-12-10T16:60:00Z']) {
      expect(parseOverrideStart(v), v).toBeNull()
    }
    expect(parseOverrideStart('2028-02-29T00:00:00Z')).toBe('2028-02-29T00:00:00.000Z')
  })

  it('refuses a value with no zone or not a string', () => {
    for (const v of ['2026-12-10T16:31:00', 'Dec 10', 123, undefined]) expect(parseOverrideStart(v), String(v)).toBeNull()
  })
})
