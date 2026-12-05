import { describe, it, expect } from 'vitest'
import { XAI_REGION_RE, xaiRegionOf, xaiNamedRegionOf, xaiEventKey, collapseXaiRegionalIncidents, mergeXaiRegionalIncidents, xaiGrokSurfaceOf, xaiGrokEventKey, mergeXaiGrokSurfaceIncidents, xaiCrossEventKey } from '../xai-regions'
import { filterIncidents, SERVICES } from '../services'
import type { Incident } from '../types'

const XAI_CONFIG = SERVICES.find(s => s.id === 'xai')!

// `collapseXaiRegionalIncidents` reads `startedAt` since #1349 (same grouping rule as the source
// merge), so these fixtures carry one. A shared instant is the "same event across regions" case these
// tests are about; the recurrence case has its own test below.
const inc = (id: string, title: string, startedAt = '2026-07-08T00:00:00.000Z') => ({ id, title, startedAt })

// Full-Incident builder for the #940 source-merge tests.
const fullInc = (over: Partial<Incident> & { id: string; title: string }): Incident => ({
  status: 'investigating',
  impact: 'minor',
  startedAt: '2026-07-08T00:00:00.000Z',
  resolvedAt: null,
  duration: null,
  timeline: [],
  ...over,
})

describe('xai-regions (#686/#703)', () => {
  describe('xaiRegionOf', () => {
    it('extracts the region label from a tagged title', () => {
      expect(xaiRegionOf('[API (us-east-1.api.x.ai)] Increased Error rate')).toBe('us-east-1')
      expect(xaiRegionOf('[API (eu-west-1.api.x.ai)] Increased Error rate')).toBe('eu-west-1')
    })
    it('#1634 — extracts the label from the 2026-10 `[<Region> (<host>)]` shape', () => {
      expect(xaiRegionOf('[Global (api.x.ai)] Models outage')).toBe('Global')
      expect(xaiRegionOf('[US (us.api.x.ai)] Models outage')).toBe('US')
      expect(xaiRegionOf('[Voice] Enterprise Voice Degraded')).toBeNull()
      expect(xaiRegionOf('[grok.com] Models outage')).toBeNull()
    })
    it('returns null for a non-region-tagged title', () => {
      expect(xaiRegionOf('Whole-service degradation')).toBeNull()
      expect(xaiRegionOf('[API Console] Console not loading')).toBeNull() // not the region shape
    })
  })

  describe('xaiEventKey', () => {
    it('strips the region prefix so same-event-different-region collapses to one key', () => {
      const a = xaiEventKey('[API (us-east-1.api.x.ai)] Increased Error rate on Image Generation Endpoint')
      const b = xaiEventKey('[API (eu-west-1.api.x.ai)] Increased Error rate on Image Generation Endpoint')
      expect(a).toBe('Increased Error rate on Image Generation Endpoint')
      expect(a).toBe(b)
    })
    it('returns the title unchanged when not region-tagged (never collapses)', () => {
      expect(xaiEventKey('Whole-service degradation')).toBe('Whole-service degradation')
    })
  })

  describe('collapseXaiRegionalIncidents', () => {
    it('collapses the same event across two regions to ONE (first kept) + annotates the title with all regions', () => {
      const out = collapseXaiRegionalIncidents([
        inc('us1', '[API (us-east-1.api.x.ai)] Increased Error rate on Image Generation Endpoint'),
        inc('eu1', '[API (eu-west-1.api.x.ai)] Increased Error rate on Image Generation Endpoint'),
      ])
      expect(out.map((i) => i.id)).toEqual(['us1']) // eu1 dropped (same stripped event)
      // the surviving incident's title names BOTH regions so the AI analysis covers both (#703)
      expect(out[0].title).toBe('Increased Error rate on Image Generation Endpoint (regions: us-east-1, eu-west-1)')
    })

    it('keeps DISTINCT events separate even when both span two regions (each title region-annotated)', () => {
      const out = collapseXaiRegionalIncidents([
        inc('a-us', '[API (us-east-1.api.x.ai)] Increased Error rate on Image Generation Endpoint'),
        inc('a-eu', '[API (eu-west-1.api.x.ai)] Increased Error rate on Image Generation Endpoint'),
        inc('b-us', '[API (us-east-1.api.x.ai)] grok-code-fast-1 unavailable'),
        inc('b-eu', '[API (eu-west-1.api.x.ai)] grok-code-fast-1 unavailable'),
      ])
      expect(out.map((i) => i.id)).toEqual(['a-us', 'b-us']) // one per distinct event
      expect(out[0].title).toBe('Increased Error rate on Image Generation Endpoint (regions: us-east-1, eu-west-1)')
      expect(out[1].title).toBe('grok-code-fast-1 unavailable (regions: us-east-1, eu-west-1)')
    })

    it('a SINGLE-region event keeps its original title (no annotation)', () => {
      const out = collapseXaiRegionalIncidents([
        inc('us1', '[API (us-east-1.api.x.ai)] Increased Error rate on Image Generation Endpoint'),
      ])
      expect(out.map((i) => i.id)).toEqual(['us1'])
      expect(out[0].title).toBe('[API (us-east-1.api.x.ai)] Increased Error rate on Image Generation Endpoint')
    })

    it('passes non-region-tagged incidents through untouched (no collapse)', () => {
      const out = collapseXaiRegionalIncidents([
        inc('x', 'Whole-service degradation'),
        inc('y', 'Another untagged incident'),
      ])
      expect(out.map((i) => i.id)).toEqual(['x', 'y'])
    })

    it('is a no-op for a non-xAI service incident list (no region-tagged titles)', () => {
      const list = [inc('c1', 'API returning 500s'), inc('c2', 'Elevated latency')]
      expect(collapseXaiRegionalIncidents(list)).toEqual(list)
    })

    // #1349 — this helper runs on the ALREADY-merged list (ai-analysis.ts `refreshOrReanalyze`). Once
    // the source merge stopped guaranteeing one incident per stripped title, a title-only rule here
    // dropped one of two concurrently-open same-title outages, costing it its AI analysis.
    it('does NOT collapse two same-title outages that are separate events', () => {
      const out = collapseXaiRegionalIncidents([
        inc('old', '[API (us-east-1.api.x.ai)] Models unavailable', '2026-01-14T18:53:15.000Z'),
        inc('new', '[API (us-east-1.api.x.ai)] Models unavailable', '2026-01-21T11:19:00.000Z'),
      ])
      expect(out.map((i) => i.id)).toEqual(['old', 'new'])
      expect(out.map((i) => i.title)).toEqual([
        '[API (us-east-1.api.x.ai)] Models unavailable',
        '[API (us-east-1.api.x.ai)] Models unavailable',
      ])
    })

    // …and by TIME when the regions differ, which the same-region rule cannot decide. This is the
    // half of the #1349 rule that is new on THIS surface, and it is what stops the AI-analysis path
    // from dropping a same-title recurrence in another region.
    it('does NOT collapse two same-title outages in DIFFERENT regions far apart in time', () => {
      const out = collapseXaiRegionalIncidents([
        inc('jan14', '[API (us-east-1.api.x.ai)] Models unavailable', '2026-01-14T18:53:15.000Z'),
        inc('jan21', '[API (eu-west-1.api.x.ai)] Models unavailable', '2026-01-21T11:19:00.000Z'),
      ])
      expect(out.map((i) => i.id)).toEqual(['jan14', 'jan21'])
      expect(out.map((i) => i.title)).toEqual([
        '[API (us-east-1.api.x.ai)] Models unavailable',
        '[API (eu-west-1.api.x.ai)] Models unavailable',
      ])
    })

    it('a region-tagged + a non-tagged incident: tagged collapses by event, untagged kept', () => {
      const out = collapseXaiRegionalIncidents([
        inc('us1', '[API (us-east-1.api.x.ai)] Event A'),
        inc('eu1', '[API (eu-west-1.api.x.ai)] Event A'),
        inc('global', 'Whole-service degradation'),
      ])
      expect(out.map((i) => i.id)).toEqual(['us1', 'global'])
    })
  })

  describe('mergeXaiRegionalIncidents (#940 source merge)', () => {
    const T = 'Imagine Video 1.5 is experiencing lower success rate and higher latency'

    it('merges a same-event multi-region incident into ONE canonical incident naming all regions', () => {
      const out = mergeXaiRegionalIncidents([
        fullInc({ id: 'us1', title: `[API (us-east-1.api.x.ai)] ${T}` }),
        fullInc({ id: 'eu1', title: `[API (eu-west-1.api.x.ai)] ${T}` }),
        fullInc({ id: 'uw2', title: `[API (us-west-2.api.x.ai)] ${T}` }),
      ])
      expect(out).toHaveLength(1)
      expect(out[0].id).toMatch(/^xai-evt:/)
      // #940 review — the merged multi-region title MUST keep an `[API]` marker so it survives
      // filterIncidents' `api` keyword filter (asserted end-to-end below).
      expect(out[0].title).toBe(`[API] ${T} (regions: us-east-1, eu-west-1, us-west-2)`)
    })

    it('canonical id is STABLE across single- vs multi-region member sets for the same event', () => {
      const us = fullInc({ id: 'us1', title: `[API (us-east-1.api.x.ai)] ${T}`, startedAt: '2026-07-08T00:00:00.000Z' })
      const single = mergeXaiRegionalIncidents([us])
      // The joining region starts LATER, which is the case the stability guarantee actually rests on:
      // the group's minimum does not move, so the id does not re-key. (It is NOT stable the other way
      // — a member arriving with an EARLIER start moves the minimum; the docblock says so.)
      const multi = mergeXaiRegionalIncidents([
        us,
        fullInc({ id: 'eu1', title: `[API (eu-west-1.api.x.ai)] ${T}`, startedAt: '2026-07-08T00:04:00.000Z' }),
      ])
      expect(single[0].id).toBe(multi[0].id)
    })

    it('status is worst-of: still ACTIVE (resolvedAt null) while ANY region is unresolved', () => {
      const out = mergeXaiRegionalIncidents([
        fullInc({ id: 'us1', title: `[API (us-east-1.api.x.ai)] ${T}`, status: 'resolved', resolvedAt: '2026-07-08T01:00:00.000Z' }),
        fullInc({ id: 'eu1', title: `[API (eu-west-1.api.x.ai)] ${T}`, status: 'investigating' }),
      ])
      expect(out[0].status).toBe('investigating')
      expect(out[0].resolvedAt).toBeNull()
      expect(out[0].duration).toBeNull()
    })

    it('resolves only when ALL regions resolved; resolvedAt = latest, duration spans earliest→latest', () => {
      const out = mergeXaiRegionalIncidents([
        fullInc({ id: 'us1', title: `[API (us-east-1.api.x.ai)] ${T}`, status: 'resolved', startedAt: '2026-07-08T00:00:00.000Z', resolvedAt: '2026-07-08T00:57:00.000Z' }),
        fullInc({ id: 'eu1', title: `[API (eu-west-1.api.x.ai)] ${T}`, status: 'resolved', startedAt: '2026-07-08T00:10:00.000Z', resolvedAt: '2026-07-08T01:02:00.000Z' }),
      ])
      expect(out[0].status).toBe('resolved')
      expect(out[0].startedAt).toBe('2026-07-08T00:00:00.000Z')
      expect(out[0].resolvedAt).toBe('2026-07-08T01:02:00.000Z')
      expect(out[0].duration).toBe('1h 2m')
    })

    it('impact is worst-of across regions (major beats minor)', () => {
      const out = mergeXaiRegionalIncidents([
        fullInc({ id: 'us1', title: `[API (us-east-1.api.x.ai)] ${T}`, impact: 'minor' }),
        fullInc({ id: 'eu1', title: `[API (eu-west-1.api.x.ai)] ${T}`, impact: 'major' }),
      ])
      expect(out[0].impact).toBe('major')
    })

    it('merges + dedups + sorts timelines oldest-first', () => {
      const out = mergeXaiRegionalIncidents([
        fullInc({ id: 'us1', title: `[API (us-east-1.api.x.ai)] ${T}`, timeline: [
          { stage: 'investigating', text: 'looking', at: '2026-07-08T00:05:00.000Z' },
          { stage: 'monitoring', text: 'recovering', at: '2026-07-08T00:40:00.000Z' },
        ] }),
        fullInc({ id: 'eu1', title: `[API (eu-west-1.api.x.ai)] ${T}`, timeline: [
          { stage: 'investigating', text: 'looking', at: '2026-07-08T00:05:00.000Z' }, // dup (same at+stage+text)
          { stage: 'identified', text: 'found it', at: '2026-07-08T00:20:00.000Z' },
        ] }),
      ])
      expect(out[0].timeline.map(t => t.at)).toEqual([
        '2026-07-08T00:05:00.000Z',
        '2026-07-08T00:20:00.000Z',
        '2026-07-08T00:40:00.000Z',
      ])
    })

    it('collapses a per-region echo once the group is time-bounded', () => {
      const RESOLVED = 'We have resolved the situation, and traffic is healthy again.'
      const out = mergeXaiRegionalIncidents([
        fullInc({ id: 'us1', title: `[API (us-east-1.api.x.ai)] ${T}`, startedAt: '2026-09-03T13:30:00.000Z', timeline: [
          { stage: 'investigating', text: RESOLVED, at: '2026-09-03T17:09:14.000Z' },
        ] }),
        fullInc({ id: 'uw2', title: `[API (us-west-2.api.x.ai)] ${T}`, startedAt: '2026-09-03T13:30:00.000Z', timeline: [
          { stage: 'investigating', text: RESOLVED, at: '2026-09-03T17:07:20.000Z' },
        ] }),
      ])
      expect(out[0].timeline).toHaveLength(1)
    })

    // The #1349 pair, transcribed from https://status.x.ai/feed.xml as read 2026-09-14 — the three
    // items are INC10b35980 (2026-01-14, us-east-1 ONLY) and INC7c0fd2b1 / INC6bf67591 (2026-01-21,
    // both regions, identical instants). Feed order, newest item first. Every timestamp here is the
    // provider's; nothing is invented, because the numbers this asserts are the ones #1349 asks for.
    it('splits the real recurring Models unavailable pair into its true per-outage durations', () => {
      const SAME = 'We are investigating an issue.'
      const jan21 = (id: string, region: string) => fullInc({
        id, title: `[API (${region}.api.x.ai)] Models unavailable`, status: 'resolved',
        startedAt: '2026-01-21T11:19:00.000Z', resolvedAt: '2026-01-21T13:02:00.000Z',
        timeline: [{ stage: 'investigating', text: SAME, at: '2026-01-21T11:19:00.000Z' }],
      })
      const out = mergeXaiRegionalIncidents([
        jan21('INC7c0fd2b1', 'us-east-1'),
        jan21('INC6bf67591', 'eu-west-1'),
        fullInc({
          id: 'INC10b35980', title: '[API (us-east-1.api.x.ai)] Models unavailable', status: 'resolved',
          startedAt: '2026-01-14T18:53:15.000Z', resolvedAt: '2026-01-14T21:19:48.000Z',
          timeline: [{ stage: 'investigating', text: SAME, at: '2026-01-14T18:53:15.000Z' }],
        }),
      ])
      expect(out).toHaveLength(2)
      // Pre-#1349 these three fused into ONE `xai-evt:o9u2n1` reading 2026-01-14T18:53:15 →
      // 2026-01-21T13:02:00, `162h 9m` — the figure #1349 quotes from production.
      expect(out.map(i => i.duration)).toEqual(['1h 43m', '2h 27m'])
      expect(out[0].title).toBe('[API] Models unavailable (regions: us-east-1, eu-west-1)')
      expect(out[1].title).toBe('[API (us-east-1.api.x.ai)] Models unavailable')
      // PIN THE HASH PAYLOAD, not just distinctness. `startedAt` is the half of
      // `fnv1a(eventKey|startedAt)` that separates these two outages, and a distinctness assertion
      // alone does NOT pin it: drop `startedAt` and both groups hash to `fnv1a('Models unavailable')`
      // = `xai-evt:o9u2n1` — the fused id from #1349 — which `uniqueId` then makes distinct as
      // `o9u2n1` / `o9u2n1-2`, so `new Set(ids).size === 2` still holds while the id has silently
      // gone back to colliding across recurrences. These literals are what kills that mutant.
      expect(out.map(i => i.id)).toEqual(['xai-evt:1ytiy7b', 'xai-evt:11amozi'])
    })

    it('refuses to fuse two same-region incidents even inside the time window', () => {
      const out = mergeXaiRegionalIncidents([
        fullInc({ id: 'first', title: `[API (us-east-1.api.x.ai)] ${T}`, startedAt: '2026-09-03T13:30:00.000Z' }),
        fullInc({ id: 'second', title: `[API (us-east-1.api.x.ai)] ${T}`, startedAt: '2026-09-03T13:35:00.000Z' }),
      ])
      expect(out).toHaveLength(2)
      expect(new Set(out.map(i => i.id)).size).toBe(2)
    })

    // Splitting the groups is only half of keeping both incidents: same key + same startedAt hash to
    // one id, and the SPA's raw-id dedupe would re-fuse the pair the same-region rule just split.
    // Identical `startedAt` values are ordinary on this feed — the whole 2026-09-03 quartet shares
    // 13:30:00.000Z. The surface axis has this test; the region axis shipped the code without one.
    it('gives two same-region incidents sharing a startedAt DISTINCT ids', () => {
      const out = mergeXaiRegionalIncidents([
        fullInc({ id: 'first', title: `[API (us-east-1.api.x.ai)] ${T}`, startedAt: '2026-09-03T13:30:00.000Z' }),
        fullInc({ id: 'second', title: `[API (us-east-1.api.x.ai)] ${T}`, startedAt: '2026-09-03T13:30:00.000Z' }),
      ])
      expect(out).toHaveLength(2)
      expect(new Set(out.map(i => i.id)).size).toBe(2)
      expect(out[1].id).toBe(`${out[0].id}-2`)
    })

    it('leaves an incident with an unparseable startedAt unmerged', () => {
      const out = mergeXaiRegionalIncidents([
        fullInc({ id: 'ok', title: `[API (us-east-1.api.x.ai)] ${T}`, startedAt: '2026-09-03T13:30:00.000Z' }),
        fullInc({ id: 'broken', title: `[API (eu-west-1.api.x.ai)] ${T}`, startedAt: 'not-a-date' }),
      ])
      expect(out.map(i => i.id)).toEqual(['xai-evt:' + out[0].id.split(':')[1], 'broken'])
      expect(out[1].title).toBe(`[API (eu-west-1.api.x.ai)] ${T}`) // untouched, original id kept
    })

    // Nothing guarantees the feed's guids are unique — `parseXaiRssIncidents` passes `<guid>` through
    // unchecked — so the grouping is keyed by POSITION. An id-keyed map loses a whole group when two
    // incidents share one guid. The surface axis has this test; the region axis did not.
    it('does not lose a group when two incidents share a guid', () => {
      const out = mergeXaiRegionalIncidents([
        fullInc({ id: 'dup', title: `[API (us-east-1.api.x.ai)] ${T}`, startedAt: '2026-09-03T13:30:00.000Z' }),
        fullInc({ id: 'dup', title: `[API (us-east-1.api.x.ai)] Some other event`, startedAt: '2026-09-03T13:30:00.000Z' }),
      ])
      expect(out).toHaveLength(2)
    })

    // Three regions of one key at t=0/25/50 min: first-match grouping in FEED order yields
    // `{0,25}+{50}` when listed ascending but one group of three when the middle one leads. Walking
    // in START order settles it. (Exactly-equal starts still fall back to input index — untested
    // here because no order-independent tie-break exists for them.)
    it('partitions three spread-out regions identically whatever order the feed lists them in', () => {
      const event = [
        fullInc({ id: 'us', title: `[API (us-east-1.api.x.ai)] ${T}`, startedAt: '2026-09-03T13:00:00.000Z' }),
        fullInc({ id: 'eu', title: `[API (eu-west-1.api.x.ai)] ${T}`, startedAt: '2026-09-03T13:25:00.000Z' }),
        fullInc({ id: 'uw', title: `[API (us-west-2.api.x.ai)] ${T}`, startedAt: '2026-09-03T13:50:00.000Z' }),
      ]
      const ids = (list: Incident[]) => mergeXaiRegionalIncidents(list).map(i => i.id).sort()
      const ascending = ids(event)
      expect(ascending).toHaveLength(2) // {13:00, 13:25} + {13:50} — 50 min is outside the anchor's window
      expect(ids([event[1], event[0], event[2]])).toEqual(ascending)
      expect(ids([...event].reverse())).toEqual(ascending)
    })

    it('keeps the canonical id stable when same-event regions arrive in another feed order', () => {
      const event = [
        fullInc({ id: 'us', title: `[API (us-east-1.api.x.ai)] ${T}`, startedAt: '2026-09-03T13:30:00.000Z' }),
        fullInc({ id: 'eu', title: `[API (eu-west-1.api.x.ai)] ${T}`, startedAt: '2026-09-03T13:34:00.000Z' }),
      ]
      expect(mergeXaiRegionalIncidents(event)[0].id).toBe(mergeXaiRegionalIncidents([...event].reverse())[0].id)
    })

    // #1349 — the id hashes `startedAt`, so the comparison that picks the group's earliest member
    // decides IDENTITY. `utils.ts` (`isTimeOrderImpossible`) records that within one second lexical
    // order is wrong in both directions: `…03.123Z` sorts BELOW `…03Z` because `.` < `Z`. A lexical
    // minimum would name 13:30:03.123Z the start of a group whose true earliest is 13:30:03Z.
    it('picks the group start by INSTANT, not by string order, within one second', () => {
      const out = mergeXaiRegionalIncidents([
        fullInc({ id: 'us', title: `[API (us-east-1.api.x.ai)] ${T}`, startedAt: '2026-09-03T13:30:03.123Z' }),
        fullInc({ id: 'eu', title: `[API (eu-west-1.api.x.ai)] ${T}`, startedAt: '2026-09-03T13:30:03Z' }),
      ])
      expect(out).toHaveLength(1)
      expect(out[0].startedAt).toBe('2026-09-03T13:30:03.000Z')
      // …and the id names that same instant, in one normalized spelling.
      expect(out[0].id).toBe(mergeXaiRegionalIncidents([
        fullInc({ id: 'us', title: `[API (us-east-1.api.x.ai)] ${T}`, startedAt: '2026-09-03T13:30:03.000Z' }),
        fullInc({ id: 'eu', title: `[API (eu-west-1.api.x.ai)] ${T}`, startedAt: '2026-09-03T13:30:03.123Z' }),
      ])[0].id)
    })

    it('keeps DISTINCT events separate (different canonical ids)', () => {
      const out = mergeXaiRegionalIncidents([
        fullInc({ id: 'a-us', title: `[API (us-east-1.api.x.ai)] ${T}` }),
        fullInc({ id: 'a-eu', title: `[API (eu-west-1.api.x.ai)] ${T}` }),
        fullInc({ id: 'b-us', title: '[API (us-east-1.api.x.ai)] grok-code-fast-1 unavailable' }),
        fullInc({ id: 'b-eu', title: '[API (eu-west-1.api.x.ai)] grok-code-fast-1 unavailable' }),
      ])
      expect(out).toHaveLength(2)
      expect(out[0].id).not.toBe(out[1].id)
    })

    // #940 review (Critical) — the merge runs at the SOURCE, BEFORE filterIncidents. The merged
    // multi-region title must survive xAI's `incidentKeywords: ['api']` filter, or a real multi-region
    // outage is silently dropped and the service reads operational (no card / no feed / no alert).
    it('a merged multi-region incident SURVIVES filterIncidents with the real xAI config', () => {
      const merged = mergeXaiRegionalIncidents([
        fullInc({ id: 'us1', title: `[API (us-east-1.api.x.ai)] ${T}` }),
        fullInc({ id: 'eu1', title: `[API (eu-west-1.api.x.ai)] ${T}` }),
      ])
      expect(merged).toHaveLength(1)
      const kept = filterIncidents(merged, XAI_CONFIG)
      expect(kept.map(i => i.id)).toEqual(merged.map(i => i.id)) // NOT dropped
    })

    it('a merged single-region incident SURVIVES filterIncidents (original [API (…)] title)', () => {
      const merged = mergeXaiRegionalIncidents([fullInc({ id: 'us1', title: `[API (us-east-1.api.x.ai)] ${T}` })])
      expect(filterIncidents(merged, XAI_CONFIG)).toHaveLength(1)
    })

    it('the [API] marker does NOT collide with the [API Console] / Test+Incident excludes', () => {
      // A console/test incident is never region-tagged (XAI_REGION_RE requires `.api.x.ai`), so it is
      // never merged — filterIncidents still excludes it normally. Guards the marker choice.
      const consoleInc = fullInc({ id: 'c', title: '[API Console] Console not loading' })
      expect(filterIncidents([consoleInc], XAI_CONFIG)).toHaveLength(0)
      // and the merged multi-region [API] title is not swept up by the console exclude
      const merged = mergeXaiRegionalIncidents([
        fullInc({ id: 'us1', title: `[API (us-east-1.api.x.ai)] ${T}` }),
        fullInc({ id: 'eu1', title: `[API (eu-west-1.api.x.ai)] ${T}` }),
      ])
      expect(filterIncidents(merged, XAI_CONFIG)).toHaveLength(1)
    })

    it('a single-region event keeps its original title but gets a canonical id', () => {
      const out = mergeXaiRegionalIncidents([fullInc({ id: 'us1', title: `[API (us-east-1.api.x.ai)] ${T}` })])
      expect(out[0].title).toBe(`[API (us-east-1.api.x.ai)] ${T}`)
      expect(out[0].id).toMatch(/^xai-evt:/)
    })

    it('passes non-region-tagged xAI + non-xAI incidents through untouched (id + order preserved)', () => {
      const global = fullInc({ id: 'global', title: 'Whole-service degradation' })
      const other = fullInc({ id: 'c1', title: 'API returning 500s' })
      const out = mergeXaiRegionalIncidents([
        fullInc({ id: 'us1', title: `[API (us-east-1.api.x.ai)] ${T}` }),
        global,
        other,
      ])
      expect(out.map(i => i.id)).toEqual([out[0].id, 'global', 'c1'])
      expect(out[1]).toEqual(global)
      expect(out[2]).toEqual(other)
    })
  })

  it('#1634 — the xAI API card drops Grok-tagged items whose title text names the API', () => {
    const scoped = [
      fullInc({ id: 'build', title: '[Grok (Build)] Outages across API, Grok.com, and Grok Build' }),
      fullInc({ id: 'web', title: '[grok.com] Outages across API, Grok.com, and Grok Build' }),
      fullInc({ id: 'global', title: '[Global (api.x.ai)] Outages across API, Grok.com, and Grok Build' }),
    ]
    expect(filterIncidents(scoped, XAI_CONFIG).map(i => i.id)).toEqual(['global'])
  })

  it('XAI_REGION_RE matches only the region shape (not [API Console])', () => {
    expect(XAI_REGION_RE.test('[API (us-east-1.api.x.ai)] x')).toBe(true)
    expect(XAI_REGION_RE.test('[API Console] x')).toBe(false)
  })
})

// ─── #1337 — the Grok SURFACE axis ───────────────────────────────────────────────────────────────
//
// The fixtures below are a mix: some are real shapes read off `status.x.ai` (the 2026-09-03 quartet
// keeps its guids, titles and timestamps verbatim), and some are constructed to reach a branch the
// live feed does not currently exercise. Each constructed one says so at its own test. They are
// fixtures rather than prose because the merge's correctness argument is "these must join, those must
// not", and only a fixture holds that claim without drifting.
describe('xai Grok surface merge (#1337)', () => {
  const GROK_CONFIG = SERVICES.find(s => s.id === 'grok')!

  /** The 2026-09-03 outage: one event, four surface incidents, identical startedAt. */
  const QUARTET_2026_09_03: Incident[] = [
    fullInc({ id: 'INCc33a8af', title: '[Grok (iOS)] Models outage', status: 'resolved', impact: 'major', startedAt: '2026-09-03T13:30:00.000Z', resolvedAt: '2026-09-03T17:08:11.000Z' }),
    fullInc({ id: 'INC3b127ff3', title: '[Grok (Android)] Models outage', status: 'resolved', impact: 'major', startedAt: '2026-09-03T13:30:00.000Z', resolvedAt: '2026-09-03T17:04:59.000Z' }),
    fullInc({ id: 'INC25664c15', title: '[Grok (Web)] Models outage', status: 'resolved', impact: 'major', startedAt: '2026-09-03T13:30:00.000Z', resolvedAt: '2026-09-03T17:07:07.000Z' }),
    fullInc({ id: 'INC4d558447', title: '[Grok (Office/Workspace Plugins)] Models outage', status: 'resolved', impact: 'major', startedAt: '2026-09-03T13:30:00.000Z', resolvedAt: '2026-09-03T17:06:10.000Z' }),
  ]

  describe('xaiGrokSurfaceOf / XAI_GROK_SURFACE_RE', () => {
    it('extracts the surface label', () => {
      expect(xaiGrokSurfaceOf('[Grok (iOS)] Models outage')).toBe('iOS')
      expect(xaiGrokSurfaceOf('[Grok (Office/Workspace Plugins)] Models outage')).toBe('Office/Workspace Plugins')
      expect(xaiGrokSurfaceOf('[Grok (Build)] Something')).toBe('Build')
      expect(xaiGrokSurfaceOf('[Grok in X] Something')).toBe('X')
      expect(xaiGrokSurfaceOf('[grok.com] Models outage')).toBe('grok.com')
      expect(xaiGrokSurfaceOf('[Grok Build] Grok Build 0.1 high error rate')).toBe('Build')
    })
    it('returns null for the page\'s other tags', () => {
      expect(xaiGrokSurfaceOf('[API (us-east-1.api.x.ai)] Models outage')).toBeNull()
      expect(xaiGrokSurfaceOf('[API Console] Console not loading')).toBeNull()
      expect(xaiGrokSurfaceOf('[Single Sign-On] Unable to Sign-In via X')).toBeNull()
    })
  })

  describe('xaiGrokEventKey', () => {
    it('strips the surface tag, lowercases, and normalizes the drift xAI writes across surfaces', () => {
      // 2026-01-23/24 published the SAME event with and without a trailing period.
      expect(xaiGrokEventKey('[Grok (Web)] Grok is Temporarily Unavailable.'))
        .toBe(xaiGrokEventKey('[Grok (iOS)] Grok is Temporarily Unavailable'))
      // 2026-03-10's iOS title carries a double space; collapse it so spacing is not a second axis.
      expect(xaiGrokEventKey('[Grok (iOS)] Grok on iOS  is Temporarily Unavailable'))
        .toBe('grok on ios is temporarily unavailable')
    })
    it('keeps genuinely different titles apart', () => {
      expect(xaiGrokEventKey('[Grok (iOS)] Grok on iOS is Temporarily Unavailable'))
        .not.toBe(xaiGrokEventKey('[Grok (Web)] Grok is Temporarily Unavailable'))
    })
  })

  describe('grouping', () => {
    it('collapses the 2026-09-03 quartet into ONE incident naming every surface', () => {
      const out = mergeXaiGrokSurfaceIncidents(QUARTET_2026_09_03)
      expect(out).toHaveLength(1)
      expect(out[0].title).toBe('[Grok (iOS, Android, Web, Office/Workspace Plugins)] Models outage')
    })

    it('merges across a UTC midnight boundary, and across the trailing-period drift', () => {
      // Real: Web opened 3m21s before midnight, Android + iOS just after, iOS without the period.
      const out = mergeXaiGrokSurfaceIncidents([
        fullInc({ id: 'ios', title: '[Grok (iOS)] Grok is Temporarily Unavailable', startedAt: '2026-01-24T00:01:13.000Z' }),
        fullInc({ id: 'and', title: '[Grok (Android)] Grok is Temporarily Unavailable.', startedAt: '2026-01-24T00:01:02.000Z' }),
        fullInc({ id: 'web', title: '[Grok (Web)] Grok is Temporarily Unavailable.', startedAt: '2026-01-23T23:57:52.000Z' }),
      ])
      expect(out).toHaveLength(1)
      expect(out[0].startedAt).toBe('2026-01-23T23:57:52.000Z') // earliest wins
    })

    it('keeps two same-title events on DIFFERENT days apart', () => {
      // 2026-01-26 19:59 vs 2026-01-27 03:33 — the closest distinct same-key pair in the live feed (7.6h).
      const out = mergeXaiGrokSurfaceIncidents([
        fullInc({ id: 'a-ios', title: '[Grok (iOS)] Grok is Temporarily Unavailable', startedAt: '2026-01-26T19:59:39.000Z' }),
        fullInc({ id: 'a-web', title: '[Grok (Web)] Grok is Temporarily Unavailable.', startedAt: '2026-01-26T19:52:10.000Z' }),
        fullInc({ id: 'b-ios', title: '[Grok (iOS)] Grok is Temporarily Unavailable', startedAt: '2026-01-27T03:33:02.000Z' }),
        fullInc({ id: 'b-web', title: '[Grok (Web)] Grok is Temporarily Unavailable', startedAt: '2026-01-27T03:31:09.000Z' }),
      ])
      expect(out).toHaveLength(2)
      expect(out[0].id).not.toBe(out[1].id)
    })

    it('keeps two same-title events on the SAME UTC day apart — the case a day bucket cannot separate', () => {
      // 2026-01-27 carries the 03:33 event AND the 14:10 event, same key, same calendar day. A
      // `key + day` id would collide here; the window separates them and `startedAt` keys them apart.
      const out = mergeXaiGrokSurfaceIncidents([
        fullInc({ id: 'a-ios', title: '[Grok (iOS)] Grok is Temporarily Unavailable', startedAt: '2026-01-27T03:33:02.000Z' }),
        fullInc({ id: 'a-web', title: '[Grok (Web)] Grok is Temporarily Unavailable', startedAt: '2026-01-27T03:31:09.000Z' }),
        fullInc({ id: 'b-ios', title: '[Grok (iOS)] Grok is Temporarily Unavailable', startedAt: '2026-01-27T14:10:00.000Z' }),
        fullInc({ id: 'b-web', title: '[Grok (Web)] Grok is Temporarily Unavailable', startedAt: '2026-01-27T14:10:00.000Z' }),
      ])
      expect(out).toHaveLength(2)
      // PIN THE HASH PAYLOAD, not just distinctness — the same reason the region axis pins literals.
      // Drop `|startedAt` and both groups hash to `fnv1a('grok is temporarily unavailable')` =
      // `xai-grok:z74zew`, which `uniqueId` then makes distinct as `z74zew` / `z74zew-2`, so
      // `new Set(ids).size === 2` still holds while the id has silently gone back to colliding across
      // every recurrence of a title xAI reuses constantly. These are the ids the live feed produces.
      expect(out.map(i => i.id)).toEqual(['xai-grok:qmgt28', 'xai-grok:kj4mvc'])
    })

    it('leaves a genuinely per-platform outage split — the case #1165 declined to merge for', () => {
      // 2025-03-10: three surfaces, three DIFFERENT descriptions, one timestamp. The key, not a
      // special case, is what keeps them apart.
      const out = mergeXaiGrokSurfaceIncidents([
        fullInc({ id: 'ios', title: '[Grok (iOS)] Partial Outage of Grok iOS App', startedAt: '2025-03-10T20:30:00.000Z' }),
        fullInc({ id: 'and', title: '[Grok (Android)] Partial Outage of Grok Android App', startedAt: '2025-03-10T20:30:00.000Z' }),
        fullInc({ id: 'web', title: '[Grok (Web)] Partial Outage of grok.com', startedAt: '2025-03-10T20:30:00.000Z' }),
      ])
      expect(out).toHaveLength(3)
      expect(out.map(i => i.id)).toEqual(['ios', 'and', 'web'].map(() => expect.stringMatching(/^xai-grok:/)))
    })

    it('separates two same-key events by TIME even when their surfaces do not overlap', () => {
      // The window's own test — the surface rule cannot separate these, since the surfaces differ.
      // The pairing is constructed, but the shape is not: `Grok is Temporarily Unavailable` recurs
      // across months in the live feed, and removing the window really does fuse two of those
      // recurrences (2026-02-12 and 2026-03-10) whose surface sets do not overlap.
      const out = mergeXaiGrokSurfaceIncidents([
        fullInc({ id: 'feb', title: '[Grok (Android)] Grok is Temporarily Unavailable', startedAt: '2026-02-12T19:39:59.000Z' }),
        fullInc({ id: 'mar', title: '[Grok (iOS)] Grok is Temporarily Unavailable', startedAt: '2026-03-10T20:06:42.000Z' }),
      ])
      expect(out).toHaveLength(2)
    })

    // Same pair in the order the FEED actually supplies — newest-first. This merge walks feed order,
    // so `startedMs - anchorMs` is NEGATIVE for every later-listed member and `Math.abs` is the only
    // thing enforcing the window; the ascending test above cannot pin it, because there the delta is
    // already positive. Without the guard these two fuse, and on the live feed the fused
    // `Grok is Temporarily Unavailable` recurrences publish durations in the hundreds of hours.
    it('separates the same two events when the feed lists them newest-first', () => {
      const out = mergeXaiGrokSurfaceIncidents([
        fullInc({ id: 'mar', title: '[Grok (iOS)] Grok is Temporarily Unavailable', startedAt: '2026-03-10T20:06:42.000Z' }),
        fullInc({ id: 'feb', title: '[Grok (Android)] Grok is Temporarily Unavailable', startedAt: '2026-02-12T19:39:59.000Z' }),
      ])
      expect(out).toHaveLength(2)
      expect(out.map(i => i.startedAt)).toEqual(['2026-03-10T20:06:42.000Z', '2026-02-12T19:39:59.000Z'])
    })

    it('refuses to fuse two incidents on the SAME surface', () => {
      const out = mergeXaiGrokSurfaceIncidents([
        fullInc({ id: 'a', title: '[Grok (Web)] Models outage', startedAt: '2026-09-03T13:30:00.000Z' }),
        fullInc({ id: 'b', title: '[Grok (Web)] Models outage', startedAt: '2026-09-03T13:35:00.000Z' }),
      ])
      expect(out).toHaveLength(2)
    })

    it('gives two same-surface incidents sharing a startedAt DISTINCT ids', () => {
      // Splitting the groups is only half of keeping both: identical (key, startedAt) hashes to one
      // id, and the SPA's raw-id dedupe would re-fuse them into a single row.
      const out = mergeXaiGrokSurfaceIncidents([
        fullInc({ id: 'a', title: '[Grok (iOS)] Grok is Temporarily Unavailable', startedAt: '2026-01-27T03:33:00.000Z' }),
        fullInc({ id: 'b', title: '[Grok (iOS)] Grok is Temporarily Unavailable', startedAt: '2026-01-27T03:33:00.000Z' }),
      ])
      expect(out).toHaveLength(2)
      expect(new Set(out.map(i => i.id)).size).toBe(2)
    })

    it('does not lose a group when two incidents share a guid', () => {
      // `parseXaiRssIncidents` passes `<guid>` through unchecked, so uniqueness is not guaranteed.
      // Keying the emit map on the id (rather than the position) silently dropped the first group.
      const out = mergeXaiGrokSurfaceIncidents([
        fullInc({ id: 'DUP', title: '[Grok (iOS)] Models outage', startedAt: '2026-09-03T13:30:00.000Z' }),
        fullInc({ id: 'DUP', title: '[Grok (iOS)] Models outage', startedAt: '2026-09-03T13:35:00.000Z' }),
      ])
      expect(out).toHaveLength(2)
    })
  })

  describe('identity', () => {
    it('does NOT collide with the region merge on the same outage', () => {
      // The two axes see the same event on 2026-09-03 and derive an id from the same words. Pin BOTH
      // guards separately, because either alone would let this pass while the other regressed: the
      // namespace, and the hash payload.
      const api = mergeXaiRegionalIncidents([
        fullInc({ id: 'us', title: '[API (us-east-1.api.x.ai)] Models outage', startedAt: '2026-09-03T13:30:00.000Z' }),
        fullInc({ id: 'uw', title: '[API (us-west-2.api.x.ai)] Models outage', startedAt: '2026-09-03T13:30:00.000Z' }),
      ])
      const grok = mergeXaiGrokSurfaceIncidents(QUARTET_2026_09_03)
      expect(api[0].id).toMatch(/^xai-evt:/)
      expect(grok[0].id).toMatch(/^xai-grok:/) // namespace
      expect(grok[0].id.split(':')[1]).not.toBe(api[0].id.split(':')[1]) // hash payload
    })

    it('is stable — the same event yields the same id regardless of feed order', () => {
      const a = mergeXaiGrokSurfaceIncidents(QUARTET_2026_09_03)
      const b = mergeXaiGrokSurfaceIncidents([...QUARTET_2026_09_03].reverse())
      expect(a[0].id).toBe(b[0].id)
    })

    it('gives a single-surface event a canonical id but leaves its title alone', () => {
      const out = mergeXaiGrokSurfaceIncidents([
        fullInc({ id: 'INC00b', title: '[Grok (Android)] embedding small collections failing to embed', startedAt: '2026-02-20T00:58:44.000Z' }),
      ])
      expect(out[0].title).toBe('[Grok (Android)] embedding small collections failing to embed')
      expect(out[0].id).toMatch(/^xai-grok:/)
    })
  })

  describe('filterIncidents survival — the #940-review failure class, on this axis', () => {
    it('a merged multi-surface incident SURVIVES the real grok config', () => {
      const merged = mergeXaiGrokSurfaceIncidents(QUARTET_2026_09_03)
      expect(merged).toHaveLength(1)
      expect(filterIncidents(merged, GROK_CONFIG).map(i => i.id)).toEqual(merged.map(i => i.id))
    })

    it('a single-surface incident SURVIVES the real grok config', () => {
      const merged = mergeXaiGrokSurfaceIncidents([QUARTET_2026_09_03[0]])
      expect(filterIncidents(merged, GROK_CONFIG)).toHaveLength(1)
    })

    it('#1585 — keeps Grok in X, Grok Build in either form, and every parenthesized Grok surface', () => {
      const scoped = [
        fullInc({ id: 'x', title: '[Grok in X] Grok is Temporarily Unavailable' }),
        fullInc({ id: 'office', title: '[Grok (Office/Workspace Plugins)] Models outage' }),
        fullInc({ id: 'build-paren', title: '[Grok (Build)] Models outage' }),
        fullInc({ id: 'build', title: '[Grok Build] Grok Build is Temporarily Unavailable' }),
      ]
      expect(filterIncidents(scoped, GROK_CONFIG).map(i => i.id)).toEqual(['x', 'office', 'build-paren', 'build'])
    })

    it('#1585 — merges Grok in X with the same-event Grok surface group (live 2026-09-03 shape)', () => {
      const merged = mergeXaiGrokSurfaceIncidents([
        fullInc({ id: 'android', title: '[Grok (Android)] Models outage' }),
        fullInc({ id: 'build', title: '[Grok (Build)] Models outage' }),
        fullInc({ id: 'x', title: '[Grok in X] Models outage' }),
        fullInc({ id: 'ios', title: '[Grok (iOS)] Models outage' }),
      ])
      expect(merged).toHaveLength(1)
      expect(merged[0].title).toBe('[Grok (Android, Build, X, iOS)] Models outage')
      expect(filterIncidents(merged, GROK_CONFIG).map(i => i.id)).toEqual([merged[0].id])
    })

    it('#1585 — merges Grok Build with other same-event Grok surfaces', () => {
      const merged = mergeXaiGrokSurfaceIncidents([
        fullInc({ id: 'ios', title: '[Grok (iOS)] Models outage' }),
        fullInc({ id: 'build', title: '[Grok (Build)] Models outage' }),
      ])
      expect(merged).toHaveLength(1)
      expect(merged[0].title).toBe('[Grok (iOS, Build)] Models outage')
      expect(filterIncidents(merged, GROK_CONFIG).map(i => i.id)).toEqual([merged[0].id])
    })

    it('#1585 — merges the unparenthesized `[Grok Build]` tag with same-event Grok surfaces', () => {
      const merged = mergeXaiGrokSurfaceIncidents([
        fullInc({ id: 'ios', title: '[Grok (iOS)] Models outage' }),
        fullInc({ id: 'build', title: '[Grok Build] Models outage' }),
      ])
      expect(merged).toHaveLength(1)
      expect(merged[0].title).toBe('[Grok (iOS, Build)] Models outage')
      expect(filterIncidents(merged, GROK_CONFIG).map(i => i.id)).toEqual([merged[0].id])
    })

    it('the assertion has teeth — a merged title WITHOUT the `Grok (` marker is dropped', () => {
      // The mutation the test above is meant to catch: name the surfaces without the marker and the
      // whole outage disappears from the card, the feed and the alerts.
      const markerless = { ...QUARTET_2026_09_03[0], title: 'Models outage (surfaces: iOS, Android, Web)' }
      expect(filterIncidents([markerless], GROK_CONFIG)).toHaveLength(0)
    })

    it('a merged Grok title is NOT swept into the xai API card', () => {
      const merged = mergeXaiGrokSurfaceIncidents(QUARTET_2026_09_03)
      expect(filterIncidents(merged, XAI_CONFIG)).toHaveLength(0)
    })
  })

  describe('merge semantics', () => {
    it('takes worst-of status/impact and resolves only when every surface has', () => {
      const out = mergeXaiGrokSurfaceIncidents([
        fullInc({ id: 'ios', title: '[Grok (iOS)] Models outage', status: 'resolved', impact: 'minor', startedAt: '2026-09-03T13:30:00.000Z', resolvedAt: '2026-09-03T17:08:11.000Z' }),
        fullInc({ id: 'web', title: '[Grok (Web)] Models outage', status: 'investigating', impact: 'major', startedAt: '2026-09-03T13:30:00.000Z' }),
      ])
      expect(out[0].status).toBe('investigating')
      expect(out[0].impact).toBe('major')
      expect(out[0].resolvedAt).toBeNull()
      expect(out[0].duration).toBeNull()
    })

    it('stamps the LATEST resolvedAt + a duration once every surface has resolved', () => {
      const out = mergeXaiGrokSurfaceIncidents(QUARTET_2026_09_03)
      expect(out[0].status).toBe('resolved')
      expect(out[0].startedAt).toBe('2026-09-03T13:30:00.000Z')
      expect(out[0].resolvedAt).toBe('2026-09-03T17:08:11.000Z')
      // 13:30:00 → 17:08:11 is 219 displayed minutes (`displayedMinutes` rounds up).
      expect(out[0].duration).toBe('3h 39m')
    })

    it('unions + sorts the per-surface timelines, keeping each announcement ONCE', () => {
      // The real 2026-09-03 shape: every surface posts the same recovery sentence at its own instant.
      // Before #1337's key change this rendered four identical rows on the card.
      const line = (text: string, at: string) => ({ stage: 'investigating' as const, text, at })
      const RESOLVED = 'We have resolved the situation, and traffic is healthy again.'
      const out = mergeXaiGrokSurfaceIncidents([
        fullInc({ id: 'ios', title: '[Grok (iOS)] Models outage', startedAt: '2026-09-03T13:30:00.000Z', timeline: [
          line('Grok is experiencing issues.', '2026-09-03T13:30:00.000Z'),
          line(RESOLVED, '2026-09-03T17:08:11.000Z'),
        ] }),
        fullInc({ id: 'and', title: '[Grok (Android)] Models outage', startedAt: '2026-09-03T13:30:00.000Z', timeline: [
          line('Grok is experiencing issues.', '2026-09-03T13:30:00.000Z'),
          line(RESOLVED, '2026-09-03T17:04:59.000Z'),
        ] }),
        fullInc({ id: 'web', title: '[Grok (Web)] Models outage', startedAt: '2026-09-03T13:30:00.000Z', timeline: [
          line('Grok is experiencing issues.', '2026-09-03T13:30:00.000Z'),
          line(RESOLVED, '2026-09-03T17:07:07.000Z'),
        ] }),
      ])
      expect(out[0].timeline).toHaveLength(2)
      expect(out[0].timeline.map(t => t.at)).toEqual([
        '2026-09-03T13:30:00.000Z',
        '2026-09-03T17:04:59.000Z', // the EARLIEST echo survives, not the last
      ])
    })

    it('keeps two DIFFERENT opening sentences posted at the same instant', () => {
      // Real: the surfaces did not all use the same opening wording on 2026-09-03. Different text is
      // different content, so the dedupe must not touch it — this is the over-collapse guard.
      const out = mergeXaiGrokSurfaceIncidents([
        fullInc({ id: 'ios', title: '[Grok (iOS)] Models outage', startedAt: '2026-09-03T13:30:00.000Z', timeline: [
          { stage: 'investigating', text: 'Grok is experiencing issues. We are working on restoring service as quickly as possible.', at: '2026-09-03T13:30:00.000Z' },
        ] }),
        fullInc({ id: 'web', title: '[Grok (Web)] Models outage', startedAt: '2026-09-03T13:30:00.000Z', timeline: [
          { stage: 'investigating', text: 'We are experiencing issues with our models.', at: '2026-09-03T13:30:00.000Z' },
        ] }),
      ])
      expect(out[0].timeline).toHaveLength(2)
    })

    it('KEEPS a genuine repeat by the SAME member — the provider saying it is still going', () => {
      // The real 2026-01-21 xAI API outage posts this interim update three times in ONE incident.
      // A union-wide `(stage,text)` key deletes two of them and fabricates a 38-minute silence.
      const STILL = 'We are still working on a fix and will provide an update in approximately 15 minutes.'
      const line = (text: string, at: string) => ({ stage: 'investigating' as const, text, at })
      const out = mergeXaiGrokSurfaceIncidents([
        fullInc({ id: 'web', title: '[Grok (Web)] Models outage', startedAt: '2026-01-21T11:19:00.000Z', timeline: [
          line('Investigating.', '2026-01-21T11:19:00.000Z'),
          line(STILL, '2026-01-21T11:58:00.000Z'),
          line(STILL, '2026-01-21T12:13:00.000Z'),
          line(STILL, '2026-01-21T12:21:00.000Z'),
        ] }),
      ])
      expect(out[0].timeline.map(t => t.at)).toEqual([
        '2026-01-21T11:19:00.000Z',
        '2026-01-21T11:58:00.000Z',
        '2026-01-21T12:13:00.000Z',
        '2026-01-21T12:21:00.000Z',
      ])
    })

    it('drops EVERY echo by a non-owning member, not just its first', () => {
      // Both members repeat the same interim sentence three times. Web says it earliest, so Web owns
      // it and keeps all three; every one of iOS's copies is an echo.
      const STILL = 'We are still working on a fix.'
      const line = (text: string, at: string) => ({ stage: 'investigating' as const, text, at })
      const out = mergeXaiGrokSurfaceIncidents([
        fullInc({ id: 'web', title: '[Grok (Web)] Models outage', startedAt: '2026-09-03T13:30:00.000Z', timeline: [
          line(STILL, '2026-09-03T13:58:00.000Z'),
          line(STILL, '2026-09-03T14:13:00.000Z'),
          line(STILL, '2026-09-03T14:21:00.000Z'),
        ] }),
        fullInc({ id: 'ios', title: '[Grok (iOS)] Models outage', startedAt: '2026-09-03T13:30:00.000Z', timeline: [
          line(STILL, '2026-09-03T13:59:00.000Z'),
          line(STILL, '2026-09-03T14:14:00.000Z'),
          line(STILL, '2026-09-03T14:22:00.000Z'),
        ] }),
      ])
      expect(out[0].timeline.map(t => t.at)).toEqual([
        '2026-09-03T13:58:00.000Z',
        '2026-09-03T14:13:00.000Z',
        '2026-09-03T14:21:00.000Z',
      ])
    })

    it('keeps a same-member repeat while still collapsing another member\'s echo of it', () => {
      // Both rules at once: Web says it twice (kept twice), iOS echoes it once (dropped).
      const STILL = 'We are still working on a fix.'
      const line = (text: string, at: string) => ({ stage: 'investigating' as const, text, at })
      const out = mergeXaiGrokSurfaceIncidents([
        fullInc({ id: 'web', title: '[Grok (Web)] Models outage', startedAt: '2026-09-03T13:30:00.000Z', timeline: [
          line(STILL, '2026-09-03T13:40:00.000Z'),
          line(STILL, '2026-09-03T13:55:00.000Z'),
        ] }),
        fullInc({ id: 'ios', title: '[Grok (iOS)] Models outage', startedAt: '2026-09-03T13:30:00.000Z', timeline: [
          line(STILL, '2026-09-03T13:41:00.000Z'),
        ] }),
      ])
      expect(out[0].timeline.map(t => t.at)).toEqual([
        '2026-09-03T13:40:00.000Z',
        '2026-09-03T13:55:00.000Z',
      ])
    })

    it('the surviving copy of an echo is the EARLIEST, not whichever member the feed listed first', () => {
      // Feed order here is iOS (17:08:11) before Android (17:04:59); the kept row must be Android's.
      const RESOLVED = 'We have resolved the situation, and traffic is healthy again.'
      const line = (at: string) => ({ stage: 'investigating' as const, text: RESOLVED, at })
      const out = mergeXaiGrokSurfaceIncidents([
        fullInc({ id: 'ios', title: '[Grok (iOS)] Models outage', startedAt: '2026-09-03T13:30:00.000Z', timeline: [line('2026-09-03T17:08:11.000Z')] }),
        fullInc({ id: 'and', title: '[Grok (Android)] Models outage', startedAt: '2026-09-03T13:30:00.000Z', timeline: [line('2026-09-03T17:04:59.000Z')] }),
      ])
      expect(out[0].timeline.map(t => t.at)).toEqual(['2026-09-03T17:04:59.000Z'])
    })

    it('does not collapse the same sentence at a DIFFERENT stage', () => {
      const out = mergeXaiGrokSurfaceIncidents([
        fullInc({ id: 'ios', title: '[Grok (iOS)] Models outage', startedAt: '2026-09-03T13:30:00.000Z', timeline: [
          { stage: 'investigating', text: 'Service is degraded.', at: '2026-09-03T13:30:00.000Z' },
        ] }),
        fullInc({ id: 'web', title: '[Grok (Web)] Models outage', startedAt: '2026-09-03T13:30:00.000Z', timeline: [
          { stage: 'monitoring', text: 'Service is degraded.', at: '2026-09-03T13:31:00.000Z' },
        ] }),
      ])
      expect(out[0].timeline).toHaveLength(2)
    })
  })

  describe('no-op safety', () => {
    it('leaves the xAI API feed and non-xAI incidents untouched, in order', () => {
      const api = fullInc({ id: 'xai-evt:1sc6h22', title: '[API] Models outage (regions: us-east-1, us-west-2)', startedAt: '2026-09-03T13:30:00.000Z' })
      const console_ = fullInc({ id: 'con', title: '[API Console] Console not loading' })
      const other = fullInc({ id: 'c1', title: 'API returning 500s' })
      const out = mergeXaiGrokSurfaceIncidents([api, console_, other])
      expect(out).toEqual([api, console_, other])
    })

    it('leaves an incident with an unparseable startedAt unmerged rather than guessing', () => {
      const bad = fullInc({ id: 'bad', title: '[Grok (iOS)] Models outage', startedAt: 'not-a-date' })
      const good = fullInc({ id: 'good', title: '[Grok (Web)] Models outage', startedAt: '2026-09-03T13:30:00.000Z' })
      const out = mergeXaiGrokSurfaceIncidents([bad, good])
      expect(out).toHaveLength(2)
      expect(out[0]).toEqual(bad) // passed through verbatim, id and all
    })
  })

  describe('composition with the region merge (the real 2026-09-03 feed shape)', () => {
    it('yields exactly one API incident and one Grok incident, with distinct ids', () => {
      const feed: Incident[] = [
        ...QUARTET_2026_09_03,
        fullInc({ id: 'us', title: '[API (us-east-1.api.x.ai)] Models outage', status: 'resolved', impact: 'major', startedAt: '2026-09-03T13:30:00.000Z', resolvedAt: '2026-09-03T17:09:14.000Z' }),
        fullInc({ id: 'uw', title: '[API (us-west-2.api.x.ai)] Models outage', status: 'resolved', impact: 'major', startedAt: '2026-09-03T13:30:00.000Z', resolvedAt: '2026-09-03T17:07:20.000Z' }),
      ]
      const out = mergeXaiGrokSurfaceIncidents(mergeXaiRegionalIncidents(feed))
      expect(out).toHaveLength(2)
      expect(new Set(out.map(i => i.id)).size).toBe(2)
      // each card keeps only its own row
      expect(filterIncidents(out, GROK_CONFIG)).toHaveLength(1)
      expect(filterIncidents(out, XAI_CONFIG)).toHaveLength(1)
    })

    it('composes in either order — the two axes match disjoint title shapes', () => {
      const feed: Incident[] = [
        ...QUARTET_2026_09_03,
        fullInc({ id: 'us', title: '[API (us-east-1.api.x.ai)] Models outage', startedAt: '2026-09-03T13:30:00.000Z' }),
        fullInc({ id: 'uw', title: '[API (us-west-2.api.x.ai)] Models outage', startedAt: '2026-09-03T13:30:00.000Z' }),
      ]
      const a = mergeXaiGrokSurfaceIncidents(mergeXaiRegionalIncidents(feed))
      const b = mergeXaiRegionalIncidents(mergeXaiGrokSurfaceIncidents(feed))
      expect(a.map(i => i.id)).toEqual(b.map(i => i.id))
    })
  })
})

describe('xaiCrossEventKey (#1338)', () => {
  const AT = '2026-09-03T13:30:00.000Z'
  it('the two axes\' stripped keys of one event agree despite casing', () => {
    expect(xaiCrossEventKey(xaiEventKey('[Global (api.x.ai)] Models outage'), AT))
      .toBe(xaiCrossEventKey(xaiGrokEventKey('[Grok (iOS)] Models outage'), AT))
  })
  it('an API-axis key is normalized like the Grok one: a trailing period and spacing do not split the event', () => {
    expect(xaiCrossEventKey(xaiEventKey('[Global (api.x.ai)] Models  outage.'), AT))
      .toBe(xaiCrossEventKey(xaiGrokEventKey('[Grok (iOS)] Models outage'), AT))
  })
  it('a recurrence of the same title at another start is another event', () => {
    expect(xaiCrossEventKey('Models outage', AT)).not.toBe(xaiCrossEventKey('Models outage', '2026-09-22T01:03:07.000Z'))
  })
  it('a different title at the same start is another event', () => {
    expect(xaiCrossEventKey('Models outage', AT)).not.toBe(xaiCrossEventKey('Enterprise Voice Degraded', AT))
  })
})

describe('#2116 — `[Grok API: …]` / `[Grok: …]` tags', () => {
  it.each([
    ['[Grok API: Chat (Global, api.x.ai)] API model outage', 'Chat (Global)', 'Global'],
    ['[Grok API: Chat (US, us.api.x.ai)] API model outage', 'Chat (US)', 'US'],
    ['[Grok API: Chat] API model outage', 'Chat', null],
    ['[Grok API: Imagine] API model outage', 'Imagine', null],
  ])('%s → tag %s, region %s', (title, tag, region) => {
    expect(xaiRegionOf(title)).toBe(tag)
    expect(xaiNamedRegionOf(title)).toBe(region)
    expect(xaiEventKey(title)).toBe('API model outage')
  })

  it.each([
    ['[Grok: grok.com] Grok Degradation', 'grok.com'],
    ['[Grok: iOS] Grok Degradation', 'iOS'],
    ['[Grok Bot] API model outage', null],
    ['[Grok Build: Cloud Agents] Elevated errors', null],
    ['[Grok API: Chat] API model outage', null],
  ])('surface of %s is %s', (title, surface) => {
    expect(xaiGrokSurfaceOf(title)).toBe(surface)
  })

  it('a product-only group merges without a regions suffix', () => {
    const inc = (id: string, title: string): Incident => ({ id, title, status: 'resolved', impact: 'major', startedAt: '2026-12-04T21:52:00.000Z', resolvedAt: '2026-12-04T22:30:00.000Z', duration: '38m', timeline: [] })
    const out = mergeXaiRegionalIncidents([inc('a', '[Grok API: Chat] Model outage'), inc('b', '[Grok API: Imagine] Model outage')])
    expect(out.map((i) => i.title)).toEqual(['[API] Model outage'])
  })

  it.each([
    ['[Grok API: Chat (Global, api.x.ai)] API model outage', 'xai'],
    ['[Grok API: Voice] Enterprise Voice Degraded', 'xai'],
    ['[Grok: grok.com] API model outage', 'grok'],
    ['[Grok Bot] API model outage', null],
    ['[Grok Build: Cloud Agents] API errors', null],
  ])('%s lands on %s only', (title, card) => {
    const inc: Incident = { id: 'x', title, status: 'resolved', impact: 'major', startedAt: '2026-12-04T21:52:00.000Z', resolvedAt: null, duration: null, timeline: [] }
    const on = ['xai', 'grok'].filter((id) => filterIncidents([inc], SERVICES.find((s) => s.id === id)!).length === 1)
    expect(on).toEqual(card ? [card] : [])
  })
})

