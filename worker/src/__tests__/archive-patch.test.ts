// #1295 — the archive correction: same duplicates, applied to the frozen copy the reports site reads.
//
// What is under test is mostly that this module does NOT reimplement anything. The figures come from
// `aggregateIncidentDurations` and `computeMonthlyScore`, and the collision rule is the shipped
// `derivedDayAlreadyBankedFromFeed` — so the assertions here are about the REPRODUCTION GATE (a
// service whose stored numbers do not come back identical must be refused, never guessed at) and about
// the boundary adapter that lets the guard read a stored row.
import { describe, it, expect } from 'vitest'
import {
  planArchivePatch, applyArchivePatch, figuresFrom, storedFigures, figureDiff, resourceOfDerivedEntry,
  planRowReplacement, ROW_REPLACEMENTS, planSuppressionPatch, recountDowntime, planRecompute,
  planSecurityPatch, SECURITY_REMOVALS, timelinesFromDetailPages, planTimelineBackfill,
} from '../archive-patch'
import type { SecurityRemoval } from '../archive-patch'
import { compactTimeline, summarizeSecurityAlerts } from '../monthly-archive'
import type { MonthlySecurityEntry } from '../monthly-archive'
import type { OsvTimelineEntry } from '../security-monitor'
import type { RowReplacement } from '../archive-patch'
import type { PatchableArchive } from '../archive-patch'
import { applyCommands, monthWindow, NAMESPACE_ID } from '../archive-patch'
import { buildMonthlyArchive, parseDurationMin } from '../monthly-archive'
import { SERVICES } from '../services'
import { formatDuration } from '../utils'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { MonthlyIncidentEntry } from '../monthly-archive'

const WINDOW = { startISO: '2026-08-01T00:00:00.000Z', endISO: '2026-09-01T00:00:00.000Z' }
const RESOURCE = 'Google Gemma 4 31B IT'
// status.together.ai is America/Los_Angeles: local day 2026-08-04 runs 07:00Z → 07:00Z, anchor 19:00Z.
const ANCHOR = '2026-08-04T19:00:00.000Z'

// The feed row sits at 02:00Z on the NEXT UTC date — still inside together's local day (07:00Z→07:00Z),
// so the guard matches it while `incidentDay` files it on a different day. That is what makes removing
// the derived row move `weightedAffectedDays`, and therefore `monthlyScore`. A same-UTC-day fixture
// leaves the score identical and the three score writes in `applyArchivePatch` unpinned — verified by
// mutation: dropping each of them survived until this row crossed the date.
const CROSS_DAY_FEED = '2026-08-05T02:00:00.000Z'

const feed = (title: string, startedAt: string, durationMin = 11): MonthlyIncidentEntry => ({
  id: `#rss-${title}-${startedAt}`, title, startedAt,
  resolvedAt: new Date(Date.parse(startedAt) + durationMin * 60_000).toISOString(),
  durationMin, finalStatus: 'resolved', impact: 'minor',
})
const derived = (resource = RESOURCE, startedAt = ANCHOR, day = '2026-08-04', durationMin = 20_000): MonthlyIncidentEntry => ({
  id: `bs-hist:r-1:${day}`, title: `${resource} — recovered`, startedAt,
  resolvedAt: new Date(Date.parse(startedAt) + durationMin * 60_000).toISOString(),
  durationMin, finalStatus: 'resolved', impact: 'minor', derived: 'status_history', derivedDay: day,
})

/** An archive service whose stored figures are, by construction, what the real functions produce. */
/** A second feed row on an unrelated day, so `countedCount` is 2. */
const OTHER_DAY_FEED = feed(`${RESOURCE} — down`, '2026-08-20T12:00:00.000Z', 10)

/** The fields a real archive service carries BESIDE the nine this patch computes. The fixture had none
 *  of them, so a mutation replacing the whole service object with just the planned writes passed every
 *  test — the preservation check was looking one level out, at siblings and top-level keys. */
const NEIGHBOUR_FIELDS = {
  uptime: 100, uptimeSource: 'platform_avg', score: 75, grade: 'good', scoreConfidence: 'high',
  avgLatencyMs: 216, p95LatencyMs: 300, latencySpikes: 208, p50LatencyMs: 185, cvCombined: 0.542,
}

/** What `applyArchivePatch` wrote, in the shape of `ArchivePatchChange.after`. */
const writtenFigures = (svc: Record<string, unknown>) => ({ ...storedFigures(svc), monthlyScoreBreakdown: svc.monthlyScoreBreakdown })

const archiveWith = (entries: MonthlyIncidentEntry[], extra: Record<string, unknown> = {}) => {
  const svc: Record<string, unknown> = {
    incidentList: entries, officialUptime: 99.44, ...NEIGHBOUR_FIELDS, ...extra,
  }
  const real = figuresFrom('together', svc, entries, WINDOW)
  return { services: { together: { ...svc, ...real } } }
}

// THE test this file exists for. Everything else builds its "stored" figures by calling `figuresFrom`,
// so a drift in that function shifts both sides of the reproduction gate and cancels out — four
// mutations survived the rest of this suite (probe-id keying, ASSUMED_VALID_DAYS, the uptime argument,
// and the `incidents` source). `figuresFrom` transcribes six decisions out of `buildMonthlyArchive`'s
// per-service block; only the real builder can adjudicate that transcription.
describe('#1295 — figuresFrom reproduces what the BUILDER writes', () => {
  const day = (d: string) => `2026-08-${d}`
  const entry = (id: string, startedAt: string, durationMin: number, extra: Partial<MonthlyIncidentEntry> = {}): MonthlyIncidentEntry => ({
    id, title: `${id} outage`, startedAt,
    resolvedAt: new Date(Date.parse(startedAt) + durationMin * 60_000).toISOString(),
    durationMin, finalStatus: 'resolved', impact: 'minor', ...extra,
  })

  it('matches the archive the real builder produces, for a probed service and an INHERITING one', async () => {
    // `claudecode` inherits `claude`'s probe (#883) — the case that made keying the summary by service
    // id instead of probe id shift `codex` by 4 points and `claudecode` by 1.
    const period = '2026-08'
    const incidents = {
      lastUpdated: '2026-08-31T00:00:00.000Z',
      services: {
        // 91/3 = 30.33 → round 30, ceil 31, floor 30: kills `ceil`. `claudecode` below carries
        // 92/3 = 30.67 → round 31, floor 30, ceil 31: kills `floor`. One fraction pins only one
        // direction, and a `.5` fixture pins neither — the earlier 91/2 left both open.
        claude: { count: 3, totalMinutes: 91, longestMinutes: 61, dates: [day('04'), day('05')],
          incidentIds: ['c1', 'c2', 'c3'], durations: { c1: 61, c2: 20, c3: 10 },
          incidents: [
            entry('c1', '2026-08-04T10:00:00.000Z', 61),
            entry('c2', '2026-08-05T10:00:00.000Z', 20),
            entry('c3', '2026-08-09T10:00:00.000Z', 10),
          ] },
        // A derived row makes `countedCount` (1) differ from the list length (2) — without it,
        // sourcing `incidents` from `countedCount` is an equivalent mutation.
        claudecode: { count: 4, totalMinutes: 122, longestMinutes: 42, dates: [day('06'), day('07')],
          incidentIds: ['cc1', 'cc2', 'cc3', 'bs-hist:r:2026-08-07'],
          durations: { cc1: 42, cc2: 30, cc3: 20, 'bs-hist:r:2026-08-07': 30 },
          incidents: [
            entry('cc1', '2026-08-06T10:00:00.000Z', 42),
            entry('cc2', '2026-08-11T10:00:00.000Z', 30),
            entry('cc3', '2026-08-13T10:00:00.000Z', 20),
            entry('bs-hist:r:2026-08-07', '2026-08-07T19:00:00.000Z', 30,
              { title: 'r — recovered', derived: 'status_history', derivedDay: '2026-08-07' }),
          ] },
      },
    }
    // Real KV shapes, not invented ones: `history:` is `{ ok, total, officialUptime }` and
    // `probe:daily:` is `{ p50, p75, p95, min, max, count, spikes }`. A first version used `up:` and a
    // `cv:` field, which produced `p50LatencyMs: null` / `officialUptime: null` / `monthlyScore: null` —
    // every mutant below survived against it, because the axes they move were not populated at all.
    const store: Record<string, string> = {
      [`incidents:monthly:${period}`]: JSON.stringify(incidents),
    }
    for (let d = 1; d <= 31; d++) {
      const dd = String(d).padStart(2, '0')
      store[`history:2026-08-${dd}`] = JSON.stringify({
        claude: { ok: 286, total: 288, officialUptime: 99.2 },
        claudecode: { ok: 287, total: 288, officialUptime: 99.5 },
      })
      store[`probe:daily:2026-08-${dd}`] = JSON.stringify({
        claude: { p50: 100, p75: 120, p95: 200, min: 80, max: 260, count: 288, spikes: 0 },
      })
    }
    const kv = { get: async (k: string) => store[k] ?? null, put: async () => {} } as unknown as KVNamespace

    const archive = await buildMonthlyArchive(kv, 2026, 8, [
      { id: 'claude', aiwatchScore: 85, scoreGrade: 'excellent' as const, scoreConfidence: 'high' as const },
      { id: 'claudecode', aiwatchScore: 80, scoreGrade: 'good' as const, scoreConfidence: 'high' as const },
    ])
    // Non-vacuous on the axes the mutants move: a null here means the fixture never populated them.
    for (const id of ['claude', 'claudecode']) {
      const s = archive.services[id] as unknown as Record<string, unknown>
      expect(s.p50LatencyMs, `${id}: no probe summary — the probe axis is untested`).not.toBeNull()
      expect(s.officialUptime, `${id}: no official uptime — the uptime axis is untested`).not.toBeNull()
      expect(s.monthlyScore, `${id}: no monthly score — the score axis is untested`).not.toBeNull()
    }

    let compared = 0
    for (const [id, svc] of Object.entries(archive.services)) {
      const rec = svc as unknown as Record<string, unknown>
      const list = rec.incidentList as MonthlyIncidentEntry[] | undefined
      if (!list || list.length === 0) continue
      compared++
      const reproduced = figuresFrom(id, rec, list, WINDOW)
      expect(figureDiff(storedFigures(rec), reproduced),
        `${id}: figuresFrom disagrees with buildMonthlyArchive`).toEqual([])
      expect(rec.monthlyScoreBreakdown, `${id}: breakdown`).toEqual(reproduced.monthlyScoreBreakdown)
    }
    // Non-vacuous: the loop must actually have compared both services.
    expect(compared).toBe(2)
  })
})

// The operator procedure. It lives in this module rather than the CLI precisely so these can exist:
// `scripts/` has no root tsconfig to type-check it and `test:scripts` globs `*.test.mjs`, so a `.ts`
// script there is covered by nothing — and every #1295 round found a defect in an operator procedure
// that sat uncovered.
describe('#1295 — the operator procedure', () => {
  const CMDS = applyCommands('archive:monthly:2026-08', '/out/a.patched.json', '/out/a-before.json')

  it('sets NO --ttl — this key is permanent', () => {
    // The single most destructive latent error here: a `--ttl` copy-pasted from the accumulator prune
    // would put a deletion date on the only durable copy of the month. `buildMonthlyArchive` writes
    // this key with no expiry.
    expect(CMDS.some((c) => c.includes('--ttl'))).toBe(false)
    expect(CMDS.some((c) => c.includes('--expiration-ttl'))).toBe(false)
  })

  it('writes the FILE, not the filename, and names the namespace and config in the command', () => {
    // `wrangler kv key put <key> [value]` takes a positional value, so dropping `--path` succeeds and
    // writes the path string into the key.
    expect(CMDS[2]).toMatch(/kv key put archive:monthly:2026-08 --path \/out\/a\.patched\.json /)
    expect(CMDS[2]).toContain(`--namespace-id ${NAMESPACE_ID}`)
    expect(CMDS[2]).toContain('--config worker/wrangler.toml')
  })

  it('targets the remote store on every wrangler command', () => {
    const kv = CMDS.filter((c) => c.includes('npx wrangler'))
    expect(kv).toHaveLength(3)
    for (const c of kv) expect(c).toContain('--remote')
  })

  it('verifies against the patched document, not the backup', () => {
    expect(CMDS[3]).toContain('diff - /out/a.patched.json')
    expect(CMDS[0]).toContain('> /out/a-before.json')
  })

  it('pins NAMESPACE_ID in its declared form', () => {
    // Substring matching passed on a truncated and even an empty id in the sibling script (#1295 r5).
    const toml = readFileSync(join(__dirname, '../../wrangler.toml'), 'utf-8')
    expect(toml).toContain(`id = "${NAMESPACE_ID}"`)
  })

  it('scores over the calendar month, half-open', () => {
    // A slip here shifts the window `computeMonthlyScore` scores over, straight into a permanent key.
    expect(monthWindow('2026-08')).toEqual({
      startISO: '2026-08-01T00:00:00.000Z', endISO: '2026-09-01T00:00:00.000Z',
    })
    expect(monthWindow('2026-12')).toEqual({
      startISO: '2026-12-01T00:00:00.000Z', endISO: '2027-01-01T00:00:00.000Z',
    })
  })
})

describe('#1295 — resourceOfDerivedEntry', () => {
  it('reads the resource off a synthesized title, anchored at its end', () => {
    expect(resourceOfDerivedEntry(derived())).toBe(RESOURCE)
    // Anchored at the END: a title that merely CONTAINS the suffix is not a synthesized row, and an
    // unanchored match would hand the guard a resource name the synthesizer never wrote.
    expect(resourceOfDerivedEntry({ title: 'api — recovered after maintenance' })).toBeNull()
  })

  it('#1622/#1623 — reads every title a synthesized row has carried', () => {
    expect(resourceOfDerivedEntry({ title: `${RESOURCE} — recovered` })).toBe(RESOURCE)
    expect(resourceOfDerivedEntry({ title: `${RESOURCE} — downtime` })).toBe(RESOURCE)
    expect(resourceOfDerivedEntry({ title: `${RESOURCE} — down` })).toBe(RESOURCE)
  })
})

describe('#1295 — the reproduction gate', () => {
  it('#1779 — plans the correction for an archive written before monthlyScoreBreakdown existed', () => {
    const arch = archiveWith([feed(`${RESOURCE} — down`, CROSS_DAY_FEED), derived()])
    delete (arch.services.together as Record<string, unknown>).monthlyScoreBreakdown
    const { changes, refusals } = planArchivePatch(arch, WINDOW)
    expect(refusals).toEqual([])
    expect(changes).toHaveLength(1)
    expect(applyArchivePatch(arch, changes).services!.together.monthlyScoreBreakdown).toEqual(changes[0].after.monthlyScoreBreakdown)
  })

  it('plans the correction when the stored figures reproduce', () => {
    const arch = archiveWith([feed(`${RESOURCE} — down`, CROSS_DAY_FEED), derived()])
    const { changes, refusals } = planArchivePatch(arch, WINDOW)
    expect(refusals).toEqual([])
    expect(changes).toHaveLength(1)
    expect(changes[0].removed).toEqual(['bs-hist:r-1:2026-08-04'])
    expect(changes[0].after.incidents).toBe(1)
  })

  it('REFUSES a service whose stored figures do not reproduce, and plans nothing for it', () => {
    // The one guard against patching an archive built by a code path this no longer matches. Without
    // it, a drifted service would be silently rewritten with figures nobody can account for.
    const arch = archiveWith([feed(`${RESOURCE} — down`, CROSS_DAY_FEED), derived()])
    arch.services.together.totalDowntimeMin = 99999
    const { changes, refusals } = planArchivePatch(arch, WINDOW)
    expect(changes).toEqual([])
    expect(refusals).toHaveLength(1)
    expect(refusals[0]).toMatch(/do not reproduce/)
    expect(refusals[0]).toMatch(/totalDowntimeMin/)
  })

  it('refuses on a drifted monthlyScore too, not just the downtime sums', () => {
    const arch = archiveWith([feed(`${RESOURCE} — down`, CROSS_DAY_FEED), derived()])
    const stored = storedFigures(arch.services.together)
    arch.services.together.monthlyScore = (stored.monthlyScore ?? 0) + 1
    const { refusals } = planArchivePatch(arch, WINDOW)
    expect(refusals[0]).toMatch(/monthlyScore/)
  })
})

describe('#1295 — what it leaves alone', () => {
  it('plans nothing when no synthesized row collides with a feed row', () => {
    const arch = archiveWith([feed(`${RESOURCE} — down`, '2026-08-01T03:00:00.000Z'), derived()])
    expect(planArchivePatch(arch, WINDOW).changes).toEqual([])
  })

  it('plans nothing for a service with no incident list at all', () => {
    expect(planArchivePatch({ services: { quiet: { incidentList: [] } } }, WINDOW).changes).toEqual([])
  })

  it('does not remove a NON-derived row whatever else is banked', () => {
    const rss = feed(`${RESOURCE} — recovered`, '2026-08-04T15:00:00.000Z')
    const arch = archiveWith([feed(`${RESOURCE} — down`, CROSS_DAY_FEED), rss])
    expect(planArchivePatch(arch, WINDOW).changes).toEqual([])
  })
})

describe('#1295 — applyArchivePatch', () => {
  it('rewrites every field the plan moved, and the list', () => {
    const arch = archiveWith([feed(`${RESOURCE} — down`, CROSS_DAY_FEED), OTHER_DAY_FEED, derived()])
    const storedBreakdown = arch.services.together.monthlyScoreBreakdown
    const { changes } = planArchivePatch(arch, WINDOW)
    expect(changes[0].after.monthlyScoreBreakdown).not.toEqual(storedBreakdown)
    const out = applyArchivePatch(arch, changes).services!.together
    expect((out.incidentList as MonthlyIncidentEntry[]).map((e) => e.id))
      .toEqual([`#rss-${RESOURCE} — down-${CROSS_DAY_FEED}`, OTHER_DAY_FEED.id])
    // EVERY field the plan computed, not only the ones that happened to move.
    expect(writtenFigures(out)).toEqual(changes[0].after)
    // The written document must itself reproduce — otherwise the patch publishes figures that its own
    // gate would refuse on the next run.
    expect(figureDiff(storedFigures(out), figuresFrom('together', out, out.incidentList as MonthlyIncidentEntry[], WINDOW)))
      .toEqual([])
  })

  it('writes the GRADE when the score crosses a band', () => {
    // The grade is written from the same `computeMonthlyScore` result as the score, on the next line —
    // but a fixture whose score moves within one band leaves that write unpinned (86→87 both `good`).
    // Measured: 1 pair moves 87→88, 4 pairs 83→86, and 12 pairs 74→80 — the first that crosses.
    const pairs = ['04', '06', '08', '10', '12', '14', '16', '18', '20', '22', '24', '26'].flatMap((dd) => {
      const anchor = `2026-08-${dd}T19:00:00.000Z`
      return [
        feed(`${RESOURCE} — down`, `2026-08-${String(Number(dd) + 1).padStart(2, '0')}T02:00:00.000Z`),
        derived(RESOURCE, anchor, `2026-08-${dd}`),
      ]
    })
    const arch = archiveWith(pairs)
    const { changes } = planArchivePatch(arch, WINDOW)
    expect(changes).toHaveLength(1)
    expect(changes[0].before.monthlyGrade).not.toBe(changes[0].after.monthlyGrade)
    const out = applyArchivePatch(arch, changes).services!.together
    expect(writtenFigures(out)).toEqual(changes[0].after)
  })

  it('preserves everything outside the service it changes', () => {
    // The emitted document is applied with `kv key put --path` — a WHOLE-VALUE overwrite of a
    // TTL-less key whose only other copy (`incidents:monthly:*`) expires at 60d. Deleting the other
    // services, or the top-level `narrative` the reports site reads as its draft, survived every other
    // test in this file: what gets destroyed is a value that still parses (#1256).
    const arch = archiveWith([feed(`${RESOURCE} — down`, CROSS_DAY_FEED), derived()]) as Record<string, unknown>
    const untouched = { incidents: 3, totalDowntimeMin: 42, monthlyScore: 88 }
    ;(arch.services as Record<string, unknown>).openai = { ...untouched }
    arch.narrative = 'operator-reviewed draft'
    arch.period = '2026-08'

    const kept = (((arch.services as Record<string, Record<string, unknown>>).together
      .incidentList) as MonthlyIncidentEntry[]).filter((e) => e.derived !== 'status_history')
      .map((e) => ({ ...e }))
    const { changes } = planArchivePatch(arch as PatchableArchive, WINDOW)
    expect(changes.map((c) => c.id)).toEqual(['together'])
    const out = applyArchivePatch(arch as PatchableArchive, changes) as Record<string, unknown>
    expect((out.services as Record<string, unknown>).openai).toEqual(untouched)
    // ...and inside the service it DOES rewrite. Every field the reports site renders beside the
    // computed nine lives here, and a whole-value `kv key put` would drop them silently.
    const patched = (out.services as Record<string, Record<string, unknown>>).together
    for (const [k, v] of Object.entries(NEIGHBOUR_FIELDS)) expect(patched[k], k).toEqual(v)
    expect(patched.officialUptime).toBe(99.44)
    // ...and one level further in: every field of the ENTRIES that survive. The shipped line is a
    // `filter`, which keeps the objects whole, but a refactor to `.map()` projecting a few fields
    // would drop `finalStatus` / `impact` / `autoMonitor` / `derived` / `derivedDay` — flags
    // `MonthlyIncidentEntry` documents as un-re-derivable after a round-trip — while every figure
    // still matched. Verified by mutation.
    expect(patched.incidentList).toEqual(kept)
    expect(out.narrative).toBe('operator-reviewed draft')
    expect(out.period).toBe('2026-08')
  })

  it('is idempotent — a patched archive plans no further change', () => {
    const arch = archiveWith([feed(`${RESOURCE} — down`, CROSS_DAY_FEED), derived()])
    const { changes } = planArchivePatch(arch, WINDOW)
    const patched = applyArchivePatch(arch, changes)
    const again = planArchivePatch(patched, WINDOW)
    expect(again.changes).toEqual([])
    // `refusals` too: a patched service has no collision left, so it exits before the gate — a document
    // its own gate would reject is otherwise indistinguishable from an idempotent one here.
    expect(again.refusals).toEqual([])
  })
})

describe('#1664 — planRowReplacement (2026-09 azureopenai)', () => {
  const SEPT = monthWindow('2026-09')
  const spec = ROW_REPLACEMENTS['2026-09-azureopenai']
  const stuck = (id: string): MonthlyIncidentEntry => ({
    id, title: id, startedAt: '2026-09-29T10:00:00.000Z', resolvedAt: null,
    durationMin: 0, finalStatus: 'investigating', impact: 'major',
  })
  const azureArchive = (rows: MonthlyIncidentEntry[]): PatchableArchive => {
    const svc: Record<string, unknown> = { incidentList: rows, officialUptime: null, uptime: 97.36 }
    return { services: { azureopenai: { ...svc, ...figuresFrom('azureopenai', svc, rows, SEPT) } } }
  }
  const withEvent = (patch: Partial<RowReplacement['add'][number]>): RowReplacement => ({ ...spec, add: [{ ...spec.add[0], ...patch }] })

  it('#1778 — re-joins every service\'s events against the patched document, inside its month', () => {
    const ev = (svcId: string, since: string, at: string) => ({ svcId, at, since, noStatus: true, status: 'operational', probes: 3, failed: 0 })
    const events = [
      ev('azureopenai', '2026-09-29T10:01:00.000Z', '2026-09-29T10:10:00.000Z'),
      ev('openai', '2026-09-12T08:00:00.000Z', '2026-09-12T08:10:00.000Z'),
      ev('openai', '2026-08-31T23:50:00.000Z', '2026-09-01T00:05:00.000Z'),
    ]
    const openaiRows = [{ id: 'o1', title: 'Elevated errors', startedAt: '2026-09-12T08:30:00.000Z', resolvedAt: '2026-09-12T09:00:00.000Z', durationMin: 30, finalStatus: 'resolved', impact: 'major' }]
    const arch = azureArchive(spec.remove.map(stuck))
    const doc = { ...arch, services: { ...arch.services, openai: { incidentList: openaiRows } }, period: '2026-09',
      degradation: { total: 3, noStatusTotal: 3, byService: { azureopenai: 1, openai: 2 }, noStatusByService: { azureopenai: 1, openai: 2 }, events } }
    const out = applyArchivePatch(doc, planRowReplacement(doc, SEPT, spec).changes) as typeof doc & { degradation: { followThrough: unknown } }
    expect(out.degradation.followThrough).toEqual([
      { windowHours: 1, eligible: 2, followed: 2, noStatusEligible: 2, noStatusFollowed: 2 },
      { windowHours: 6, eligible: 2, followed: 2, noStatusEligible: 2, noStatusFollowed: 2 },
      { windowHours: 24, eligible: 2, followed: 2, noStatusEligible: 2, noStatusFollowed: 2 },
    ])
  })

  it('replaces the three stuck rows with the one provider-recorded event, duration derived', () => {
    const { changes, refusals } = planRowReplacement(azureArchive(spec.remove.map(stuck)), SEPT, spec)
    expect(refusals).toEqual([])
    expect(changes[0].before).toMatchObject({ incidents: 3, totalDowntimeMin: null, longestIncidentMin: null, avgResolutionMin: null })
    expect(changes[0].after).toMatchObject({ incidents: 1, totalDowntimeMin: 355, longestIncidentMin: 355, avgResolutionMin: 355, countedIncidents: 1 })
    expect(changes[0].keptList).toEqual([{ ...spec.add[0], durationMin: 355, finalStatus: 'resolved' }])
  })

  it('keeps rows the correction does not name', () => {
    const other = { ...stuck('other'), finalStatus: 'resolved' as const, resolvedAt: '2026-09-02T11:00:00.000Z', startedAt: '2026-09-02T10:00:00.000Z', durationMin: 60 }
    const { changes } = planRowReplacement(azureArchive([...spec.remove.map(stuck), other]), SEPT, spec)
    expect(changes[0].keptList.map((e) => e.id)).toEqual(['other', 'azure-7QL5-Z50'])
  })

  it('derives the duration the way the archive does, from the formatted duration', () => {
    const { changes } = planRowReplacement(azureArchive(spec.remove.map(stuck)), SEPT, withEvent({ startedAt: '2026-09-29T10:03:40.000Z' }))
    expect(changes[0].keptList[0].durationMin).toBe(parseDurationMin(formatDuration(new Date('2026-09-29T10:03:40.000Z'), new Date('2026-09-29T15:58:00.000Z'))))
    expect(changes[0].keptList[0].durationMin).toBe(355)
  })

  const clashRow = { ...stuck('azure-7QL5-Z50'), finalStatus: 'resolved' as const, resolvedAt: '2026-09-02T11:00:00.000Z', durationMin: 60 }
  const refused: [string, PatchableArchive | null, RowReplacement, RegExp][] = [
    ['a row to remove is missing', azureArchive(spec.remove.slice(0, 2).map(stuck)), spec, /not in the archive/],
    ['an added id collides with a kept row', azureArchive([...spec.remove.map(stuck), clashRow]), spec, /collides/],
    ['an added id repeats', null, { ...spec, add: [spec.add[0], spec.add[0]] }, /collides/],
    ['an offset timestamp', null, withEvent({ startedAt: '2026-09-29T19:03:00+09:00' }), /canonical UTC/],
    ['a zone-less timestamp', null, withEvent({ resolvedAt: '2026-09-29T15:58:00' }), /canonical UTC/],
    ['an end at its start', null, withEvent({ resolvedAt: spec.add[0].startedAt }), /end after it starts/],
    ['a start before the month', null, withEvent({ startedAt: '2026-08-31T23:59:00.000Z' }), /outside 2026-09/],
    ['a start at the month end', null, withEvent({ startedAt: '2026-10-01T00:00:00.000Z', resolvedAt: '2026-10-01T01:00:00.000Z' }), /outside 2026-09/],
    ['no service', { services: {} }, spec, /no incident list/],
    ['a service without an incident list', { services: { azureopenai: {} } }, spec, /no incident list/],
  ]
  it.each(refused)('REFUSES when %s', (_, arch, s, why) => {
    const { changes, refusals } = planRowReplacement(arch ?? azureArchive(spec.remove.map(stuck)), SEPT, s)
    expect(changes).toEqual([])
    expect(refusals.join(' | ')).toMatch(why)
  })

  it('REFUSES when the stored figures do not reproduce', () => {
    const arch = azureArchive(spec.remove.map(stuck))
    arch.services!.azureopenai.incidents = 4
    expect(planRowReplacement(arch, SEPT, spec).refusals[0]).toMatch(/do not reproduce/)
  })

  it('the applied document reproduces under its own gate', () => {
    const arch = azureArchive(spec.remove.map(stuck))
    const { changes } = planRowReplacement(arch, SEPT, spec)
    const out = applyArchivePatch(arch, changes).services!.azureopenai
    expect(figureDiff(storedFigures(out), figuresFrom('azureopenai', out, out.incidentList as MonthlyIncidentEntry[], SEPT))).toEqual([])
  })
})

describe('#2219 — a row replacement that marks a zero-length record', () => {
  const NOV = monthWindow('2026-11')
  const spec = ROW_REPLACEMENTS['2026-11-claude-posted-resolved']
  const storedTimeline = [{ at: '2026-11-10T21:47:48.885Z', stage: 'resolved' as const, text: 'Overloaded errors on Fable 5.2 and Mythos 5.2 for four minutes. Incident has been mitigated.' }]
  const stored: MonthlyIncidentEntry = {
    id: 'pgz8r13pk4sm', title: 'Elevated errors on Fable 52 and Mythos 52', startedAt: '2026-11-10T21:47:48.748Z', resolvedAt: '2026-11-10T21:47:48.885Z',
    durationMin: 1, finalStatus: 'resolved', impact: null, timeline: storedTimeline,
  }
  const real: MonthlyIncidentEntry = {
    id: 'real', title: 'Elevated errors', startedAt: '2026-11-08T08:00:00.000Z', resolvedAt: '2026-11-08T08:40:00.000Z',
    durationMin: 40, finalStatus: 'resolved', impact: 'minor',
  }
  const archive = (rows: MonthlyIncidentEntry[]): PatchableArchive => {
    const svc: Record<string, unknown> = { incidentList: rows, officialUptime: 99.8 }
    return { services: { claude: { ...svc, ...figuresFrom('claude', svc, rows, NOV) } } }
  }

  it('flags the row, leaves both published times, and takes it out of the recovery figures', () => {
    const { changes, refusals } = planRowReplacement(archive([real, stored]), NOV, spec)
    expect(refusals).toEqual([])
    expect(changes[0].keptList.find((e) => e.id === 'pgz8r13pk4sm')).toEqual({
      ...stored, durationMin: 0, startUnknown: true, zeroLengthRecord: true,
    })
    expect(changes[0].before).toMatchObject({ incidents: 2, countedIncidents: 2, avgResolutionMin: 21 })
    expect(changes[0].after).toMatchObject({ incidents: 2, countedIncidents: 1, avgResolutionMin: 40 })
  })

  it('the applied document reproduces under its own gate', () => {
    const arch = archive([real, stored])
    const out = applyArchivePatch(arch, planRowReplacement(arch, NOV, spec).changes).services!.claude
    expect(figureDiff(storedFigures(out), figuresFrom('claude', out, out.incidentList as MonthlyIncidentEntry[], NOV))).toEqual([])
  })

  it('REFUSES a record the ingest rule would not mark', () => {
    const opened = { ...stored, timeline: [{ at: stored.startedAt, stage: 'investigating' as const }, ...storedTimeline] }
    const wide = { ...spec, add: [{ ...spec.add[0], startedAt: '2026-11-10T21:47:47.885Z' }] }
    const reversed = { ...spec, add: [{ ...spec.add[0], startedAt: '2026-11-10T21:47:49.385Z', resolvedAt: '2026-11-10T21:47:48.885Z' }] }
    expect(planRowReplacement(archive([real, opened]), NOV, spec).refusals.join(' | ')).toMatch(/not a zero-length record/)
    expect(planRowReplacement(archive([real, stored]), NOV, wide).refusals.join(' | ')).toMatch(/not a zero-length record/)
    expect(planRowReplacement(archive([real, stored]), NOV, reversed).refusals.join(' | ')).toMatch(/not a zero-length record/)
  })

  it('marks a stored row that has no timeline from the update the entry carries', () => {
    const cb = ROW_REPLACEMENTS['2026-07-cerebras-posted-resolved']
    const row: MonthlyIncidentEntry = {
      id: '0b1z10b9b7wn', title: 'Partial Service Disruption', startedAt: '2026-07-29T14:14:25.906Z', resolvedAt: '2026-07-29T14:14:25.948Z',
      durationMin: 1, finalStatus: 'resolved', impact: 'minor',
    }
    const { window, archive: arch } = specArchiveWith(cb, [row])
    const { changes, refusals } = planRowReplacement(arch, window, cb)
    expect(refusals).toEqual([])
    expect(changes[0].keptList).toEqual([{ ...row, durationMin: 0, startUnknown: true, zeroLengthRecord: true, timeline: cb.add[0].timeline }])
    expect(changes[0].after).toMatchObject({ incidents: 1, countedIncidents: 0, avgResolutionMin: null })
    const bare = { ...cb, add: [{ ...cb.add[0], timeline: undefined }] }
    expect(planRowReplacement(arch, window, bare).refusals.join(' | ')).toMatch(/not a zero-length record/)
  })

  it('accepts equal endpoints, which an ordinary replacement refuses', () => {
    const SEPT = monthWindow('2026-09')
    const ws = ROW_REPLACEMENTS['2026-09-windsurf-zero-length']
    const row: MonthlyIncidentEntry = { ...ws.add[0], durationMin: 1, finalStatus: 'resolved', impact: null }
    delete (row as { zeroLengthRecord?: true }).zeroLengthRecord
    const svc: Record<string, unknown> = { incidentList: [row], officialUptime: null }
    const arch: PatchableArchive = { services: { windsurf: { ...svc, ...figuresFrom('windsurf', svc, [row], SEPT) } } }
    const { changes, refusals } = planRowReplacement(arch, SEPT, ws)
    expect(refusals).toEqual([])
    expect(changes[0].keptList[0]).toMatchObject({ durationMin: 0, startUnknown: true, zeroLengthRecord: true })
    const plain = { ...ws, add: [{ ...ws.add[0], zeroLengthRecord: undefined }] }
    expect(planRowReplacement(arch, SEPT, plain).refusals.join(' | ')).toMatch(/end after it starts/)
  })
})

describe('#1735 — planSuppressionPatch', () => {
  const SEPT = monthWindow('2026-09')
  const row = (id: string, title: string, day: string, durationMin: number): MonthlyIncidentEntry => ({
    id, title, startedAt: `2026-09-${day}T10:00:00.000Z`,
    resolvedAt: new Date(Date.parse(`2026-09-${day}T10:00:00.000Z`) + durationMin * 60_000).toISOString(),
    durationMin, finalStatus: 'resolved', impact: 'critical',
  })
  const service = (id: string, rows: MonthlyIncidentEntry[]): Record<string, unknown> => {
    const svc: Record<string, unknown> = { incidentList: rows, officialUptime: 99.91, score: 69, grade: 'fair' }
    return { ...svc, ...figuresFrom(id, svc, rows, SEPT) }
  }
  // Real titles from the 2026-09 kimi archive row set.
  const search = row('136vmqyx3d97', 'Elevated search request error rate', '12', 7)
  const fs = row('b0yb9hljvczz', 'kimi fs服务异常', '29', 27)
  const openApi = row('o1', '开放平台 API 服务异常', '18', 23)
  const supp = [
    { scope: 'service-pattern' as const, svcId: 'kimi', match: 'elevated search request error rate' },
    { scope: 'service-pattern' as const, svcId: 'kimi', match: 'kimi fs' },
  ]
  const archive = (): PatchableArchive => ({
    services: { kimi: service('kimi', [search, fs, openApi]), kimiapp: service('kimiapp', [search, fs]) },
  })

  it('drops only the rows the list hides on the service it names, and recomputes that service', () => {
    const { changes, refusals } = planSuppressionPatch(archive(), SEPT, supp)
    expect(refusals).toEqual([])
    expect(changes.map((c) => c.id)).toEqual(['kimi'])
    expect(changes[0].removed.sort()).toEqual(['136vmqyx3d97', 'b0yb9hljvczz'])
    expect(changes[0].keptList).toEqual([openApi])
    expect(changes[0].after).toMatchObject({ incidents: 1, totalDowntimeMin: 23, longestIncidentMin: 23 })
  })

  it('leaves every field it does not compute untouched, on the patched service and the others', () => {
    const before = archive()
    const after = applyArchivePatch(structuredClone(before), planSuppressionPatch(before, SEPT, supp).changes)
    expect(after.services!.kimiapp).toEqual(before.services!.kimiapp)
    expect(after.services!.kimi).toMatchObject({ officialUptime: 99.91, score: 69, grade: 'fair' })
  })

  it('plans no month score for an archive that was built without one', () => {
    const arch = archive()
    for (const k of Object.keys(arch.services!.kimi)) if (k.startsWith('monthly')) delete arch.services!.kimi[k]
    const { changes, refusals } = planSuppressionPatch(arch, SEPT, supp)
    expect(refusals).toEqual([])
    expect(changes[0].after).toMatchObject({ totalDowntimeMin: 23, monthlyScore: null, monthlyGrade: null, monthlyScoreConfidence: null })
    const out = applyArchivePatch(arch, changes).services!.kimi
    expect(storedFigures(out)).toMatchObject({ totalDowntimeMin: 23, monthlyScore: null })
    expect(Object.keys(out).filter((k) => k.startsWith('monthly'))).toEqual([])
  })

  it('an incident-scoped suppression drops that id wherever it is stored', () => {
    const { changes } = planSuppressionPatch(archive(), SEPT, [{ scope: 'incident', incId: 'o1' }])
    expect(changes.map((c) => [c.id, c.removed])).toEqual([['kimi', ['o1']]])
  })

  it('nothing to drop → no change', () => {
    expect(planSuppressionPatch(archive(), SEPT, [{ scope: 'service-pattern', svcId: 'kimi', match: 'no such title' }]))
      .toEqual({ changes: [], refusals: [] })
  })

  it('a service named to accept drift is patched, and its drift is recorded', () => {
    const arch = archive()
    arch.services!.kimi.totalDowntimeMin = 1808
    const { changes, refusals } = planSuppressionPatch(arch, SEPT, supp, new Set(['kimi']))
    expect(refusals).toEqual([])
    expect(changes.map((c) => c.id)).toEqual(['kimi'])
    expect(changes[0].acceptedDrift).toEqual([`totalDowntimeMin 1808→${figuresFrom('kimi', archive().services!.kimi, [search, fs, openApi], SEPT).totalDowntimeMin}`])
    expect(changes[0].after).toMatchObject({ incidents: 1, totalDowntimeMin: 23 })
  })

  it('accepting drift for one service does not accept it for another', () => {
    const arch = archive()
    arch.services!.kimi.totalDowntimeMin = 1808
    const { changes, refusals } = planSuppressionPatch(arch, SEPT, supp, new Set(['kimiapp']))
    expect(changes).toEqual([])
    expect(refusals.join(' | ')).toMatch(/^kimi: stored figures do not reproduce/)
    expect(refusals.join(' | ')).toMatch(/kimiapp: named to accept drift, but/)
  })

  it('a reproducing service carries no acceptedDrift, and naming it to accept drift is refused', () => {
    expect(planSuppressionPatch(archive(), SEPT, supp).changes[0].acceptedDrift).toBeUndefined()
    expect(planSuppressionPatch(archive(), SEPT, supp, new Set(['kimi'])).refusals).toEqual(['kimi: named to accept drift, but it has no suppressed row with non-reproducing figures'])
  })

  it('REFUSES a service whose stored figures do not reproduce, and plans nothing for it', () => {
    const arch = archive()
    arch.services!.kimi.totalDowntimeMin = 1808
    const { changes, refusals } = planSuppressionPatch(arch, SEPT, supp)
    expect(changes).toEqual([])
    expect(refusals[0]).toMatch(/^kimi: stored figures do not reproduce/)
  })
})

describe('#1793 — planRecompute', () => {
  // The 2026-08 openai rows as stored: built before #1536, so the still-open month-end row sat in the
  // average's divisor (2 / 254) while today's rule leaves it out (1 / 507).
  const resolved: MonthlyIncidentEntry = {
    id: '01KZ96S5HEWX0CX26W2WFYFKE6', title: 'Elevated errors with image generation',
    startedAt: '2026-08-05T14:55:59Z', resolvedAt: '2026-08-05T23:22:45Z',
    durationMin: 507, finalStatus: 'resolved', impact: 'major',
  }
  const open: MonthlyIncidentEntry = {
    id: '01M1CYZDD84XD0H56XNEV2PT98', title: 'Elevated latency in the Responses API',
    startedAt: '2026-08-31T22:27:56Z', resolvedAt: null, durationMin: 0, finalStatus: 'monitoring', impact: 'minor',
  }
  const archive = (): PatchableArchive => {
    const svc: Record<string, unknown> = { incidentList: [resolved, open], officialUptime: 99.9, ...NEIGHBOUR_FIELDS }
    const { monthlyScoreBreakdown: _, ...figures } = figuresFrom('openai', svc, [resolved, open], WINDOW)
    const openai = { ...svc, ...figures, countedIncidents: 2, avgResolutionMin: 254 }
    const other = { incidentList: [resolved], officialUptime: 99.9 }
    return { services: { openai, claude: { ...other, ...figuresFrom('claude', other, [resolved], WINDOW) } } }
  }

  it('moves only the average and its divisor, from the unchanged list', () => {
    const { changes, refusals } = planRecompute(archive(), WINDOW, ['openai'])
    expect(refusals).toEqual([])
    expect(changes).toHaveLength(1)
    expect(figureDiff(changes[0].before, changes[0].after)).toEqual(['avgResolutionMin 254→507', 'countedIncidents 2→1'])
    expect(changes[0].removed).toEqual([])
    expect(changes[0].keptList).toEqual([resolved, open])
  })

  it('writes the two figures and leaves every other field, and the other services, as they were', () => {
    const before = archive()
    const after = JSON.parse(JSON.stringify(applyArchivePatch(structuredClone(before), planRecompute(before, WINDOW, ['openai']).changes)))
    expect(after.services.openai).toEqual({ ...before.services!.openai, countedIncidents: 1, avgResolutionMin: 507 })
    expect(after.services.claude).toEqual(before.services!.claude)
  })

  it('REFUSES when any other figure would move', () => {
    const arch = archive()
    arch.services!.openai.totalDowntimeMin = 600
    const { changes, refusals } = planRecompute(arch, WINDOW, ['openai'])
    expect(changes).toEqual([])
    expect(refusals).toEqual(['openai: recomputing would also move totalDowntimeMin 600→507'])
  })

  it('REFUSES a service whose stored figures already reproduce', () => {
    expect(planRecompute(archive(), WINDOW, ['claude'])).toEqual({ changes: [], refusals: ['claude: stored figures already reproduce — nothing to recompute'] })
  })

  it('REFUSES a truncated list and a service the archive does not carry', () => {
    const arch = archive()
    arch.services!.openai.incidents = 3
    expect(planRecompute(arch, WINDOW, ['openai', 'nosuch']).refusals).toEqual([
      'openai: incidentList 2 != incidents 3 — the stored figures did not come from this list',
      'nosuch: no incident list in the archive',
    ])
  })
})

describe('aiwatch-reports#161 — recountDowntime', () => {
  const row = (id: string, title: string, start: string, durationMin: number): MonthlyIncidentEntry => ({
    id, title, startedAt: start, resolvedAt: new Date(Date.parse(start) + durationMin * 60_000).toISOString(),
    durationMin, finalStatus: 'resolved', impact: 'major',
  })
  // Two 60m incidents opened 30m apart: 120m summed (the pre-#1505 figure), 90m as one impact window.
  const a = row('a', 'Elevated errors on Opus', '2026-07-10T10:00:00.000Z', 60)
  const b = row('b', 'Elevated errors on Sonnet', '2026-07-10T10:30:00.000Z', 60)
  const c = row('c', 'Claude Tag seeing elevated GitHub operation failures', '2026-07-12T10:00:00.000Z', 40)

  it('counts overlapping incidents once', () => {
    const out = recountDowntime({ services: { claude: { incidents: 2, totalDowntimeMin: 120, incidentList: [a, b] } } }, [])
    expect(out.claude).toEqual({ downtime: 90, mttr: 90 }) // one 90m window, not two 60m recoveries
  })

  it('drops rows the current suppression list hides on that service', () => {
    const supp = [{ scope: 'service-pattern' as const, svcId: 'claude', match: 'claude tag seeing elevated github operation failures' }]
    const archive = { services: {
      claude: { incidents: 3, totalDowntimeMin: 160, incidentList: [a, b, c] },
      claudecode: { incidents: 1, totalDowntimeMin: 40, incidentList: [c] },
    } }
    expect(recountDowntime(archive, supp)).toEqual({ claude: { downtime: 90, mttr: 90 }, claudecode: { downtime: 40, mttr: 40 } })
  })

  it('returns null where the stored list is shorter than the month\'s incident count', () => {
    const out = recountDowntime({ services: { mistral: { incidents: 250, totalDowntimeMin: 9000, incidentList: [a, b] } } }, [])
    expect(out.mistral).toEqual({ downtime: null, mttr: null })
  })

  it('returns null for a service with no incidents', () => {
    expect(recountDowntime({ services: { modal: { incidents: 0, totalDowntimeMin: null } } }, [])).toEqual({ modal: { downtime: null, mttr: null } })
  })

  it('counts a status_history day bucket in downtime but not in recovery', () => {
    const bucket: MonthlyIncidentEntry = { ...row('d', 'Degraded performance', '2026-07-20T00:00:00.000Z', 50), derived: 'status_history' }
    const out = recountDowntime({ services: { claude: { incidents: 3, incidentList: [a, b, bucket] } } }, [])
    expect(out.claude).toEqual({ downtime: 140, mttr: 90 })
  })

  it('averages recovery over separate windows', () => {
    const later = row('d', 'Elevated errors on Haiku', '2026-07-20T10:00:00.000Z', 30)
    const out = recountDowntime({ services: { claude: { incidents: 3, incidentList: [a, b, later] } } }, [])
    expect(out.claude).toEqual({ downtime: 120, mttr: 60 }) // (90 + 30) / 2
  })
})

describe('#1797 — a stuck row is re-added under its own id with the provider\'s outcome', () => {
  const cases = [
    { name: '2026-09-chatgpt', startedAt: '2026-09-30T02:20:32Z', durationMin: 2725 },
    { name: '2026-08-openai', startedAt: '2026-08-31T22:27:56Z', durationMin: 1238 },
    { name: '2026-11-cursor', startedAt: '2026-11-30T15:12:35Z', durationMin: 1517 },
    { name: '2026-11-langsmith', startedAt: '2026-11-23T20:12:13.347Z', durationMin: 20 },
  ] as const
  for (const c of cases) {
    it(c.name, () => {
      const spec = ROW_REPLACEMENTS[c.name]
      const window = monthWindow(spec.period)
      const stored: MonthlyIncidentEntry = {
        id: spec.remove[0], title: spec.add[0].title, startedAt: c.startedAt, resolvedAt: null,
        durationMin: 0, finalStatus: 'monitoring', impact: 'minor',
      }
      const svc: Record<string, unknown> = { incidentList: [stored], officialUptime: null }
      const archive: PatchableArchive = { services: { [spec.service]: { ...svc, ...figuresFrom(spec.service, svc, [stored], window) } } }
      const { changes, refusals } = planRowReplacement(archive, window, spec)
      expect(refusals).toEqual([])
      expect(changes[0].keptList).toEqual([{ ...spec.add[0], id: stored.id, durationMin: c.durationMin, finalStatus: 'resolved' }])
      expect(changes[0].after).toMatchObject({ incidents: 1, totalDowntimeMin: c.durationMin, countedIncidents: 1 })
    })
  }
})

describe('#2033 — a replaced row keeps its update timeline', () => {
  const window = monthWindow('2026-11')
  const event = { id: 'a', title: 'API errors', startedAt: '2026-11-30T15:00:00.000Z', resolvedAt: '2026-12-01T16:00:00.000Z', impact: 'minor' as const }
  const investigating = { at: '2026-11-30T15:00:00.000Z', stage: 'investigating' as const, text: 'Investigating.' }
  const monitoring = { at: '2026-11-30T15:30:00.000Z', stage: 'monitoring' as const }
  const resolved = { at: '2026-12-01T16:00:00.000Z', stage: 'resolved' as const }
  const stored: MonthlyIncidentEntry = {
    id: 'a', title: 'API errors', startedAt: event.startedAt, resolvedAt: null,
    durationMin: 0, finalStatus: 'monitoring', impact: 'minor', timeline: [investigating, monitoring],
  }
  const plan = (add: RowReplacement['add'], row: MonthlyIncidentEntry = stored) => {
    const svc: Record<string, unknown> = { incidentList: [row], officialUptime: null }
    const archive: PatchableArchive = { services: { cursor: { ...svc, ...figuresFrom('cursor', svc, [row], window) } } }
    const { changes, refusals } = planRowReplacement(archive, window, { period: '2026-11', service: 'cursor', source: 's', remove: [row.id], add })
    expect(refusals).toEqual([])
    return changes[0].keptList as MonthlyIncidentEntry[]
  }

  it('carries the removed row\'s timeline when the spec names none', () => {
    expect(plan([event])[0].timeline).toEqual([investigating, monitoring])
  })

  it('merges the spec\'s updates into the removed row\'s', () => {
    expect(plan([{ ...event, timeline: [investigating, resolved] }])[0].timeline).toEqual([investigating, monitoring, resolved])
  })

  it('does not give a different id the removed row\'s timeline', () => {
    expect(plan([{ ...event, id: 'b' }])[0]).not.toHaveProperty('timeline')
  })

  it('the 2026-11 Cursor correction restores the timeline of a row that lost it', () => {
    const spec = ROW_REPLACEMENTS['2026-11-cursor']
    const { id, title, startedAt, resolvedAt, impact } = spec.add[0]
    const bare: MonthlyIncidentEntry = { id, title, startedAt, resolvedAt, impact, durationMin: 1517, finalStatus: 'resolved' }
    const row = plan(spec.add, bare)[0]
    expect(row.timeline?.map((t) => [t.at, t.stage, 'text' in t])).toEqual([
      ['2026-11-30T15:12:35.000Z', 'investigating', true],
      ['2026-11-30T15:38:24.000Z', 'monitoring', false],
      ['2026-12-01T16:29:05.000Z', 'resolved', false],
    ])
    expect(row.durationMin).toBe(1517)
  })
})

describe('#2042 — a row whose provider start moved to the previous month is moved with it', () => {
  const leave = ROW_REPLACEMENTS['2026-10-deepgram-moved']
  const enter = ROW_REPLACEMENTS['2026-09-deepgram-moved']
  const stored: MonthlyIncidentEntry = {
    id: 'thyrbpkl5z0f', title: 'Elevated API errors', startedAt: '2026-10-01T13:18:07.902Z',
    resolvedAt: '2026-09-30T19:39:04.000Z', durationMin: 10, finalStatus: 'resolved', impact: 'minor',
  }
  const archiveOf = (period: string, list: MonthlyIncidentEntry[]): PatchableArchive => {
    const svc: Record<string, unknown> = { incidentList: list, officialUptime: null }
    return { services: { deepgram: { ...svc, ...figuresFrom('deepgram', svc, list, monthWindow(period)) } } }
  }

  it('the October entry removes the row the September entry adds, under the same id and title', () => {
    expect(leave.add).toEqual([])
    expect(leave.remove).toEqual([enter.add[0].id])
    expect(enter.remove).toEqual([])
    expect(enter.add[0].title).toBe(stored.title)
  })

  it('October loses the row and September gains it with the provider times', () => {
    const out = planRowReplacement(archiveOf('2026-10', [stored]), monthWindow('2026-10'), leave)
    expect(out.refusals).toEqual([])
    expect(out.changes[0].keptList).toEqual([])
    const into = planRowReplacement(archiveOf('2026-09', []), monthWindow('2026-09'), enter)
    expect(into.refusals).toEqual([])
    expect(into.changes[0].keptList).toEqual([{ ...enter.add[0], durationMin: 10, finalStatus: 'resolved' }])
  })
})

describe('#2044 — 2026-10 rows re-timed to their impact start', () => {
  const entries = Object.entries(ROW_REPLACEMENTS).filter(([name]) => name.endsWith('-impact-start'))

  it('covers the four 2026-10 service-months measured, and none in an earlier month', () => {
    expect(entries.map(([name]) => name).sort()).toEqual(['2026-10-chatgpt-impact-start', '2026-10-groq-impact-start', '2026-10-langfuse-impact-start', '2026-10-openai-impact-start'])
  })

  it.each(entries)('%s re-adds exactly the ids it removes, each ending after it starts', (_name, spec) => {
    expect(spec.add.map((e) => e.id).sort()).toEqual([...spec.remove].sort())
    for (const e of spec.add) expect(Date.parse(e.resolvedAt), e.id).toBeGreaterThan(Date.parse(e.startedAt))
  })
})

// #1830 — a month with no incidents is archived with no `incidentList` key at all (6 of 46 services in
// archive:monthly:2026-09 before this patch, fal among them), so rows can only be added to it if that absence reads as [].
describe('#1830 — rows added to a service archived with no incidents', () => {
  const spec = ROW_REPLACEMENTS['2026-09-fal']
  const window = monthWindow(spec.period)
  const emptySvc = (extra: Record<string, unknown> = {}): Record<string, unknown> => {
    const svc: Record<string, unknown> = { officialUptime: 99.89, ...extra }
    return { ...svc, ...figuresFrom(spec.service, svc, [], window) }
  }

  it('reproduces an empty month as the builder stores it: zero counted incidents, not null', () => {
    expect(figuresFrom(spec.service, { officialUptime: 99.89 }, [], window)).toMatchObject({ incidents: 0, countedIncidents: 0, totalDowntimeMin: null })
  })

  it('adds both fal notices when the list key is absent and incidents is 0', () => {
    const svc = emptySvc()
    expect('incidentList' in svc).toBe(false)
    const { changes, refusals } = planRowReplacement({ services: { fal: svc } }, window, spec)
    expect(refusals).toEqual([])
    expect(changes[0].keptList.map((e) => [e.id, e.durationMin, e.finalStatus])).toEqual([
      ['cmtn4hy2u0d4r1mqj4tgiir1w', 30, 'resolved'],
      ['cmumesz6f02sk0wmobbyr9i01', 19, 'resolved'],
    ])
    expect(changes[0].after).toMatchObject({ incidents: 2, countedIncidents: 2, longestIncidentMin: 30 })
  })

  it('still refuses when the list key is absent but the stored count is not 0', () => {
    const svc = { ...emptySvc(), incidents: 3 }
    const { changes, refusals } = planRowReplacement({ services: { fal: svc } }, window, spec)
    expect(changes).toEqual([])
    expect(refusals).toEqual(['fal: no incident list in the archive'])
  })
})

describe('#2117 — the 2026-11 xai incident the [Grok API: …] filter dropped', () => {
  const spec = ROW_REPLACEMENTS['2026-11-xai']
  const window = monthWindow(spec.period)

  it('adds the 2026-11-27 document search outage to an empty month, resolved, with its duration', () => {
    const svc: Record<string, unknown> = { officialUptime: null }
    const archived = { ...svc, ...figuresFrom(spec.service, svc, [], window) }
    const { changes, refusals } = planRowReplacement({ services: { xai: archived } }, window, spec)
    expect(refusals).toEqual([])
    expect(changes[0].keptList.map((e) => [e.id, e.durationMin, e.finalStatus, e.impact])).toEqual([['xai-evt:1jcu6l5', 836, 'resolved', 'major']])
    expect(changes[0].keptList[0].timeline?.map((t) => t.at)).toEqual(['2026-11-27T04:26:05.000Z', '2026-11-27T05:47:13.000Z', '2026-11-27T16:31:07.000Z', '2026-11-27T17:19:00.000Z', '2026-11-27T18:21:22.000Z'])
    expect(changes[0].after).toMatchObject({ incidents: 1, countedIncidents: 1, longestIncidentMin: 836 })
  })
})

// #1805 — entries copied from `security:monthly:2026-09`. The LangChain advisory was GitHub-reviewed
// 2025-12-23 and re-modified on 2026-09-10, which is when it was archived; the NVD CVE is genuine.
describe('#1805 — planSecurityPatch', () => {
  const nvd: MonthlySecurityEntry = { title: 'CVE-2026-13745: A vulnerability in the Gemini CLI', url: 'https://nvd.nist.gov/vuln/detail/CVE-2026-13745', source: 'nvd', severity: 'critical', service: 'Gemini', detectedAt: '2026-09-10T10:00:54.708Z' }
  const stale: MonthlySecurityEntry = { title: 'LangChain serialization injection vulnerability enables secret extraction in dumps/loads APIs', url: 'https://github.com/langchain-ai/langchain/security/advisories/GHSA-c67j-w6g6-q2cm', source: 'osv', severity: 'critical', service: 'LangChain', detectedAt: '2026-09-10T04:01:11.527Z' }
  const fresh: MonthlySecurityEntry = { title: 'Fresh SDK advisory', url: 'https://github.com/advisories/GHSA-aaaa-bbbb-cccc', source: 'osv', severity: 'high', service: 'Hugging Face', detectedAt: '2026-09-20T00:00:00.000Z' }
  const chatter: MonthlySecurityEntry = { title: 'Claude leaks prompts (no CVE)', url: 'https://news.ycombinator.com/item?id=1', source: 'hackernews', detectedAt: '2026-09-12T00:00:00.000Z' }
  const accumulated = [nvd, stale, fresh, chatter]
  const timeline: OsvTimelineEntry[] = [{ stage: 'detected', at: '2026-09-20T00:00:00.000Z', severity: 'high' }]
  const stored = (() => {
    const s = summarizeSecurityAlerts([nvd, stale, fresh])
    return { ...s, topFindings: s.topFindings.map((f) => (f.url === fresh.url ? { ...f, timeline } : f)) }
  })()
  const spec: SecurityRemoval = { period: '2026-09', source: 'test', remove: [{ url: stale.url, publishedAt: '2025-12-23T18:46:13Z' }] }

  it('recomputes the section without the removed advisory and keeps the remaining timelines', () => {
    const { security, refusals } = planSecurityPatch(stored, accumulated, spec)
    expect(refusals).toEqual([])
    expect(security).toMatchObject({ totalAlerts: 2, bySource: { osv: 1, hackernews: 0, nvd: 1 }, byService: { Gemini: 1, 'Hugging Face': 1 } })
    expect(security?.topFindings.map((f) => f.url)).toEqual([nvd.url, fresh.url])
    expect(security?.topFindings[1].timeline).toEqual(timeline)
  })

  it('reproduces a section stored before byServiceSource existed', () => {
    const { byServiceSource: _b, ...older } = stored
    const { security, refusals } = planSecurityPatch(older, accumulated, spec)
    expect(refusals).toEqual([])
    expect(security?.totalAlerts).toBe(2)
  })

  it('refuses a stored byServiceSource that does not reproduce', () => {
    expect(planSecurityPatch({ ...stored, byServiceSource: {} }, accumulated, spec).refusals[0]).toMatch(/does not reproduce/)
  })

  it('refuses when the stored section does not reproduce from the accumulator', () => {
    expect(planSecurityPatch({ ...stored, totalAlerts: 4 }, accumulated, spec).refusals[0]).toMatch(/does not reproduce/)
  })

  it('refuses a url that is not in the month', () => {
    const r = planSecurityPatch(stored, accumulated, { ...spec, remove: [{ url: 'https://example.com/x', publishedAt: '2025-01-01T00:00:00Z' }] })
    expect(r.refusals[0]).toMatch(/not in the month/)
  })

  it('refuses an entry detected within 7 days of its publication', () => {
    const r = planSecurityPatch(stored, accumulated, { ...spec, remove: [{ url: fresh.url, publishedAt: '2026-09-15T00:00:00Z' }] })
    expect(r.refusals[0]).toMatch(/within 7 days/)
  })

  it('returns null when nothing is left, as the builder writes for an empty month', () => {
    const only = summarizeSecurityAlerts([stale])
    expect(planSecurityPatch(only, [stale], spec)).toEqual({ security: null, refusals: [] })
  })

  it('every SECURITY_REMOVALS entry names a parseable date and no url twice', () => {
    for (const r of Object.values(SECURITY_REMOVALS)) {
      expect(r.period).toMatch(/^\d{4}-\d{2}$/)
      expect(new Set(r.remove.map((x) => x.url)).size).toBe(r.remove.length)
      for (const x of r.remove) expect(Number.isFinite(Date.parse(x.publishedAt))).toBe(true)
    }
  })
})

function correctionFixture(spec: RowReplacement) {
  const window = monthWindow(spec.period)
  const base = Date.parse(window.startISO)
  const at = (hours: number) => new Date(base + hours * 3_600_000).toISOString()
  const row = (id: string, hours: number, minutes: number): MonthlyIncidentEntry => ({
    id, title: 'Degraded', startedAt: at(hours),
    resolvedAt: new Date(Date.parse(at(hours)) + minutes * 60_000).toISOString(),
    durationMin: minutes, finalStatus: 'resolved', impact: 'minor',
  })
  const dups = spec.remove.map((id, n) => row(id, 3 * n, 30))
  const twins = spec.remove.map((_, n) => row(`twin-${n}`, 3 * n, 31))
  const bystander = row('bystander', 3 * spec.remove.length + 5, 20)
  const rows = [...dups, ...twins, bystander]
  // `staleScore` moves the stored monthlyScore off what the current code computes, as an archive
  // built before an aggregation change would.
  const build = (list: MonthlyIncidentEntry[] = rows, staleScore = 0): PatchableArchive => {
    const svc: Record<string, unknown> = { incidentList: list, officialUptime: 99.4, uptime: 99.4, p50LatencyMs: 240, cvCombined: 0.5 }
    const figures = figuresFrom(spec.service, svc, list, window)
    return { services: { [spec.service]: { ...svc, ...figures, monthlyScore: (figures.monthlyScore ?? 0) + staleScore } } }
  }
  return { window, twins, build }
}

describe('#1937 — remove-only corrections for an incident banked under two ids', () => {
  it('every entry names its own month, a known service and a source, lists each removed id once, and a remove-only entry removes something', () => {
    for (const [name, spec] of Object.entries(ROW_REPLACEMENTS)) {
      expect(name.startsWith(spec.period), name).toBe(true)
      expect(SERVICES.map((s) => s.id), name).toContain(spec.service)
      expect(new Set(spec.remove).size, name).toBe(spec.remove.length)
      expect(spec.source.length, name).toBeGreaterThan(0)
      if (spec.add.length === 0) expect(spec.remove.length, name).toBeGreaterThan(0)
    }
  })

  describe('a remove-only entry', () => {
    const spec = ROW_REPLACEMENTS['2026-09-mistral-duplicates']
    const { window, twins, build } = correctionFixture(spec)

    it('removes exactly the named ids, keeps their twins and an unrelated row, adds nothing', () => {
      const { changes, refusals } = planRowReplacement(build(), window, spec)
      expect(refusals).toEqual([])
      expect(spec.add).toEqual([])
      expect([...changes[0].removed].sort()).toEqual([...spec.remove].sort())
      expect(changes[0].keptList.map((e) => e.id).sort()).toEqual([...twins.map((e) => e.id), 'bystander'].sort())
      expect(changes[0].before.incidents).toBe(2 * spec.remove.length + 1)
      expect(changes[0].after.incidents).toBe(spec.remove.length + 1)
    })

    it('refuses when a named id is already gone, so a second apply cannot pass silently', () => {
      const once = planRowReplacement(build(), window, spec).changes[0].keptList
      const { changes, refusals } = planRowReplacement(build(once), window, spec)
      expect(changes).toEqual([])
      expect(refusals[0]).toContain('rows to remove are not in the archive')
    })
  })
})

// #1937 — a row correction on a month whose stored figures predate an aggregation change.
describe('#1937 — planRowReplacement with --accept-drift', () => {
  const spec = ROW_REPLACEMENTS['2026-09-mistral-duplicates']
  const { window, build } = correctionFixture(spec)
  const accept = (...ids: string[]) => new Set(ids)

  it('refuses a service whose stored score does not reproduce, as before', () => {
    const { changes, refusals } = planRowReplacement(build(undefined, 1), window, spec)
    expect(changes).toEqual([])
    expect(refusals[0]).toMatch(/stored figures do not reproduce from the stored list — monthlyScore \d+→\d+/)
  })

  it('patches it when the service is named, and records the drift it accepted', () => {
    const { changes, refusals } = planRowReplacement(build(undefined, 1), window, spec, accept(spec.service))
    expect(refusals).toEqual([])
    expect(changes[0].acceptedDrift).toHaveLength(1)
    expect(changes[0].acceptedDrift?.[0]).toMatch(/^monthlyScore /)
    expect(changes[0].after.incidents).toBe(spec.remove.length + 1)
    expect(changes[0].keptList.map((e) => e.id)).not.toContain(spec.remove[0])
  })

  it('refuses to accept drift for a service whose figures reproduce', () => {
    const { changes, refusals } = planRowReplacement(build(), window, spec, accept(spec.service))
    expect(changes).toEqual([])
    expect(refusals).toEqual([`${spec.service}: named to accept drift, but its stored figures reproduce`])
  })

  it('refuses a name this correction does not touch, so one flag cannot widen to another service', () => {
    const { changes, refusals } = planRowReplacement(build(undefined, 1), window, spec, accept(spec.service, 'openai'))
    expect(changes).toEqual([])
    expect(refusals[0]).toContain('openai, which this correction does not touch')
  })
})

describe('#2140 — timeline backfill of rows archived without one', () => {
  const FIX = join(__dirname, '../parsers/__tests__/fixtures')
  const LATE = '01M4QA4QC98WCYP8Y2MXB1QF8T'
  const SHORT = '01M67EWW2MFF45JR9F57QNNY8C'
  const page = (id: string, file: string) => ({
    name: `langsmith-incident-${id}-2026-12-08.html`, html: readFileSync(join(FIX, file), 'utf-8'),
  })
  const pages = () => [
    page(LATE, 'langsmith-incident-detail-late-resolve-2026-12-08.html'),
    page(SHORT, 'langsmith-incident-detail-2026-12-08.html'),
  ]
  // The stored 2026-10 rows as `/api/report?month=2026-10` serves them on 2026-12-08.
  const row = (id: string, startedAt: string, resolvedAt: string, durationMin: number, impact: string, title: string): MonthlyIncidentEntry => ({
    id, title, startedAt, resolvedAt, durationMin, finalStatus: 'resolved', impact,
  } as MonthlyIncidentEntry)
  const OTHER = row('01M4DFKCK22TD3N84814NSJJ9W', '2026-10-08T07:08:00Z', '2026-10-08T07:43:00Z', 35, 'critical', 'LLM Gateway service interruption')
  const archive = (): PatchableArchive => ({
    period: '2026-10',
    services: {
      langsmith: {
        incidents: 3, monthlyScore: 81, ...NEIGHBOUR_FIELDS,
        incidentList: [
          OTHER,
          row(LATE, '2026-10-12T05:42:35.144Z', '2026-10-12T06:10:18.76Z', 28, 'major', 'Seeing some issues logging into the application'),
          row(SHORT, '2026-10-29T19:56:00Z', '2026-10-29T19:58:00Z', 2, 'major', 'Increased latency and 500 rate'),
        ],
      },
      together: { incidents: 1, incidentList: [feed('x', '2026-10-02T00:00:00.000Z')] },
    },
  })
  const rowsOf = (a: PatchableArchive) => a.services!.langsmith.incidentList as MonthlyIncidentEntry[]

  it('reads each saved page by the id in its file name', () => {
    const { timelines, refusals } = timelinesFromDetailPages(pages())
    expect(refusals).toEqual([])
    expect(Object.keys(timelines).sort()).toEqual([LATE, SHORT])
    expect(timelines[LATE].map((e) => [e.stage, e.at])).toEqual([
      ['investigating', '2026-10-12T05:42:35.144Z'],
      ['monitoring', '2026-10-12T06:10:18.76Z'],
      ['resolved', '2026-10-14T16:02:32.123Z'],
    ])
    expect(timelines[SHORT]).toHaveLength(1)
  })

  it('refuses a page whose name carries no id, two ids, a repeated id, or an id the page does not hold', () => {
    const html = pages()[1].html
    const { timelines, refusals } = timelinesFromDetailPages([
      { name: 'langsmith-incident.html', html },
      { name: `${SHORT}-${LATE}.html`, html },
      { name: `${SHORT}.html`, html },
      { name: `again-${SHORT}.html`, html },
      { name: `${LATE}.html`, html },
    ])
    expect(Object.keys(timelines)).toEqual([SHORT])
    expect(refusals).toEqual([
      'langsmith-incident.html: the file name carries 0 incident ids, not 1',
      `${SHORT}-${LATE}.html: the file name carries 2 incident ids, not 1`,
      `again-${SHORT}.html: a second page for ${SHORT}`,
      `${LATE}.html: the page does not hold incident ${LATE}`,
    ])
  })

  it('writes the accumulator\'s compact timeline on the named rows and changes nothing else', () => {
    const before = archive()
    const { timelines } = timelinesFromDetailPages(pages())
    const plan = planTimelineBackfill(before, 'langsmith', timelines)
    expect(before).toEqual(archive())
    expect(plan.refusals).toEqual([])
    expect(plan.filled).toEqual([{ id: LATE, entries: 3 }, { id: SHORT, entries: 1 }])
    const rows = rowsOf(plan.archive!)
    expect(rows[1].timeline).toEqual(compactTimeline({ timeline: timelines[LATE] }))
    expect(rows[1].timeline!.map((e) => [e.stage, e.at, !!e.text])).toEqual([
      ['investigating', '2026-10-12T05:42:35.144Z', true],
      ['monitoring', '2026-10-12T06:10:18.76Z', false],
      ['resolved', '2026-10-14T16:02:32.123Z', false],
    ])
    expect(rows[2].timeline).toEqual(compactTimeline({ timeline: timelines[SHORT] }))
    expect(rows[0]).toEqual(OTHER)
    for (const r of rows) delete r.timeline
    expect(plan.archive).toEqual(archive())
  })

  it('refuses the whole run when one row is missing, derived or already has a timeline', () => {
    const { timelines } = timelinesFromDetailPages(pages())
    const missing = archive()
    rowsOf(missing).splice(2, 1)
    const untouched = structuredClone(missing)
    expect(planTimelineBackfill(missing, 'langsmith', timelines)).toEqual({
      archive: null, filled: [], refusals: [`langsmith: ${SHORT} is not in the archive`],
    })
    expect(missing).toEqual(untouched)
    const filled = archive()
    rowsOf(filled)[2].timeline = [{ at: '2026-10-29T19:58:00Z', stage: 'resolved' }]
    expect(planTimelineBackfill(filled, 'langsmith', timelines).refusals).toEqual([`langsmith: ${SHORT} already has a timeline`])
    const synthesized = archive()
    rowsOf(synthesized)[1].derived = 'status_history'
    expect(planTimelineBackfill(synthesized, 'langsmith', timelines).refusals).toEqual([`langsmith: ${LATE} yields no timeline`])
    expect(planTimelineBackfill(archive(), 'langfuse', timelines).refusals).toEqual(['langfuse: no incident list in the archive'])
    expect(planTimelineBackfill(archive(), 'langsmith', {}).refusals).toEqual(['langsmith: no timelines to write'])
  })

})

const specArchiveWith = (spec: RowReplacement, rows: MonthlyIncidentEntry[]) => {
  const window = monthWindow(spec.period)
  const svc: Record<string, unknown> = { incidentList: rows, officialUptime: null }
  return { window, archive: { services: { [spec.service]: { ...svc, ...figuresFrom(spec.service, svc, rows, window) } } } as PatchableArchive }
}

describe('#2217 — Mistral rows the title filter mis-scoped', () => {
  const bystander = (period: string): MonthlyIncidentEntry => ({
    id: 'bystander', title: 'Completion API Degraded', startedAt: `${period}-05T10:00:00.000Z`,
    resolvedAt: `${period}-05T10:20:00.000Z`, durationMin: 20, finalStatus: 'resolved', impact: 'minor',
  })

  it('2026-09 drops the Vibe-only incident and nothing else', () => {
    const spec = ROW_REPLACEMENTS['2026-09-mistral-out-of-scope']
    const vibeOnly: MonthlyIncidentEntry = {
      id: 'fcc64184-7c9a-45d8-9fb4-e2c862f7e195', title: 'Elevated error rate on some of our services',
      startedAt: '2026-09-29T12:54:00.000Z', resolvedAt: '2026-09-29T15:34:00.000Z',
      durationMin: 160, finalStatus: 'resolved', impact: null,
    }
    const { window, archive } = specArchiveWith(spec, [vibeOnly, bystander('2026-09')])
    const { changes, refusals } = planRowReplacement(archive, window, spec)
    expect(refusals).toEqual([])
    expect(changes[0].keptList.map((e) => e.id)).toEqual(['bystander'])
    expect(changes[0].after).toMatchObject({ incidents: 1, totalDowntimeMin: 20 })
  })

  it('2026-10 adds the Agents API incident and gives the zero-length row the window Mistral states', () => {
    const spec = ROW_REPLACEMENTS['2026-10-mistral']
    const zeroLength: MonthlyIncidentEntry = {
      id: 'bcf097c1-a8d5-4b91-936d-4824c4c001b7', title: 'Total Unavailability on ML4 GLM5.2 and GLM5.3',
      startedAt: '2026-10-12T13:19:00.000Z', resolvedAt: '2026-10-12T13:19:00.000Z', durationMin: 0,
      finalStatus: 'resolved', impact: 'minor', startUnknown: true, zeroLengthRecord: true,
    }
    const { window, archive } = specArchiveWith(spec, [zeroLength, bystander('2026-10')])
    const { changes, refusals } = planRowReplacement(archive, window, spec)
    expect(refusals).toEqual([])
    const kept = Object.fromEntries(changes[0].keptList.map((e) => [e.id.slice(0, 8), e]))
    expect(Object.keys(kept).sort()).toEqual(['060f69a5', 'bcf097c1', 'bystande'].sort())
    expect(kept['060f69a5']).toMatchObject({ startedAt: '2026-10-19T16:15:00.000Z', resolvedAt: '2026-10-19T16:21:00.000Z', durationMin: 6, finalStatus: 'resolved', impact: 'minor' })
    expect(kept.bcf097c1).toMatchObject({ startedAt: '2026-10-12T12:48:31.000Z', resolvedAt: '2026-10-12T13:01:10.000Z', durationMin: 13, finalStatus: 'resolved', impact: 'minor' })
    expect(kept.bcf097c1).not.toHaveProperty('zeroLengthRecord')
    expect(changes[0].after).toMatchObject({ incidents: 3, totalDowntimeMin: 39 })
  })
})

describe('#2217 — single-update rows given the window their one update states', () => {
  const stored = (id: string, title: string, at: string, endAt: string, durationMin: number, impact: MonthlyIncidentEntry['impact'], zeroLength: boolean): MonthlyIncidentEntry => ({
    id, title, startedAt: at, resolvedAt: endAt, durationMin, finalStatus: 'resolved', impact,
    ...(zeroLength ? { startUnknown: true, zeroLengthRecord: true } : {}),
  })
  const cases: Array<[string, MonthlyIncidentEntry, string, string, number]> = [
    ['2026-09-assemblyai-stated-window', stored('qmqsf2bvtv42', 'Elevated turnaround times for async transcription', '2026-09-13T23:30:00.000Z', '2026-09-13T23:30:00.000Z', 0, null, true), '2026-09-13T23:30:00.000Z', '2026-09-13T23:37:00.000Z', 7],
    ['2026-05-copilot-stated-window', stored('ykb44v068g8v', 'Incident with Copilot', '2026-05-19T05:30:00.000Z', '2026-05-19T05:30:00.000Z', 1, null, false), '2026-05-19T05:30:00.000Z', '2026-05-19T14:50:00.000Z', 560],
    ['2026-07-assemblyai-stated-window', stored('sskcwdjjnt9v', 'Degraded streaming session creation for Universal Streaming English in us-west', '2026-07-07T15:00:00.000Z', '2026-07-07T15:00:00.000Z', 1, null, false), '2026-07-07T15:00:00.000Z', '2026-07-07T15:10:00.000Z', 10],
    ['2026-08-cerebras-stated-window', stored('sv05qtgc6m9w', 'Resolved', '2026-08-27T12:05:37.817Z', '2026-08-27T12:05:37.876Z', 1, 'minor', false), '2026-08-27T11:00:00.000Z', '2026-08-27T11:15:00.000Z', 15],
    ['2026-11-assemblyai-stated-window', stored('12vrf6ym227h', 'Increase in errors on new connects for Real-time STT sessions in the US region', '2026-11-20T15:30:00.000Z', '2026-11-20T15:30:00.000Z', 0, 'minor', true), '2026-11-20T15:35:00.000Z', '2026-11-20T16:15:00.000Z', 40],
    ['2026-11-claude-stated-window', stored('yl30wkjblcm6', 'Elevated errors for multiple models', '2026-11-25T05:32:26.193Z', '2026-11-25T05:32:26.264Z', 1, null, false), '2026-11-25T04:52:00.000Z', '2026-11-25T05:16:00.000Z', 24],
    ['2026-11-cerebras-stated-window', stored('09117tynqxw2', 'Partial Service Disruption', '2026-11-17T08:00:20.746Z', '2026-11-17T08:00:20.802Z', 1, null, false), '2026-11-17T07:23:00.000Z', '2026-11-17T07:25:00.000Z', 2],
  ]

  it.each(cases)('%s replaces the stored row with its stated window', (name, row, startedAt, resolvedAt, durationMin) => {
    const spec = ROW_REPLACEMENTS[name]
    const { window, archive } = specArchiveWith(spec, [row])
    const { changes, refusals } = planRowReplacement(archive, window, spec)
    expect(refusals).toEqual([])
    expect(changes[0].keptList).toHaveLength(1)
    const kept = changes[0].keptList[0]
    expect(kept).toMatchObject({ id: row.id, title: row.title, startedAt, resolvedAt, durationMin, finalStatus: 'resolved', impact: row.impact })
    expect(kept).not.toHaveProperty('startUnknown')
    expect(kept).not.toHaveProperty('zeroLengthRecord')
    expect(changes[0].after).toMatchObject({ incidents: 1, totalDowntimeMin: durationMin })
  })

  it('writes no month score into an archive that was built without one', () => {
    const spec = ROW_REPLACEMENTS['2026-05-copilot-stated-window']
    const row = stored('ykb44v068g8v', 'Incident with Copilot', '2026-05-19T05:30:00.000Z', '2026-05-19T05:30:00.000Z', 1, null, false)
    const svc = { score: 92, grade: 'excellent', officialUptime: 99.92, incidents: 1, totalDowntimeMin: 1, longestIncidentMin: 1, avgResolutionMin: 1, incidentList: [row] }
    const archive: PatchableArchive = { services: { copilot: svc } }
    const { changes, refusals } = planRowReplacement(archive, monthWindow('2026-05'), spec, new Set(['copilot']))
    expect(refusals).toEqual([])
    expect(changes[0].acceptedDrift).toEqual(['countedIncidents null→1'])
    expect(changes[0].after).toMatchObject({ totalDowntimeMin: 560, monthlyScore: null, monthlyGrade: null, monthlyScoreConfidence: null })
    const out = applyArchivePatch(archive, changes).services!.copilot
    expect(out).toMatchObject({ score: 92, grade: 'excellent', totalDowntimeMin: 560, longestIncidentMin: 560 })
    expect(Object.keys(out).filter((k) => k.startsWith('monthly'))).toEqual([])
  })

  it('2026-08 gives both Deepgram rows their stated windows in one correction', () => {
    const spec = ROW_REPLACEMENTS['2026-08-deepgram-stated-windows']
    const api = stored('kp3y1k6jbzcy', '[Deepgram API] Elevated Streaming STT Error Rates', '2026-08-24T23:00:00.000Z', '2026-08-24T23:00:00.000Z', 1, null, false)
    const eu = stored('ylpqs8187js3', '[Deepgram EU API] Flux-Multi STT Outage', '2026-08-25T07:00:00.000Z', '2026-08-25T07:00:00.000Z', 1, null, false)
    const { window, archive } = specArchiveWith(spec, [api, eu])
    const { changes, refusals } = planRowReplacement(archive, window, spec)
    expect(refusals).toEqual([])
    expect(new Map(changes[0].keptList.map((e) => [e.id, e]))).toEqual(new Map([
      [api.id, { ...api, startedAt: '2026-08-24T23:18:00.000Z', resolvedAt: '2026-08-24T23:45:00.000Z', durationMin: 27 }],
      [eu.id, { ...eu, startedAt: '2026-08-25T07:13:00.000Z', resolvedAt: '2026-08-25T09:00:00.000Z', durationMin: 107 }],
    ]))
    expect(changes[0].after).toMatchObject({ incidents: 2, totalDowntimeMin: 134, longestIncidentMin: 107 })
  })

  it('2026-10 drops the ElevenLabs "Test" incident and nothing else', () => {
    const spec = ROW_REPLACEMENTS['2026-10-elevenlabs-test']
    const test = stored('01M52GCS3NC5PXPV1JHCZSSPH2', 'Test', '2026-10-16T14:03:29.268Z', '2026-10-16T14:04:22.448Z', 1, 'minor', false)
    const real = stored('real', 'Increased Error Rate in US Region', '2026-10-05T10:00:00.000Z', '2026-10-05T10:30:00.000Z', 30, 'minor', false)
    const { window, archive } = specArchiveWith(spec, [test, real])
    const { changes, refusals } = planRowReplacement(archive, window, spec)
    expect(refusals).toEqual([])
    expect(changes[0].keptList.map((e) => e.id)).toEqual(['real'])
    expect(changes[0].after).toMatchObject({ incidents: 1, totalDowntimeMin: 30 })
  })
})

describe('#2231 — a correction counted by the plain row sum the month was archived with', () => {
  const row = (id: string, title: string, startedAt: string, resolvedAt: string, durationMin: number, impact: MonthlyIncidentEntry['impact']): MonthlyIncidentEntry =>
    ({ id, title, startedAt, resolvedAt, durationMin, finalStatus: 'resolved', impact })
  // The production 2026-06 Deepgram rows, read 2026-12-28.
  const nova = row('qg53y7vm34nj', 'Degraded performance on Nova streaming STT', '2026-06-18T13:00:00.000Z', '2026-06-18T13:00:00.000Z', 1, null)
  const isp = row('2pb9mdjfsqth', 'ISP Network-Related Issue', '2026-06-24T01:00:00.000Z', '2026-06-24T01:00:00.000Z', 1, null)
  const others = [
    row('ywx3rwsxqk41', 'Degraded performance — Flux streaming Speech-to-Text', '2026-06-17T19:02:15.073Z', '2026-06-16T14:00:00.000Z', 1620, 'minor'),
    row('q42y5d4s41d9', 'Elevated errors when using Google Gemini models with Voice Agent', '2026-06-17T19:17:31.232Z', '2026-06-18T04:00:42.000Z', 601, 'minor'),
    row('t2shc5vnp2jy', 'Voice Agent third-party provider Instability (Anthropic LLMs)', '2026-06-23T15:06:23.880Z', '2026-06-23T17:22:41.064Z', 137, 'minor'),
    row('28p5w85q9q6c', '400 errors with PreRecorded STT ("REMOTE_CONTENT_ERROR" / "failed to return valid data") when passing a URL', '2026-06-23T20:38:10.408Z', '2026-06-17T19:47:56.000Z', 373, 'minor'),
  ]
  const june = (over: Record<string, unknown> = {}): PatchableArchive => ({ services: { deepgram: {
    officialUptime: null, score: 43, incidents: 6, avgResolutionMin: 456, totalDowntimeMin: 2733, longestIncidentMin: 1620,
    monthlyScore: 45, monthlyGrade: 'degrading', monthlyScoreConfidence: 'medium', incidentList: [...others, nova, isp], ...over,
  } } })
  const spec = ROW_REPLACEMENTS['2026-06-deepgram-stated-windows']
  const window = monthWindow('2026-06')

  it('gives both rows their stated window and changes only the downtime and average recovery', () => {
    const archive = june()
    const { changes, refusals } = planRowReplacement(archive, window, spec)
    expect(refusals).toEqual([])
    expect(changes[0].acceptedDrift).toBeUndefined()
    expect(figureDiff(changes[0].before, changes[0].after)).toEqual(['totalDowntimeMin 2733→2953', 'avgResolutionMin 456→492'])
    const { incidentList, ...figures } = JSON.parse(JSON.stringify(applyArchivePatch(archive, changes))).services.deepgram
    const { incidentList: _, ...stored } = june().services!.deepgram
    expect(figures).toEqual({ ...stored, totalDowntimeMin: 2953, avgResolutionMin: 492 })
    expect(new Map(incidentList.map((e: MonthlyIncidentEntry) => [e.id, e]))).toEqual(new Map([
      ...others.map((e) => [e.id, e] as const),
      [nova.id, { ...nova, resolvedAt: '2026-06-18T16:00:00.000Z', durationMin: 180 }],
      [isp.id, { ...isp, startedAt: '2026-06-24T01:10:00.000Z', resolvedAt: '2026-06-24T01:52:00.000Z', durationMin: 42 }],
    ]))
  })

  it('moves the longest incident when a corrected row becomes the longest', () => {
    const short = row('short', 'short', '2026-06-02T00:00:00.000Z', '2026-06-02T00:10:00.000Z', 10, 'minor')
    const archive = june({ incidentList: [short, nova, isp], incidents: 3, totalDowntimeMin: 12, longestIncidentMin: 10, avgResolutionMin: 4 })
    const { changes, refusals } = planRowReplacement(archive, window, spec)
    expect(refusals).toEqual([])
    expect(changes[0].after).toMatchObject({ totalDowntimeMin: 232, longestIncidentMin: 180, avgResolutionMin: 77 })
  })

  it.each([
    ['totalDowntimeMin', 2732], ['longestIncidentMin', 1619], ['avgResolutionMin', 455], ['incidents', 7],
  ])('refuses when the stored %s is not the row sum', (field, value) => {
    const { changes, refusals } = planRowReplacement(june({ [field]: value }), window, spec)
    expect(changes).toEqual([])
    expect(refusals).toEqual([expect.stringContaining(`${field} ${value}→`)])
  })

  it.each([6, 5, null])('refuses a service archived with countedIncidents (%s)', (countedIncidents) => {
    const { changes, refusals } = planRowReplacement(june({ countedIncidents }), window, spec)
    expect(changes).toEqual([])
    expect(refusals).toEqual([expect.stringContaining('countedIncidents')])
  })

  it('stores no downtime figures when the correction removes the only rows', () => {
    const archive = june({ incidentList: [nova, isp], incidents: 2, totalDowntimeMin: 2, longestIncidentMin: 1, avgResolutionMin: 1 })
    const { changes, refusals } = planRowReplacement(archive, window, { ...spec, add: [] })
    expect(refusals).toEqual([])
    expect(changes[0].after).toMatchObject({ incidents: 0, totalDowntimeMin: null, longestIncidentMin: null, avgResolutionMin: null })
  })

  it('refuses a figure that is not the row sum even when the service is named to accept drift', () => {
    const { changes, refusals } = planRowReplacement(june({ totalDowntimeMin: 2732 }), window, spec, new Set(['deepgram']))
    expect(changes).toEqual([])
    expect(refusals).toEqual([expect.stringContaining('totalDowntimeMin 2732→2733')])
  })

  it('refuses a removed row that carries an impact level, which the Score reads', () => {
    const { changes, refusals } = planRowReplacement(june({ incidentList: [...others, { ...nova, impact: 'minor' }, isp] }), window, spec)
    expect(changes).toEqual([])
    expect(refusals).toEqual([expect.stringContaining('qg53y7vm34nj has an impact level')])
  })

  it('refuses an added row that carries an impact level', () => {
    const { changes, refusals } = planRowReplacement(june(), window, { ...spec, add: [spec.add[0], { ...spec.add[1], impact: 'major' }] })
    expect(changes).toEqual([])
    expect(refusals).toEqual([expect.stringContaining('2pb9mdjfsqth has an impact level')])
  })
})
