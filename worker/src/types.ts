// Shared type definitions for AIWatch Worker

export interface TimelineEntry {
  stage: 'investigating' | 'identified' | 'monitoring' | 'resolved'
  text: string | null
  at: string
}

export type BadgeComponentStatus = 'degraded_performance' | 'partial_outage' | 'major_outage'

export interface Incident {
  id: string
  title: string
  status: 'investigating' | 'identified' | 'monitoring' | 'resolved'
  impact: 'minor' | 'major' | 'critical' | null
  componentNames?: string[]
  // #1032 — the status-page component IDS this incident affects, tagged at the source from the
  // incident.io page HTML's `component_impacts` (`attachIncidentIoComponentIds`). Distinct from
  // `componentNames` on purpose: status.openai.com has TWO components both literally named "Login"
  // (one in the APIs group → openai, one in the ChatGPT group → chatgpt; verified live 2026-07-16 via
  // components.json), so a name can NOT disambiguate them and every name-keyed rule (#359 bypass,
  // #683 `incidentComponents`) is structurally blind here.
  //
  // On the incident.io path, written only by `attachIncidentIoComponentIds`, which must never touch `componentNames`: the
  // EMPTINESS of `componentNames` is what `filterByComponentStatus` (#970) reads as "untagged →
  // drop", and langsmith/langfuse are badge-id-scoped, so tagging them page-wide would silently flip
  // their behaviour despite having no stake in #1032. (`includeUntaggedIncidents` keys on that
  // emptiness too, but only for `incidentKeywords`-scoped services — which those two are not.)
  //
  // On the incident.io path, two judgement readers, both intersecting it with this service's badge group and both gated on
  // `canIdBypass`: `filterIncidents`' exclude-bypass (#1032) and `filterByComponentStatus`' active-keep
  // (#1104). (`fetchService` also reads it for its join-health warn — a diagnostic, not a judgement.)
  // That is a fact, not a rule the type can enforce — the field is serialized onto /api/status
  // like `autoMonitor` (#983), so treat a new reader as a decision to make, not a violation. NOT index-aligned with `componentNames`, and the
  // two may come from different sources (e.g. `parsers/aws.ts` writes AWS REGIONS into
  // `componentNames`, which have no component id at all).
  componentIds?: string[]
  /** #2105 — worst status the provider filed for this incident on a badge-group component, over its
   *  history. Set only when the title alone reads as an advisory (`isNonReliabilityAdvisory`). */
  badgeComponentStatus?: BadgeComponentStatus
  startedAt: string
  /** #1338, #2209 — one SpaceXSI event across the cards that read it from different sources (`xaiCrossEventKey`). */
  crossEventKey?: string
  /** #1922 — on the card only because this month's accumulator still holds it open (`keepCarriedOpenIncidents`). */
  keptAfterComponentRecovery?: true
  resolvedAt?: string | null
  /** The start is not derivable from this record, so `duration` is null. Set by two paths. Every
   *  duration consumer (Score's recovery sample, the no-TTL corpus, the archive divisor, the group
   *  labels) treats them alike; only the reader-facing note distinguishes them, via
   *  `zeroLengthRecord` below:
   *
   *  **#1390 (incident.io, `correctIncidentIoImpossibleTimes`)** — the record recovered BEFORE it
   *  started and the page carried no `component_impacts` window to recover the real one. NEITHER
   *  timestamp reliably means what its name says: ElevenLabs' `Increased Error Rate in US Region`
   *  publishes a `resolved_at` that its own update text shows is the START. `startedAt` is therefore
   *  collapsed onto `resolvedAt` — not because that instant is the end, but because it is the one the
   *  provider published closest to the event, which keeps the incident on the right DAY instead of the
   *  day it was filed (a migration stamps every import with the import date, which would land ancient
   *  outages inside the Score's 30-day window; `score.ts` filters on `startedAt`).
   *
   *  **#1480 (`markZeroLengthResolvedIncidentsUnknown`, over every parser's output)** — the record
   *  resolved at exactly the instant it started, or (#2219) was posted already resolved — its first update
   *  `resolved`, its end under a second after its start. No page is consulted and BOTH timestamps are left as
   *  published.
   *
   *  Readers that need a real elapsed time must check this: `buildHistoryRecord` refuses such a record
   *  outright, since `durationMin` would be a fabricated 0 in a corpus with no TTL. */
  startUnknown?: boolean
  /** #1480 — narrows the `startUnknown` above: this record carries its two ends under a second apart, so the
   *  absence of a duration is a property of the record's shape rather than of two unreliable
   *  timestamps. Read by the reader-facing note ONLY. */
  zeroLengthRecord?: boolean
  durationPinned?: true
  duration: string | null
  timeline: TimelineEntry[]
  // #983 — this incident was opened by the provider's AUTO-MONITOR, not written by a human.
  // Stamped in services.ts from `ServiceConfig.autoMonitorTitles`; serialized on /api/status so the
  // SPA + is-down SSR grouping read the same tag the alert path does (the #940 "tag at the source"
  // precedent). Everything downstream previously inferred "a human wrote this" from `impact != null`
  // / `impact !== 'major'`, which is false for an Atlassian page: Statuspage DERIVES `impact` from
  // component status, so one sub-component at `major_outage` yields `impact: 'major'` on a 6-minute
  // machine-emitted blip. Absent (undefined) on every untagged service — never assume `false`.
  autoMonitor?: boolean
  // #1292 — this incident was SYNTHESIZED from BetterStack `index.json` `status_history` (per-DAY
  // downtime seconds) rather than read from a feed item, because BetterStack stopped publishing its
  // monitor auto-events to `/feed`. `duration` is the day's downtime total (on the still-accruing day,
  // #1623: the total so far, or null while still down); the placement of the downtime INSIDE a day
  // is not known, so `startedAt` is only an anchor inside `derivedDay`. Read this before asserting
  // minute-level precision about it. Absent on every parsed incident. Rules: status-determination.md.
  derived?: 'status_history'
  // #1292 — the page-local calendar day this incident covers (YYYY-MM-DD), stated ONCE at the source.
  //
  // The day is the only fact this synthesis knows exactly, and it cannot be recovered from `startedAt`
  // by any consumer: an instant means different days in different zones, and the consumers genuinely
  // differ — score.ts slices the UTC date, the accumulator matches a UTC month prefix, the SPA formats
  // in the VIEWER's zone, the Edge template in UTC. Two anchors were tried and each published a wrong
  // date somewhere; carrying the day removes the arithmetic instead of relocating its error. Absent on
  // every parsed incident — those have a real timestamp and no such ambiguity.
  derivedDay?: string
  // #1622 — on a `derived` row for the last closed day: the resource is still down now, so the
  // displayed row is an outage in progress, not a finished one. Display only; `status` stays resolved.
  continuing?: true
  // #1623 — the outage this day row belongs to, when consecutive rows provably form one (`outageRuns`).
  // Display only: never an id, never archived, never read by an alert.
  outageRun?: OutageRun
  // #1623 — the still-accruing local day; `incidents:monthly` banks it only once the day has closed.
  accruing?: true
  // #1384 — this incident was forwarded into the live list by the finite migration bridge
  // (`mergeRetainedIncidentHistory` in services.ts), not read from the CURRENT status source this
  // cycle. Its timestamps are real (unlike `derived: 'status_history'`, this is not a synthesized
  // anchor). ELEVEN readers act on it — the full list + reasons is in `mergeRetainedIncidentHistory`'s
  // docblock (services.ts). Six were found one at a time across PR review rounds 4-9 (each a
  // different real defect: false withdrawal, false "new incident" push, a stuck AI card, a re-lit
  // "Recently Resolved" banner, a poisoned crowd-report window); the other five were found by then
  // auditing every OTHER `.incidents`-reading file for the same shape before shipping, rather than
  // waiting for a tenth review round to find them one by one. That audit is now `src/utils/__tests__/
  // derived-consumer-registry.test.js` (#1292)'s second axis — CI-enforced, so a twelfth consumer
  // fails the build instead of shipping silently, the same way that file already guards
  // `derived: 'status_history'`. Absent on every ordinarily-parsed incident.
  retainedBridge?: true
}

/** A single status-page component preserved for the per-component breakdown (#604).
 *  Only the availability-relevant subset configured via `statusComponentIds` is kept —
 *  Billing/Support etc. are intentionally excluded to match the badge's curated scope. */
export interface ServiceComponent {
  id: string
  name: string
  status: 'operational' | 'degraded' | 'down'
  // #606 — optional group label for the collapsible breakdown. Components sharing a
  // group (e.g. 'Models') collapse under one header row; ungrouped components ("surfaces"
  // like API/Console) render individually. Set by the worker in displayAllComponents mode
  // (everything not in componentSurfaces → the Models group; on a page that publishes its own
  // groups, the page's group name, #1525); absent for curated services.
  group?: string
  // The source of the breakdown placement when it matters to an operator alert. A page structure
  // is published by the provider; the Models fallback is AIWatch's grouping for an unstructured page.
  placementSource?: PlacementSource
}

export type PlacementSource = 'page-structure' | 'models-fallback' | 'configured'

export interface FeedDepthGap {
  gapHoursInWindow: number
  oldestUpdatedAt: string
}

export interface ServiceStatus {
  id: string
  name: string
  provider: string
  category: 'api' | 'app' | 'agent' | 'builder'
  /** #1233/#1329 — `unknown` means AIWatch could not READ this service's status source; it is NOT a verdict
   *  about the service. It is the value the fetch-failure paths publish once `trackFetchFailure` crosses
   *  its threshold (they used to publish `degraded` + `sourceUnknown`, leaving every consumer to apply
   *  the correction itself — and the ones that didn't know the flag existed published a false outage).
   *
   *  Treat it as NEITHER up nor down: it must not be counted as an outage (no alert, no fallback
   *  recommendation, no "N services affected"), and it must not be counted as healthy either. A
   *  consumer that only asks `!== 'operational'` is the bug this member exists to make visible.
   *  `statusVerdict()` in `status-verdict.ts` is the one place that mapping is written down. */
  status: 'operational' | 'degraded' | 'down' | 'unknown'
  latency: number | null
  uptime30d: number | null
  lastChecked: string
  incidents: Incident[]
  scheduledMaintenances?: Array<{
    id: string
    title: string
    scheduledFor: string
    scheduledUntil: string | null
    componentNames: string[]
    description?: string
  }>
  // #1614 — AIWatch's own resolved records older than the capped feed reaches, inside the trailing 30
  // days (`attachRecordedIncidentHistory`, services.ts). Read by the live Score and the is-down 30-day
  // figures; alerts, withdrawal and AI analysis read `incidents` as current state and never see these.
  incidentsBeyondFeed?: Incident[]
  // #1669 — incidents tagged only to `ServiceConfig.referenceComponentIds` (a console or dashboard, not a
  // service). Shown in incident logs and on the provider page, never counted: alerts, fallback, Score,
  // the monthly archive and AI analysis read `incidents` and never see these.
  referenceIncidents?: Incident[]
  // #1669 — the current status of those components, for the provider page.
  referenceComponents?: ServiceComponent[]
  // #1672 — the ids each side has held, carried across cycles (including ones that read nothing). Set only
  // on services whose component tags come from page HTML.
  referenceLedger?: { counted: string[]; reference: string[] }
  // #1828 — ids of `referenceIncidents` the fetch pipeline would have counted. Read and removed by
  // `holdReferenceClassification`.
  referenceCountable?: string[]
  // #1614 — the depth of a capped Statuspage-compatible `incidents.json`
  // (`cappedFeedDepthStart`). Absent when the feed returned its whole history.
  feedDepthStart?: string
  // #1618 — `feedRowIdsBeforeDepth`.
  feedRowsBeforeDepth?: string[]
  // #1618 — `cappedFeedDepthGap`.
  feedDepthGap?: FeedDepthGap
  // #1406 — `aistudioHistoryStart`, then `carryForwardIncidentHistoryStart`.
  incidentHistoryStart?: string
  incidentHistoryCarriedFrom?: string
  /** #802 — days AIWatch has monitored this service, from `ServiceConfig.addedAt` (now − addedAt).
   *  ABSENT when the service has no `addedAt` (= an established service well past the window → treated
   *  as full coverage). A service with `coverageDays < 30` is excluded from the Reliability Ranking
   *  (its incident/recovery/responsiveness Score components are based on a thin observed window, so it
   *  would rank off insufficient data) and routed to the "Insufficient Data" group until 30d accrue. */
  coverageDays?: number
  /** #574 — set ONLY on `bedrock`: currently-degraded AWS regions derived from the same AWS Health
   *  public-events fetch (all AWS services, via parseAwsRegionHealth). The supply-chain banner reads
   *  this off the bedrock entry to correlate a cloud-region issue with AWS-dependent AI services.
   *  Rides on bedrock's ServiceStatus → persisted in services:latest (live + cached both have it). */
  awsRegionHealth?: Record<string, { level: 'degraded' | 'down'; summary?: string }>
  /** #575 Phase B — an active consecutive probe-RTT spike (≥3 cycles >3× median or failed), via
   *  detectConsecutiveSpikes. An independent "the API looks unhealthy" signal. Used to cross-match
   *  crowd reports: an operational page + a probe spike + enough crowd reports surfaces the gated
   *  "Recent user reports" early-warning. Absent when no spike / no probe data. */
  probeSpike?: boolean
  /** #604 — per-component snapshot for multi-component services, worst-of'd into `status`
   *  above but retained here for the ServiceDetails / is-down breakdown. Present only when
   *  ≥2 components matched; absent otherwise. */
  components?: ServiceComponent[]
  /** #880 — set by `fallbackSuppressedFor`; no surface recommends an alternative while it is true. */
  fallbackSuppressed?: boolean
  /** When true, the breakdown UI renders its sections (each group as a collapsible
   *  block; each consecutive run of ungrouped components as a surface grid) in resolved COMPONENT-ARRAY
   *  order — each group placed where its first member appears — instead of the default "surfaces grid
   *  first, then all groups". Propagated from config via `base`. */
  componentGroupsInline?: boolean
  // Per-day impact for the status calendar. Keys are either a bare UTC date `YYYY-MM-DD`
  // (statuspage/betterstack — already the source's daily bucket) OR a full ISO timestamp
  // (incident.io — so the client can bucket the real instant into the VIEWER's local day, fixing the
  // UTC-vs-local off-by-one; #693 follow-up). buildCalendarFromIncidents handles both key forms.
  dailyImpact?: Record<string, DailyImpactLevel>
  /** #1390 — does `dailyImpact` already account for EVERY day in the window, so that supplementing
   *  the calendar with individual incidents would only add noise?
   *
   *  True wherever the source publishes its OWN per-day record, false where `dailyImpact` is derived
   *  from something else. The membership is not listed here — `grep -n dailyImpactComplete services.ts`
   *  for the emit sites, and a test pins that every one of them states an answer. FALSE for incident.io,
   *  whose `dailyImpact` is derived from `component_impacts`
   *  — and a provider can open and resolve an incident there without ever writing an impact row
   *  (perplexity's `Computer Tasks Degraded`, 2026-09-01, is one: `component_impacts: []` with the
   *  component named only in `affected_components` + `status_summaries`).
   *
   *  The client used to infer this from `calendarDays === 30`, which worked only because every
   *  30-day service happened to be Atlassian. #1390 gave perplexity a `statusComponentId`, that
   *  derivation flipped it to 30, and its incident-supplemented days silently stopped being painted —
   *  joining openai/chatgpt/codex/langsmith/langfuse/junie, which had the same shape already. A window
   *  LENGTH is not a statement about provenance, so the provenance is carried here instead. */
  dailyImpactComplete?: boolean
  calendarDays?: number
  /** #1017 — TODAY's weighted outage seconds (UTC calendar day, [startOfTodayUTC, now]). Populated
   *  by all 5 "official" uptime sources, via two different mechanisms: incident.io / Instatus /
   *  Flashduty / Datadog compute it with a SECOND, cheap `weightedDowntimeSeconds` call over the
   *  same `intervals[]` already built for their `uptime30d` figure (today's window instead of 30d);
   *  Atlassian Statuspage instead reads the provider's own last-published per-day bucket directly,
   *  and Rootly sums its own per-day chart segments. `grep -n "uptimeSource: 'official'" services.ts`
   *  for the current set rather than trusting a count here — this sentence has carried a stale one
   *  through two migrations. Absent for Better
   *  Stack (`platform_avg` — a genuinely different weighting scheme, #1110, mixing it into this field
   *  would misrepresent the archive) and for any service with no uptime source at all.
   *
   *  Folded into the `daily:{date}` KV counter (index.ts `cacheWrite`) every cycle — the SAME write
   *  as `officialUptime`, so this durably archives one weighted-seconds figure per service per day
   *  via `history:{date}` (90d) with +0 new KV writes. That durable record is what lets the calendar
   *  survive a provider status-page migration (`uptimeWindowDays` below drops when the LIVE page's
   *  history resets) — the archive keeps what the live page has since forgotten. */
  todayWeightedOutageSec?: number
  /** Where `uptime30d` came from — the reader MUST know, because they are not the same kind of number.
   *  #713 — 'estimate' removed; no invented uptime.
   *  #1006 —
   *    'official'      → AIWatch's OWN computation over the trailing 30 days, from the provider's
   *                      published per-day / impact records, with the weights on /methodology. Atlassian,
   *                      the sources that carry the PROVIDER's own records
   *                      (`grep -n "uptimeSource: 'official'" services.ts`; do not restate a count —
   *                      this line has carried a stale one through two migrations). (Better Stack is computed by us too, but from a
   *                      monitor rather than the provider, hence 'platform_avg' below.) Instatus's
   *                      Next.js path is itself an exception on the weights: a provider-published
   *                      `customImpactPercentage` wins over 1.0/0.3 (#1110).
   *    'platform_avg'  → an AIWatch computation over BetterStack's OWN monitoring history
   *                      (`status_history`) rather than the provider's incident declarations, averaged
   *                      across the page's resources outside `componentDenylist` (#1829). The label marks a DIFFERENT computation, not just
   *                      different evidence (#1110): `parseBetterStackUptime` weights severity per DAY
   *                      (#1580) — a day's `downtime_duration` counts at 0.3 when its `status` is
   *                      `degraded` and 1.0 otherwise — and measures each resource only over the days it was
   *                      monitored (`not_monitored` days leave the denominator) before averaging, so one
   *                      page's figure can blend a 7-day monitor with 30-day ones.
   *                      Do not describe it as "the same window and weights as 'official'"; it is neither. */
  uptimeSource?: 'official' | 'platform_avg'
  /** #1006 — the % the PROVIDER displays on its own status page, when AIWatch's own 30-day figure differs
   *  from it (Atlassian: their ~90-day window; incident.io: their published aggregate). A disclosure, not
   *  the metric: #41 deliberately reproduced the provider's number, so the detail page shows it beside
   *  ours instead of dropping it. Absent when the two agree, or when there is nothing to compare. */
  uptimeReported?: number
  /** #1006 — the period `uptimeReported` covers, when we know it (Atlassian: the ~90 days its page
   *  embeds and shows a desktop visitor; incident.io: up to 90, fewer for a component whose records start
   *  later). Absent when the figure's start date cannot be read. */
  uptimeReportedDays?: number
  /** #1006 — days the uptime figure actually covers, when the provider's records don't reach back the
   *  full 30 (a status-page migration creates a NEW component and resets its clock — #1004). ABSENT means
   *  either a whole window OR a source that does not disclose one. The UI states the real window rather than
   *  passing a short one off as a 30-day figure. */
  uptimeWindowDays?: number
  /** #1489 — set when this run could not read uptime and `uptime30d` is the last reading, taken at this
   *  time (`carryForwardUptime`). */
  uptimeCarriedFrom?: string
  detectedAt?: string
  /** BetterStack only: `parseBetterStackPartialCount` (#447); absent when 0. */
  partialCount?: number
  /** #591 — AIWatch cannot currently read this service's incident source, so its incident list and
   *  uptime read as current but are not: an empty or frozen 30-day window scores full incidents+recovery
   *  and inflates the Score. All ranking surfaces exclude these so it cannot rank.
   *  #1268 — the CAUSE is deliberately not part of the contract. This used to say the status page had
   *  "migrated to a platform AIWatch can't reach server-side" (the #507 DeepSeek→Flashduty case it was
   *  written for), and reader-facing copy inherited that framing until a page was simply DELETED and
   *  nothing had migrated anywhere. The flag says only that the source was not read.
   *  Set wherever a source is unreadable (#1268 — the read failed, so `incidents: []` is unread rather
   *  than empty, and `score.ts` has no source-liveness input of its own): declared per-service via
   *  `ServiceConfig.incidentSourceStale`; inline on the `sourceDead` (4xx) returns and on the
   *  `fetchAllServices` stand-in literal; and at `fetchService`'s exit by `withUnreadFeedFlag` once the
   *  unreadable-source verdict has CROSSED the ramp — `sourceUnknown` AND `status === 'unknown'`, so a
   *  first failed read is normally not flagged (normally, not never: `utils.ts`' documented residual can
   *  return `shouldDegrade` on strike one when a failing SECONDARY leg has armed `failSince` — see
   *  `withUnreadFeedFlag`). Cleared when a fresh Flashduty feed supersedes the
   *  frozen mirror. Absent when false. */
  incidentSourceStale?: boolean
  /** This cycle's `incidents` came from a source that lists ACTIVE incidents only (#1510, #1691;
   *  `grep -n liveIncidentsActiveOnly worker/src/services.ts` for the producers), so an incident can
   *  stop appearing without ever appearing with `status: 'resolved'` — except for the resolved rows a
   *  producer records itself (Mistral's `mistral:overlay-resolved`, #1510 Part E).
   *  `prunePhantomIncidents` and `alerted-gone` read this so absence is never mistaken for an upstream
   *  deletion or a reason to send a false withdrawal. Runtime-only; absent when the source lists
   *  resolved incidents. */
  liveIncidentsActiveOnly?: true
  /** #1920 — ids of UNRESOLVED incidents on the provider's own incident list this cycle that our filters kept off `incidents` and
   *  `referenceIncidents`. `prunePhantomIncidents` counts them as still present upstream. Absent when none. */
  upstreamOnlyIncidentIds?: string[]
  /** #1922 — active incidents the operational component gate dropped this cycle; `keepCarriedOpenIncidents` reads and deletes it. */
  componentGateDropped?: Incident[]
  /** #689 — the status-page API returned a 4xx (the page is deactivated/gone). The service is shown
   *  unknown+stale unless a healthy direct probe independently confirms it operational;
   *  this flag lets the cron send a distinct "status source inactive" operator alert (not a misleading
   *  "degraded" alert) so the source death is judged accurately. Runtime-only; absent when the source
   *  responds. */
  sourceDead?: boolean
  /** #714 — set on a transient/indeterminate fetch outcome (the status-page fetch threw, or the
   *  summary.json returned 5xx) — as opposed to `sourceDead` (a confirmed 4xx, incl. 429) or a clean
   *  success (neither flag = alive).
   *  Mutually exclusive with `sourceDead` (set on disjoint return paths). The source-inactive operator
   *  alert reads this so a single transient hiccup mid-dead-source is held as 'unknown' rather than
   *  misread as a 'recovered' signal (the #714 Inactive/Recovered flap). Runtime-only. */
  sourceUnknown?: boolean
  /** #689 — set when a healthy direct probe independently confirms the service is reachable while its
   *  status page is NOT (a PROBED service whose status PAGE died but whose API still responds). Then the
   *  badge stays operational (probe-backed) instead of "Unknown"; without it, the un-probed case shows
   *  "Unknown". Set by the cross-validation in `fetchAllServices`.
   *
   *  #1268 — set on BOTH ways a source becomes unreadable, not just the 4xx one: the `sourceDead` pass,
   *  and the probe pass that overrides an `unknown` fetch verdict back to `operational`. Keying it to
   *  `sourceDead` alone tied the explanation to one HTTP status, so a source that died a different way
   *  (a deleted Statuspage answers `302 → 200 text/html`, not `4xx`) produced the same probe-backed
   *  green with nothing recording that the probe is what backed it. */
  probeConfirmed?: boolean
  /** #1004 — set when the cross-validation in `fetchAllServices` finds our own probe failing for a
   *  service it re-checks (`isReadSuspect`). Distinct from `probeConfirmed` (an unreadable source + a
   *  HEALTHY probe). */
  probeContradicted?: boolean
}

export type DailyImpactLevel = 'minor' | 'major' | 'critical'

export interface ServiceConfig {
  id: string
  name: string
  provider: string
  category: 'api' | 'app' | 'agent' | 'builder'
  statusUrl: string
  apiUrl: string | null
  /** Public Cloudflare Status v3 summary endpoint and the exact component ids this service owns.
   * The v3 schema is not Statuspage-compatible, so it has a dedicated parser path. */
  cloudflareStatusComponentIds?: [string, ...string[]]
  /** #1403 — a Datadog-hosted status page (origin only, no path). The page's whole state — components,
   *  incidents, maintenances — is one unauthenticated static `config.json` under this origin, so this
   *  is the only field the path needs. Uptime is COMPUTED from those records (`parsers/datadog.ts`);
   *  the page publishes no uptime number of its own. */
  datadogStatusUrl?: string
  /** #1403 — the `ComponentGroup` the BADGE and the UPTIME figure run on. Required alongside
   *  `datadogStatusUrl`: a Datadog page lists API and non-API components side by side, so without a
   *  scope a website outage answers "yes" on /is-X-down.
   *
   *  A GROUP id, not a list of member ids, and that is the load-bearing part. A member list has to be
   *  maintained by hand against a page that changes silently, and this path has none of the drift
   *  machinery the Atlassian arm relies on (`buildPageComponents` keys on `apiUrl`, null here). So it
   *  fails both ways and is loud in only one — a retired member blacks the service out, a NEW member
   *  goes unbadged and uncounted with no signal. The provider maintains the group for us. */
  datadogComponentGroupId?: string
  /**
   * A status-source migration can remove resolved incidents that AIWatch already collected inside
   * its live 30-day score window. Until this instant, retain those monthly-archive rows alongside
   * whatever the new source itself reports. Absent for ordinary sources: this is a finite migration
   * bridge, not a second permanent incident feed. Every retained row within the window is forwarded,
   * resolved or not — see `mergeRetainedIncidentHistory` in services.ts for why an unresolved one is
   * deliberately NOT excluded.
   */
  retainIncidentHistoryUntil?: string
  instatusUrl?: string
  gcloudProduct?: string
  gcloudProductId?: string
  // Fetch aistudio.google.com/status. Alongside a gcloud Vertex feed its incidents are merged in;
  // IDs get 'vertex:' / 'aistudio:' prefixes to avoid collision (#310).
  aistudioStatus?: boolean
  // #2179 — the AI Studio feed is this service's ONLY incident source and it keeps only the component-3 incidents.
  aistudioOnly?: boolean
  rssFeedUrl?: string
  incidentKeywords?: string[]
  incidentExclude?: string[]
  // #683 — exact-component-name incident scoping for a SHARED status page where this is the only
  // AIWatch service but siblings' component incidents leak (Junie on the shared JetBrains page: a
  // Grazie-only incident must NOT attribute to Junie). When set, filterIncidents keeps an incident
  // only if its `componentNames` contains an EXACT (case-insensitive) match — NOT substring, so
  // 'AI Platform' can't collide with the sibling 'AI Platform China'. Takes precedence over
  // incidentKeywords; an untagged incident (no componentNames) matches nothing and is dropped.
  incidentComponents?: string[]
  // #1731 — with `incidentComponents`, also keep an incident that names no component (instead of
  // dropping it). Set on at most one card per shared page, or an untagged incident lands on several.
  incidentComponentsKeepUntagged?: true
  // #880 — component NAMES an outage must touch for this service to recommend an alternative
  // (`fallbackSuppressedFor`). Badge, incidents and Score still cover the whole page.
  fallbackComponents?: string[]
  incidentIoBaseUrl?: string
  // #1066 — this apiUrl is an incident.io "global"/multi-region page whose Atlassian v2 compat API
  // returns `components: []` (the live data is in the page RSC). When set, fetchService
  // reconstructs the summary.json shape (components + indicator + incidents) from that HTML via
  // parseIncidentIoGlobalPage, so the rest of the pipeline runs unchanged. Requires statusUrl to point
  // at the RSC page (apiUrl's baseUrl minus /api/v2).
  incidentIoGlobalPage?: boolean
  // #1752 — the page-root HTML does not embed the page data, so it is read from the page's own
  // `/proxy` JSON endpoints and rendered back into RSC text (parsers/incident-io-proxy.ts). Implies
  // `incidentIoGlobalPage`: this page's summary.json is `components: []` as well.
  incidentIoProxy?: boolean
  statusComponent?: string
  statusComponentId?: string
  // #934/#1090 — opt-in: on a SHARED status page, an EXCLUDE-ONLY service (no positive
  // incidentKeywords/incidentComponents) keeps an incident in filterByComponentStatus only if the
  // incident named a component in THIS service's badge group. Prevents a sibling-component-only
  // incident (e.g. a Claude-Code-only "GitHub failures" incident, componentNames: ['Claude Code'])
  // from cross-attributing to Claude API. Set on `claude` and `cursor` (#1814, where Grok Bot shares the page) — single-tenant services have no
  // sibling to leak from; keyword-scoped siblings (claudeai/claudecode) already scope upstream and
  // could drop 'across surfaces' incidents. Off by default.
  //
  // #934 named this `scopeResolvedToComponent` and applied it to resolved/monitoring incidents only,
  // because it lived inside filterByComponentStatus's `componentStatus === 'operational'` gate. So
  // WHILE OUR COMPONENT WAS OPERATIONAL, active incidents were covered by the #970 branch and
  // resolved/monitoring ones by this flag — and once our own component was degraded the early return
  // skipped both. #1090 hoisted it above that gate; it is no longer resolved-only, hence the rename.
  scopeIncidentsToComponent?: boolean
  // Optional: multiple components to track for the badge (worst-status wins).
  // When set, the dashboard status is `down` if any component is `major_outage`,
  // `degraded` if any is `partial_outage`/`degraded_performance`, else `operational`.
  // This list adds extra surfaces
  // whose health should also flip the badge (e.g. Cursor IDE primary +
  // Cloud Agents/Automations as user-impacting agentic surfaces).
  // An empty array `[]` is treated as if the field were absent — the resolver
  // falls through to the single-`statusComponentId` path. Only use this for
  // sibling surfaces of the *same* product (cursor IDE + cursor Cloud Agents);
  // dependency tracking (e.g. Claude Code → Claude API) creates badge/incident
  // asymmetry when the dependency's incidents don't match the service's
  // `incidentKeywords` filter. See #379 review for the trade-off.
  statusComponentIds?: string[]
  // #606 — per-component breakdown list, DECOUPLED from the badge.
  // `statusComponentIds` drives both the worst-of badge AND the #604 breakdown; this
  // field is read by resolveSvcComponents, never resolveSvcStatus,
  // so a service whose badge stays on the overall page indicator (no statusComponentIds)
  // can still surface a curated component card without changing its status determination.
  // Use for single-owner statuspages with rich components where worst-of'ing every
  // component into the badge would be too noisy (e.g. a Billing blip).
  // When both are set, the breakdown prefers displayComponentIds.
  displayComponentIds?: string[]
  // Instatus ONLY (read inside fetchService's `instatusUrl` branch; inert elsewhere). The card's
  // uptime is the worst of the whole `displayComponentIds` set instead of the one `statusComponent`,
  // so it moves when any component the incident scope covers has an outage. Set it with an
  // `incidentComponents` allowlist over the same components: wide incidents with narrow uptime is
  // "an incident listed, uptime unaffected". Off by default, so `fal` keeps its single-component card.
  uptimeOverDisplayComponents?: boolean
  // Per-component-id → group label, mirroring the OFFICIAL status page's component groups.
  // Applied in both breakdown paths: a matched component whose id is
  // present is tagged `group: <label>` so the UI collapses same-label components under one
  // header (worst-of status shown on the collapsed header), exactly like the dynamic
  // `MODEL_GROUP` path. Ids absent from this map render as individual top-level surface rows.
  componentGroups?: Record<string, string>
  // When true, the breakdown renders its sections (group blocks + surface-run grids) in resolved
  // component-array order (groups interleaved among surface rows), for services whose official-page
  // layout requires that order. Default (absent) =
  // surfaces-grid-first-then-groups, where surface rows lead and 'Models' trails.
  componentGroupsInline?: boolean
  // #606 Category A (cohere/groq) — DYNAMIC breakdown for per-model statuspages with
  // many, frequently-changing components. Instead of a hardcoded id list (which goes
  // stale as models ship/retire), surface EVERY page component except `componentDenylist`
  // names and the page's own group headers (#1525). Zero model-churn maintenance. The UI collapses the (long) list to a
  // "N of M operational" summary + non-operational rows when it exceeds a threshold.
  // Takes precedence over both id lists for the breakdown when set. Pair with componentDenylist.
  displayAllComponents?: boolean
  // #1679 — uptime is the worst-of the live components `displayAllComponents` shows (the same selection
  // as the breakdown and the dynamic badge), so a per-model page needs no id list. Requires
  // `displayAllComponents` and a `statusComponentId`, and no `statusComponentIds`.
  uptimeOverLiveComponents?: true
  // Names (case-insensitive exact match) excluded from the displayAllComponents set —
  // non-availability surfaces like Docs/Website. Kept small + stable (unlike the model list).
  // On a Better Stack page it also scopes uptime, status, the partial count and the calendar (#1829).
  componentDenylist?: string[]
  // Names (case-insensitive) treated as individual "surface" rows in the breakdown; every
  // OTHER displayAllComponents component is folded into a collapsible "Models" group (#606,
  // matching the official status page's Endpoints/Models split). e.g. groq: ['API'];
  // cohere: ['Coral','Infrastructure','Playground'] (its endpoint members use componentGroups).
  // Empty/absent → all grouped. Not consulted when the page publishes its own groups (#1525).
  componentSurfaces?: string[]
  // #606 Cat B — source the breakdown's component LIST from this URL (an Atlassian/incident.io
  // `components.json`) instead of the `apiUrl` summary.json. Needed when a shared status page
  // exposes more components in components.json than summary.json. NOT display-only: the resolved list is what
  // the badge worst-of resolves `statusComponentIds` against, so a service whose ids the summary.json
  // window serves only in part badges on a subset without it (#1175) —
  // `grep breakdownComponents worker/src/services.ts` for the full consumer set. Falls back to
  // summary.json on fetch error.
  componentsUrl?: string
  // A list is a worst-of (min) across the components — for a page whose API components publish
  // no group aggregate (turbopuffer, #857). Unlike
  // `statusComponentId`/`statusComponentIds`, this field has a single role (which components to read
  // uptime from), so the list form generalizes it rather than needing a sibling field.
  // The tuple forbids `[]`, which would be silently truthy: it passes the `needsHtml` gate, runs the
  // parser over zero ids, and yields null — reinstating the exact silent uptime drop #857 fixed.
  incidentIoComponentId?: string | [string, ...string[]]
  /** #1709 — uptime is the worst-of every component the incident.io page lists in `component_uptimes`, instead of
   *  an id list. `incidentIoComponentId` stays a single anchor id. */
  uptimeOverPageComponents?: true
  /** #367 → #1006 — the incident.io GROUP aggregate id (e.g. OpenAI's "APIs" group). Its role changed:
   *  it no longer feeds `uptime30d` (that is computed from component_impacts over a common 30 days now).
   *  It identifies the number the page actually DISPLAYS for this service — status.openai.com shows the
   *  group figure (APIs 99.97%), not the member component's (API 100.00%) — so `uptimeReported` reads it
   *  and the detail page can put the provider's own number beside ours. Omit when the page has no group. */
  incidentIoGroupId?: string
  // #1518 — roster-audit exclusions: component ids on this service's page (`statusUrl`) that the (b)
  // aged-in-out-of-scope check must NOT report, because they are out of scope on purpose, for a reason
  // specific to that service — see the comment directly above its config in this file for what each one
  // is. Spans both roster-audited platforms (incident.io, Atlassian) — the check itself is
  // platform-agnostic; only its age SOURCE differs per platform (Rootly/Mistral is NOT audited: no
  // per-component age signal survived verification, see discord-alert-paths.md). Unlike the
  // turbopuffer age-in queue, these never age into scope regardless of age. A new exclusion is
  // therefore a reviewed diff here, not a silent audit suppression.
  rosterAuditExclude?: string[]
  // #1669 — page component ids that are not a service (a developer console, a dashboard). An incident
  // tagged ONLY to these ids goes to `ServiceStatus.referenceIncidents`, never `incidents`.
  referenceComponentIds?: string[]
  // #2094 — Atlassian-compat pages only: removed from `components[].name`; matching and every other row keep the raw name.
  componentNamePrefix?: string
  // #1518 — set when this service's uptime scope is a fixed list of anchor component(s) on a page
  // whose OWN roster is structurally unbounded — a per-model catalog
  // (`displayAllComponents`: cohere/groq's incident.io pages, bfl's Atlassian one) rather than a curated
  // allowlist meant to grow (turbopuffer). Skips the (b) aged-in-out-of-scope check for every page
  // entry not known to be top-level (`rosterAgedInFindings`, #1741): group members on an Atlassian page,
  // and the whole page on incident.io, whose reader yields no group information. `rosterAuditExclude` cannot express
  // this — the excluded set would need a new entry for every model the page could ever add, exactly the
  // hand-maintained-roster trap #992's `displayAllComponents` already avoids for the breakdown.
  rosterAuditFixedScope?: boolean
  betterStackUrl?: string
  // #677 — AWS Health Dashboard public events JSON API (start+end+typeCode per incident). Replaced
  // the legacy per-region RSS for Bedrock: real start/end timestamps → correct duration, one event
  // per incident (no per-update-epoch guid split / 1m floor / double-count). Plain fetch, no scrape.
  awsHealthApi?: { url: string; service: string }
  azureRssUrl?: string // Azure OpenAI still uses the Azure status RSS (read via parseAwsRssIncidentsResult)
  // BetterStack RSS emits "<model> — recovered" per auto-recovery blip; a single day can
  // produce 10-20 alerts per affected model. Opt-in suppression dedups by normalized title
  // in a 60-minute window. See #283 and isFlapSuppressible() in alerts.ts.
  flapSuppression?: boolean
  // #792 — hold ANY new non-major incident one cron cycle (reuses the #633 pending:new gate) for
  // services that fire frequent short `minor` blips AND backdate their resolution (e.g. Langfuse:
  // many <30m ingestion/latency incidents). Without it, a blip already resolving when our */5 cron
  // first catches it fires a New+Resolved Discord double-alert the live dashboard never reflects.
  // Distinct from flapSuppression (which only holds the BetterStack "— down/recovered" title shape).
  // See isShortIncidentHoldable() in alerts.ts. `major` + Tier-1 always alert immediately.
  holdShortIncidents?: boolean
  // #1731 — a page whose auto-monitor files every alarm as `critical` (Moonshot): an `autoMonitor`
  // incident on it is hold-eligible despite `critical`. Untagged `critical` still alerts immediately.
  autoMonitorCriticalHoldable?: true
  // #983 — EXACT-match patterns for this provider's machine-emitted incident titles. A matching
  // incident gets `Incident.autoMonitor = true` (see tagAutoMonitorIncidents in services.ts); what the
  // tag changes on the alert path is isShortIncidentHoldable / isFlapNotice in alerts.ts.
  // Needed for a page whose auto-monitor opens a brand-new incident per blip
  // (Twelve Labs: "Some API features are experiencing issues" ×4 on 2026-07-09, 5–16m each, 3 of
  // them `impact: 'major'` purely because one sub-component read `major_outage`).
  // Anchor every pattern (`^…$`): a substring match would swallow the provider's real, human-written
  // incidents, which use distinct titles ("Search API failure", "API server failure").
  autoMonitorTitles?: RegExp[]
  // #989 — rewrite a non-English incident title to English. Moonshot's status page is Atlassian with
  // rich data, but every incident title is Chinese; `sanitize()` passes non-ASCII through untouched, so
  // without this the title would land verbatim on the dashboard, RSS, Discord, and the AI prompt (the
  // only non-English source among all services). Case/whitespace-insensitive match (via
  // `normalizeTitleKey`, aligned to the `autoMonitorTitles` regexes so every tagged variant translates);
  // an unmapped title passes through unchanged (never dropped — the provider's auto-monitor emits
  // inconsistent casing/spacing, so a new variant must degrade to the original). Applied by `applyTitleMap` at the
  // OUTPUT of the incident pipeline (after filterIncidents / includeUntaggedIncidents /
  // filterByComponentStatus), so every filter above still matches the ORIGINAL title. Deterministic, so
  // `flapSuppressionKey` stays stable. A static map beats a translation call here: the page emits a
  // handful of fixed titles, so this is zero-latency, no LLM round-trip, and offline-testable.
  titleMap?: Record<string, string>
  // #2209 — this page also carries events status.x.ai publishes under its own ids: stamp the shared `crossEventKey`.
  sharesXaiEvents?: true
  // #591 — mark a service whose status page migrated to a server-side-unreachable platform, so
  // the feed AIWatch reads is FROZEN (e.g. DeepSeek → Flashduty, #507). Propagated to
  // ServiceStatus.incidentSourceStale → all ranking surfaces exclude it (a frozen empty 30-day
  // incident window would otherwise inflate the Score). REMOVE once the feed is reachable again.
  incidentSourceStale?: boolean
  // #800 — the status page is a KNOWN, acknowledged, long-running DEACTIVATION (e.g. Character.AI's
  // Statuspage went "Page Inactive"/401 ~2026-06-18 with no replacement, #689). The runtime sourceDead
  // path shows the service unknown+stale + excluded from rankings unless a direct probe confirms it;
  // the recurring operator alerts the operator has already acknowledged: the #500 persistent-failure
  // (daily) sweep skips it, and the #689 source-dead RISING-edge "Inactive" (weekly) is suppressed
  // (marker still written so a RECOVERY is still detected + notified). REMOVE when the page reactivates.
  statusSourceDeactivated?: boolean
  // #1998 — the source is alive but its uptime is a KNOWN, decided absence (Cursor: #1814). Skips ONLY the
  // #1389 "uptime has stopped publishing" operator alert; every other alert on the card keeps firing.
  // ALERT SUPPRESSION ONLY, like `statusSourceDeactivated` (#1268): nothing published to readers may key
  // off it. REMOVE when the provider publishes the figure again.
  uptimeKnownAbsent?: boolean
  // #802 — ISO date (YYYY-MM-DD) AIWatch began monitoring this service. Used to derive
  // ServiceStatus.coverageDays (now − addedAt); a service with <30 days of coverage is held out of the
  // Reliability Ranking (thin observed window → inflated Score). ABSENT = an established service (added
  // well before the 30-day window) → treated as full coverage. Stamp on EVERY newly-added service (see
  // the adding-a-service checklist); old services are intentionally left absent.
  addedAt?: string
  // #618 — the service's live status comes from a browser-rendered Flashduty feed pushed to KV by
  // the deepseek-feed GitHub Action (status.deepseek.com is bot-walled to a plain Worker fetch).
  // When set, fetchService reads DEEPSEEK_FEED_KV_KEY first; a FRESH feed supersedes apiUrl and
  // clears incidentSourceStale, while a missing/expired feed falls through to apiUrl (the frozen
  // Atlassian mirror) keeping incidentSourceStale. Pairs with incidentSourceStale (the fallback).
  flashdutyFeed?: boolean
  // #1381 — the service's live status comes from a browser-rendered ROOTLY page pushed to KV by the
  // mistral-reader Worker. Distinct from `flashdutyFeed` in the wall it works around, which is why it
  // is a separate flag rather than a shared "fed" boolean: DeepSeek's page blocks on TLS fingerprint
  // (any browser context clears it, so that Action runs headless), while Rootly's Cloudflare managed
  // challenge only a HEADED browser under xvfb has ever gotten past. #1510 — headed does not reliably
  // SOLVE a served challenge; most passes are simply not challenged in the first place. The two cannot
  // share a scraper.
  // When set, fetchService reads MISTRAL_FEED_KV_KEY; there is no apiUrl mirror to fall through to.
  // This path never clears `incidentSourceStale`; the reason is on `readRootlyStatus`.
  rootlyFeed?: boolean
  // #618 option A — scope the Flashduty feed to a component id, or a SET of ids (worst-of — #1171,
  // when the provider's status page splits one surface into several components, e.g. DeepSeek's V4
  // reorg turning one "API Service" into "V4 Pro API" + "V4 Flash API"), excluding sibling
  // consumer-app components (e.g. DeepSeek's Web Chat) from the badge/incidents/uptime/score — the
  // same api-vs-app split as OpenAI API (incidentExclude:['chatgpt']). Absent → whole feed. The tuple
  // (mirroring incidentIoComponentId below) forbids `[]`, which would be silently truthy: it would run
  // the parser over zero ids and reinstate the exact silent uptime drop #1171 fixed. Unrelated to
  // `statusComponentIds` above — that's the Statuspage.io-API path; this only applies when
  // `flashdutyFeed: true` (the browser-scraped-feed path, currently DeepSeek only).
  flashdutyPrimaryComponentId?: string | [string, ...string[]]
}

export interface ProbeSummary {
  p50: number
  p95: number
  cvCombined: number
  validDays: number // how many days contributed to this summary
}

/** #1623 — one multi-day Better Stack outage, over the day rows `describeRuns` is given. */
export interface OutageRun {
  id: string
  startDay: string
  endDay: string
  days: number
  downSec: number
  ongoing: boolean
}

