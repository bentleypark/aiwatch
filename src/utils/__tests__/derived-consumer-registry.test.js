// #1292 — every consumer of an incident's measured fields must be CLASSIFIED, not remembered.
//
// A `status_history`-derived incident is a new KIND of incident in a shared array: its timestamp is
// AIWatch's own anchor and its duration is a day's downtime, not a time to recover. Eight review
// rounds each found another consumer that assumed otherwise — and every one was the SECOND consumer
// on a path a previous round had just fixed (the RAG corpus guarded, the prompt fallback not; the SPA
// grouping guarded, the Edge grouping not; the average guarded, the total it shares a loop with
// broken). A hand-written list of guarded files reproduces that failure, because the files it omits
// are exactly the ones nobody thought of.
//
// So the LIST IS DERIVED: every file that reads an incident's measured fields or iterates `.incidents`
// must appear in one of the registries below. A new consumer fails CI until someone classifies it,
// which is the only shape of this check that would have caught rounds 5 through 8.
//
// #1384 — a SECOND axis, same file list, same mechanism. `retainedBridge` (services.ts
// `mergeRetainedIncidentHistory`) marks an incident forwarded from AIWatch's own prior collection
// under a retiring status-page source, during a finite migration bridge — real timestamps, unlike
// `status_history`'s synthetic anchor, but NOT evidence about what the CURRENT source is reporting
// right now. Nine consecutive PR review rounds (4 through 9 of #1384) each found one more consumer
// that treated a stale bridged ghost as fresh/current — a false "New Incident" push, a false public
// withdrawal, a re-lit "Recently Resolved" banner, a permanently-blocked fallback recommendation —
// before this registry existed to make the search exhaustive instead of round-by-round. The
// `status_history` axis above is a DIFFERENT question (precision: is this timestamp exact, or a
// day-bucket?) from this one (freshness: is this incident evidence about THIS cycle's source?) — a
// file can be classified differently on each axis, and most are, which is why this is a second set of
// registries over the SAME file list rather than a shared one.
//
// #1390 — a THIRD axis, same file list, same mechanism. `startUnknown` (parsers/incident-io.ts
// `correctIncidentIoImpossibleTimes`) marks an incident whose provider published a record recovering
// BEFORE it started, and whose page carried no `component_impacts` window to recover the real start:
// `startedAt` is anchored on the incident's own `resolvedAt` and `duration` is null. Round 1 of #1390's
// review found SEVEN second consumers of that one new shape — the Score's Recovery default flipping
// 15→0, a flap group labelled "Ongoing" while every member was resolved, `"0h 0m"` in the published
// monthly archive, the `recovered:` marker re-fabricating the `1m` the repair had just removed, the
// public `/api/v1` shape handing out a synthetic start unflagged, and an RSS item grading a real AI
// estimate against a 0-minute "actual". Every one was the second consumer on a path an earlier fix had
// touched. That is the #1292 story verbatim, which is why this axis is a registry and not a list of
// patched files. The question here is neither precision nor freshness: it is **is an elapsed time, or a
// real start instant, derivable from this incident at all?**
//
// #1480 adds a SECOND population to this same axis — a record whose source carries its two ends under a
// second apart (`utils.ts` `markZeroLengthResolvedIncidentsUnknown`, over every parser's output) — because the
// answer to that question is the same for both, so every file classified below treats them alike. The
// one place they must NOT be treated alike is the reader-facing note: #1390's says which end the shown
// instant marks is unestablished, and a zero-length source never said that. That population therefore
// also carries `zeroLengthRecord`, and a file branching on THAT is making a display choice, not a
// precision or freshness judgement — so it needs no fourth registry.
import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '../../..')
const ROOTS = ['worker/src', 'src', 'api']
// Any receiver, optional-chained or not. An earlier form named the receivers it expected
// (`incident|inc|i|e`) and so was blind to `rec.startedAt`, `a?.resolvedAt`, and every file under
// `src/hooks/` — the same shape of omission the registry exists to make impossible.
const CONSUMER = /\.incidents\b|\bincidents\s*[.[]|\??\.(?:duration|durationMin|startedAt|resolvedAt)\b/

/** Applies the rule: reads `derived` and changes behaviour. */
const APPLIERS = {
  'worker/src/withdrawn.ts': 'republishedId will not name a synthesized row as the replacement (#1951)',
  'worker/src/late-resolution.ts': '#1797 resolvedUpstream refuses one, so a synthesized row is never reported as still open in a past month\'s archive',
  'worker/src/sitemap-feed.ts': '#887 lastChangedAt skips its startedAt/resolvedAt — an anchor inside the day, at noon for the accruing day, so it would date the sitemap lastmod hours ahead',
  'worker/src/analysis-reads.ts': 'recentlyResolvedIncidents skips a derived incident (it can never have a recovered: marker or an analysis)',
  'worker/src/reddit.ts': '#1472 promoteIncidentWindows never makes one a window — its startedAt is an anchor inside a day, not the instant a post can be matched against',
  'worker/src/score.ts': 'excludes from the MTTR sample AND the Recovery default (carriesRecoveryTime)',
  'worker/src/incident-history.ts': 'never enters the no-TTL RAG corpus (buildHistoryRecord returns null)',
  'worker/src/monthly-archive.ts': 'kept out of countedCount (the published "avg recovery"), kept in totalMinutes',
  'worker/src/archive-patch.ts': '#1295 — the tag is the removal key: only a `status_history` row can be a duplicate of a feed row, so it decides what leaves a frozen archive',
  'worker/src/rss.ts': 'never emitted as a /feed resolved item — it was never announced as active',
  'worker/src/ai-analysis.ts': 'excluded from findSimilarIncidents, the LLM recovery-estimate grounding',
  'worker/src/growth-series.ts': 'not counted as an incident START on the outage-day axis',
  'worker/src/alerts.ts': 'cannot silence a real degraded alert, nor caption a 🟢 Recovered',
  'worker/src/recovery-mark.ts': 'isMarkableOnStatusEdge refuses one, so no recovered: marker and no "Recently Resolved" banner',
  'worker/src/utils.ts': 'incidentDay — the one place the derived day is preferred over the anchor',
  'src/utils/calendar.js': 'incidentLocalDay uses derivedDay (noon-UTC anchor), never the synthetic startedAt, when painting a status_history incident onto the calendar (#1400)',
  'src/utils/recovery.js': 'excluded from the dashboard Recovery card',
  'src/utils/incidentSort.js': 'getContextualTime flags dayOnly so the anchor is never minute-precise',
  'src/utils/incidentGrouping.js': 'never flap-grouped (a group range carries no dayOnly)',
  'src/utils/incidentNote.js': 'a status_history row gets incidents.derived.note, tested ahead of both startUnknown populations',
  'src/utils/affectedServices.js': 'anchorIncidentOf skips a status_history row: a still-open today-row (#1623) carries an estimated startedAt, so it never orders or dates an Affected now entry (#1959)',
  'api/_is-down/html-template.ts': 'date precision + excluded from the "average recovery time" line',
  'api/_is-down/incident-grouping.ts': 'never flap-grouped — SSR mirror of the SPA rule',
  'api/is-down-group.ts': 'says "down Xh that day", not "resolved after Xh"',
}

/** Carries the tag across a boundary. Must not test it — must not DROP it. */
const FORWARDERS = {
  'worker/src/incident-presence.ts': 'pageIncidents concatenates incidents and referenceIncidents unchanged (#1698)',
  'worker/src/index.ts': 'persists on /api/v1/status/:id; skips permanently-absent KV probes on /feed',
  'src/utils/archiveMerge.js': 'archive entry → live incident shape',
  'src/utils/liveIncidentRows.js': '#1338 a row is one member incident\'s fields whole (toLiveRow spread, replaced whole when a more open member joins); resolvedAt only orders two members of one event',
  'api/_is-down/family-incidents.ts': '#2209 a row keeps one member incident\'s fields whole, replaced whole when a more open member joins; resolvedAt only orders two members of one event',
  'src/utils/referenceIncidents.js': '#2027 a row is one reference incident\'s fields whole (toReferenceRow spread); it reads only id and status',
}

/** Cannot be reached by a derived incident, or reads nothing it could get wrong. Each reason is a
 *  property of the CODE, not a recollection — if one stops holding, its file moves to APPLIERS. */
const SAFE = {
  'worker/src/duration-audit.ts': 'compares served fields with explicit operator-pinned values; it verifies correction propagation rather than deriving provider-observed recovery samples',
  'worker/src/mistral-public-api.ts': 'PRODUCES incidents from the public API\'s `incidents.json`, and reads back only the ones it stored itself (#1510 Part E) — a derived incident never reaches it',
  // Producers — they build incidents from an upstream payload; a derived one never flows back in.
  'worker/src/parsers/betterstack.ts': 'PRODUCES them; the tag is stamped here',
  'worker/src/parsers/instatus.ts': 'producer — parses an upstream payload',
  'worker/src/parsers/datadog.ts': 'producer — parses an upstream payload',
  'worker/src/parsers/incident-io.ts': 'producer — parses an upstream payload',
  'worker/src/parsers/incident-io-proxy.ts': 'renders the provider\'s incident feed into page text for incident-io.ts to parse (#1752); it reads no measured field and stamps none',
  'worker/src/parsers/statuspage.ts': 'producer — parses an upstream payload',
  'worker/src/parsers/aws.ts': 'producer — parses an upstream payload',
  'worker/src/parsers/aistudio.ts': 'producer — parses an upstream payload',
  'worker/src/parsers/gcloud.ts': 'producer — parses an upstream payload',
  'worker/src/parsers/flashduty.ts': 'producer — parses an upstream payload',
  'worker/src/parsers/rootly.ts': 'producer — parses an upstream payload (#1381)',
  'worker/src/xai-regions.ts': 'xAI-only region collapsing; xAI is not a BetterStack service',
  'worker/src/services.ts': 'the orchestrator that CREATES them and computes the claim set',
  'worker/src/types.ts': 'declares the Incident shape, including the derived tag itself',

  // Active-only. #1623 — one synthesized row IS unresolved: today's, while its resource is down. Each
  // file below either skips it explicitly or reads it only as "a live outage exists", never its start.
  'worker/src/daily-summary.ts': 'reads the first non-resolved incident for an elapsed time, and skips a derived one (#1623) — its start is an estimate',
  'worker/src/ext-claude.ts': 'projects unresolved incidents, and recently resolved ones through analysis-reads.ts, for Claude ids only; no Better Stack service is one',
  'worker/src/statusline.ts': 'quotes the first non-resolved incident, and skips a derived one (#1623) — its title is ours',
  'worker/src/fallback.ts': 'gates on non-resolved incidents: a #1623 today-row correctly marks the service as carrying an outage; no time or text is read',
  'worker/src/incident-text.ts': 'skips resolved and derived (#1623) — a cause must be the provider\'s own live text',
  'worker/src/upstream-link.ts': 'consumes incident-text.ts causal incidents, which skip resolved and derived',
  'worker/src/shared-upstream.ts': '#1991 consumes incident-text.ts causal incidents, which skip resolved and derived',
  'worker/src/probe-outage.ts': 'asks fallback.ts hasActiveIncident whether the provider\'s page carries an open incident; reads no time',
  'worker/src/platform-monitor.ts': 'active incidents only, from non-Better-Stack sources',
  'worker/src/infra-status.ts': 'reads Cloudflare/Vercel/GitHub\'s own status responses (#1686), not our Incident type',
  'worker/src/alerted-gone.ts': 'tests only whether an announced incident id is on a card and reads title + finalStatus of an accumulator row (#1118); no start, duration or resolution time',
  'worker/src/prediction-snapshot.ts': 'stores the minutes a live incident had been open when it was analysed (#1695); it reaches a reader only inside a history record or ledger entry, and buildHistoryRecord refuses a derived incident',
  'worker/src/recovery-baseline.ts': 'reads only incident:history records (#1697), and buildHistoryRecord refuses a derived incident',
  'worker/src/reissued-duplicates.ts': '#1938 names a possible duplicate pair in the archive-ready notice and changes no figure; a status_history row has no ULID id, which the check requires of the re-issued one',
  'worker/src/latest-report.ts': 'copies a frozen monthly archive\'s per-service incident count and downtime total (#1711); it reads no incident list',
  'worker/src/report.ts': 'floors the crowd-report window at the earliest active start; a #1623 today-row\'s start is clamped inside its own local day',
  'src/utils/liveIncident.js': 'the shared "still carrying a live incident?" predicate — a #1623 today-row is one, and no time is read',
  'src/utils/regionStatus.js': 'active incidents only, for region-mapped services; no Better Stack service has a region map',
  'src/utils/constants.js': 'reads no incident field since #1191 — its fallback exclusion calls worker/src/fallback.ts hasActiveIncident. Matches only through JSDoc mentions of `.incidents`',
  'api/_is-down/region-status.ts': 'active incidents only, for region-mapped services; no Better Stack service has a region map',
  'api/is-down.ts': 'active-only for the verdict; the AI card joins incidents BY ID and a synthesized one is never analyzed (refreshOrReanalyze and the alert path skip it, #1623)',

  // Read a count, an id or a title — never a duration-as-recovery or a minute-precise timestamp.
  'worker/src/suppression.ts': 'matches by id/title to hide an entry',
  'worker/src/overrides.ts': 'operator-pinned durations keyed on an explicit incident id an operator typed; it corrects a duration, never reads one as a recovery time',
  'worker/src/alert-feed.ts': 'membership test by incident id against the alerted set; synthesis never alerts',
  'worker/src/upstream-feed.ts': 'non-carded upstream feeds; never sees a service incident list',
  'worker/src/withdrawal-log.ts': 'rows render from an incidents:withdrawn tombstone, which is keyed on the alerted:new marker synthesis never writes',
  'worker/src/probe-archival.ts': 'the incidentWindows param that would read a duration is passed by NO production caller (TODO #132) — wiring it means classifying this file again',
  'worker/src/prediction-accuracy.ts': 'every entry point returns early without an ai:analysis, and a synthesized incident is never analyzed',
  'src/locales/en.js': 'a flat key→string copy map; the match is a dotted i18n KEY, not a field read',
  'src/locales/ko.js': 'a flat key→string copy map; the match is a dotted i18n KEY, not a field read',
  'api/_is-down/upstream-note.ts': 'renders UpstreamLink records built by upstream-link.ts, which sources causal incidents from incident-text.ts — resolved skipped',
  'api/_is-down/shared-upstream-note.ts': '#1991 renders sharedUpstream groups built by shared-upstream.ts from incident-text.ts causal incidents — resolved and derived skipped',
  'worker/src/monthly-narrative.ts': 'names the divisor without asserting a cause for the excluded rows',
  'worker/src/weekly-briefing.ts': 'labels the figure "incident records", not events',
  'src/utils/recoveredGrouping.js': 'a rows EXISTENCE comes from the recovered: KV marker, and isMarkableOnStatusEdge (recovery-mark.ts) refuses to write one for a derived incident — so no row is ever built',
  'src/components/IncidentTimeline.jsx': 'renders the timeline it is given; the note prop covers the empty case',
  'src/components/AnalysisModal.jsx': 'renders an AI analysis, which a synthesized incident never has',
  'src/utils/analysisGroups.js': 'matches services to an AI analysis by its incident id, which a synthesized incident never has',
  'src/components/RecentUserReports.jsx': 'user-submitted reports, not provider incidents',
  'src/components/Sidebar.jsx': 'active incident count only',
  'src/components/Topbar.jsx': 'active incident count only',
  'src/components/SkeletonUI.jsx': 'loading placeholder — renders no real incident data',
  'src/pages/Settings.jsx': 'subscription toggles keyed on service id',
  'src/pages/Uptime.jsx': 'uptime figures, not incident measurements',
  'worker/src/parse-failure-log.ts': '#1234 — counts SOURCE-READ failures by reason; stores strings and integers and reads no incident field. Matches only through a doc mention of gcloud\'s incidents.json endpoint',
  'api/_is-down/seo-content.ts': 'static per-service SEO copy',
  'api/_methodology/html-template.ts': 'static prose describing the Score',

  // Guarded at the render layer, pinned separately by derived-date-precision-wiring.test.js.
  'src/pages/Incidents.jsx': 'passes dayOnly + the derived note; pinned by the precision-wiring scan',
  'src/utils/groupLabels.js': 'formats a group row\'s range and badge (#1623); a multi-day outage group states days only, from the day each row carries',
  'src/utils/incidentFilter.js': 'the Incidents list filter (#1622, moved out of Incidents.jsx): service id, `tierStatus`, and a period cutoff on `startedAt` — a derived anchor sits inside its own day, so the cutoff is at most a day off and never publishes the anchor',
  'src/pages/ServiceDetails.jsx': 'passes dayOnly + the derived note; pinned by the precision-wiring scan',
  'src/pages/Overview.jsx': 'passes dayOnly; pinned by the precision-wiring scan',
}

// ── #1384 retainedBridge axis — same file list, different question (see header) ──────────────────

/** Applies the rule: excludes a `retainedBridge` incident from a "fresh/current/should-I-act-on-this"
 *  judgment, while still letting DISPLAY/SCORE surfaces show it normally (that is the bridge's whole
 *  point — KNOWN LIMIT 1 in services.ts). Each entry names which round of #1384 review found it. */
const RB_APPLIERS = {
  'worker/src/reddit.ts': '#1472 promoteIncidentWindows excludes it — a bridged incident left open would be an unbounded window matching every later Reddit post',
  'worker/src/monthly-archive.ts': 'prunePhantomIncidents: counted in liveIds (guard 2, protects its OWN row) but excluded from oldestLiveStart (guard 3, cannot vouch for OTHER rows) — round 4 then round 5',
  'worker/src/ai-analysis.ts': 'refreshOrReanalyze excludes it from the active-incident set — no recurring re-analysis on a frozen snapshot — round 6',
  'worker/src/rss.ts': 'buildFeedWithMeta never emits it as an active RSS/Slack item — round 6',
  'worker/src/alerts.ts': 'buildIncidentAlerts excludes it from the NEW-incident trigger only, not the RESOLVED branch — round 7',
  'worker/src/report.ts': 'reportWindowFloor excludes it from the Math.min earliest-active-start computation — round 8',
  'worker/src/withdrawn.ts': 'withdrawalHold excludes it from its "incident running" check — round 9',
  'worker/src/recovery-mark.ts': 'isMarkableOnStatusEdge refuses one — no re-lit "Recently Resolved" banner on every unrelated recovery — round 9 (structural pass)',
  'worker/src/fallback.ts': 'hasActiveIncident excludes it — a stale ghost cannot permanently block a fallback recommendation — round 9 (structural pass)',
  'worker/src/ext-claude.ts': 'popupIncidents excludes it from the popup\'s "current issue" list — round 9 (structural pass)',
  'worker/src/incident-text.ts': 'causalIncidents excludes it — a stale ghost cannot lend its text to an upstream-attribution claim about right now — round 9 (structural pass)',
}

/** Carries the tag across a boundary. Must not test it — must not DROP it, where dropping would hide
 *  the incident from a surface that legitimately wants to keep showing it (display/score). */
const RB_FORWARDERS = {
  'worker/src/incident-presence.ts': 'pageIncidents concatenates incidents and referenceIncidents unchanged (#1698)',
  'worker/src/index.ts': '/api/status serializes the whole Incident (including the tag) for SPA/is-down display — the accepted KNOWN LIMIT 1 surface; the judgment call sites this file feeds already route through the now-fixed functions above',
  'src/utils/archiveMerge.js': 'archive entry → live incident shape — moot in practice: a MonthlyIncidentEntry (the archive shape) never carries the tag in the first place (see the SAFE reason on archive-patch.ts below), so there is nothing to forward or drop',
  'src/utils/liveIncidentRows.js': '#1338 a row is one member incident\'s fields whole, tag included; it makes no is-this-current judgment — resolvedAt only orders two members of one event',
  'api/_is-down/family-incidents.ts': '#2209 a row keeps one member incident\'s fields whole; it makes no is-this-current judgment — resolvedAt only orders two members of one event',
  'src/utils/referenceIncidents.js': '#2027 a row is one reference incident\'s fields whole, tag included; it reads only id and status and makes no is-this-current judgment',
}

/** Cannot make a wrong "is this fresh" judgment, or reads nothing it could get wrong. Each reason is
 *  a property of the CODE, not a recollection — if one stops holding, its file moves to RB_APPLIERS. */
const RB_SAFE = {
  'worker/src/duration-audit.ts': 'checks the values currently served for approved incident ids, including historical records; it makes no judgment about current provider-source freshness',
  'worker/src/late-resolution.ts': '#2259 takes one on purpose: it compares the row with the same id in that month\'s archive, and makes no is-this-current judgment',
  'worker/src/sitemap-feed.ts': '#887 takes the latest instant as a sitemap lastmod; a bridged row\'s timestamps are real and are what the page shows, and it makes no is-this-current judgment',
  'worker/src/analysis-reads.ts': 'reads only the ai:analysis and recovered: keys of the incidents it selects — ai-analysis.ts never analyzes a retainedBridge incident and isMarkableOnStatusEdge never marks one, so a bridged row has them only from a resolution under its retiring source, a genuine recent one',
  'worker/src/mistral-public-api.ts': 'PRODUCES incidents from the public API and reads back only the ones it stored itself; never sees the retainedBridge tag',
  // Producers + the creator/declarer — retainedBridge is stamped ONLY inside
  // mergeRetainedIncidentHistory (services.ts); no parser ever produces it, and xAI has no migration bridge.
  'worker/src/parsers/betterstack.ts': 'producer — parses an upstream payload, never stamps retainedBridge',
  'worker/src/parsers/instatus.ts': 'producer — parses an upstream payload, never stamps retainedBridge',
  'worker/src/parsers/datadog.ts': 'producer — parses an upstream payload, never stamps retainedBridge',
  'worker/src/parsers/incident-io.ts': 'producer — parses an upstream payload, never stamps retainedBridge',
  'worker/src/parsers/incident-io-proxy.ts': 'renders the provider\'s incident feed into page text (#1752); it reads no incident and makes no freshness judgment',
  'worker/src/parsers/statuspage.ts': 'producer — parses an upstream payload, never stamps retainedBridge',
  'worker/src/parsers/aws.ts': 'producer — parses an upstream payload, never stamps retainedBridge',
  'worker/src/parsers/aistudio.ts': 'producer — parses an upstream payload, never stamps retainedBridge',
  'worker/src/parsers/gcloud.ts': 'producer — parses an upstream payload, never stamps retainedBridge',
  'worker/src/parsers/flashduty.ts': 'producer — parses an upstream payload, never stamps retainedBridge',
  'worker/src/parsers/rootly.ts': 'producer — parses an upstream payload, never stamps retainedBridge',
  'worker/src/xai-regions.ts': 'xAI-only region collapsing; xAI has no migration bridge configured',
  'worker/src/services.ts': 'the orchestrator that STAMPS the tag in mergeRetainedIncidentHistory — the source of truth, not a consumer of it',
  'worker/src/types.ts': 'declares the Incident shape, including the retainedBridge tag itself',

  // Durable-archive consumers — MonthlyIncidentEntry/MonthlyIncidents never carry the tag: the write
  // path (monthly-archive.ts accumulateMonthlyIncidents) constructs the stored record via an explicit
  // field allowlist that does not include it, and the type declares no such field. Nothing to forward.
  'worker/src/archive-patch.ts': 'operates on the durable MonthlyIncidentEntry shape, which never carries retainedBridge (field-allowlist write in monthly-archive.ts)',
  'worker/src/growth-series.ts': 'operates on the durable MonthlyIncidents shape, which never carries retainedBridge (same field-allowlist reason)',
  'worker/src/monthly-narrative.ts': 'svc.incidents here is a COUNT (a number), not the live array — durable report data',
  'worker/src/weekly-briefing.ts': 'parseMonthlyIncidents reads the durable MonthlyIncidentEntry[] shape, which never carries retainedBridge',

  // Display/Score surfaces where showing a retainedBridge incident IS the intended behavior — KNOWN
  // LIMIT 1 (services.ts) documents this as the accepted trade, not an oversight.
  'worker/src/score.ts': 'intentionally SCORES it — the bridge exists specifically to keep contributing it to the rolling window (KNOWN LIMIT 1)',
  'worker/src/daily-summary.ts': 'reads the first non-resolved incident for DISPLAY in the daily Discord summary — showing it as ongoing is the accepted trade, not a freshness bug (verified live, round 7/8 sweeps)',
  'worker/src/statusline.ts': 'reads the first non-resolved incident for DISPLAY on the CLI status line — same accepted trade as daily-summary.ts',
  'src/utils/liveIncident.js': 'the shared SPA "still carrying a live incident?" display predicate — no push/alert capability lives in the frontend',
  'src/utils/affectedServices.js': 'a display ordering over the open incidents on a card; it makes no freshness judgment, and no push/alert capability lives in the frontend (#1959)',
  'src/utils/regionStatus.js': 'active-incidents-only DISPLAY helper — matches the accepted KNOWN LIMIT 1 trade',
  'src/utils/constants.js': 'reads no incident field since #1191 — worker/src/fallback.ts hasActiveIncident (an RB applier) does. Matches only through JSDoc mentions',
  'api/_is-down/region-status.ts': 'Edge SSR mirror of regionStatus.js — same DISPLAY reasoning',
  'api/is-down.ts': '#1831 renders the fallbacks the Worker view computed (fallback.ts hasActiveIncident, an RB applier); it joins the AI card to incidents by id for DISPLAY only',
  'src/components/Sidebar.jsx': 'active incident COUNT for display only — showing it counted is the accepted trade',
  'src/components/Topbar.jsx': 'active incident COUNT for display only — showing it counted is the accepted trade',
  'src/utils/calendar.js': 'real, exact timestamps paint the correct calendar day already — displaying it is the accepted trade, not a freshness concern',
  'worker/src/utils.ts': 'incidentDay prefers derivedDay only for status_history — a retainedBridge incident has a real startedAt, so ordinary day-bucketing is already correct',

  // Precision-only concern (status_history axis), unrelated to freshness — a retainedBridge incident
  // carries a REAL, exact timestamp, so these files' existing dayOnly/precision logic already treats
  // it correctly as an ordinary incident; there is no freshness judgment in any of them to guard.
  'src/utils/recovery.js': 'excludes status_history by derived tag only — a retainedBridge incident has a real recovery time and is correctly included',
  'src/utils/incidentSort.js': 'dayOnly / same-day-order logic keys on derived === status_history only — a real timestamp needs no such handling',
  'src/utils/incidentGrouping.js': 'flap-grouping precision logic keys on derived === status_history only — a real timestamp needs no such handling',
  'src/utils/incidentNote.js': 'picks a note by tag only; a retainedBridge row is a real incident whose note choice is the same as any other',
  'api/_is-down/html-template.ts': 'isDailyRecordIncident keys on derived === status_history only — a real timestamp needs no such handling',
  'api/_is-down/incident-grouping.ts': 'same-day-order precision logic keys on derived === status_history only — a real timestamp needs no such handling',
  'api/is-down-group.ts': 'day-bucket formatting keys on derived === status_history only — a real timestamp needs no such handling',
  'src/pages/Incidents.jsx': 'passes dayOnly, computed from derived === status_history only — moot for a real timestamp',
  'src/utils/groupLabels.js': 'formats a group row; branches on no freshness flag',
  'src/utils/incidentFilter.js': 'filters by service id, status and period; it branches on no freshness flag — a bridged incident is filtered exactly as it was inside Incidents.jsx before #1622 moved this out',
  'src/pages/ServiceDetails.jsx': 'passes dayOnly, computed from derived === status_history only — moot for a real timestamp',
  'src/pages/Overview.jsx': 'passes dayOnly, computed from derived === status_history only — moot for a real timestamp',

  // Id/title-keyed operator actions and downstream-of-an-already-fixed-gate reads — none make an
  // independent freshness judgment of their own.
  'worker/src/suppression.ts': 'matches by id/title, which a retainedBridge entry carries normally — not a freshness judgment',
  'worker/src/alerted-gone.ts': 'counts a bridged entry as carried: a ghost is shown on the card, so it is not the dropped-from-the-card case #1118 reports (pinned in alerted-gone.test.ts; #1384 KNOWN LIMIT 1)',
  'worker/src/prediction-snapshot.ts': 'builds a snapshot of the one incident the analysis call hands it and lists no incidents, so a bridged entry is not a case it can mishandle — not a freshness judgment (#1695)',
  'worker/src/recovery-baseline.ts': 'summarises resolved history records (#1697), deduplicated by incident id — not a freshness judgment',
  'worker/src/reissued-duplicates.ts': '#1938 reads stored archive rows, which never carry retainedBridge, and only names a pair; it is not a freshness judgment',
  'worker/src/latest-report.ts': 'copies a frozen monthly archive\'s per-service totals (#1711); it lists no incidents — not a freshness judgment',
  'worker/src/overrides.ts': 'operator-pinned durations keyed on an explicit incident id an operator typed — not a freshness judgment',
  'worker/src/alert-feed.ts': 'only relays alerts buildIncidentAlerts already decided to send — inherits that fix, no independent leak (verified round 8)',
  'worker/src/upstream-feed.ts': 'non-carded upstream feeds; never sees a service incident list',
  'worker/src/withdrawal-log.ts': 'rows render from a tombstone that only exists because withdrawalHold (now fixed) let the withdrawal through',
  'worker/src/probe-archival.ts': 'the incidentWindows param that would read anything is passed by NO production caller (TODO #132)',
  'worker/src/upstream-link.ts': 'consumes incident-text.ts\'s causalIncidents, which already excludes retainedBridge before this file sees it',
  'worker/src/shared-upstream.ts': '#1991 consumes incident-text.ts\'s causalIncidents, which already excludes retainedBridge before this file sees it',
  'worker/src/probe-outage.ts': 'asks fallback.ts hasActiveIncident, which excludes it',
  'worker/src/incident-history.ts': 'both callers already gate it before calling buildHistoryRecord — recovery-mark.ts\'s isMarkableOnStatusEdge refuses it, and alerts.ts\'s alerted:res: path only ever processes ids legitimately tracked start-to-finish',
  'worker/src/prediction-accuracy.ts': 'every entry point returns early without an ai:analysis — ai-analysis.ts (fixed) never analyzes a retainedBridge incident, so one is never present',
  'src/components/AnalysisModal.jsx': 'renders an AI analysis, which a retainedBridge incident never has (ai-analysis.ts excludes it from analysis entirely)',
  'src/utils/analysisGroups.js': 'matches services to an AI analysis by its incident id; a retainedBridge copy carrying that id is the same incident',
  'src/utils/recoveredGrouping.js': 'a row\'s existence comes from the recovered: KV marker, which recovery-mark.ts (now fixed) refuses to write for a retainedBridge incident',

  // Reads nothing that could be wrong either way.
  'worker/src/platform-monitor.ts': 'reads Atlassian\'s OWN meta-status response, not our Incident type at all — a structural regex match, not a real consumer',
  'worker/src/infra-status.ts': 'reads Cloudflare/Vercel/GitHub\'s own status responses (#1686), not our Incident type — a structural regex match',
  'worker/src/parse-failure-log.ts': 'counts SOURCE-READ failures by reason; reads no incident field at all',
  'src/locales/en.js': 'a flat key→string copy map; the match is a dotted i18n KEY, not a field read',
  'src/locales/ko.js': 'a flat key→string copy map; the match is a dotted i18n KEY, not a field read',
  'api/_is-down/seo-content.ts': 'static per-service SEO copy, no logic',
  'api/_methodology/html-template.ts': 'static prose describing the Score, no logic',
  'api/_is-down/upstream-note.ts': 'renders UpstreamLink records sourced from incident-text.ts\'s causalIncidents, already excluded there',
  'api/_is-down/shared-upstream-note.ts': '#1991 renders sharedUpstream groups sourced from incident-text.ts\'s causalIncidents, already excluded there',
  'src/components/IncidentTimeline.jsx': 'renders whatever timeline it is given; an empty one is already handled as the empty case',
  'src/components/RecentUserReports.jsx': 'user-submitted reports, not provider incidents',
  'src/components/SkeletonUI.jsx': 'loading placeholder — renders no real incident data',
  'src/pages/Settings.jsx': 'subscription toggles keyed on service id',
  'src/pages/Uptime.jsx': 'uptime figures, not incident measurements',
}


// ── #1390 startUnknown axis — same file list, third question (see header) ───────────────────────────

/** Applies the rule: reads `startUnknown` and refuses to derive an elapsed time, or discloses that the
 *  start is an anchor. Each entry names what round 1 of #1390 found, where it found one. */
const SU_APPLIERS = {
  'worker/src/duration-audit.ts': 'compareDurationRow returns unknown for startUnknown without an approved start in the same month, so an anchor alone cannot establish recovery or clear a warning',
  'worker/src/utils.ts': 'markZeroLengthResolvedIncidentsUnknown STAMPS the flag; it reads it only to skip a #1390-anchored row, whose collapsed startedAt === resolvedAt would otherwise match the zero-length predicate and re-wrap an already-correct record, costing fetchService its array-identity fast path. Also hosts isTimeOrderImpossible and incidentDay, which bucket by an anchor that is a real instant whichever end of the outage it marks',
  'worker/src/reddit.ts': '#1472 promoteIncidentWindows excludes it — neither timestamp is a real start, so no post can be matched against its span',
  'worker/src/score.ts': 'carriesRecoveryTime excludes it from the Recovery SAMPLE, not just the durations — otherwise the default scores Recovery 0 instead of abstaining at 15 (round 1, reproduced at -19 Score)',
  'worker/src/incident-history.ts': 'buildHistoryRecord returns null — a 0-minute row in the no-TTL corpus grades every prediction as over-predicted and grounds the next estimate',
  'worker/src/monthly-archive.ts': 'kept out of countedCount (the published "avg recovery" divisor) and out of longest; the reconstructed duration is null, never minutesToDurationString(0) = "0h 0m"; the flag itself survives the freeze',
  'worker/src/recovery-mark.ts': 'markIncidentResolved writes no duration — formatDuration over a zero-length interval floors to the same 1m the repair removed (round 1, reproduced on the KV marker)',
  'worker/src/rss.ts': 'the resolved item publishes no predicted-vs-actual line — durationMinOf over the anchored pair is 0, which would grade a real AI estimate against a duration we declined to state, in a public feed',
  'src/utils/incidentSort.js': 'sumGroupDuration counts it as unknownCount rather than letting it fall through to hasOngoing, and groupDurationText states the absence — a group of entirely resolved incidents read "Ongoing" before (round 1, executed)',
  'src/utils/incidentNote.js': 'THE discriminator — gives a zeroLengthRecord row its own note instead of the #1390 one, which claims the provider published a recovery before the start; order is load-bearing because a zero-length record carries both flags',
  'src/pages/Overview.jsx': 'the flap-group label states the unknown rather than falling through to the ongoing label',
  'worker/src/monthly-narrative.ts': 'selectIncidentCandidates skips it — formatDurationLabel would call a resolved row with durationMin 0 "ongoing", the same mislabel sumGroupDuration was fixed for, and the prompt orders the model to copy durationLabel VERBATIM into the published report',
  'worker/src/parsers/incident-io.ts': 'PRODUCES it — correctIncidentIoImpossibleTimes stamps the flag on its anchored path — and #2044 preferEarlierImpactStart skips a flagged row, whose startedAt is an anchor on its own resolvedAt and has no earlier post to move from',
  'worker/src/overrides.ts': '#2162 clears the flag (and zeroLengthRecord) only on a row whose override states a start in the row\'s own month — the start is then the operator\'s, not an anchor; without a stated start it keeps the flag, because pinning a duration onto an anchor shifts both endpoints',
  'api/_is-down/html-template.ts': 'states the duration unknown rather than dropping the field, and discloses that no usable time range was available — it does NOT claim which end of the outage the shown instant marks, because nothing establishes that (see the startUnknown doc in worker/src/types.ts)',
}

/** Carries the flag across a boundary. Must not test it — must not DROP it. */
const SU_FORWARDERS = {
  'worker/src/index.ts': 'the /api/v1/status/:id field allowlist emits it — the #1292 precedent verbatim: without it the one PUBLIC surface hands a consumer a synthetic start with no way to apply the rule the rest of the codebase applies',
  'worker/src/services.ts': 'calls the producer AND forwards: mergeRetainedIncidentHistory rebuilds an Incident from a stored MonthlyIncidentEntry via `carriedIncidentTags`, pinned by retained-tag-forwarding.test.ts against the stored type\'s own field list. It sat in SAFE as "the orchestrator, not a consumer" while that rebuild silently dropped the flag. Scope, stated: that pin covers THIS forwarder only — src/utils/archiveMerge.js rehydrates the same stored type in a bundle that cannot import the helper, and carries the tags inline',
  'src/utils/archiveMerge.js': 'archive entry → live incident shape: forwards startUnknown and leaves duration undefined rather than re-stating the stored 0 as "0m". It carries its tags INLINE — the worker-side carriedIncidentTags cannot cross the bundle boundary',
}

/** Cannot be reached by an anchored incident, or reads nothing it could get wrong. Each reason is a
 *  property of the CODE, not a recollection — if one stops holding, its file moves to SU_APPLIERS. */
const SU_SAFE = {
  'worker/src/late-resolution.ts': '#1797 the live startedAt only picks which archive month to read; the times it reports come from the stored row and the upstream resolvedAt',
  'worker/src/sitemap-feed.ts': '#887 derives no elapsed time; an anchored row\'s startedAt is collapsed onto its resolvedAt, a real instant, so the latest-instant maximum is the same with or without it',
  'worker/src/incident-presence.ts': 'pageIncidents concatenates two lists; reads no time and no duration (#1698)',
  'src/utils/liveIncidentRows.js': '#1338 derives no elapsed time; resolvedAt only orders two members of one event, and a row carries one member\'s fields whole, flag included',
  'api/_is-down/family-incidents.ts': '#2209 derives no elapsed time; resolvedAt only orders two members of one event',
  'src/utils/referenceIncidents.js': '#2027 derives no elapsed time; a row carries one reference incident\'s fields whole, flag included, and only id and status are read',
  'worker/src/mistral-public-api.ts': 'PRODUCES incidents from the public API and reads back only the ones it stored itself; never reads the startUnknown flag',
  'worker/src/parsers/incident-io-proxy.ts': 'renders the provider\'s incident feed into page text (#1752); it derives no elapsed time and stamps no flag — the repair above runs on what it renders',
  'worker/src/parsers/betterstack.ts': 'producer — parses an upstream payload, never stamps startUnknown',
  'worker/src/parsers/instatus.ts': 'producer — parses an upstream payload, never stamps startUnknown',
  'worker/src/parsers/datadog.ts': 'producer — parses an upstream payload, never stamps startUnknown',
  'worker/src/parsers/statuspage.ts': 'producer — parses an upstream payload, never stamps startUnknown',
  'worker/src/parsers/aws.ts': 'producer — parses an upstream payload, never stamps startUnknown',
  'worker/src/parsers/aistudio.ts': 'producer — parses an upstream payload, never stamps startUnknown',
  'worker/src/parsers/gcloud.ts': 'producer — parses an upstream payload, never stamps startUnknown',
  'worker/src/parsers/flashduty.ts': 'producer — parses an upstream payload, never stamps startUnknown',
  'worker/src/parsers/rootly.ts': 'producer — parses an upstream payload, never stamps startUnknown',
  'worker/src/types.ts': 'declares the Incident shape, including the startUnknown flag itself',
  'src/pages/Incidents.jsx': 'renders whatever note incidentNote() picks; it branches on no flag of its own',
  'src/utils/groupLabels.js': 'formats a group row\'s range; it derives no elapsed time',
  'src/utils/incidentFilter.js': 'reads `startedAt` only to compare with the period cutoff; it derives no elapsed time and states no start instant',
  'src/pages/ServiceDetails.jsx': 'same — the note choice moved to incidentNote(), which is the SU_APPLIER',
  'worker/src/xai-regions.ts': 'mergeXaiRegionalIncidents runs inside the parser leg, before #1480\'s step in fetchService stamps anything — so the duration it recomputes from a pair is never one this flag has blanked',

  // Active-only. An anchored incident is `resolved` by construction — the flag is only ever set on a
  // record that published a `resolved_at`.
  'worker/src/daily-summary.ts': 'reads only the first non-resolved incident',
  'worker/src/ext-claude.ts': 'projects unresolved incidents, and a resolved one only with an analysis resolvedAt — which markIncidentResolved stamps none for this shape',
  'worker/src/analysis-reads.ts': 'reads an incident resolvedAt only as a 3h cutoff and an analysis resolvedAt only as present-or-not; derives no elapsed time or start',
  'worker/src/statusline.ts': 'reads the first non-resolved incident',
  'worker/src/fallback.ts': 'gates on non-resolved incidents',
  'worker/src/incident-text.ts': 'skips resolved — a cause must be live',
  'worker/src/upstream-link.ts': 'consumes incident-text.ts causal incidents, which skip resolved',
  'worker/src/shared-upstream.ts': '#1991 consumes incident-text.ts causal incidents, which skip resolved',
  'worker/src/probe-outage.ts': 'asks only whether an incident is open; derives no elapsed time from one',
  'worker/src/platform-monitor.ts': 'reads Atlassian\'s own meta-status response, not our Incident type',
  'worker/src/infra-status.ts': 'reads Cloudflare/Vercel/GitHub\'s own status responses (#1686), not our Incident type',
  'worker/src/alerted-gone.ts': 'tests only whether an announced incident id is listed on a card (#1118); it never reads a start, an elapsed time or a resolution time',
  'worker/src/prediction-snapshot.ts': 'a startUnknown incident is refused by buildHistoryRecord, so no snapshot of it reaches the corpus or the ledger (#1695)',
  'worker/src/recovery-baseline.ts': 'reads only incident:history records, which buildHistoryRecord writes only with a trustworthy start; a zero-length legacy record is excluded (#1697)',
  'worker/src/reissued-duplicates.ts': '#1938 names a possible duplicate pair for the operator to check against the provider; no figure is computed from startedAt, so a startUnknown anchor can at worst add a pair to that list',
  'worker/src/latest-report.ts': 'copies the archive\'s already-computed downtime total (#1711); it derives no elapsed time itself',
  'worker/src/report.ts': 'active incidents only',
  'src/utils/liveIncident.js': 'the shared "still carrying a live incident?" predicate — active only',
  'src/utils/affectedServices.js': 'reads `startedAt` only to order open incidents and derives no elapsed time; a startUnknown row is resolved by construction, so it is never an anchor (#1959)',
  'src/utils/regionStatus.js': 'active incidents only',
  'src/utils/constants.js': 'reads no incident field since #1191; matches only through JSDoc mentions',
  'api/_is-down/region-status.ts': 'active incidents only',
  'api/is-down.ts': 'active-only for the verdict; the AI card joins by incident id and an anchored one is never analyzed fresh',

  // Already require a truthy `duration`, which an anchored incident does not have — so the wrong
  // derivation is unreachable, not merely unlikely.
  'src/utils/recovery.js': 'the dashboard Recovery card filters `i.duration && i.duration !== "0m"` before parsing, so an anchored incident contributes nothing and cannot move the median',
  'api/is-down-group.ts': 'renders a duration only when the incident carries one',
  'worker/src/alerts.ts': 'the Resolved embed prints a duration only when `inc.duration` is truthy; every other read is of `startedAt` as an ORDERING key (age, hold windows), where the anchor is a real instant',
  'worker/src/ai-analysis.ts': 'the history grounding reads the corpus buildHistoryRecord already refuses to write, and the incident-list prompt line renders `i.duration ?? "unknown duration"`',

  // Precision/day-bucketing only. The anchor is a REAL published instant (the recovery), not a
  // synthesized one like `status_history`'s — so day-level placement is true, and no elapsed time is
  // derived. If any of these starts computing a duration from the pair, it moves to SU_APPLIERS.
  'src/utils/calendar.js': 'incidentLocalDay buckets the anchor to a local day; the anchor is a real instant the provider published about this incident, so the cell it paints is a day the service was down — which end it marks does not change that',
  'src/utils/incidentGrouping.js': 'flap-grouping keys on title + day; it derives no duration of its own (the group total comes from sumGroupDuration, which is an SU_APPLIER)',
  'api/_is-down/incident-grouping.ts': 'derives no duration; it buckets by title + day and pushes the SAME incident objects into `entries` (line 214), so the flag survives by reference. It DECLARES the field for the #1292 reason — an undeclared optional lets the weak-type check prove html-template.ts\'s guards can never fire — and that declaration is not a code read, which is why this is SAFE rather than a forwarder',
  'worker/src/growth-series.ts': 'counts an incident on the outage-day axis; the anchor day is a day the service was down, so counting it is true — it derives no duration',

  // Id/title-keyed, count-only, or downstream of an already-guarded gate.
  'worker/src/suppression.ts': 'matches by id/title to hide an entry',
  'worker/src/withdrawn.ts': 'tombstones keyed on the alerted:new marker; nothing reads a duration',
  'worker/src/withdrawal-log.ts': 'rows render from a tombstone; no duration is derived',
  'worker/src/alert-feed.ts': 'membership test by incident id against the alerted set',
  'worker/src/upstream-feed.ts': 'non-carded upstream feeds; never sees a service incident list',
  'worker/src/archive-patch.ts': 'corrects a FROZEN archive using the builder\'s own functions; the startUnknown rows it may carry are excluded by monthly-archive.ts\'s own aggregation, which this file reuses rather than reimplements',
  'worker/src/probe-archival.ts': 'the incidentWindows param that would read a duration is passed by NO production caller (TODO #132)',
  'worker/src/weekly-briefing.ts': 'reads the durable MonthlyIncidentEntry[] counts, not a derived elapsed time',
  'worker/src/parse-failure-log.ts': 'counts SOURCE-READ failures by reason; reads no incident field',
  'worker/src/prediction-accuracy.ts': 'every entry point returns early when the analysis carries no `resolvedAt` (computePredictionOutcome), and markIncidentResolved refuses to stamp one for this shape — the same upstream-predicate property the other two axes rest on, not a claim about a different gate',
  'src/utils/recoveredGrouping.js': 'a row exists only because of the recovered: KV marker, and markIncidentResolved writes none for this shape. It does NOT read the marker\'s duration field — it subtracts the incident\'s own timestamp pair — so withholding the marker is what makes it safe, not clearing a field',
  'src/components/AnalysisModal.jsx': 'the predicted-vs-actual line comes from prediction-accuracy.ts, which returns early without a stamped analysis resolvedAt — and markIncidentResolved stamps none for this shape',
  'src/utils/analysisGroups.js': 'reads only the incident id and startedAt for card order, never a duration',
  'src/components/IncidentTimeline.jsx': 'renders the timeline it is given; the note prop covers the empty case',
  'src/components/RecentUserReports.jsx': 'user-submitted reports, not provider incidents',
  'src/components/Sidebar.jsx': 'active incident count only',
  'src/components/Topbar.jsx': 'active incident count only',
  'src/components/SkeletonUI.jsx': 'loading placeholder — renders no real incident data',
  'src/pages/Settings.jsx': 'subscription toggles keyed on service id',
  'src/pages/Uptime.jsx': 'uptime figures, not incident measurements',
  'src/locales/en.js': 'a flat key→string copy map; the match is a dotted i18n KEY, not a field read',
  'src/locales/ko.js': 'a flat key→string copy map; the match is a dotted i18n KEY, not a field read',
  'api/_is-down/seo-content.ts': 'static per-service SEO copy',
  'api/_methodology/html-template.ts': 'static prose describing the Score',
  'api/_is-down/upstream-note.ts': 'renders UpstreamLink records sourced from causal incidents, which skip resolved',
  'api/_is-down/shared-upstream-note.ts': '#1991 renders sharedUpstream groups sourced from causal incidents, which skip resolved',
}

function consumers() {
  const found = []
  for (const root of ROOTS) {
    const walk = (dir) => {
      for (const e of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
        const rel = `${dir}/${e.name}`
        if (e.isDirectory()) { if (e.name !== '__tests__' && e.name !== 'node_modules') walk(rel); continue }
        if (!/\.(ts|js|jsx)$/.test(e.name) || e.name.includes('.test.')) continue
        if (CONSUMER.test(fs.readFileSync(path.join(ROOT, rel), 'utf-8'))) found.push(rel)
      }
    }
    walk(root)
  }
  return found.sort()
}

describe('#1292 — every incident-field consumer is classified', () => {
  const all = consumers()

  it('finds the consumers (the scan is not vacuous)', () => {
    // Pinned at the count the widened detector finds, not a loose floor: the failure this whole file
    // guards against is the SCAN going quiet, and a floor of 40 stays green while a narrowed regex
    // drops 30 files. A legitimate change moves this number in the same diff.
    // 72 → 73: #1381 added worker/src/parsers/rootly.ts, a producer (classified SAFE alongside the
    // other parsers). Moving it in the same diff is the point — the number is the scan's own health.
    // 74 → 75: #1480 added src/utils/incidentNote.js, which took the note choice out of both pages —
    // so it is the SU_APPLIER and the two pages became SU_SAFE in the same diff.
    // 75 → 76: #1510 added worker/src/mistral-public-api.ts, which counts a public API's listed
    // incidents and is SAFE on all three axes.
    // 76 → 77: #1622 moved the Incidents list filter into src/utils/incidentFilter.js, SAFE on all three.
    // 77 → 78: #1623 added src/utils/groupLabels.js, SAFE on all three.
    // 78 → 79: #1686 added worker/src/infra-status.ts, which reads third-party status responses; SAFE on all three.
    // 79 → 80: #1118 added worker/src/alerted-gone.ts, which tests an incident id against a card's list; SAFE on all three.
    // 80 → 81: #1695 added worker/src/prediction-snapshot.ts, which records one incident's analysis-time inputs; SAFE on all three.
    // 81 → 82: #1698 added worker/src/incident-presence.ts, which concatenates incidents and referenceIncidents.
    // 82 → 83: #1697 added worker/src/recovery-baseline.ts, which summarises history records; SAFE on all three.
    // 83 → 84: #1711 added worker/src/latest-report.ts, which copies archive totals; SAFE on all three.
    // 84 → 85: #1752 added worker/src/parsers/incident-io-proxy.ts, which renders the incident feed into page text; SAFE on all three.
    // 85 → 86: #1772 moved src/utils/predictionAccuracy.js to worker/src/prediction-accuracy.ts and added worker/src/analysis-reads.ts.
    // 86 → 87: #1797 added worker/src/late-resolution.ts, which matches live resolved incidents to a past month's archive rows.
    // 87 → 88: #887 added worker/src/sitemap-feed.ts, which takes a service's latest incident instant as its sitemap lastmod.
    // 89 → 90: #1938 added worker/src/reissued-duplicates.ts, which names a possible duplicate pair in the archive-ready notice; SAFE on all three.
    // 94 → 95: #2027 made src/utils/referenceIncidents.js read incidents' ids; FORWARDER on all three.
    expect(all.length, 'the detector drifted — it no longer matches what it did when this was pinned').toBe(98)
  })

  it('leaves none unclassified', () => {
    const known = new Set([...Object.keys(APPLIERS), ...Object.keys(FORWARDERS), ...Object.keys(SAFE)])
    const unclassified = all.filter((f) => !known.has(f))
    expect(unclassified,
      'a new consumer of incident measurements appeared. Classify it: does it apply the derived rule, ' +
      'forward the tag, or is it safe by construction? Rounds 5-8 of #1292 were all files nobody classified.',
    ).toEqual([])
  })

  it('lists no file that is no longer a consumer', () => {
    const stale = [...Object.keys(APPLIERS), ...Object.keys(FORWARDERS), ...Object.keys(SAFE)]
      .filter((f) => !all.includes(f))
    expect(stale, 'a registry entry no longer reads incident fields — remove it so the list stays honest').toEqual([])
  })

  it('gives every entry a reason', () => {
    for (const [file, why] of Object.entries({ ...APPLIERS, ...FORWARDERS, ...SAFE })) {
      expect(why.length, `${file} has no stated reason`).toBeGreaterThan(20)
    }
  })

  it('every APPLIER branches on the tag in CODE, not in a comment or a type', () => {
    // Round 10's version of this looked for the token `derived` and was satisfied by the file's own
    // `derived?: 'status_history'` interface DECLARATION — deleting two real guards left the suite
    // green. Round 12 found the replacement was WEAKER still: it matched `status_history|derivedDay`
    // anywhere in the file, so a doc comment satisfied it (worker/src/utils.ts, recovery-mark.ts and
    // index.ts each qualified on prose alone).
    //
    // So match a COMPARISON against the tag. A declaration (`derived?: 'status_history'`) has no
    // operator; a comment has no code. Strip line comments first so a commented-out guard cannot
    // stand in for a live one.
    const BRANCHES_ON_TAG = /derived\s*(===|!==|==|!=)\s*['"`]status_history['"`]|['"`]status_history['"`]\s*(===|!==|==|!=)\s*\w+\.derived|carriesRecoveryTime|isDailyRecordIncident|isMarkableOnStatusEdge|incidentDay/
    for (const file of Object.keys(APPLIERS)) {
      const code = fs.readFileSync(path.join(ROOT, file), 'utf-8')
        .replace(/^\s*(\/\/|\*|\/\*).*$/gm, '')
      expect(code, `${file} is registered as applying the rule but never BRANCHES on the tag in code`)
        .toMatch(BRANCHES_ON_TAG)
    }
  })
})

describe('#1384 — every incident-field consumer is classified for retainedBridge too', () => {
  // Same file list as the #1292 describe above (`consumers()` answers one question — "does this file
  // read an incident's measured fields" — that both axes key off). Recomputed here rather than shared
  // so a future split of the two describes stays possible without coupling them.
  const all = consumers()

  it('classifies every file the #1292 scan finds — same list, no drift between the two axes', () => {
    // If this ever fails while the #1292 "finds the consumers" test above still passes at 76, the
    // count didn't change but a file moved in/out — impossible today (both axes scan identically),
    // kept as a canary in case that ever stops being true.
    expect(all.length).toBe(98)
  })

  it('leaves none unclassified for retainedBridge', () => {
    const known = new Set([...Object.keys(RB_APPLIERS), ...Object.keys(RB_FORWARDERS), ...Object.keys(RB_SAFE)])
    const unclassified = all.filter((f) => !known.has(f))
    expect(unclassified,
      'a new consumer of incident measurements appeared. Classify it for retainedBridge too: does it ' +
      'need to exclude a stale bridged ghost from a freshness judgment, forward the tag, or is it safe ' +
      'by construction? Rounds 4-9 of #1384 were all files nobody classified — this gate exists so a ' +
      'tenth round is never needed.',
    ).toEqual([])
  })

  it('lists no retainedBridge registry entry that is no longer a consumer', () => {
    const stale = [...Object.keys(RB_APPLIERS), ...Object.keys(RB_FORWARDERS), ...Object.keys(RB_SAFE)]
      .filter((f) => !all.includes(f))
    expect(stale, 'a registry entry no longer reads incident fields — remove it so the list stays honest').toEqual([])
  })

  it('gives every retainedBridge entry a reason', () => {
    for (const [file, why] of Object.entries({ ...RB_APPLIERS, ...RB_FORWARDERS, ...RB_SAFE })) {
      expect(why.length, `${file} has no stated reason`).toBeGreaterThan(20)
    }
  })

  it('every RB_APPLIER branches on retainedBridge in CODE, not in a comment or the type declaration', () => {
    // Mirrors the #1292 BRANCHES_ON_TAG guard above and the same failure it prevents: a declaration
    // (`retainedBridge?: true` in types.ts) has no operator, and a comment has no code, so strip line
    // comments first and require a real member-access reference — `.retainedBridge` (bare or optional
    // — `?.retainedBridge` contains this substring too) — which only appears where code actually reads
    // the field off an incident, never in a type position.
    const BRANCHES_ON_TAG = /\.retainedBridge\b/
    for (const file of Object.keys(RB_APPLIERS)) {
      const code = fs.readFileSync(path.join(ROOT, file), 'utf-8')
        .replace(/^\s*(\/\/|\*|\/\*).*$/gm, '')
      expect(code, `${file} is registered as applying the retainedBridge rule but never reads the field in code`)
        .toMatch(BRANCHES_ON_TAG)
    }
  })
})

describe('#1390 — every incident-field consumer is classified for startUnknown too', () => {
  const all = consumers()

  it('classifies every file the #1292 scan finds — same list, no drift between the three axes', () => {
    expect(all.length).toBe(98)
  })

  it('leaves none unclassified for startUnknown', () => {
    const known = new Set([...Object.keys(SU_APPLIERS), ...Object.keys(SU_FORWARDERS), ...Object.keys(SU_SAFE)])
    const unclassified = all.filter((f) => !known.has(f))
    expect(unclassified,
      'a new consumer of incident measurements appeared. Classify it for startUnknown too: can it derive ' +
      'an elapsed time or a real start from an incident whose startedAt is an anchor on its own ' +
      'resolvedAt? Round 1 of #1390 found seven such consumers by hand — this gate exists so round 2 ' +
      'does not have to.',
    ).toEqual([])
  })

  it('lists no startUnknown registry entry that is no longer a consumer', () => {
    const stale = [...Object.keys(SU_APPLIERS), ...Object.keys(SU_FORWARDERS), ...Object.keys(SU_SAFE)]
      .filter((f) => !all.includes(f))
    expect(stale, 'a registry entry no longer reads incident fields — remove it so the list stays honest').toEqual([])
  })

  it('gives every startUnknown entry a reason', () => {
    for (const [file, why] of Object.entries({ ...SU_APPLIERS, ...SU_FORWARDERS, ...SU_SAFE })) {
      expect(why.length, `${file} has no stated reason`).toBeGreaterThan(20)
    }
  })

  it('no SU_SAFE file reads the flag — the converse, which the APPLIER check cannot see', () => {
    // The enforcement above is one-directional: it proves a registered APPLIER really applies the rule,
    // and says nothing about a file parked in SAFE that quietly starts reading `.startUnknown`. Round 4
    // of #1390 landed exactly there — `overrides.ts` was changed to read and mutate the flag while its
    // SAFE reason still said it read no incident field, and every test stayed green. A SAFE entry is a
    // claim that the file CANNOT get this wrong; a file that branches on the flag is making a decision
    // about it and belongs in APPLIERS with a reason that says what the decision is.
    //
    // The two locale maps are the documented exception and their own reasons say why: the match is a
    // dotted i18n KEY (`incidents.startUnknown.note`), not a member access on an incident.
    const KEY_ONLY = new Set(['src/locales/en.js', 'src/locales/ko.js'])
    const readers = []
    let scanned = 0
    for (const file of Object.keys(SU_SAFE)) {
      if (KEY_ONLY.has(file)) continue
      const code = fs.readFileSync(path.join(ROOT, file), 'utf-8')
        .replace(/^\s*(\/\/|\*|\/\*).*$/gm, '')
      scanned++
      if (/\.startUnknown\b/.test(code)) readers.push(file)
    }
    // Asserted INSIDE the same test as its verdict, because an empty `readers` is the passing answer
    // and is also what a scan that read nothing produces. A separate meta-test cannot tell those apart:
    // widening the skip list to everything left this green until this line existed.
    expect(scanned, 'the converse scan read nothing — it is passing vacuously').toBeGreaterThan(40)
    expect(readers, 'a file classified SAFE for startUnknown now branches on it — reclassify it as an ' +
      'APPLIER and state what the decision is, or remove the read').toEqual([])
  })

  it('the converse scan matches the shape it was written for', () => {
    expect(/\.startUnknown\b/.test('if (next.startUnknown) delete next.startUnknown')).toBe(true)
  })

  it('every SU_APPLIER and SU_FORWARDER reads the flag in CODE, not in a comment or the type', () => {
    // Same shape as the two guards above and the same failure they prevent: a declaration
    // (`startUnknown?: boolean`) has no member access, and a comment has no code. Strip line comments
    // first, then require a real read — `.startUnknown` (bare or optional-chained).
    //
    // `unknownCount` is the second accepted form, and it is not a loosening: `sumGroupDuration` is the
    // one place that turns the flag into a count, and a flap-group renderer consumes that count rather
    // than the flag. Overview.jsx is exactly that case — it branches on the count and never sees an
    // individual incident. Requiring `.startUnknown` there would force a read that has nothing to read.
    const READS_FLAG = /\.startUnknown\b|\bunknownCount\b/
    for (const file of [...Object.keys(SU_APPLIERS), ...Object.keys(SU_FORWARDERS)]) {
      const code = fs.readFileSync(path.join(ROOT, file), 'utf-8')
        .replace(/^\s*(\/\/|\*|\/\*).*$/gm, '')
      expect(code, `${file} is registered as reading the startUnknown flag but never does so in code`)
        .toMatch(READS_FLAG)
    }
  })
})
