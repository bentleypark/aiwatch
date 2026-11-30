// SSR HTML template for "Is X Down?" pages

import type { ServiceSEO } from './seo-content'
import { SERVICE_ID_TO_SLUG, SLUG_TO_SERVICE, RELATED_SLUGS, outboundReferralUrl } from './slug-map'
import { groupIncidents, getLatestActivityMs, derivedSpanMinutes, bucketKey, autoMonitorState, AUTO_MONITOR_STATES, GROUP_THRESHOLD, type GroupingIncident, type GroupRow, type SingleRow } from './incident-grouping'
import { compareGroupedRows, rowTier } from './incident-sort'
import { buildShareUrl } from './share-url'
// #482 — is-down uses HASH-based CSP (not nonce): it stays edge-cached (s-maxage=60), and the
// handler hashes the rendered inline scripts per-response (a content hash survives caching, unlike a
// random nonce). So the no-nonce static script forms are used here; the inline handlers are still
// refactored to delegated listeners (CSP can't admit inline on*= via hashes cleanly).
import { audienceBeaconScript } from '../_shared/audience-beacon'
import { historyLinkAttrs, historyClickBeacon } from '../_shared/history-link'
import { CONSENT_INIT_COMMENT, consentInitScript } from '../_shared/consent-init'
import { clarityInitScript } from '../_shared/clarity'
import { cookieBannerHtml } from '../_shared/cookie-banner'
import { lastedLine, resolvedDurationMin } from '../../worker/src/prediction-accuracy'
import { EXTENSION_STORES, renderExtInstallCta, isClaudeSurface } from '../_shared/extension-cta'
import { renderDeviceCheck, DEVICE_CHECK_CSS } from '../_shared/device-check'
import { slackInstallUrl, slackLogoSvg } from '../_shared/slack-install'
import type { RegionStatusResult } from './region-status'
import { maintenanceHasEnded, maintenanceIsOngoing } from '../../worker/src/maintenance-phase'
import { estimateAccuracyText, isEstimateAccuracy, recoveryBaselineText, type EstimateAccuracy, type RecoveryBaseline } from '../../worker/src/recovery-baseline-text'
// #1053 — the note shape is owned by upstream-note.ts (where the claim is built); importing it keeps
// one definition of the contract instead of a second copy that can drift.
import type { UpstreamNote as UpstreamNoteLike } from './upstream-note'
import type { SharedUpstreamNote } from './shared-upstream-note'

/** Format recovery display — shared with worker/src/ai-analysis.ts */
function formatRecoveryDisplay(recovery: string): string {
  if (recovery === 'No historical data for estimation' || recovery === 'N/A') return 'Monitoring recovery signals'
  return recovery
}

/** Upper-bound recovery hours from an AI insight: the numeric `estimatedRecoveryHours` first, else
 *  parse the display string ("2–4h" → 4, "30m–1h" → 1, "45m" → 0.75). Mirrors the dashboard's
 *  `predictedHoursFrom` (worker/src/prediction-accuracy.ts) so both surfaces derive the bound the same
 *  way — the string-parse fallback matters for pre-deployment `ai:analysis` KV data without the
 *  numeric field. Returns null for "N/A" / "No historical data…" / missing. */
function recoveryUpperBoundHours(insight: { estimatedRecovery?: string; estimatedRecoveryHours?: number }): number | null {
  if (typeof insight.estimatedRecoveryHours === 'number' && insight.estimatedRecoveryHours > 0) return insight.estimatedRecoveryHours
  const s = insight.estimatedRecovery
  if (!s || s === 'N/A' || s === 'No historical data for estimation') return null
  const parts = String(s).split(/[–\-~]/).map((x) => x.trim()).filter(Boolean)
  const upper = parts[parts.length - 1]
  if (!upper) return null
  const h = upper.match(/(\d+(?:\.\d+)?)\s*h/i)
  const m = upper.match(/(\d+(?:\.\d+)?)\s*m/i)
  let hours = 0
  if (h) hours += parseFloat(h[1])
  if (m) hours += parseFloat(m[1]) / 60
  return hours > 0 ? hours : null
}

/** #1993 — the bound an ACTIVE incident is held to: the current estimate, else the first one when the
 *  current analysis gave none ("N/A"). Mirrors `liveBoundHours` (worker/src/prediction-accuracy.ts). */
function liveBoundEn(insight: { estimatedRecovery?: string; estimatedRecoveryHours?: number; firstEstimatedRecoveryHours?: number }): number | null {
  const current = recoveryUpperBoundHours(insight)
  if (current != null) return current
  const first = insight.firstEstimatedRecoveryHours
  return typeof first === 'number' && first > 0 ? first : null
}

/** #1003 — the bound a RESOLVED incident is SCORED against: the first, hindsight-free estimate.
 *  Mirrors the worker `scoringBaselineHours` (incident-history.ts) exactly — NUMERIC fields only, no
 *  display-string parse, so this SEO card and the Discord/`/feed`/corpus verdicts can never disagree
 *  about the same incident.
 *
 *  `estimatedRecoveryHours` is the CURRENT estimate, which the worker's re-analysis ratchets upward
 *  once an incident outruns its own prediction — scoring against it turns the model's misses into wins.
 *  Falls back to it only for analyses written before #1003. The LIVE helpers below use `liveBoundEn`
 *  instead. */
function scoringBaselineEn(insight: { estimatedRecoveryHours?: number; firstEstimatedRecoveryHours?: number }): number | null {
  const first = insight.firstEstimatedRecoveryHours
  if (typeof first === 'number' && first > 0) return first
  const current = insight.estimatedRecoveryHours
  return typeof current === 'number' && current > 0 ? current : null
}

/** True when an ACTIVE incident has already run past its estimated recovery upper bound, so the stale
 *  short range is no longer credible (a 2–4h estimate on an incident ongoing for days). Mirrors the
 *  frontend `estimateExceeded`. Gated on `resolvedAt`, a usable
 *  bound, and a startedAt. */
function recoveryEstimateExceeded(
  insight: { estimatedRecovery?: string; estimatedRecoveryHours?: number; firstEstimatedRecoveryHours?: number; startedAt?: string; resolvedAt?: string } | null | undefined,
): boolean {
  if (!insight || insight.resolvedAt) return false
  const bound = liveBoundEn(insight)
  if (bound == null || !insight.startedAt) return false
  const elapsed = Date.now() - new Date(insight.startedAt).getTime()
  return Number.isFinite(elapsed) && elapsed > 0 && elapsed > bound * 3_600_000
}

function recoveryClauseEn(insight: { estimatedRecovery: string; estimatedRecoveryHours?: number; firstEstimatedRecoveryHours?: number; startedAt?: string; resolvedAt?: string }): string {
  if (insight.resolvedAt) {
    const lasted = lastedLine(insight, insight, 'en')
    return lasted ? ` Lasted ${lasted.value}.` : ''
  }
  return ` Est. recovery: ${recoveryEstimateExceeded(insight) ? 'Exceeded typical pattern' : formatRecoveryDisplay(insight.estimatedRecovery)}.`
}

/** Whole-unit elapsed label ("12h" / "40m") — mirrors the frontend `approxElapsedText` (EN). */
function approxElapsedEn(min: number): string {
  if (min < 60) return `${Math.round(min)}m`
  return `${Math.round(min / 60)}h`
}

/** Overshoot multiple past which the specific estimate range is dropped as noise (#900). Mirrors
 *  `FAR_EXCEEDED_FACTOR` in `worker/src/prediction-accuracy.ts` — keep the two in sync. */
export const FAR_EXCEEDED_FACTOR = 3

/** Rich "still ongoing past the estimate" text for the AI card — "Ongoing ~12h · exceeded ~2–4h est."
 *  Shows WHY the estimate is void (how long it's been running). Once FAR past the estimate
 *  (> FAR_EXCEEDED_FACTOR×) the stale short range is dropped for "far exceeded est." (#900 — else a
 *  4–8h estimate keeps repeating on a 69h incident). Mirrors the frontend `exceededRecoveryText`;
 *  falls back to the terse "Exceeded typical pattern" when elapsed/range are unavailable. Caller
 *  gates on `recoveryEstimateExceeded`. Meta/share keep the terse wording. */
export function exceededRecoveryTextEn(
  insight: { estimatedRecovery?: string; estimatedRecoveryHours?: number; firstEstimatedRecoveryHours?: number; startedAt?: string },
  nowMs: number = Date.now(),
): string {
  const started = insight.startedAt ? new Date(insight.startedAt).getTime() : NaN
  const elapsedMin = Number.isFinite(started) ? (nowMs - started) / 60000 : NaN
  const raw = insight.estimatedRecovery
  const bound = liveBoundEn(insight)
  const range = raw && raw !== 'N/A' && raw !== 'No historical data for estimation'
    ? raw
    : (bound != null ? fmtMinEn(Math.round(bound * 60)) : null) // parity with JS predictedHoursText (fmtMin)
  if (!Number.isFinite(elapsedMin) || elapsedMin <= 0 || !range) return 'Exceeded typical pattern'
  if (bound != null && elapsedMin > bound * 60 * FAR_EXCEEDED_FACTOR) {
    return `Ongoing ~${approxElapsedEn(elapsedMin)} · far exceeded est.`
  }
  return `Ongoing ~${approxElapsedEn(elapsedMin)} · exceeded ~${range} est.`
}

export interface ServiceData {
  id: string
  name: string
  provider: string
  category: string
  status: string
  latency: number | null
  uptime30d: number | null
  uptimeSource?: string
  lastChecked: string
  incidents: Array<{
    id: string
    title: string
    status: string
    impact: string | null
    startedAt: string
    duration: string | null
    timeline?: Array<{ stage: string; text: string | null; at: string }>
    // #1292 — must be DECLARED, not merely present at runtime. Without it TypeScript's weak-type check
    // proves `isDailyRecordIncident` can never return true here, so all three Edge guards are dead code
    // by the type system's reckoning — and the moment anyone narrows these objects to their declared
    // shape (the normal way to satisfy the resulting TS2559) the guards silently return false and the
    // page regresses with a green suite. It survives at runtime only via JSON passthrough, and neither
    // `typecheck-worker.mjs` (scoped to worker/src) nor the esbuild Edge build would catch it.
    derived?: 'status_history'
    /** #1292 — the page-local day; see `worker/src/types.ts`. */
    derivedDay?: string
    /** #1622 — a `derived` row whose resource is still down now; see `worker/src/types.ts`. */
    continuing?: true
    /** #1390 — `startedAt` is an ANCHOR on this incident's own `resolvedAt`; no elapsed time is
     *  derivable. Declared for the same reason `derived` above is: an undeclared optional lets
     *  TypeScript's weak-type check prove the guards that read it can never fire. */
    startUnknown?: boolean
  }>
  scheduledMaintenances?: Array<{ id: string; title: string; scheduledFor: string; scheduledUntil: string | null; componentNames: string[]; description?: string; services?: string[] }>
  // #1614 — AIWatch's own records older than the live feed reaches (worker `incidentsBeyondFeed`).
  incidentsBeyondFeed?: ServiceData['incidents']
  aiwatchScore: number | null
  scoreGrade: string | null
  scoreConfidence?: string
  rank?: number
  rankTied?: boolean
  totalRanked?: number
  incidentSourceStale?: boolean
  // #1004 — the source-liveness flags. `sourceDead` (status page 4xx/deactivated, #689) and
  // `sourceUnknown` (fetch threw / 5xx, #714) both mean AIWatch could NOT read the provider's page —
  // so any "Yes/No" answer here would be a claim we cannot back. See `isStatusUnknown`.
  sourceDead?: boolean
  sourceUnknown?: boolean
  probeConfirmed?: boolean
  probeContradicted?: boolean
  /** #722 — BetterStack sub-threshold affected-resource count (degraded+downtime). When the
   *  service reads operational but this is >0, the provider page shows "Some services are down";
   *  surfaced as a yellow "partial" note. SEO answer stays "operational" — the service IS up overall. */
  partialCount?: number
  /** #604/#606 — per-component snapshot. Curated subset or dynamic displayAllComponents set
   *  preserved by the worker; `group` (e.g. 'Models') marks components that collapse together. */
  components?: Array<{ id: string; name: string; status: 'operational' | 'degraded' | 'down'; group?: string }>
  /** When true, the breakdown renders its sections in component-array order (groups interleaved among
   *  surface rows), instead of surfaces-first-then-groups. */
  componentGroupsInline?: boolean
}

interface Fallback {
  id: string
  name: string
  score: number | null
  status: string
}

function esc(s: string | null | undefined): string {
  if (s == null) return ''
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;')
}

function safeJsonLd(data: unknown): string {
  return JSON.stringify(data).replace(/</g, '\\u003c')
}

// (#482 removed escJsForAttr — the inline `onclick="...gtag(...JSON.stringify...)"` handlers it
//  guarded are gone; GA4 now fires from a delegated [data-ga] listener reading data-* attributes,
//  so there's no more JS-string-literal-inside-an-HTML-attribute to entity-escape.)

function statusEmoji(status: string): string {
  if (status === 'operational') return '&#x1F7E2;'
  if (status === 'partial') return '&#x1F7E1;'   // #722/#744 — yellow (visible header only)
  if (status === 'degraded') return '&#x1F7E1;'
  if (status === 'unknown') return '&#x26AA;'    // #1004 — white circle: source unreadable, no verdict
  if (status === 'down') return '&#x1F534;'
  // #1233 — an UNRECOGNISED value falls to the neutral circle, not to red. These chains all ended on the
  // red/'Down' arm, so a value this file does not know about published a fabricated outage on the SERP
  // answer. Fails the same way `statusVerdict` and `og.ts` do: never invent an outage, never claim health.
  return '&#x26AA;'
}

// #1004 — AIWatch could not READ the provider's status page, so it has no verdict to publish. This is
// the highest-reach surface AIWatch has (the SERP answer), and it was answering "Issues — X is having
// problems right now" off a `degraded` that only ever meant "our fetch failed 3 times" — which is what
// JetBrains' status-page migration did to Junie. `sourceDead` (4xx) already had this hole too.
//
// #1233 — the fetch-failure case is now carried by the STATUS, so the first clause below is the whole
// rule for a current payload. Two further clauses survive:
//   - `sourceDead` (#689) now publishes `unknown` unless a healthy direct probe promotes it to
//     `operational`; the flag survives as source provenance.
//   - the `sourceUnknown` + `degraded` pair is a transitional read of a payload cached before #1233,
//     not the rule (mirrors `normalizeCachedService` in `worker/src/status-verdict.ts`). Its window is
//     NOT a cache TTL: `/api/status/cached` decodes on read, so once the worker is deployed this page can
//     never see the legacy pair again. The window is "until the worker deploy happens" — open-ended,
//     because Vercel auto-deploys `api/` on merge while the worker deploy is manual.
function isStatusUnknown(service: ServiceData): boolean {
  if (service.status === 'unknown') return true
  if (service.sourceDead && !service.probeConfirmed) return true
  if (service.sourceUnknown && !service.probeContradicted && service.status === 'degraded') return true
  return false
}

/** The status the page may honestly ASSERT — 'unknown' when the source is unreadable. Unlike the
 *  #744 `partial` state (visible header only, since the service IS up overall), this one MUST also
 *  drive the <title>/meta: "No — operational" and "Issues" are both false when we can't see. */
function assertableStatus(service: ServiceData): string {
  return isStatusUnknown(service) ? 'unknown' : service.status
}

function statusLabel(status: string): string {
  if (status === 'operational') return 'Operational'
  if (status === 'degraded') return 'Degraded Performance'
  if (status === 'unknown') return 'Unknown'
  if (status === 'down') return 'Down'
  return 'Unknown'   // #1233 — unrecognised → neutral, not a fabricated outage
}

// #566 — SERP CTR. Answer the "Is X Down?" query directly in the <title>, <meta
// description>, and the on-page status line so Google's snippet (the meta OR an
// auto-generated one from page content) leads with the answer, like SaaSHub's "NO".
// Plain language only — "degraded" is dev jargon a panic visitor won't parse.
// Caveat: a SERP snippet reflects Google's last crawl, so during a fresh outage a
// stale "Operational" can show; accepted because services are operational ~99% of the
// time and the "updated every 5 minutes" freshness hint frames it as a live tracker.
function statusTitleLabel(status: string): string {
  if (status === 'operational') return 'Operational'
  if (status === 'degraded') return 'Having Issues'
  if (status === 'unknown') return 'Status Unknown'  // #1004 — we can't read the source; don't guess
  if (status === 'down') return 'Down Right Now'
  return 'Status Unknown'   // #1233 — unrecognised → neutral, not a fabricated outage
}

// Direct answer word + sentence fragment. yesno answers "Is it down?"; phrase completes
// "${displayName} ${phrase}".
function statusAnswer(status: string): { yesno: string; phrase: string } {
  if (status === 'operational') return { yesno: 'No', phrase: 'is operational' }
  if (status === 'degraded') return { yesno: 'Issues', phrase: 'is having problems right now' }
  // #1004 — an honest non-answer beats a confident wrong one. Say WHY, so a panicking visitor can tell
  // "AIWatch is blind" apart from "the service is broken".
  if (status === 'unknown') return { yesno: 'Unknown', phrase: "status can't be confirmed — AIWatch can't read the provider's status page right now" }
  if (status === 'down') return { yesno: 'Yes', phrase: 'is down right now' }
  // #1233 — unrecognised → the same honest non-answer, never a "Yes … is down right now" we cannot back.
  return { yesno: 'Unknown', phrase: "status can't be confirmed — AIWatch can't read the provider's status page right now" }
}

// #572: the is-down header links the monthly reports. Was hardcoded to /reports/2026-03/
// "March 2026 Report" (stale). Reports publish on a LAGGING, variable cadence — as of
// 2026-06-04 the latest live report is April (May not generated yet) — so a date-derived
// "previous month" link 404s. Determining the latest *existing* report reliably would need a
// per-render network probe of the reports site (bad for fast SSR) or a worker-cached
// latest-month, both overkill for a header link. Instead link the /reports/ index, which is
// always live and lists reports newest-first → the reader lands on the latest published one.
const REPORTS_INDEX_HREF = '/reports/'

// #575 — crowd-report collect endpoint (worker). Hardcoded like the OG image URL above; a one-line
// swap to http://localhost:8788/api/report-issue is the only change needed for local verification.
const REPORT_ENDPOINT = 'https://aiwatch-worker.p2c2kbf.workers.dev/api/report-issue'

/**
 * #1369 — the client-side "already reported this service TODAY?" guard, as browser source.
 *
 * The server (`worker/src/report.ts`) counts one report per IP per service per UTC day. This mirrors
 * that in the UI. It used to store a bare `'1'`, which localStorage never expires, so a single report
 * disabled this page's FAB on that browser forever — while the SPA copy promised "today".
 *
 * Stored value is the UTC date; the gate is equality with today. UTC because the server's
 * `reportDateKey` is `toISOString().slice(0, 10)`, and a local-date client would disagree with it for
 * part of every day outside UTC. Browsers already locked out self-heal on first load: `'1'` is not a
 * date, so it fails equality and the guard opens — no migration.
 *
 * Emitted as SOURCE TEXT, not imported: this runs in the visitor's browser inside an inline
 * `<script>`, and the Edge page and the SPA share no bundle. `src/utils/reportGuard.js` is the SPA's
 * copy of the same rule. `report-guard-sync.test.ts` EXECUTES this exact string against that module,
 * so the two cannot drift silently — the failure mode a `'1'`-vs-date divergence already caused once.
 */
export const REPORT_GUARD_CLIENT_JS = `
function reportGuardKey(svc){return 'aiwatch-reported-'+svc}
function reportGuardDay(){return new Date().toISOString().slice(0,10)}
function reportGuardHasToday(svc){try{return localStorage.getItem(reportGuardKey(svc))===reportGuardDay()}catch(e){return false}}
function reportGuardMarkToday(svc){try{localStorage.setItem(reportGuardKey(svc),reportGuardDay())}catch(e){}}
`

// Category labels for the gated report display. KEEP IN SYNC with worker/src/report.ts
// REPORT_CATEGORY_LABELS (the worker validates the ids; this only labels them for display).
const REPORT_CATEGORY_LABELS: Record<string, string> = {
  outage: 'Outage',
  degraded: 'Degraded performance',
  errors: 'Errors',
  login: 'Login / Auth',
  other: 'Other',
}
const REPORTS_INDEX_LABEL = 'Monthly Reports'

function statusColor(status: string): string {
  if (status === 'operational') return '#3fb950'
  if (status === 'partial') return '#d29922'   // #722/#744 — yellow (visible header only)
  if (status === 'degraded') return '#e86235'
  if (status === 'unknown') return '#8b949e'   // #1004 — neutral grey: no verdict
  if (status === 'down') return '#f85149'
  return '#8b949e'   // #1233 — unrecognised → neutral grey, not red
}

export function timeAgo(iso: string): string {
  const time = new Date(iso).getTime()
  if (Number.isNaN(time)) return 'unknown'
  const diff = Date.now() - time
  const mins = Math.floor(diff / 60000)
  if (mins < 1) return 'just now'
  if (mins < 60) return `${mins}m ago`
  const hrs = Math.floor(mins / 60)
  if (hrs < 24) return `${hrs}h ago`
  return `${Math.floor(hrs / 24)}d ago`
}

/** #1531 Part 6 — a CDN `stale-if-error` copy keeps its render-time label, so the page re-ages it on load. */
export function lastCheckedTime(iso: string): string {
  return `<time class="last-checked" datetime="${esc(iso)}">${esc(timeAgo(iso))}</time>`
}

export const LAST_CHECKED_CLIENT_JS = `document.addEventListener('DOMContentLoaded',function(){var t=document.querySelectorAll('time.last-checked[datetime]');for(var i=0;i<t.length;i++){var ms=new Date(t[i].getAttribute('datetime')).getTime();if(isNaN(ms))continue;var m=Math.floor((Date.now()-ms)/60000),h=Math.floor(m/60);t[i].textContent=m<1?'just now':m<60?m+'m ago':h<24?h+'h ago':Math.floor(h/24)+'d ago'}});`

/** #1292 — `dayOnly` drops the time of day and `derivedDay` supplies the date. A `status_history`-
 *  derived incident is reconstructed from a per-DAY downtime-seconds bucket, so its `startedAt` is our
 *  anchor inside that day, not the provider's instant. Every other incident's timestamp is
 *  provider-published, hence the single exception. Mirrors `src/utils/time.js`'s `formatDate`. */
function formatDate(iso: string, dayOnly = false, derivedDay?: string): string {
  // #1292 — when the incident carries its own page-local day, print THAT. The anchor is an arbitrary
  // instant inside it, so reading a date off the instant publishes a day the source never stated.
  const d = new Date(dayOnly && derivedDay ? `${derivedDay}T12:00:00Z` : iso)
  if (Number.isNaN(d.getTime())) return 'Unknown date'
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
  const day = `${months[d.getUTCMonth()]} ${d.getUTCDate()}`
  return dayOnly ? day : `${day}, ${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')} UTC`
}

/** #2062 — `LOCAL_TIME_CLIENT_JS` rewrites this in the viewer's zone; `text` is the no-JS fallback. */
export function localTimeTag(at: Date, text: string, attrs = ''): string {
  return `<time class="local-time" datetime="${at.toISOString()}"${attrs}>${esc(text)}</time>`
}

/** `formatDate` as markup; a day-only value gets no `local-time` class. */
function dateHtml(iso: string, dayOnly = false, derivedDay?: string): string {
  const d = new Date(dayOnly && derivedDay ? `${derivedDay}T12:00:00Z` : iso)
  const text = formatDate(iso, dayOnly, derivedDay)
  if (Number.isNaN(d.getTime())) return esc(text)
  return dayOnly ? `<time datetime="${d.toISOString().slice(0, 10)}">${esc(text)}</time>` : localTimeTag(d, text)
}

/** #2062 — the default shape is `src/utils/time.js`'s `formatDate`; the range shapes are
 *  `src/utils/maintenance.js`'s `formatMaintenanceRange`. */
export const LOCAL_TIME_CLIENT_JS = `document.addEventListener('DOMContentLoaded',function(){
function fmt(d,o,l){o.hourCycle='h23';return new Intl.DateTimeFormat(l||'en-US',o).format(d)}
function day(d){return fmt(d,{year:'numeric',month:'2-digit',day:'2-digit'},'en-CA')}
function full(d){return fmt(d,{month:'short',day:'numeric',hour:'2-digit',minute:'2-digit',timeZoneName:'short'})}
var t=document.querySelectorAll('time.local-time[datetime]');
for(var i=0;i<t.length;i++){
var d=new Date(t[i].getAttribute('datetime'));
var k=t[i].getAttribute('data-format');
t[i].textContent=k==='date'?day(d)
:k==='range-start'?fmt(d,{month:'short',day:'numeric',hour:'2-digit',minute:'2-digit'})
:k==='range-end'&&day(new Date(t[i].getAttribute('data-from')))===day(d)?fmt(d,{hour:'2-digit',minute:'2-digit',timeZoneName:'short'})
:full(d)}
var z=document.querySelectorAll('.local-time-utc');
for(var j=0;j<z.length;j++)z[j].textContent=''});`

/** #2062 — regroups the incident list by the viewer's local day, as the dashboard groups it. */
export function regroupClientJs(): string {
  return `document.addEventListener('DOMContentLoaded',function(){
var card=document.querySelector('[data-regroup]');if(!card)return;
var STATES=${JSON.stringify(AUTO_MONITOR_STATES)};
var fmt=new Intl.DateTimeFormat('en-CA',{year:'numeric',month:'2-digit',day:'2-digit'});
function attr(el,a){return el.getAttribute(a)}
function time(el){return el.querySelector('.incident-meta>time')}
function parse(html){var box=document.createElement('div');box.innerHTML=html;return box}
var all=Array.prototype.map.call(card.querySelectorAll('[data-index]'),function(el){
return {el:el,index:+attr(el,'data-index'),active:+attr(el,'data-active'),tier:+attr(el,'data-tier'),day:attr(el,'data-day'),span:attr(el,'data-span')}});
all.sort(function(a,b){return a.index-b.index});
var buckets=new Map(),plain=[],runs=[],rows=[];
all.forEach(function(u){
if(u.el.classList.contains('incident-group')){runs.push(u);return}
var title=attr(u.el,'data-bucket'),at=time(u.el);
if(title===null||!at){plain.push(u);return}
var key=JSON.stringify([fmt.format(new Date(attr(at,'datetime'))),title]),b=buckets.get(key);
if(!b){buckets.set(key,{title:title,units:[u]})}else{b.units.push(u)}});
buckets.forEach(function(b){
if(b.units.length<${GROUP_THRESHOLD}){rows.push.apply(rows,b.units);return}
function pick(k){return b.units.map(function(u){return u[k]})}
rows.push({title:b.title,index:b.units[0].index,active:Math.max.apply(null,pick('active')),tier:Math.min.apply(null,pick('tier')),day:null,items:pick('el')})});
var units=rows.concat(plain,runs);
function name(u){return u.el.querySelector('.incident-title').textContent}
units.sort(function(a,b){
if(a.day===null||a.day!==b.day)return b.active-a.active||a.index-b.index;
if(a.span!==null&&b.span!==null&&a.span!==b.span)return b.span-a.span;
return name(a).localeCompare(name(b))});
units.sort(function(a,b){return a.tier-b.tier});
var nodes=units.map(function(u){
if(!u.items)return u.el;
var g=parse(${JSON.stringify(groupHtml('', '', '', ''))}).firstChild;
var seen=u.items.map(function(el){return attr(el,'data-state')});
var states=STATES.filter(function(s){return seen.indexOf(s)>=0});
var head=g.querySelector('.incident-group-title');
head.prepend((states.length?states.join(' / ')+': ':'')+u.title);
head.querySelector('span').textContent='\\u00b7 '+u.items.length+'\\u00d7';
var times=u.items.map(time).sort(function(x,y){return attr(x,'datetime')<attr(y,'datetime')?-1:1});
var meta=g.querySelector('.incident-group-meta');
if(!u.items.every(function(el){return attr(el,'data-status')===attr(u.items[0],'data-status')}))meta.append(times[0].cloneNode(true),' \\u2192 ');
meta.append(times[times.length-1].cloneNode(true));
var list=g.querySelector('.incident-group-entries');
u.items.forEach(function(el){list.append(el)});
return g});
card.textContent='';
nodes.slice(0,${INCIDENT_PREVIEW_ROWS}).forEach(function(n){card.append(n)});
var rest=nodes.slice(${INCIDENT_PREVIEW_ROWS});
if(!rest.length)return;
var more=parse(${JSON.stringify(moreRowsHtml('', ''))});
more.querySelector('.ih-toggle').setAttribute('aria-label','Show '+rest.length+' more incidents');
more.querySelector('.ih-more-open').textContent='Show '+rest.length+' more';
var box=more.querySelector('.ih-rest');
rest.forEach(function(n){box.append(n)});
while(more.firstChild)card.append(more.firstChild)});`
}

/** True when this incident's timestamp was reconstructed by AIWatch rather than published. */
function isDailyRecordIncident(inc: { derived?: string } | null | undefined): boolean {
  return inc?.derived === 'status_history'
}

/** #1622 — a stored duration as shown: `24h 0m` reads `24h`. The stored string keeps its format, since
 *  `averageRecoveryMinutes` and the SPA's `parseDurationToMin` parse it back. */
export function displayDuration(duration: string): string {
  return duration.replace(/^(\d+h) 0m$/, '$1')
}

/** #1622 — the duration text of an incident row, with a `status_history` row's day-total qualifier. */
export function incidentDurationEn(inc: { duration?: string | null; derived?: string }): string | null {
  if (!inc.duration) return null
  return isDailyRecordIncident(inc) ? `${displayDuration(inc.duration)} that day` : displayDuration(inc.duration)
}

export function averageRecoveryMinutes(incidents: ReadonlyArray<{ status: string; duration?: string | null; derived?: string }>): number | null {
  const resolved = incidents.filter((i) => i.status === 'resolved' && i.duration && !isDailyRecordIncident(i))
  if (resolved.length === 0) return null
  const totalMins = resolved.reduce((sum, i) => {
    const h = i.duration!.match(/(\d+)h/)
    const m = i.duration!.match(/(\d+)m/)
    return sum + (h ? parseInt(h[1]) * 60 : 0) + (m ? parseInt(m[1]) : 0)
  }, 0)
  const avg = Math.round(totalMins / resolved.length)
  return avg > 0 ? avg : null
}

export function formatRecoveryMinutes(avg: number): string {
  return avg >= 60 ? displayDuration(`${Math.floor(avg / 60)}h ${avg % 60}m`) : `${avg} minutes`
}

// #539→og-fix — maps the social share `?e=` hint to an OG card status the generator renders
// (operational/degraded/down). 'reddit'/unknown/absent → fall through to live status (see renderPage).
// PRODUCERS of the `?e=` tokens this maps: worker/src/rss.ts (`serviceLink`) and worker/src/alerts.ts
// (`withdrawn` comes from rss.ts only — the Discord withdrawal alert links to the dashboard hash).
// An unlisted token is silently ignored (see `pinnedHint` below), which is safe but means the card
// falls back to LIVE status and the og:url un-pins — so a new token that is not added here is a
// no-op that no test or lint would surface. Pinned by the lockstep test in withdrawn.test.ts.
// #1106 `withdrawn` → `unknown` (the grey og style, not `operational`): the provider deleted the
// incident record, so we know nothing about the service's state at share time. Mapping it to
// `operational` would unfurl a green "Operational" card beside a message that says we have no
// recovery record — the one place in that feature where a surface would imply recovery.
const HINT_TO_OG_STATUS: Record<string, string> = { down: 'down', degraded: 'degraded', active: 'operational', resolved: 'operational', withdrawn: 'unknown' }

function formatElapsed(iso: string): string {
  const ms = Date.now() - new Date(iso).getTime()
  if (ms < 0 || Number.isNaN(ms)) return ''
  const min = Math.floor(ms / 60000)
  if (min < 1) return 'just now'
  if (min < 60) return `${min}m ago`
  const h = Math.floor(min / 60)
  if (h < 24) return `${h}h ${min % 60}m ago`
  const d = Math.floor(h / 24)
  return `${d}d ${h % 24}h ago`
}

export function renderScheduledMaintenance(windows: ServiceData['scheduledMaintenances'] | undefined, phase: 'ongoing' | 'upcoming', now = Date.now()): string {
  if (!windows?.length) return ''
  return windows.filter((window) => !maintenanceHasEnded(window, now) && maintenanceIsOngoing(window, now) === (phase === 'ongoing')).map((window) => {
    const start = new Date(window.scheduledFor)
    const end = window.scheduledUntil ? new Date(window.scheduledUntil) : null
    if (Number.isNaN(start.getTime())) return ''
    const full = (d: Date) => d.toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'UTC' })
    const range = end && !Number.isNaN(end.getTime())
      ? `${localTimeTag(start, full(start), ' data-format="range-start"')}–${localTimeTag(end, end.toISOString().slice(0, 10) === start.toISOString().slice(0, 10) ? end.toLocaleString('en-US', { timeStyle: 'short', timeZone: 'UTC' }) : full(end), ` data-format="range-end" data-from="${start.toISOString()}"`)}`
      : localTimeTag(start, full(start))
    const components = window.componentNames.length ? `<div style="font-size:13px;color:#8b949e;margin:6px 0 0">Affected: ${esc(window.componentNames.join(', '))}</div>` : ''
    const description = window.description ? `<p style="margin:6px 0 0">${esc(window.description)}</p>` : ''
    const services = window.services?.length ? `<div style="font-size:13px;color:#8b949e;margin:6px 0 0">Services: ${esc(window.services.join(', '))}</div>` : ''
    return `<div style="background:#0d1117;border:1px solid rgba(255,255,255,0.07);border-left:3px solid #58a6ff;border-radius:8px;padding:16px;margin:12px 0">
<div style="font-family:'IBM Plex Mono',monospace;font-size:11px;text-transform:uppercase;letter-spacing:0.06em;color:#8b949e;margin-bottom:6px">${phase === 'ongoing' ? 'Maintenance in progress' : 'Scheduled maintenance'}</div>
<div style="font-weight:600">${esc(window.title)}</div>
<div style="font-size:13px;color:#8b949e;margin:4px 0 0">${range}<span class="local-time-utc"> UTC</span></div>${description}${components}${services}
</div>`
  }).join('')
}

export function renderPage(
  slug: string,
  service: ServiceData | null,
  seo: ServiceSEO,
  fallbacks: Fallback[],
  aiInsight?: { summary: string; progress?: string; estimatedRecovery: string; affectedScope: string[]; analyzedAt: string; needsFallback?: boolean; resolvedAt?: string; estimatedRecoveryHours?: number; firstEstimatedRecoveryHours?: number; startedAt?: string } | null,
  // Region recommendation (refs #422 Phase 2). When the affected service has
  // region-specific incidents AND at least one healthy region, surface an
  // actionable "Try region: X" line right under the AI Insight block. Null
  // when the service has no region map, no relevant incident, or every region
  // is hit (allDown — no useful recommendation).
  regionRec?: RegionStatusResult | null,
  // #575 — recent crowd "Report an issue" entries for the GATED display. The caller (api/is-down.ts)
  // only populates this when an independent signal already shows a problem, so a non-empty list here
  // is already corroborated; an operational page passes [] and the section renders nothing.
  reports?: Array<{ cat: string; desc: string; ts: number }>,
  // OG status hint (the `?e=` share param, #539→og-fix). When a tweet/social link carries a status
  // hint (an outage/recovery share built by buildTweetDrafts), PIN the OG card's status to it so the
  // unfurled card matches the post's moment — instead of the live status, which can have already
  // drifted (the incident resolved/flapped) by the time the platform fetches the card. The page body
  // still shows live status; only the social card is pinned. Absent / `reddit` → live status.
  ogStatusHint?: string | null,
  // #574 — supply-chain note for THIS service (set by api/is-down.ts when it's in the banner's
  // affectedNow/mayBeAffected). `confirmed` = currently degraded (vs estimated AWS-dependent). null otherwise.
  supplyChainNote?: { regions: string; confirmed: boolean } | null,
  // #804 — per-incident token (the share link's `&i=`). Included in og:url ONLY (alongside the `?e=`
  // hint) so a NEW outage is a distinct social-card identity from the prior `?e=down` share — platforms
  // cache/dedupe the card by og:url (not the fetched URL) for ~7d, so without it a fresh outage reused
  // the stale card. canonical / <title> / JSON-LD stay clean (SEO indexes those, not og:url). The caller
  // (api/is-down.ts) has already sanitized it to id-safe chars.
  ogIncidentToken?: string | null,
  // #926 — the FULL per-incident AI analysis list for the visible AI Analysis card, so a service with
  // multiple active incidents renders one card each (parity with the dashboard AnalysisModal). The scalar
  // `aiInsight` above remains the primary [0] for meta/share/OG. Omitted/empty → fall back to the single
  // `aiInsight` (older callers / single-incident path) so the card still renders.
  aiInsights?: Array<{ summary: string; progress?: string; estimatedRecovery: string; affectedScope: string[]; analyzedAt: string; needsFallback?: boolean; resolvedAt?: string; estimatedRecoveryHours?: number; firstEstimatedRecoveryHours?: number; startedAt?: string; incidentTitle?: string }> | null,
  // #1053 — cross-provider upstream note for THIS service: its own status page names a provider that
  // is itself down. Set by api/is-down.ts from /api/status/cached's `upstreamLinks`; null when the
  // worker's gate did not fire OR when the worker predates #1053 (deploy skew — Vercel ships this on
  // merge, the worker deploy is manual). Distinct from `supplyChainNote`, which is AWS-region-scoped.
  upstreamNote?: UpstreamNoteLike | null,
  // #1062 facet B — set when the outage ROUTES to a capability tier (e.g. "Image generation"); names the
  // affected capability in the Alternatives headings so a routed recommendation self-describes. Absent = a
  // normal outage (heading stays generic).
  fallbackCapabilityLabel?: string,
  // #1697 — this service's past recovery times, from /api/status/cached's `recoveryBaseline`. Absent
  // below the worker's floor of 10 qualifying incidents, or from a worker that predates it.
  recoveryBaseline?: RecoveryBaseline | null,
  fallbacksUnavailable = false,
  // #1753 — a listed service's substitutes, one entry per use; rendered under "For <use>" subheadings.
  fallbackGroups?: Array<{ use: string; items: Fallback[] }>,
  estimateAccuracy?: EstimateAccuracy | null,
  sharedUpstreamNotes: SharedUpstreamNote[] = [],
): string {
  // #566: lead the SERP title with the live status answer (falls back to "Live Status"
  // when status data is unavailable) so the result answers the query before the click.
  const title = service
    ? `Is ${seo.displayName} Down? ${statusTitleLabel(assertableStatus(service))} | AIWatch`
    : `Is ${seo.displayName} Down? Live Status | AIWatch`
  const desc = buildMetaDescription(seo, service, aiInsight ?? null)
  const canonical = `https://ai-watch.dev/is-${slug}-down`

  // Dynamic OG image URL — cache busted per 10-min window on the LIVE page only (see the `v` line).
  // Pin the card status to the share hint when present (so a tweet's card matches the post moment,
  // not the live status that may have drifted by unfurl time). HINT_TO_OG_STATUS (module scope) maps
  // the `?e=` hint → an og status the generator knows; 'reddit'/unknown/absent falls through to live.
  // `hasOwnProperty.call` (not a bare index) so an inherited key can't masquerade as a pin: with a plain
  // lookup `?e=__proto__`/`?e=constructor` are truthy, which would pin the card to a stringified builtin
  // as `status=` AND (since #1103 keys the buster off the same expression) suppress it. Raw query input
  // (api/is-down.ts) — same idiom, same reason as `resolveAnnouncementFrom` (api/_intro/announcements.ts).
  const pinnedHint = ogStatusHint && Object.prototype.hasOwnProperty.call(HINT_TO_OG_STATUS, ogStatusHint) ? ogStatusHint : null
  // #1004 — the ASSERTABLE status: the og:image + og:title are what actually get unfurled in Slack/X/
  // Discord, so an unreadable source must not publish "Having Issues" there while the page title says
  // "Status Unknown". (og.ts carries a matching `unknown` style — without it the card falls back to a
  // green "Operational".) The explicit `?e=` pinned hint still wins, as before.
  const ogStatus = (pinnedHint && HINT_TO_OG_STATUS[pinnedHint]) || (service ? assertableStatus(service) : 'operational')
  // #1103 — "is this og:url a frozen card identity?". EITHER pin freezes it on its own (see the ogQuery
  // build below: `e` and `i` are set independently), so an `?i=`-only share — a fresh outage token with
  // no status hint — is just as frozen as an `?e=down` one. The cache-buster gate keys on THIS, not on
  // `pinnedHint`: keying on the hint alone left exactly the #1103 bug (frozen og:url, moving og:image)
  // reachable for that case. Our own emitters always pair `&i=` with `?e=` (worker/src/alerts.ts), so
  // this is closing a latent hole, not an observed one.
  const ogUrlPinned = Boolean(pinnedHint || ogIncidentToken)
  const ogParams = new URLSearchParams({ service: seo.displayName, status: ogStatus })
  if (service?.aiwatchScore != null && Number.isFinite(service.aiwatchScore)) ogParams.set('score', String(service.aiwatchScore))
  if (typeof service?.uptime30d === 'number' && !Number.isNaN(service.uptime30d)) ogParams.set('uptime', service.uptime30d.toFixed(2))
  // #1103 — the buster is for the LIVE page only. A PIN exists to make the card represent the SHARE
  // MOMENT, so its image must not move afterwards — yet the bucket handed the crawler a fresh og:image
  // URL every 10 minutes under a share whose og:url never changes. Gated on `ogUrlPinned` (defined
  // above), not `pinnedHint`: an `?i=`-only share is pinned the same way.
  //   Diagnosed on a Claude outage share whose card unfurled with title + description and no image. The
  //   fetch tally and the ruled-out causes are recorded in #1103.
  //   INFERRED: that the moving URL is WHY the card stays imageless. X's ingestion pipeline is not
  //   observable to us, so only the URL-moves half is verifiable; the causal half is a hypothesis.
  // A pinned share needs no buster: /api/og draws the PNG from `service`/`status`/`score`/`uptime` alone
  // (the handler in worker/src/index.ts never reads `v`), so the URL changes whenever those inputs do.
  // The live page keeps the buster as a deliberately conservative choice — the same argument makes it
  // redundant there too, but that surface is outside #1103's evidence. It is NOT what makes the live card
  // follow status: #488/#1057 do that upstream, by refreshing the status cache these params are read from.
  // Residual (not addressed here): `score`/`uptime` stay live, so a pinned URL still moves when they tick.
  // Dropping them would freeze the URL completely at the cost of stripping Score/Uptime off the card;
  // freezing them at the share moment needs a per-share snapshot store. Revisit only if a post-fix share
  // still unfurls imageless (#1103 verify-after).
  if (!ogUrlPinned) ogParams.set('v', String(Math.floor(Date.now() / 600_000))) // 10-min cache bust
  const ogImageUrl = `https://aiwatch-worker.p2c2kbf.workers.dev/api/og?${ogParams.toString()}`

  // og:url carries the `?e=` hint AND the #804 per-incident token so each share MOMENT/OUTAGE is a
  // distinct social-card identity. Social platforms (Twitter/FB/LinkedIn) cache + dedupe cards by
  // og:url, NOT by the URL actually fetched — so with a query-less og:url every `?e=down`/`?e=resolved`
  // share collapses onto the same cached card (#740: an outage tweet showed the stale operational
  // card), and even with `?e=down` pinned, a NEW outage reused the PRIOR outage's cached card because
  // the og:url was byte-identical across outages (#804: the `&i=<incId>` token fixes that). canonical
  // stays clean (`.../is-…-down`) for SEO — Google indexes that, not og:url.
  const ogQuery = new URLSearchParams()
  if (pinnedHint) ogQuery.set('e', pinnedHint)
  if (ogIncidentToken) ogQuery.set('i', ogIncidentToken)
  const ogUrl = [...ogQuery.keys()].length ? `${canonical}?${ogQuery.toString()}` : canonical
  // og:title / twitter:title pin to the hint too (via ogStatus) so the card headline matches the
  // pinned IMAGE — otherwise the card reads "Operational" (live) over a "Degraded" image. The page
  // <title>/canonical/JSON-LD stay LIVE (the body shows live status); only the social card is pinned.
  const ogTitle = service
    ? `Is ${seo.displayName} Down? ${statusTitleLabel(ogStatus)} | AIWatch`
    : title
  const outageActive = service ? ['down', 'degraded'].includes(assertableStatus(service)) : false

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>${esc(title)}</title>
<meta name="description" content="${esc(desc)}">
<link rel="canonical" href="${esc(canonical)}">
<link rel="icon" type="image/png" href="/favicon.png">
<link rel="alternate" type="application/rss+xml" title="${esc(seo.displayName)} incidents — AIWatch" href="https://ai-watch.dev/feed/${esc(slug)}">

<!-- Open Graph -->
<meta property="og:type" content="website">
<meta property="og:url" content="${esc(ogUrl)}">
<meta property="og:title" content="${esc(ogTitle)}">
<meta property="og:description" content="${esc(desc)}">
<meta property="og:image" content="${esc(ogImageUrl)}">
<meta property="og:site_name" content="AIWatch">

<!-- Twitter -->
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="${esc(ogTitle)}">
<meta name="twitter:description" content="${esc(desc)}">
<meta name="twitter:image" content="${esc(ogImageUrl)}">

<meta name="theme-color" content="#080c10">

${CONSENT_INIT_COMMENT}
${consentInitScript()}
${clarityInitScript()}
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=IBM+Plex+Mono:wght@400;500;600&family=IBM+Plex+Sans:wght@400;500;600&display=swap" rel="stylesheet">

${renderJsonLd(slug, seo, service)}
${renderBreadcrumbJsonLd(slug, seo)}
${renderFaqJsonLd(seo)}

<style>
:root{color-scheme:dark}
*{margin:0;padding:0;box-sizing:border-box}
body{font-family:'IBM Plex Sans',sans-serif;background:#080c10;color:#e6edf3;line-height:1.6}
.mono{font-family:'IBM Plex Mono',monospace}
a{color:#58a6ff;text-decoration:none}
a:hover{text-decoration:underline}
.container{max-width:720px;margin:0 auto;padding:24px 16px}
.header{text-align:center;padding:40px 0 32px}
.status-dot{display:inline-block;width:14px;height:14px;border-radius:50%;margin-right:8px;vertical-align:middle}
h1{font-size:28px;font-weight:600;margin-bottom:8px}
h2{font-size:18px;font-weight:600;margin:32px 0 16px;color:#e6edf3}
.meta{font-size:13px;color:#8b949e;margin:8px 0}
.card{background:#0d1117;border:1px solid rgba(255,255,255,0.07);border-radius:8px;padding:16px;margin:12px 0}
.score-badge{display:inline-block;padding:3px 10px;border-radius:4px;font-size:12px;font-weight:500}
.incident-item{padding:10px 0;border-bottom:1px solid rgba(255,255,255,0.07)}
.incident-item:last-child{border-bottom:none}
.incident-title{font-size:14px;font-weight:500}
.incident-meta{font-size:12px;color:#8b949e;margin-top:4px}
.impact-major{color:#f85149}.impact-minor{color:#e86235}
.incident-group{padding:10px 0;border-bottom:1px solid rgba(255,255,255,0.07)}
.incident-group:last-child{border-bottom:none}
.incident-group>summary{list-style:none;cursor:pointer;display:flex;justify-content:space-between;align-items:baseline;gap:12px}
.incident-group>summary::-webkit-details-marker{display:none}
.incident-group>summary::before{content:"▸";display:inline-block;color:#8b949e;margin-right:6px;transition:transform 0.15s}
.incident-group[open]>summary::before{transform:rotate(90deg)}
.incident-group-title{font-size:14px;font-weight:500;flex:1;min-width:0}
.incident-group-meta{font-size:12px;color:#8b949e;white-space:nowrap}
.incident-group-entries{margin:6px 0 0 20px;padding-left:10px;border-left:1px solid rgba(255,255,255,0.08)}
.incident-group-entries .incident-item{padding:6px 0}
${INCIDENT_TIMELINE_CSS}
/* #756 — component group (e.g. "Models · 11 components"): native <details> marker hidden, replaced
   by a larger (13px) custom chevron rendered next to the count text (NOT floated to the far right —
   margin-left:auto was dropped per UX feedback so the toggle reads as part of the label). */
.comp-group>summary{list-style:none;cursor:pointer;display:flex;align-items:center;gap:8px;padding:4px 0}
.comp-group>summary::-webkit-details-marker{display:none}
.comp-group-chev{font-size:13px;line-height:1;color:#c9d1d9}
.comp-group-chev::after{content:"▾";display:inline-block;transition:transform 0.15s}
.comp-group:not([open]) .comp-group-chev::after{transform:rotate(-90deg)}
.ih-toggle{position:absolute;width:1px;height:1px;opacity:0;pointer-events:none}
.ih-rest{display:none}
.ih-toggle:checked~.ih-rest{display:block}
.ih-more-label{display:inline-block;cursor:pointer;font-size:12px;color:#8b949e;padding:10px 0 2px;user-select:none}
.ih-more-label:hover{color:#c9d1d9}
.ih-history{font-size:13px;margin:8px 0 0;text-align:right}
.ih-more-label::before{content:"▾";display:inline-block;color:#8b949e;margin-right:6px;transition:transform 0.15s}
.ih-toggle:checked~.ih-more-label::before{transform:rotate(180deg)}
.ih-more-close{display:none}
.ih-toggle:checked~.ih-more-label .ih-more-open{display:none}
.ih-toggle:checked~.ih-more-label .ih-more-close{display:inline}
.ih-toggle:focus-visible~.ih-more-label{outline:2px solid #58a6ff;outline-offset:2px}
.faq-item{margin:16px 0}
.faq-q{font-weight:600;font-size:15px;margin-bottom:6px}
.faq-a{font-size:14px;color:#8b949e}
${ERRORS_CSS}
.fallback-item{display:flex;justify-content:space-between;align-items:center;gap:12px;padding:10px 14px;background:#161b22;border-radius:6px;margin:8px 0}
.fallback-info{display:flex;flex-direction:column;gap:3px;min-width:0}
.fallback-name{font-weight:500;font-size:14px}
.fallback-score{font-size:12px;color:#8b949e}
.fallback-try{display:inline-block;padding:5px 11px;border:1px solid #2ea043;color:#3fb950;border-radius:6px;font-size:12px;font-weight:600;text-decoration:none;white-space:nowrap}
.fallback-try:hover{background:#2ea043;color:#fff}
.fallback-use{font-size:12px;color:#8b949e;margin:14px 2px 4px}.fallback-use:first-child{margin-top:2px}
.fallback-disclosure{font-size:11px;color:#8b949e;opacity:0.85;margin:10px 2px 0}
.footer{text-align:center;padding:32px 0;font-size:13px;color:#484f58;border-top:1px solid rgba(255,255,255,0.07);margin-top:40px}
${ALERT_CTA_CSS}
/* #888 — quiet standalone install strip below the answer/alert block (NOT a loud promo banner; muted card tone to avoid banner-blindness). */
.ext-strip{margin:12px 0 0;padding:9px 14px;border:1px solid #21262d;border-radius:8px;background:#0d1117;text-align:center;font-size:13px;line-height:1.45;color:#8b949e}
.ext-strip a{display:inline-block;margin:8px 8px 0}
.ext-strip img{display:block}
/* #575/#744 — floating "Report an issue" entry (mirrors the dashboard Overview FAB): always visible,
   decoupled from the alert CTA. Bottom-right, clears the share bar / mobile footer by scroll. */
.report-fab{position:fixed;bottom:20px;right:20px;z-index:40;display:inline-flex;align-items:center;gap:6px;padding:10px 16px;border-radius:999px;font-size:13px;font-weight:500;font-family:inherit;background:#161b22;color:#e6edf3;border:1px solid rgba(255,255,255,0.18);box-shadow:0 4px 12px rgba(0,0,0,0.4);cursor:pointer}
.report-fab:hover{filter:brightness(1.15)}
.report-fab:disabled{cursor:default;color:#3fb950;border-color:#3fb950}
.report-modal{position:fixed;inset:0;background:rgba(0,0,0,0.6);display:flex;align-items:center;justify-content:center;padding:16px;z-index:50}
.report-modal[hidden]{display:none}
.report-modal-card{background:#161b22;border:1px solid rgba(255,255,255,0.12);border-radius:10px;padding:24px;width:100%;max-width:460px;text-align:left}
.report-modal-card h2{font-size:20px;margin:0 0 16px}
.report-label{display:block;font-size:11px;text-transform:uppercase;letter-spacing:0.08em;color:#8b949e;margin:0 0 6px;font-weight:600}
.report-label-row{display:flex;justify-content:space-between;align-items:baseline;margin-top:14px}
.report-count{font-size:12px;color:#8b949e}
.report-input{width:100%;box-sizing:border-box;background:#0d1117;border:1px solid rgba(255,255,255,0.14);border-radius:6px;color:#e6edf3;font-size:14px;font-family:inherit;padding:10px 12px}
select.report-input{appearance:none;-webkit-appearance:none;padding-right:38px;background-image:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='12' height='12' viewBox='0 0 12 12'%3E%3Cpath d='M2 4l4 4 4-4' stroke='%238b949e' stroke-width='1.5' fill='none' stroke-linecap='round' stroke-linejoin='round'/%3E%3C/svg%3E");background-repeat:no-repeat;background-position:right 14px center}
textarea.report-input{min-height:72px;resize:vertical}
.report-actions{display:flex;gap:10px;margin-top:18px}
.report-actions .btn{flex:1}
.report-msg{margin:12px 0 0;font-size:13px;color:#3fb950}
.report-feed-note{font-size:12px;color:#8b949e;margin:0 0 10px;line-height:1.5}
.report-feed-desc{color:#c9d1d9}
.rep-toggle{position:absolute;width:1px;height:1px;opacity:0;pointer-events:none}
.rep-rest{display:none}
.rep-toggle:checked~.rep-rest{display:block}
.rep-more-label{display:inline-block;cursor:pointer;font-size:12px;color:#8b949e;padding:10px 0 2px;user-select:none}
.rep-more-label:hover{color:#c9d1d9}
.rep-more-label::before{content:"▾";display:inline-block;color:#8b949e;margin-right:6px;transition:transform 0.15s}
.rep-toggle:checked~.rep-more-label::before{transform:rotate(180deg)}
.rep-more-close{display:none}
.rep-toggle:checked~.rep-more-label .rep-more-open{display:none}
.rep-toggle:checked~.rep-more-label .rep-more-close{display:inline}
.rep-toggle:focus-visible~.rep-more-label{outline:2px solid #58a6ff;outline-offset:2px}
${DEVICE_CHECK_CSS}
.links{display:flex;flex-wrap:wrap;gap:8px;margin-top:12px}
.links a{font-size:13px;padding:6px 12px;background:#161b22;border:1px solid rgba(255,255,255,0.07);border-radius:4px;color:#8b949e}
.links a:hover{color:#e6edf3;text-decoration:none}
.share-bar{display:flex;gap:8px;justify-content:center;flex-wrap:wrap;margin:24px 0}
.share-btn{display:inline-flex;align-items:center;gap:6px;padding:8px 16px;border-radius:6px;font-size:13px;font-weight:500;border:1px solid rgba(255,255,255,0.1);cursor:pointer;transition:opacity 0.2s}
.share-btn:hover{opacity:0.85;text-decoration:none}
.share-x{background:#000;color:#fff;border-color:#333}
.share-threads{background:#000;color:#fff;border-color:#333}
.share-kakao{background:#FEE500;color:#191919;border-color:#FEE500}
.share-copy{background:#161b22;color:#e6edf3;border-color:rgba(255,255,255,0.14)}
.share-copy.copied{background:#1a3d22;border-color:#3fb950;color:#3fb950}
@media(max-width:600px){h1{font-size:22px}.container{padding:16px 12px}.incident-group>summary{flex-direction:column;align-items:flex-start;gap:2px}.incident-group-title{flex:none}.incident-group-meta{white-space:normal}.fallback-item{gap:10px}}
</style>
<script>${LAST_CHECKED_CLIENT_JS}</script>
<script>${regroupClientJs()}</script>
<script>${LOCAL_TIME_CLIENT_JS}</script>
</head>
<body>
<div class="container">

${renderStatusHeader(service, seo)}
${renderCTA(seo, service ? assertableStatus(service) : 'operational', slug, service?.id ?? slug)}
${isClaudeSurface(service?.id ?? slug) ? renderExtInstallCta(EXTENSION_STORES, { loc: 'is_down_page', variant: 'is-down' }) : ''}
${renderDeviceCheck(resolveBeaconSvcId(slug, service), outageActive)}
${renderAIInsight(aiInsights && aiInsights.length > 0 ? aiInsights : aiInsight, service ? assertableStatus(service) : undefined, fallbacks, fallbackCapabilityLabel, hasLiveIncident(service), recoveryBaseline ?? undefined, fallbackGroups, estimateAccuracy ?? undefined)}
${supplyChainNote ? `<p class="meta" style="color:#d29922">&#x26A0;&#xFE0F; AWS infrastructure issue (${esc(supplyChainNote.regions)}) &mdash; ${supplyChainNote.confirmed ? `${esc(seo.displayName)} is degraded and attributes it to an AWS/upstream issue` : `${esc(seo.displayName)} runs on AWS and may be affected`}</p>` : ''}
${renderUpstreamNote(upstreamNote, seo.displayName)}
${renderSharedUpstreamNotes(sharedUpstreamNotes, seo.displayName)}
${renderRegionRecommendation(regionRec ?? null, slug)}
${renderComponents(service)}
${renderScheduledMaintenance(service?.scheduledMaintenances, 'ongoing')}
${renderScheduledMaintenance(service?.scheduledMaintenances, 'upcoming')}
${renderIncidents(service)}
${renderReportFeed(reports, seo)}
${renderDescription(seo, service)}
${renderErrors(seo)}
${renderFAQ(seo)}
${renderFallbacks(seo, fallbacks, service?.id, fallbackCapabilityLabel, fallbacksUnavailable, fallbackGroups)}
${renderShareButtons(seo, service, canonical, ogImageUrl, aiInsight)}
${renderBadgeEmbed(slug, seo)}
${renderFooter(slug)}

</div>
${renderDelegatedListeners(resolveBeaconSvcId(slug, service), outageActive)}
${cookieBannerHtml()}
</body>
</html>`
}

/**
 * #1287 — the service id the audience beacon reports, resolved WITHOUT a status read.
 *
 * This used to be `service?.id ?? slug`, and the fallback fires whenever the status read did not
 * produce this service's row — which includes the paths where the worker is under strain, i.e. the
 * outage window this metric exists to measure.
 *
 * A slug is not an id on 10 of the 43 pages, including the busiest (`claude-api` → `claude`,
 * `claude-code` → `claudecode`, `openai-api` → `openai`, …), so those posts were rejected and the
 * view was DELETED — not booked as unknown, simply absent, and absent is indistinguishable from
 * nobody having visited.
 *
 * `SLUG_TO_SERVICE` is static data, so the id is available whether or not the status read worked.
 * The `?? slug` tail remains only for a slug outside the map, which routing does not produce.
 */
export function resolveBeaconSvcId(slug: string, service: { id: string } | null | undefined): string {
  return service?.id ?? SLUG_TO_SERVICE[slug]?.id ?? slug
}

// #482 — one always-rendered, CSP-safe delegated-listener block replacing every inline on*= handler.
// GA4 link clicks fire from data-ga (+ data-ga-loc / -source / -svc / -region / -from / -to /
// -method / -item); the copy/share buttons fire from data-action, calling the global functions
// defined in the renderCTA / renderShareButtons inline scripts (looked up at click time, so script
// order doesn't matter). This <script> is hashed into the page CSP by the api/is-down.ts handler.
export function renderDelegatedListeners(svcId: string, active: boolean): string {
  return `<script>
// #842-B — consent-free outage-moment audience beacon. Fires once on load, OUTSIDE any GA/consent
// guard (no cookie, no PII: the referrer is reduced to its HOSTNAME client-side). classifyReferrer folds ref+utm to a fixed source bucket
// server-side. → one WAE point → daily is-down Audience. Shared with the group page (#1193), which
// the Reddit block's family link points at — see api/_shared/audience-beacon.ts. This is the per-service surface (#1280).
${audienceBeaconScript(svcId, active, 'service')}
document.addEventListener('click', function (e) {
  var g = e.target.closest('[data-ga]');
  if (g) {
    var d = g.dataset;
    // #842 — consent-free outbound-referral beacon. Fires regardless of GA consent (GA's
    // outbound_fallback_click is the consent-gated floor; this is the honest count for the sponsor
    // evidence). connect-src allows the worker origin; the link opens in a new tab so the page stays.
    if (d.ga === 'outbound_fallback_click' && d.gaTo) {
      try { fetch('https://aiwatch-worker.p2c2kbf.workers.dev/api/referral', { method: 'POST', keepalive: true, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ from: d.gaFrom || '', to: d.gaTo }) }).catch(function () {}); } catch (e2) {}
    }
    // #1612 — consent-free count of the 30-day history link (GA below is the consent-gated floor).
    ${historyClickBeacon(active, 'service')}
    if (typeof gtag === 'function') {
      var p = {};
      if (d.gaLoc) p.location = d.gaLoc;
      if (d.gaSource) p.source = d.gaSource;
      if (d.gaSvc) p.service_id = d.gaSvc;
      if (d.gaRegion) p.recommended_region = d.gaRegion;
      if (d.gaFrom) p.from_service = d.gaFrom;
      if (d.gaTo) p.to_service = d.gaTo;
      if (d.gaMethod) { p.method = d.gaMethod; p.content_type = 'is_x_down'; }
      if (d.gaItem) p.item_id = d.gaItem;
      if (d.gaDest) p.destination = d.gaDest;
      gtag('event', d.ga, p);
    }
  }
  var a = e.target.closest('[data-action]');
  if (!a) return;
  switch (a.getAttribute('data-action')) {
    case 'copy-rss': if (typeof copyRss === 'function') copyRss(a); break;
    case 'copy-slack': if (typeof copySlackFeed === 'function') copySlackFeed(a); break;
    case 'copy-link': if (typeof copyLink === 'function') copyLink(a); break;
    case 'copy-badge': if (typeof copyBadge === 'function') copyBadge(a); break;
    case 'share-kakao': if (typeof shareKakao === 'function') shareKakao(); break;
    case 'select': a.select(); break;
  }
});
</script>`
}

function renderJsonLd(slug: string, seo: ServiceSEO, service: ServiceData | null): string {
  const data: Record<string, unknown> = {
    '@context': 'https://schema.org',
    '@type': 'WebPage',
    'name': `Is ${seo.displayName} Down?`,
    'url': `https://ai-watch.dev/is-${slug}-down`,
    'description': seo.description,
    'isPartOf': { '@type': 'WebSite', 'name': 'AIWatch', 'url': 'https://ai-watch.dev' },
  }
  if (service) {
    data['dateModified'] = service.lastChecked
  }
  return `<script type="application/ld+json">${safeJsonLd(data)}</script>`
}

// #887 — BreadcrumbList (AIWatch → is-{service}-down). Still a valid, rendered rich result in 2026
// (unlike FAQPage, whose SERP feature Google ended 2026-05-07 — that schema is kept for AI parsing
// only). Gives the page a clean breadcrumb trail + entity context for both Google and AI answer engines.
function renderBreadcrumbJsonLd(slug: string, seo: ServiceSEO): string {
  const data = {
    '@context': 'https://schema.org',
    '@type': 'BreadcrumbList',
    'itemListElement': [
      { '@type': 'ListItem', 'position': 1, 'name': 'AIWatch', 'item': 'https://ai-watch.dev/' },
      { '@type': 'ListItem', 'position': 2, 'name': `Is ${seo.displayName} Down?`, 'item': `https://ai-watch.dev/is-${slug}-down` },
    ],
  }
  return `<script type="application/ld+json">${safeJsonLd(data)}</script>`
}

// Linkify the curated status/dashboard URLs in an FAQ answer for the ON-PAGE render only (the JSON-LD
// FAQ answer must stay plain text per schema.org). Targeted prefixes — ai-watch.dev / aistudio.google.com
// / status.<provider>.<tld> / <provider>status.com (groqstatus.com) — so bare BRAND
// mentions in the prose (e.g. "claude.ai", "character.ai") are NOT turned into links. esc()s the non-URL
// segments; the matched URLs are our own curated content. `(?<!\/\/)` skips a domain already preceded by
// a scheme so we never emit a stray "https://" before the anchor (current FAQ answers use bare domains).
const FAQ_URL_RE = /(?<!\/\/)(ai-watch\.dev|aistudio\.google\.com|status\.[a-z0-9.-]+\.[a-z]{2,}|[a-z0-9-]+status\.com)(\/[#\w/-]*)?/gi
export function linkifyFaqAnswer(text: string): string {
  let out = ''
  let last = 0
  for (const m of text.matchAll(FAQ_URL_RE)) {
    const url = m[0]
    const start = m.index ?? 0
    out += esc(text.slice(last, start))
    out += `<a href="https://${url}" target="_blank" rel="noopener noreferrer">${esc(url)}</a>`
    last = start + url.length
  }
  out += esc(text.slice(last))
  return out
}

function renderFaqJsonLd(seo: ServiceSEO): string {
  const data = {
    '@context': 'https://schema.org',
    '@type': 'FAQPage',
    'mainEntity': seo.faqs.map(f => ({
      '@type': 'Question',
      'name': f.q,
      'acceptedAnswer': { '@type': 'Answer', 'text': f.a },
    })),
  }
  return `<script type="application/ld+json">${safeJsonLd(data)}</script>`
}

// #827 F4 — English mirror of worker/src/incident-history.ts `predictedVsActualText` (+ `accuracyOf`
// bands + `formatDurationMin`). Parity matters: the dashboard, Discord, RSS and this SEO card must
// classify the same resolved incident identically ("within/over/faster than ~Xh est.").
function fmtMinEn(min: number): string {
  if (!Number.isFinite(min) || min <= 0) return '0m'
  const h = Math.floor(min / 60), m = Math.round(min % 60)
  return h === 0 ? `${m}m` : m === 0 ? `${h}h` : `${h}h ${m}m`
}
function predictedVsActualEn(predictedHours: number, actualMin: number): string | null {
  if (!(predictedHours > 0) || !(actualMin >= 0)) return null
  const pred = fmtMinEn(Math.round(predictedHours * 60))
  const actualH = actualMin / 60
  const within = actualH > predictedHours ? `over ~${pred} est.`
    : actualH < predictedHours * 0.5 ? `faster than ~${pred} est.`
    : `within ~${pred} est.`
  return `${fmtMinEn(actualMin)} (${within})`
}

type AIInsight = { summary: string; progress?: string; estimatedRecovery: string; affectedScope: string[]; analyzedAt: string; needsFallback?: boolean; resolvedAt?: string; estimatedRecoveryHours?: number; firstEstimatedRecoveryHours?: number; startedAt?: string; incidentTitle?: string }

/** #1104 — does the service still carry a LIVE incident? NOT the same predicate as the identically
 *  shaped `hasOngoingIncident` in `worker/src/alerts.ts` / `src/pages/ServiceDetails.jsx`, which count
 *  `monitoring` as ongoing — hence the different name. Excludes `monitoring` on purpose, which is what
 *  lets ONE signal answer the card with no `resolvedAt` override to contradict it. Exported for the unit test. The worker's #1104 keep did not INVENT
 *  "green badge + live incident" — #970's `impact: none` keep and the `unjudgeable` fail-open already
 *  produced it — it made it ordinary rather than rare, which is what forced every surface to ask the
 *  incident instead of the badge. */
export function hasLiveIncident(service: ServiceData | null | undefined): boolean {
  return (Array.isArray(service?.incidents) ? service.incidents : [])
    .some(i => i?.status !== 'resolved' && i?.status !== 'monitoring')
}

export function isMonitoringOnly(service: ServiceData | null | undefined): boolean {
  return !hasLiveIncident(service)
    && (Array.isArray(service?.incidents) ? service.incidents : []).some(i => i?.status === 'monitoring')
}

// #926 — accepts a SINGLE insight or the full per-incident LIST and renders ONE card for the service,
// mirroring the dashboard AnalysisModal (which groups a service's incidents into a single card, NOT one
// card per incident): a single "🤖 AI Analysis" header, one 🔄 Alternatives block, and one disclaimer,
// with each active incident as a sub-block inside. A per-incident title labels each sub-block only when
// the card holds more than one incident. The single-incident render is visually unchanged (each body is
// wrapped in a transparent <div>; the Alternatives block + disclaimer moved up to the card level).
// #1104 — every param is REQUIRED (`| undefined`, not `?`). `ongoing` omitted would make `!ongoing`
// true and collapse `isResolved` back to the badge — re-shipping this bug silently at a second call
// site, with no type error. Same reason `filterByComponentStatus` takes `components` required (#970),
// and the exact class `debugging_optional_param_reempties_derived_set` records as recurring.
function renderAIInsight(insight: AIInsight | AIInsight[] | null | undefined, serviceStatus: string | undefined, fallbacks: Fallback[] | undefined, capabilityLabel: string | undefined, ongoing: boolean, baseline: RecoveryBaseline | undefined, groups: Array<{ use: string; items: Fallback[] }> | undefined, estimateAccuracy: EstimateAccuracy | undefined): string {
  if (!insight) return ''
  const list = Array.isArray(insight) ? insight : [insight]
  if (list.length === 0) return ''
  // #1104 — an operational BADGE no longer implies the incident is over. Once the provider's impact on
  // our component ends while the incident stays open, the service reads `operational` with the incident
  // still listed, so deriving "resolved" from the badge alone labelled a live incident "Resolved" —
  // this card headed "Post-Incident Analysis" a few hundred px above an incident row that its own
  // `inc.status` renders as "Investigating".
  //
  // ONE signal. `hasLiveIncident` excludes `monitoring`, so a monitoring sibling cannot hold a
  // genuinely resolved card open. Do NOT add "…or
  // every insight carries `resolvedAt`" as an override: the recovered-analysis branch fires whenever
  // the ACTIVE branch produced nothing (not when nothing is active), so a card can legitimately hold
  // only resolved analyses while a live incident is on the page — an analysis whose KV write lost the
  // cron's 15s budget, or an incident the provider re-opened after we stamped `resolvedAt` (#1003).
  // Under that override both render "Resolved" above an "Investigating" row: #1104 again, one level up.
  const isResolved = serviceStatus === 'operational' && !ongoing
  const multi = list.length > 1
  const isRecentlyRecovered = isResolved && list.some(i => !!i.resolvedAt)
  const resolvedBadge = isResolved
    ? '<span class="mono" style="font-size:10px;color:#3fb950;background:rgba(63,185,80,0.15);padding:2px 8px;border-radius:4px">Resolved</span>'
    : ''
  // #641 — only render the Alternatives block when we actually have a recommendation; we don't assert
  // "No operational alternatives" (a subjective claim from our own incomplete coverage). Rendered ONCE
  // per card (gated on ANY active incident wanting a fallback), like the modal.
  // Gated on the BADGE, not on `isResolved` — recommending an alternative to a service we are
  // reporting as operational would contradict the answer at the top of the page. So the #1104 state
  // (green badge + ongoing incident) keeps this hidden, exactly as before that change.
  const anyNeedsFallback = list.some(i => i.needsFallback)
  // #1233 — `unknown` must be excluded explicitly. `serviceStatus !== 'operational'` is a two-valued
  // test and `'unknown' !== 'operational'` is true, so the page recommended switching away from a
  // service whose own headline says the status could not be confirmed. Reachable even though an
  // unreadable payload carries no incidents, because the AI card renders from `ai:analysis:*` KV, which
  // outlives the wire incident list. Gated on the STATUS, not on the service record: `serviceStatus` is
  // already `assertableStatus(service)` (it resolves the unreadable case for the caller), and this
  // function never receives the record itself.
  const sections = groups
    ? groups.map(g => ({ label: g.use as string | undefined, items: g.items }))
    : [{ label: capabilityLabel, items: fallbacks ?? [] }]
  const fallbackHtml = anyNeedsFallback && serviceStatus !== 'operational' && serviceStatus !== 'unknown' && fallbacks && fallbacks.length > 0
    ? `<div style="margin-top:8px;padding:8px 10px;background:#0d1117;border-radius:6px;border-left:3px solid #d29922">
${sections.map(s => `<span class="mono" style="font-size:11px;color:#c9d1d9;font-weight:600">🔄 Alternatives${s.label ? ` for ${esc(lowerFirst(s.label))}` : ''}</span>
${s.items.map(f => `<div class="mono" style="font-size:11px;color:#c9d1d9;margin-top:3px">• ${esc(f.name)}${f.score != null ? ` (Score: ${f.score})` : ''}</div>`).join('')}`).join('\n')}
</div>`
    : ''
  const bodies = list.map((ins, idx) => renderInsightBody(ins, multi, idx)).join('')
  return `<div class="card" style="border-left:3px solid ${isResolved ? '#3fb950' : '#7C3AED'};margin:16px 0${isResolved && !isRecentlyRecovered ? ';opacity:0.75' : ''}">
<div style="display:flex;align-items:center;gap:8px;margin-bottom:8px">
<span style="font-size:16px">🤖</span>
<span style="font-size:13px;font-weight:600;color:#e6edf3">${isResolved ? 'Post-Incident Analysis' : 'AI Analysis'}</span>
<span class="mono" style="font-size:10px;color:#7C3AED;background:rgba(124,58,237,0.15);padding:2px 8px;border-radius:4px">Beta</span>
${resolvedBadge}
</div>
${bodies}
${renderRecoveryBaseline(baseline)}
${renderEstimateAccuracy(estimateAccuracy)}
${fallbackHtml}
<p class="mono" style="font-size:9px;color:#484f58;margin-top:8px;opacity:0.7">⚠️ AI-generated estimation based on historical data. Actual time may vary.</p>
</div>`
}

/** #1697 — computed from our own incident records, not by the model; the disclaimer below is about the estimate. */
export function renderRecoveryBaseline(b: RecoveryBaseline | undefined): string {
  if (!b) return ''
  return `<div class="mono" data-recovery-baseline style="font-size:11px;color:#8b949e;margin-top:8px">📊 ${esc(recoveryBaselineText(b))}</div>`
}

export function renderEstimateAccuracy(a: EstimateAccuracy | undefined): string {
  if (!isEstimateAccuracy(a)) return ''
  return `<div class="mono" data-estimate-accuracy style="font-size:11px;color:#8b949e;margin-top:4px">🎯 ${esc(estimateAccuracyText(a))}</div>`
}

// One incident's analysis block inside the shared card. `multi`/`idx` control the separator + the
// incident-title line (shown only when the card holds more than one incident, like the modal).
function renderInsightBody(insight: AIInsight, multi: boolean, idx: number): string {
  const ago = Math.floor((Date.now() - new Date(insight.analyzedAt).getTime()) / 60000)
  const agoText = ago < 1 ? 'just now' : ago < 60 ? `${ago}m ago` : `${Math.floor(ago / 60)}h ago`
  // An ACTIVE incident that has already run past its estimated recovery upper bound: the stale short
  // range is no longer credible (a 2–4h estimate on an incident ongoing for days). Show how long it's
  // been running vs the estimate ("Ongoing ~12h · exceeded ~2–4h est.") — same gate as the dashboard
  // modal. Meta/share surfaces keep the terse "Exceeded typical pattern" (reads cleaner in-sentence).
  const recovery = recoveryEstimateExceeded(insight) ? exceededRecoveryTextEn(insight) : formatRecoveryDisplay(insight.estimatedRecovery)
  // #827 F4 — once resolved, replace the bare estimate with "predicted vs actual" (actual = startedAt→
  // resolvedAt). Null until resolved or when no usable estimate / startedAt is available.
  // #1003 — scored against the FIRST estimate (scoringBaselineEn), NOT the re-analysis-inflated current
  // one, so this public SEO card agrees with the Discord embed, /feed, the corpus and the dashboard modal.
  // #1104 — per-INSIGHT, not per-card. On a multi-incident card the two can disagree (one analysis
  // resolved, another still live), and the card-level flag made the resolved sub-block print a live
  // "Est. Recovery" directly above its own "✅ Recovered 40m ago" line. `insight.resolvedAt` is the
  // same field that line already keys on, so gating both on it is what makes the block self-consistent.
  const baseline = scoringBaselineEn(insight)
  const actualMin = resolvedDurationMin(insight, insight)
  const outcome = baseline != null && actualMin != null ? predictedVsActualEn(baseline, actualMin) : null
  const lasted = lastedLine(insight, insight, 'en')
  const sep = multi && idx > 0 ? 'border-top:1px solid #21262d;margin-top:10px;padding-top:10px' : ''
  const titleLine = multi && insight.incidentTitle
    ? `<div class="mono" style="font-size:10px;color:#8b949e;font-weight:600;margin-bottom:4px">${insight.resolvedAt ? '✅' : '🔸'} ${esc(insight.incidentTitle)}</div>`
    : ''
  return `<div${sep ? ` style="${sep}"` : ''}>
${titleLine}<p style="font-size:13px;color:#c9d1d9;line-height:1.6;margin-bottom:8px">${esc(insight.summary)}${!insight.resolvedAt && insight.progress ? ' ' + esc(insight.progress) : ''}</p>
<div class="mono" style="font-size:11px;color:#8b949e;display:flex;flex-direction:column;gap:4px">
${outcome
  ? `<span>🎯 <strong style="color:#c9d1d9">Predicted vs actual:</strong> ${esc(outcome)}</span>`
  : lasted
    ? `<span>⏱ <strong style="color:#c9d1d9">${lasted.label}:</strong> ${esc(lasted.value)}</span>`
    : insight.resolvedAt ? '' : `<span>⏱ <strong style="color:#c9d1d9">Est. Recovery:</strong> ${esc(recovery)}</span>`}
${insight.affectedScope.length > 0 ? `<span>📡 <strong style="color:#c9d1d9">Scope:</strong> ${esc(insight.affectedScope.join(' · '))}</span>` : ''}
${insight.resolvedAt ? `<span>✅ Recovered: ${(() => { const m = Math.floor((Date.now() - new Date(insight.resolvedAt).getTime()) / 60000); return m < 1 ? 'just now' : m < 60 ? m + 'm ago' : Math.floor(m / 60) + 'h ago' })()}</span>` : ''}
<span>🕐 ${agoText}</span>
</div>
</div>`
}

/** "less than a minute" / "36m" / "1h 30m" / "24h" — the gap between the upstream incident and the
 *  dependent noticing.
 *
 *  Hours all the way up, no day unit, because #1053's `CAUSE_WINDOW_MS` caps the lead at exactly 24h
 *  (`upstream-link.ts` gate 5) — so "24h" IS the ceiling and a `2d 3h` arm would be dead code. An
 *  earlier revision had one, justified by "gate 5 admits ANY incident predating the claim … for
 *  weeks"; the same PR's window removed that premise, leaving a branch nothing could reach and a
 *  docstring its own test contradicted. If the window ever widens, add the unit back WITH a fixture. */
function leadLabel(mins: number): string {
  if (mins < 1) return 'less than a minute'
  if (mins < 60) return `${mins}m`
  const h = Math.floor(mins / 60)
  return mins % 60 === 0 ? `${h}h` : `${h}h ${mins % 60}m`
}

function upstreamRow(u: UpstreamNoteLike['upstream'][number], displayName: string, fromId: string, gaEvent = 'upstream_link'): string {
  const color = statusColor(u.status)
  const lead = u.leadMinutes != null
    ? ` &middot; ${leadLabel(u.leadMinutes)} before ${esc(displayName)}&rsquo;s report`
    : ''
  // `from_service`/`to_service` are EXISTING delegated-listener params (a service→service link is
  // exactly their semantics), so those two needed no listener change. The event name is NOT
  // `outbound_fallback_click`, so the #842 referral beacon deliberately stays out of this — that
  // beacon counts sponsor-evidence traffic LEAVING AIWatch for the sponsor figure, and inflating it
  // with a status-page click would corrupt the sponsor number. That holds for BOTH destinations here,
  // which is why #1072's external link reuses this event rather than borrowing the outbound one.
  //
  // #1072 — the destination is no longer always internal, so `dest` splits the two. This one DID need
  // a listener branch (`if (d.gaDest) p.destination = d.gaDest`, in renderDelegatedListeners above):
  // that listener builds its param object from an explicit allowlist, so an attribute nobody added a
  // branch for is rendered into the DOM and then silently dropped on the way to gtag. Emitting the
  // attribute is only half the wiring, and it is the half a `toContain('data-ga-dest=…')` assertion
  // can see — so the lockstep test pins the listener branch too.
  //
  // Why the split is worth a branch at all: without it the event mixes "went to our is-down page"
  // with "left for the provider's status page" under one name, and the param is only recoverable
  // going forward. A non-carded upstream (GitHub) has no is-down page, so its row would otherwise
  // name an outage and offer nowhere to check it — the hole this fills.
  const link = u.href
    ? `<div style="margin-top:6px"><a class="mono" style="font-size:11px" href="${esc(u.href)}"${u.external ? ' target="_blank" rel="noopener noreferrer"' : ''} data-ga="${gaEvent}" data-ga-loc="is_down_page" data-ga-from="${esc(fromId)}" data-ga-to="${esc(u.id)}" data-ga-dest="${u.external ? 'external' : 'internal'}">Check ${esc(u.name)} status${u.external ? ' &#8599;' : ' &rarr;'}</a></div>`
    : ''
  return `<div style="padding:4px 0">
<div style="display:flex;align-items:center;gap:8px">
<span style="width:7px;height:7px;border-radius:50%;background:${color};flex-shrink:0"></span>
<span class="mono" style="font-size:13px;color:#c9d1d9">${esc(u.name)}</span>
<span class="mono" style="font-size:11px;color:${color};margin-left:auto">${esc(statusLabel(u.status))}</span>
</div>
<div style="margin-left:15px">
<div class="mono" style="font-size:12px;color:#c9d1d9;margin-top:4px">&ldquo;${esc(u.incidentTitle)}&rdquo;</div>
<div class="mono" style="font-size:11px;color:#8b949e;margin-top:2px">Started ${esc(timeAgo(u.startedAt))}${lead}</div>
${link}
</div>
</div>`
}

// #1053 — the Related Upstream Incident section.
//
// A CARD, not the one-line `<p class="meta">` the supply-chain note uses. That note was the obvious
// thing to copy — it sits one slot away and makes a structurally identical claim — but it has never
// been VERIFIED to render in production (#574 is still verify-blocked awaiting a real AWS regional
// outage; that label evidences that nobody watched, NOT that it never fired), so consistency with it
// was consistency with something unproven. The same supply-chain data gets a full
// card on the dashboard (`Overview.jsx` SupplyChainBanner); a lone sentence above the component
// breakdown is is-down's weakest treatment and the answer the visitor actually came for.
//
// Placement: after the AI Analysis card, before the component breakdown. NOT in the alert block —
// #888's CRO evidence says that cluster must not accumulate more competing calls-to-action, and
// tests/is-down.spec.js pins the CTA→AI-Insight order.
//
// The wording reports the DEPENDENT'S OWN claim ("X's status page attributes …") and never asserts a
// cause of our own. That is the ethic of the whole feature: the worker's gate (upstream-link.ts) only
// emits a link the dependent itself made, so the copy must not quietly upgrade it into "X is down
// BECAUSE of Y". Naming the dependent's incident is what scopes the claim — a page-level sentence
// would read as "the whole degradation is Y's fault" when only one of several incidents named Y.
//
// Returns '' when there is no note (no worker claim, or a worker predating #1053 — deploy skew).
export function renderUpstreamNote(note: UpstreamNoteLike | null | undefined, displayName: string): string {
  if (!note || note.upstream.length === 0) return ''
  return `<div class="card" style="border-left:3px solid #d29922">
<div class="mono" style="font-size:11px;text-transform:uppercase;letter-spacing:0.06em;color:#8b949e;margin-bottom:10px">Related Upstream Incident</div>
<div class="mono" style="font-size:12px;color:#8b949e;margin-bottom:8px">${esc(displayName)}&rsquo;s status page attributes &ldquo;${esc(note.incidentTitle)}&rdquo; to an upstream provider, which is reporting its own incident:</div>
${note.upstream.map((u) => upstreamRow(u, displayName, note.fromId)).join('')}
</div>`
}

// #1991 — the Likely Shared Cause card: the Related Upstream card's frame and rows, but each row is another
// provider's open incident naming the same third party. The lead
// sentence names this page's own incident.
export function renderSharedUpstreamNotes(notes: SharedUpstreamNote[], displayName: string): string {
  return notes.map((n) => `<div class="card" data-shared-upstream="${esc(n.key)}" style="border-left:3px solid #d29922">
<div class="mono" style="font-size:11px;text-transform:uppercase;letter-spacing:0.06em;color:#8b949e;margin-bottom:10px">Likely Shared Cause</div>
<div class="mono" style="font-size:12px;color:#8b949e;margin-bottom:8px">${esc(displayName)}&rsquo;s incident &ldquo;${esc(n.incidentTitle)}&rdquo; mentions ${esc(n.name)}, and so ${n.peers.length === 1 ? 'does an open incident' : 'do open incidents'} from:</div>
${n.peers.map((u) => upstreamRow(u, displayName, n.fromId, 'shared_cause_link')).join('')}
<div style="margin-top:8px"><a class="mono" style="font-size:11px" href="${esc(n.statusUrl)}" target="_blank" rel="noopener noreferrer" data-ga="shared_cause_link" data-ga-loc="is_down_page" data-ga-from="${esc(n.fromId)}" data-ga-to="${esc(n.key)}" data-ga-dest="external">Check ${esc(n.name)} status &#8599;</a></div>
</div>`).join('\n')
}

// ── Region recommendation (refs #422 Phase 2) ─────────────────────────
//
// When the SSR page is rendered during a partial regional outage (e.g.
// Pinecone AWS us-east-1 down but other 5 regions healthy), surface a single
// "Try region: <label>" line BEFORE the cross-service fallback recommendation.
// Region-switch is structurally cheaper than service-switch (same SDK / IAM /
// billing — only the endpoint URL changes), so it deserves first-line
// visibility. Returns '' when there's nothing actionable to show.

// Exported (alongside other render helpers) so api/_is-down/__tests__/html-template.test.ts
// can pin both the happy-path HTML structure and the three skip conditions.
export function renderRegionRecommendation(rec: RegionStatusResult | null, slug: string): string {
  if (!rec) return ''
  // Three skip conditions, same as ActionBanner (#422 Phase 1):
  //   - hasRegionSpecific=false → global incident hit every region; recommending
  //     a region would be misleading
  //   - allDown → no healthy region to switch to
  //   - !recommendedRegion → defensive, same as allDown in practice
  if (!rec.hasRegionSpecific || rec.allDown || !rec.recommendedRegion) return ''

  const affected = rec.incidentRegions.map((r) => esc(r.label)).join(', ')
  const recLabel = esc(rec.recommendedRegion.label)
  const docsHref = rec.docsUrl ? esc(rec.docsUrl) : ''

  // Inline styles match the AI Insight callout's visual language: bg #161b22,
  // 3px left border in the accent color (blue here, matching the region-card
  // theme on /#service detail pages). The GA4 `region_switch_intent` hook
  // (location=is_down_page) fires from the delegated [data-ga] listener (#482) —
  // the region key rides on data-ga-region (no JS-string-in-attribute escaping needed).
  return `
<div style="font-size:14px;margin:16px 0;padding:14px 16px;background:#161b22;border-left:3px solid #58a6ff;border-radius:0 6px 6px 0">
<div style="display:flex;align-items:center;gap:8px;margin-bottom:6px">
<span style="font-size:16px">📍</span>
<strong style="color:#c9d1d9">Try region: ${recLabel}</strong>
</div>
<div style="font-size:12px;color:#8b949e;line-height:1.5">
<span>Currently affected: ${affected}.</span>
${docsHref ? `<br><a href="${docsHref}" target="_blank" rel="noopener noreferrer" data-ga="region_switch_intent" data-ga-svc="${esc(slug)}" data-ga-region="${esc(rec.recommendedRegion.key)}" data-ga-loc="is_down_page" style="color:#58a6ff">Region docs →</a>` : ''}
</div>
</div>`
}

function renderStatusHeader(service: ServiceData | null, seo: ServiceSEO): string {
  if (!service) {
    return `<div class="header">
<h1>Is ${esc(seo.displayName)} Down?</h1>
<p class="meta">Status data is temporarily unavailable. Please check back shortly.</p>
<p class="meta" style="margin-top:12px"><a href="https://ai-watch.dev" class="btn" data-ga="click_dashboard" data-ga-loc="is_down_page" data-ga-source="fallback">View AIWatch Dashboard</a></p>
</div>`
  }

  // #722 — provider reports a sub-threshold partial issue (some components down) while the service
  // reads operational. The VISIBLE header (dot + answer line) reflects this as a yellow "Partial"
  // state (#744 — it used to read flat green "operational", contradicting the partial badge/note),
  // but the SEO `<title>` + meta description stay on the raw status ("Is X down? → No, operational")
  // since the service IS up overall — only specific components are affected (no SERP-snippet flip).
  const partialCount = typeof service.partialCount === 'number' ? service.partialCount : 0
  const isPartial = service.status === 'operational' && partialCount > 0
  // #1004 — 'unknown' outranks both: when the source is unreadable there is no verdict to render, and
  // (unlike `partial`) it propagates to the title/meta too — see assertableStatus.
  const asserted = assertableStatus(service)
  const displayStatus = asserted === 'unknown' ? 'unknown' : isPartial ? 'partial' : service.status
  const color = statusColor(displayStatus)
  const compStr = `${partialCount} component${partialCount > 1 ? 's' : ''}`
  const stale = !!service.incidentSourceStale
  const answer = displayStatus === 'partial'
    ? { yesno: 'Partial', phrase: `has ${compStr} affected (operational overall)` }
    : displayStatus === 'operational' && !stale && isMonitoringOnly(service)
      ? { yesno: 'No', phrase: 'is operational', qualifier: ', but the provider is still monitoring an incident' }
      : statusAnswer(displayStatus) // #566 — on-page direct answer (feeds Google's auto-snippet)
  const hasUptime = typeof service.uptime30d === 'number' && !Number.isNaN(service.uptime30d)
  const gradeStr = service.scoreGrade ? ` (${service.scoreGrade.charAt(0).toUpperCase() + service.scoreGrade.slice(1)})` : ''
  // #591 — a stale-source service carries a frozen uptime30d + an inflated score; omit both here
  // (the ⚠️ note below explains why). Status/last-checked stay — they are the freshest verdict we have,
  // which is NOT the same as a measurement (#1268): depending on which writer set the flag the badge may
  // be a live feed, a probe override, or an unmeasured default, and this file cannot tell them apart.
  const metaParts = [`Last checked: ${lastCheckedTime(service.lastChecked)}`]
  if (hasUptime && !stale) metaParts.push(`Uptime: ${service.uptime30d!.toFixed(2)}%`)
  if (service.aiwatchScore != null && !stale) metaParts.push(`AIWatch Score: ${service.aiwatchScore}${esc(gradeStr)}`)
  const incidents = Array.isArray(service.incidents) ? service.incidents : []
  const lastIncident = incidents.length > 0 ? incidents[0] : null

  return `<div class="header">
<h1>${statusEmoji(displayStatus)} Is ${esc(seo.displayName)} Down?</h1>
<p style="font-size:20px;font-weight:600;color:${color};margin:12px 0">${answer.yesno} &mdash; ${esc(seo.displayName)} ${answer.phrase}${'qualifier' in answer ? `<span style="color:#58a6ff">${answer.qualifier}</span>` : ''}</p>
${/* #1268 — this note sits directly under the ANSWER, not at the foot of the header. It used to render
      last, below "No recent incidents" and the ranking line, so the first thing a reader (or a search
      snippet) took from the page was a flat green verdict about a service whose status source we cannot
      read. The dashboard says whose evidence the verdict rests on; this surface did not, and it is the
      higher-reach one.
      It states only what the flag knows. It used to name a CAUSE ("moved to a source we can't reach"),
      which described the DeepSeek migration it was written for and is false for a deleted page — the
      flag carries no cause, and a per-cause branch here would be one more untested claim on an SEO page.
      The `probeConfirmed` variant is the same pair `svc.sourceDead.body` / `.bodyProbe` uses on the
      detail card: when our own probe reaches the service, the green above is real but it is OURS, and
      saying so is the difference between an answer and an assertion.
      The "so its incident feed is frozen" clause is dropped when incidents are non-empty, because there
      it is the false half. On an aging DeepSeek relay the flag is re-asserted while the feed still
      serves live incidents, so the note sat two lines above `Last incident: … (ongoing)` out of the very
      feed it called frozen. Same discriminator the header line below uses — this is a clause deletion,
      not a fourth branch. With no incidents and no probe there is no measurement behind the verdict at
      all, so that variant claims nothing about the service.
      The SERP answer (`<title>` + meta description) is deliberately untouched — it stays on the raw
      status, as #744 established; this is the on-page body only. */''}${stale ? `<p class="meta" style="color:var(--amber)">⚠️ ${service.probeConfirmed
        ? `AIWatch can't read ${esc(seo.displayName)}'s status page, but the service answers AIWatch's own direct checks &mdash; the answer above is our measurement, not the provider's. Uptime, score and ranking are omitted until the source is readable again.`
        : incidents.length > 0
          ? `AIWatch can't currently read ${esc(seo.displayName)}'s status source &mdash; uptime, score and ranking are omitted until the source is readable again. The status and incidents shown are from the last reading AIWatch could take.`
          : `AIWatch can't currently read ${esc(seo.displayName)}'s status source, so its incident feed is frozen &mdash; uptime, score, and ranking are omitted until the source is readable again.`}</p>` : ''}
<p class="meta mono">${metaParts.join(' &middot; ')}</p>
${/* #1268 — a stale source with NOTHING behind it asserts neither branch. "No recent incidents" was the
      header's own copy of the defect this issue is about: an unread feed rendered as a quiet one, on the
      SEO answer, directly above a note saying we cannot read the feed. The note carries the explanation,
      so the line is withheld rather than reworded.
      Gated on an EMPTY array, not on `stale` alone, and that distinction is load-bearing. `deepseek` on
      an AGING Flashduty feed (past the 1h soft-stale window, inside the 3h TTL) re-asserts the flag
      while still serving a live badge AND live incidents — `readFlashdutyStatus` preserves them
      deliberately. Withholding on bare `stale` deleted the only surviving description of what was wrong
      from a page answering "Yes — down": `renderIncidents` is stale-gated too, and the #1104 note is
      `!stale`-gated, so the page said an outage was happening and named nothing. */''}${stale && incidents.length === 0 ? '' : lastIncident ? `<p class="meta">Last incident: ${dateHtml(lastIncident.startedAt, isDailyRecordIncident(lastIncident), lastIncident.derivedDay)} &mdash; ${esc(lastIncident.title)}${lastIncident.duration ? ` (${esc(incidentDurationEn(lastIncident)!)}${isDailyRecordIncident(lastIncident) && lastIncident.continuing ? ', ongoing' : ''})` : lastIncident.status === 'resolved' ? ' (duration unknown)' : ' (ongoing)'}${isDailyRecordIncident(lastIncident) ? ' &mdash; start time not published by the provider' : lastIncident.startUnknown ? ' &mdash; no usable time range for this incident' : ''}</p>` : '<p class="meta">No recent incidents</p>'}
${/* #1104 — withholding the "Resolved" label stopped the false claim but left the page answering
      "Operational" directly above an Investigating row with nothing reconciling the two. The AI card
      cannot do that job: it renders '' whenever no analysis exists, which is the state right after a
      new incident and whenever the cron's 15s budget ran out. Hence a header line that does not
      depend on the analysis.
      Wording is "are operational", NOT "have recovered": a live incident is also present for the #970
      `impact: none` keep and the `unjudgeable` fail-open, where our component never left operational
      and there was no recovery to report. The current reading is true in every keep path.
      Four exclusions, each because the note's claim would otherwise be FALSE, not merely noisy:
      `asserted` (not raw `status`) because an unreadable source publishes no verdict at all (#1004),
      so "our components have recovered" is exactly what we cannot say; `!isPartial` because that
      header answers "N components affected" and the note would deny the line above it; `!stale`
      because a frozen array's open incident is frozen too, and asserting it is CURRENTLY open is the
      same #591 false-currency `renderIncidents` refuses a few hundred lines below; and a #1623 daily
      record row, because the provider published no incident to call "the provider's". */''}${asserted === 'operational' && !isPartial && !stale && (Array.isArray(service?.incidents) ? service.incidents : []).some((i) => i?.status !== 'resolved' && i?.status !== 'monitoring' && !isDailyRecordIncident(i)) ? `<p class="meta" style="color:#d29922">&#x26A0;&#xFE0F; The components AIWatch tracks for ${esc(seo.displayName)} are operational, but the provider's incident below is still open.</p>` : ''}
${'' /* #857 — this meta line always renders. When the service is ranked it leads with the rank clause;
   when it's unranked (score withheld during a new service's coverage/confidence ramp, e.g. turbopuffer)
   it leads with a monthly-report context sentence instead of the rank — so the reports pointer keeps a
   real lead-in rather than a bare link, without adding the (info-dense, #802-declined) "not yet ranked" note.
   #1186 — `totalRanked` is now the target's own confidence-tier count (worker status-view.ts rankInTier filters `scored` to
   `s.scoreConfidence === target.scoreConfidence`), never a combined high+medium count — so a medium-
   confidence service's "#N of M" must say what M actually counts, or a small M (e.g. "of 4") reads as an
   unexplained shrink for a reader who just saw a much larger number on the dashboard's high table. */}
<p class="meta">${service.rank ? `${esc(seo.displayName)} is ranked <strong>#${service.rank}${service.rankTied ? ' (tied)' : ''}</strong> of ${service.totalRanked} AI services${service.scoreConfidence === 'medium' ? ' with no official uptime metric (scored on incidents, recovery, and responsiveness only)' : ''} by <a href="https://ai-watch.dev/#ranking" data-ga="click_ranking" data-ga-loc="is_down_page" data-ga-source="header">AIWatch reliability score</a>` : `See how AI services rank on reliability, uptime, and incidents each month`} &middot; <a href="${REPORTS_INDEX_HREF}" data-ga="click_reports" data-ga-loc="is_down_page" data-ga-source="header">${REPORTS_INDEX_LABEL} &rarr;</a></p>
</div>`
}

type Comp = { id?: string; name: string; status: string; group?: string }

function componentRow(c: Comp): string {
  const color = statusColor(c.status)
  const label = statusLabel(c.status)
  // #606 — operational rows show the dot only (no repeated "Operational" text); the label
  // appears for degraded/down where it matters. Status kept on `title` for hover/a11y.
  const labelHtml = c.status !== 'operational'
    ? `<span class="mono" style="font-size:11px;color:${color};margin-left:auto">${esc(label)}</span>`
    : ''
  return `<div style="display:flex;align-items:center;gap:8px;padding:4px 0" title="${esc(c.name)} — ${esc(label)}">
<span style="width:7px;height:7px;border-radius:50%;background:${color};flex-shrink:0"></span>
<span class="mono" style="font-size:13px;color:#c9d1d9">${esc(c.name)}</span>${labelHtml}
</div>`
}

function worstComponentStatus(members: Comp[]): string {
  if (members.some((c) => c.status === 'down')) return 'down'
  if (members.some((c) => c.status === 'degraded')) return 'degraded'
  return 'operational'
}

// #606 — a grouped, collapsible section ("Models · 18 components"). Native <details> so the
// toggle is the header itself (no JS); the disclosure marker gives the expand/collapse affordance.
function componentGroup(name: string, members: Comp[]): string {
  const worst = worstComponentStatus(members)
  const wcolor = statusColor(worst)
  const statusBadge = worst !== 'operational'
    ? `<span class="mono" style="font-size:11px;color:${wcolor};margin-left:6px">${esc(statusLabel(worst))}</span>`
    : ''
  return `<details class="comp-group" style="margin-top:8px">
<summary>
<span style="display:inline-block;width:7px;height:7px;border-radius:50%;background:${wcolor};flex-shrink:0"></span>
<span class="mono" style="font-size:13px;color:#c9d1d9">${esc(name)}</span>
<span class="mono" style="font-size:11px;color:#8b949e">${members.length} components</span>${statusBadge}
<span class="comp-group-chev" aria-hidden="true"></span>
</summary>
<div style="margin-top:6px;margin-left:14px;padding-left:12px;border-left:2px solid #30363d">${members.map(componentRow).join('')}</div>
</details>`
}

// #604/#606 — per-component breakdown. Reads service.components (curated subset or the dynamic
// displayAllComponents set). Ungrouped "surface" components render as individual rows; grouped
// components (group: any official-page group label — e.g. 'Models' for cohere/groq) collapse under a <details>
// header. With componentGroupsInline the sections render in component-array order (see below).
export function renderComponents(service: ServiceData | null): string {
  const components = service?.components as Comp[] | undefined
  if (!components || components.length === 0) return ''
  const surfaces = components.filter((c) => !c.group)
  const groupNames = [...new Set(components.filter((c) => c.group).map((c) => c.group!))]
  const anyIssue = components.some((c) => c.status !== 'operational')
  const border = anyIssue ? '#e86235' : '#3fb950'

  // Default: surface rows first, then all group blocks. componentGroupsInline: walk the
  // component array, emitting each group block + each consecutive run of surface rows where it first
  // appears — so the curated array order IS the layout (mirrors the dashboard ComponentBreakdown).
  let body: string
  if (service?.componentGroupsInline) {
    const parts: string[] = []
    const emitted = new Set<string>()
    let run: Comp[] = []
    for (const c of components) {
      if (c.group) {
        if (run.length) { parts.push(run.map(componentRow).join('')); run = [] }
        if (!emitted.has(c.group)) { emitted.add(c.group); parts.push(componentGroup(c.group, components.filter((m) => m.group === c.group))) }
      } else {
        run.push(c)
      }
    }
    if (run.length) parts.push(run.map(componentRow).join(''))
    body = parts.join('')
  } else {
    body = surfaces.map(componentRow).join('') + groupNames.map((g) => componentGroup(g, components.filter((c) => c.group === g))).join('')
  }

  return `<div class="card" style="border-left:3px solid ${border}">
<div class="mono" style="font-size:11px;text-transform:uppercase;letter-spacing:0.06em;color:#8b949e;margin-bottom:10px">Component Status</div>
${body}
</div>`
}

/** Relative "Xm ago" / "Xh ago" for a report timestamp (SSR render time). */
function reportRelTime(ts: number, now: number): string {
  const m = Math.max(0, Math.round((now - ts) / 60_000))
  if (m < 1) return 'just now'
  if (m < 60) return `${m}m ago`
  return `${Math.round(m / 60)}h ago`
}

/**
 * #575 — GATED crowd-report display. `reports` is non-empty ONLY when the caller (api/is-down.ts)
 * confirmed an independent signal already shows a problem, so this list can't contradict an
 * operational page. Returns '' (renders nothing) otherwise. Descriptions are HTML-escaped (the
 * worker also sanitizes on store — defense-in-depth against UGC injection).
 */
const REPORT_FEED_PREVIEW = 5

function renderReportFeed(reports: Array<{ cat: string; desc: string; ts: number }> | undefined, _seo: ServiceSEO): string {
  const list = Array.isArray(reports) ? reports : []
  if (list.length === 0) return ''
  const now = Date.now()
  const row = (r: { cat: string; desc: string; ts: number }) => {
    const label = REPORT_CATEGORY_LABELS[r.cat] ?? 'Other'
    const desc = r.desc ? ` &mdash; <span class="report-feed-desc">${esc(r.desc)}</span>` : ''
    return `<div class="incident-item"><div class="incident-title">${esc(label)}${desc}</div><div class="incident-meta mono">${esc(reportRelTime(r.ts, now))}</div></div>`
  }
  const capped = list.slice(0, 20)
  // First 5 shown; the rest collapse behind a bottom-anchored CSS-only toggle (same UX as the
  // incident-history collapse). A `rep-` prefix keeps the ids/classes distinct from that list's.
  const preview = capped.slice(0, REPORT_FEED_PREVIEW).map(row).join('\n')
  const rest = capped.slice(REPORT_FEED_PREVIEW)
  const more = rest.length > 0
    ? `<input type="checkbox" id="rep-more" class="rep-toggle" aria-label="Show ${rest.length} more reports">
<div class="rep-rest">${rest.map(row).join('\n')}</div>
<label for="rep-more" class="rep-more-label mono"><span class="rep-more-open">Show ${rest.length} more</span><span class="rep-more-close">Show less</span></label>`
    : ''
  return `<h2>Recent user reports <span class="mono" style="font-size:12px;color:#8b949e;font-weight:400;margin-left:8px">&middot; Last 24h &middot; community-submitted</span></h2>
<div class="card"><p class="report-feed-note">Visitor-submitted and shown only because an independent signal also indicates a problem &mdash; not an official AIWatch verdict.</p><div id="report-feed-list">${preview}${more}</div></div>`
}

export const RSS_ICON_SVG = '<svg width="13" height="13" viewBox="0 0 24 24" aria-hidden="true" style="fill:#f26522;flex-shrink:0"><circle cx="6.18" cy="17.82" r="2.18"/><path d="M4 4.44v2.83c7.03 0 12.73 5.7 12.73 12.73h2.83C19.56 11.4 12.6 4.44 4 4.44zm0 5.66v2.83c3.9 0 7.07 3.17 7.07 7.07h2.83c0-5.47-4.43-9.9-9.9-9.9z"/></svg>'

export const ALERT_CTA_CSS = `.btn{display:inline-block;padding:8px 20px;background:#161b22;border:1px solid rgba(255,255,255,0.14);border-radius:6px;color:#e6edf3;font-size:13px;font-weight:500;transition:background 0.2s}
.btn:hover{background:#1c2230;text-decoration:none}
.btn-primary{background:#1a3d22;border-color:#3fb950;color:#3fb950}
.btn-primary:hover{background:#224a2a}
.btn-brand{display:inline-flex;align-items:center;gap:7px}
.btn-slack{border-color:rgba(255,255,255,0.28);font-weight:600}
button.btn{cursor:pointer;font-family:inherit;line-height:inherit}
.cta{background:#0d1117;border:1px solid rgba(255,255,255,0.07);border-radius:8px;padding:16px 20px;text-align:center;margin:16px 0}
.cta-title{font-size:14px;font-weight:600;margin-bottom:10px}
.cta-buttons{display:flex;gap:8px;justify-content:center;flex-wrap:wrap}
.cta-alt{font-size:12px;margin-top:10px;color:#8b949e}
.cta-alt a{color:#8b949e;text-decoration:underline}
.cta-alt a:hover{color:#c9d1d9}
.link-btn{background:none;border:none;padding:0;font:inherit;color:#8b949e;text-decoration:underline;cursor:pointer}
.link-btn:hover{color:#c9d1d9}
`

export function alertCtaTitle(displayName: string, status: string, unknownNames?: string): string {
  const isDown = status === 'down' || status === 'degraded'
  const stateLead = status === 'down'
    ? `${displayName} is down right now.`
    : `${displayName} is having issues right now.`
  return status === 'unknown'
    ? unknownNames
      ? `AIWatch can't confirm the status of ${unknownNames} right now — get notified when it's readable again.`
      : `AIWatch can't read ${displayName}'s status page right now — get notified when it's readable again.`
    : isDown
    ? `${stateLead} Stop refreshing — we'll ping you when it's back.`
    : `Get notified the next time ${displayName} goes down.`
}

export function alertCopyClientJs(location: string): string {
  return `function copyRss(b){
  var u=b.dataset.rss, l=b.querySelector('.btn-label')||b, orig=l.textContent;
  function done(){l.textContent='Copied! Paste into your RSS reader';setTimeout(function(){l.textContent=orig},2200);typeof gtag==='function'&&gtag('event','copy_rss',{location:'${location}',service_id:b.dataset.svc})}
  if(navigator.clipboard&&navigator.clipboard.writeText){navigator.clipboard.writeText(u).then(done).catch(function(){prompt('Copy RSS URL:',u)})}
  else{prompt('Copy RSS URL:',u)}
}
function copySlackFeed(b){
  var c=b.dataset.slack, orig=b.textContent;
  function done(){b.textContent='Copied! Paste into any Slack channel';setTimeout(function(){b.textContent=orig},2200);typeof gtag==='function'&&gtag('event','copy_slack_feed',{location:'${location}',service_id:b.dataset.svc})}
  if(navigator.clipboard&&navigator.clipboard.writeText){navigator.clipboard.writeText(c).then(done).catch(function(){prompt('Copy Slack command:',c)})}
  else{prompt('Copy Slack command:',c)}
}
`
}

export function renderCTA(seo: ServiceSEO, status: string, slug: string, svcId: string): string {
  // Positioned directly below the status header (#297) so the alert-subscription
  // prompt catches the visitor at peak intent — before they bounce after reading
  // the status. GA4 source='status_banner' distinguishes this placement from the
  // footer CTA for the 2-week conversion comparison.
  // #546: during an outage the visitor is here at peak intent for one reason \u2014
  // confirm it's down + be told when it's back. Lead with that exact need (status-
  // accurate: "down" vs "having issues" for degraded), label the button to match.
  // #1004 — 'unknown' must NOT fall through to the outage lead: the CTA sits directly under the status
  // header (#297), so a header saying "we can't read the source" above a line saying "X is having issues
  // right now" asserts and denies the outage in adjacent paragraphs. It gets its own copy.
  const message = alertCtaTitle(seo.displayName, status)
  // #547/#696: the outage-day funnel leaked — 9 is-down sessions on the 6/11 Claude outage → 0
  // copy_rss / 0 click_cta_alerts. "Notify me via RSS" reads as power-user jargon (it copies a feed
  // URL the panic visitor can't use without an RSS reader). So #696 reframes around the lowest-friction
  // ACTION for this audience: Slack /feed (zero-config — paste a command into any channel) is the
  // PRIMARY button, the RSS link is secondary (explicitly "paste into Slack/Teams/any reader"), and
  // the heavy Discord per-user push (double opt-in) stays a de-emphasized text link. A one-line helper
  // makes each action's destination explicit. Success proxies: copy_slack_feed (primary) + copy_rss
  // (secondary), compared vs the 3→0 baseline on the next larger-n outage.
  // data-rss/data-slack use the page slug (feed URL is /feed/{slug}); data-svc uses the service ID
  // so the events key on the same id as fallback_click / click_service_detail (id and slug diverge
  // for claude-code, github-copilot, etc.).
  return `<div class="cta">
<p class="cta-title">${esc(message)}</p>
<div class="cta-buttons">
<a class="btn btn-brand btn-slack" href="${esc(slackInstallUrl([svcId]))}" data-ga="click_add_to_slack" data-ga-loc="is_down_page" data-ga-svc="${esc(svcId)}">${slackLogoSvg()}<span>Add to Slack</span></a>
<button type="button" class="btn btn-brand" data-rss="https://ai-watch.dev/feed/${esc(slug)}" data-svc="${esc(svcId)}" data-action="copy-rss">${RSS_ICON_SVG}<span class="btn-label">Copy RSS feed</span></button>
</div>
<p class="cta-alt">Can't install Slack apps? <button type="button" class="link-btn" data-slack="/feed subscribe https://ai-watch.dev/feed/${esc(slug)}" data-svc="${esc(svcId)}" data-action="copy-slack">Copy the /feed command</button></p>
<p class="cta-alt"><a href="https://ai-watch.dev/#settings?focus=alerts" data-ga="click_cta_alerts" data-ga-loc="is_down_page" data-ga-source="status_banner_secondary">Prefer Discord push alerts? Set up here &rarr;</a></p>
<!-- #575: 1st-party crowd report (category + short description). We COLLECT it; the recent-report
     list is shown ONLY on a gated surface (when an independent signal already shows a problem) — we
     never render a public "N reporting" verdict that could contradict an operational status. -->
<button type="button" class="report-fab" id="report-open" aria-label="Report an issue with ${esc(seo.displayName)}"><span aria-hidden="true">⚠️</span> Report an issue</button>
</div>
<div id="report-modal" class="report-modal" hidden>
<div class="report-modal-card" role="dialog" aria-modal="true" aria-labelledby="report-modal-title">
<h2 id="report-modal-title">Report an Issue</h2>
<label class="report-label" for="report-cat">Category</label>
<select id="report-cat" class="report-input">
<option value="outage">Outage</option>
<option value="degraded">Degraded performance</option>
<option value="errors">Errors</option>
<option value="login">Login / Auth</option>
<option value="other">Other</option>
</select>
<div class="report-label-row"><label class="report-label" for="report-desc">Description</label><span class="report-count"><span id="report-desc-n">0</span> / 80</span></div>
<textarea id="report-desc" class="report-input" maxlength="80" placeholder="Brief description, e.g. API 500 errors in EU"></textarea>
<div class="report-actions">
<button type="button" class="btn btn-primary" id="report-submit" data-svc="${esc(svcId)}">Submit</button>
<button type="button" class="btn" id="report-cancel">Cancel</button>
</div>
<p id="report-msg" class="report-msg" hidden></p>
</div>
</div>
<script>
${alertCopyClientJs('is_down_page')}// #575 crowd-report modal (no framework — plain DOM). The honest feedback NEVER shows a count; the
// localStorage guard mirrors the server's per-IP/day dedup — one report per service per UTC DAY
// (#1369), inlined from REPORT_GUARD_CLIENT_JS. NOTE this adds an inline <script> like
// the existing copyRss/copySlackFeed ones — fine under today's report-only CSP, but it's part of the
// Phase-3 inline-handler refactor debt tracked in docs/reference/reference-csp.md.
(function(){${REPORT_GUARD_CLIENT_JS}
  var modal=document.getElementById('report-modal'), openBtn=document.getElementById('report-open');
  if(!modal||!openBtn) return;
  var submit=document.getElementById('report-submit'), cancel=document.getElementById('report-cancel');
  var cat=document.getElementById('report-cat'), desc=document.getElementById('report-desc');
  var descN=document.getElementById('report-desc-n'), msg=document.getElementById('report-msg');
  var svc=submit.dataset.svc;
  function reported(){return reportGuardHasToday(svc)}
  function markDone(){openBtn.textContent='✓ Already reported today — thanks';openBtn.disabled=true;}
  function close(){modal.hidden=true;}
  // Optimistic, XSS-safe prepend of the just-submitted report to the gated feed (only when the
  // feed is already on the page — i.e. an independent signal corroborated, so the gate holds).
  var REP_LABELS={outage:'Outage',degraded:'Degraded performance',errors:'Errors',login:'Login / Auth',other:'Other'};
  function prependReport(catId,descText){
    var listEl=document.getElementById('report-feed-list'); if(!listEl) return;
    var item=document.createElement('div'); item.className='incident-item';
    var t=document.createElement('div'); t.className='incident-title';
    var lab=document.createElement('span'); lab.textContent=REP_LABELS[catId]||'Other'; t.appendChild(lab);
    if(descText){var d=document.createElement('span'); d.className='report-feed-desc'; d.textContent=' — '+descText; t.appendChild(d);}
    var m=document.createElement('div'); m.className='incident-meta mono'; m.textContent='just now';
    item.appendChild(t); item.appendChild(m); listEl.insertBefore(item,listEl.firstChild);
  }
  openBtn.addEventListener('click',function(){if(reported()){markDone();return}modal.hidden=false;cat.focus();typeof gtag==='function'&&gtag('event','report_open',{location:'is_down_page',service_id:svc});});
  cancel.addEventListener('click',close);
  modal.addEventListener('click',function(e){if(e.target===modal)close();});
  document.addEventListener('keydown',function(e){if(e.key==='Escape'&&!modal.hidden)close();});
  desc.addEventListener('input',function(){descN.textContent=String(desc.value.length);});
  submit.addEventListener('click',function(){
    submit.disabled=true;
    fetch(${JSON.stringify(REPORT_ENDPOINT)},{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({svcId:svc,category:cat.value,description:desc.value})})
      .then(function(r){return r.ok?r.json().catch(function(){return{}}):Promise.reject()})
      .then(function(){reportGuardMarkToday(svc);prependReport(cat.value,desc.value.trim());msg.hidden=false;msg.textContent='✓ Thanks — we factor this into our monitoring';typeof gtag==='function'&&gtag('event','report_issue',{location:'is_down_page',service_id:svc,category:cat.value});markDone();setTimeout(close,1400);})
      .catch(function(){msg.hidden=false;msg.textContent='Could not send — please try again later';submit.disabled=false;});
  });
  if(reported())markDone();
})();
</script>`
}

// Upper bound on rendered rows (after grouping) — defense against pathological
// API responses. Real data (live /api/status on 2026-04-23) shows ≤35 rows pre-group
// for the busiest service (claudeai), and grouping further compresses high-churn feeds.
const INCIDENT_ROW_CAP = 20

// Rows shown before the "Show N more" collapse (#incident-history-collapse). Mirrors the
// dashboard ServiceDetails INCIDENT_HISTORY_PREVIEW so both surfaces preview the same count.
const INCIDENT_PREVIEW_ROWS = 5

function renderIncidentSingle(inc: GroupingIncident, hideStatus = false, attrs = ''): string {
  const impactCls = inc.impact === 'major' || inc.impact === 'critical' ? 'impact-major' : inc.impact === 'minor' ? 'impact-minor' : ''
  const stillDown = isDailyRecordIncident(inc) && (inc.continuing || inc.status !== 'resolved')
  const statusColor = stillDown ? '#e86235' : inc.status === 'resolved' ? '#3fb950' : inc.status === 'monitoring' ? '#58a6ff' : '#e86235'
  const statusText = stillDown ? 'Ongoing' : inc.status === 'resolved' ? 'Resolved' : inc.status === 'monitoring' ? 'Monitoring' : 'Investigating'
  // #1390 — a resolved incident with no duration is not ongoing and is not blank: there is no elapsed
  // time to show and no duration to state. Say which, rather than dropping the field silently. Keyed on
  // the broad condition (resolved, no duration), which several parsers can produce.
  const durationOrElapsed = inc.duration
    ? ` &middot; ${esc(incidentDurationEn(inc)!)}`
    : isDailyRecordIncident(inc) ? ''
    : inc.status !== 'resolved' ? ` &middot; ${formatElapsed(inc.startedAt)}` : ' &middot; duration unknown'
  const impactMeta = impactCls ? ` &middot; <span class="${impactCls}">${esc(inc.impact ?? '')}</span>` : ''
  return `<div class="incident-item"${attrs}>
<div class="incident-title">${esc(inc.title)}</div>
<div class="incident-meta mono">${dateHtml(inc.startedAt, isDailyRecordIncident(inc), inc.derivedDay)}${hideStatus ? '' : ` &middot; <span style="color:${statusColor}">${statusText}</span>`}${durationOrElapsed}${impactMeta}</div>
${renderIncidentTimeline(inc)}</div>`
}

export const INCIDENT_TIMELINE_CSS = `.tl-latest{margin-top:8px;padding:8px 10px;background:#0d1117;border-left:3px solid #e86235;border-radius:0 4px 4px 0}
.tl-latest-monitoring{border-left-color:#58a6ff}
.tl-latest-label{font-size:11px;color:#8b949e;text-transform:uppercase;letter-spacing:0.06em;margin-bottom:4px}
.tl{margin-top:6px}
.tl>summary{list-style:none;cursor:pointer;font-size:12px;color:#8b949e;display:inline-block}
.tl>summary::-webkit-details-marker{display:none}
.tl>summary::before{content:"▸";display:inline-block;margin-right:6px;transition:transform 0.15s}
.tl[open]>summary::before{transform:rotate(90deg)}
.tl-steps{margin:6px 0 0 4px;padding-left:12px;border-left:1px solid rgba(255,255,255,0.1)}
.tl-step{padding:4px 0}
.tl-head{font-size:12px;color:#8b949e}
.tl-stage{font-weight:600}
.tl-investigating{color:#d29922}.tl-identified{color:#58a6ff}.tl-monitoring{color:#39c5cf}.tl-resolved{color:#3fb950}
.tl-text{font-size:13px;color:#c9d1d9;line-height:1.55;margin-top:2px;overflow-wrap:anywhere}`

const TIMELINE_STAGE_LABEL: Record<string, string> = {
  investigating: 'Investigating', identified: 'Identified', monitoring: 'Monitoring', resolved: 'Resolved',
}

function renderTimelineStep(step: { stage: string; text: string | null; at: string }): string {
  const known = Object.hasOwn(TIMELINE_STAGE_LABEL, step.stage)
  const label = known ? TIMELINE_STAGE_LABEL[step.stage] : 'Update'
  const text = step.text ? `<div class="tl-text">${esc(step.text)}</div>` : ''
  return `<div class="tl-step"><div class="tl-head mono"><span class="tl-stage${known ? ` tl-${step.stage}` : ''}">${label}</span> &middot; ${dateHtml(step.at)}</div>${text}</div>`
}

export function renderIncidentTimeline(inc: Pick<GroupingIncident, 'status' | 'timeline'>): string {
  const timeline = Array.isArray(inc.timeline) ? inc.timeline : []
  if (timeline.length === 0) return ''
  const latest = inc.status !== 'resolved'
    ? `<div class="tl-latest${inc.status === 'monitoring' ? ' tl-latest-monitoring' : ''}"><div class="tl-latest-label mono">Latest update</div>${renderTimelineStep(timeline[timeline.length - 1])}</div>`
    : ''
  const full = inc.status === 'resolved' || timeline.length > 1
    ? `<details class="tl"><summary class="mono">Timeline &middot; ${timeline.length} update${timeline.length === 1 ? '' : 's'}</summary><div class="tl-steps">${timeline.map(renderTimelineStep).join('')}</div></details>`
    : ''
  return `${latest}${full}`
}

/** #1623 — a multi-day outage: its days, whether it still runs, and the day totals summed. */
function runGroupMeta(g: GroupRow): string {
  const day = (d?: string) => dateHtml(`${d}T12:00:00Z`, true, d)
  const downMin = Math.ceil((g.downSec ?? 0) / 60)
  const dur = downMin >= 60 ? displayDuration(`${Math.floor(downMin / 60)}h ${downMin % 60}m`) : `${downMin}m`
  const total = downMin > 0 ? ` &middot; ${esc(dur)} down${g.ongoing ? ' + ongoing' : ''}` : ''
  return g.ongoing
    ? `${day(g.startDay)} &rarr; <span style="color:#e86235">ongoing</span>${total}`
    : `${day(g.startDay)} &rarr; ${day(g.endDay)}${total}`
}

// <details open> so crawlers always read the full entries. CSS in renderPage
// styles the expanded/collapsed state; noscript users retain full access.
function groupHtml(heading: string, count: string, meta: string, entries: string, attrs = ''): string {
  return `<details open class="incident-group"${attrs}>
<summary><span class="incident-group-title">${heading} <span class="mono" style="color:#8b949e">&middot; ${count}</span></span><span class="incident-group-meta mono">${meta}</span></summary>
<div class="incident-group-entries">${entries}</div>
</details>`
}

function renderIncidentGroup(g: GroupRow, attrsOf: RegroupAttrs): string {
  const headMeta = g.run ? runGroupMeta(g)
    : g.uniformStatus
    ? dateHtml(g.rangeEnd)
    : `${dateHtml(g.rangeStart)} &rarr; ${dateHtml(g.rangeEnd)}`
  const entries = g.entries.map((inc) => renderIncidentSingle(inc, !!g.run && inc.status === 'resolved', g.run ? '' : attrsOf.item(inc))).join('\n')
  return groupHtml(esc(g.heading), g.run ? `${g.count} days` : `${g.count}×`, headMeta, entries, g.run ? attrsOf.run(g) : '')
}

function moreRowsHtml(count: number | '', rows: string): string {
  return `<input type="checkbox" id="ih-more" class="ih-toggle" aria-label="Show ${count} more incidents">
<div class="ih-rest">${rows}</div>
<label for="ih-more" class="ih-more-label mono"><span class="ih-more-open">Show ${count} more</span><span class="ih-more-close">Show less</span></label>`
}

interface RegroupAttrs {
  item: (inc: GroupingIncident) => string
  run: (row: GroupRow) => string
}
const NO_REGROUP: RegroupAttrs = { item: () => '', run: () => '' }

/** #2062 — the `data-*` `regroupClientJs` redoes day grouping from. Null when no two incidents share a
 *  title key. */
function regroupAttrs(recent: GroupingIncident[]): RegroupAttrs | null {
  const keys = recent.map(bucketKey).filter((k) => k !== null)
  if (new Set(keys).size === keys.length) return null
  const order = (members: GroupingIncident[], row: GroupRow | SingleRow) =>
    ` data-index="${Math.min(...members.map((m) => recent.indexOf(m)))}" data-active="${Math.max(...members.map(getLatestActivityMs))}" data-tier="${rowTier(row)}"`
  return {
    item: (inc) => {
      const own = order([inc], { kind: 'single', incident: inc })
      const key = bucketKey(inc)
      if (key !== null) {
        const state = autoMonitorState(inc)
        return `${own} data-bucket="${esc(key)}" data-status="${esc(inc.status)}"${state ? ` data-state="${esc(state)}"` : ''}`
      }
      if (inc.derived !== 'status_history' || inc.derivedDay === undefined) return own
      const span = derivedSpanMinutes(inc)
      return `${own} data-day="${esc(inc.derivedDay)}"${span === null ? '' : ` data-span="${span}"`}`
    },
    run: (row) => order(row.entries, row),
  }
}

/**
 * SERP-facing meta description — the copy Google displays below the page title.
 * Numbers lift CTR so uptime% and 30-day incident count are inlined when available.
 * Extracted from renderPage for unit-testability.
 */
export function buildMetaDescription(
  seo: ServiceSEO,
  service: ServiceData | null,
  aiInsight: { summary: string; estimatedRecovery: string; estimatedRecoveryHours?: number; startedAt?: string; resolvedAt?: string } | null,
): string {
  if (aiInsight && service && service.status !== 'operational' && !isStatusUnknown(service)) {
    const a = statusAnswer(service.status)
    return `${a.yesno} — ${seo.displayName} ${a.phrase}. AI Analysis: ${aiInsight.summary.slice(0, 120)}${recoveryClauseEn(aiInsight)}`
  }
  if (!service) {
    return `Check if ${seo.displayName} is down right now. Real-time status monitoring by AIWatch.`
  }
  const thirtyDayIncidentCount = incidentsWithin30d(service).length
  // #591 — don't surface a stale-source service's frozen uptime in the SERP snippet.
  const uptimeStr = typeof service.uptime30d === 'number' && !Number.isNaN(service.uptime30d) && !service.incidentSourceStale
    ? `${service.uptime30d.toFixed(2)}%`
    : null
  const uptimeClause = uptimeStr ? ` Uptime: ${uptimeStr}.` : ''
  const incidentClause = thirtyDayIncidentCount > 0 ? ` ${thirtyDayIncidentCount} incidents tracked (30d).` : ''
  // #566: answer-first ("No — X is operational" / "Yes — X is down right now") so the
  // SERP snippet leads with the answer; freshness hint stays to frame it as a live tracker.
  const a = statusAnswer(assertableStatus(service))
  return `${a.yesno} — ${seo.displayName} ${a.phrase}.${uptimeClause}${incidentClause} Live status, updated every 5 minutes.`
}

export function renderIncidents(service: ServiceData | null): string {
  const incidents = Array.isArray(service?.incidents) ? service.incidents : []
  // #591 — a stale-source service must still render the section (to say "unavailable"), even if its
  // frozen incident array is empty; only a non-stale service with no incidents renders nothing.
  if (!service) {
    return `<h2>Recent Incidents</h2>
<div class="card"><p style="color:#8b949e;font-size:13px;padding:8px 0">Recent incidents can&rsquo;t be shown right now &mdash; AIWatch could not load current status data.</p></div>`
  }
  if (incidents.length === 0 && !service.incidentSourceStale) return ''

  // 7-day window to match the dashboard ServiceDetails "Incident History" (both surfaces
  // share the same recency horizon; #incident-history-collapse).
  // #1104 — a STILL-OPEN incident is current whatever its start date, so the window applies to closed
  // ones only. Without this, an incident the provider leaves open past 7 days renders an ongoing AI
  // Analysis card above the words "No incidents in the last 7 days" — a self-contradicting page, and a
  // false all-clear of the same family as #591. Cutting the card off at 7 days instead would put us back
  // to labelling a live incident Resolved, which is the bug this whole change exists to remove. The
  // `startedAt`-unparseable case (NaN) now also survives while open, rather than vanishing silently.
  const cutoff = Date.now() - 7 * 86_400_000
  // MEMBERSHIP and the QUALIFIER use different cuts, deliberately.
  //
  // Membership matches the dashboard's ServiceDetails filter exactly (`status !== 'resolved' ||
  // inWindow`), because an unresolved incident is unresolved on both surfaces and the standing rule is
  // that the dashboard and this page never answer differently about one incident. Narrowing it to
  // `isLive` dropped an out-of-window `monitoring` incident here while ServiceDetails kept listing it
  // — and this page's own header still cited it as "Last incident … (ongoing)" directly above "No
  // incidents in the last 7 days".
  //
  // The QUALIFIER uses `isLive`, the cut `hasLiveIncident` and the AI card share: calling a `monitoring`
  // incident "still open" in the heading would contradict the card above, which heads that same
  // incident "Post-Incident Analysis".
  const isLive = (inc: { status?: string }) => inc.status !== 'resolved' && inc.status !== 'monitoring'
  const inWindow = (inc: { startedAt: string }) => new Date(inc.startedAt).getTime() >= cutoff
  const recent = incidents.filter((inc) => inc.status !== 'resolved' || inWindow(inc)) as GroupingIncident[]
  const hasOlderOpen = recent.some((inc) => isLive(inc) && !inWindow(inc))
  const headingWith = (qualifier: string) => `<h2>Recent Incidents <span class="mono" style="font-size:12px;color:#8b949e;font-weight:400;margin-left:8px">&middot; Last 7 days${qualifier}</span></h2>`
  const heading = headingWith(hasOlderOpen ? ' + still open' : '')

  // #591 — the incident feed is frozen, so we can't fetch recent incidents. A "No incidents" message
  // here would be a false all-clear; say the history is unavailable instead. The qualifier is dropped
  // here: a frozen array's "still open" incident is frozen too, so claiming it is CURRENTLY open would
  // be the #591 false-currency this branch exists to avoid.
  // #1268 — the naming of a CAUSE ("moved to a platform") is dropped for the same reason as the header
  // note above: `incidentSourceStale` carries no cause, and a deleted status page moved nowhere.
  if (service.incidentSourceStale) {
    return `${headingWith('')}
<div class="card"><p style="color:#8b949e;font-size:13px;padding:8px 0">Incident history unavailable &mdash; AIWatch can't currently read ${esc(service.name)}'s status source, so recent incidents can't be retrieved.</p></div>`
  }

  // #1612 — the dashboard Incidents page fills its 30-day window from the monthly archive; this page's
  // live array does not reach 30 days for every service.
  const historyLink = `<p class="ih-history"><a ${historyLinkAttrs(esc(service.id), 'is_down_page')}>View 30-day history &rarr;</a></p>`

  if (recent.length === 0) {
    return `${heading}
<div class="card"><p style="color:#8b949e;font-size:13px;padding:8px 0">No incidents in the last 7 days</p></div>
${historyLink}`
  }

  // Re-sort groupIncidents() output so ongoing/monitoring rows survive the
  // INCIDENT_ROW_CAP slice — see compareGroupedRows. Sort must run before
  // .slice() or a resolved-heavy window can truncate an active row.
  const rows = groupIncidents(recent, { timeZone: 'UTC' })
    .slice()
    .sort(compareGroupedRows)
    .slice(0, INCIDENT_ROW_CAP)
  const regroup = regroupAttrs(recent)
  const attrsOf = regroup ?? NO_REGROUP
  const renderRow = (row: GroupRow | SingleRow): string =>
    row.kind === 'group' ? renderIncidentGroup(row, attrsOf) : renderIncidentSingle(row.incident, false, attrsOf.item(row.incident))
  // Show the first INCIDENT_PREVIEW_ROWS rows; collapse the rest behind a CSS-only toggle that
  // stays anchored at the BOTTOM of the list (the overflow rows reveal ABOVE the toggle, matching
  // the dashboard ServiceDetails "show more" button). A checkbox-hack (no JS, CSP-clean) is used
  // instead of <details> because a <details> summary is pinned above its content, which left the
  // toggle awkwardly mid-list when expanded. Collapsed rows stay in the HTML so crawlers read them.
  const preview = rows.slice(0, INCIDENT_PREVIEW_ROWS).map(renderRow).join('\n')
  const rest = rows.slice(INCIDENT_PREVIEW_ROWS)
  // The fixed id="ih-more" assumes ONE incident list per page (renderIncidents is called once,
  // see the single call site) — revisit if a future page renders two service incident lists.
  const moreSection = rest.length > 0 ? moreRowsHtml(rest.length, rest.map(renderRow).join('\n')) : ''
  return `${heading}
<div class="card"${regroup ? ' data-regroup' : ''}>${preview}${moreSection}</div>
${historyLink}`
}

/** #1614 — the trailing 30 days the live Score reads: the live array plus the records older than the
 *  capped feed reaches. */
export function incidentsWithin30d(service: ServiceData): ServiceData['incidents'] {
  const cutoff = Date.now() - 30 * 86_400_000
  const all = [...(Array.isArray(service.incidents) ? service.incidents : []), ...(service.incidentsBeyondFeed ?? [])]
  return all.filter((i) => new Date(i.startedAt).getTime() >= cutoff)
}

function buildDataSummary(service: ServiceData | null, displayName: string): string {
  if (!service) return ''
  if (service.incidentSourceStale || isStatusUnknown(service)) return ''
  const recent = incidentsWithin30d(service)
  const count = recent.length
  // #591 — don't surface a stale-source service's frozen uptime in the narrative either (mirrors the
  // same gate in buildMetaDescription; exposed by #654's "30-day uptime" → "Uptime" wording unification).
  const uptime = typeof service.uptime30d === 'number' && !Number.isNaN(service.uptime30d) && !service.incidentSourceStale
    ? `${service.uptime30d.toFixed(2)}%` : null

  if (count === 0) {
    // #654 — lead with uptime as its OWN sentence so the "last 30 days" frame (which scopes only the
    // incident count) doesn't make the source-window-varying uptime read as a 30-day figure.
    return uptime
      ? `${displayName}'s reported uptime is ${uptime}. Based on AIWatch data from the last 30 days, it has maintained a clean record with zero incidents.`
      : `Based on AIWatch data from the last 30 days, ${displayName} has maintained a clean record with zero incidents.`
  }

  // MTTR: only resolved incidents with parseable duration.
  // #1292 — a `status_history`-derived incident is excluded: its `duration` is one DAY'S downtime,
  // not a time to recover, so averaging it publishes a fabricated recovery figure on the SEO answer
  // surface — two sections above the header that already says the start time is not published.
  const avg = averageRecoveryMinutes(recent)
  const mttrText = avg !== null ? ` with an average recovery time of ${formatRecoveryMinutes(avg)}` : ''

  // #654 — uptime leads as its own sentence (see the count===0 branch); "last 30 days" scopes only
  // the incident count + MTTR, not the source-window-varying uptime.
  return uptime
    ? `${displayName}'s reported uptime is ${uptime}. Based on AIWatch data from the last 30 days, it experienced ${count} incident${count > 1 ? 's' : ''}${mttrText}.`
    : `Based on AIWatch data from the last 30 days, ${displayName} experienced ${count} incident${count > 1 ? 's' : ''}${mttrText}.`
}

function renderDescription(seo: ServiceSEO, service: ServiceData | null): string {
  const summary = buildDataSummary(service, seo.displayName)
  return `<h2>About ${esc(seo.displayName)}</h2>
<div class="card">
${summary ? `<p style="font-size:14px;margin-bottom:12px;padding:10px 14px;background:#161b22;border-left:3px solid #3fb950;border-radius:0 4px 4px 0"><strong>AIWatch Data:</strong> ${esc(summary)}</p>` : ''}
<p style="font-size:14px;margin-bottom:12px">${esc(seo.description)}</p>
${seo.insight ? `<p style="font-size:14px;margin-bottom:12px;padding:10px 14px;background:#161b22;border-left:3px solid #58a6ff;border-radius:0 4px 4px 0"><strong>AIWatch Insight:</strong> ${esc(seo.insight)}</p>` : ''}
<p style="font-size:14px">${esc(seo.whenDown)}</p>
<p style="font-size:13px;color:#484f58;margin-top:12px">This page provides real-time status and recent incident details; uptime history is shown only when the official source publishes sufficient comparable records &mdash; updated every 5 minutes by <a href="https://ai-watch.dev">AIWatch</a>.</p>
</div>`
}

const ERROR_SIDE_LABEL = { provider: 'Provider side', yours: 'Your request or account' } as const

export const ERRORS_CSS = `.err-item{padding:12px 0;border-bottom:1px solid rgba(255,255,255,0.07)}
.err-item:last-of-type{border-bottom:none}
.err-head{display:flex;flex-wrap:wrap;align-items:center;gap:8px}
.err-msg{font-size:13px;color:#e6edf3;background:#161b22;padding:2px 6px;border-radius:4px;overflow-wrap:anywhere}
.err-side{font-size:11px;padding:1px 8px;border-radius:999px;border:1px solid rgba(255,255,255,0.14);color:#8b949e}
.err-provider{color:#e86235;border-color:rgba(232,98,53,0.4)}
.err-meaning{font-size:14px;margin:6px 0 4px}
.err-fix{font-size:13px;color:#8b949e}
.err-source{font-size:12px;color:#8b949e;margin-top:10px}`

export function renderErrorList(errors: NonNullable<ServiceSEO['errors']>): string {
  const items = errors.items.map((e) => `<div class="err-item">
<div class="err-head"><code class="err-msg">${esc(e.message)}</code>${e.side ? `<span class="err-side err-${e.side}">${ERROR_SIDE_LABEL[e.side]}</span>` : ''}</div>
<p class="err-meaning">${esc(e.meaning)}</p>
<p class="err-fix"><strong>What to do:</strong> ${esc(e.fix)}</p>
</div>`).join('\n')
  return `${items}
<p class="err-source">Meanings from the <a href="${esc(errors.source.url)}" rel="noopener">${esc(errors.source.label)}</a>. AIWatch reads the official status page and cannot see the errors you get.</p>`
}

export function renderErrors(seo: ServiceSEO): string {
  if (!seo.errors || seo.errors.items.length === 0) return ''
  return `<h2>Common ${esc(seo.displayName)} errors</h2>
<div class="card">${renderErrorList(seo.errors)}</div>`
}

function renderFAQ(seo: ServiceSEO): string {
  if (seo.faqs.length === 0) return ''
  const items = seo.faqs.map(f => {
    return `<div class="faq-item">
<p class="faq-q">${esc(f.q)}</p>
<p class="faq-a">${linkifyFaqAnswer(f.a)}</p>
</div>`
  }).join('\n')

  return `<h2>Frequently Asked Questions</h2>
<div class="card">${items}</div>`
}

const lowerFirst = (s: string) => s.charAt(0).toLowerCase() + s.slice(1)

function renderFallbacks(seo: ServiceSEO, fallbacks: Fallback[], fromId?: string, capabilityLabel?: string, unavailable = false, groups?: Array<{ use: string; items: Fallback[] }>): string {
  if (fallbacks.length === 0 && unavailable) {
    return `<h2>Alternatives When ${esc(seo.displayName)} is Down</h2>
<div class="card"><p style="color:#8b949e;font-size:13px;padding:8px 0">Alternatives can&rsquo;t be shown right now &mdash; AIWatch could not load current status data.</p></div>`
  }
  if (fallbacks.length === 0) return ''
  let anyOutbound = false
  const renderItem = (f: Fallback) => {
    const scoreText = f.score != null ? `Score: ${f.score}` : ''
    const color = statusColor(f.status)
    const label = statusLabel(f.status)
    const fbSlug = SERVICE_ID_TO_SLUG[f.id]
    const gaClick = fromId ? ` data-ga="fallback_click" data-ga-from="${esc(fromId)}" data-ga-to="${esc(f.id)}" data-ga-loc="is_down_page"` : ''
    const nameHtml = fbSlug ? `<a href="/is-${esc(fbSlug)}-down" style="color:#e6edf3"${gaClick}>${esc(f.name)}</a>` : esc(f.name)
    // #842 — prominent, disclosed OUTBOUND "Open" button so a panic visitor can act on the
    // (unpaid, Score-ranked) recommendation. `rel="nofollow"` = the accurate signal for an UNPAID
    // editorial link (matches the "not paid" disclosure); `sponsored` is deliberately NOT used — it's
    // Google's paid-placement marker and would contradict the disclosure. Add `sponsored` only if/when
    // a service becomes an actual paid sponsor. GA via the delegated [data-ga] listener (CSP-clean).
    const outUrl = outboundReferralUrl(f.id)
    if (outUrl) anyOutbound = true
    const tryBtn = outUrl
      ? `<a class="fallback-try" href="${esc(outUrl)}" target="_blank" rel="nofollow noopener noreferrer" data-ga="outbound_fallback_click" data-ga-from="${esc(fromId ?? '')}" data-ga-to="${esc(f.id)}" data-ga-loc="is_down_page" aria-label="Open ${esc(f.name)} (opens provider site)">Open &#8599;</a>`
      : ''
    // #859-followup — name + score/status stacked in a left column; the Open button is a direct
    // sibling on the right, vertically centered against the whole item via `.fallback-item`
    // align-items:center (previously the button was grouped with the score inside `.fallback-right`,
    // so on a wrapped/narrow row it rode the score line instead of centering against the 2-line block).
    return `<div class="fallback-item">
<div class="fallback-info">
<span class="fallback-name">${nameHtml}</span>
<span class="fallback-score mono">${scoreText} &nbsp; <span style="color:${color}">${statusEmoji(f.status)} ${label}</span></span>
</div>
${tryBtn}
</div>`
  }
  const items = groups
    ? groups.map(g => `<p class="fallback-use">For ${esc(g.use)}</p>\n${g.items.map(renderItem).join('\n')}`).join('\n')
    : fallbacks.map(renderItem).join('\n')

  return `<h2>${capabilityLabel ? `Alternatives for ${esc(lowerFirst(capabilityLabel))} when ${esc(seo.displayName)} is Down` : `Alternatives When ${esc(seo.displayName)} is Down`}</h2>
<div class="card">
${items}
${anyOutbound ? `<p class="mono fallback-disclosure">Open &#8599; goes to the provider site &middot; ranked by AIWatch Score, not paid.</p>` : ''}
<div class="links" style="margin-top:12px">
<a href="https://ai-watch.dev/#ranking" data-ga="click_ranking" data-ga-loc="is_down_page" data-ga-source="alternatives">Reliability rankings &rarr;</a>
<a href="/reports/" data-ga="click_reports" data-ga-loc="is_down_page" data-ga-source="alternatives">Monthly reports &rarr;</a>
</div>
</div>`
}

export function renderShareButtons(seo: ServiceSEO, service: ServiceData | null, canonical: string, ogImageUrl: string, aiInsight?: { summary: string; estimatedRecovery: string; affectedScope: string[]; estimatedRecoveryHours?: number; startedAt?: string; resolvedAt?: string } | null): string {
  // #1004 — the ASSERTABLE status, not the raw one: an unreadable source shipped "Degraded Performance"
  // (and would have shipped "Operational" for a dead source) into the share/copy payload — the Web Share
  // description, the copy text, and the X post.
  const rawStatus = service ? assertableStatus(service) : 'operational'
  const status = statusLabel(rawStatus)

  // #1063 — the active incident's id becomes the shared og:url's `&i=` token so each outage is a
  // distinct social-card identity (the platform re-scrapes instead of reusing the prior outage's
  // cached card, #804). First UNRESOLVED incident = the current outage; null → the share still pins
  // `?e=<status>` (fresh card vs the operational one), just without a per-incident identity.
  const activeIncidentToken = service?.incidents?.find((i) => i.status !== 'resolved')?.id ?? null

  // Status-based share templates — randomly selected per render for variety
  // Include AI analysis when available
  const aiSuffix = aiInsight ? `\nAI Analysis: ${aiInsight.summary.slice(0, 100)}.${recoveryClauseEn(aiInsight)}` : ''
  const n = seo.displayName
  const downTexts = [
    `Is ${n} down? Current status: Down.`,
    `${n} is currently experiencing a major outage.`,
    `Heads up — ${n} appears to be down right now.`,
    `${n} outage detected. Check real-time status:`,
    `Wait, is ${n} down for everyone or just me?`,
    `Confirmed: ${n} is having issues. Reports from multiple users.`,
  ]
  const degradedTexts = [
    `Something feels off with ${n}...`,
    `${n} seems to be having issues right now.`,
    `Anyone else noticing ${n} is slow?`,
    `Seeing some lag on ${n}. Not a total outage, but definitely degraded.`,
  ]
  const operationalTexts = [
    `${n} is running fine for now. All green on AIWatch.`,
    `All clear — ${n} is fully operational right now via AIWatch.`,
    `${n} status: operational. No issues detected — tracked on AIWatch.`,
  ]
  // #1004 — no verdict to share: say so rather than picking one of the two verdicts we don't have.
  const unknownTexts = [
    `${n} status is unconfirmed — its status page isn't readable right now. Tracked on AIWatch.`,
    `AIWatch can't currently read ${n}'s status page, so its status is unknown.`,
  ]
  const pick = <T>(arr: T[]): T => arr[Math.floor(Math.random() * arr.length)]
  // Brand the down/degraded copy text too — the operational templates carry "AIWatch" inline but the
  // outage ones didn't, so a share posted DURING an incident (the highest-share moment) dropped the
  // attribution. A consistent branding tail keeps it on every status (and makes the branding e2e
  // deterministic instead of incident-state-dependent).
  // #842-B (#547): tag the SHARED url per channel with UTM so outage-moment inflow via the X app
  // (which strips the referrer) is attributable instead of collapsing to GA4 (direct). The page's
  // <link rel=canonical> stays clean — only the copy/X/Threads share links carry the tag.
  const copyShareUrl = buildShareUrl(canonical, rawStatus, 'copy', activeIncidentToken)
  const copyText = rawStatus === 'down'
    ? `${pick(downTexts)}${aiSuffix}\nTracked live on AIWatch:\n${copyShareUrl}`
    : rawStatus === 'degraded'
    ? `${pick(degradedTexts)}${aiSuffix}\nTracked live on AIWatch:\n${copyShareUrl}`
    : rawStatus === 'unknown'
    ? `${pick(unknownTexts)}\n${copyShareUrl}`
    : pick(operationalTexts)

  // X hashtag from display name (e.g. "Claude" → "#Claude", "GitHub Copilot" → "#GitHubCopilot")
  const tag = `#${n.replace(/[\s.]/g, '')}Down`
  const xDownTexts = [
    `Is ${n} down? \uD83D\uDEA8`,
    `\uD83D\uDEA8 ${n} major outage detected`,
    `Heads up — ${n} is down right now \uD83D\uDEA8`,
    `${n} outage in progress \u26A0\uFE0F`,
    `Is ${n} down for everyone or just me? \uD83D\uDEA8`,
  ]
  const xDegradedTexts = [
    `Something feels off with ${n}... \uD83D\uDC40`,
    `${n} seems slow right now \u26A0\uFE0F`,
    `Anyone else having issues with ${n}? \uD83D\uDC40`,
    `${n} is acting up again... \uD83D\uDC40`,
  ]
  const xOperationalTexts = [
    `${n} is running fine for now. All green on AIWatch. \u2705`,
    `All clear — ${n} is fully operational \u2705 via AIWatch`,
    `${n} status: all systems go \u2705 — tracked on AIWatch`,
  ]
  const xUnknownTexts = [`${n} status is unconfirmed — AIWatch can't read its status page right now.`]
  const xBase = rawStatus === 'down'
    ? pick(xDownTexts)
    : rawStatus === 'degraded'
    ? pick(xDegradedTexts)
    : rawStatus === 'unknown'
    ? pick(xUnknownTexts)
    : pick(xOperationalTexts)
  const aiSnippet = aiSuffix ? ' AI: ' + aiInsight!.summary.slice(0, 60) : ''
  const xTag = rawStatus !== 'operational' && rawStatus !== 'unknown' ? ` ${tag} #AIWatch` : ''
  const xText = rawStatus === 'down'
    ? `${xBase}${aiSnippet}${xTag}`
    : rawStatus === 'degraded'
    ? `${xBase}${aiSnippet}${xTag}`
    : xBase
  const encodedText = encodeURIComponent(xText)
  // Per-channel UTM-tagged share URLs (#842-B); untagged for operational (no URL shared then).
  const xShareUrl = rawStatus !== 'operational' ? encodeURIComponent(buildShareUrl(canonical, rawStatus, 'x', activeIncidentToken)) : ''
  const threadsShareUrl = rawStatus !== 'operational' ? encodeURIComponent(buildShareUrl(canonical, rawStatus, 'threads', activeIncidentToken)) : ''
  const xUrlParam = xShareUrl ? `&amp;url=${xShareUrl}` : ''

  // Use JSON.stringify for safe JS string interpolation (prevents XSS via backslash/newline).
  // These are used inside `<script>` bodies (script content is CDATA-like, the inner `"` is correct).
  // #482: the share GA4 item_id moved to data-ga-item (read by the delegated [data-ga] listener), so
  // the attribute-safe `escJsForAttr` form is no longer needed.
  const jsDisplayName = JSON.stringify(seo.displayName)
  const jsCanonical = JSON.stringify(canonical)
  const jsOgImageUrl = JSON.stringify(ogImageUrl)
  const jsStatus = JSON.stringify(status)

  return `<div class="share-bar">
<a href="https://x.com/intent/tweet?text=${encodedText}${xUrlParam}" target="_blank" rel="noopener" class="share-btn share-x" data-ga="share" data-ga-method="x" data-ga-item="${esc(seo.displayName)}">
<svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor"><path d="M18.244 2.25h3.308l-7.227 8.26 8.502 11.24H16.17l-5.214-6.817L4.99 21.75H1.68l7.73-8.835L1.254 2.25H8.08l4.713 6.231zm-1.161 17.52h1.833L7.084 4.126H5.117z"/></svg>
Post
</a>
<a href="https://www.threads.net/intent/post?text=${encodedText}${threadsShareUrl ? '%20' + threadsShareUrl : ''}" target="_blank" rel="noopener" class="share-btn share-threads" data-ga="share" data-ga-method="threads" data-ga-item="${esc(seo.displayName)}">
<svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor"><path d="M12.186 24h-.007c-3.581-.024-6.334-1.205-8.184-3.509C2.35 18.44 1.5 15.586 1.472 12.01v-.017c.03-3.579.879-6.43 2.525-8.482C5.845 1.205 8.6.024 12.18 0h.014c2.746.02 5.043.725 6.826 2.098 1.677 1.29 2.858 3.13 3.509 5.467l-2.04.569c-1.104-3.96-3.898-5.984-8.304-6.015-2.91.022-5.11.936-6.54 2.717C4.307 6.504 3.616 8.914 3.59 12c.025 3.083.718 5.496 2.057 7.164 1.432 1.783 3.631 2.698 6.54 2.717 2.623-.02 4.358-.631 5.8-2.045 1.647-1.613 1.618-3.593 1.09-4.798-.346-.789-.96-1.42-1.757-1.846-.184 2.985-1.086 5.27-2.844 6.39-1.34.853-3.065 1.062-4.62.559-1.72-.557-3.09-1.843-3.37-3.583-.203-1.264.066-2.418.757-3.248.86-1.032 2.278-1.578 3.952-1.578 2.37 0 3.877 1.128 4.453 2.325.153-.915.177-1.937.073-3.065l2.023-.235c.203 2.153.015 4.027-.735 5.483a5.997 5.997 0 0 0 1.013.607c1.27.605 2.567.665 3.557-.12 1.258-1 1.554-2.79 1.168-4.34-.478-1.922-1.806-3.598-3.853-4.85C17.257 5.282 14.907 4.725 12.2 4.708h-.015c-3.34.024-5.886 1.348-7.357 3.832C3.622 10.52 3.088 12.947 3.088 12c0-.96.533-3.504 1.74-5.488 1.41-2.319 3.756-3.568 6.857-3.655h.02c2.467.02 4.57.527 6.25 1.508 1.735 1.012 3.032 2.488 3.558 4.282.65 2.214.23 4.685-1.496 6.055-1.497 1.187-3.366 1.065-4.868.348a7.89 7.89 0 0 1-.778-.42c-.66 1.345-1.68 2.276-3.063 2.788-.986.365-2.103.432-3.243.19-1.882-.401-3.466-1.576-4.156-3.216-.475-1.13-.53-2.394-.155-3.586.468-1.484 1.634-2.632 3.288-3.063 1.918-.5 3.728-.074 5.02 1.182.574.558 1.005 1.26 1.283 2.094.228-.76.382-1.581.455-2.46l-.005-.038z"/></svg>
Share
</a>
<button id="kakao-share" class="share-btn share-kakao" style="display:none" data-action="share-kakao">
<svg width="16" height="16" viewBox="0 0 24 24" fill="#191919"><path d="M12 3C6.477 3 2 6.463 2 10.691c0 2.754 1.862 5.18 4.67 6.532-.16.578-.583 2.096-.668 2.421-.104.397.146.392.306.285.126-.084 2.005-1.36 2.816-1.912.93.134 1.891.205 2.876.205 5.523 0 10-3.463 10-7.691S17.523 3 12 3z"/></svg>
KakaoTalk
</button>
<button class="share-btn share-copy" data-action="copy-link" data-url="${esc(canonical)}" data-text="${esc(copyText)}">
<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>
Copy Link
</button>
</div>

<script>
var _copyOrig='<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>Copy Link';
function copyLink(btn){
  var copyText=btn.dataset.text||btn.dataset.url;
  if(!navigator.clipboard){prompt('Copy this:',copyText);setTimeout(function(){btn.innerHTML=_copyOrig},500);return}
  navigator.clipboard.writeText(copyText).then(function(){
    btn.classList.add('copied');btn.innerHTML='<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="20 6 9 17 4 12"/></svg>Copied!';
    typeof gtag==='function'&&gtag('event','share',{method:'copy',content_type:'is_x_down',item_id:${jsDisplayName}});
    setTimeout(function(){btn.classList.remove('copied');btn.innerHTML=_copyOrig},2000)
  }).catch(function(){
    prompt('Copy this:',copyText);setTimeout(function(){btn.innerHTML=_copyOrig},500)
  })
}
function copyBadge(btn){
  var t=btn.dataset.text,o=btn.textContent;
  function done(){btn.textContent='Copied!';setTimeout(function(){btn.textContent=o},2000);typeof gtag==='function'&&gtag('event','copy_badge',{location:'is_down_page',service_id:btn.dataset.svc})}
  if(navigator.clipboard){navigator.clipboard.writeText(t).then(done).catch(function(){prompt('Copy this:',t)})}else{prompt('Copy this:',t)}
}
function shareKakao(){
  if(!window.Kakao||!Kakao.isInitialized())return;
  try{
    Kakao.Share.sendDefault({
      objectType:'feed',
      content:{
        title:'Is '+${jsDisplayName}+' Down?',
        description:'Current status: '+${jsStatus}+'. Real-time AI service monitoring by AIWatch.',
        imageUrl:${jsOgImageUrl},
        imageWidth:1200,
        imageHeight:630,
        link:{mobileWebUrl:${jsCanonical},webUrl:${jsCanonical}}
      },
      buttons:[
        {title:'Live Status',link:{mobileWebUrl:${jsCanonical},webUrl:${jsCanonical}}},
        {title:'Dashboard',link:{mobileWebUrl:"https://ai-watch.dev",webUrl:"https://ai-watch.dev"}}
      ]
    });
    typeof gtag==='function'&&gtag('event','share',{method:'kakao',content_type:'is_x_down',item_id:${jsDisplayName}});
  }catch(e){console.error('[AIWatch] Kakao share failed:',e)}
}
</script>
<script>
(function(){
  var s=document.createElement('script');s.src='https://t1.kakaocdn.net/kakao_js_sdk/2.7.4/kakao.min.js';
  s.onload=function(){
    try{Kakao.init('37903a9f5c2488dd6761866846073112');document.getElementById('kakao-share').style.display='inline-flex'}
    catch(e){console.error('[AIWatch] Kakao init failed:',e)}
  };
  s.onerror=function(){console.warn('[AIWatch] Kakao SDK failed to load')};
  document.head.appendChild(s);
})();
</script>`
}


// "Also check" footer cross-links are grouped by category (#424). Without
// grouping, the links render in `SLUG_TO_SERVICE` insertion order — which is
// the historical SEO-page rollout order, mixing services with no logic.
// Grouping gives the SEO internal-link block a coherent structure and lets a
// reader scan to the category they care about. #658: the taxonomy now mirrors
// the dashboard SERVICE_CATEGORIES (apps/llm/voice/inference/video/agents) so
// the is-down footer and the dashboard Overview group services identically.
export const FOOTER_CATEGORY_ORDER: ReadonlyArray<{ key: string; label: string }> = [
  { key: 'llm', label: 'LLM APIs' },
  { key: 'agents', label: 'Coding Agents' },
  { key: 'voice', label: 'Voice' },
  { key: 'inference', label: 'Inference & Infra' },
  { key: 'observability', label: 'Observability' },
  { key: 'video', label: 'Video' },
  { key: 'image', label: 'Image' }, // #756
  { key: 'apps', label: 'AI Apps' },
]

// Exported for api/_is-down/__tests__/html-template.test.ts — pins the
// category-grouped "Also check" structure (#424).
// #805 (Problem B) — surface the embeddable status badge on the high-traffic is-down page itself
// (not just the deep SPA detail route) so the right audience — developers checking if the service is
// down — can grab it. The markdown links back to THIS crawlable is-down page (the backlink authority
// that makes the badge an SEO asset; see src/utils/badge.js + #805 Problem A).
export function renderBadgeEmbed(slug: string, seo: ServiceSEO): string {
  const serviceId = SLUG_TO_SERVICE[slug]?.id ?? slug
  const badgeImg = `https://aiwatch-worker.p2c2kbf.workers.dev/badge/${serviceId}`
  const markdown = `[![${seo.displayName}](${badgeImg})](https://ai-watch.dev/is-${slug}-down)`
  return `<div style="margin:28px 0;padding:16px;background:#0d1117;border:1px solid rgba(255,255,255,0.08);border-radius:8px">
<h2 style="margin:0 0 4px">Embed this status badge</h2>
<p class="meta" style="margin:0 0 12px">Show your users ${esc(seo.displayName)}'s live status — drop this badge in your README, docs, or status page. It links back to this live page.</p>
<div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
<img src="${esc(badgeImg)}" alt="${esc(seo.displayName)} status" height="20" loading="lazy">
<input type="text" readonly value="${esc(markdown)}" data-action="select" aria-label="Badge markdown" class="mono" style="flex:1;min-width:200px;font-size:11px;padding:6px 8px;background:#161b22;border:1px solid rgba(255,255,255,0.1);border-radius:4px;color:#adbac7;outline:none">
<button class="share-btn badge-copy" data-text="${esc(markdown)}" data-svc="${esc(serviceId)}" data-action="copy-badge" style="background:#161b22;color:#e6edf3;border-color:rgba(255,255,255,0.14)">Copy</button>
</div>
</div>`
}

export function renderFooter(slug: string): string {
  // Related services first (SEO cross-linking), then everything else grouped
  // by category.
  const related = (RELATED_SLUGS[slug] ?? []).filter(s => SLUG_TO_SERVICE[s])
  const allSlugs = Object.keys(SLUG_TO_SERVICE).filter(s => s !== slug)
  const remaining = allSlugs.filter(s => !related.includes(s))

  const seoEntry = SLUG_TO_SERVICE[slug]
  const relatedLinks = related
    .map(s => {
      const name = SLUG_TO_SERVICE[s]?.name ?? s.replace(/-/g, ' ')
      return `<a href="/is-${esc(s)}-down" style="font-weight:500">Is ${esc(name)} down?</a>`
    })
    .join(' &middot; ')

  // Group `remaining` by the fine `group` taxonomy (#658). Within each group the
  // existing deterministic SLUG_TO_SERVICE order is preserved. Empty groups emit
  // nothing — no stray sub-label. Every service falls into exactly one of
  // apps / llm / voice / inference / video / agents (every SLUG_TO_SERVICE
  // entry carries a `group`), so no service is dropped by the grouping.
  const otherGroups = FOOTER_CATEGORY_ORDER
    .map(({ key, label }) => {
      const links = remaining
        .filter(s => SLUG_TO_SERVICE[s]?.group === key)
        .map(s => `<a href="/is-${esc(s)}-down">Is ${esc(SLUG_TO_SERVICE[s]?.name ?? s.replace(/-/g, ' '))} down?</a>`)
      if (links.length === 0) return ''
      return `<span style="display:block;margin-top:4px"><strong style="color:#8b949e">${label}:</strong> ${links.join(' ')}</span>`
    })
    .filter(Boolean)
    .join('')

  return `<div class="footer">
<p style="margin-bottom:12px"><a href="https://ai-watch.dev" class="btn" data-ga="click_dashboard" data-ga-loc="is_down_page" data-ga-source="footer">View Full Dashboard</a></p>
<p><a href="https://ai-watch.dev/#${esc(seoEntry?.id ?? slug)}" data-ga="click_service_detail" data-ga-loc="is_down_page" data-ga-svc="${esc(seoEntry?.id ?? slug)}">Detailed service page</a> &middot; <a href="/reports/" data-ga="click_reports" data-ga-loc="is_down_page" data-ga-source="footer">Monthly reports</a> &middot; <a href="https://ai-watch.dev/#settings?focus=alerts" data-ga="click_cta_alerts" data-ga-loc="is_down_page" data-ga-source="footer">Set up alerts</a> &middot; <a href="https://ai-watch.dev/methodology#score" data-ga="click_methodology" data-ga-loc="is_down_page" data-ga-source="footer">How we measure this</a></p>
${relatedLinks ? `<p style="margin-top:12px;font-size:13px">Related: ${relatedLinks}</p>` : ''}
${otherGroups ? `<p style="margin-top:8px;font-size:12px">Also check:${otherGroups}</p>` : ''}
<p style="margin-top:12px">&copy; 2026 AIWatch. Real-time AI service status monitoring.</p>
</div>`
}
