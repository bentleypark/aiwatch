// #1295 — recompute a FROZEN monthly archive after `status_history`-derived duplicates were pruned
// from the accumulator it was built from.
//
// `archive:monthly:2026-08` was built in the 00:00-00:15 UTC window on the 1st, hours before the
// accumulation guard deployed, so it froze the duplicated rows into a permanent, TTL-less key. The
// accumulator has since been pruned; this is the same correction applied to the published copy.
//
// Except under `countedBy: 'row-sum'`, every figure is produced by the functions that built the archive —
// `aggregateIncidentDurations` for the downtime statistics and `computeMonthlyScore` for the monthly
// Score — and the collision rule is `derivedDayAlreadyBankedFromFeed`, the guard that shipped in the
// same issue. A node-side reimplementation was the first design and was abandoned: `computeMonthlyScore`
// delegates to the whole Score engine, and a mirror of it that drifts publishes a wrong score in a
// permanent record with nothing to catch it.
//
// The **reproduction gate** is what makes that safe to rely on. For each service it is about to
// change, the STORED figures are recomputed from its STORED `incidentList`; one whose numbers do not
// come back identical is refused rather than guessed at, exactly as `patch-archive-automonitor.mjs`
// (#1210) refuses a service it cannot account for. A service with no collision is never rewritten, so
// it is never reproduced either — step 2's `diff` is what shows the operator that untouched remainder.
import { aggregateIncidentDurations, archiveFollowThrough, averageResolutionMin, compactTimeline, computeMonthlyScore, mergeCompactTimelines, parseDurationMin, summarizeSecurityAlerts } from './monthly-archive'
import type { CompactTimelineEntry, DegradationEvent, DegradationFollowThrough, MonthlyIncidentEntry, MonthlySecurityEntry, MonthlySecuritySummary } from './monthly-archive'
import { isPubliclyVerifiedAlert, STALE_PUBLICATION_MS } from './security-monitor'
import { derivedDayAlreadyBankedFromFeed } from './monthly-archive'
import { resolveProbeId } from './probe'
import { SERVICES } from './services'
import { isSuppressedByIdTitle, type SuppressionEntry } from './suppression'
export { normalizeSuppressionsCounted, SUPPRESSIONS_KEY } from './suppression'
import type { Incident, ProbeSummary, TimelineEntry } from './types'
import { parseIncidentIoDetailUpdates } from './parsers/incident-io'
import type { AIWatchScore } from './score'
import { formatDuration, isZeroLengthResolvedInterval } from './utils'

/** STATUS_CACHE (worker/wrangler.toml). Pinned against the toml by the test beside this file. */
export const NAMESPACE_ID = 'e49508d80bb144e9a7ff872f2be771a4'

export { monthWindow } from './monthly-archive'

/**
 * The commands the operator runs, as data so they can be pinned.
 *
 * They live HERE, not in the CLI, because every #1295 review round found a defect in an operator
 * procedure while it sat in an untested script — a `--expiration-ttl` flag wrangler
 * rejects, a backup filename shared with two sibling scripts. `scripts/` has no type-checking (no root
 * tsconfig) and `test:scripts` globs `*.test.mjs`, so a `.ts` script there is covered by nothing.
 *
 * **No `--ttl`, unlike the accumulator prune.** `archive:monthly:*` is permanent (`kv-schema.md`) and
 * `buildMonthlyArchive` writes it with no expiry; a TTL here would put a deletion date on the only
 * durable copy of the month.
 */
export function applyCommands(key: string, outPath: string, backupPath: string): string[] {
  const wrangler = `--config worker/wrangler.toml --namespace-id ${NAMESPACE_ID} --remote`
  return [
    `  1. back up:  npx wrangler kv key get ${key} ${wrangler} > ${backupPath}`,
    `  2. inspect:  diff <(python3 -m json.tool ${backupPath}) <(python3 -m json.tool ${outPath})`,
    `  3. apply:    npx wrangler kv key put ${key} --path ${outPath} ${wrangler}`,
    `  4. verify:   npx wrangler kv key get ${key} ${wrangler} | diff - ${outPath} && echo OK`,
  ]
}

/** The archive fields this patch touches. Everything else is copied through untouched. */
export interface ArchiveServiceFigures {
  incidents: number
  totalDowntimeMin: number | null
  longestIncidentMin: number | null
  avgResolutionMin: number | null
  countedIncidents: number | null
  monthlyScore: number | null
  monthlyGrade: string | null
  monthlyScoreConfidence: string | null
}

/** #1779 — `figuresFrom` also returns the breakdown, which the reproduction gate does not compare. */
export type PatchedFigures = ArchiveServiceFigures & { monthlyScoreBreakdown: AIWatchScore['breakdown'] }

export interface ArchivePatchChange {
  id: string
  removed: string[]
  /** #1731 — stored figures that did not reproduce, accepted by name for this service. */
  acceptedDrift?: string[]
  before: ArchiveServiceFigures
  after: PatchedFigures
  keptList: MonthlyIncidentEntry[]
}

/** The minimal archive shape this reads. Anything else in the document is preserved verbatim. */
export interface PatchableArchive {
  services?: Record<string, Record<string, unknown>>
  period?: string
  degradation?: { events?: DegradationEvent[]; followThrough?: DegradationFollowThrough[] } | null
}

/** `validDays` is the one `ProbeSummary` field the archive does not store. It gates the short-history
 *  penalty, which cannot apply to a completed month, and the reproduction gate proves the choice: on
 *  the real 2026-08 archive every scored service reproduces with this value. A month that does NOT
 *  reproduce is refused, so a future archive where this mattered could not be patched silently. */
const ASSUMED_VALID_DAYS = 30

/** The resource a synthesized row names, from the title `parseBetterStackDowntimeIncidents` writes. */
export function resourceOfDerivedEntry(entry: { title?: string }): string | null {
  const m = /^(.*) — (?:recovered|downtime|down)$/.exec(entry.title ?? '')
  return m ? m[1] : null
}

/** Adapt a stored entry to the shape the shipped guard reads. The guard takes the live `Incident`
 *  shape and keys the resource off `componentNames`, which the stored row does not carry — the title
 *  is what there is, and the same extraction the accumulator prune uses. */
function asGuardInput(entry: MonthlyIncidentEntry): Pick<Incident, 'componentNames' | 'startedAt'> | null {
  const resource = resourceOfDerivedEntry(entry)
  if (!resource) return null
  // Exactly the two fields the guard reads — no cast, so the compiler proves the adapter is complete.
  // A stored row carries no `componentNames`; the resource comes from the title the synthesizer wrote.
  return { componentNames: [resource], startedAt: entry.startedAt }
}

/** Rebuild the probe summary the Score was computed against, keyed by PROBE id — an inheriting
 *  service (#883) scores on its parent's probe, and keying by service id instead was measured to
 *  change `codex` by 4 points and `claudecode` by 1. */
function summariesFor(id: string, svc: Record<string, unknown>): Map<string, ProbeSummary> {
  const out = new Map<string, ProbeSummary>()
  const p50 = svc.p50LatencyMs
  const cv = svc.cvCombined
  if (typeof p50 === 'number' && typeof cv === 'number') {
    // `p95: p50` on purpose. The Score reads neither (`grep '\.p95\b' score.ts probe.ts` → 0), and the
    // archive's `p95LatencyMs` is a DIFFERENT statistic — `computeMonthlyLatencyStats`' unfiltered mean
    // of daily p95 keyed by the SERVICE's id, while a real `ProbeSummary.p95` is probe-keyed. Sourcing
    // it here would mix two keyings to fill a field nothing reads.
    out.set(resolveProbeId(id), { p50, p95: p50, cvCombined: cv, validDays: ASSUMED_VALID_DAYS })
  }
  return out
}

/** The figures of a given entry list, computed by the archive's own functions. */
export function figuresFrom(
  id: string,
  svc: Record<string, unknown>,
  list: MonthlyIncidentEntry[],
  window: { startISO: string; endISO: string },
): PatchedFigures {
  const agg = aggregateIncidentDurations(list, list.length, 0, 0)
  const avg = agg.countedCount != null && agg.countedCount > 0 && agg.countedTotalMin != null
    ? Math.round(agg.countedTotalMin / agg.countedCount)
    : null
  const uptime = typeof svc.officialUptime === 'number' ? svc.officialUptime : null
  const m = computeMonthlyScore(id, list, uptime, summariesFor(id, svc), window,
    SERVICES.find((s) => s.id === id))
  return {
    incidents: list.length,
    totalDowntimeMin: agg.totalMin,
    longestIncidentMin: agg.longestMin,
    avgResolutionMin: avg,
    countedIncidents: agg.countedCount ?? list.length,
    monthlyScore: m.score,
    monthlyGrade: m.grade,
    monthlyScoreConfidence: m.confidence,
    monthlyScoreBreakdown: m.breakdown,
  }
}

const hasMonthScore = (svc: Record<string, unknown>): boolean => 'monthlyScore' in svc

const plannedFigures: typeof figuresFrom = (id, svc, list, window) => {
  const f = figuresFrom(id, svc, list, window)
  return hasMonthScore(svc) ? f : { ...f, monthlyScore: null, monthlyGrade: null, monthlyScoreConfidence: null }
}

/** What the archive currently stores, in the same shape `figuresFrom` returns. */
export function storedFigures(svc: Record<string, unknown>): ArchiveServiceFigures {
  const num = (v: unknown) => (typeof v === 'number' ? v : null)
  const str = (v: unknown) => (typeof v === 'string' ? v : null)
  return {
    incidents: typeof svc.incidents === 'number' ? svc.incidents : 0,
    totalDowntimeMin: num(svc.totalDowntimeMin),
    longestIncidentMin: num(svc.longestIncidentMin),
    avgResolutionMin: num(svc.avgResolutionMin),
    countedIncidents: num(svc.countedIncidents),
    monthlyScore: num(svc.monthlyScore),
    monthlyGrade: str(svc.monthlyGrade),
    monthlyScoreConfidence: str(svc.monthlyScoreConfidence),
  }
}

/** #2231 — every row, summed. The Score stays as stored. */
function rowSumFigures(svc: Record<string, unknown>, list: MonthlyIncidentEntry[]): PatchedFigures {
  const total = list.reduce((sum, e) => sum + e.durationMin, 0)
  return {
    ...storedFigures(svc),
    incidents: list.length,
    totalDowntimeMin: total || null,
    longestIncidentMin: Math.max(0, ...list.map((e) => e.durationMin)) || null,
    avgResolutionMin: total ? Math.round(total / list.length) : null,
    monthlyScoreBreakdown: svc.monthlyScoreBreakdown as PatchedFigures['monthlyScoreBreakdown'],
  }
}

/** The fields that differ between two figure sets, named. Empty means identical. */
export function figureDiff(a: ArchiveServiceFigures, b: ArchiveServiceFigures): string[] {
  const out: string[] = []
  for (const k of Object.keys(a) as (keyof ArchiveServiceFigures)[]) {
    if (a[k] !== b[k]) out.push(`${k} ${String(a[k])}→${String(b[k])}`)
  }
  return out
}

/**
 * Plan the correction. Pure: reads the archive, writes nothing.
 *
 * A service is REFUSED — not guessed at — when its stored figures do not reproduce from its stored
 * list. That is the only guard against patching a service whose archive was built by a code path this
 * no longer matches.
 */
export function planArchivePatch(
  archive: PatchableArchive,
  window: { startISO: string; endISO: string },
): { changes: ArchivePatchChange[]; refusals: string[] } {
  const changes: ArchivePatchChange[] = []
  const refusals: string[] = []
  for (const [id, svc] of Object.entries(archive.services ?? {})) {
    const list = svc.incidentList
    if (!Array.isArray(list) || list.length === 0) continue
    const entries = list as MonthlyIncidentEntry[]

    const dupes = entries.filter((e) => {
      if (e.derived !== 'status_history') return false
      const asIncident = asGuardInput(e)
      return asIncident != null && derivedDayAlreadyBankedFromFeed(entries, asIncident)
    })
    if (dupes.length === 0) continue

    const stored = storedFigures(svc)
    const reproduced = plannedFigures(id, svc, entries, window)
    const drift = figureDiff(stored, reproduced)
    if (drift.length > 0) {
      refusals.push(`${id}: stored figures do not reproduce from the stored list — ${drift.join(', ')}`)
      continue
    }

    const drop = new Set(dupes.map((e) => e.id))
    const kept = entries.filter((e) => !drop.has(e.id))
    changes.push({
      id,
      removed: [...drop],
      before: stored,
      after: plannedFigures(id, svc, kept, window),
      keptList: kept,
    })
  }
  return { changes, refusals }
}

/** Apply a plan to the archive document, in place. Separated so the plan is inspectable first. */
export function applyArchivePatch(archive: PatchableArchive, changes: ArchivePatchChange[]): PatchableArchive {
  for (const c of changes) {
    const svc = archive.services?.[c.id]
    if (!svc) continue
    svc.incidentList = c.keptList
    svc.incidents = c.after.incidents
    svc.totalDowntimeMin = c.after.totalDowntimeMin
    svc.longestIncidentMin = c.after.longestIncidentMin
    svc.avgResolutionMin = c.after.avgResolutionMin
    if (c.after.countedIncidents != null) svc.countedIncidents = c.after.countedIncidents
    if (hasMonthScore(svc)) {
      svc.monthlyScore = c.after.monthlyScore
      svc.monthlyGrade = c.after.monthlyGrade
      svc.monthlyScoreConfidence = c.after.monthlyScoreConfidence
      svc.monthlyScoreBreakdown = c.after.monthlyScoreBreakdown
    }
  }
  const followThrough = archiveFollowThrough(archive)
  if (followThrough) archive.degradation!.followThrough = followThrough
  return archive
}

/** #1664 — the provider's own record of one event: what a correction adds. Duration and status are derived. */
export interface ProviderEvent {
  id: string
  title: string
  startedAt: string
  resolvedAt: string
  impact: MonthlyIncidentEntry['impact']
  timeline?: CompactTimelineEntry[]
  /** #2219 — the provider's record carries no duration; refused unless `isZeroLengthResolvedInterval` agrees. */
  zeroLengthRecord?: true
}

/** #1664 — one service's archived rows replaced with the provider's own record of the same event. */
export interface RowReplacement {
  period: string
  service: string
  source: string
  remove: string[]
  add: ProviderEvent[]
  /** #2231 — count the month as it was archived, by the plain row sum, and keep its Score. */
  countedBy?: 'row-sum'
}

export const ROW_REPLACEMENTS: Record<string, RowReplacement> = {
  '2026-09-mistral-out-of-scope': {
    period: '2026-09',
    service: 'mistral',
    source: 'https://status.mistral.ai/incidents/fcc64184-7c9a-45d8-9fb4-e2c862f7e195 read 2026-12-23: Impacted: Vibe only (#2217)',
    remove: ['fcc64184-7c9a-45d8-9fb4-e2c862f7e195'],
    add: [],
  },
  '2026-10-mistral': {
    period: '2026-10',
    service: 'mistral',
    source: 'https://status.mistral.ai/incidents/060f69a5-9a64-484b-8e09-074e33cb5956 read 2026-12-23: Impacted: Agents API, Vibe; "Vibe Code Web sessions were failing between 16:15 and 16:21 UTC". https://status.mistral.ai/incidents/bcf097c1-a8d5-4b91-936d-4824c4c001b7: "unavailable from 2026-10-12 12:48:31 UTC to 2026-10-12 13:01:10 UTC" (#2217)',
    remove: ['bcf097c1-a8d5-4b91-936d-4824c4c001b7'],
    add: [{
      id: '060f69a5-9a64-484b-8e09-074e33cb5956',
      title: 'Vibe Code Web sessions failing',
      startedAt: '2026-10-19T16:15:00.000Z',
      resolvedAt: '2026-10-19T16:21:00.000Z',
      impact: 'minor',
    }, {
      id: 'bcf097c1-a8d5-4b91-936d-4824c4c001b7',
      title: 'Total Unavailability on ML4 GLM5.2 and GLM5.3',
      startedAt: '2026-10-12T12:48:31.000Z',
      resolvedAt: '2026-10-12T13:01:10.000Z',
      impact: 'minor',
    }],
  },
  '2026-09-assemblyai-stated-window': {
    period: '2026-09',
    service: 'assemblyai',
    source: 'https://status.assemblyai.com/incidents/qmqsf2bvtv42.json read 2026-12-23, its one update: "Between 23:30 and 23:37 UTC on September 13, 2026" (#2217)',
    remove: ['qmqsf2bvtv42'],
    add: [{
      id: 'qmqsf2bvtv42',
      title: 'Elevated turnaround times for async transcription',
      startedAt: '2026-09-13T23:30:00.000Z',
      resolvedAt: '2026-09-13T23:37:00.000Z',
      impact: null,
    }],
  },
  '2026-10-elevenlabs-test': {
    period: '2026-10',
    service: 'elevenlabs',
    source: 'https://status.elevenlabs.io/proxy/status.elevenlabs.io/incidents read 2026-12-23: 01M52GCS3NC5PXPV1JHCZSSPH2 is titled "Test" and its one update reads "up" (#2217)',
    remove: ['01M52GCS3NC5PXPV1JHCZSSPH2'],
    add: [],
  },
  '2026-11-assemblyai-stated-window': {
    period: '2026-11',
    service: 'assemblyai',
    source: 'https://status.assemblyai.com/incidents/12vrf6ym227h.json read 2026-12-23, its one update: "From 7:35-8:15am PT" on 2026-11-20 (PST, UTC-8) (#2217)',
    remove: ['12vrf6ym227h'],
    add: [{
      id: '12vrf6ym227h',
      title: 'Increase in errors on new connects for Real-time STT sessions in the US region',
      startedAt: '2026-11-20T15:35:00.000Z',
      resolvedAt: '2026-11-20T16:15:00.000Z',
      impact: 'minor',
    }],
  },
  '2026-11-claude-stated-window': {
    period: '2026-11',
    service: 'claude',
    source: 'https://status.claude.com/incidents/yl30wkjblcm6.json read 2026-12-23, its one update: "from 20:52 PT on November 24 / 04:52 UTC on November 25 to 21:16 PT on November 24 / 05:16 UTC on November 25" (#2217)',
    remove: ['yl30wkjblcm6'],
    add: [{
      id: 'yl30wkjblcm6',
      title: 'Elevated errors for multiple models',
      startedAt: '2026-11-25T04:52:00.000Z',
      resolvedAt: '2026-11-25T05:16:00.000Z',
      impact: null,
    }],
  },
  '2026-11-cerebras-stated-window': {
    period: '2026-11',
    service: 'cerebras',
    source: 'https://status.cerebras.ai/incidents/09117tynqxw2.json read 2026-12-23, its one update: "between 7:23 AM and 7:25 AM UTC on 17th Nov \'26" (#2217)',
    remove: ['09117tynqxw2'],
    add: [{
      id: '09117tynqxw2',
      title: 'Partial Service Disruption',
      startedAt: '2026-11-17T07:23:00.000Z',
      resolvedAt: '2026-11-17T07:25:00.000Z',
      impact: null,
    }],
  },
  '2026-05-copilot-stated-window': {
    period: '2026-05',
    service: 'copilot',
    source: 'https://www.githubstatus.com/api/v2/incidents/ykb44v068g8v.json read 2026-12-28, its one update: "On May 19, 2026, between 05:30 UTC and 14:50 UTC" (#2219)',
    remove: ['ykb44v068g8v'],
    add: [{
      id: 'ykb44v068g8v',
      title: 'Incident with Copilot',
      startedAt: '2026-05-19T05:30:00.000Z',
      resolvedAt: '2026-05-19T14:50:00.000Z',
      impact: null,
    }],
  },
  '2026-07-assemblyai-stated-window': {
    period: '2026-07',
    service: 'assemblyai',
    source: 'https://status.assemblyai.com/api/v2/incidents/sskcwdjjnt9v.json read 2026-12-28, its one update: "on July 7 between 15:00 and 15:10 UTC" (#2219)',
    remove: ['sskcwdjjnt9v'],
    add: [{
      id: 'sskcwdjjnt9v',
      title: 'Degraded streaming session creation for Universal Streaming English in us-west',
      startedAt: '2026-07-07T15:00:00.000Z',
      resolvedAt: '2026-07-07T15:10:00.000Z',
      impact: null,
    }],
  },
  '2026-08-deepgram-stated-windows': {
    period: '2026-08',
    service: 'deepgram',
    source: 'https://status.deepgram.com/api/v2/incidents/{id}.json read 2026-12-28, one update each: kp3y1k6jbzcy, dated 2026-08-24T23:00Z, "Between 23:18 and 23:45 UTC"; ylpqs8187js3, dated 2026-08-25T07:00Z, "Between 07:13 and 09:00 UTC", then "A low rate of residual failures continued until 11:30 UTC", which is not counted (#2219)',
    remove: ['kp3y1k6jbzcy', 'ylpqs8187js3'],
    add: [{
      id: 'kp3y1k6jbzcy',
      title: '[Deepgram API] Elevated Streaming STT Error Rates',
      startedAt: '2026-08-24T23:18:00.000Z',
      resolvedAt: '2026-08-24T23:45:00.000Z',
      impact: null,
    }, {
      id: 'ylpqs8187js3',
      title: '[Deepgram EU API] Flux-Multi STT Outage',
      startedAt: '2026-08-25T07:13:00.000Z',
      resolvedAt: '2026-08-25T09:00:00.000Z',
      impact: null,
    }],
  },
  '2026-06-deepgram-stated-windows': {
    period: '2026-06',
    service: 'deepgram',
    source: 'https://status.deepgram.com/incidents/{id}.json read 2026-12-28, one update each: qg53y7vm34nj, dated 2026-06-18T13:00Z, "between 13:00 - 16:00 UTC"; 2pb9mdjfsqth, dated 2026-06-24T01:00Z, "Incident time: 01:10 - 01:52 UTC" (#2231)',
    countedBy: 'row-sum',
    remove: ['qg53y7vm34nj', '2pb9mdjfsqth'],
    add: [{
      id: 'qg53y7vm34nj',
      title: 'Degraded performance on Nova streaming STT',
      startedAt: '2026-06-18T13:00:00.000Z',
      resolvedAt: '2026-06-18T16:00:00.000Z',
      impact: null,
    }, {
      id: '2pb9mdjfsqth',
      title: 'ISP Network-Related Issue',
      startedAt: '2026-06-24T01:10:00.000Z',
      resolvedAt: '2026-06-24T01:52:00.000Z',
      impact: null,
    }],
  },
  '2026-08-cerebras-stated-window': {
    period: '2026-08',
    service: 'cerebras',
    source: 'https://status.cerebras.ai/api/v2/incidents/sv05qtgc6m9w.json read 2026-12-28, its one update, posted 2026-08-27T12:05Z: "Between 11:00 and 11:15 UTC" (#2219)',
    remove: ['sv05qtgc6m9w'],
    add: [{
      id: 'sv05qtgc6m9w',
      title: 'Resolved',
      startedAt: '2026-08-27T11:00:00.000Z',
      resolvedAt: '2026-08-27T11:15:00.000Z',
      impact: 'minor',
    }],
  },
  '2026-07-cerebras-posted-resolved': {
    period: '2026-07',
    service: 'cerebras',
    source: 'https://status.cerebras.ai/api/v2/incidents/0b1z10b9b7wn.json read 2026-12-28: created_at 14:14:25.906Z, resolved_at 14:14:25.948Z, one update, status resolved: "between 18:20 UTC to 18:45 UTC", later than the post itself (#2219)',
    remove: ['0b1z10b9b7wn'],
    add: [{
      id: '0b1z10b9b7wn',
      title: 'Partial Service Disruption',
      startedAt: '2026-07-29T14:14:25.906Z',
      resolvedAt: '2026-07-29T14:14:25.948Z',
      impact: 'minor',
      timeline: [{ at: '2026-07-29T14:14:25.948Z', stage: 'resolved', text: 'GPT-OSS-120B was having partial service disruption between 18:20 UTC to 18:45 UTC. This is resolved now.' }],
      zeroLengthRecord: true,
    }],
  },
  '2026-09-windsurf-zero-length': {
    period: '2026-09',
    service: 'windsurf',
    source: 'https://status.windsurf.com/incidents/550t8qt2ms4h.json read 2026-12-23: created_at and resolved_at both 2026-09-11T08:00:00.000Z, one update (#2219)',
    remove: ['550t8qt2ms4h'],
    add: [{
      id: '550t8qt2ms4h',
      title: 'GPT 5.6 Sol Partial Degradation',
      startedAt: '2026-09-11T08:00:00.000Z',
      resolvedAt: '2026-09-11T08:00:00.000Z',
      impact: null,
      zeroLengthRecord: true,
    }],
  },
  '2026-10-claude-posted-resolved': {
    period: '2026-10',
    service: 'claude',
    source: 'https://status.claude.com/incidents/vmys9qn874h4.json read 2026-12-23: created_at 21:23:29.603Z, resolved_at 21:23:29.656Z, one update, status resolved, states no window (#2219)',
    remove: ['vmys9qn874h4'],
    add: [{
      id: 'vmys9qn874h4',
      title: 'Issue with spend limits',
      startedAt: '2026-10-07T21:23:29.603Z',
      resolvedAt: '2026-10-07T21:23:29.656Z',
      impact: null,
      timeline: [{ at: '2026-10-07T21:23:29.656Z', stage: 'resolved', text: 'We have identified an issue which resulted in some organizations to be incorrectly paused for having reached their spend limit, resulting in refused requests on the Claude API, Claude.ai, Claude Code, Claude Security, and Claude Cowork. This is now resolved.' }],
      zeroLengthRecord: true,
    }],
  },
  '2026-11-claude-posted-resolved': {
    period: '2026-11',
    service: 'claude',
    source: 'https://status.claude.com/incidents/pgz8r13pk4sm.json read 2026-12-23: created_at 21:47:48.748Z, resolved_at 21:47:48.885Z, one update, status resolved: "for four minutes", no clock time (#2219)',
    remove: ['pgz8r13pk4sm'],
    add: [{
      id: 'pgz8r13pk4sm',
      title: 'Elevated errors on Fable 52 and Mythos 52',
      startedAt: '2026-11-10T21:47:48.748Z',
      resolvedAt: '2026-11-10T21:47:48.885Z',
      impact: null,
      zeroLengthRecord: true,
    }],
  },
  '2026-09-azureopenai': {
    period: '2026-09',
    service: 'azureopenai',
    source: 'https://azure.status.microsoft/en-us/status/history/ — Tracking ID 7QL5-Z50, "Between 10:03 UTC and 15:58 UTC on 29 September 2026", Sweden Central',
    remove: [
      'azure-openai-and-foundry-agent-service-intermittent-request-failures-and-increased-latency',
      'intermittent-request-failures-and-increased-latency-across-azure-openai-azure-ai-foundry-and-cognitive-services',
      'observing-improvements-intermittent-request-failures-and-increased-latency-across-azure-openai-azure-ai-foundry-and-cognitive-services',
    ],
    add: [{
      id: 'azure-7QL5-Z50',
      title: 'Intermittent request failures and increased latency across Azure OpenAI, Azure AI Foundry, and Cognitive Services',
      startedAt: '2026-09-29T10:03:00.000Z',
      resolvedAt: '2026-09-29T15:58:00.000Z',
      impact: 'major',
    }],
  },
  '2026-09-chatgpt': {
    period: '2026-09',
    service: 'chatgpt',
    source: 'https://status.openai.com/incidents/01M3R1T4FCR1337FBBYY9K2RPB — resolved 2026-10-01T23:44:57Z (#1797)',
    remove: ['01M3R1T4FCR1337FBBYY9K2RPB'],
    add: [{
      id: '01M3R1T4FCR1337FBBYY9K2RPB',
      title: 'Elevated errors in ChatGPT Space Pages',
      startedAt: '2026-09-30T02:20:32.108Z',
      resolvedAt: '2026-10-01T23:44:57.067Z',
      impact: 'minor',
    }],
  },
  '2026-11-cursor': {
    period: '2026-11',
    service: 'cursor',
    source: 'https://status.cursor.com/api/v2/incidents.json read 2026-12-02: ps_5cb862f6c27e93ae status resolved, resolved_at 2026-12-01T16:29:05Z (#1797)',
    remove: ['ps_5cb862f6c27e93ae'],
    add: [{
      id: 'ps_5cb862f6c27e93ae',
      title: 'Origin Webhooks and PR Page Impacted',
      startedAt: '2026-11-30T15:12:35.000Z',
      resolvedAt: '2026-12-01T16:29:05.000Z',
      impact: 'minor',
      timeline: [
        { at: '2026-11-30T15:12:35.000Z', stage: 'investigating', text: 'We are investigating a service degradation affecting outgoing webhooks and PRs not getting updated following new commits being pushed to remote branches.' },
        { at: '2026-11-30T15:38:24.000Z', stage: 'monitoring' },
        { at: '2026-12-01T16:29:05.000Z', stage: 'resolved' },
      ],
    }],
  },
  '2026-11-langsmith': {
    period: '2026-11',
    service: 'langsmith',
    source: 'https://global.status.smith.langchain.com/gcp-us/incidents/01M850K8N45Y9A6ZD8GEC76BFC read 2026-12-09: every component_impacts row full_outage, end_at 2026-11-23T20:31:47.848Z; Resolved update 2026-11-23T21:30:52Z (#1797)',
    remove: ['01M850K8N45Y9A6ZD8GEC76BFC'],
    add: [{
      id: '01M850K8N45Y9A6ZD8GEC76BFC',
      title: 'LangSmith experiencing downtime due to Postgres saturation',
      startedAt: '2026-11-23T20:12:13.347Z',
      resolvedAt: '2026-11-23T20:31:47.848Z',
      impact: 'critical',
      timeline: [
        { at: '2026-11-23T21:30:52.000Z', stage: 'resolved' },
      ],
    }],
  },
  '2026-11-xai': {
    period: '2026-11',
    service: 'xai',
    source: 'https://status.x.ai/feed.xml read 2026-12-05: guid ps_665a368941fa8b5a "[Grok API: Chat (Global, api.x.ai)] API Document Search Outage", Status RESOLVED, Resolved 2026-11-27T18:21:22Z; dropped by the xai filter until #2116 (#2117)',
    remove: [],
    add: [{
      id: 'xai-evt:1jcu6l5',
      title: '[Grok API: Chat (Global, api.x.ai)] API Document Search Outage',
      startedAt: '2026-11-27T04:26:05.000Z',
      resolvedAt: '2026-11-27T18:21:22.000Z',
      impact: 'major',
      timeline: [
        { at: '2026-11-27T04:26:05.000Z', stage: 'investigating', text: 'API document search (/v1/documents/search) is currently down and returning errors. We are actively investigating and will share an update as soon as we have more information.' },
        { at: '2026-11-27T05:47:13.000Z', stage: 'investigating' },
        { at: '2026-11-27T16:31:07.000Z', stage: 'investigating' },
        { at: '2026-11-27T17:19:00.000Z', stage: 'monitoring' },
        { at: '2026-11-27T18:21:22.000Z', stage: 'resolved' },
      ],
    }],
  },
  '2026-09-fal': {
    period: '2026-09',
    service: 'fal',
    source: 'https://status.fal.ai — notices cmtn4hy2u0d4r1mqj4tgiir1w and cmumesz6f02sk0wmobbyr9i01, dropped by the parser until #1830',
    remove: [],
    add: [{
      id: 'cmtn4hy2u0d4r1mqj4tgiir1w',
      title: 'fal.run is unreachable for synchronous requests',
      startedAt: '2026-09-04T13:58:00.000Z',
      resolvedAt: '2026-09-04T14:28:00.000Z',
      impact: 'major',
    }, {
      id: 'cmumesz6f02sk0wmobbyr9i01',
      title: 'Investigating slowness and reduced traffic',
      startedAt: '2026-09-29T08:23:20.404Z',
      resolvedAt: '2026-09-29T08:41:50.684Z',
      impact: 'minor',
    }],
  },
  '2026-08-openai': {
    period: '2026-08',
    service: 'openai',
    source: 'https://status.openai.com/incidents/01M1CYZDD84XD0H56XNEV2PT98 — resolved 2026-09-01T19:05:46Z (#1797)',
    remove: ['01M1CYZDD84XD0H56XNEV2PT98'],
    add: [{
      id: '01M1CYZDD84XD0H56XNEV2PT98',
      title: 'Elevated latency in the Responses API',
      startedAt: '2026-08-31T22:27:56.967Z',
      resolvedAt: '2026-09-01T19:05:46.393Z',
      impact: 'minor',
    }],
  },
  '2026-09-mistral-duplicates': {
    period: '2026-09',
    service: 'mistral',
    source: 'https://status.mistral.ai/incidents/{id} read in a browser on 2026-11-09 — the provider serves none of these ids; each has a served twin (same title, overlapping times) (#1937)',
    remove: [
      'a0f7135c-4b1e-451c-a6bd-14b4ec72b3c1',
      '80a6b0ff-c56a-43ac-ad0e-dc9390eb9e54',
      '29e6393b-76ff-4a67-aa2c-49e0836d5447',
      'a4532d96-3ee5-4ce8-9820-a263efab951b',
      'e987cf71-4736-421a-b0bd-148d46f92d98',
      'f9d26cb7-11a5-49be-8baa-7a20da7aaa7c',
      'fd3ff31a-6986-4c8f-b0b2-508b0f49cb26',
      'e1494538-38fd-49be-8655-138b5a0fda05',
      '45c88dc1-c248-4313-b23b-97656b573b74',
      '0ef54c57-d861-4f60-81cd-b27cebabf7b4',
      '4224a6a6-4a22-4a3e-86b8-33583c65a942',
      '581ab454-42e9-476f-b5aa-67a28377dcc3',
      '1874121f-9929-41a6-a6a5-44af41115d42',
      'bac9427a-c64a-447d-8fae-de4b53bc1283',
      'f0151c87-169e-4bbc-bf18-9020b1ceb07e',
      'b822d6a1-968f-45b3-9686-5e5f3fc8646b',
      '42d40d86-1afb-43ab-a24b-09658eae5953',
      'f4a10a95-ae80-467f-bb10-ca9aa98652ae',
      '04dbc8d6-bbd3-44fc-b236-371e1edeb00e',
      '395324c5-09d0-4f54-b0b3-b90fcfd7b529',
      'f6c48e28-38e2-464c-8669-024534972135',
      'd0eca2ab-09b1-422c-95b9-d0307d90a6c6',
      '7316f046-2ad5-442b-8c90-2bbc000201e1',
      '01e4e59d-33cb-4b0d-b3e1-a30be943dd6c',
      '08959438-23b5-4715-8ab7-c65b2e663e7b',
      'f8f6252f-0feb-4139-8ba8-f660ce8e59f8',
      '27d5ca10-a159-43c4-bc48-5fc73ccb85f4',
      '8041e0d6-40c9-4e73-9d13-aa725e19b52b',
      '5e6cdda0-0807-48d0-ada2-9acd2655e39f',
    ],
    add: [],
  },
  '2026-09-perplexity-duplicates': {
    period: '2026-09',
    service: 'perplexity',
    source: 'https://status.perplexity.com/incidents/{id} serves 01M1Z156F1RJBNJ6JWZ8KHRS43 and 01M1Z156VYPETMR4QRNMQMF3AM; neither id below is served, and each has a served twin with the same title or the same resolvedAt (#1937)',
    remove: [
      'cmtlzck6l02ny0wo50uicmt68',
      'cmtnypntq056g13qw1u9uixby',
    ],
    add: [],
  },
  '2026-10-elevenlabs-reissued': {
    period: '2026-10',
    service: 'elevenlabs',
    source: 'https://status.elevenlabs.io/proxy/status.elevenlabs.io/incidents lists each of these events under a 01M5FR… id minted 2026-10-21; the ids below are not in that list (#1937)',
    remove: [
      '01M487JY3TE2QWKZRWB4W9ACVJ',
      '01M48C36FW1EZ6FFQYEXJKMT2Y',
      '01M4DB5S42EQR46XED1FGEZAG4',
      '01M4E1HC38AYN544QVC704X0FS',
      '01M4E4CWPTSJZ9QH0J35V2Q0W6',
      '01M4RYERPK4YKY04WE4A2AZ8KW',
      '01M4SSZATF0RG1536979BS4R63',
      '01M4T91CTNSTQ93Q2Q31VQDBWH',
    ],
    add: [],
  },
  '2026-10-langsmith-duplicates': {
    period: '2026-10',
    service: 'langsmith',
    source: 'https://global.status.smith.langchain.com/gcp-us/incidents/{id} serves 01M4DFKCK22TD3N84814NSJJ9W for the 2026-10-08 LLM Gateway interruption; the two ids below are not served (#1937)',
    remove: [
      '01M4DBWHC70F69E9T1TJ6QCWDX',
      '01M4DCY41T6Y2Q4V9XEERXMX67',
    ],
    add: [],
  },
  '2026-07-langsmith-duplicates': {
    period: '2026-07',
    service: 'langsmith',
    source: 'https://global.status.smith.langchain.com/gcp-us/incidents/{id} serves 01KXKGA4RTCXFYEN8GW6K569VJ (Elevated Errors in Fleet) and 01KXKGA8JHKV6AH3FAA9SYBWDT (Ingestion is delayed); the two ids below return the generic page a made-up id returns (#1937)',
    remove: [
      '01KX23AZC62RE7TRMYA4PV48V9',
      '01KXC3QFPZEJAFQ4TJGC94RNRD',
    ],
    add: [],
  },
  '2026-07-openrouter-retraction': {
    period: '2026-07',
    service: 'openrouter',
    source: 'status.openrouter.ai rNB9qLkp-dOw "Erroneous outage status", quoted in #1154 on 2026-07-24: "We briefly reported a major service outage on our Chat (/api/v1/chat/completions) and other inference endpoints. This was in error." A retraction notice, not an incident (#2087)',
    remove: ['rNB9qLkp-dOw'],
    add: [],
  },
  '2026-10-deepgram-moved': {
    period: '2026-10',
    service: 'deepgram',
    source: 'https://status.deepgram.com/incidents/thyrbpkl5z0f.json read 2026-11-19: created_at 2026-09-30T19:29:08Z, so the row belongs to 2026-09 (#2042)',
    remove: ['thyrbpkl5z0f'],
    add: [],
  },
  '2026-09-deepgram-moved': {
    period: '2026-09',
    service: 'deepgram',
    source: 'https://status.deepgram.com/incidents/thyrbpkl5z0f.json read 2026-11-19: created_at / resolved_at (#2042)',
    remove: [],
    add: [{
      id: 'thyrbpkl5z0f',
      title: 'Elevated API errors',
      startedAt: '2026-09-30T19:29:08.000Z',
      resolvedAt: '2026-09-30T19:39:04.000Z',
      impact: 'minor',
    }],
  },
  '2026-10-openai-impact-start': {
    period: '2026-10',
    service: 'openai',
    source: 'https://status.openai.com status-page component_impacts read 2026-11-19: each impact window opens before the post the archived start came from (#2044)',
    remove: ['01M48Y8E81QAFF9XKVGE118E6X'],
    add: [{
      id: '01M48Y8E81QAFF9XKVGE118E6X',
      title: 'Errors processing large PDFs in the Responses API',
      startedAt: '2026-10-06T05:00:00.000Z',
      resolvedAt: '2026-10-06T17:50:00.000Z',
      impact: 'minor',
    }],
  },
  '2026-10-chatgpt-impact-start': {
    period: '2026-10',
    service: 'chatgpt',
    source: 'https://status.openai.com status-page component_impacts read 2026-11-19: each impact window opens before the post the archived start came from (#2044)',
    remove: ['01M506BA4XRSWH7THR53HQGN3Z'],
    add: [{
      id: '01M506BA4XRSWH7THR53HQGN3Z',
      title: 'Widespread feature degradation',
      startedAt: '2026-10-15T14:30:00.000Z',
      resolvedAt: '2026-10-15T18:56:00.000Z',
      impact: 'major',
    }],
  },
  '2026-10-langfuse-impact-start': {
    period: '2026-10',
    service: 'langfuse',
    source: 'https://status.langfuse.com status-page component_impacts read 2026-11-19: each impact window opens before the post the archived start came from (#2044)',
    remove: ['01M5D0AE6TJDT4W664FE4AABET', '01M5EPTJX79TDVMB07KQV902HH', '01M59SQX711PHWS3C697ZQN8NH'],
    add: [{
      id: '01M5D0AE6TJDT4W664FE4AABET',
      title: 'Degraded data serving in EU',
      startedAt: '2026-10-20T15:20:00.000Z',
      resolvedAt: '2026-10-20T16:20:00.000Z',
      impact: 'minor',
    }, {
      id: '01M5EPTJX79TDVMB07KQV902HH',
      title: 'Slow trace data retirival across API and UI in EU',
      startedAt: '2026-10-21T07:15:00.000Z',
      resolvedAt: '2026-10-21T08:45:40.000Z',
      impact: 'minor',
    }, {
      id: '01M59SQX711PHWS3C697ZQN8NH',
      title: 'Degraded public API performance',
      startedAt: '2026-10-19T09:31:38.842Z',
      resolvedAt: '2026-10-19T10:46:14.000Z',
      impact: 'minor',
    }],
  },
  '2026-10-groq-impact-start': {
    period: '2026-10',
    service: 'groq',
    source: 'https://groqstatus.com status-page component_impacts read 2026-11-19: each impact window opens before the post the archived start came from (#2044)',
    remove: ['01M4Q2YY67TVYM451RE835DJAK'],
    add: [{
      id: '01M4Q2YY67TVYM451RE835DJAK',
      title: 'GroqCloud Console Errors Affecting Multiple Regions',
      startedAt: '2026-10-12T03:17:00.000Z',
      resolvedAt: '2026-10-12T04:00:32.000Z',
      impact: 'minor',
    }],
  },
}

const isCanonicalUtc = (s: string) => {
  const t = Date.parse(s)
  return Number.isFinite(t) && new Date(t).toISOString() === s
}

/**
 * Plan a row replacement. Pure, and behind the same reproduction gate as `planArchivePatch`: the
 * service's stored figures must come back identical from its stored list, or it is refused unless
 * `acceptDrift` names the service, which a row-sum correction ignores. Every id in `remove` must be present, and no resulting id may repeat. An added event must be canonical UTC, end
 * after it starts, and start inside the month.
 */
export function planRowReplacement(
  archive: PatchableArchive,
  window: { startISO: string; endISO: string },
  spec: RowReplacement,
  acceptDrift: ReadonlySet<string> = new Set(),
): { changes: ArchivePatchChange[]; refusals: string[] } {
  const refuse = (why: string) => ({ changes: [], refusals: [`${spec.service}: ${why}`] })
  for (const id of acceptDrift) {
    if (id !== spec.service) return refuse(`--accept-drift names ${id}, which this correction does not touch`)
  }
  const lo = Date.parse(window.startISO)
  const hi = Date.parse(window.endISO)
  for (const e of spec.add) {
    if (!isCanonicalUtc(e.startedAt) || !isCanonicalUtc(e.resolvedAt)) return refuse(`${e.id} timestamps are not canonical UTC`)
    const start = Date.parse(e.startedAt)
    if (!e.zeroLengthRecord && Date.parse(e.resolvedAt) <= start) return refuse(`${e.id} does not end after it starts`)
    if (start < lo || start >= hi) return refuse(`${e.id} starts outside ${window.startISO.slice(0, 7)}`)
  }

  const svc = archive.services?.[spec.service]
  const list = svc?.incidentList ?? (svc?.incidents === 0 ? [] : undefined)
  if (!svc || !Array.isArray(list)) return refuse('no incident list in the archive')
  const entries = list as MonthlyIncidentEntry[]

  const present = new Set(entries.map((e) => e.id))
  const missing = spec.remove.filter((id) => !present.has(id))
  if (missing.length) return refuse(`rows to remove are not in the archive — ${missing.join(', ')}`)

  if (spec.countedBy === 'row-sum') {
    if ('countedIncidents' in svc) return refuse('a row-sum correction needs a service archived without countedIncidents')
    const scored = [...entries.filter((e) => spec.remove.includes(e.id)), ...spec.add].find((e) => e.impact != null)
    if (scored) return refuse(`${scored.id} has an impact level, so a row-sum correction would leave a stale Score`)
  }
  const figures = (rows: MonthlyIncidentEntry[]) =>
    spec.countedBy === 'row-sum' ? rowSumFigures(svc, rows) : plannedFigures(spec.service, svc, rows, window)
  const drift = figureDiff(storedFigures(svc), figures(entries))
  const accepted = spec.countedBy !== 'row-sum' && acceptDrift.has(spec.service)
  if (drift.length && !accepted) return refuse(`stored figures do not reproduce from the stored list — ${drift.join(', ')}`)
  if (!drift.length && accepted) return refuse('named to accept drift, but its stored figures reproduce')

  const drop = new Set(spec.remove)
  const next = entries.filter((e) => !drop.has(e.id))
  for (const e of spec.add) {
    if (next.some((k) => k.id === e.id)) return refuse(`added id collides with another row — ${e.id}`)
    const timeline = mergeCompactTimelines(entries.find((k) => k.id === e.id)?.timeline, e.timeline ?? [])
    if (e.zeroLengthRecord && !isZeroLengthResolvedInterval({ ...e, timeline })) return refuse(`${e.id} is not a zero-length record`)
    next.push({
      ...e,
      durationMin: e.zeroLengthRecord ? 0 : parseDurationMin(formatDuration(new Date(e.startedAt), new Date(e.resolvedAt))),
      finalStatus: 'resolved',
      ...(timeline.length ? { timeline } : {}),
      ...(e.zeroLengthRecord ? { startUnknown: true } : {}),
    })
  }
  return {
    changes: [{
      id: spec.service,
      removed: [...drop],
      before: storedFigures(svc),
      after: figures(next),
      keptList: next,
      ...(drift.length ? { acceptedDrift: drift } : {}),
    }],
    refusals: [],
  }
}

/**
 * #1735 — drop every stored row the current suppression list hides, behind the same reproduction gate as
 * `planArchivePatch`. Only services that lose a row change; every other byte of the archive is kept.
 */
export function planSuppressionPatch(
  archive: PatchableArchive,
  window: { startISO: string; endISO: string },
  suppressions: SuppressionEntry[],
  acceptDrift: ReadonlySet<string> = new Set(),
): { changes: ArchivePatchChange[]; refusals: string[] } {
  const changes: ArchivePatchChange[] = []
  const refusals: string[] = []
  const usedAccept = new Set<string>()
  for (const [id, svc] of Object.entries(archive.services ?? {})) {
    const list = svc.incidentList
    if (!Array.isArray(list) || list.length === 0) continue
    const entries = list as MonthlyIncidentEntry[]
    const drop = new Set(entries.filter((e) => isSuppressedByIdTitle(e.id, e.title, id, suppressions)).map((e) => e.id))
    if (drop.size === 0) continue

    const stored = storedFigures(svc)
    const drift = figureDiff(stored, plannedFigures(id, svc, entries, window))
    if (drift.length > 0 && !acceptDrift.has(id)) {
      refusals.push(`${id}: stored figures do not reproduce from the stored list — ${drift.join(', ')}`)
      continue
    }
    const kept = entries.filter((e) => !drop.has(e.id))
    const change: ArchivePatchChange = { id, removed: [...drop], before: stored, after: plannedFigures(id, svc, kept, window), keptList: kept }
    if (drift.length > 0) {
      change.acceptedDrift = drift
      usedAccept.add(id)
    }
    changes.push(change)
  }
  for (const id of acceptDrift) {
    if (!usedAccept.has(id)) refusals.push(`${id}: named to accept drift, but it has no suppressed row with non-reproducing figures`)
  }
  return { changes, refusals }
}

/** #1793 — the only figures `planRecompute` may move: the ones a later counting rule changed. */
const RECOMPUTABLE_FIGURES: readonly (keyof ArchiveServiceFigures)[] = ['avgResolutionMin', 'countedIncidents']

/**
 * #1793 — recompute named services' figures from their unchanged stored list. Refused when a named
 * service has nothing to recompute, or when anything outside `RECOMPUTABLE_FIGURES` would move. The
 * stored `monthlyScoreBreakdown` is carried through as it is.
 */
export function planRecompute(
  archive: PatchableArchive,
  window: { startISO: string; endISO: string },
  ids: readonly string[],
): { changes: ArchivePatchChange[]; refusals: string[] } {
  const changes: ArchivePatchChange[] = []
  const refusals: string[] = []
  for (const id of ids) {
    const svc = archive.services?.[id]
    const list = svc?.incidentList
    if (!svc || !Array.isArray(list) || list.length === 0) {
      refusals.push(`${id}: no incident list in the archive`)
      continue
    }
    const entries = list as MonthlyIncidentEntry[]
    if (svc.incidents !== entries.length) {
      refusals.push(`${id}: incidentList ${entries.length} != incidents ${String(svc.incidents)} — the stored figures did not come from this list`)
      continue
    }
    const before = storedFigures(svc)
    const after = { ...plannedFigures(id, svc, entries, window), monthlyScoreBreakdown: svc.monthlyScoreBreakdown as PatchedFigures['monthlyScoreBreakdown'] }
    const moved = (Object.keys(before) as (keyof ArchiveServiceFigures)[]).filter((k) => before[k] !== after[k])
    if (moved.length === 0) {
      refusals.push(`${id}: stored figures already reproduce — nothing to recompute`)
      continue
    }
    const outside = moved.filter((k) => !RECOMPUTABLE_FIGURES.includes(k))
    if (outside.length > 0) {
      refusals.push(`${id}: recomputing would also move ${figureDiff(before, after).filter((d) => outside.some((k) => d.startsWith(`${k} `))).join(', ')}`)
      continue
    }
    changes.push({ id, removed: [], before, after, keptList: entries })
  }
  return { changes, refusals }
}

/**
 * aiwatch-reports#161 — each service's `totalDowntimeMin` and `avgResolutionMin` recounted from its stored
 * `incidentList` with today's `aggregateIncidentDurations` and today's suppression list, so a report can
 * compare a month archived before #1505 with one archived after it. null where the list is shorter than
 * the month's incident count: the stored figures then came from the accumulator's pre-summed total, which
 * cannot be recounted.
 */
export function recountDowntime(
  archive: PatchableArchive,
  suppressions: SuppressionEntry[],
): Record<string, { downtime: number | null; mttr: number | null }> {
  const out: Record<string, { downtime: number | null; mttr: number | null }> = {}
  for (const [id, svc] of Object.entries(archive.services ?? {})) {
    const list = Array.isArray(svc.incidentList) ? (svc.incidentList as MonthlyIncidentEntry[]) : []
    const count = typeof svc.incidents === 'number' ? svc.incidents : 0
    if (list.length < count) {
      out[id] = { downtime: null, mttr: null }
      continue
    }
    const kept = list.filter((e) => !isSuppressedByIdTitle(e.id, e.title ?? '', id, suppressions))
    const agg = aggregateIncidentDurations(kept, kept.length, 0, 0)
    out[id] = { downtime: agg.totalMin, mttr: averageResolutionMin(agg.countedTotalMin, agg.countedCount ?? 0) }
  }
  return out
}

/** #1805 — security alerts removed from a stored month because they were first published long before
 *  the month detected them (a re-modified record read as new). `publishedAt` is the advisory's own date. */
export interface SecurityRemoval {
  period: string
  source: string
  remove: Array<{ url: string; publishedAt: string }>
}

export const SECURITY_REMOVALS: Record<string, SecurityRemoval> = {
  '2026-09-republished': {
    period: '2026-09',
    source: 'osv.dev `database_specific.github_reviewed_at` (else `published`), or NVD `published` where OSV has no record — read 2026-10-27 (#1805)',
    remove: [
      { url: 'https://nvd.nist.gov/vuln/detail/CVE-2026-9856', publishedAt: '2026-08-02T15:10:53.809Z' },
      { url: 'https://github.com/anthropics/anthropic-sdk-python/security/advisories/GHSA-q5f5-3gjm-7mfm', publishedAt: '2026-04-01T21:15:30Z' },
      { url: 'https://github.com/anthropics/anthropic-sdk-python/security/advisories/GHSA-w828-4qhx-vxx3', publishedAt: '2026-04-01T21:17:34Z' },
      { url: 'https://github.com/langchain-ai/langsmith-sdk/security/advisories/GHSA-3644-q5cj-c5c7', publishedAt: '2026-05-13T15:29:30Z' },
      { url: 'https://github.com/langchain-ai/langchain/security/advisories/GHSA-gr75-jv2w-4656', publishedAt: '2026-06-16T15:03:14Z' },
      { url: 'https://nvd.nist.gov/vuln/detail/CVE-2025-6984', publishedAt: '2025-09-04T10:42:33.990Z' },
      { url: 'https://github.com/langchain-ai/langchain/security/advisories/GHSA-2g6r-c272-w58r', publishedAt: '2026-02-11T14:23:13Z' },
      { url: 'https://github.com/langchain-ai/langchain/security/advisories/GHSA-6qv9-48xg-fc7f', publishedAt: '2025-11-20T17:42:12Z' },
      { url: 'https://github.com/langchain-ai/langchain/security/advisories/GHSA-926x-3r5x-gfhw', publishedAt: '2026-04-08T21:51:32Z' },
      { url: 'https://github.com/langchain-ai/langchain/security/advisories/GHSA-c67j-w6g6-q2cm', publishedAt: '2025-12-23T18:46:13Z' },
      { url: 'https://github.com/langchain-ai/langchain/security/advisories/GHSA-pjwx-r37v-7724', publishedAt: '2026-05-08T23:07:32Z' },
      { url: 'https://github.com/langchain-ai/langchain/security/advisories/GHSA-qh6h-p6c9-ff54', publishedAt: '2026-03-27T19:45:00Z' },
      { url: 'https://nvd.nist.gov/vuln/detail/CVE-2026-4372', publishedAt: '2026-05-24T13:40:40.995Z' },
      { url: 'https://nvd.nist.gov/vuln/detail/CVE-2025-3933', publishedAt: '2025-07-11T09:22:27.103Z' },
      { url: 'https://nvd.nist.gov/vuln/detail/CVE-2025-6921', publishedAt: '2025-09-23T13:56:15.636Z' },
      { url: 'https://nvd.nist.gov/vuln/detail/CVE-2025-6638', publishedAt: '2025-09-12T10:46:07.934Z' },
      { url: 'https://nvd.nist.gov/vuln/detail/CVE-2026-1839', publishedAt: '2026-04-07T05:22:00.959Z' },
      { url: 'https://nvd.nist.gov/vuln/detail/CVE-2025-5197', publishedAt: '2025-08-06T11:53:37.232Z' },
      { url: 'https://nvd.nist.gov/vuln/detail/CVE-2026-5241', publishedAt: '2026-06-03T12:33:10.227Z' },
      { url: 'https://nvd.nist.gov/vuln/detail/CVE-2024-11394', publishedAt: '2024-11-22T21:23:49.302Z' },
      { url: 'https://nvd.nist.gov/vuln/detail/CVE-2025-3777', publishedAt: '2025-07-07T09:55:38.190Z' },
      { url: 'https://nvd.nist.gov/vuln/detail/CVE-2024-11392', publishedAt: '2024-11-22T21:23:27.024Z' },
      { url: 'https://nvd.nist.gov/vuln/detail/CVE-2025-6051', publishedAt: '2025-09-14T17:03:02.953Z' },
      { url: 'https://nvd.nist.gov/vuln/detail/CVE-2024-11393', publishedAt: '2024-11-22T21:23:38.476Z' },
    ],
  },
}

const canonicalJson = (v: unknown): string =>
  Array.isArray(v) ? `[${v.map(canonicalJson).join(',')}]`
    : v && typeof v === 'object'
      ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson((v as Record<string, unknown>)[k])}`).join(',')}}`
      : JSON.stringify(v)

const withoutTimelines = (s: MonthlySecuritySummary) =>
  ({ ...s, topFindings: s.topFindings.map(({ timeline: _t, ...f }) => f) })

/**
 * Plan a stored month's `security` section with `spec.remove` taken out. Pure. The stored section must
 * come back identical (timelines aside) from the stored `security:monthly` entries through the builder's
 * own gate and summary, or the run is refused; every listed url must be present, and every entry it
 * matches must have been detected more than `STALE_PUBLICATION_MS` after `publishedAt`. Timelines on the
 * remaining top findings are carried over from the stored section.
 */
export function planSecurityPatch(
  stored: MonthlySecuritySummary | null | undefined,
  accumulated: unknown,
  spec: SecurityRemoval,
): { security: MonthlySecuritySummary | null; refusals: string[] } {
  const refuse = (why: string) => ({ security: null, refusals: [`security: ${why}`] })
  if (!stored) return refuse('the archive has no security section')
  if (!Array.isArray(accumulated)) return refuse('security:monthly is not an array')
  const verified = (accumulated as MonthlySecurityEntry[]).filter(isPubliclyVerifiedAlert)
  const reproduced = withoutTimelines(summarizeSecurityAlerts(verified))
  if (stored.byServiceSource === undefined) delete reproduced.byServiceSource
  if (canonicalJson(reproduced) !== canonicalJson(withoutTimelines(stored))) {
    return refuse('the stored section does not reproduce from security:monthly')
  }
  const drop = new Set<string>()
  for (const r of spec.remove) {
    const published = Date.parse(r.publishedAt)
    const matched = verified.filter((e) => e.url === r.url)
    if (matched.length === 0) return refuse(`${r.url} is not in the month`)
    if (!Number.isFinite(published)) return refuse(`${r.url} has no parseable publishedAt`)
    for (const e of matched) {
      if (!(Date.parse(e.detectedAt) - published > STALE_PUBLICATION_MS)) {
        return refuse(`${r.url} was detected ${e.detectedAt}, within ${STALE_PUBLICATION_MS / 86400000} days of ${r.publishedAt}`)
      }
    }
    drop.add(r.url)
  }
  const kept = verified.filter((e) => !drop.has(e.url))
  if (kept.length === 0) return { security: null, refusals: [] }
  const timelines = new Map(stored.topFindings.filter((f) => f.timeline).map((f) => [f.url, f.timeline]))
  const after = summarizeSecurityAlerts(kept)
  return {
    security: { ...after, topFindings: after.topFindings.map((f) => (timelines.has(f.url) ? { ...f, timeline: timelines.get(f.url) } : f)) },
    refusals: [],
  }
}

/**
 * #2140 — the updates of each saved incident.io detail page, keyed by the incident id in its file name.
 * A page whose name carries no single id, or that does not hold that incident's updates, is refused.
 */
export function timelinesFromDetailPages(pages: { name: string; html: string }[]): { timelines: Record<string, TimelineEntry[]>; refusals: string[] } {
  const timelines: Record<string, TimelineEntry[]> = {}
  const refusals: string[] = []
  for (const { name, html } of pages) {
    const ids = name.match(/(?<![0-9A-Z])[0-9A-HJKMNP-TV-Z]{26}(?![0-9A-Z])/g) ?? []
    if (ids.length !== 1) { refusals.push(`${name}: the file name carries ${ids.length} incident ids, not 1`); continue }
    const id = ids[0]
    if (timelines[id]) { refusals.push(`${name}: a second page for ${id}`); continue }
    const updates = parseIncidentIoDetailUpdates(html, id)
    if (!updates) { refusals.push(`${name}: the page does not hold incident ${id}`); continue }
    timelines[id] = updates
  }
  return { timelines, refusals }
}

/**
 * #2140 — write the compact `timeline` of stored rows that were archived without one, built by the
 * accumulator's own `compactTimeline`, on a copy of the archive. Refuses the run if a row is missing,
 * derived or already has a timeline.
 */
export function planTimelineBackfill(
  archive: PatchableArchive,
  service: string,
  timelines: Record<string, TimelineEntry[]>,
): { archive: PatchableArchive | null; filled: { id: string; entries: number }[]; refusals: string[] } {
  const refusals: string[] = []
  const list = archive.services?.[service]?.incidentList
  const ids = Object.keys(timelines)
  if (!Array.isArray(list)) return { archive: null, filled: [], refusals: [`${service}: no incident list in the archive`] }
  if (ids.length === 0) return { archive: null, filled: [], refusals: [`${service}: no timelines to write`] }
  const next = structuredClone(archive)
  const rows = next.services![service].incidentList as MonthlyIncidentEntry[]
  const filled: { id: string; entries: number }[] = []
  for (const id of ids) {
    const row = rows.find((r) => r.id === id)
    if (!row) { refusals.push(`${service}: ${id} is not in the archive`); continue }
    if (row.timeline?.length) { refusals.push(`${service}: ${id} already has a timeline`); continue }
    const timeline = compactTimeline({ timeline: timelines[id], derived: row.derived })
    if (!timeline) { refusals.push(`${service}: ${id} yields no timeline`); continue }
    row.timeline = timeline
    filled.push({ id, entries: timeline.length })
  }
  if (refusals.length) return { archive: null, filled: [], refusals }
  return { archive: next, filled, refusals: [] }
}
