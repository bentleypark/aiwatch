// Service status fetching and parsing for all monitored AI services.

import type { Incident, ServiceStatus, ServiceComponent, ServiceConfig, DailyImpactLevel, FeedDepthGap } from './types'
export type { ServiceStatus } from './types'
import { recordParseFailure, type ScrapeLegParseFailure, type StatuspageParseFailure } from './parse-failure-log'
import { fetchTracked, createFetchTracker, launchOrderOf, type FetchTracker, type FetchRunStats, formatDuration, markZeroLengthResolvedIncidentsUnknown, normalizeIncidentTimes, trackFetchFailure, resetFetchFailure, trackComponentMiss, resetComponentMiss, trackPartialResolve, trackUptimeReading, UPTIME_MISSING_ALERT_MS, kvPut, isNonReliabilityAdvisory, worstBadgeComponentStatus, readTrackingState, writeTrackingStateIfChanged, worstUnresolvedImpact, isEntryWithoutEnd, setFeedAbsences, type FeedAbsence, type StatusSourceReadFailure, type TrackingStateBlob } from './utils'
import { MISTRAL_ACTIVE_OVERLAY_KV_KEY, isStorableOverlayIncident, readOverlayResolutions } from './mistral-public-api'
import { isProbeHealthy, isProbeFailing, detectConsecutiveSpikes, applyProbeLatency, type ProbeSnapshot } from './probe'
import { readSuppressions, applySuppressions } from './suppression'
import { buildUpstreamFeeds, UPSTREAM_FEEDS, type UpstreamCandidate } from './upstream-feed'
import { platformStatusKey, type PlatformStatus } from './platform-monitor'
import { type StatuspageResponse, type UptimeTimelines, type UptimeDataResult, normalizeStatus, parseIncidents, parseScheduledMaintenances, parseUptimeData, computeUptimeData, hasLazyUptimeShowcase, statuspageFiledStatuses } from './parsers/statuspage'
import { readThroughUptimeShowcase } from './uptime-showcase'
import {
  MISTRAL_FEED_KV_KEY, isStorableRootlyFeed, normalizeRootlyIncidents,
  rootlyOverallStatus, mapRootlyComponentStatus, computeRootlyUptime, attachRootlyImpact,
  rootlyDayImpactMap, rootlyTodayWeightedOutageSec, rootlyWindowTruncated, rootlyWindowCutoffDay, scopeRootlyIncidents,
  type StoredRootlyFeed,
} from './parsers/rootly'
import { parseFlashdutyFeed, DEEPSEEK_FEED_KV_KEY, DEEPSEEK_FEED_SOFT_STALE_S, type StoredFlashdutyFeed } from './parsers/flashduty'
import { fetchIncidentIoProxyHtml } from './parsers/incident-io-proxy'
import { computeIncidentIoUptime, parseIncidentIoAllComponentUptimes, parseIncidentIoReportedUptime, parseIncidentIoReportedDays, parseIncidentIoComponentImpacts, attachIncidentIoComponentNames, attachIncidentIoComponentIds, noIncidentTaggedInWindow, enrichIncidentIoText, parseIncidentIoGlobalPage, parseIncidentIoScheduledMaintenances, correctIncidentIoImpossibleTimes, preferEarlierImpactStart, parseIncidentIoPageStructure, applyIncidentIoPageStructure, incidentIoFiledStatuses } from './parsers/incident-io'
import { type GCloudIncident, parseGCloudIncidents } from './parsers/gcloud'
import {
  AISTUDIO_ENDPOINT,
  AISTUDIO_HEADERS,
  AISTUDIO_BODY,
  AISTUDIO_SCOPE,
  AISTUDIO_GEMINI_SCOPE,
  parseAistudioIncidents,
  type ParseAistudioOptions,
  aistudioHistoryStart,
  computeDailyImpactFromIncidents,
  synthesizeAistudioComponents,
} from './parsers/aistudio'
import { parseInstatusIncidentsResult, type InstatusParseFailure, parseInstatusUptime, parseInstatusReportedUptime, parseInstatusUptimeDays, parseInstatusComponents } from './parsers/instatus'
import { parseRssIncidents, parseXaiRssIncidents, type BetterStackIndex, parseBetterStackStatus, parseBetterStackUptime, parseBetterStackUptimeWindowDays, parseBetterStackReportedUptime, parseBetterStackDailyImpact, parseBetterStackDowntimeIncidents, parseBetterStackResolvedIds, betterStackResourceNames, resolveBetterStackTimeZone, zonedDayOf, parseBetterStackMaintenanceIds, parseBetterStackDeclaredOutages, parseBetterStackScheduledMaintenances, parseBetterStackPartialCount, parseBetterStackComponents, withoutDeniedBetterStackResources } from './parsers/betterstack'
import { mergeSameIdIncidents, parseAwsRssIncidentsResult, parseAwsHealthEventsResult, parseAwsRegionHealth, decodeAwsHealthJson, deriveAwsStatus } from './parsers/aws'
import { parseCloudflareStatusSummary } from './parsers/cloudflare-status'
import { parseDatadogStatusPage, parseDatadogScheduledMaintenances } from './parsers/datadog'
import { mergeXaiRegionalIncidents, mergeXaiGrokSurfaceIncidents, stampXaiCrossEventKeys } from './xai-regions'
import type { MonthlyArchive, MonthlyIncidentEntry, MonthlyIncidents } from './monthly-archive'
import { listShowsResolved } from './incident-presence'

// #990 — OpenAI (openai/chatgpt/codex all share status.openai.com) occasionally posts a
// "kitchen-sink" advisory scoped to a gov-compliance ENVIRONMENT (e.g. the 2026-07 "Codex, workspace
// analytics, conversation search, … download endpoint not working in FedRAMP workspaces"),
// impact:minor, componentNames:[]. Its title enumerates many product names, so the substring
// attribution in filterIncidents pulls it onto ChatGPT + Codex, firing New+Resolved alerts for what
// is not a general-availability outage. A structural "drop minor+untagged" rule was rejected — it
// would silently drop legitimate minor incidents, the same class of invisible loss #970 fixed for
// impact:none incidents; the only signal is the title wording, which a denylist token keys on
// without that blast radius across 18+ statuspage services.
//
// Spread into chatgpt + codex ONLY, NOT openai: openai already drops the kitchen-sink advisory via
// its existing tokens (codex/conversation/chatgpt/download), AND #693 deliberately KEEPS a genuine
// FedRAMP *API* degradation ("FedRAMP workspaces and API orgs have degraded performance") under
// openai — a 'fedramp' exclude on openai would regress that. chatgpt/codex never match that API-only
// title (leak guard, #693), so excluding 'fedramp' there is safe. Vetoed BEFORE incidentKeywords;
// neither sets statusComponent so the #359 exclude-bypass can't fire → clean drop.
export const ENVIRONMENT_SCOPE_EXCLUDE = ['fedramp']

/**
 * Which status source a service is served from.
 *
 * #1384 — `/methodology` publishes a per-source SERVICE COUNT, and those counts were hand-written
 * prose mirroring this config. Two of them were wrong on arrival (Atlassian read 18 for 17, RSS read
 * 2 for 3) and the errors cancelled, so the total still summed to 45 and the #1074 lockstep test —
 * which pins the TOTAL — stayed green. Derived here instead, so the page cannot disagree with the
 * config it describes.
 *
 * This is a DISPLAY taxonomy — "whose status page is this" — and NOT a mirror of
 * `fetchServiceUntagged`'s dispatch. A first version claimed it was, and that was wrong in a way
 * worth recording: the dispatch has no `incidentIoBaseUrl` branch at all. Every incident.io service
 * is fetched inside the `apiUrl` branch, because an incident.io page serves a Statuspage-compatible
 * `summary.json`. Eleven services carry both fields, so a reader who believed the mirror claim would
 * conclude the page lists them under the wrong heading.
 *
 * They are listed under incident.io because that is the vendor whose page it is, which is what §1 of
 * `/methodology` is telling a reader. `getServicePlatform` below groups the same eleven under
 * `atlassian` and is also right — it answers a different question ("whose infrastructure would take
 * many services down at once", for the quorum check), and the API shape is the thing that matters
 * there. Two taxonomies, two purposes; neither is the other's source of truth.
 *
 * The ORDER still matters, just not for the reason first given: a config carrying several source
 * fields lands on the row for its most specific one. `turbopuffer` has an `incidentIoComponentId`
 * with no `incidentIoBaseUrl` — a Statuspage-compatible page, so Statuspage — and `grok` has an
 * `rssFeedUrl` and no uptime API, so RSS. `services-by-source.test.ts` pins that every service
 * resolves to exactly one row, which is what the counts on the page are summed from.
 */
export type StatusSourceName =
  | 'Rootly' | 'Flashduty' | 'Cloudflare Status v3' | 'AWS Health Dashboard'
  | 'Google Cloud Status \u00b7 AI Studio Status' | 'Instatus' | 'Datadog Status Page' | 'Better Stack'
  | 'incident.io' | 'Atlassian Statuspage' | 'RSS incident feeds'

export function statusSourceOf(config: ServiceConfig): StatusSourceName | null {
  if (config.rootlyFeed) return 'Rootly'
  if (config.flashdutyFeed) return 'Flashduty'
  if (config.cloudflareStatusComponentIds?.length) return 'Cloudflare Status v3'
  if (config.datadogStatusUrl) return 'Datadog Status Page'
  if (config.awsHealthApi) return 'AWS Health Dashboard'
  if (config.gcloudProduct || config.aistudioStatus) return 'Google Cloud Status \u00b7 AI Studio Status'
  if (config.instatusUrl) return 'Instatus'
  if (config.betterStackUrl) return 'Better Stack'
  if (config.incidentIoBaseUrl) return 'incident.io'
  if (config.apiUrl) return 'Atlassian Statuspage'
  if (config.azureRssUrl || config.rssFeedUrl) return 'RSS incident feeds'
  return null
}

/** source name -> the ids it serves, in `SERVICES` order. Empty sources are absent. */
export function servicesByStatusSource(): Record<string, string[]> {
  const out: Record<string, string[]> = {}
  for (const c of SERVICES) {
    const src = statusSourceOf(c)
    if (src) (out[src] ??= []).push(c.id)
  }
  return out
}

// #1731 — status.moonshot.cn's groups, split between the two Kimi cards. Names feed `incidentComponents`
// (exact match); the app's ids feed its badge, uptime and breakdown.
const KIMI_API_COMPONENTS = ['Open API']
const KIMI_APP_COMPONENTS = ['Website', 'Sign In / Sign Up', 'File uploads', 'Search', 'API Service', 'Model', 'Vision Model', 'Thinking Model', 'Text Model', 'Research Model', 'K2 Model']
const KIMI_APP_COMPONENT_IDS = ['sttxgsd2bps7', 'ckrtmmv96r2z', 'x3z9ydzr6ywk', 'smbb3z35s0jl', 'rf64wcbxt3r2', 'x0zsqgy57b75', '8rkd3yj051gl', 'lk7q3z0fcylp', 'p1j9ttb7jwhp', 'wmn9wzv84k1v', 'z2zfp65lvb2z']
const KIMICODE_COMPONENT_IDS = ['y33h5v00bk12', 't1ffjsrj7j9d', 'qhrvl9ccfvp6', '1l34rxbvx0gt', 'bs3h7057mc6g', 'qrqn4ss6d252', 'dyw7p8553q3z']
const KIMI_TITLE_MAP: Record<string, string> = { 'Agentic 模型错误报警': 'Agentic model error alert', 'agentic模型错误报警': 'Agentic model error alert', '搜索请求出现大量报错': 'Elevated search request error rate', '短信登录异常': 'SMS login failure', 'deep research workflow错误率异常': 'Deep Research workflow error rate anomaly', '开放平台 API 服务异常': 'Open Platform API service disruption', 'kimi fs服务异常': 'Kimi file service disruption', '二维码登录异常': 'QR code login failure', 'API 服务可用性低': 'API service availability low', 'google登录异常': 'Google login failure', 'Kimi Code K3 TTFT 响应延迟升高': 'Kimi Code K3: elevated time to first token', 'Kimi Code K2.8 Preview TTFT 响应延迟升高': 'Kimi Code K2.8 Preview: elevated time to first token', 'Kimi Code K2.7 Code Highspeed TTFT 响应延迟严重升高': 'Kimi Code K2.7 Code Highspeed: severely elevated time to first token', 'Kimi Code K3 OTPS 响应生成速度下降': 'Kimi Code K3: reduced output speed', 'Kimi Code K3 OTPS 响应生成速度严重下降': 'Kimi Code K3: severely reduced output speed', 'Kimi Code K3 模型服务出现错误': 'Kimi Code K3: model service errors', 'Kimi Code K3 模型服务持续波动': 'Kimi Code K3: model service unstable', 'Kimi Code K3 请求处理严重异常': 'Kimi Code K3: severe request-processing errors', 'Kimi Code K3.1 Pro 请求处理严重异常': 'Kimi Code K3.1 Pro: severe request-processing errors', 'Kimi Code K3.1 Pro Highspeed 请求处理严重异常': 'Kimi Code K3.1 Pro Highspeed: severe request-processing errors', 'Kimi Code K2.8 Preview 请求处理严重异常': 'Kimi Code K2.8 Preview: severe request-processing errors' }

// #2226 — the official page's order without Credits and billing: Chat, Preview, Publishing, Hosting, Built-in backend,
// Backend management, AI Gateway, Login, Projects and workspaces, Custom domains, Emails, Connectors, Desktop app,
// Mobile app, API, MCP server.
const LOVABLE_COMPONENT_IDS = ['01JQBEWCXMKCZ3CN39AHT6CCMB', '01JQBFBXXERB2YG7A1XT5XC4NA', '01MAJ40QYRMZR6MBR64HYRKT5W', '01JQBEWCXMKPX59YG9EHYW13QW', '01K2KVNKRDJZ1G7TPHRQ8YX01E', '01MAJ40QYRV5D20EAWY0PEEDVF', '01MAJ40QYRESVBX72QD6PAJZ41', '01K4A0QXD8ABAV9VK0KE23N18T', '01JQBEWCXM1Y6NFC4WWRX24Y9E', '01MAJ40QYR919TATWK3AB005HA', '01MAJ40QYR4PMYJ049MXNS28HS', '01MAJ40QYRJ6RQ1VDES6W1A2C8', '01M2866WD7ASFDP7E7ERPXZMM6', '01M2866WD7FJSMBYD7A8TGXQQW', '01KXZXYVW1VK32Q6WWXNC4HF5R', '01KWMEZQXNYSW3MR0PERJRZF4K']
// Website, Platform API, iOS App.
const V0_COMPONENT_IDS = ['01J5EED92VTMVYNWYKYS9B1G1F', '01KHYYTCKK0NS8FN857PCJB63W', '01KY2RVQ0BGS74B1YFCPT778YX']

export const SERVICES: ServiceConfig[] = [
  // AI API Services
  // #934/#1090 — scopeIncidentsToComponent: claude is EXCLUDE-only (no positive incidentKeywords) on the shared
  // status.claude.com page, so a Claude-Code-only incident cross-attributed to Claude API — at ANY incident
  // status, and (the #1090 half) whether or not Claude API was itself degraded at the time. See
  // filterByComponentStatus. claudeai/claudecode are keyword-scoped and do NOT set this.
  { id: 'claude', name: 'Claude API', provider: 'Anthropic', category: 'api', statusUrl: 'https://status.claude.com', apiUrl: 'https://status.claude.com/api/v2/summary.json', incidentExclude: ['claude.ai', 'claude code', 'claude desktop', 'cowork'], statusComponent: 'Claude API', statusComponentId: 'k8w3r06qmzrp', scopeIncidentsToComponent: true, referenceComponentIds: ['0qbwn08sd68x'] },
  // displayComponentIds (#606 Cat B): the curated openai surfaces of the shared status.openai.com page
  // (incident.io) — the breakdown's allowlist, kept apart from chatgpt's and codex's so one page's
  // three cards never show each other's components. componentsUrl sources the list from
  // components.json, a superset: summary.json serves only part of a large page's components and which
  // part rotates (#1125) — it has omitted core API surfaces the badge worst-of and the breakdown both
  // need (Chat Completions, openai's own statusComponentId, was missing from it on 2026-07-28).
  // #693 — incidentExclude uses 'chatgpt workspaces' (NOT a bare 'workspaces') so an API-affecting
  // "FedRAMP workspaces and API orgs …" incident still surfaces here; a bare 'workspaces' dropped it. ChatGPT consumer/Team Workspaces incidents are
  // still excluded via 'chatgpt'/'login'/'conversation' + the narrowed term, and an incident only
  // reaches openai if it also matches the api/region incidentKeywords.
  { id: 'openai', name: 'OpenAI API', provider: 'OpenAI', category: 'api', statusUrl: 'https://status.openai.com', apiUrl: 'https://status.openai.com/api/v2/summary.json', componentsUrl: 'https://status.openai.com/api/v2/components.json', incidentExclude: ['chatgpt', 'excel plugin', 'gpts', 'voice mode', 'deep research', 'pinned', 'sora', 'sign-in', 'login', 'conversation', 'chatgpt workspaces', 'logged out', 'codex', 'support chat', 'file', 'download', 'preview', 'upload', 'project files'], incidentIoBaseUrl: 'https://status.openai.com/incidents', incidentIoComponentId: '01JMXBRMFE6N2NNT7DG6XZQ6PW', incidentIoGroupId: '01K5H8S53SY1KMS4GQMNMQM1K5', incidentKeywords: ['api', 'us-east-1', 'us-west-2', 'eu-central-1'], statusComponentId: '01JMXBRMFE6N2NNT7DG6XZQ6PW', statusComponentIds: ['01JMXBRMFE6N2NNT7DG6XZQ6PW', '01JP8CD9JR3HR6Y7G4Q75N4DVW', '01JMXBRMFEMZK0HPK19RYET250', '01JMXBRMFEV0AJ0VVS68N9CD6R', '01JMXBRMFE4MAP2BHSJNZ787WX', '01JMXBRMFE5ESNNV8JDHVCGSRD', '01JMXBRMFEKVBWKK82B44QFMCE', '01JMXBRMFEVZ7E0X9GD9FWR9WX', '01JMXBRMFEQW613TFE89F45035', '01JMXBRMFESJCBGJR10PDD3WCQ', '01JSM5RTJWHRWDTS6Q604VEW3B', '01M3Q6W0264T1RJS1YEM47CAQJ', '01M3Q6W0262E8VW5DE1MJMMN0T', '01M534EG9N1SYV22NNJPRGYESP'], displayComponentIds: ['01JP8CD9JR3HR6Y7G4Q75N4DVW', '01JMXBRMFEMZK0HPK19RYET250', '01JMXBRMFE4MAP2BHSJNZ787WX', '01JMXBRMFE5ESNNV8JDHVCGSRD', '01JMXBRMFEKVBWKK82B44QFMCE', '01JMXBRMFEQW613TFE89F45035', '01JMXBRMFESJCBGJR10PDD3WCQ', '01JMXBRMFE6N2NNT7DG6XZQ6PW', '01JMXBRMFEV0AJ0VVS68N9CD6R', '01JMXBRMFEVZ7E0X9GD9FWR9WX', '01JSM5RTJWHRWDTS6Q604VEW3B', '01M3Q6W0264T1RJS1YEM47CAQJ', '01M3Q6W0262E8VW5DE1MJMMN0T', '01M534EG9N1SYV22NNJPRGYESP'],
    // #1518 — FedRAMP (compliance) and Ads Manager/Ads API (billing) are on this shared page but are
    // never an AI-service reliability surface for openai/chatgpt/codex, at any age — verified live
    // 2026-09-27: FedRAMP and Ads API already clear 30 days. (Ads Manager's own id carries no
    // `component_uptimes` entry on the live page at all, so the audit cannot age it in either way; kept
    // here so an id an upstream fix later makes readable is excluded from day one, not day two.)
    rosterAuditExclude: ['01KKAD7C71MCCH3FTREMJH4AAS', '01KTQBYVARFJ5KMCSECM06VKCF', '01KVR95C58GGWHV7RYBT32NP11'],
    // #1828 — Compliance API is Reference by the #1821 criterion, as on chatgpt.
    referenceComponentIds: ['01JNKS9D9S72PMP1938PVFFQN4'],
  },
  { id: 'gemini', name: 'Gemini API', provider: 'Google', category: 'api', statusUrl: 'https://aistudio.google.com/status', apiUrl: null, gcloudProduct: 'Vertex Gemini API', gcloudProductId: 'Z0FZJAMvEB4j3NbCJs6B', aistudioStatus: true, incidentKeywords: ['vertex', 'gemini', 'us-central1', 'europe-west1', 'asia-northeast1'] },
  // #1165/#1586 — renamed 'xAI (Grok)' → 'SpaceXAI API' (#1746: 'SpaceXSI API'): now that Grok's consumer app is its own service
  // ('grok', in the Apps section below), "(Grok)" on this card would misname the API surface.
  { id: 'xai', name: 'SpaceXSI API', provider: 'SpaceXSI', category: 'api', statusUrl: 'https://status.x.ai', apiUrl: null, rssFeedUrl: 'https://status.x.ai/feed.xml', incidentKeywords: ['api'], incidentExclude: ['[API Console]', 'Test+Incident', '[Grok:', '[Grok (', '[Grok in X', '[Grok Bot', '[Grok Build', '[grok.com'] },
  // #1381 — Rootly. `displayComponentIds` is the API-surface scope, and on this path it is load-
  // bearing three times over: the badge (`rootlyOverallStatus` worst-of), the uptime denominator, and
  // the breakdown card all read it, and a configured id ABSENT from the feed makes the badge
  // `unknown` rather than silently narrowing the scope — which is how the Instatus→Rootly rotation
  // went unnoticed. NO componentGroups: one shared label collapses the whole card into a single row.
  //
  // #2215 — an incident page's `Impacted:` list scopes it (`scopeRootlyIncidents`): it reaches this
  // card when an impacted component is in `displayComponentIds`.
  //
  // The `incidentExclude` list is SOURCE VOCABULARY, so a vendor rotation silently inverts it. The entry was
  // `le console` for the Instatus page, which appended the component to the title; Rootly publishes
  // the raw title and names that component `Console`, so the old entry could not match and
  // "Console Degraded" reached the API card. Pinned by a wiring test against the real title.
  { id: 'mistral', name: 'Mistral API', provider: 'Mistral AI', category: 'api', statusUrl: 'https://status.mistral.ai', apiUrl: null, rootlyFeed: true, incidentExclude: ['console', 'le chat', 'vibe', 'documentation', 'website'], displayComponentIds: ['38c479d8-b68b-4259-8361-0f52c7cc5abd', 'ca6957e1-6702-46d6-a315-c5c2705ea904', '02854346-5ace-4d07-8060-fbce92868dee', '040448d1-a48a-46a2-b902-738630eb3dc0', '54557689-02de-44ef-93a0-b1623fd0e2d8', '1682e120-dca1-4fea-b344-e2f8dd12ebd9', '42f444f1-0899-4c61-8700-4deff117fbb9', 'f1e6b7cd-e1fc-44ab-8b7e-f3cfde127193', 'dd45369c-fe82-4a81-b177-248cecec6fd8', '9bee7300-775f-4cb7-b181-d4efa024c4ca', 'ba78005e-a0b7-498b-8688-dd3529e9780c', '5550b7f7-8d2b-4a86-89d7-d842c94f365a', '5249fd86-918d-4e0f-8093-5a7cd3613f89', '9f221a35-eb8a-411d-8767-3686dbd7881d'] },
  { id: 'bedrock', name: 'Amazon Bedrock', provider: 'AWS', category: 'api', statusUrl: 'https://health.aws.amazon.com/health/status', apiUrl: null,
    // #677 — AWS Health public events JSON (all regions in one fetch, real start+end timestamps)
    // replaces the per-region RSS that floored resolved durations to 1m + double-counted incidents.
    awsHealthApi: { url: 'https://health.aws.amazon.com/public/events', service: 'BEDROCK' } },
  { id: 'azureopenai', name: 'Azure OpenAI', provider: 'Microsoft', category: 'api', statusUrl: 'https://azure.status.microsoft/en-us/status', apiUrl: null, azureRssUrl: 'https://rssfeed.azure.status.microsoft/en-us/status/feed/', incidentKeywords: ['Azure OpenAI'] },
  // displayAllComponents (#606): per-model statuspage — show every model/surface except Docs/Website
  // (dynamic, so new/retired models need no config edit). The flat API omits the official Endpoints
  // group, so its two stable members are mapped explicitly; ungrouped components fold into Models.
  // #1518 — rosterAuditFixedScope: uptime reads the one `embeddings` anchor id forever; the per-model
  // catalog `displayAllComponents` renders is structurally unbounded (32 components live 2026-09-27),
  // so an exclude LIST here would need a new entry every time a model ships.
  { id: 'cohere', name: 'Cohere', provider: 'Cohere', category: 'api', statusUrl: 'https://status.cohere.com', apiUrl: 'https://status.cohere.com/api/v2/summary.json', incidentIoBaseUrl: 'https://status.cohere.com/incidents', incidentIoComponentId: '01HQ6CA39NZ5X3PRFPN71Q89TE', componentsUrl: 'https://status.cohere.com/api/v2/components.json', displayAllComponents: true, componentDenylist: ['Docs', 'Website'], componentSurfaces: ['Coral', 'Infrastructure', 'Playground'], componentGroups: { '01M1ETCNNYXYNTJY9J6RMJYKWB': 'Endpoints', '01HQ6CA39NZ5X3PRFPN71Q89TE': 'Endpoints' }, componentGroupsInline: true, rosterAuditFixedScope: true },
  // #1518 — rosterAuditFixedScope: same shape as cohere above — uptime reads the `API` anchor id
  // forever, the per-model catalog is unbounded (20 components live 2026-09-27, all older than 30 days
  // already, including a `Website` id that is not a model at all).
  { id: 'groq', name: 'GroqCloud', provider: 'Groq', category: 'api', statusUrl: 'https://groqstatus.com', apiUrl: 'https://groqstatus.com/api/v2/summary.json', incidentIoBaseUrl: 'https://groqstatus.com/incidents', incidentIoComponentId: '01K053E2FAKWKEYHXEV7WAHJBM', displayAllComponents: true, componentDenylist: ['Docs', 'Website'], componentSurfaces: ['API'], rosterAuditFixedScope: true },
  // #1821/#1829 — Playground sits in the page's `Website` section with the marketing site, so the
  // section denial covers it; a playground is Reference (#1821), and this path shows no reference rows.
  { id: 'together', name: 'Together AI', provider: 'Together', category: 'api', statusUrl: 'https://status.together.ai', apiUrl: null, rssFeedUrl: 'https://status.together.ai/feed', betterStackUrl: 'https://status.together.ai', flapSuppression: true, componentDenylist: ['Website'] },
  // #1198 — migrated off BetterStack (dead: /index.json and /feed both 404) onto the incident.io
  // Statuspage-compat API, same shape as cohere/groq above. Fireworks sets no `statusComponent`/
  // `statusComponentId`/`statusComponentIds`, so `resolveSvcStatus` returns at its FIRST branch (the
  // page's overall indicator) — same as cohere/groq/together, which are in the identical bucket. The
  // badge is therefore NOT a dynamic worst-of; only `displayAllComponents`' BREAKDOWN is dynamic (every
  // page component minus componentDenylist, via `resolveSvcComponents`) — chosen because a hand-
  // maintained breakdown id list would go stale the way cerebras' did pre-#992 (Fireworks' components are all
  // per-model and the roster churns).
  // #1709 — uptime is the worst-of every component the page lists (`uptimeOverPageComponents`), so a model
  // that ships or retires needs no edit here. `incidentIoComponentId` is only the anchor that selects the
  // incident.io uptime branch.
  // holdShortIncidents, NOT flapSuppression: live incident.io titles ("Service Degradation for one of
  // our models on Serverless", observed 2026-08-02) carry no "— down/recovered" suffix, so
  // `isFlapNotice`'s title regex never matches on this platform — flapSuppression would be silently
  // inert while real per-model blips (18 incidents/7d, 8-41min each, observed 2026-08-02) fire an unheld
  // Discord New+Resolved pair apiece. holdShortIncidents (the langfuse mechanism, #792)
  // holds on impact alone — real incident.io `impact` (not BetterStack's hardcoded null) still lets
  // `major`/`critical` through immediately, only non-major short blips get the ~9min hold.
  { id: 'fireworks', name: 'Fireworks AI', provider: 'Fireworks', category: 'api', statusUrl: 'https://status.fireworks.ai', apiUrl: 'https://status.fireworks.ai/api/v2/summary.json', incidentIoBaseUrl: 'https://status.fireworks.ai/incidents', incidentIoComponentId: '01KTM9PHXTQ0YX1ZM3TRVACTK8', uptimeOverPageComponents: true, componentsUrl: 'https://status.fireworks.ai/api/v2/components.json', displayAllComponents: true, holdShortIncidents: true },
  // Cerebras Inference (#391, #992) — Atlassian Statuspage, single-tenant, per-model. Its model lineup
  // churns (models added/retired), so instead of a hardcoded statusComponentIds allowlist (which went
  // stale — 2 dead ids + a missing new Gemma4-31B-Multimodal, #992) it runs DYNAMIC (displayAllComponents,
  // like cohere/groq): the breakdown lists every live component and the badge worst-ofs them (the #992
  // resolveSvcStatus dynamic branch), so a new/retired model needs no config edit.
  // #1679 — Developer Console is in componentDenylist and referenceComponentIds (a console is not a service, #1669), and uptime is
  // the worst-of the live models (`uptimeOverLiveComponents`), not the statusComponentId.
  // componentDenylist mirrors the cohere/groq convention — a future non-availability component
  // (Website/Docs) must not enter the dynamic worst-of badge or the breakdown.
  { id: 'cerebras', name: 'Cerebras Inference', provider: 'Cerebras', category: 'api', statusUrl: 'https://status.cerebras.ai', apiUrl: 'https://status.cerebras.ai/api/v2/summary.json', statusComponentId: '83h1cchw4vs4', displayAllComponents: true, uptimeOverLiveComponents: true, componentDenylist: ['Website', 'Docs', 'Developer Console'], referenceComponentIds: ['83h1cchw4vs4'] },
  // #623/#1177 → #1390 — status.perplexity.com moved from Instatus to incident.io. The page carries
  // its own migration notice: announced 2026-09-07, cut over by DNS on 2026-09-10 21:00 UTC — the very
  // cycle our `officialUptime` snapshot went null. The Instatus parser cannot read an incident.io page,
  // so the integration was dead: the page answered 200 in 0.7s — the FETCH succeeded and the PARSE failed.
  //
  // The old (pre-#1390) roster was API + Website + Computer; the #1390 migration's roster was
  // Website + App + Computer, flat, no groups, no descriptions — no `API` component, so #635's
  // `statusComponent: 'API'` primary had nothing left to point at. That costs nothing here, because
  // #1177 had ALREADY widened this card to every component it displays — incidents unscoped (this is a
  // SINGLE-OWNER page, so every notice on it is a Perplexity incident) and uptime worst-of over the
  // displayed set. The page-wide scope below carries that same decision across rather than making a new
  // one: statusComponentIds == displayComponentIds == the whole roster, so badge, uptime (#1006) and
  // impact calendar share one scope.
  //
  // **2026-09-18 (#1449): the page began serving a standalone `API` component** (id
  // `01M2R6E5FPASTEW3A3V8TSYHJ0`, added below to `statusComponentIds`/`displayComponentIds`) — detected
  // live via the #992 new-component alert. `statusComponent` (name-based) stays unset regardless; this
  // scope is id-based.
  //
  // `incidentIoComponentId` stays SINGLE while that scope is a list. It is what
  // `parseIncidentIoReportedUptime` reads for the provider-attributed disclosure, so the figure shown is
  // App's own. App is the primary: the page tagged its `Investigating API issue` (2026-08-13) onto App,
  // and the primary also drives the #135 component-miss alert.
  //
  // One behaviour this migration DOES change, worth knowing rather than discovering: the Instatus
  // branch never reached `filterByComponentStatus`, and the Atlassian/incident.io branch does. So an
  // ACTIVE incident whose components have all returned to operational is now dropped (perplexity sets
  // no `incidentExclude`, so `canIdBypass` is false and the #1104 id-keep route is off). That is the
  // same regime every other incident.io service here already runs under — not a perplexity-specific
  // concession.
  { id: 'perplexity', name: 'Perplexity', provider: 'Perplexity AI', category: 'api', statusUrl: 'https://status.perplexity.com', apiUrl: 'https://status.perplexity.com/api/v2/summary.json', incidentIoBaseUrl: 'https://status.perplexity.com/incidents', incidentIoComponentId: '01KZSFD424NN3EYBS78TMVWNEK', statusComponentId: '01KZSFD424NN3EYBS78TMVWNEK', statusComponentIds: ['01KZSFD424NN3EYBS78TMVWNEK', '01KZSFD424KQ6VQYV4R0KCA30P', '01M0TRMC3ED1PG4GRRXXMVNNZ6', '01M2R6E5FPASTEW3A3V8TSYHJ0'], displayComponentIds: ['01KZSFD424NN3EYBS78TMVWNEK', '01KZSFD424KQ6VQYV4R0KCA30P', '01M0TRMC3ED1PG4GRRXXMVNNZ6', '01M2R6E5FPASTEW3A3V8TSYHJ0'] },
  // status.deepseek.com (Flashduty, #507) blocks NON-BROWSER TLS fingerprints — a Worker fetch()
  // is reset at the TLS layer regardless of egress IP (verified 2026-06-12: a real Chromium from
  // the SAME IP succeeds where curl/fetch are reset, so it's a JA3/bot wall, NOT an IP block).
  // #618 — a scheduled GitHub Action browser-renders the page and POSTs the Flashduty feed to
  // /api/internal/deepseek-feed → KV. `flashdutyFeed` makes fetchService prefer that KV feed (fresh
  // → supersedes the mirror, clears the stale flag). The deepseek.statuspage.io Atlassian mirror
  // (#498) is the FALLBACK when the feed is missing/expired — it FROZE at 2026-05-08 (#591/#507),
  // returning 200 with stale data, so `incidentSourceStale` keeps it out of Score rankings then.
  // #1171 — flashdutyPrimaryComponentId updated to the V4-era API component pair (DeepSeek reorganized
  // its status page, retiring the single old "API 服务" component this used to point at — 01KR3NC9ET...
  // no longer appears in component_uptimes/component_impacts, so uptime silently went null). Worst-of
  // across both models, mirroring how a multi-component API surface is scored elsewhere.
  { id: 'deepseek', name: 'DeepSeek API', provider: 'DeepSeek', category: 'api', statusUrl: 'https://status.deepseek.com', apiUrl: 'https://deepseek.statuspage.io/api/v2/summary.json', statusComponentId: 'j4n367d9mh3x', incidentKeywords: ['api'], incidentSourceStale: true, flashdutyFeed: true, flashdutyPrimaryComponentId: ['01KY4MVS8BM3F9JSYWACGQVG7A', '01KY4MVS8BSBSVW6053QJ37RJE'] },
  // #989 — Kimi API (Moonshot AI's developer platform, platform.kimi.com). status.moonshot.cn is an
  // Atlassian Statuspage (`.cn` CNAMEs to AtlassianEdge, so a Worker fetch reaches it) shared with the
  // Kimi consumer app (`kimiapp`, below) and Kimi Code (#1690). #1731 — this card is the page's `SaaS`
  // group (Open API + Open Platform Portal): incidents by exact component name. #1821 — Open Platform Portal is the
  // console (login, API keys, workbench), a reference component; the badge is Open API alone.
  { id: 'kimi', name: 'Kimi API', provider: 'Moonshot AI', category: 'api', statusUrl: 'https://status.moonshot.cn', apiUrl: 'https://status.moonshot.cn/api/v2/summary.json', statusComponentId: '8psr5dfdld0s', incidentComponents: KIMI_API_COMPONENTS, referenceComponentIds: ['pjrph68g94yr'], titleMap: KIMI_TITLE_MAP, addedAt: '2026-07-18' },
  // #1403 — OpenRouter migrated its status page from OnlineOrNot to Datadog Status Page (the old
  // React-Router SSR payload is gone; a plain fetch now returns a ~600-byte client-rendered shell).
  // No `retainIncidentHistoryUntil` bridge here, unlike replicate (below): this page BACKFILLED its
  // history past the 30-day window (checked against AIWatch's own August record — both incidents
  // matched), so the migration erases nothing the Score window still reads. The OPPOSITE direction
  // is what this migration needs handled — the same outage arrives under a new `datadog:` id while
  // AIWatch's accumulator still holds it under the old one, and a resolved row is never phantom-pruned
  // (monthly-archive.ts). That is a one-off post-deploy `POST /api/admin/suppress`, not code.
  // Badge + uptime scope = the provider's own `API - Gateway` group. The page's other leaf, `Web &
  // Application Services` (2347916e-…), is openrouter.ai's site and dashboard, not an API endpoint:
  // unscoped it answered "yes" on /is-openrouter-down for a website outage while inference was
  // fine, and its 15h28m degradation on 2026-08-28 — a notice the provider ends with "Inference is
  // unaffected" — was the whole published uptime deficit before the scope. Same
  // treatment cohere/groq/together/cerebras give `Website` via componentDenylist and mistral gives
  // `le chat` + `console` via incidentExclude. #1698 — an incident tagged only to it is a
  // `referenceIncidents` entry (#1669). Naming the GROUP rather than its six members means a seventh
  // API component joins the scope on its own — there is no drift detector on this path to catch a
  // stale list (see `datadogComponentGroupId`).
  { id: 'openrouter', name: 'OpenRouter', provider: 'OpenRouter', category: 'api', statusUrl: 'https://status.openrouter.ai', apiUrl: null, datadogStatusUrl: 'https://status.openrouter.ai',
    datadogComponentGroupId: '62d944d3-1acb-471b-81a0-099b3da0164f', // API - Gateway
    referenceComponentIds: ['2347916e-1f82-448c-b07d-8cfbbad57322'] }, // #1698 — Web & Application Services
  // #2197 — Kilo AI Gateway, a hosted router on a page shared with Kilo's other products. The badge and uptime
  // are its one component. Incidents are title-or-component scoped, because the page has filed a gateway outage
  // with no component ("Kilo AI Gateway & API Degraded", 2026-09-17). Kilo Cloud Platform (app.kilo.ai) is the
  // account and usage console, so an incident tagged only to it is a reference incident (#1669).
  { id: 'kilogateway', name: 'Kilo AI Gateway', provider: 'Kilo', category: 'api', statusUrl: 'https://status.kilo.ai', apiUrl: 'https://status.kilo.ai/api/v2/summary.json', statusComponentId: 'kdk5t7ljzmm1', incidentKeywords: ['gateway'], referenceComponentIds: ['rkvq7kvz2zlh'], addedAt: '2026-12-16' },
  // Voice & Speech AI
  // The curated availability surfaces, as ONE list: the #606 breakdown card, the #379 worst-of badge
  // and the uptime scope all read it.
  // #685 — ElevenCreative (01M52EJT2ZR0TCK0EARKESJ8NW) carries Dubbing incidents
  // (a Voice-domain product within the ElevenCreative suite; no standalone Dubbing component exists). It
  // was previously omitted, so a Dubbing/ElevenCreative degradation flipped the badge while the
  // breakdown stayed all-operational — a visible contradiction. The row label is the page's own
  // component name, "All features" under the ElevenCreative group.
  { id: 'elevenlabs', name: 'ElevenLabs', provider: 'ElevenLabs', category: 'api', statusUrl: 'https://status.elevenlabs.io', apiUrl: 'https://status.elevenlabs.io/api/v2/summary.json', incidentIoGlobalPage: true, incidentIoProxy: true, incidentIoBaseUrl: 'https://status.elevenlabs.io/incidents', incidentIoComponentId: '01M52E23077QGJZHKBM2FBBPFM', incidentExclude: ['webpage'], statusComponentId: '01M52E23077QGJZHKBM2FBBPFM', statusComponentIds: ['01M52E23077QGJZHKBM2FBBPFM', '01M52E2F2T3TJB9ADTV9MXEQBF', '01M52E4R81RBEYD94QJACM67BQ', '01M52E62M8B3MCBHBPM40YK3SS', '01M52E6REJ3EKRW049FBMB41JC', '01M52E96AXD6XR10MMFMREWYFQ', '01M52EBPDWQ9E2DJR8DJ7YT767', '01M52EJT2ZR0TCK0EARKESJ8NW'],
    componentGroups: {
      '01M52E23077QGJZHKBM2FBBPFM': 'ElevenAPI', '01M52E2F2T3TJB9ADTV9MXEQBF': 'ElevenAPI', '01M52E4R81RBEYD94QJACM67BQ': 'ElevenAPI',
      '01M52E62M8B3MCBHBPM40YK3SS': 'ElevenAgents', '01M52E6REJ3EKRW049FBMB41JC': 'ElevenAgents', '01M52E96AXD6XR10MMFMREWYFQ': 'ElevenAgents', '01M52EBPDWQ9E2DJR8DJ7YT767': 'ElevenAgents',
      '01M52EJT2ZR0TCK0EARKESJ8NW': 'ElevenCreative',
    },
    // #1518 — the page components outside the scope above. Flag for re-review if any of these ever carries a
    // real incident.
    rosterAuditExclude: ['01M52EA7NHXRC1YGSRG47C2D57', '01M52EGBQ24XDEGJTJW1JZW9F3', '01M52EHH7PCX9F1P1YTMH1ZMDT'],
  },
  // displayComponentIds (#606): the per-surface children of each badge group (assemblyai + deepgram).
  // #1821 — consoles, playgrounds, dashboards and billing are Reference; assemblyai's AWS Cloud
  // group and deepgram's On-Premise group are not shown. deepgram's Management APIs is counted: it serves
  // `v1/auth/grant`, the temporary token client-side apps call the voice APIs with.
  // #692 — deepgram includes BOTH '...Voice Agent API' (r2z04fcdhhzb) AND its sibling 'Voice Agent
  // API: Downstream Providers' (7n3stjcbj4bx, a third-party dependency e.g. Gemini), kept adjacent.
  // Deepgram degrades only the Downstream component during a provider outage, so omitting it hid a
  // real degradation behind an operational base row — surfacing it makes the breakdown honest.
  { id: 'assemblyai', name: 'AssemblyAI', provider: 'AssemblyAI', category: 'api', statusUrl: 'https://status.assemblyai.com', apiUrl: 'https://status.assemblyai.com/api/v2/summary.json', statusComponentId: '50txf4qfk2kv', displayComponentIds: ['kygwc83t1rfg', '20vm7q71wjcn', 'psxcg5mfhznq', 'wf7qfdqlvv62', '6kk0sgv9xwt0', 'lw1c968zgtg6'], referenceComponentIds: ['rfh9swc12f9h', '12wrfd55ml3r', '74m51w396x54'] },
  { id: 'deepgram', name: 'Deepgram', provider: 'Deepgram', category: 'api', statusUrl: 'https://status.deepgram.com', apiUrl: 'https://status.deepgram.com/api/v2/summary.json', statusComponentId: 'cv8l6gg3cb9d', statusComponentIds: ['cv8l6gg3cb9d', 'vm1x1v101qtn'], displayComponentIds: ['m49xkwqkc4kh', 's6v5z4lsl658', '6854s60zwxgw', 'n25c7zcftj6w', 'r2z04fcdhhzb', '7n3stjcbj4bx', 'vsnk4gb1bb47', 'vm1x1v101qtn'], referenceComponentIds: ['cvbdk3fslx9v', 't80v4qz2jdsf'],
    rosterAuditExclude: ['vhv1mkf16jjw', 'cvbdk3fslx9v', 't80v4qz2jdsf', 'cv7wd8pvvqh4', 'l2n5q03f22t4', 'jgfq9ffjsfqk', 'y4btfh52r1qh', 'l4ch656gbn1k', 'dspsk5mtjzqt',
      // #2002 — the AU / EU / IN regional groups (added 2026-11-13) and their children: out of scope like Langfuse's
      // non-primary regions, so one region's outage does not turn the global card red.
      'h9vl9tdztvhy', 'vzywqf1842nh', 'fbk9dbyszcq7', 'zzf5vl6hc18c', 'gcdcfvkrksww', 'pt7xq5nh28cw', 'xzcth3z6ntnr', 'mhm180xwg1yh', 'vgr4wx93xm64', 'rdgmkhrrp8bl', 'yj914v8720kf', '9rr5yjkk8nfg', '9hx742slyr5m', 'mkzqm71d1glf', 'rpbvy9wml5n2', '67ptg896ck3y', 'tx6mbbk051hm', '06yq2x1nttt4', 'smz6tzfqz3f3', 'jzfh8qdcbzsf', 'gxbl4w7n0q3d'] },
  // Fish Audio (#1549) — TTS / voice cloning. Better Stack page (mirror helicone/luma); its per-model
  // resources sit in their own page section, which parseBetterStackComponents already groups.
  { id: 'fishaudio', name: 'Fish Audio', provider: 'Fish Audio', category: 'api', statusUrl: 'https://status.fish.audio', apiUrl: null, rssFeedUrl: 'https://status.fish.audio/feed', betterStackUrl: 'https://status.fish.audio', flapSuppression: true, componentDenylist: ['Website'], addedAt: '2026-09-30' }, // #802
  // Speechmatics (#1973) — speech-to-text. Counted: the Batch SaaS region leaves (EU1, EU2, US1, US2, AU),
  // Realtime SaaS US/EU/AU, and the Management Platform, which serves the temporary-key API clients call. Reference:
  // Portal (account screens). Excluded: Docs, and the on-prem Docker/Helm registry, appliance licensing and usage reporting.
  { id: 'speechmatics', name: 'Speechmatics', provider: 'Speechmatics', category: 'api', statusUrl: 'https://status.speechmatics.com', apiUrl: 'https://status.speechmatics.com/api/v2/summary.json', statusComponentId: '0xl0llrch7gp', statusComponentIds: ['0xl0llrch7gp', '522jbljg5r9x', '0htcxsthlztx', 'w9x6rlqxp72k', 'xm7gcqj0ydlp', '60dg26p5lbgx', 'nw5l21ppzds8', 'hzgmhwqq5w9m', 'gwpxr8wqn4ks'], referenceComponentIds: ['tp2rwd3tfqh5'],
    rosterAuditExclude: ['97t96hn8yhhh', 'qt6472p3hlz3', 'yj6jx8y7xlkk', 'hdcysbmzk9ys', 'tp2rwd3tfqh5', 'czxs20tbdw2h', 'bn0xvr6wk6ry', 'pcqv82k77r5v'], addedAt: '2026-11-12' }, // #802
  // Inference / Infrastructure
  // #1821/#1829 — Inference Endpoints UI is Reference: the provider's quick start has users "log in the
  // Inference Endpoints UI" to create and configure an endpoint. This path shows no reference rows, so it
  // is denied, like fal's Dashboard. AWS CDN and Google cloud CDN are Counted: the incidents tagged on
  // AWS CDN are failed and slow file downloads for users served from Singapore (2026-08-07, 2026-09-22).
  { id: 'huggingface', name: 'Hugging Face', provider: 'Hugging Face', category: 'api', statusUrl: 'https://status.huggingface.co', apiUrl: null, rssFeedUrl: 'https://status.huggingface.co/feed', betterStackUrl: 'https://status.huggingface.co', flapSuppression: true, componentDenylist: ['Website', 'Inference Endpoints UI'] },
  // #1384 — Replicate joined Cloudflare and the retired Statuspage v2 URL now 301s to HTML. The
  // Cloudflare v3 source exposes one Replicate component. It publishes no uptime data at all, so
  // `uptime30d` stays null. Incidents come from BOTH `active_incidents` and `recent_incidents`,
  // exactly attributed by component id: the second is not history import, it is the only place a
  // resolution appears, because an active entry carries no `resolved_at` and Cloudflare moves an
  // incident out of that list the moment it ends. The finite retention bridge preserves AIWatch's
  // pre-migration records while they still fall inside the rolling score window.
  { id: 'replicate', name: 'Replicate', provider: 'Replicate', category: 'api', statusUrl: 'https://www.cloudflarestatus.com/services?search=replicate', apiUrl: null, cloudflareStatusComponentIds: ['fvgfcmy66tdr'], retainIncidentHistoryUntil: '2026-10-11T00:00:00.000Z' },
  // fal.ai (#758) — generative-media inference platform (image/video/audio/3D, 600+ models incl.
  // FLUX/Kling/Hailuo). Peer of Replicate/Hugging Face. Instatus (Next.js) page:
  // `statusComponent: 'API'` selects the Instatus "API" group component for the official uptime%
  // (parseInstatusNextUptime), and `incidentKeywords: ['api']` (matched against componentNames, #623)
  // scopes the badge + incident list to API-affecting incidents — a Website/Dashboard-only incident is
  // dropped. Single-tenant page → no incidentExclude needed.
  // displayComponentIds (#761): the API group's Model API and Serverless API (#2244) + Official Models. #1821 — the Website group is fal's Dashboard
  // (fal.ai/dashboard/keys), an admin screen; not shown, as the Instatus path carries no reference
  // components. Official Models is shown, but uptime follows statusComponent 'API' alone.
  { id: 'fal', name: 'fal.ai', provider: 'fal', category: 'api', statusUrl: 'https://status.fal.ai', apiUrl: null, instatusUrl: 'https://status.fal.ai', incidentKeywords: ['api'], statusComponent: 'API', displayComponentIds: ['cmp1437hn01j2bv9drf8hek1u', 'cmp13tlgl03eq8r1zsqnwv9kn', 'clzu5ivf0385762icocgwepue4u'], componentGroups: { cmp1437hn01j2bv9drf8hek1u: 'API', cmp13tlgl03eq8r1zsqnwv9kn: 'API' }, componentGroupsInline: true, addedAt: '2026-06-24' }, // #802
  // #1821 — badge/uptime worst-of over Serverless Indexes + Pod Indexes (groups of regions), Index
  // Management, Inference and Assistant, the rows the breakdown shows. Console is Reference. The 22
  // region components are not listed — the Region card already covers per-region status.
  { id: 'pinecone', name: 'Pinecone', provider: 'Pinecone', category: 'api', statusUrl: 'https://status.pinecone.io', apiUrl: 'https://status.pinecone.io/api/v2/summary.json', statusComponentId: 'r7tngp2p3sjd', statusComponentIds: ['r7tngp2p3sjd', 'g7400gqyfhh9', 'hrgtfbcqygpc', '34h37xk5ltv1', 'pxr1b208pdh1'], displayComponentIds: ['g7400gqyfhh9', 'r7tngp2p3sjd', 'hrgtfbcqygpc', '34h37xk5ltv1', 'pxr1b208pdh1'], referenceComponentIds: ['jhky1rj0ps27'], rosterAuditExclude: ['jhky1rj0ps27'] },
  // turbopuffer (#857) — serverless vector-search DB; the Vector fallback sibling for Pinecone (un-blocks
  // the vector sub-tier, #601 → both un-excluded from EXCLUDE_FALLBACK, API_TIER 8). Single-tenant page,
  // no incidentKeywords needed. It serves a Statuspage-compatible summary.json but is an **incident.io**
  // page (ULID component ids, `component_uptimes`) — the same shape as langsmith below. Correcting the
  // original config: it was read as an Atlassian Statuspage, so neither statusComponentId (→ parseUptimeData,
  // Atlassian-only) nor incidentIoComponentId was set; `needsHtml` therefore never fetched the status HTML
  // and uptime30d stayed null, dropping the 40-pt uptime component (score 73/fair/medium instead of
  // 84/good/high). The page published uptime the whole time (display_uptime_mode 'chart_and_percentage'
  // as of 2026-07). Should it ever flip to 'chart_only' the values become "$undefined" and this degrades
  // to "No official uptime" — the honest state, not a misreading.
  // Uptime = worst-of across the API components: the per-region endpoints plus `embeddings` (native
  // embedding inside the write/query API, #2131). There is no group aggregate to read
  // (every component is ungrouped), so a single region would be an arbitrary pick that reports 100%
  // while another region is down; worst-of matches the statusComponentIds badge convention (#379).
  // `Dashboard` (01K0Q5QSJV9KAZMEMMQ0NCHD9E) is deliberately EXCLUDED because it is not an API surface,
  // so it cannot drag the worst-of down. A new API component must be added here;
  // `computeIncidentIoUptime` warns when a configured id no longer resolves (ULID rotation), and
  // turbopuffer-config.test.ts pins the roster by value.
  // The badge still rides the overall page indicator (status-determination step 4), so no
  // statusComponentId. #1673 — the breakdown (`displayComponentIds`) lists every API component in page order,
  // Dashboard excluded; it moves no badge, Score or uptime. Score keeps its
  // probe (api.turbopuffer.com → {"status":"🐡"}) and the #802 coverage gate still holds it out of the
  // ranking until 30d of coverage accrue, independent of this uptime fix.
  // #1518 — `Dashboard` (01K0Q5QSJV9KAZMEMMQ0NCHD9E), excluded from the uptime scope above for not being
  // an API surface (turbopuffer has no badge scope at all — see the paragraph above), needs the matching
  // roster-audit exclusion too — without it the audit reports it as aged-in-out-of-scope, the exact
  // false positive an exclude list exists to prevent.
  { id: 'turbopuffer', name: 'turbopuffer', provider: 'turbopuffer', category: 'api', statusUrl: 'https://status.turbopuffer.com', apiUrl: 'https://status.turbopuffer.com/api/v2/summary.json', incidentIoComponentId: ['01KMGBMBN2JWWWC92RADN719MQ', '01K0Q28Y8010Y0QES8NQ9TSA0N', '01K0Q28Y8002ZDVXC1HEM8WBRA', '01KMGBMBN2VKMTFD9T6WBBY1DQ', '01KMGBMBN2JJYP251E9JA8WB1H', '01K0Q28Y80F4SGGMEYYG7G9GWZ', '01K0Q28Y80DA6WT9WN08K0N96C', '01K0Q28Y801TPC8YT7PS1CXVMR', '01KMGBMBN21AW19JHKPFJJJFN1', '01K0Q28Y80TDVJ2HYNEJ99W98G', '01K0Q28Y80K7Y1SSEX7Z2NYXNK', '01K0Q28Y80NZ19ARGHR79HTKZJ', '01K0Q1X4P70458SR04MTQ2CA7F', '01K0Q28Y80TXNQD9N86J2EXSRT', '01K0Q28Y80N7CW8FF73CEVK0YD', '01M1EB2MF3HY0FGY4G4XKG6NWD', '01M1ENXV57AJASWNHCRYDGS5N8', '01M1ENXV5779G7VTW967EJHE5H', '01M1ENXV572CR9QK3M3RB2236R', '01M4H3T50F41JZN21BTJ5746QM', '01M970Z7HQRJ1V1FHMPGX8AM0F'], addedAt: '2026-07-01', rosterAuditExclude: ['01K0Q5QSJV9KAZMEMMQ0NCHD9E'], referenceComponentIds: ['01K0Q5QSJV9KAZMEMMQ0NCHD9E'], displayComponentIds: ['01KMGBMBN21AW19JHKPFJJJFN1', '01K0Q28Y80TDVJ2HYNEJ99W98G', '01K0Q28Y80K7Y1SSEX7Z2NYXNK', '01K0Q28Y80NZ19ARGHR79HTKZJ', '01K0Q1X4P70458SR04MTQ2CA7F', '01K0Q28Y80TXNQD9N86J2EXSRT', '01K0Q28Y80N7CW8FF73CEVK0YD', '01M4H3T50F41JZN21BTJ5746QM', '01K0Q28Y8010Y0QES8NQ9TSA0N', '01K0Q28Y8002ZDVXC1HEM8WBRA', '01KMGBMBN2VKMTFD9T6WBBY1DQ', '01K0Q28Y80F4SGGMEYYG7G9GWZ', '01K0Q28Y80DA6WT9WN08K0N96C', '01K0Q28Y801TPC8YT7PS1CXVMR', '01KMGBMBN2JWWWC92RADN719MQ', '01KMGBMBN2JJYP251E9JA8WB1H', '01M1EB2MF3HY0FGY4G4XKG6NWD', '01M1ENXV57AJASWNHCRYDGS5N8', '01M1ENXV5779G7VTW967EJHE5H', '01M1ENXV572CR9QK3M3RB2236R', '01M970Z7HQRJ1V1FHMPGX8AM0F'] }, // #802 / #857
  { id: 'stability', name: 'Stability AI', provider: 'Stability AI', category: 'api', statusUrl: 'https://status.stability.ai', apiUrl: 'https://status.stability.ai/api/v2/summary.json', incidentIoBaseUrl: 'https://status.stability.ai/incidents', incidentIoComponentId: '01JW9J39X55NDFZTZT3K5NYR48' },
  // Black Forest Labs / FLUX (#756) — image-generation sibling for Stability AI (un-blocks the image
  // fallback sub-tier, #601). Single-tenant Atlassian Statuspage (no incidentKeywords needed). Badge
  // worst-of (#379): the developer-facing API surface + the "Image Generation Services" group (rolls
  // up every FLUX model tier), so a single model-tier blip doesn't flip the badge unless API or the
  // whole image group degrades. #1741 — also the "Video Generation Services" group (FLUX 3 video, served
  // by the same api.bfl.ai) and the regional API EU / API US hosts, all three added to the page 2026-09-28,
  // and Finetuning (finetuned FLUX 1.1 [pro] image generation, /v1/flux-pro-1.1-ultra-finetuned).
  // Per-component breakdown (#606): displayAllComponents per-model page. The page publishes its own
  // groups (Image / Video Generation Services), so the breakdown follows them and the page order (#1525).
  // #1518 — rosterAuditFixedScope: the per-model FLUX catalog `displayAllComponents` renders is
  // structurally unbounded (14 components live 2026-09-27), same shape as cohere/groq. Since #1741 it
  // silences only group members, so a new top-level component or group still reports.
  { id: 'bfl', name: 'Black Forest Labs (FLUX)', provider: 'Black Forest Labs', category: 'api', statusUrl: 'https://status.bfl.ml', apiUrl: 'https://status.bfl.ml/api/v2/summary.json', statusComponentId: 'ws9rrzk6n2j7', statusComponentIds: ['ws9rrzk6n2j7', 'm991l9z7y6jj', 'x16d9nh49hch', 'cw5sckn8002d', 'wb9xb021290k', '8jg9v8zhstys'], displayAllComponents: true, componentGroupsInline: true, addedAt: '2026-06-24', rosterAuditFixedScope: true }, // #802
  // #2239 — read from MongoDB's status page. `incidentKeywords`, not `incidentComponents`: MongoDB files some
  // Voyage incidents with no component (5h65j8n6hzvq). The bridge keeps the old page's December records.
  { id: 'voyageai', name: 'Voyage AI', provider: 'Voyage AI', category: 'api', statusUrl: 'https://status.mongodb.com', apiUrl: 'https://status.mongodb.com/api/v2/summary.json', statusComponentId: 'qm4sbrwb7nys', incidentKeywords: ['voyage'], retainIncidentHistoryUntil: '2027-01-28T00:00:00.000Z', uptimeKnownAbsent: true },
  // Jina AI (#880) — embeddings + reranking, Voyage's sibling in the Embeddings fallback tier (9). The badge,
  // uptime and incident list cover every model component on the page; `fallbackComponents` limits the
  // RECOMMENDATION to the text-embedding + reranker models that substitute for Voyage, so a code-embeddings,
  // CLIP, VLM or Reader/Search (r.jina.ai, s.jina.ai) outage shows as an outage but recommends nothing.
  // rosterAuditExclude = the page's 3 group headers. Every incident on the page (50 read 2026-10-11) is
  // machine-emitted from a P99-latency monitor, all `minor`, mostly 5m — hence holdShortIncidents.
  { id: 'jina', name: 'Jina AI', provider: 'Jina AI', category: 'api', statusUrl: 'https://status.jina.ai', apiUrl: 'https://status.jina.ai/api/v2/summary.json', statusComponentId: 'fc5zn3rkh5bd', statusComponentIds: ['fc5zn3rkh5bd', 'v6lh7spvvvf5', '7b9xrr2ksh44', '67hcttb83zzv', 'skb1snhyjd6h', 'phbgjfg719q6', 'd52c7tz1hnpd', 'b2tt4jb1x7pz', 'd7nnpf4sr394', 'dwcjc0rgg6hn', 'cm0h2r8mw593', '3f6qdtwq4yv6', 'lbtxhdqvr205', 'yxvtk6kpvycp', '895s37lq7d5q'], fallbackComponents: ['jina-embeddings-v4', 'jina-embeddings-v3', 'jina-embeddings-v5-text-small', 'jina-embeddings-v5-text-nano', 'Rest Embeddings', 'jina-reranker-v2-base-multilingual', 'jina-reranker-v3', 'jina-reranker-m0', 'Rest Rerankers'], displayAllComponents: true, holdShortIncidents: true, autoMonitorTitles: [/^(?:Degraded performance|Partial outage|Service outage):\s*\S+$/i], rosterAuditExclude: ['6d9w2f73tz7v', 'hq1bx2j16lhs', 'ftwn2h2xvr77'], addedAt: '2026-10-11' }, // #802
  // #1821/#1829 — Dashboard ("Dashboard functionality on modal.com", its own `Web services` section) is
  // Reference: Modal's docs list running Apps on the apps page and stop them "via the web UI". This path
  // shows no reference rows, so it is denied, like fal's Dashboard.
  { id: 'modal', name: 'Modal', provider: 'Modal', category: 'api', statusUrl: 'https://status.modal.com', apiUrl: null, rssFeedUrl: 'https://status.modal.com/feed', betterStackUrl: 'https://status.modal.com', flapSuppression: true, componentDenylist: ['Website', 'Dashboard'] },
  // Twelve Labs (#839) — video understanding / multimodal AI platform (search, embed, analyze over
  // video via Marengo & Pegasus foundation models). Atlassian Statuspage (page 5j9dmpdjtybc) →
  // statuspage.ts covers it, no new parser. Single-owner page → no incidentKeywords needed.
  // Category inference (not video-gen: Twelve Labs is search/embed/analyze, not generation).
  // EXCLUDE_FALLBACK: no API_TIER; video understanding has no clean substitute.
  // displayComponentIds (#606): the individual API surfaces (Search/Embed/Analyze/Index/Video list)
  // under the APIs group, plus the 7 Knowledge Store / Responses APIs of the separate Jockey group
  // (created 2026-10-14; the group header is not listed), read from the live summary.json 2026-10-15.
  // componentGroups mirror the page's own APIs and Jockey groups. #1821 — badge/uptime worst-of over
  // both groups; Platform's Playground and Dashboard are Reference.
  // Embed API - Marengo3.5 Sync/Async added
  // 2026-08-31 (new-component alert); '2k0gnkk2kjmz' dropped in the
  // same pass — no longer present on the page (was silently logging a breakdown-drift warning).
  // #983 — Twelve Labs' Statuspage auto-monitor opens a BRAND-NEW incident per component blip,
  // and Statuspage stamps `impact: 'major'` on it whenever the affected
  // sub-component reads `major_outage`. On 2026-07-09 that produced four 5–16m incidents with
  // identical titles + identical machine-emitted timeline text. `autoMonitorTitles` tags them so the
  // alert path may hold/dedup them (impact is component-derived, not editorial) and the UI groups
  // them into one ×N row; `flapSuppression` then dedups a repeat within the 60-min window (#283).
  // The provider's REAL, human-written incidents use distinct titles ("Search API failure", "API
  // server failure") and never match this anchored pattern.
  { id: 'twelvelabs', name: 'Twelve Labs', provider: 'Twelve Labs', category: 'api', statusUrl: 'https://status.twelvelabs.io', apiUrl: 'https://status.twelvelabs.io/api/v2/summary.json', statusComponentId: 'mvv53x91b74m', statusComponentIds: ['mvv53x91b74m', '28vf3d4r3tjg'], referenceComponentIds: ['29c68cnyd14l', '20930d4nz774'], rosterAuditExclude: ['blny8xq0yq7p', '29c68cnyd14l', '20930d4nz774'], displayComponentIds: ['mrclkkqtj01j', '2zsl201s8df5', 'jnvb5r3v74q1', '751304vy1s9x', 'hr353rqqmwmk', 'yklrkrhkd1by', '3t1cjx55dyrf', 'j21c5rdfj8kf', '91lzwtn6071h', 'p1hx7t867896', '3ng4ddpvmv3r', '12vp1vm9smc2', 'qkmbnw1n5mgh', 'j86pqszy5w90', '27kd6568skjp', '3pksbw640gn9', 'rgbmm56z696d', 'sjbv0n38bs7n', 'cns848tdzn22', 'jzy4m39608m3'], componentGroups: { 'mrclkkqtj01j': 'APIs', '2zsl201s8df5': 'APIs', 'jnvb5r3v74q1': 'APIs', '751304vy1s9x': 'APIs', 'hr353rqqmwmk': 'APIs', 'yklrkrhkd1by': 'APIs', '3t1cjx55dyrf': 'APIs', 'j21c5rdfj8kf': 'APIs', '91lzwtn6071h': 'APIs', 'p1hx7t867896': 'APIs', '3ng4ddpvmv3r': 'APIs', '12vp1vm9smc2': 'APIs', 'qkmbnw1n5mgh': 'APIs', 'j86pqszy5w90': 'Jockey', '27kd6568skjp': 'Jockey', '3pksbw640gn9': 'Jockey', 'rgbmm56z696d': 'Jockey', 'sjbv0n38bs7n': 'Jockey', 'cns848tdzn22': 'Jockey', 'jzy4m39608m3': 'Jockey' }, autoMonitorTitles: [/^Some (?:Jockey )?API features are experiencing issues\.?$/i], flapSuppression: true, addedAt: '2026-07-02' },
  // Lyceum (#1979) — inference provider on an Instatus (Next.js) page; its own `status.lyceum.technology` is a front
  // end that reads that page, so `statusUrl` stays on the page whose HTML carries the components and uptime. Counted:
  // the two API surfaces. Model Inference is not: it is Lyceum's own test requests across tracked models, and
  // status.lyceum.technology leaves it out of its service list (2026-12-24).
  // Dashboard, Website and Docs are not either (the Instatus path carries no reference components).
  // `statusComponent` is only the fallback for a cycle where no displayComponentIds resolves.
  { id: 'lyceum', name: 'Lyceum', provider: 'Lyceum', category: 'api', statusUrl: 'https://lyceum-status.instatus.com', apiUrl: null, instatusUrl: 'https://lyceum-status.instatus.com', incidentComponents: ['Serverless Inference API', 'API Gateway'], statusComponent: 'Serverless Inference API', displayComponentIds: ['cmrjn3yjw02pv1bo2ap0pac7p', 'cmrjfshxl01bv0ko2mmt64j4e'], uptimeOverDisplayComponents: true, addedAt: '2026-12-28' },
  // #392 — Tavily (search). incident.io behind a summary.json shim. Counted: API Service + MCP (#1821 Q3:
  // the hosted MCP server is called by users). Excluded, and so in `rosterAuditExclude`: Tavily Website.
  { id: 'tavily', name: 'Tavily', provider: 'Tavily', category: 'api', statusUrl: 'https://status.tavily.com', apiUrl: 'https://status.tavily.com/api/v2/summary.json', incidentIoBaseUrl: 'https://status.tavily.com/incidents', incidentIoComponentId: ['01K0PS9C0NX33MC3S68V3G6E6M', '01K4F2RMPZ41ZM1WAQJV9KP4TC'], statusComponentId: '01K0PS9C0NX33MC3S68V3G6E6M', statusComponentIds: ['01K0PS9C0NX33MC3S68V3G6E6M', '01K4F2RMPZ41ZM1WAQJV9KP4TC'], incidentComponents: ['Tavily API Service', 'Tavily MCP'], rosterAuditExclude: ['01K7XTQ5XX8J7G4X4JTCM2RED3'], addedAt: '2026-12-08' },
  // #2143 — Firecrawl (search). Better Stack; the denylist matches the resource's public_name, and
  // `firecrawl.dev` is the resource the page labels "Website".
  { id: 'firecrawl', name: 'Firecrawl', provider: 'Firecrawl', category: 'api', statusUrl: 'https://status.firecrawl.dev', apiUrl: null, rssFeedUrl: 'https://status.firecrawl.dev/feed', betterStackUrl: 'https://status.firecrawl.dev', componentDenylist: ['firecrawl.dev'], addedAt: '2026-12-08' },
  // LangSmith (#561) — LangChain's hosted observability/eval platform on an incident.io page. Since #1066
  // that page is a "global"/multi-region page whose Atlassian v2 compat API returns `components: []`, so
  // it is NO LONGER covered by statuspage.ts directly — `incidentIoGlobalPage` routes it through
  // parseIncidentIoGlobalPage (see the #1066 note below). Multi-component worst-of (#379): badge
  // tracks every component except Billing, which is Reference (#1821). Single-tenant (dedicated) page → no
  // incidentKeywords needed. is-down slug is 'langchain' (see slug-map.ts / rss.ts).
  // The API component's published `component_uptimes` figure is surfaced as `uptimeReported` — NOT the
  // statuspage uptime-showcase (incident.io pages don't emit it). The API surface is the developer-facing one and tracks
  // the real incident activity; Run Ingestion reads ~100% despite the incidents, so it would understate.
  // `displayComponentIds` lists the counted components in the official page's order.
  // #1066 — LangSmith migrated to an incident.io "global"/multi-region page: status.smith.langchain.com
  // now 301s to global.status.smith.langchain.com/gcp-us, whose Atlassian v2 compat API returns
  // `components: []`. `incidentIoGlobalPage` routes it through parseIncidentIoGlobalPage, which rebuilds
  // the summary.json shape from the page-root RSC. Component ids ALL rotated (01JT46QKH7… → 01KX6FV0RR…);
  // incidentIoComponentId is still the API
  // component (whose published `component_uptimes` figure — a rolling window, not consumed by the Score —
  // becomes uptimeReported). New components' data_available_since is 2026-07-10, so uptime reports a <30-day
  // window until the migration clock catches up (#1006 uptimeWindowDays).
  { id: 'langsmith', name: 'LangChain (LangSmith)', provider: 'LangChain', category: 'api', statusUrl: 'https://global.status.smith.langchain.com/gcp-us', apiUrl: 'https://global.status.smith.langchain.com/gcp-us/api/v2/summary.json', incidentIoGlobalPage: true, statusComponentId: '01KX6FV0RR5XXJ0SM3NXZRKMBY', statusComponentIds: ['01KX6FV0RR5XXJ0SM3NXZRKMBY', '01KX6FV0RRSSTKC5V2GPAMCEQR', '01KX6FV0RRKA56PXCRWEHJTMXM', '01KX6FV0RR46HM5EVSKG4BVY01', '01KX6FV0RRY9DS9G7ZGB46MQQ2', '01KX6FV0RRSDVTKHP03BBR1799', '01KX6FV0RRHHPK0Y474ESRYV0X', '01KX6FV0RR6F81Q8VM6KMACNXQ', '01KX6FV0RR0E7AJPG60HR2ZTT9', '01M26K8BYHD6NJP0PMEPB8S0RV'], displayComponentIds: ['01KX6FV0RRKA56PXCRWEHJTMXM', '01KX6FV0RRSSTKC5V2GPAMCEQR', '01KX6FV0RR5XXJ0SM3NXZRKMBY', '01KX6FV0RR46HM5EVSKG4BVY01', '01KX6FV0RRY9DS9G7ZGB46MQQ2', '01KX6FV0RRSDVTKHP03BBR1799', '01KX6FV0RRHHPK0Y474ESRYV0X', '01KX6FV0RR6F81Q8VM6KMACNXQ', '01KX6FV0RR0E7AJPG60HR2ZTT9', '01M26K8BYHD6NJP0PMEPB8S0RV'], incidentIoBaseUrl: 'https://global.status.smith.langchain.com/gcp-us/incidents', incidentIoComponentId: '01KX6FV0RRSSTKC5V2GPAMCEQR', addedAt: '2026-06-11',
    // #1821 — Billing, the one admin component.
    rosterAuditExclude: ['01KX6FV0RR5Q12SE5Q6SH2RF8E'], referenceComponentIds: ['01KX6FV0RR5Q12SE5Q6SH2RF8E'],
  }, // #802
  // #601 — LLM observability siblings for LangSmith (un-blocks the observability fallback sub-tier).
  // Helicone: Better Stack (mirror together/luma — official uptime + RSS). Langfuse: incident.io
  // (mirror langsmith — summary.json + incidents). Both data-rich (verified uptime / incident history).
  // Langfuse note: its status page region-duplicates the core components (Ingestion/Public/Prompts API
  // appear once per region). The badge worst-of (`statusComponentIds`) deliberately scopes to the
  // PRIMARY region's Ingestion/Public/Prompts — a single-region incident in a non-primary region won't
  // escalate the live badge, but it STILL surfaces in the incident list/calendar (incidentIoBaseUrl is
  // not component-scoped). Acceptable: a real Langfuse outage hits the primary region; widen the ID set
  // here if cross-region badge escalation is later wanted.
  // #1821/#1829 — US/EU web app are Counted: Helicone is an observability product its users read in the
  // web app ("you'll see your request appear in the Requests tab", quick start).
  { id: 'helicone', name: 'Helicone', provider: 'Helicone', category: 'api', statusUrl: 'https://status.helicone.ai', apiUrl: null, rssFeedUrl: 'https://status.helicone.ai/feed', betterStackUrl: 'https://status.helicone.ai', flapSuppression: true, componentDenylist: ['Website'], addedAt: '2026-06-23' }, // #802
  { id: 'langfuse', name: 'Langfuse', provider: 'Langfuse', category: 'api', statusUrl: 'https://status.langfuse.com', apiUrl: 'https://status.langfuse.com/api/v2/summary.json', statusComponentId: '01KS5BHY7AKJD8YEM4MFYMB35Z', statusComponentIds: ['01KS5BHY7AKJD8YEM4MFYMB35Z', '01KS5BHY7AX99XYA7AS7AAP7QG', '01KS5BHY7AH52EZHZQ9TYD53TY'], incidentIoBaseUrl: 'https://status.langfuse.com/incidents', incidentIoComponentId: '01KS5BHY7AKJD8YEM4MFYMB35Z', holdShortIncidents: true, addedAt: '2026-06-23',
    // #1518 — the OTHER 3 regions' copies of Ingestion/Public/Prompts (the paragraph above already
    // explains why only the primary region is in scope), all 4 regions' copies of LLM-as-a-judge (never
    // in badge scope, in any region — a 4th component type the paragraph above doesn't name), and all 4
    // UI ids (not an API surface, judgement call). 9 + 4 + 4 = all 17 non-scope ids the live page
    // carries 2026-09-27 — a finite region set, unlike cohere/groq/bfl's structurally unbounded
    // per-model catalogs (`rosterAuditFixedScope`, not a list, below).
    rosterAuditExclude: ['01KS5BHY7AQZN74BX0TEMTS3XE', '01KS5BHY7ASC5JG762X54T67QX', '01KS5BHY7ATZPQZ0XPQXAPJ2BB', '01KS5BHY7A3HJRB2KE5VGHJEB9', '01KS5BHY7APM6XA5BM745H8VTZ', '01KS5BHY7ABBY77WFSX35Z0RNS', '01KS5BHY7AG4M66PCKP697F34T', '01KS5BHY7AJXF5S0FRDP3J40MB', '01KS5BHY7APSF7Y2EXDQWC457N', '01KS5BHY7AFATEYY04ANXFR09S', '01KS5BHY7AQ6B4BBSK82X8SSHD', '01KS5BHY7ACRPCZ3002ZQV5AHA', '01KS5BHY7AAE6HZM0QWSW8HM9Y', '01KS5BHY7ACB1GMB7XCXGAA8JV', '01KS5BHY7AZDZNQBHMN2PVNCM9', '01KS5BHY7A7RPSR4SH63ZEFKTM', '01KS5BHY7AX8DPJCHRWE8ASF2C'],
  }, // #802
  // Runway (#393) — hosted generative-video AI (Gen-4 / Act-Two), AIWatch's first video provider. Native
  // Atlassian Statuspage (page s9lfdrzmhryw) → statuspage.ts covers it, no new parser. Multi-component
  // worst-of (#379): badge tracks the three availability surfaces (Public API + App + Backend); Billing +
  // Support are excluded so non-availability blips don't flip the badge. Single-tenant page → no
  // incidentKeywords. Probed since #678 (api.runwayml.com/v1/tasks → 401, auth not needed for RTT).
  // is-down slug == id ('runway'), so no slug override.
  // Lumped under `inference` for now (avoid a single-member video category until Luma/Pika are added).
  // #1518 — Billing and Support are the other 2 of the page's 5 components: non-availability business
  // surfaces, matching the FedRAMP/Ads precedent above.
  { id: 'runway', name: 'Runway', provider: 'Runway', category: 'api', statusUrl: 'https://status.runwayml.com', apiUrl: 'https://status.runwayml.com/api/v2/summary.json', statusComponentId: 'w3jcq3dwljp4', statusComponentIds: ['w3jcq3dwljp4', '2fr8tksxj5ns', 'hl94rh0mg6xt'], addedAt: '2026-06-11', rosterAuditExclude: ['pxc5jjl6wty0', 'f8yl6htsys9v'] }, // #802
  // Luma / Dream Machine (#602, #601 Phase 1) — generative-video AI (Dream Machine, Ray, UNI-1), added
  // as a Runway sibling. Better Stack status page (status.lumalabs.ai) → betterstack.ts parser via
  // rssFeedUrl (incidents) + betterStackUrl /index.json (status + uptime). flapSuppression: true — the
  // page auto-emits "X went down/recovered/degraded" model blips (#283/#597). Video-native, so no
  // component scoping needed. is-down slug == id ('luma'). Probed since #678 (dream-machine/v1/generations → 403).
  { id: 'luma', name: 'Luma (Dream Machine)', provider: 'Luma', category: 'api', statusUrl: 'https://status.lumalabs.ai', apiUrl: null, rssFeedUrl: 'https://status.lumalabs.ai/feed', betterStackUrl: 'https://status.lumalabs.ai', flapSuppression: true, componentDenylist: ['Website'], addedAt: '2026-06-12' }, // #802
  // AI Apps
  // Badge/uptime worst-of over claude.ai + Claude Cowork (bpp5gb3hpjcl): Cowork is a mode of the Claude
  // desktop app this card already covers via 'claude desktop'. 'cowork' keeps a Cowork-only incident
  // visible on the card whose badge it now moves (the #379 trade-off noted on claudecode).
  // rosterAuditExclude: API, Code (sibling cards), Console (a `claude` reference component, #1669), Government and the
  // Claude on Cloud Platforms group + its AWS/Foundry/Google Cloud channels (out of scope, #2156).
  { id: 'claudeai', name: 'claude.ai', provider: 'Anthropic', category: 'app', statusUrl: 'https://status.claude.com', apiUrl: 'https://status.claude.com/api/v2/summary.json', incidentKeywords: ['claude.ai', 'across surfaces', 'claude desktop', 'cowork'], statusComponent: 'claude.ai', statusComponentId: 'rwppv331jlwc', statusComponentIds: ['rwppv331jlwc', 'bpp5gb3hpjcl'], rosterAuditExclude: ['0qbwn08sd68x', 'k8w3r06qmzrp', 'yyzkbfz2thpt', '0scnb50nvy53', '60k546tlxqz7', 'w14q5j51spbm', '69zh8pryjjgp', 'csth13wtqbd6'] },
  // #1006 — uptime is now COMPUTED from the impact records of the ChatGPT badge scope (the full
  // `statusComponentIds` worst-of, matching the badge), over a common 30 days, instead of copying the
  // page's published ChatGPT-group aggregate (#367). That aggregate is
  // not a 30-day figure and OpenAI's page excludes degraded/partial states from it, so it was never
  // comparable with any other service's number. `incidentIoGroupId` survives with a NEW job: it is the
  // figure the page actually DISPLAYS for this service, so `uptimeReported` reads it and the detail page
  // can show the provider's own number beside ours. Conversations carries the real incident activity.
  // displayComponentIds (#606 Cat B): the official "ChatGPT" group on status.openai.com.
  // Display-only; disjoint from openai/codex. Agent belongs to ChatGPT per the official grouping
  // (not the API group, despite the name). Login here is the ChatGPT Login (the APIs group has a
  // separate API-Login id).
  // #1008: "Codex in ChatGPT Desktop" (01KMKFAMWKQ81YWSE1Z18R6VHR) is officially a ChatGPT-group
  //   component (Codex surfaced inside the ChatGPT desktop app), so it belongs here — NOT under
  //   codex, where it used to be mis-attributed and let a ChatGPT-only incident flip the Codex badge to degraded.
  // #1175 — componentsUrl, like its page-mates. The badge is a worst-of over every id below, so
  //   resolving them against summary.json's partial rotating window (#1125) narrowed it to whichever
  //   ids that window happened to serve, leaving the card green on an outage in any of the rest. "Its
  //   primary is in the window" was the wrong criterion: it says nothing about the other ids the badge
  //   reads. It also widened the breakdown, which the #1062 capability routing reads
  //   (`fallback.test.ts`). Pinned in `page-components-source.test.ts`.
  // #1010 — `Sites` and `ChatGPT Work` are ChatGPT-group members in the badge scope. #1821 — `Compliance API` is Reference
  //   by the criterion (its incidents state "API and ChatGPT usage are not affected"), carried as a reference component (#1828).
  // #1601 — a new group member is adopted on sight (`dots`/`Space`, created 2026-09-29): uptime measures
  //   every component over the oldest one's window, so a young member no longer shortens it. The
  //   30-day hold-out the members above went through is retired.
  //   Two consequences every adoption carries, neither specific to these two: it WIDENS the #1032
  //   id-bypass, so a `fedramp` advisory tagged on the new id now survives `incidentExclude`
  //   (`openai-login-attribution.test.ts` carries the ChatGPT Work case) — the #990 firewall is the
  //   FedRAMP component id specifically, never the environment scope; and a component matching no
  //   `COMPONENT_CAPABILITY` regex classifies `llm`, so co-degrading it with a routed capability
  //   widens `degraded` and #1062 returns null (a missed reroute, the fail-safe direction).
  { id: 'chatgpt', name: 'ChatGPT', provider: 'OpenAI', category: 'app', statusUrl: 'https://status.openai.com', apiUrl: 'https://status.openai.com/api/v2/summary.json', componentsUrl: 'https://status.openai.com/api/v2/components.json', incidentKeywords: ['chatgpt', 'conversation', 'login', 'pinned', 'file', 'download', 'upload', 'us-east-1', 'us-west-2', 'eu-central-1'], incidentExclude: [...ENVIRONMENT_SCOPE_EXCLUDE], incidentIoBaseUrl: 'https://status.openai.com/incidents', incidentIoComponentId: '01JMXBNJXGV1T5GT2M9XA83XNG', incidentIoGroupId: '01K5H8S53SY1KMS4GQMNMZXTR1', statusComponentId: '01JMXBNJXGV1T5GT2M9XA83XNG', statusComponentIds: ['01JMXBNJXGV1T5GT2M9XA83XNG', '01JMXBNJXGKKP51D4DEJ2HZJ8Q', '01JMXBNJXGGT5SR5DB9J7GYY48', '01JSYVYQSWMJ9QG35XHP08BHA7', '01K6TVGGGDCP0PPGCHXAG3AQX8', '01JQ7EKW990MSPSWVXC7VPV2ZJ', '01JMXBNJXG1S2D9V65P1ZZTD94', '01JMXBNJXG1YMQPPCPCQX3MPA2', '01JSG1XMJ9RVJJQ0E85NVSJ2AZ', '01KMKFAMWKQ81YWSE1Z18R6VHR', '01KX45G1SHQQ9DTAX9S4W7FV8G', '01KX45G1SH21AX5DT93D4HMF0P', '01M3Q6NERHVE2WPPAQRHBAC6XB', '01M3Q6NERHS4BG0HQ85VAR1SRH'], displayComponentIds: ['01JMXBNJXGV1T5GT2M9XA83XNG', '01K6TVGGGDCP0PPGCHXAG3AQX8', '01JSYVYQSWMJ9QG35XHP08BHA7', '01JMXBNJXGKKP51D4DEJ2HZJ8Q', '01JQ7EKW990MSPSWVXC7VPV2ZJ', '01JMXBNJXGGT5SR5DB9J7GYY48', '01JMXBNJXG1S2D9V65P1ZZTD94', '01JMXBNJXG1YMQPPCPCQX3MPA2', '01JSG1XMJ9RVJJQ0E85NVSJ2AZ', '01KMKFAMWKQ81YWSE1Z18R6VHR', '01KX45G1SHQQ9DTAX9S4W7FV8G', '01KX45G1SH21AX5DT93D4HMF0P', '01M3Q6NERHVE2WPPAQRHBAC6XB', '01M3Q6NERHS4BG0HQ85VAR1SRH'], rosterAuditExclude: ['01JNKS9D9S72PMP1938PVFFQN4'], referenceComponentIds: ['01JNKS9D9S72PMP1938PVFFQN4'] },
  // #619 — DeepSeek's consumer app (chat.deepseek.com, "DeepSeek App"). Same Flashduty feed as
  // DeepSeek API (#618), scoped to the Web Chat component — the api-vs-app split mirror of
  // OpenAI API↔ChatGPT. Feed-only (no apiUrl): when the scraper feed is fresh it supersedes +
  // clears incidentSourceStale; when absent, fetchService returns an empty stale base (it does NOT
  // fetch the bot-walled status.deepseek.com directly). incidentSourceStale is the feed-absent flag.
  // #1171 — flashdutyPrimaryComponentId updated to the V4-era chat/app components (DeepSeek's status
  // page reorg split the old single "Web Chat" component this used to point at — 01KR3NC9ET... — into
  // 5 finer-grained ones: Instant/Expert/Vision Mode, File Upload, Search). Worst-of across all 5.
  { id: 'deepseekapp', name: 'DeepSeek App', provider: 'DeepSeek', category: 'app', statusUrl: 'https://status.deepseek.com', apiUrl: null, incidentSourceStale: true, flashdutyFeed: true, flashdutyPrimaryComponentId: ['01KY4ND2PNYT9FY5W4ZH80VGJ4', '01KY4ND2PN1CCNW2MFT5VW713H', '01KY4ND2PNJ6MFA4VJ0DSN6M2J', '01KY4ND2PNNFFY6QKV67WFJW8N', '01KY4ND2PN6EFSJ4RDYDJYPMNK'], addedAt: '2026-06-12' }, // #802
  // #1165 — Grok consumer app (iOS/Android/Web), the api-vs-app split mirror of xai/Grok (same
  // pattern as OpenAI API↔ChatGPT, DeepSeek API↔DeepSeek App above). Same rssFeedUrl as `xai` — the
  // `config.rssFeedUrl.includes('status.x.ai')` branch in fetchServiceUntagged routes ANY service on
  // this feed through parseXaiRssIncidents, so no new parser code was needed, only this config entry.
  // parseXaiRssIncidents never sets componentNames (unlike a Statuspage/incident.io JSON source), so
  // filterIncidents' incidentKeywords match is TITLE-substring-only here — same as xai's own
  // `['api']`. status.x.ai tags every incident title `[<Component>] ...`; the Grok surface tags are
  // `XAI_GROK_SURFACE_RE`'s.
  // mergeXaiRegionalIncidents (xai's per-region dedup) is a safe no-op here: `XAI_REGION_RE` matches no
  // Grok surface tag.
  // #1337 — the surface axis IS now merged, by `mergeXaiGrokSurfaceIncidents`. #1165 declined to,
  // reasoning that genuinely platform-scoped incidents exist ("Partial Outage of Grok Android App"
  // with no iOS/Web counterpart) and merging *by surface* would collapse them. That case is real and
  // still split — but it is handled by the KEY, not by declining: those titles differ once the surface
  // tag is stripped, so a title-keyed merge never groups them. The merge that shipped keys on the
  // stripped title within a 30-min window, which is the narrower rule #1165's objection actually
  // pointed at. The `incidentKeywords` filter above is why its merged title must keep a `Grok (`
  // marker; see the title note in `mergeSurfaceGroup`.
  { id: 'grok', name: 'Grok', provider: 'SpaceXSI', category: 'app', statusUrl: 'https://status.x.ai', apiUrl: null, rssFeedUrl: 'https://status.x.ai/feed.xml', incidentKeywords: ['grok (', 'grok in x', '[grok build]', '[grok.com]', '[grok:'], addedAt: '2026-07-26' },
  // #1731 — Kimi consumer app (www.kimi.com), the api-vs-app split mirror of `kimi` (same page): the
  // page's `Kimi` group. Badge + uptime = worst-of the group's members; the six model components fold
  // under "Models". `incidentComponentsKeepUntagged`: an incident that names no component lands here
  // rather than on neither card.
  // rosterAuditExclude: Open API + Open Platform Portal (the `kimi` card) and the page's three group
  // headers. The Kimi Code members are `kimicode`'s (#1690); the page is audited once for both cards.
  { id: 'kimiapp', name: 'Kimi App', provider: 'Moonshot AI', category: 'app', statusUrl: 'https://status.moonshot.cn', apiUrl: 'https://status.moonshot.cn/api/v2/summary.json', statusComponentId: 'sttxgsd2bps7', statusComponentIds: KIMI_APP_COMPONENT_IDS, displayComponentIds: KIMI_APP_COMPONENT_IDS, componentGroups: { 'x0zsqgy57b75': 'Models', 'z2zfp65lvb2z': 'Models', 'lk7q3z0fcylp': 'Models', 'p1j9ttb7jwhp': 'Models', '8rkd3yj051gl': 'Models', 'wmn9wzv84k1v': 'Models' }, incidentComponents: KIMI_APP_COMPONENTS, incidentComponentsKeepUntagged: true, autoMonitorTitles: [/^agentic\s*模型错误报警$/i, /^搜索请求出现大量报错$/, /^kimi\s*fs服务异常$/i, /^api\s*服务可用性低$/i], autoMonitorCriticalHoldable: true, titleMap: KIMI_TITLE_MAP, rosterAuditExclude: ['8psr5dfdld0s', 'pjrph68g94yr', '01l1n50g13g6', '87jpctq5cp71', 'cyrtlddz0q8c'], addedAt: '2026-10-19' },
  // #1837 — Grok Bot (x.ai/bot), a component on Cursor's status page (`status.cursor.com` → 301 → status.x.ai).
  // Same page as `cursor`, which scopes Grok Bot-only incidents off its card (#1814). No uptime source and no
  // probe, so `scoreConfidence` is `low`: the Score is withheld and the card stays out of the ranking.
  { id: 'grokbot', name: 'Grok Bot', provider: 'SpaceXSI', category: 'app', statusUrl: 'https://status.cursor.com', apiUrl: 'https://status.cursor.com/api/v2/summary.json', statusComponentId: 'sm5wkcnqkvr9', incidentComponents: ['Grok Bot'], addedAt: '2026-10-28', sharesXaiEvents: true },
  // Coding Agents
  // claudecode intentionally tracks only the Claude Code component for the badge.
  // Adding Claude API as a multi-component dependency would conflict with the
  // existing `incidentKeywords` filter (`['claude code', 'across surfaces']`):
  // an API-only incident would flip the badge to degraded but be dropped from
  // the visible incident list, leaving users staring at a degraded card with no
  // explanation. Track only Claude Code here; users see Claude API outages on
  // the separate `claude` (Claude API) card. See #379 for the multi-component
  // pattern and the review trade-off that kept claudecode single-component.
  { id: 'claudecode', name: 'Claude Code', provider: 'Anthropic', category: 'agent', statusUrl: 'https://status.claude.com', apiUrl: 'https://status.claude.com/api/v2/summary.json', incidentKeywords: ['claude code', 'across surfaces'], statusComponent: 'Claude Code', statusComponentId: 'yyzkbfz2thpt' },
  // OpenAI Codex (coding agent): published across 4 distinct surface components on
  // status.openai.com (Codex Web / Codex API / CLI / VS Code extension) with a
  // Codex group aggregate over all four.
  //
  // Surface-specific outages (e.g., Codex Web only) still surface via
  // incidentKeywords in Recent Incidents.
  // displayComponentIds (#606 Cat B): the official "Codex" group (4) on status.openai.com —
  // Codex API + CLI + VS Code extension + Codex Web. Display-only; disjoint from openai/chatgpt.
  // #1008: "Codex in ChatGPT Desktop" (01KMKFAMWKQ81YWSE1Z18R6VHR) is NOT a Codex-group component —
  //   it's officially in the ChatGPT group (Codex surfaced inside the ChatGPT desktop app). It was mis-attributed here, so a ChatGPT-only
  //   incident flipped it to partial_outage and dragged the Codex badge to degraded while the real
  //   Codex product (API/CLI/VS Code/Web) was operational. Removed from BOTH arrays and moved to
  //   chatgpt where it belongs.
  { id: 'codex', name: 'Codex', provider: 'OpenAI', category: 'agent', statusUrl: 'https://status.openai.com', apiUrl: 'https://status.openai.com/api/v2/summary.json', componentsUrl: 'https://status.openai.com/api/v2/components.json', incidentKeywords: ['codex', 'cli', 'vs code'], incidentExclude: [...ENVIRONMENT_SCOPE_EXCLUDE], incidentIoBaseUrl: 'https://status.openai.com/incidents', incidentIoComponentId: '01KMP3KP5MGE23B80K1EK4S8PV', incidentIoGroupId: '01KMKF9EBTCD8BN9PG8DJZXRSQ', statusComponentId: '01KMP3KP5MGE23B80K1EK4S8PV', statusComponentIds: ['01KMP3KP5MGE23B80K1EK4S8PV', '01KMKFAMWKNQ84Z1766MV08ZDE', '01KMP3KP5M8X0EBTVW6KN327EE', '01JVCV8YSWZFRSM1G5CVP253SK'], displayComponentIds: ['01KMKFAMWKNQ84Z1766MV08ZDE', '01KMP3KP5M8X0EBTVW6KN327EE', '01JVCV8YSWZFRSM1G5CVP253SK', '01KMP3KP5MGE23B80K1EK4S8PV'] },
  // cursor badge reflects worst-of over `statusComponentIds` (#379, #1420).
  // #1814 — components decided by the #1821 criterion: Origin (Cursor's git forge) and Cursor IDE (iOS)
  //   are Counted; cursor.com (sign-in, payments) and Enterprise Dashboard (billing, usage, team
  //   settings) are Reference; Grok Bot is another product, so its incidents are scoped off this card.
  // #1916 — Third-party models is Counted by the same criterion.
  // #1998 — uptime30d is null by decision (#1814), so the "uptime has stopped publishing" alert is skipped.
  { id: 'cursor', name: 'Grok Build (Cursor)', provider: 'Anysphere', category: 'agent', statusUrl: 'https://status.cursor.com', apiUrl: 'https://status.cursor.com/api/v2/summary.json', statusComponent: 'IDE', statusComponentId: 'rflc60xp5jp2', statusComponentIds: ['rflc60xp5jp2', 'mwv1g9sc7kdh', 'k0trcq273dr6', 'vsny1qv7v86c', 'cursor-ios', '2x2chyqwmkzl', 'xwjpvdf81qh9', 'third-party-models'], scopeIncidentsToComponent: true, rosterAuditExclude: ['sm5wkcnqkvr9', 'jh0714rgjgt4', 'enterprise-dashboard'], referenceComponentIds: ['jh0714rgjgt4', 'enterprise-dashboard'], componentNamePrefix: 'Grok Build: ', uptimeKnownAbsent: true, sharesXaiEvents: true },
  // copilot badge reflects worst-of: Copilot + Copilot AI Model Providers (direct upstream) (#379).
  // #1518 — the other 10 components on this page are GitHub's own platform (Git/Webhooks/API Requests/
  // Issues/PRs/Actions/Packages/Pages/Codespaces/the www redirect notice), not Copilot's — the same
  // "read-only upstream, no card/Score/uptime" boundary `upstream-feed.ts` already draws for GitHub
  // platform status.
  { id: 'copilot', name: 'GitHub Copilot', provider: 'GitHub', category: 'agent', statusUrl: 'https://githubstatus.com', apiUrl: 'https://www.githubstatus.com/api/v2/summary.json', statusComponentId: 'pjmpxvq2cmr2', statusComponentIds: ['pjmpxvq2cmr2', 'cnnb39dkkk82'], incidentKeywords: ['copilot'], rosterAuditExclude: ['8l4ygp009s5s', '4230lsnqdsld', '0l2p9nhqnxpd', 'brv1bkgrwx7q', 'kr09ddfgbfsf', 'hhtssxt0f5v2', 'br0l2tvcx85d', 'st3j38cctv9l', 'vg70hn9s2tyj', 'h2ftsgbw7kmk'] },
  // #1430 — Windsurf was renamed Devin Desktop; the card reads www.devinstatus.com, scoped to the Desktop
  // components (Desktop Agent primary + Desktop Tab); the page also carries Devin Cloud. The id stays
  // `windsurf` — it keys KV, incident ids and archives.
  // The retention bridge keeps the incidents AIWatch recorded from status.windsurf.com in the 30-day window.
  // #1518 — the other 8 components: Devin Cloud (a different product, per the comment above) and the
  // Enterprise tier of every component (Desktop Agent/Tab included) — a different customer segment
  // AIWatch does not track for any service.
  // #1930 — the Federal (Fedstart) tier is excluded for the same reason as the Enterprise tier.
  { id: 'windsurf', name: 'Windsurf (Devin Desktop)', provider: 'Cognition', category: 'agent', statusUrl: 'https://www.devinstatus.com', apiUrl: 'https://www.devinstatus.com/api/v2/summary.json', statusComponentId: 'h6z52njyz22z', statusComponentIds: ['h6z52njyz22z', '170m7l75sh6m'], incidentComponents: ['Desktop Agent', 'Desktop Tab'], retainIncidentHistoryUntil: '2026-10-23T00:00:00.000Z', rosterAuditExclude: ['d87cp5jknh1c', 'y4zznb49vqqy', 'q72cy1kjpk4r', 'c20stk646s0v', 'n7v68h5h9010', 'jmr17mx1kt4c', 'hgmbfbs72ryp', '92j5h0ttqxfb', 'dcwvkrgpzxkl', '767fhhcg1xh6', 'q604f8cp8q9q', '9ydbk2b55pk1'] },
  // #1004 — JetBrains migrated this page Atlassian Statuspage (status.jetbrains.ai) → incident.io
  // (status.jetbrains.cloud) on 2026-07-09, then ~2026-07-15 REMOVED the standalone "Junie" component
  // the first migration adopted (→ #135 component-miss alert + null uptime/Score). Junie's status now
  // reads "JetBrains AI" (01KX3EN535A0SKSZK3S84949V1) alone: `statusComponentId`, `statusComponentIds`,
  // `displayComponentIds` and `incidentIoComponentId` all name it.
  // We EXCLUDE the upstream provider components (Anthropic/OpenAI/Gemini — their own cards; #683
  // neutrality) and Grazie (sibling NLP product; #683 drops Grazie-only incidents).
  // The #802 coverage gate keys on `addedAt`, not the provider window — junie is established (no
  // addedAt) → full coverage, high-confidence Score.
  { id: 'junie', name: 'Junie', provider: 'JetBrains', category: 'agent', statusUrl: 'https://status.jetbrains.cloud', apiUrl: 'https://status.jetbrains.cloud/api/v2/summary.json', statusComponentId: '01KX3EN535A0SKSZK3S84949V1', statusComponentIds: ['01KX3EN535A0SKSZK3S84949V1'], incidentIoBaseUrl: 'https://status.jetbrains.cloud/incidents', incidentIoComponentId: '01KX3EN535A0SKSZK3S84949V1', displayComponentIds: ['01KX3EN535A0SKSZK3S84949V1'], incidentComponents: ['JetBrains AI'],
    // #1518 — every OTHER component on this shared page: the upstream provider cards (Anthropic/OpenAI/
    // Gemini/xAI — their own cards elsewhere; #683 neutrality), Grazie (sibling NLP product), and Mellum/
    // Air Teams/Air Context/Air Automations (a different JetBrains product suite). None is ever Junie's
    // scope regardless of age — without this list the roster audit would report all nine as "aged in,
    // out of scope" the first time it ran (verified live 2026-09-27: all nine already clear 30 days).
    rosterAuditExclude: ['01KT3TKKVHP9JNBCP6D63MZC9Z', '01KT3TKKVHB8J2H181X7CXWG2N', '01KT3TKKVH6PHX9PRSVTKWW1J1', '01KT3TKKVHBXFS0ZY0JP5N8JJY', '01KX3EN5354CVBD36GANTX2BC4', '01KXKAD3T0PWTN9V9Y8KZX7PQ4', '01KXKAD3T062J5MV4MJS9AF5WW', '01KXFRGMR34YYVMFEWHW02SMK2', '01KXKAD3T0VVB85VS1E08F9ZEH'],
  },
  // #1690 — Kimi Code: the "Kimi Code" group on status.moonshot.cn, the coding plan's own API (api.kimi.com/coding/v1), a
  // separate product from the `kimi` API card and `kimiapp`. Badge + uptime = worst-of the group's members; the group's own timeline
  // averages them, which dilutes one member's outage. A member the page adds ages into the roster audit shared with
  // `kimiapp`. Incidents are scoped by the title prefix, which every incident tagged on the group carries.
  { id: 'kimicode', name: 'Kimi Code', provider: 'Moonshot AI', category: 'agent', statusUrl: 'https://status.moonshot.cn', apiUrl: 'https://status.moonshot.cn/api/v2/summary.json', statusComponentId: KIMICODE_COMPONENT_IDS[0], statusComponentIds: KIMICODE_COMPONENT_IDS, incidentKeywords: ['kimi code'], autoMonitorTitles: [/^kimi\s*code\s+.+?\s+ttft\s*响应延迟(严重)?升高$/i, /^kimi\s*code\s+.+?\s+otps\s*响应生成速度(严重)?下降$/i, /^kimi\s*code\s+.+?\s+模型服务(出现错误|持续波动)$/i, /^kimi\s*code\s+.+?\s+请求处理严重异常$/i], titleMap: KIMI_TITLE_MAP, addedAt: '2026-11-20' },
  // #2175 — Lovable and v0 are single-owner pages, so no incident is title-scoped. Every component is counted except
  // Lovable's Credits and billing (#2226, a reference component per #1669). status.v0.dev redirects to v0-status.com.
  { id: 'lovable', name: 'Lovable', provider: 'Lovable', category: 'builder', statusUrl: 'https://status.lovable.dev', apiUrl: 'https://status.lovable.dev/api/v2/summary.json', incidentIoBaseUrl: 'https://status.lovable.dev/incidents', incidentIoComponentId: LOVABLE_COMPONENT_IDS[0], statusComponentId: LOVABLE_COMPONENT_IDS[0], statusComponentIds: LOVABLE_COMPONENT_IDS, displayComponentIds: LOVABLE_COMPONENT_IDS, rosterAuditExclude: ['01MAJ40QYR9YF3Q9NV5K83YWAR'], referenceComponentIds: ['01MAJ40QYR9YF3Q9NV5K83YWAR'], addedAt: '2026-12-11' },
  { id: 'v0', name: 'v0', provider: 'Vercel', category: 'builder', statusUrl: 'https://v0-status.com', apiUrl: 'https://v0-status.com/api/v2/summary.json', incidentIoBaseUrl: 'https://v0-status.com/incidents', incidentIoComponentId: '01J5EED92VTMVYNWYKYS9B1G1F', statusComponentId: '01J5EED92VTMVYNWYKYS9B1G1F', statusComponentIds: V0_COMPONENT_IDS, displayComponentIds: V0_COMPONENT_IDS, addedAt: '2026-12-11' },
  { id: 'aistudio', name: 'AI Studio', provider: 'Google', category: 'builder', statusUrl: 'https://aistudio.google.com/status', apiUrl: null, aistudioStatus: true, aistudioOnly: true, addedAt: '2026-12-14' },
]

/**
 * Merge aistudio incidents into the primary list (#310).
 * Never throws: HTTP errors, invalid JSON, and parser exceptions are returned as `failure` (#2179),
 * with the primary list and any held incidents.
 * Response body is cancelled on every non-consumed path.
 */
// #717 — how long a held aistudio incident may be carried over across failed fetches before it's
// dropped. The cache `cachedAt` can't bound this (every cron write refreshes it, even while it's
// carrying the held incident), so the cap is on the incident's own age: an aistudio incident still
// "active" 24h after it started, with no successful refresh confirming it, is almost certainly
// resolved-but-stuck — stop pinning it. A genuinely shorter intermittent outage self-corrects the
// moment one aistudio fetch succeeds (a success returns the authoritative set, incl. resolution).
export const AISTUDIO_CARRYOVER_MAX_AGE_MS = 24 * 60 * 60 * 1000

/**
 * #717 — Pick the last-known **active** `aistudio:` incidents from a previous snapshot to carry over
 * when the live aistudio fetch fails (threw / non-OK / unparseable). The gated aistudio source is
 * intermittent, and silently dropping its incidents on a transient failure made a Gemini incident
 * flap in/out of the dashboard per refresh (badge flipping operational⇄degraded). Holding the last
 * known active incidents keeps the display stable until a successful fetch reasserts the truth.
 * Pure (no I/O) so it's unit-testable. Resolved incidents are NOT carried (they don't affect the
 * badge and a successful fetch will re-list them); incidents older than the age cap are dropped.
 */
export function carryOverAistudioIncidents(
  prevIncidents: Incident[] | undefined,
  now: number,
  maxAgeMs: number = AISTUDIO_CARRYOVER_MAX_AGE_MS,
): Incident[] {
  if (!prevIncidents) return []
  return prevIncidents.filter((i) => {
    if (!i.id.startsWith('aistudio:')) return false
    if (i.status === 'resolved') return false
    const started = Date.parse(i.startedAt ?? '')
    if (Number.isFinite(started) && now - started > maxAgeMs) return false
    return true
  })
}

/**
 * #1672 — on a service whose component tags come only from page HTML, an incident keeps the side it was
 * first put on: counted stays counted; reference stays reference while this cycle carries no component
 * tags for it. `referenceLedger` carries that memory across cycles; with no readable snapshot every incident
 * the fetch would have counted is counted. Mutates `services`.
 */
export function holdReferenceClassification(services: ServiceStatus[], prevServices: ServiceStatus[] | null): void {
  for (const svc of services) {
    const countable = new Set(svc.referenceCountable ?? [])
    delete svc.referenceCountable
    const config = SERVICES.find((c) => c.id === svc.id)
    if (!config?.referenceComponentIds?.length || !config.incidentIoComponentId) continue
    if (!prevServices) {
      const kept = (svc.referenceIncidents ?? []).filter((i) => !countable.has(i.id))
      svc.incidents = [...svc.incidents, ...(svc.referenceIncidents ?? []).filter((i) => countable.has(i.id))]
        .sort((a, b) => b.startedAt.localeCompare(a.startedAt))
      if (kept.length > 0) svc.referenceIncidents = kept
      else delete svc.referenceIncidents
      svc.referenceLedger = {
        counted: svc.incidents.map((i) => i.id).slice(0, REFERENCE_LEDGER_MAX),
        reference: kept.map((i) => i.id).slice(0, REFERENCE_LEDGER_MAX),
      }
      continue
    }
    const prev = prevServices.find((p) => p.id === svc.id)
    const ledger = prev?.referenceLedger ?? {
      counted: (prev?.incidents ?? []).map((i) => i.id),
      reference: (prev?.referenceIncidents ?? []).map((i) => i.id),
    }
    const wasCounted = new Set(ledger.counted)
    const wasReference = new Set(ledger.reference)
    const toCounted = (svc.referenceIncidents ?? []).filter((i) => wasCounted.has(i.id))
    const toReference = svc.incidents.filter((i) => wasReference.has(i.id) && !(i.componentNames ?? []).length && !(i.componentIds ?? []).length)
    if (toCounted.length > 0 || toReference.length > 0) {
      const out = new Set([...toCounted, ...toReference].map((i) => i.id))
      svc.incidents = [...svc.incidents.filter((i) => !out.has(i.id)), ...toCounted]
        .sort((a, b) => b.startedAt.localeCompare(a.startedAt))
      const reference = [...(svc.referenceIncidents ?? []).filter((i) => !out.has(i.id)), ...toReference]
      if (reference.length > 0) svc.referenceIncidents = reference
      else delete svc.referenceIncidents
    }
    const counted = svc.incidents.map((i) => i.id)
    const reference = (svc.referenceIncidents ?? []).map((i) => i.id)
    const now = new Set([...counted, ...reference])
    svc.referenceLedger = {
      counted: [...new Set([...counted, ...ledger.counted.filter((id) => !now.has(id))])].slice(0, REFERENCE_LEDGER_MAX),
      reference: [...new Set([...reference, ...ledger.reference.filter((id) => !now.has(id))])].slice(0, REFERENCE_LEDGER_MAX),
    }
  }
}

const REFERENCE_LEDGER_MAX = 200

/**
 * #1489 — a run that could not read a service's uptime publishes the previous snapshot's figure instead
 * of null, for at most `maxAgeMs` after the last real reading. `uptimeCarriedFrom` holds that reading's
 * time, so the age cap holds across consecutive carries. Mutates `services`; returns the ids carried.
 */
export function carryForwardUptime(
  services: ServiceStatus[],
  prevServices: ServiceStatus[] | null,
  now: number,
  maxAgeMs: number = UPTIME_MISSING_ALERT_MS,
): string[] {
  if (!prevServices) return []
  const carried: string[] = []
  for (const svc of services) {
    if (svc.uptime30d != null) continue
    const prev = prevServices.find((p) => p.id === svc.id)
    if (prev?.uptime30d == null) continue
    const readAt = prev.uptimeCarriedFrom ?? prev.lastChecked
    const readMs = Date.parse(readAt)
    if (!Number.isFinite(readMs) || now - readMs > maxAgeMs) continue
    svc.uptime30d = prev.uptime30d
    svc.uptimeCarriedFrom = readAt
    if (prev.uptimeSource) svc.uptimeSource = prev.uptimeSource
    if (prev.uptimeWindowDays != null) svc.uptimeWindowDays = prev.uptimeWindowDays
    if (prev.uptimeReported != null) svc.uptimeReported = prev.uptimeReported
    if (prev.uptimeReportedDays != null) svc.uptimeReportedDays = prev.uptimeReportedDays
    if (svc.todayWeightedOutageSec == null && prev.todayWeightedOutageSec != null && readAt.slice(0, 10) === new Date(now).toISOString().slice(0, 10)) {
      svc.todayWeightedOutageSec = prev.todayWeightedOutageSec
    }
    carried.push(svc.id)
  }
  return carried
}

/** #1406 — `carryForwardUptime`'s rule for `incidentHistoryStart`: same age cap, same provenance. */
export function carryForwardIncidentHistoryStart(
  services: ServiceStatus[],
  prevServices: ServiceStatus[] | null,
  now: number,
  maxAgeMs: number = UPTIME_MISSING_ALERT_MS,
): void {
  if (!prevServices) return
  for (const svc of services) {
    if (svc.incidentHistoryStart != null) continue
    const prev = prevServices.find((p) => p.id === svc.id)
    if (prev?.incidentHistoryStart == null) continue
    const readAt = prev.incidentHistoryCarriedFrom ?? prev.lastChecked
    const readMs = Date.parse(readAt)
    if (!Number.isFinite(readMs) || now - readMs > maxAgeMs) continue
    svc.incidentHistoryStart = prev.incidentHistoryStart
    svc.incidentHistoryCarriedFrom = readAt
  }
}

const CALENDAR_FULL_DAYS = 30
const CALENDAR_SHORT_DAYS = 14

/** #1406 — how many days the Status Calendar draws. */
export function calendarWindowDays(
  svc: Pick<ServiceStatus, 'uptimeSource' | 'dailyImpactComplete' | 'feedDepthStart' | 'incidentHistoryStart'>,
  nowMs: number,
): number {
  if (svc.uptimeSource != null || svc.dailyImpactComplete === true) return CALENDAR_FULL_DAYS
  const reachesBack = (iso: string | undefined) => iso !== undefined && nowMs - Date.parse(iso) >= CALENDAR_FULL_DAYS * 86_400_000
  return reachesBack(svc.feedDepthStart) || reachesBack(svc.incidentHistoryStart) ? CALENDAR_FULL_DAYS : CALENDAR_SHORT_DAYS
}

// Ongoing first, then newest — the order `incidents[0]` (is-down "Last incident") and
// `/api/v1/status/:id`'s slice(0,5) read as a prefix.
export function compareIncidentsOngoingFirst(a: Incident, b: Incident): number {
  const isOngoing = (i: Incident) => (i.status !== 'resolved' ? 1 : 0)
  return (isOngoing(b) - isOngoing(a)) || b.startedAt.localeCompare(a.startedAt)
}

export async function mergeAistudioIncidents(
  primary: Incident[],
  // #717 — null when the aistudio fetch THREW upstream (caught → null). These three failure modes
  // (threw / non-OK / unparseable) funnel through the single `holdAndReturn` path so they share
  // one tested code path instead of a duplicated inline hold at the call site.
  aistudioRes: Response | null,
  serviceId: string,
  // #717 — invoked ONLY on a failed aistudio read to recover the last-known active aistudio
  // incidents instead of silently returning vertex-only. Lazy so the happy path pays no KV read.
  getCarryOver?: () => Promise<Incident[]>,
  scope: ParseAistudioOptions = AISTUDIO_GEMINI_SCOPE,
): Promise<{ incidents: Incident[]; merged: number; parseErrors: number; held: number; historyStart?: string; failure?: StatusSourceReadFailure }> {
  const cancelBody = () => {
    aistudioRes?.body?.cancel().catch((e) =>
      console.warn(`[fetchService] ${serviceId} aistudio body cancel failed:`, e),
    )
  }
  const holdAndReturn = async (parseErrors: number, reason: string, failure: StatusSourceReadFailure) => {
    // Defense-in-depth: carry-over is resilience code — it must never throw into the primary fetch
    // path it exists to protect. getCarryOver already defends internally; this is a belt-and-braces
    // guard so a future change there can't take down an otherwise-successful service result.
    let held: Incident[] = []
    try {
      held = getCarryOver ? await getCarryOver() : []
    } catch (err) {
      console.warn(`[fetchService] ${serviceId} aistudio carry-over read threw:`, err instanceof Error ? err.message : err)
    }
    if (held.length > 0) {
      console.info(`[${serviceId}] aistudio read failed (${reason}) — held ${held.length} last-known incident(s)`)
    }
    return { incidents: [...primary, ...held].sort(compareIncidentsOngoingFirst), merged: 0, parseErrors, held: held.length, failure }
  }
  if (!aistudioRes) {
    return holdAndReturn(0, 'fetch threw', { source: 'aistudio', phase: 'transport' })
  }
  if (!aistudioRes.ok) {
    console.warn(`[fetchService] ${serviceId} aistudio HTTP ${aistudioRes.status}`)
    cancelBody()
    return holdAndReturn(0, `HTTP ${aistudioRes.status}`, { source: 'aistudio', phase: 'http', httpStatus: aistudioRes.status })
  }
  try {
    const raw = await aistudioRes.json()
    // #1012 — Multimodal Live API (enum 2) is a Gemini API surface (bidirectional streaming),
    // distinct from the plain API component; widened from [API]-only so a pure Live API outage
    // (tagged [2,3], no 1) is no longer silently dropped. AI Studio (enum 3, the web IDE) stays
    // out of Gemini's scope — it is not an API surface (see #1012 scope).
    const extras = parseAistudioIncidents(raw, scope)
    // Cross-source audit trail (helps diagnose divergence / shape drift in tail logs)
    if (primary.length > 0 || extras.length > 0) {
      console.info(`[${serviceId}] merged vertex=${primary.length} aistudio=${extras.length}`)
    }
    const historyStart = aistudioHistoryStart(raw)
    return {
      incidents: [...primary, ...extras].sort(compareIncidentsOngoingFirst),
      merged: extras.length,
      parseErrors: 0,
      held: 0,
      ...(historyStart ? { historyStart } : { failure: { source: 'aistudio', phase: 'shape' } as StatusSourceReadFailure }),
    }
  } catch (err) {
    console.warn(
      `[fetchService] ${serviceId} aistudio parse failed:`,
      err instanceof Error ? err.message : err,
    )
    cancelBody()
    return holdAndReturn(1, 'parse failed', { source: 'aistudio', phase: 'decode' })
  }
}

/**
 * #717 — Read the last-known active aistudio incidents for a service from the cached snapshot
 * (`services:latest`). Returns [] on ANY miss/corruption/throw — a single outer try/catch makes the
 * never-throw contract structural (the fetch path relies on it, and it runs AFTER the primary fetch,
 * so a throw here would discard an otherwise-successful result). CACHE_KEY is referenced at call
 * time (defined later in module init), so the forward reference is safe. Age-capped via
 * `carryOverAistudioIncidents`. Exported for unit testing of the KV-read branches.
 */
export async function readLastKnownAistudioIncidents(
  kv: KVNamespace | undefined,
  serviceId: string,
  now: number,
): Promise<Incident[]> {
  if (!kv) return []
  try {
    const raw = await kv.get(CACHE_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw) as { services?: ServiceStatus[] }
    const prev = parsed.services?.find((s) => s.id === serviceId)
    return carryOverAistudioIncidents(prev?.incidents, now)
  } catch (err) {
    console.warn(`[fetchService] ${serviceId} aistudio carry-over read failed:`, err instanceof Error ? err.message : err)
    return []
  }
}

type NormalizedStatus = 'operational' | 'degraded' | 'down'
const STATUS_RANK: Record<NormalizedStatus, number> = { operational: 0, degraded: 1, down: 2 }

/**
 * Pick the worst status across multiple components (down > degraded > operational).
 * Used for `statusComponentIds` multi-component badge resolution: when any tracked
 * surface is degraded, the service's badge reflects the worst case.
 */
// #606 — group label applied to non-surface components in displayAllComponents mode.
// Flows through as ServiceComponent.group; the UI collapses same-group components under it.
export const MODEL_GROUP = 'Models'

export function worstStatus(statuses: NormalizedStatus[]): NormalizedStatus {
  return statuses.reduce<NormalizedStatus>(
    (worst, s) => (STATUS_RANK[s] > STATUS_RANK[worst] ? s : worst),
    'operational',
  )
}

// Loose shape used by resolveSvcStatus so the same function can serve both the
// production fetchService loop (where summaryData is StatuspageResponse) and
// tests (where it's a hand-rolled fixture). Only the fields actually read are
// declared — adding StatuspageResponse here would force the test to import
// types from a parser module unnecessarily.
type StatusResolverSummary = {
  status?: { indicator?: string } | null
  components?: Array<{ id: string; name: string; status: string; group?: boolean; group_id?: string | null; position?: number; unplaced?: true }>
}
type StatusResolverConfig = Pick<ServiceConfig, 'statusComponent' | 'statusComponentId' | 'statusComponentIds' | 'displayComponentIds' | 'displayAllComponents' | 'componentDenylist' | 'componentSurfaces' | 'componentGroups'>

/** #1679 — the components a `displayAllComponents` service shows: every page component except its
 *  `componentDenylist` names and the page's own group headers. One rule for the badge, the breakdown
 *  and `uptimeOverLiveComponents`. */
export function isLiveComponent(config: Pick<ServiceConfig, 'componentDenylist'>): (c: { name: string; group?: boolean }) => boolean {
  const deny = new Set((config.componentDenylist ?? []).map((n) => n.toLowerCase()))
  return (c) => !c.group && !deny.has(c.name.toLowerCase())
}

/**
 * Resolve a service's overall badge status from its config + status page summary.
 *
 * **Single source of truth** — production (`fetchService` loop) and the
 * status-determination unit tests both call this directly so the test mirror
 * cannot drift from the runtime logic.
 *
 * Branch order (each step is taken only if the prior didn't return):
 *   1. **No component configured** — fall back to overall page indicator, but
 *      if every matching incident is resolved, claim `operational` to suppress
 *      cross-contamination from sibling services on shared status pages
 *      (e.g. an OpenAI-API-only incident must not flip ChatGPT to degraded).
 *   2. **`statusComponentIds` worst-of (#379)** — when configured AND non-empty
 *      AND `components` is present, pick the worst normalized status across
 *      the resolved subset (`down > degraded > operational`). If none of the
 *      configured ids resolve in the page's components (drift), fall back to
 *      the overall indicator; the separate component-miss alert path picks
 *      the drift up so operators can reconcile.
 *   2.5. **`displayAllComponents` dynamic worst-of (#992)** — worst-of every
 *      shown component (all page components minus `componentDenylist`), so a
 *      churny per-model page (Cerebras) tracks new/retired models with no config
 *      edit. After #379 (BFL keeps its curated worst-of), before single-component.
 *   3. **Single-component** (`statusComponent` name-prefix match OR
 *      `statusComponentId` exact match) — use that component's status; fall
 *      back to overall if neither matches.
 */
export function resolveSvcStatus(
  config: StatusResolverConfig,
  summaryData: StatusResolverSummary,
  filtered: Array<{ status: string }>,
): NormalizedStatus {
  const overall = normalizeStatus(summaryData.status?.indicator ?? 'none')
  if (!config.statusComponent && !config.statusComponentId && !config.statusComponentIds) {
    if (overall !== 'operational' && filtered.filter((i) => i.status !== 'resolved').length === 0) {
      return 'operational'
    }
    return overall
  }
  if (config.statusComponentIds && config.statusComponentIds.length > 0 && summaryData.components) {
    const matched = config.statusComponentIds
      .map((id) => summaryData.components!.find((c) => c.id === id))
      .filter((c): c is NonNullable<typeof c> => c != null)
    if (matched.length > 0) {
      return worstStatus(matched.map((c) => normalizeStatus(c.status)))
    }
    return overall
  }
  // 2.5. Dynamic mode (#992) — displayAllComponents services badge = worst-of every shown component
  //   (all page components minus componentDenylist names), mirroring the resolveSvcComponents dynamic
  //   breakdown so a new/churned model degrades the badge with NO config edit. Positioned AFTER the
  //   statusComponentIds branch (BFL has BOTH and keeps its curated worst-of) and BEFORE the single-
  //   component branch (so a dynamic service's primary statusComponentId — e.g. Cerebras'
  //   Developer Console — does not pin the badge to that one component). cohere/groq/together/fireworks
  //   have no statusComponent* so they returned at branch 1 (overall indicator) already; they never reach here.
  if (config.displayAllComponents && summaryData.components) {
    const shown = summaryData.components.filter(isLiveComponent(config))
    if (shown.length > 0) {
      return worstStatus(shown.map((c) => normalizeStatus(c.status)))
    }
    return overall
  }
  const comp = config.statusComponent
    ? summaryData.components?.find((c) => c.name.startsWith(config.statusComponent!))
    : summaryData.components?.find((c) => c.id === config.statusComponentId)
  return comp ? normalizeStatus(comp.status) : overall
}

export function stripComponentPrefix<T extends { name: string }>(components: T[], prefix: string | undefined): T[] {
  if (!prefix) return components
  return components.map((c) => (c.name.startsWith(prefix) && c.name.length > prefix.length ? { ...c, name: c.name.slice(prefix.length) } : c))
}

/**
 * Resolve the curated per-component snapshot for the #604 breakdown — the *display*
 * counterpart to the worst-of: `resolveSvcStatus` collapses the `statusComponentIds`
 * subset into one badge; this preserves each matched component (same availability-relevant
 * set) with its own normalized status, in the configured order.
 *
 * Component source, in precedence order:
 *   1. `displayAllComponents` (#606 cohere/groq) — DYNAMIC: every page component except
 *      `componentDenylist` names (case-insensitive) and the page's own group headers (#1525). For per-model statuspages where a
 *      hardcoded id list would go stale; the UI collapses the long list. Takes precedence.
 *   2. `displayComponentIds ?? statusComponentIds` (#606/#604) — an explicit curated allowlist
 *      (decoupled from the badge) or the multi-component badge ids reused.
 *
 * Self-gates to the display rule: returns the matched subset ONLY when **≥2** components
 * resolve, else `[]`. A single row is redundant with the badge, so the ≥2 gate lives
 * here (not at the caller) — there is exactly one consumer (the `components` field), so
 * folding the rule in keeps it a single pure, fully-testable unit.
 *
 * Returns `[]` when: no component source configured, no page `components`, fewer than 2
 * components resolve (incl. status-page drift), or none resolve.
 */
export function resolveSvcComponents(
  config: StatusResolverConfig,
  summaryData: StatusResolverSummary,
): ServiceComponent[] {
  if (!summaryData.components) return []

  // 1. Dynamic mode — all components minus the (small, stable) denylist by name. Curated
  // componentGroups preserve a provider-published group the flat API omits; on a page without its
  // own groups, each remaining non-surface component is tagged `group: 'Models'` so the UI collapses them under one header.
  if (config.displayAllComponents) {
    const live = isLiveComponent(config)
    const groups = config.componentGroups
    // #1525 — a page that publishes its own groups (Atlassian `group: true` + members' `group_id`)
    // is rendered with those groups, in the page's `position` order; the header component itself is dropped.
    const pageGroups = new Map(summaryData.components.filter((c) => c.group).map((c) => [c.id, c.name]))
    if (pageGroups.size > 0) {
      const matched = orderByPagePosition(summaryData.components, pageGroups)
        .filter(live)
        .map((c) => ({
          id: c.id,
          name: c.name,
          status: normalizeStatus(c.status),
          ...(groups?.[c.id]
            ? { group: groups[c.id], placementSource: 'configured' as const }
            : c.group_id && pageGroups.has(c.group_id)
              ? { group: pageGroups.get(c.group_id)!, placementSource: 'page-structure' as const }
              : c.unplaced ? {} : { placementSource: 'page-structure' as const }),
        }))
      return matched.length >= 2 ? matched : []
    }
    const surfaces = new Set((config.componentSurfaces ?? []).map((n) => n.toLowerCase()))
    const matched = summaryData.components
      .filter(live)
      .map((c) => ({
        id: c.id,
        name: c.name,
        status: normalizeStatus(c.status),
        ...(groups?.[c.id]
          ? { group: groups[c.id], placementSource: 'configured' as const }
          : surfaces.has(c.name.toLowerCase())
            ? { placementSource: 'configured' as const }
            : { group: MODEL_GROUP, placementSource: 'models-fallback' as const }),
      }))
    return matched.length >= 2 ? matched : []
  }

  // 2. Explicit id allowlist (displayComponentIds) or reused badge ids (statusComponentIds).
  // `componentGroups` (optional) tags a matched id with its official-status-page group label so
  // the UI collapses same-label components under one header (worst-of on the collapsed header);
  // ids absent from the map stay as individual top-level surface rows.
  const ids = config.displayComponentIds ?? config.statusComponentIds
  if (!ids || ids.length === 0) return []
  const groups = config.componentGroups
  const matched = ids
    .map((id) => summaryData.components!.find((c) => c.id === id))
    .filter((c): c is NonNullable<typeof c> => c != null)
    .map((c) => ({
      id: c.id,
      name: c.name,
      status: normalizeStatus(c.status),
      ...(groups?.[c.id] ? { group: groups[c.id] } : {}),
    }))
  // ≥2 only — a one-row breakdown adds nothing the badge doesn't already say.
  return matched.length >= 2 ? matched : []
}

type SummaryComponent = NonNullable<StatusResolverSummary['components']>[number]

/** Top-level components by `position`, each group header followed by its members in source order. */
export function orderByPagePosition(components: SummaryComponent[], pageGroups: Map<string, string>): SummaryComponent[] {
  const byPosition = (a: SummaryComponent, b: SummaryComponent) => (a.position ?? 0) - (b.position ?? 0)
  const isMember = (c: SummaryComponent) => c.group_id != null && pageGroups.has(c.group_id)
  return components
    .filter((c) => !isMember(c))
    .sort(byPosition)
    .flatMap((c) => (c.group ? [c, ...components.filter((m) => m.group_id === c.id)] : [c]))
}

/**
 * #606 Cat B — pick the component list the breakdown resolves from. When a `componentsUrl`
 * (components.json) fetch yields a non-empty array, use it (a superset of summary.json's
 * components on shared pages, e.g. status.openai.com); otherwise fall back to summary.json's.
 * Pure so the merge decision is unit-testable; the fetch itself stays in fetchService.
 */
export function pickBreakdownComponents(
  summaryComponents: Array<{ id: string; name: string; status: string }> | undefined,
  fetchedComponents: unknown,
): Array<{ id: string; name: string; status: string }> | undefined {
  if (Array.isArray(fetchedComponents) && fetchedComponents.length > 0) {
    return fetchedComponents as Array<{ id: string; name: string; status: string }>
  }
  return summaryComponents
}

/**
 * #1125 — read a page's `componentsUrl` (components.json). Returns an OUTCOME, never throws. Every
 * failure logs —
 * a components.json that starts 404ing after a provider migration silently reverts #1125 (the detector
 * drops back to summary.json's narrower list) and there is otherwise nothing to see: the fix stays in
 * place, the tests stay green, and the false alerts come back.
 *
 * `ok:true` requires a NON-EMPTY array. An empty one is a successful transport carrying nothing usable,
 * and `pickBreakdownComponents` would fall back to summary.json anyway — so it takes the same branch as
 * a failed read. That keeps `ok` meaning "we have this page's real component list": treated as success
 * it would suppress `fetchService`'s re-fetch, leaving the badge on the narrower list.
 */
export async function fetchPageComponents(componentsUrl: string, tracker: FetchTracker): Promise<PageComponentsFetch> {
  const res = await fetchTracked(componentsUrl, 8000, undefined, tracker).catch((err) => {
    console.warn(`[prefetch] components.json fetch failed for ${componentsUrl}:`, err instanceof Error ? err.message : err)
    return null
  })
  if (!res) return { ok: false }
  if (!res.ok) {
    console.warn(`[prefetch] components.json returned HTTP ${res.status} for ${componentsUrl} — detector falls back to summary.json; fetchService will retry`)
    res.body?.cancel().catch(() => {}) // contract here is warn-only; a cancel that rejects must not escape
    return { ok: false }
  }
  let components: unknown
  try {
    components = ((await res.json()) as { components?: unknown }).components
  } catch (err) {
    // No `body.cancel()` here: `.json()` locked the reader, so cancelling rejects with "ReadableStream
    // is locked" — an unhandled rejection on a path that is only meant to warn. (The `!res.ok` branch
    // above never read the body, so its cancel is correct and must stay.)
    console.warn(`[prefetch] components.json parse failed for ${componentsUrl}:`, err instanceof Error ? err.message : err)
    return { ok: false }
  }
  // A 200 whose body carries no usable `components` array is the provider-schema-drift case, and it
  // passes both catches above — so check it here rather than let an unreadable payload look like a read.
  if (!Array.isArray(components) || components.length === 0) {
    console.warn(`[prefetch] components.json for ${componentsUrl} served ${Array.isArray(components) ? 'an EMPTY array' : 'no components array'} — treating as unreadable`)
    return { ok: false }
  }
  return { ok: true, components }
}

/** A component as the detector records it. Narrower than the status path's component (no `status`) —
 *  the detector only ever answers "have we seen this id before, and what do we call it". */
type PageComponent = { id: string; name: string }

/**
 * #1125 — every component id named by a service's `statusComponentId` / `statusComponentIds` /
 * `displayComponentIds` / `incidentIoComponentId` / `incidentIoGroupId`, plus the non-carded upstream
 * feeds (#1072). A group id belongs here for the same reason as the rest: `uptimeReported` reads it,
 * so a payload that ever lists the group as a component would be asking about something we consume.
 *
 * The #992 detector's alert asks the operator to "decide whether to track it" — a question with no
 * answer when we already do. The observed false alert on `Images` named an id in this set, as
 * do all 9 components.json-only ids on `status.openai.com` (measured 2026-07-28) — the set the #1125
 * source fix would otherwise re-evaluate in one burst on deploy: widening the detector's input means
 * diffing against a `component-seen:` snapshot that only ever accumulated summary.json's rotating
 * window, and `diffPageComponents` reports `current − seen` regardless of the union it persists.
 *
 * Ids are the only membership signal, so a page whose components AIWatch tracks WITHOUT naming ids
 * (`displayAllComponents`, or a name-matched `statusComponent`) contributes none and still alerts —
 * for `displayAllComponents` that is the pre-#1125 design.
 *
 * Filters the ALERT only. The snapshot must still record everything, or a component absorbed here
 * would be re-evaluated — and alert — later.
 *
 * Global, not page-scoped: an id tracked on one page suppresses that id on any page. Checked across
 * all 168 configured ids (2026-07-28) — none is reused on a second page, and the id spaces are opaque
 * 12-char base36 / 26-char ULIDs, so scoping it per page would buy nothing today.
 */
export const TRACKED_COMPONENT_IDS: ReadonlySet<string> = new Set(
  [
    ...SERVICES.flatMap((s) => [
      s.statusComponentId,
      ...(s.statusComponentIds ?? []),
      ...(s.displayComponentIds ?? []),
      ...(Array.isArray(s.incidentIoComponentId) ? s.incidentIoComponentId : [s.incidentIoComponentId]),
      s.incidentIoGroupId,
    ]),
    ...UPSTREAM_FEEDS.flatMap((f) => f.componentIds),
  ].filter((id): id is string => typeof id === 'string' && id.length > 0),
)

/**
 * #1389 — every component code the `/uptime_showcase` request for one status page must ask for: the
 * union of the UPTIME SCOPE of each service sharing that page.
 *
 * The scope per service is `uptimeScopeOf` — the same call the `parseUptimeData` call site makes, and
 * NOT `displayComponentIds`. The badge worst-of
 * is what uptime is computed over (#1006/#379), and asking for the display roster instead would fetch
 * up to 11 extra timelines per page that nothing reads. Services with no `statusComponentId` contribute
 * nothing: the uptime branch is gated on that field, so a code fetched for them could not be used.
 *
 * Union'd across the page because claude/claudeai/claudecode (and cursor's badge components) share
 * one document; one request per page is the same dedup `uniqueApiUrls` already does for summary.json.
 * Order follows SERVICES so the request URL is stable cycle to cycle.
 */
export function uptimeScopeForPage(
  apiUrl: string,
  pageComponents?: ReadonlyArray<{ id: string; name: string; group?: boolean }>,
): string[] {
  const codes = new Set<string>()
  for (const s of SERVICES) {
    if (s.apiUrl !== apiUrl) continue
    for (const id of uptimeScopeOf(s, pageComponents)) codes.add(id)
  }
  return [...codes]
}

/**
 * #1006/#379 — the component scope the ATLASSIAN uptime path computes over: a service's badge worst-of
 * when it has one, else its single primary component. Empty when the service has no
 * `statusComponentId`, which is the gate that branch itself applies. The other source arms each decide
 * their own scope and do not call this.
 *
 * ONE definition, two readers (#1389): the `parseUptimeData`/`computeUptimeData` call site, and
 * `uptimeScopeForPage`, which turns it into the `/uptime_showcase` request. Written inline in both
 * places these would drift — the prefetch would request codes A,B while the call site computed a
 * worst-of over A,B,C, and the symptom would be a silently too-optimistic uptime rather than an error
 * (`feedback_shared_primitive_over_parallel_copies`; the second copy is the moment to extract).
 */
export function uptimeScopeOf(
  config: Pick<ServiceConfig, 'statusComponentId' | 'statusComponentIds' | 'uptimeOverLiveComponents' | 'componentDenylist'>,
  pageComponents?: ReadonlyArray<{ id: string; name: string; group?: boolean }>,
): string[] {
  if (!config.statusComponentId) return []
  if (config.uptimeOverLiveComponents) return (pageComponents ?? []).filter(isLiveComponent(config)).map((c) => c.id)
  return config.statusComponentIds ?? [config.statusComponentId]
}

/**
 * #1518 — the incident.io UPTIME scope as an id list (`incidentIoUptimeScopeFor` below adds the
 * `uptimeOverPageComponents` case): `statusComponentIds ?? incidentIoComponentId`, normalized to an array. Deliberately a separate reader from `uptimeScopeOf` above, which is the
 * ATLASSIAN branch's own scope (`statusComponentId`-gated) — the two branches decide their uptime scope
 * from different fields and folding them into one function would make a change to either branch's
 * fallback silently reach the other.
 */
export function incidentIoUptimeScopeOf(config: Pick<ServiceConfig, 'statusComponentIds' | 'incidentIoComponentId'>): string[] {
  const scope = config.statusComponentIds ?? config.incidentIoComponentId
  if (!scope) return []
  return Array.isArray(scope) ? scope : [scope]
}

/** #1709 — the incident.io uptime scope for ONE fetch: every component the page lists in `component_uptimes`
 *  that has a `data_available_since`, when `uptimeOverPageComponents`; else `incidentIoUptimeScopeOf`. */
export function incidentIoUptimeScopeFor(
  config: Pick<ServiceConfig, 'statusComponentIds' | 'incidentIoComponentId' | 'uptimeOverPageComponents'>,
  html: string,
): string[] {
  if (!config.uptimeOverPageComponents) return incidentIoUptimeScopeOf(config)
  return parseIncidentIoAllComponentUptimes(html).filter((e) => e.dataAvailableSince !== null).map((e) => e.id)
}

/**
 * #1518 — every incident.io service GROUPED by the page it shares (`statusUrl`), for the roster audit:
 * `scopeIds` is the UNION of every co-located service's uptime scope (openai/chatgpt/codex share one
 * page, so a component in codex's scope must not read as "out of scope" when auditing openai's), and
 * `excludeIds` is likewise the union of every co-located service's `rosterAuditExclude`. `services` are
 * the AIWatch service ids/names sharing the page, for attributing an alert to who should read it.
 * `fixedScope` is true when ANY co-located service sets `rosterAuditFixedScope` or `uptimeOverPageComponents` — in practice these are
 * single-tenant pages, so "any" and "every" coincide; the (b) aged-in check skips the whole page rather
 * than needing an exclude entry per model the provider ever ships.
 */
export interface RosterAuditPage {
  statusUrl: string
  services: { id: string; name: string }[]
  scopeIds: string[]
  excludeIds: string[]
  fixedScope: boolean
}

export function rosterAuditPages(services: ServiceConfig[] = SERVICES): RosterAuditPage[] {
  const byPage = new Map<string, RosterAuditPage>()
  for (const s of services) {
    if (!s.incidentIoComponentId) continue
    let page = byPage.get(s.statusUrl)
    if (!page) { page = { statusUrl: s.statusUrl, services: [], scopeIds: [], excludeIds: [], fixedScope: false }; byPage.set(s.statusUrl, page) }
    page.services.push({ id: s.id, name: s.name })
    page.scopeIds.push(...incidentIoUptimeScopeOf(s))
    page.excludeIds.push(...(s.rosterAuditExclude ?? []))
    if (s.rosterAuditFixedScope || s.uptimeOverPageComponents) page.fixedScope = true
  }
  for (const page of byPage.values()) {
    page.scopeIds = [...new Set(page.scopeIds)]
    page.excludeIds = [...new Set(page.excludeIds)]
  }
  return [...byPage.values()]
}

/**
 * #1518 — Atlassian services whose BADGE/uptime scope is a multi-id list (`statusComponentIds.length >
 * 1`), the roster-audit equivalent of `rosterAuditPages` for the incident.io branch. Excludes any
 * service that ALSO sets `incidentIoComponentId` via this function's own `!s.incidentIoComponentId`
 * filter — those go through the incident.io roster (`rosterAuditPages`) instead. Returns configs;
 * `atlassianRosterAuditPages` groups them by `statusUrl`, because the cron's seen-key is per page.
 */
export function atlassianRosterAuditServices(services: ServiceConfig[] = SERVICES): ServiceConfig[] {
  return services.filter((s) => Array.isArray(s.statusComponentIds) && s.statusComponentIds.length > 1 && !s.incidentIoComponentId)
}

export interface AtlassianRosterAuditPage {
  statusUrl: string
  componentsUrl: string
  serviceNames: string[]
  scopeIds: string[]
  exclude: string[]
  fixedScope: boolean
}

/** #1690 — one audit per status page: the audited services that share a `statusUrl` are judged against the UNION of their
 *  scopes and exclusions, so a component one card tracks is never reported as out of scope because its sibling does not. */
export function atlassianRosterAuditPages(services: ServiceConfig[] = SERVICES): AtlassianRosterAuditPage[] {
  const byPage = new Map<string, ServiceConfig[]>()
  for (const s of atlassianRosterAuditServices(services)) byPage.set(s.statusUrl, [...(byPage.get(s.statusUrl) ?? []), s])
  const pages: AtlassianRosterAuditPage[] = []
  for (const [statusUrl, configs] of byPage) {
    const componentsUrl = configs.map((c) => c.componentsUrl ?? c.apiUrl).find((u): u is string => !!u)
    if (!componentsUrl) continue
    pages.push({
      statusUrl,
      componentsUrl,
      serviceNames: configs.map((c) => c.name),
      scopeIds: [...new Set(configs.flatMap((c) => uptimeScopeOf(c)))],
      exclude: [...new Set(configs.flatMap((c) => c.rosterAuditExclude ?? []))],
      fixedScope: configs.every((c) => c.rosterAuditFixedScope === true),
    })
  }
  return pages
}

/**
 * #992/#1125 — per-page component list (apiUrl → `{id,name}[]`) harvested from the prefetch, the
 * prefetch half of the input to the cron's new-component change detector (`diffPageComponents`).
 * A page absent from it is diffed only if `collectDetectablePages` supplies it some other way,
 * which #1481 is: the rootly page has no `apiUrl` and never appears here.
 *
 * Resolution goes through `pickBreakdownComponents` — the SAME precedence the badge/breakdown uses — so
 * the detector and the status path always mean the same thing by "this page's components". #1125: they
 * did not. This read summary.json alone, which on `status.openai.com` is a fluctuating subset of
 * components.json (25 of 34 when measured 2026-07-28), so a component AIWatch already tracked
 * false-alerted as new the moment it rotated into that window (`Images` 2026-07-22, `Sora` 2026-07-27)
 * — while a component outside the window could never alert at all, the miss the detector exists for.
 *
 * A narrower list (components.json unreadable ⇒ summary.json's window) costs only DELAY, not a false
 * alert: `TRACKED_COMPONENT_IDS` filters the alert, so whatever a short list later reports as new is by
 * construction something AIWatch does not track — a correct alert, arriving when the component rotates
 * into view. That is why nothing here tries to detect or defer a degraded cycle.
 *
 * Entries without a string `id` ARE dropped, because that one is not a delay: what this returns is
 * written to `component-seen:{apiUrl}`, a key with no TTL, and `JSON.stringify` turns an `undefined` id
 * into `null`, which no later `seen.has()` can match — recording one would make the alert fire every
 * cron tick forever, naming `undefined`. `name` is required to be a string for the same reason in
 * miniature (the alert body renders it), but it is the id that the snapshot matches on. A dropped entry
 * is simply not "seen", so it alerts once, correctly, if the payload shape recovers.
 */
export function buildPageComponents(
  prefetched: Map<string, { summary?: { components?: Array<{ id: string; name: string; status: string }> }; componentsFetch?: PageComponentsFetch }>,
): Record<string, PageComponent[]> {
  const out: Record<string, PageComponent[]> = {}
  for (const [apiUrl, data] of prefetched) {
    const fetched = data.componentsFetch?.ok ? data.componentsFetch.components : undefined
    const summary = data.summary?.components
    let comps = pickBreakdownComponents(summary, fetched)
    if (!Array.isArray(comps) || comps.length === 0) continue
    let valid = recordableComponents(comps, apiUrl)
    // components.json served entries but NONE are recordable (a schema rename, `name: null`, bare
    // strings). `fetchPageComponents` already routes an empty payload to the summary fallback for
    // exactly this reason — a successful transport carrying nothing usable must not suppress it — and
    // the same reasoning has to hold here, one level down: a well-formed summary list was in hand the
    // whole time, and dropping the page instead blinds the detector for as long as the provider keeps
    // serving that shape.
    if (valid.length === 0 && comps !== summary && Array.isArray(summary) && summary.length > 0) {
      console.warn(`[buildPageComponents] ${apiUrl}: components.json carried ${comps.length} entries, none recordable — falling back to summary.json`)
      comps = summary
      valid = recordableComponents(comps, apiUrl)
    }
    if (valid.length === 0) continue
    out[apiUrl] = valid.map((c) => ({ id: c.id, name: c.name }))
  }
  return out
}

/**
 * #1481 — the Rootly page's components, in the same shape and for the same detector as
 * `buildPageComponents`.
 *
 * That function is keyed by `apiUrl` and built from the summary/components.json prefetch, so a
 * `rootlyFeed` service — which sets `apiUrl: null` and arrives as a scraped feed in KV — is outside
 * it by construction, and this page has never had a `component-seen:` snapshot.
 *
 * This does NOT retro-detect `Vibe`: the first cycle bootstraps the whole roster silently, as
 * `diffPageComponents` does for every page. It arms the page for the NEXT component.
 *
 * Keyed by `statusUrl`, which shares the `component-seen:` namespace with the `apiUrl` keys.
 * `rootly-page-components.test.ts` asserts no `apiUrl` equals this `statusUrl`.
 *
 * Reads the ONE feed key the scraper writes, so it describes one page. A second Rootly page would
 * need a per-service key first — this returns that page's components under whichever rootly service
 * names it, and there is exactly one.
 */
async function readRootlyPageComponents(
  kv: KVNamespace | undefined,
): Promise<Record<string, PageComponent[]>> {
  const config = SERVICES.find((s) => s.rootlyFeed)
  if (!kv || !config) return {}
  let raw: string | null
  try {
    raw = await kv.get(MISTRAL_FEED_KV_KEY)
  } catch (err) {
    console.warn('[readRootlyPageComponents] feed read failed:', err instanceof Error ? err.message : err)
    return {}
  }
  if (!raw) return {}
  let stored: StoredRootlyFeed
  try {
    stored = JSON.parse(raw) as StoredRootlyFeed
  } catch (err) {
    console.warn('[readRootlyPageComponents] feed parse failed:', err instanceof Error ? err.message : err)
    return {}
  }
  const comps = stored?.feed?.components
  if (!Array.isArray(comps)) return {}
  const valid = recordableComponents(comps, config.statusUrl)
  if (valid.length === 0) return {}
  return { [config.statusUrl]: valid.map((c) => ({ id: c.id, name: c.name })) }
}

/**
 * #1481 — the status pages offered to the #992 detector this cycle, keyed by page.
 *
 * The cron's prefetch covers the `apiUrl` pages; the Rootly page has to be read from KV. Both legs
 * are gated on the same `stale` cycle, so detection never runs on a fresh-cache tick for one kind
 * of page and not the other.
 *
 * This is the whole decision, as one exported value, so a test can assert which pages get diffed
 * without standing up the cron entry point.
 */
export async function collectDetectablePages(
  kv: KVNamespace | undefined,
  prefetched: Record<string, PageComponent[]>,
  stale: boolean,
): Promise<Record<string, PageComponent[]>> {
  if (!stale) return {}
  return { ...prefetched, ...(await readRootlyPageComponents(kv)) }
}

/** #1125 — the entries of a page's component list that can safely be written to `component-seen`.
 *  Widened to `unknown[]` deliberately: `pickBreakdownComponents` TYPES the componentsUrl branch by an
 *  unchecked cast, so the entries are only as well-formed as the provider's payload. */
function recordableComponents(comps: unknown, apiUrl: string): PageComponent[] {
  const list = comps as unknown[]
  const valid = list.filter((c): c is PageComponent =>
    typeof (c as PageComponent | null)?.id === 'string' && (c as PageComponent).id.length > 0 &&
    typeof (c as PageComponent).name === 'string')
  if (valid.length !== list.length) {
    console.warn(`[buildPageComponents] ${apiUrl}: dropped ${list.length - valid.length} of ${list.length} components without a string id/name (first 5): ${JSON.stringify(list.filter((c) => !valid.includes(c as PageComponent)).slice(0, 5))}`)
  }
  return valid
}

/** #802 — minimum days of AIWatch coverage before a service is eligible for the Reliability Ranking. */
export const MIN_COVERAGE_DAYS = 30

export const hasSufficientCoverage = (s: { coverageDays?: number }): boolean =>
  s.coverageDays == null || s.coverageDays >= MIN_COVERAGE_DAYS

/** #1006 — the uptime window AIWatch presents and scores on, computed by us from the provider's own
 *  records. #1110 — this constant governs the Atlassian + incident.io branch ONLY (the two reads at the
 *  `parseUptimeData` / `computeIncidentIoUptime` call sites): `parseBetterStackUptime`, the Instatus
 *  paths carry their own `windowDays = 30` default and never import it,
 *  and `platform_avg` narrows its denominator per resource. So do NOT read this as "one window for
 *  every service" — that claim was retracted; see `/methodology` §3 and status-determination.md. */
export const UPTIME_WINDOW_DAYS = 30


/** #809 — id → static `addedAt` ISO date, only for services that carry one. Persisted per-service into
 *  the monthly archive (`/api/report`) so the report-side coverage gate (aiwatch-reports#45) can detect
 *  a service added mid-month by comparing this STATIC date to the report month — `coverageDays` (live,
 *  now-relative) is unusable for a historical month. Absent id = established service = full coverage. */
export const SERVICE_ADDED_AT: Record<string, string> = Object.fromEntries(
  SERVICES.filter((s) => s.addedAt).map((s) => [s.id, s.addedAt as string]),
)

/** #802 — whole days AIWatch has monitored a service, from its `addedAt` date. null when `addedAt` is
 *  absent (an established service → treated as full coverage). Floor of (now − addedAt) in days, never
 *  negative; null on an unparseable date (fail-open: no coverage gate). Pure — unit-tested. */
export function coverageDaysFrom(addedAt: string | undefined, nowIso: string): number | null {
  if (!addedAt) return null
  const ms = Date.parse(nowIso) - Date.parse(addedAt)
  if (Number.isNaN(ms)) return null
  return Math.max(0, Math.floor(ms / 86_400_000))
}

/** #909 — did a service exist during the archive month? A service added AFTER the month never
 *  existed in it; a post-month archive REBUILD (which reads the current services:latest roster)
 *  would otherwise inject it with null month data, leaking into a historical report's monitored
 *  count / "zero incidents" line / uptime+latency tables. Compares the static `addedAt` DATE to the
 *  month's last day (both `YYYY-MM-DD`, lexicographic — slice guards an ISO datetime `addedAt`).
 *  Absent `addedAt` (established service) and genuine mid-month adds (`addedAt ≤ month-end`) are KEPT;
 *  only post-month additions are dropped. Fail-open: a malformed `addedAt` is kept. Pure — unit-tested. */
export function existedInMonth(addedAt: string | undefined, monthEndDate: string): boolean {
  if (!addedAt) return true
  const date = addedAt.slice(0, 10)
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return true // malformed → fail-open (keep, never silently drop a real service)
  return date <= monthEndDate
}

/** id → ISO date a service was removed from SERVICES. */
export const SERVICE_REMOVED_AT: Record<string, string> = {
  characterai: '2026-12-06', // #2127 — no readable official status source
}

/** Does the archive for `period` (`YYYY-MM`) leave a removed service out? From the removal month on. */
export function removedByMonth(removedAt: string | undefined, period: string): boolean {
  return removedAt != null && removedAt.slice(0, 7) <= period
}

/** #983 — does this incident's title match one of the provider's machine-emitted auto-monitor titles?
 *  Pure. Exact (anchored) patterns only — see `ServiceConfig.autoMonitorTitles`. A service with no
 *  patterns can never tag, so this is opt-in per service. Unit-tested. */
export function isAutoMonitorIncident(inc: Pick<Incident, 'title'>, config: Pick<ServiceConfig, 'autoMonitorTitles'>): boolean {
  const patterns = config.autoMonitorTitles
  if (!patterns || patterns.length === 0) return false
  const title = inc.title.trim()
  return patterns.some((re) => re.test(title))
}

/** #983 — stamp `autoMonitor` on every machine-emitted incident. Applied ONCE, to the ServiceStatus
 *  `fetchService` returns, so it survives every parse branch, `filterIncidents`, `includeUntaggedIncidents`
 *  (which re-adds from the RAW parsed array and would bypass a tag stamped inside filterIncidents) and
 *  the aistudio/xAI source merges. It never touches `title` — the #940 review Critical: a title rewrite
 *  before `filterIncidents` drops the incident wholesale when an `incidentKeywords` token lives in the
 *  title. Returns the SAME array reference when nothing matched, so untagged services allocate nothing. */
export function tagAutoMonitorIncidents(incidents: Incident[], config: ServiceConfig): Incident[] {
  if (!config.autoMonitorTitles?.length || incidents.length === 0) return incidents
  let tagged = false
  const out = incidents.map((inc) => {
    if (!isAutoMonitorIncident(inc, config)) return inc
    tagged = true
    return { ...inc, autoMonitor: true }
  })
  return tagged ? out : incidents
}

/** #1032 — can the id-keyed exclude-bypass ever fire for this service? It needs all three: an
 *  `incidentExclude` to veto an incident in the first place, a `statusComponentIds` badge group to
 *  intersect against, and an incident.io page to read `component_impacts` from. The membership is
 *  pinned by `openai-login-attribution.test.ts`, so a config edit that widens or empties it fails loudly.
 *
 *  ONE predicate for EVERY end — the fetch gate (does this service need the page HTML?) and both
 *  readers (`filterIncidents`' #1032 exclude-bypass and `filterByComponentStatus`' #1104 active-keep).
 *  Encoding it per-site is how they silently drift apart into a bypass that never fires: the fetch side
 *  stops supplying `componentIds` and a reader just... never matches, with no error. Same
 *  fix-the-called-path lesson as #966. */
export function canIdBypass(config: ServiceConfig): boolean {
  return !!(config.incidentIoComponentId && config.incidentExclude?.length && config.statusComponentIds?.length)
}

/** #1032/#1038 — does the provider's own tagging place this incident in THIS service's badge group?
 *  The provider tagging an incident onto a component WE badge is the provider asserting it affects us,
 *  and that outranks any title-string guess: a substring `incidentExclude` veto (#1032) OR a title-token
 *  `incidentKeywords` miss (#1038, e.g. `gpt-4o-mini high error rate` tagged onto every API-group
 *  component yet carrying no `'api'` token). ID-keyed, never name-keyed — names collide across product
 *  groups on a shared page (the two "Login" on status.openai.com). `componentIds` is tagged at the
 *  source by `attachIncidentIoComponentIds` from the page HTML's `component_impacts`; absent ⇒ false ⇒
 *  the caller's pre-existing behaviour (fail-closed on a missing/shape-changed page). Gated on
 *  `canIdBypass`, so `config.statusComponentIds` is non-empty here. ONE
 *  primitive for every incident.io-path reader on the id axis (`feedback_shared_primitive_over_parallel_copies`): the
 *  #1032 exclude-bypass, the #1038 keyword-augment, and the #1104 active-keep all ask this one question. */
export function incidentTagsOwnBadge(inc: Incident, config: ServiceConfig): boolean {
  if (!canIdBypass(config) || !inc.componentIds?.length) return false
  const badgeIds = config.statusComponentIds!
  return inc.componentIds.some((id) => badgeIds.includes(id))
}

/** #1669 — incidents tagged ONLY to `config.referenceComponentIds`. Untagged ⇒ never reference. */
export function referenceIncidentsOf(
  incidents: Incident[],
  config: ServiceConfig,
  pageComponents: Array<{ id: string; name: string }>,
): Incident[] {
  const ids = config.referenceComponentIds
  if (!ids?.length) return []
  const listed = pageComponents.filter((c) => ids.includes(c.id))
  const names = new Set(listed.map((c) => c.name.toLowerCase()))
  const nameOf = new Map(listed.map((c) => [c.id, c.name]))
  return incidents.filter((inc) => {
    const tagged = inc.componentNames ?? []
    if (tagged.length > 0) {
      if (!tagged.every((n) => names.has(n.toLowerCase()))) return false
      return (inc.componentIds ?? []).every((id) => ids.includes(id))
    }
    const taggedIds = inc.componentIds ?? []
    return taggedIds.length > 0 && taggedIds.every((id) => nameOf.has(id))
  }).map((inc) => (inc.componentNames?.length ? inc : { ...inc, componentNames: inc.componentIds!.map((id) => nameOf.get(id)!) }))
}

/** The component name(s) an Instatus card's uptime is read from: the single `statusComponent`, or with
 *  `uptimeOverDisplayComponents` the names of the `displayComponentIds` found on this page's own
 *  component list. No id resolving (or no set to widen to) falls back to `statusComponent` and warns. */
export function instatusUptimeScope(
  config: Pick<ServiceConfig, 'id' | 'statusComponent' | 'displayComponentIds' | 'uptimeOverDisplayComponents'>,
  pageComponents: ReadonlyArray<{ id: string; name: string }>,
): string | string[] | undefined {
  if (!config.uptimeOverDisplayComponents) return config.statusComponent
  if (!config.displayComponentIds?.length) {
    console.warn(`[fetchService] ${config.id} sets uptimeOverDisplayComponents but has no displayComponentIds — uptime stays on statusComponent "${config.statusComponent}"`)
    return config.statusComponent
  }
  const names = config.displayComponentIds
    .map((id) => pageComponents.find((c) => c.id === id)?.name)
    .filter((n): n is string => !!n)
  if (names.length > 0) return names
  console.warn(config.statusComponent
    ? `[fetchService] ${config.id} uptimeOverDisplayComponents: no displayComponentIds resolved to a component name — falling back to statusComponent "${config.statusComponent}"`
    : `[fetchService] ${config.id} uptimeOverDisplayComponents: no displayComponentIds resolved to a component name and no statusComponent is set — NO uptime this cycle`)
  return config.statusComponent
}

export function filterIncidents(incidents: Incident[], config: ServiceConfig): Incident[] {
  const { incidentKeywords, incidentExclude, incidentComponents } = config
  return incidents.filter((inc) => {
    const title = inc.title.toLowerCase()
    if (incidentExclude?.some((kw) => title.includes(kw.toLowerCase()))) {
      // Bypass exclude when the incident explicitly lists this service's component.
      // Prevents e.g. "claude.ai and API unavailable" from being dropped from the
      // Claude API service just because the title matches the 'claude.ai' exclude
      // pattern (#359).
      if (config.statusComponent) {
        const compLower = config.statusComponent.toLowerCase()
        const incCompNames = (inc.componentNames ?? []).map((n) => n.toLowerCase())
        if (incCompNames.some((n) => n.startsWith(compLower))) return true
      }
      // #1032 — the same bypass on an ID axis, for a service scoped by `statusComponentIds` rather than
      // a `statusComponent` NAME. openai sets no `statusComponent`, so the branch above never runs for
      // it: its 'login' exclude vetoed by title an incident OpenAI itself had tagged onto the API-group
      // Login component, and the openai card showed `degraded` (badge = statusComponentIds worst-of)
      // with an empty incident list. A name-keyed fix could not have been added either — status.openai.com
      // carries TWO components both literally named "Login" (APIs group → openai, ChatGPT group →
      // chatgpt; verified live 2026-07-16 via components.json), so names cannot tell them apart and only
      // the ids can. When the provider tags an incident onto a component in OUR badge group, that is the
      // provider asserting it affects us: it outranks a title substring guess.
      //
      // `componentIds` is tagged at the source from the page HTML (`attachIncidentIoComponentIds`);
      // absent ⇒ no bypass ⇒ pre-#1032 behaviour, so a missing/shape-changed page fails CLOSED (the
      // fetch side warns when that happens — a silent revert to the bug is the failure mode here).
      // An incident only bypasses if its ids intersect this service's own badge group, so the #990
      // FedRAMP advisory cannot reach chatgpt/codex by its own `FedRAMP` component id — that id is in
      // no service's `statusComponentIds`. It CAN reach them via any other id the provider also tags
      // that we do badge. Pinned in both directions in `openai-login-attribution.test.ts`.
      if (incidentTagsOwnBadge(inc, config)) return true
      return false
    }
    // aistudio incidents are component-filtered at the parser
    // so the keyword filter — designed to disambiguate the shared gcloud Vertex
    // feed — doesn't apply and would drop legitimate Gemini events whose titles
    // don't mention "gemini" (e.g. "Batch API outage", "File API document
    // processing outage"). See #310.
    if (inc.id.startsWith('aistudio:')) return true
    // #683 — exact-component-name scoping for a SHARED status page where this is the only AIWatch
    // service but siblings' incidents leak (Junie on the shared JetBrains page: a Grazie-only incident
    // must NOT attribute to Junie). EXACT (case-insensitive) match, NOT substring, so 'AI Platform'
    // can't collide with the sibling 'AI Platform China'. An untagged incident (no componentNames)
    // matches nothing → dropped. Takes precedence over
    // incidentKeywords (a service sets one or the other).
    if (incidentComponents && incidentComponents.length > 0) {
      if (config.incidentComponentsKeepUntagged && (inc.componentNames ?? []).length === 0) return true
      const allow = new Set(incidentComponents.map((n) => n.toLowerCase()))
      return (inc.componentNames ?? []).some((n) => allow.has(n.toLowerCase()))
    }
    if (incidentKeywords && incidentKeywords.length > 0) {
      // #1038 Part A — id-positive scoping: keep an incident the provider tagged onto a component in
      // OUR badge group even when the TITLE carries no keyword token. incident.io returns `components: []`
      // (#1004), so for openai/chatgpt/codex the keyword match below is title-ONLY in practice — and a
      // model-named incident (`gpt-4o-mini high error rate`) has no `'api'`/region token, so it was
      // dropped here even though OpenAI tagged it onto every API-group component. That produced an
      // internal contradiction: `uptime30d` (read from `component_impacts`) fell for the outage while the
      // Score's Incidents/Recovery inputs (the FILTERED list) never saw it — every miss skewing the same
      // way (fewer incidents, better recovery, higher Score). The provider's own component tagging
      // outranks a title-token guess, the same evidence the #1032 exclude-bypass above already trusts.
      // Does NOT over-include: the billing/Login incident tags the CHATGPT-group Login (empty ∩ openai
      // badge), FedRAMP tags a component in no badge group — both stay dropped (pinned in the replay).
      if (incidentTagsOwnBadge(inc, config)) return true
      // Match against title OR affected component names
      const compNames = (inc.componentNames ?? []).map((n) => n.toLowerCase())
      return incidentKeywords.some((kw) => {
        const kwLower = kw.toLowerCase()
        return title.includes(kwLower) || compNames.some((n) => n.includes(kwLower))
      })
    }
    return true
  })
}

/** Normalize a title for `titleMap` lookup: lowercase + strip ALL whitespace. This matches the
 *  flexibility of the `autoMonitorTitles` regexes (`/i` + `\s*`), so a title the tagger matched is a
 *  title the map recognizes — otherwise a casing/spacing variant is tagged `autoMonitor` but NOT
 *  translated, silently surfacing the original (non-English) string downstream (#989 review). */
function normalizeTitleKey(s: string): string {
  return s.toLowerCase().replace(/\s+/g, '')
}

/**
 * #989 — rewrite non-English incident titles to English via a per-service `titleMap` (Moonshot's
 * Atlassian page emits Chinese titles). Applied to the OUTPUT of the incident pipeline — AFTER
 * filterIncidents / includeUntaggedIncidents / filterByComponentStatus — so every filter above still
 * matches the ORIGINAL title (incidentExclude, incidentKeywords, the #970 component guard read the
 * source string) while every downstream consumer (dashboard, RSS, Discord, the AI prompt,
 * flapSuppressionKey, the #827 corpus) sees the English one. This ordering avoids the #940 class of bug
 * (a title transform BEFORE the filter dropping incidents whose keyword tokens it destroyed).
 *
 * Match is case/whitespace-insensitive (`normalizeTitleKey`), aligned to the `autoMonitorTitles`
 * regexes so every tagged variant translates. An unmapped title passes through UNCHANGED — never
 * dropped. No `titleMap` → identity (same reference). ANY unmapped incident whose title still carries
 * CJK text warns loudly (not just `autoMonitor` ones — a real gateway incident arrives in Chinese too,
 * and its untranslated headline is the class most worth surfacing): the map is missing an entry and the
 * raw title would ship untranslated to the dashboard/RSS/Discord/AI prompt — a config gap made visible
 * rather than silent. Pure aside from that diagnostic; exported for unit testing.
 */
export function applyTitleMap(incidents: Incident[], config: ServiceConfig): Incident[] {
  const map = config.titleMap
  if (!map) return incidents
  const lookup = new Map<string, string>()
  for (const [k, v] of Object.entries(map)) lookup.set(normalizeTitleKey(k), v)
  return incidents.map((inc) => {
    const mapped = lookup.get(normalizeTitleKey(inc.title))
    if (mapped) return { ...inc, title: mapped }
    // Unmapped → pass through. A title still carrying CJK on a titleMap service is a config gap (a
    // variant the map lacks) — warn so it isn't silent, whether or not it was autoMonitor-tagged.
    if (/[㐀-鿿]/.test(inc.title)) {
      console.warn(`[applyTitleMap] ${config.id}: incident title not in titleMap — untranslated non-English text will surface${inc.autoMonitor ? ' (autoMonitor)' : ''}: ${JSON.stringify(inc.title)}`)
    }
    return inc
  })
}

/** #1104 — `${serviceId}:${incidentId}:${hourBucket}` already warned about in THIS isolate. Log
 *  throttle only; nothing reads it for a decision, so isolate recycling losing it is harmless (it just
 *  re-arms the warn). Hour-bucketed and deleted on the keep path so recurrence stays visible. */
const warnedMissingJoin = new Set<string>()
const missingJoinKey = (serviceId: string, incidentId: string) =>
  `${serviceId}:${incidentId}:${Math.floor(Date.now() / 3_600_000)}`

/** Test-only. The Set is module state, so without this a test asserting "the warn fired once" silently
 *  reads 0 the moment any earlier test drives the same (service, incident) through the drop — and a 0
 *  reads as "the warn stopped working", the very thing that assertion exists to catch. */
export function __resetMissingJoinWarnThrottle(): void { warnedMissingJoin.clear() }

/**
 * Two independent rules, in order:
 *   1. `scopeIncidentsToComponent` (#934/#1090, opt-in — `claude`, `cursor`) — drop any incident whose
 *      `componentNames` name no component in THIS service's badge group, regardless of the incident's
 *      status AND regardless of our own. Untagged ⇒ keep (fail-open).
 *   2. #228/#970 (not flag-gated) — when our component is `operational`, drop ACTIVE incidents, since
 *      providers like Anthropic bulk-link an incident to every component even when one is affected.
 *
 * #934 — rule 1, first version. The operational branch retained ALL resolved/monitoring incidents,
 * which cross-attributed a sibling-component-only incident to this service ONCE IT RESOLVED. `claude`
 * (Claude API) has no positive `incidentKeywords` — it relies on title-based `incidentExclude` + this
 * component-status guard — so a Claude-Code-only incident whose title names no exclude keyword (the
 * 2026-07-06 "Claude Tag seeing elevated GitHub operation failures", componentNames: ['Claude Code'])
 * stayed in claude's candidate set. While active it was hidden here (Claude API component operational
 * → drop unresolved); the moment it RESOLVED this guard kept it → it surfaced under Claude API + fired
 * a Claude-API-included recovery alert. #934 therefore scoped resolved/monitoring incidents by name.
 *
 * #1090 — but #934 put that check INSIDE the `componentStatus === 'operational'` gate, so it could
 * only ever run while our component was fine. Once `claude` was degraded by an unrelated incident the
 * early return skipped BOTH rules and a Claude-Code-only incident was attributed to Claude API again
 * (2026-07-20, verified in production). Rule 1 was hoisted above the gate and now applies to every
 * incident status; membership widened from `statusComponent` prefix-only to badge-group-or-prefix, so
 * one predicate (`inBadgeGroup`) answers this question for both rules. Extensionally identical for
 * `claude` today — its badge group resolves to ['claude api (api.anthropic.com)', 'claude api'], both
 * of which prefix-match. `cursor` sets `statusComponentIds` alongside a `statusComponent` name, so the
 * widening is live there — ids alone leave rule 1 inactive entirely (see the INACTIVE warn below).
 *
 * Rule 1 is default-off so a single-tenant service whose broad `statusComponent: 'API'` would wrongly
 * drop a specific-component incident (`fal` today) and keyword-scoped
 * siblings (claudeai/claudecode) are byte-unchanged in BOTH branches. Rule 2 is NOT flag-gated, so it
 * does apply to claudeai/claudecode — they set `apiUrl` + `statusComponentId` and so reach this guard.
 *
 * #970 — the active-drop rests on the premise "our component is operational ⇒ this incident is not
 * about us". That premise only holds when the incident degraded SOME component, i.e. `impact >= minor`
 * (Statuspage derives `impact` from the worst status of the components linked to the incident — unless
 * the provider sets an `impact_override`, the one case where `none` does not imply "nothing degraded").
 * For an `impact: none` incident there is no degraded sibling to contrast against, so "our component is
 * operational" carries zero information and the guard
 * discarded a genuine incident on every cron cycle — invisibly, because `buildIncidentAlerts` then saw
 * an empty list (no New alert) and the resolved path requires a prior New alert to fire. Runway's
 * 2026-07-08 "Aleph 2.0 delayed generations" (impact none, 23min) reached NEITHER Discord nor Slack,
 * yet surfaced on the dashboard once resolved (resolved incidents pass this guard). Every
 * component-scoped Statuspage service was exposed (18 of them at the time).
 *
 * So an ACTIVE incident survives an operational component on the NAME axis only when BOTH hold:
 *   1. `impact == null` (Statuspage `none`) — the provider itself claims no availability impact, and
 *   2. its `componentNames` name a component in THIS service's badge group.
 * Both are required on that axis. (#1104 adds a second, independent survival path on the ID axis —
 * `componentIds` ∩ this service's badge-group ids — which is impact-INdependent; see the comment at
 * the keep itself. Read the two as separate routes, not as extra clauses of this one.)
 * Anthropic's bulk-link — the #228 target — attaches 4 of 6 components, a strict
 * subset that DOES intersect the Claude API badge group, so (2) alone would regress #228; its impact is
 * always `minor`/`major`, so (1) is what separates the two. (2) then keeps a Billing/Support-only
 * `impact: none` incident (outside the badge group) from alerting. An UNTAGGED `impact: none` incident
 * is dropped rather than fail-open: on a shared page it would otherwise leak onto every sibling service.
 *
 * The `impact === null` ⇒ Statuspage `none` reading only holds for STATUSPAGE-sourced incidents (see
 * `parsers/statuspage.ts`, which maps anything outside {critical,major,minor} to null). Other parsers
 * (instatus/betterstack) also null out an UNMAPPED severity, where null means "unknown", not "none".
 * The sole call site is inside the statuspage `apiUrl` branch, so the invariant holds — keep it that way.
 *
 * Every drop here is a *silent* one — that silence IS
 * bug #970. So the two cases where we cannot actually judge are made observable rather than quiet:
 *   - badge group unresolvable (`components` empty / every configured id missing from the page) → we
 *     have nothing to match against, so FAIL OPEN (keep + warn). Dropping a real alert is worse than a
 *     phantom, the same trade `shouldHoldNewIncident` makes. A partially-resolved group is already
 *     surfaced by the #135 miss-check below (primary id → Discord; secondary ids → warn).
 *   - untagged `impact: none` → still dropped (shared-page leak), but warn so it is never invisible.
 */

export function filterByComponentStatus(
  incidents: Incident[],
  componentStatus: NormalizedStatus,
  config: ServiceConfig,
  components: Array<{ id: string; name: string }>,
  onGateDrop?: (incident: Incident) => void,
): Incident[] {
  if (!config.statusComponentId && !config.statusComponent) return incidents
  const ownComponent = config.statusComponent?.toLowerCase()
  const ids = badgeGroupIds(config)
  const badgeGroup = badgeGroupNames(config, components)
  // Ids were configured but NONE resolved (and no `statusComponent` name to fall back on) → the badge
  // group is empty for a reason we cannot distinguish from "matches nothing". Never silently drop on it.
  const unjudgeable = badgeGroup.size === 0 && ids.length > 0
  // Id-resolved names match exactly (same page, same strings); `statusComponent` is a PREFIX by the
  // #359 convention ('Claude API' must match the page's 'Claude API (api.anthropic.com)').
  const inBadgeGroup = (names: string[]) =>
    names.some(n => badgeGroup.has(n) || (ownComponent !== undefined && n.startsWith(ownComponent)))

  // #1090 — "does this incident involve MY component?" is independent of whether I am CURRENTLY
  // degraded, so this scoping runs BEFORE the operational gate below. #934 put the same question
  // inside that gate, so a sibling-component-only incident was scoped out only while our component
  // was operational: once `claude` was degraded by an unrelated incident, a Claude-Code-only one was
  // attributed to Claude API (2026-07-20 'Fable 5 requiring usage credits on Max plans', tagged
  // `Claude Code` alone). `claude` has no positive `incidentKeywords` and its title-based
  // `incidentExclude` names no keyword in that title, so nothing else stopped it — and since the
  // filtered list is passed on unchanged, it REACHES the card, the Score inputs (`score.ts`) and
  // `buildIncidentAlerts` (traced through the call graph; the wrong-service alert was not itself
  // observed). Opt-in for the reasons in types.ts. Untagged ⇒ ambiguous ⇒ keep.
  // No `!unjudgeable` term here — it could not change the outcome. This rule already requires
  // `ownComponent`, and `inBadgeGroup`'s `startsWith(ownComponent)` fallback is live whenever that is
  // truthy, so an empty badge group can never make the predicate reject everything. (NOT because
  // `badgeGroupNames` always seeds the set with `statusComponent`: its `displayAllComponents` branch
  // returns before that line. No service can reach the gap today — cerebras is the only such shape
  // and sets no `statusComponent` — but the guarantee comes from the prefix fallback, not the seed.)
  const scoped = config.scopeIncidentsToComponent && ownComponent
    ? incidents.filter(i => {
        const names = (i.componentNames ?? []).map(n => n.toLowerCase())
        return names.length === 0 || inBadgeGroup(names)
      })
    : incidents

  // #1090 — the operational branch drops on a self-consistent premise ("we are fine ⇒ not ours").
  // Scoping while we are DEGRADED has no such premise: something is wrong with us and we may have
  // just discarded the only record of it. A degraded badge with an empty incident list is the exact
  // state #1032 filed as a bug, so make the contradiction observable rather than shipping it quietly
  // (#970/#983: a judgement drop must never be silent).
  if (config.scopeIncidentsToComponent && componentStatus !== 'operational' && incidents.length > 0 && scoped.length === 0) {
    console.warn(`[filterByComponentStatus] #1090 ${config.id}: component is ${componentStatus} but component-scoping dropped all ${incidents.length} candidate incident(s) (${incidents.map(i => `${i.id}:[${(i.componentNames ?? []).join('|')}]`).join(', ')}) — a non-operational badge with no incident left to explain it`)
  }
  // A service that opts in with ids but no `statusComponent` NAME silently gets no scoping at all
  // (`openai` is shaped that way today, so this is a realistic next opt-in). Warn rather than no-op.
  // Only that shape reaches here: with NEITHER an id nor a name the early return above already left.
  if (config.scopeIncidentsToComponent && !ownComponent) {
    console.warn(`[filterByComponentStatus] #1090 ${config.id}: scopeIncidentsToComponent is set but no statusComponent NAME is configured — component scoping is INACTIVE for this service`)
  }

  if (componentStatus !== 'operational') return scoped
  return scoped.filter(i => {
    const names = (i.componentNames ?? []).map(n => n.toLowerCase())
    // An active incident survives an operational component by ONE of two independent routes: the ID
    // axis (#1104, immediately below — impact-independent) or the NAME axis (#970, further down —
    // `impact: none` + a badge-group name). Neither implies the other.
    if (i.status !== 'resolved' && i.status !== 'monitoring') {
      // #1104 — the provider tagged this incident onto a component in OUR badge group, so it WAS ours.
      // "We are operational now" is not evidence it never was: an impact window can CLOSE while the
      // incident stays open. Observed 2026-07-21 on openai — `Images` (a badge component) ran
      // partial_outage 12:25→13:31Z on an incident still `identified` at 14:16Z. Dropping it there
      // removed an incident we had already alerted on at 12:33Z, so the is-down page the alert's tweet
      // draft links to rendered "Is OpenAI Down? Operational" with nothing to explain it, for the whole
      // remaining window. Same evidence the #1032 exclude bypass already trusts, which `filterIncidents`
      // acts on one step earlier and this gate then discarded — so it is gated on the SAME `canIdBypass`
      // predicate, per its "ONE predicate for BOTH ends" rule, rather than re-deriving the shape here.
      //
      // Deliberately ABOVE the `impact !== null` drop: the keep is impact-INdependent. A provider's
      // per-component impact RECORD outranks the incident-level impact field — the record is what says
      // it touched us. ID-keyed, not name-keyed: names collide across product groups on a shared page
      // (two "Login" on status.openai.com — the #1032 finding); `componentNames` is a bare tag with no
      // impact window, so keying on it would readmit the over-tagging this rule exists to filter (#228).
      // `incidentTagsOwnBadge` is the shared id-axis primitive (#1032/#1038): `componentIds ∩
      // statusComponentIds`, gated on `canIdBypass`. It matches `statusComponentIds!` where the older
      // inline form read `badgeGroupIds(config)` — provably the same set on THIS path (`canIdBypass`
      // requires `statusComponentIds?.length`, so `badgeGroupIds` never falls through to
      // `[statusComponentId]` here), so the consolidation is behaviour-preserving, not a widening.
      //
      // `unjudgeable` is a NAME-resolution failure — every configured id missing from the page's
      // component list, which `badgeGroupNames` can only reach for an id-configured service (it seeds
      // the set with `config.statusComponent`, so a name-configured one never qualifies). It does not
      // apply on this axis: the id intersection needs no resolved name, so a
      // match here is a verdict, not a guess. The BADGE is untouched either way — `svcStatus` is resolved
      // BEFORE this filter runs and merely passed in as `componentStatus`; nothing downstream re-derives
      // status from the returned array. That ORDERING is the guarantee, not any property of this code.
      if (incidentTagsOwnBadge(i, config)) {
        // Re-arm the drop warn below: a later cycle whose join breaks again is a NEW event, not a
        // repeat of the one already logged.
        warnedMissingJoin.delete(missingJoinKey(config.id, i.id))
        return true
      }
      if (i.impact !== null) {
        // #1104 — a MISSING id-join is not a negative verdict, and the two are structurally distinct:
        // `attachIncidentIoComponentIds` writes `componentIds` only when the join produced ids (never an
        // empty array), so absent ⇒ we never got evidence, present-but-no-intersection ⇒ the provider
        // says it is a sibling's. Only the first is a guess, so only the first warns. The call-site warn
        // (`fetchService`) cannot cover this: it is `!tagged.some(...)`, so ONE joining incident silences
        // the whole cycle — and the join is partial in normal operation (measured under #1032 at that
        // call site). Without this line the #1104 keep
        // fails exactly the way #1104 itself failed: silently, with the card back to green and nothing
        // in the logs to distinguish it. What this line does NOT tell you is whether the miss is
        // SYSTEMIC (the HTML was absent or its shape drifted, so nothing joined) or isolated to this
        // one incident — this function cannot see that from here, and the `[fetchService]` warn only
        // fires when NOTHING joined, i.e. never in the common partial-join case. A known limitation,
        // written down rather than left to be rediscovered.
        //
        // The Set is module state and there are MANY isolates, so the real rate is one line per
        // (service, incident, hour) PER ISOLATE, not one per hour. Every failure mode of the throttle
        // is fail-open (more logging), which is the correct direction for a diagnostic.
        //
        // Throttled, NOT silenced. This runs inside `fetchAllServices`, which runs on EVERY /api/status
        // request — not once per cron tick — so an unjoinable open incident would otherwise emit a line
        // per request per service (~1440/day for one polling tab). The key carries an HOUR bucket rather
        // than being permanent: "is this still happening at 16:00?" has to remain answerable, which a
        // once-per-isolate-ever line cannot answer. The keep path also DELETES the key, so a
        // drop → keep → drop transition re-warns instead of going quiet on the second drop — which is
        // the harmful one, since by then the incident is already alerted on and already on the card.
        if (canIdBypass(config) && !i.componentIds?.length && !warnedMissingJoin.has(missingJoinKey(config.id, i.id))) {
          if (warnedMissingJoin.size >= 500) warnedMissingJoin.clear()
          warnedMissingJoin.add(missingJoinKey(config.id, i.id))
          console.warn(`[filterByComponentStatus] #1104 ${config.id}: dropping active incident ${i.id} — it joined NO component_impacts row from the HTML we had this cycle, so the evidence is MISSING, not negative, and the id keep could not judge it`)
        }
        // LIMITATION, by decision. Both the keep and the warn are gated on `canIdBypass` — because
        // per-component impact WINDOWS are the evidence the keep needs,
        // and only incident.io publishes them. But the failure #1104 filed (an incident we already
        // alerted on vanishing from the card while the alert's link reads Operational) is not
        // openai-specific: for the other services reaching this gate, `keepCarriedOpenIncidents`
        // (#1922) restores an incident we already carried. Widening the warn alone would emit a line on
        // every ordinary #970 drop, which is the normal case for them and would bury the signal.
        if (!canIdBypass(config) || !i.componentIds?.length) onGateDrop?.(i)
        return false
      }
      if (unjudgeable) {
        console.warn(`[filterByComponentStatus] #970 ${config.id}: badge group unresolvable (${ids.join(',')}) — keeping impact:none incident ${i.id} rather than dropping it silently`)
        return true
      }
      // `names` empty ⇒ `some()` is false ⇒ untagged. Warn: we cannot attribute it, so the drop is a
      // guess, not a verdict. A TAGGED non-match (e.g. Billing-only) is a confident drop — no warn.
      if (names.length === 0) {
        console.warn(`[filterByComponentStatus] #970 ${config.id}: dropping UNTAGGED impact:none incident ${i.id} (no componentNames to attribute it by)`)
        return false
      }
      // #1038 Part B — the NAME axis is INVALID for a `canIdBypass` service, so never fall back to it.
      // These services are id-scoped precisely because their component NAMES collide across product
      // groups on a shared page (the two "Login" on status.openai.com — the #1032 finding), so a
      // name-match here would re-open the exact mis-attribution #1032 removed, through a different door:
      // the #1104 id-keep above is the ONE positive-attribution route for such an incident to survive
      // (the `unjudgeable` fail-open one branch up is the only other, a degenerate safety keep), and
      // reaching this line means it did not match — the provider's own tagging says this is a sibling's.
      // Fail closed.
      //
      // Inert today (no live change): incident.io returns `components: []` (#1004), so openai carries no
      // `componentNames` and the untagged drop above already fired — this line is unreachable for every
      // canIdBypass service right now. It is defence for the latent route:
      // `attachIncidentIoComponentNames`/`resolveComponentNames` (#1047) defer to the API, so a restored
      // `components`/`affected_components` field would give a ChatGPT-only Login incident
      // `componentNames: ['Login']`, and without this guard `inBadgeGroup` would name-match openai's badge
      // group. The NAME match below therefore serves ONLY the OTHER (non-`canIdBypass`) services that
      // reach this line — none of them carries the cross-product-group name collision (status.openai.com's
      // two "Login") that makes the name axis unsafe, so for them a name match is sound.
      // Two structurally distinct drops collapse onto this gate, mirroring the `impact !== null` split
      // above: a present-but-non-intersecting `componentIds` is a provider VERDICT (a sibling's — drop
      // silently, like the #1104 tagged-non-match), but an ABSENT `componentIds` is MISSING evidence — the
      // HTML join failed, so the id-keep never got its chance. An impact:none incident whose join failed
      // can still be OURS (an impact window closes while the incident stays open — the #1104 premise), so
      // dropping it silently is the exact #1104 silent-loss mode on the impact:none path. It must WARN, not
      // vanish (#970/#983: a judgement drop is never silent) — same throttle + key as the `impact !== null`
      // branch above. The drop itself stays: names are genuinely ambiguous for these services, so we
      // cannot re-admit on the name axis — only the SILENCE on missing evidence is the defect. Inert today
      // (openai's `componentNames` is empty, so the untagged drop above fires first); reachable only via
      // the #1047 name-restore route.
      if (canIdBypass(config)) {
        if (!i.componentIds?.length && !warnedMissingJoin.has(missingJoinKey(config.id, i.id))) {
          if (warnedMissingJoin.size >= 500) warnedMissingJoin.clear()
          warnedMissingJoin.add(missingJoinKey(config.id, i.id))
          console.warn(`[filterByComponentStatus] #1038 ${config.id}: dropping impact:none active incident ${i.id} — the NAME axis is invalid for an id-scoped service and NO componentIds joined, so the evidence is MISSING not negative (the #1104 silent-loss mode on the impact:none path)`)
        }
        return false
      }
      return inBadgeGroup(names)
    }
    // resolved/monitoring: already scoped above when the service opts in (#1090), so nothing further.
    return true
  })
}

/** #1405 — the components a maintenance window must name to show on this service: its badge scope when
 *  another service reads the same status page or the page's incidents are scoped (#2239), else none. */
export function maintenanceScopeFor(config: ServiceConfig): string[] {
  const scopesIncidents = !!(config.incidentKeywords?.length || config.incidentComponents?.length)
  if (!scopesIncidents && !SERVICES.some((s) => s.id !== config.id && s.statusUrl === config.statusUrl)) return []
  return badgeGroupIds(config)
}

export function withoutReferenceOnlyWindows<W extends { componentNames: string[] }>(
  windows: W[],
  config: ServiceConfig,
  pageComponents: ReadonlyArray<{ id: string; name: string }>,
): W[] {
  const ids = config.referenceComponentIds
  if (!ids?.length) return windows
  const names = new Set(pageComponents.filter((c) => ids.includes(c.id)).map((c) => c.name))
  return windows.filter((w) => !(w.componentNames.length > 0 && w.componentNames.every((n) => names.has(n))))
}

/** #2105 — file each advisory-titled incident's worst status on this badge group, from the Statuspage
 *  update history and the incident.io page's `component_impacts`. Reads neither unless a title needs it. */
function attachBadgeComponentStatus(incidents: Incident[], badgeIds: string[], data: StatuspageResponse, html: string | undefined): Incident[] {
  if (badgeIds.length === 0 || !incidents.some((i) => isNonReliabilityAdvisory({ title: i.title }))) return incidents
  const filed = [...statuspageFiledStatuses(data), ...(html ? incidentIoFiledStatuses(html) : [])]
    .filter((f) => badgeIds.includes(f.componentId))
  return incidents.map((inc) => {
    if (!isNonReliabilityAdvisory({ title: inc.title })) return inc
    const worst = worstBadgeComponentStatus(...filed.filter((f) => f.incidentId === inc.id).map((f) => f.status))
    return worst ? { ...inc, badgeComponentStatus: worst } : inc
  })
}

/** The component ids this service's badge is scoped to (#970 helper) — `statusComponentIds` when set,
 *  else the single `statusComponentId`, else none (a `statusComponent`-name-only service). */
function badgeGroupIds(config: ServiceConfig): string[] {
  return config.statusComponentIds ?? (config.statusComponentId ? [config.statusComponentId] : [])
}

/**
 * The lowercased component NAMES that make up this service's badge group (#970 helper).
 * `statusComponentIds`/`statusComponentId` are page component IDs, while an `Incident` carries
 * component NAMES — so resolve ids → names through the page's component list. `statusComponent` is
 * already a name (a prefix by the #359 convention), so it joins the set directly. An id we cannot
 * resolve (component renamed/removed) contributes nothing; the caller distinguishes "resolved to
 * nothing" (unjudgeable → fail open) from "matched nothing" (a real non-membership verdict).
 */
export function badgeGroupNames(
  config: ServiceConfig,
  components: Array<{ id: string; name: string }>,
): Set<string> {
  // #992 — a DYNAMIC (displayAllComponents) service's badge group is EVERY shown component (all page
  // components minus componentDenylist), matching its #992 dynamic worst-of badge. Without this the
  // group would collapse to the single statusComponentId (Cerebras' Developer Console) and #970 would
  // silently drop an active impact:none incident naming any OTHER Cerebras model. The guard MIRRORS
  // resolveSvcStatus branch precedence exactly: a service with BOTH flags (BFL) resolves its BADGE via
  // the statusComponentIds worst-of (branch 2, NOT the 2.5 dynamic branch), so its keep-group must stay
  // the curated ids too — else the group would broaden past the badge and #970 would KEEP an impact:none
  // incident the curated badge doesn't cover. So dynamic-group ONLY when there's no statusComponentIds.
  if (config.displayAllComponents && !(config.statusComponentIds && config.statusComponentIds.length > 0)) {
    return new Set(components.filter(isLiveComponent(config)).map((c) => c.name.toLowerCase()))
  }
  const names = new Set<string>()
  for (const id of badgeGroupIds(config)) {
    const match = components.find(c => c.id === id)
    if (match) names.add(match.name.toLowerCase())
  }
  if (config.statusComponent) names.add(config.statusComponent.toLowerCase())
  return names
}

/**
 * Include untagged incidents when keyword-filtered service has no active incidents
 * but the service's status is non-operational. Checks component-specific status when
 * available to prevent cross-contamination (e.g., API incident on ChatGPT).
 */
export function includeUntaggedIncidents(
  filtered: Incident[],
  allIncidents: Incident[],
  config: ServiceConfig,
  components: Array<{ id: string; name: string; status: string }>,
  overallIndicator: string,
): Incident[] {
  if (filtered.some((i) => i.status !== 'resolved')) return filtered
  if (!config.incidentKeywords || config.incidentKeywords.length === 0) return filtered

  // Use component-specific status when available, otherwise overall page status
  const comp = config.statusComponent
    ? components?.find((c) => c.name.startsWith(config.statusComponent!))
    : config.statusComponentId
      ? components?.find((c) => c.id === config.statusComponentId)
      : null
  const badge = (config.statusComponentIds?.length ?? 0) > 1
    ? (components ?? []).filter((c) => config.statusComponentIds!.includes(c.id))
    : []
  const svcStatus = badge.length > 0
    ? (badge.every((c) => normalizeStatus(c.status) === 'operational') ? 'operational' : 'degraded')
    : comp
      ? normalizeStatus(comp.status)
      : normalizeStatus(overallIndicator)
  if (svcStatus === 'operational') return filtered

  const untagged = allIncidents.filter((inc) =>
    inc.status !== 'resolved' &&
    (inc.componentNames ?? []).length === 0 &&
    !config.incidentExclude?.some((kw) => inc.title.toLowerCase().includes(kw.toLowerCase()))
  )
  return [...filtered, ...untagged].sort((a, b) =>
    new Date(b.startedAt).getTime() - new Date(a.startedAt).getTime()
  )
}

/** #1212 — the 4xx codes that actually mean "this resource is gone", for the two legs that have no
 *  probe and no cross-validation to correct a wrong verdict. `classifyStatusPageFailure` maps EVERY
 *  4xx to dead-source, which is right for a JSON API where a 4xx is unambiguous; on these two it
 *  would also swallow 403/429 (a WAF challenge or rate limit aimed at our egress) and 408/451 — none
 *  of which say the URL died, and all of which would skip `trackFetchFailure` and disarm the #500
 *  persistent-failure alert. An explicit set says what the comment says. */
const GONE_STATUSES = new Set([401, 404, 410])

/** #1212 — how many of OUR incidents a leg publishes, applied after the keyword filter. Same figure
 *  the RSS parser used to enforce internally; the difference is that it now counts only entries this
 *  service actually owns, so a busy shared feed cannot truncate ours out of the list. */
const PUBLISHED_INCIDENT_CAP = 20

type StatusSourceFailureLog = StatusSourceReadFailure & {
  event: 'status_source_read_failure'
  serviceId: string
  latencyMs: number
}

function logStatusSourceReadFailure(failure: StatusSourceFailureLog) {
  console.warn(failure)
}

function statusSourceTransportErrorKind(error: unknown): StatusSourceReadFailure['errorKind'] {
  if (error instanceof Error && error.name === 'AbortError') return 'timeout'
  return error instanceof Error ? 'network' : 'unknown'
}

// Retry once on failure to reduce false-positive 'down' from transient network issues
// The retry uses a shorter timeout (3 s).
//
// `svcId` prefixes both log lines (#1212). Without it these were the only fetch logs in the file keyed
// on the URL alone, so filtering Workers Logs by a service id showed the caller's outcome line but not
// the attempt reasons above it — which is the half that says whether the source stalled or refused.
async function fetchWithRetry(
  url: string,
  { timeoutMs = 8000, svcId, tracker }: { timeoutMs?: number; svcId?: string; tracker: FetchTracker },
): Promise<Response> {
  const who = svcId ? `${svcId} ${url}` : url
  try {
    return await fetchTracked(url, timeoutMs, undefined, tracker)
  } catch (err) {
    // The reason is logged, not just the fact: "aborted at the timeout" (a stall) and "connection
    // reset in 200ms" (a block) call for different fixes, and attempt 1's reason is otherwise lost.
    console.warn(`[fetchWithRetry] first attempt failed for ${who}, retrying:`, err instanceof Error ? `${err.name}: ${err.message}` : err)
    await new Promise((r) => setTimeout(r, 1000))
    try {
      return await fetchTracked(url, Math.min(timeoutMs, 3000), undefined, tracker)
    } catch (retryErr) {
      console.error(`[fetchWithRetry] retry also failed for ${who}:`, retryErr instanceof Error ? `${retryErr.name}: ${retryErr.message}` : retryErr)
      throw retryErr
    }
  }
}

// ── Prefetched Atlassian API Data ──
// Services sharing the same status page (claude/claudeai/claudecode → status.claude.com;
// openai/chatgpt → status.openai.com) would otherwise each make 2 duplicate requests.
// Pre-fetching deduplicates these, saving 6 subrequests (36→30 base) and freeing
// budget for incident text enrichment scraping.

const readsProxy = (statusUrl: string) => SERVICES.some((s) => s.statusUrl === statusUrl && s.incidentIoProxy)

export async function fetchRosterAuditHtml(statusUrl: string, fetcher: (url: string) => Promise<Response>): Promise<string | null> {
  if (readsProxy(statusUrl)) return fetchIncidentIoProxyHtml(statusUrl, fetcher)
  const res = await fetcher(statusUrl)
  if (!res.ok) {
    console.warn(`[cron] roster audit: ${statusUrl} returned HTTP ${res.status} — skipping this page this cycle`)
    res.body?.cancel()
    return null
  }
  return res.text()
}

export async function fetchPrefetchHtml(statusUrl: string, tracker: FetchTracker): Promise<string | undefined> {
  if (readsProxy(statusUrl)) {
    return (await fetchIncidentIoProxyHtml(statusUrl, (u) => fetchTracked(u, 5000, undefined, tracker))) ?? undefined
  }
  try {
    const htmlRes = await fetchTracked(statusUrl, 5000, undefined, tracker)
    if (htmlRes.ok) return await htmlRes.text()
    htmlRes.body?.cancel()
  } catch (err) { console.warn(`[prefetch] HTML fetch failed for ${statusUrl}:`, err instanceof Error ? err.message : err) }
  return undefined
}

interface PrefetchedData {
  summary: StatuspageResponse
  incidents: StatuspageResponse | null
  uptimeHtml?: string  // Status page HTML for uptimeData parsing
  // #1389 — per-component uptime timelines fetched from `/uptime_showcase`, for an Atlassian page that
  // has moved them off the status document (`hasLazyUptimeShowcase`). ABSENT on a page still carrying
  // the inline blob, and on every non-Atlassian page — so its presence, not a service flag, is what
  // routes `fetchService` to it. Fetched ONCE per page here for the same reason `uptimeHtml` is:
  // claude/claudeai/claudecode share one status page and would otherwise ask for it three times.
  uptimeTimelines?: UptimeTimelines
  // #1125 — outcome of this page's `componentsUrl` (components.json) fetch, done ONCE per page here
  // instead of once per service. ABSENT = no service on this page configures a componentsUrl.
  // `{ok:false}` = it was configured and we could not read it (network / HTTP / parse / not an array),
  // which is what tells `fetchService` to fetch it itself, so a prefetch miss never narrows the badge.
  componentsFetch?: PageComponentsFetch
}

/** #1125 — a page's components.json fetch outcome. `ok:false` carries no reason: the reason is logged
 *  where it is known (the fetch site), and no consumer branches on it — they branch on readable-or-not. */
export type PageComponentsFetch = { ok: true; components: unknown } | { ok: false }

// ── Fetch Single Service ──
// For services without `apiUrl`, status is based on HTTP reachability of the status page (200 = operational).
// This may not reflect actual service outages if the status page itself remains up.

// #618 — read the browser-rendered Flashduty feed (pushed to KV by the deepseek-feed Action) and
// normalize it into a ServiceStatus. Returns null when the KV key is absent/expired/corrupt so the
// caller falls through to the frozen-mirror apiUrl path (which keeps incidentSourceStale). On a
// fresh feed the result intentionally DROPS the stale flag — the data is now live, not frozen.
async function readFlashdutyStatus(kv: KVNamespace, config: ServiceConfig, base: ServiceStatus, now: string): Promise<ServiceStatus | null> {
  let raw: string | null
  try {
    raw = await kv.get(DEEPSEEK_FEED_KV_KEY)
  } catch (err) {
    console.warn(`[fetchService] ${base.id} flashduty KV read failed:`, err instanceof Error ? err.message : err)
    return null
  }
  if (!raw) return null
  let parsed
  let fetchedAt: string | undefined
  try {
    const stored = JSON.parse(raw) as StoredFlashdutyFeed
    fetchedAt = stored.fetchedAt
    parsed = parseFlashdutyFeed(stored.feed, { primaryComponentId: config.flashdutyPrimaryComponentId })
  } catch (err) {
    console.warn(`[fetchService] ${base.id} flashduty parse failed:`, err instanceof Error ? err.message : err)
    return null
  }
  const result: ServiceStatus = {
    ...base,
    status: parsed.status,
    lastChecked: now,
    incidents: parsed.incidents,
    // #1006 — COMPUTED over the trailing 30 days from the feed's `component_impacts` intervals, like
    // every other source, so it's comparable across services on the same basis.
    // #1017 — todayWeightedOutageSec (the durable per-day archive input) rides the SAME
    // `flashdutyUptime` object as uptime30d, one spread, so the two can't drift apart.
    ...(parsed.flashdutyUptime != null
      ? { uptime30d: parsed.flashdutyUptime.pct, uptimeSource: 'official' as const, todayWeightedOutageSec: parsed.flashdutyUptime.todayWeightedOutageSec }
      : {}),
    // #1171 — status.deepseek.com's own "System status" page displays a rolling ~90-day uptime% per
    // component (confirmed live: a date-range picker labelled e.g. "Apr 2026 - Jul 2026"); surface it
    // as `uptimeReported` (worst-of the scoped roster) the same way BetterStack/Instatus do, but only
    // when it actually differs from our own 30-day figure — otherwise the two numbers side by side
    // would just be visual noise.
    ...(parsed.reportedUptime != null && parsed.reportedUptime !== parsed.flashdutyUptime?.pct
      ? { uptimeReported: parsed.reportedUptime, uptimeReportedDays: 90 }
      : {}),
    // #1390 — Flashduty publishes its own per-day record, the same class as Atlassian's buckets, so
    // the calendar owns every day and must not also paint individual incidents onto it.
    ...(Object.keys(parsed.dailyImpact).length > 0 ? { dailyImpact: parsed.dailyImpact, dailyImpactComplete: true } : {}),
    ...(parsed.components.length >= 2 ? { components: parsed.components } : {}),
  }
  // A FRESH feed (≤ soft-stale window) → no longer stale: strip the config's incidentSourceStale so
  // ranking/fallback re-include DeepSeek with trustworthy data. An AGING feed (older than the soft
  // window but not yet KV-expired) still serves its live badge/incidents but KEEPS incidentSourceStale
  // so the stale snapshot can't inflate the Score ranking until a fresh scraper push lands.
  const ageS = (Date.parse(now) - Date.parse(fetchedAt ?? '')) / 1000
  const fresh = Number.isFinite(ageS) && ageS <= DEEPSEEK_FEED_SOFT_STALE_S
  if (fresh) delete (result as { incidentSourceStale?: boolean }).incidentSourceStale
  return result
}

/** `mistral:feed` as `readRootlyStatus` uses it, or the phase at which it cannot be used. */
function decodeMistralFeed(raw: string | null, nowMs: number): { stored: StoredRootlyFeed } | { phase: 'absent' } | { phase: 'decode'; error: unknown } | { phase: 'shape' } {
  if (!raw) return { phase: 'absent' }
  let stored: StoredRootlyFeed
  try {
    stored = JSON.parse(raw) as StoredRootlyFeed
  } catch (error) {
    return { phase: 'decode', error }
  }
  if (!isStorableRootlyFeed(stored?.feed, SERVICES.find((c) => c.rootlyFeed)?.displayComponentIds, nowMs)) return { phase: 'shape' }
  return { stored }
}

/** #1510 Part E — the ids a readable `mistral:feed` lists as resolved, or null when `readRootlyStatus`
 *  could not read it. */
export function mistralFeedResolvedIds(raw: string | null, nowMs: number): Set<string> | null {
  const decoded = decodeMistralFeed(raw, nowMs)
  if (!('stored' in decoded)) return null
  return new Set(normalizeRootlyIncidents(decoded.stored.feed).incidents.filter((i) => i.status === 'resolved').map((i) => i.id))
}

// #1381 — read the browser-rendered Rootly feed (pushed to KV by mistral-reader) and
// normalize it into a ServiceStatus.
//
// Mistral is feed-ONLY: there is no apiUrl mirror to fall back to, because the Cloudflare managed
// challenge in front of the page refuses the Worker outright.
async function readRootlyStatus(kv: KVNamespace, config: ServiceConfig, base: ServiceStatus, now: string): Promise<{ status: ServiceStatus } | { failure: StatusSourceReadFailure }> {
  let raw: string | null
  try {
    raw = await kv.get(MISTRAL_FEED_KV_KEY)
  } catch (err) {
    console.warn(`[fetchService] ${base.id} rootly KV read failed:`, err instanceof Error ? err.message : err)
    return { failure: { source: 'rootly-feed', phase: 'transport', errorKind: 'unknown' } }
  }
  // The same rejection test the ingest endpoint applies, re-run at READ time: a value that got into KV
  // some other way (an older writer, a hand-edited key) must not be trusted just because it is stored.
  const decoded = decodeMistralFeed(raw, Date.parse(now))
  if (!('stored' in decoded)) {
    if (decoded.phase === 'decode') console.warn(`[fetchService] ${base.id} rootly feed JSON parse failed:`, decoded.error instanceof Error ? decoded.error.message : decoded.error)
    if (decoded.phase === 'shape') console.warn(`[fetchService] ${base.id} rootly feed in KV failed the storable check — ignoring`)
    return { failure: { source: 'rootly-feed', phase: decoded.phase } }
  }
  const stored = decoded.stored

  const norm = normalizeRootlyIncidents(stored.feed)
  // The uptime chart is read in the SAME scrape as the incidents: each incident takes its impact from
  // the chart day that names it, because the incident titles carry no severity.
  const up = computeRootlyUptime(stored.feed.uptime ?? [], config.displayComponentIds, Date.parse(now))
  // Filter BEFORE attributing. Scoping drops the page's non-API incidents,
  // and those components are outside `displayComponentIds`, so their chart days never enter
  // `up.days` — attributing them first counted every one of them as a lost read, permanently. The
  // published list is the filtered one either way, so this is also the only order in which the
  // counter describes the incidents we actually ship.
  const ours = scopeRootlyIncidents(norm.incidents, config.displayComponentIds, (untagged) => filterIncidents(untagged, config))
  const attributed = attachRootlyImpact(ours, up, rootlyWindowCutoffDay(Date.parse(now)))
  const todaySec = rootlyTodayWeightedOutageSec(up, Date.parse(now))
  // Whether the incident cap cost us days INSIDE the window — not whether it bit, which it does on
  // every run by design. See `rootlyWindowTruncated`.
  const truncated = rootlyWindowTruncated(stored.feed.coverage, norm.incidents, Date.parse(now))
  // Scoped diagnostics, not decoration: the page publishes timestamps only as English prose, so a
  // format change degrades silently into "fewer incidents". These counters are the only way that is
  // visible before the Score moves.
  // Only the INCIDENT-side counters are reported here, and that is not an omission. Every uptime
  // counter (`unreadableDays`, `unreadBars`, `incompleteComponents`, `missingComponents`,
  // `unreadableComponents`) and the withheld-figure case are conditions the storability gate above
  // already refused: a feed that reaches this line satisfied `pct != null`, which by construction
  // means all five are zero. They were printed here for a while, always as `=0`, next to a comment
  // claiming this warn was the operator's only signal for them — it never was. An unread chart's
  // signal is the ingest 400 and the Action's non-zero exit.
  //
  // What IS reachable is the incident side, which no gate covers: the page publishes timestamps only
  // as English prose, so a format change degrades silently into "fewer incidents".
  if (norm.unparsedTimestamps > 0 || norm.droppedIncidents > 0 || norm.unknownStatuses > 0
      || norm.unresolvedImpactedNames > 0 || attributed.unattributed > 0
      || stored.feed.coverage.fetched < stored.feed.coverage.listed
      || truncated) {
    console.warn(
      `[fetchService] ${base.id} rootly read: unparsedTimestamps=${norm.unparsedTimestamps} ` +
      `droppedIncidents=${norm.droppedIncidents} unknownStatuses=${norm.unknownStatuses} ` +
      `unresolvedImpactedNames=${norm.unresolvedImpactedNames} unattributedIncidents=${attributed.unattributed} ` +
      `incidents=${stored.feed.coverage.fetched}/${stored.feed.coverage.listed}` +
      (truncated ? ' — WINDOW TRUNCATED by the incident cap' : ''),
    )
  }

  const status = rootlyOverallStatus(stored.feed.components, config.displayComponentIds)
  // Scoped by the SAME ids as the badge. The breakdown card is an API-surface card (#761), so the
  // page's non-API components stay out of it; letting the card show a wider set
  // than the badge is derived from puts two different answers on one screen.
  const scope = config.displayComponentIds
  const components = stored.feed.components
    .filter((c) => !scope?.length || scope.includes(c.id))
    .map((c) => ({ id: c.id, name: c.name, status: mapRootlyComponentStatus(c.status) }))
    .filter((c): c is { id: string; name: string; status: 'operational' | 'degraded' | 'down' } =>
      c.status != null && !!c.name)

  const result: ServiceStatus = {
    ...base,
    status,
    lastChecked: now,
    // No `status === 'unknown'` guard here, and #1233 is not being ignored: the read-time
    // `isStorableRootlyFeed` above refuses every feed `rootlyOverallStatus` could answer `unknown`
    // for, so the guard was unreachable.
    incidents: attributed.incidents,
    // COMPUTED over the trailing 30 days from the chart's per-day downtime, weighted with the
    // SHARED table (major 1.0 / minor 0.3), so a Rootly figure is comparable with every other
    // source (#259/#1006). Withheld entirely when the read was incomplete — see computeRootlyUptime.
    // #1017 — `todayWeightedOutageSec` rides the SAME object as `uptime30d`, one spread, so the two
    // cannot drift apart. Without it `index.ts` writes a null counter every cycle and the calendar
    // this service will need after its NEXT migration has no durable input.
    ...(up.pct != null
      ? {
          uptime30d: up.pct,
          uptimeSource: 'official' as const,
          ...(up.windowDays != null && up.windowDays < 30 ? { uptimeWindowDays: up.windowDays } : {}),
          ...(todaySec != null ? { todayWeightedOutageSec: todaySec } : {}),
        }
      : {}),
    // Gated on the SAME completeness as the percentage. A lost tooltip leaves its day absent, and an
    // absent day renders as a clean one — the identical "every gap fails toward no downtime"
    // asymmetry, on a surface that also outranks the archive (`uptime-archive.ts`).
    // #1390 — same as Flashduty: `up.days` IS Rootly's own per-day record, so the calendar owns every
    // day. Stating it here is what keeps `days === 30` from deciding for this service the next time
    // someone touches its `calendarDays`.
    ...(up.pct != null && Object.keys(up.days).length > 0
      ? { dailyImpact: rootlyDayImpactMap(up.days), dailyImpactComplete: true }
      : {}),
    ...(components.length >= 2 ? { components } : {}),
  }

  // NO `incidentSourceStale` on this path, and the reason is worth recording because four review
  // rounds were spent on the opposite assumption.
  //
  // The flag was set while the migration had left us with no readable source at all. Once the feed
  // lands we CAN read the source, and the flag's own copy then becomes false: `/is-mistral-down`
  // renders "AIWatch can't currently read Mistral API's status source" directly beneath a badge
  // derived from that very feed. A public page contradicting itself is worse than a conservative
  // gate, and no read-completeness conjunction fixes it — the sentence is false whenever the read
  // SUCCEEDS, which is the common case.
  //
  // The flag is a CONFIG statement — "this service's source is unreadable, always" — and that is what
  // stopped being true. A per-cycle unreadable source is a different thing and is expressed
  // per-cycle: `isStorableRootlyFeed` refuses a feed it cannot fully read, this function returns
  // null, and the caller (#1510 Slice 2: after checking the active-incident overlay, which can
  // publish `down`/`degraded` with NO flag — see `readMistralActiveOverlay` below) publishes
  // `unknown` with `withUnreadFeedFlag` stamping `incidentSourceStale` on that RESPONSE when the
  // overlay does not raise the status either (`grep -n "if (overlay) return overlay"
  // worker/src/services.ts`) — which includes an overlay holding an in-scope incident whose `impact`
  // is `null`/`none`, not only an overlay with nothing in scope at all.
  //
  // Precedent agrees: junie (#1004), langsmith (#1066) and fireworks (#1198) each migrated status
  // sources and none took this flag — and #1007's title is literally "stop rendering an unreadable
  // source as an outage". The flag's remaining users are the two DeepSeek services, whose Flashduty
  // mirror really is frozen.
  return { status: result }
}

// #1510 Slice 2 — whenever the scrape feed could not be read (`readRootlyStatus` returned a failure;
// `grep -n "'status' in fed" worker/src/services.ts` — a readable feed is never this case),
// overlay the status from Mistral's public Rootly JSON API's ACTIVE incidents instead of publishing
// `unknown` outright.
//
// The mapping (critical/major → down, minor → degraded) mirrors `INCIDENT_IO_IMPACT_WEIGHTS`
// (`grep -n INCIDENT_IO_IMPACT_WEIGHTS worker/src/parsers/impact-weights.ts`: critical and major
// already share the full-outage weight) rather than inventing a new severity split for this one
// source. `impact: none`/unrecognised incidents do not raise the status (#1233) — `worstUnresolvedImpact`
// (`grep -n worstUnresolvedImpact worker/src/utils.ts`) only looks at each incident's own `impact`,
// never at a page-wide word.
//
// KNOWN LIMIT (#1510's own text, `gh issue view 1510`): unlike the scrape path (whose badge comes
// from COMPONENT status over `displayComponentIds`), this overlay has no component field to scope
// on — Rootly's public incident schema carries none — so the badge itself is set from the worst
// TITLE-filtered incident's impact. `filterIncidents` reads only `inc.title` here, never
// `inc.timeline[].text` (the update body) — an
// incident whose title names no excluded surface still raises the badge even when its body affects
// only a non-API one, pinned against the real 2026-09-29 case (`grep -n "known limit, see
// services.ts" worker/src/__tests__/mistral-active-overlay.test.ts`).
async function readMistralActiveOverlay(kv: KVNamespace, config: ServiceConfig, base: ServiceStatus, now: string): Promise<{ overlay: ServiceStatus | null; resolved: Incident[] }> {
  const filtered = filterIncidents(await readActiveOverlayList(kv, base.id), config)
  const activeIds = new Set(filtered.map((i) => i.id))
  // #1510 Part E — overlay incidents that have since left the active list, published as resolved.
  const resolved = filterIncidents(((await readOverlayResolutions(kv)) ?? []).map((r) => r.incident).filter((i) => i.status === 'resolved' && !activeIds.has(i.id)), config)
  const worst = worstUnresolvedImpact(filtered)
  if (worst == null) return { overlay: null, resolved } // impact none/unrecognised, or nothing survived the exclude filter
  const status: ServiceStatus['status'] = worst === 'minor' ? 'degraded' : 'down'
  return { overlay: { ...base, status, lastChecked: now, incidents: [...filtered, ...resolved], liveIncidentsActiveOnly: true }, resolved }
}

async function readActiveOverlayList(kv: KVNamespace, svcId: string): Promise<Incident[]> {
  let raw: string | null
  try {
    raw = await kv.get(MISTRAL_ACTIVE_OVERLAY_KV_KEY)
  } catch (err) {
    console.warn(`[fetchService] ${svcId} active-overlay KV read failed:`, err instanceof Error ? err.message : err)
    return []
  }
  if (!raw) return []

  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
  } catch (err) {
    console.warn(`[fetchService] ${svcId} active-overlay JSON parse failed:`, err instanceof Error ? err.message : err)
    return []
  }
  // Re-validated element-by-element, not just `Array.isArray`-trusted: a malformed element (hand
  // edit, older/future writer) must not reach `filterIncidents`, which throws on a non-string
  // `title` — a throw here is caught upstream as a transient fetch failure, which can publish a
  // green `operational` pill instead of `unknown` for a feed-ONLY service.
  return parsed.filter(isStorableOverlayIncident)
}

/** #689 — Classify a non-OK status-page API response (a real HTTP status from `summaryRes.status`).
 *  A 4xx means the page is gone / deactivated / misconfigured (the SOURCE is dead, not the service) →
 *  treat as a stale dead-source (operational, out of rankings), NOT degraded. A 5xx is transient → the
 *  existing trackFetchFailure → degraded path. (A genuine network error throws and is caught upstream,
 *  so it never reaches here; the defensive 0 → 'transient' only matters in tests.) Exported for testing. */
export function classifyStatusPageFailure(httpStatus: number): 'dead-source' | 'transient' {
  return httpStatus >= 400 && httpStatus < 500 ? 'dead-source' : 'transient'
}

/** #1268 — `JSON.parse` that answers "unreadable" instead of throwing, so a caller can ask about the
 *  payload rather than about control flow. Exported for testing. */
export function safeJsonParse(text: string): unknown {
  try { return JSON.parse(text) } catch { return null }
}

export function statuspageSummaryFailureReason(parsed: unknown): StatuspageParseFailure {
  return parsed === null ? 'statuspage-non-json' : 'statuspage-summary-unreadable'
}

/** #1268 — is this body actually an Atlassian Statuspage summary, as opposed to merely valid JSON?
 *  The question every consumer below assumes has been answered: `resolveSvcStatus` falls back to the
 *  overall indicator and `parseIncidents` returns `[]`, so an unrelated JSON body (a gateway error
 *  envelope, `{}`, a different API served at the same URL) yields a fabricated operational badge with
 *  an empty incident list — indistinguishable from a healthy provider, and exactly the #1268 verdict.
 *  Permissive by design: any ONE of the four documented top-level keys is enough, so a provider adding
 *  or dropping a field cannot make us declare a live page unreadable. Exported for testing. */
export function isStatuspageSummary(v: unknown): v is StatuspageResponse {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false
  const o = v as Record<string, unknown>
  // Tests each key's VALUE, not its presence. Presence alone admitted `{"status":"error","message":…}`
  // and `{"status":404}` — the commonest JSON error-envelope shape there is, and precisely what this
  // predicate exists to reject. Still permissive across keys: any ONE well-shaped field is enough, so a
  // provider adding or dropping a field cannot make us declare a live page unreadable, and incident.io
  // global pages (which serve `{components: []}` through the v2 compat API) pass on `components`.
  return (typeof o.page === 'object' && o.page !== null)
    || (typeof o.status === 'object' && o.status !== null)
    || Array.isArray(o.components)
    || Array.isArray(o.incidents)
}

/** #1268 — THE invariant, applied at a choke point rather than at each return.
 *
 *  `sourceUnknown` means the fetch leg could not read the source. Where the incident list is empty as a
 *  RESULT — the usual case — the Score, which reads the live `service.incidents` array and has no
 *  source-liveness input of its own, books an unread feed as a clean 30-day window: full Incidents +
 *  Recovery marks. Character.AI reached 75/100 ("good") that way.
 *
 *  #1234 — the list is NOT always empty here. The generic path has more than one incident source, and
 *  one can fail while another is read fine, so the flag can travel with rows we hold. Such a service
 *  still leaves the rankings, which is the intended outcome: what the failed leg carried is missing
 *  from the Score whether or not something else survived. Stated because the justification above reads
 *  as if an empty list were guaranteed, and it no longer is. No list of the shapes that reach it —
 *  the reachable set is `legFalseGreen` at the generic path's return, not a fact prose can hold.
 *
 *  Setting the ranking flag on the ONE branch that produced the reported bug would have left the class
 *  open — the 5xx return sits a few branches above it with an identical body, and the Instatus
 *  parse-failure return carries services that rank in the HIGH-confidence table. Tying the flag to the
 *  unreadable-source VERDICT here covers all of them, and covers the next one written. Same reasoning as
 *  the `fetchService` tagging choke point (#983): a per-return copy is a rule nothing enforces.
 *
 *  It requires `status === 'unknown'`, not bare `sourceUnknown`, and that is the load-bearing half.
 *  `sourceUnknown` is set on the FIRST failed read; `status` turns `unknown` only once
 *  `trackFetchFailure` returns `shouldDegrade`. Precisely (utils.ts): `next >= threshold ||
 *  stillUnrecovered` — so the three-strike crossing is ONE of two doors, and the other is "we are inside
 *  a live unrecovered episode" (`failSince` armed, `failCountAt` fresh). Both mean the same thing here,
 *  which is the point: a genuine first failure of a healthy source publishes `operational` and is NOT
 *  flagged, and a source that has been unreadable for hours stays flagged even after the counter decays
 *  (#1232). Both are pinned below.
 *  Not free of residue: utils.ts:318 documents a shape where a failing SECONDARY leg arms `failSince`
 *  without the primary ever crossing, so the next primary failure degrades on strike one. That residual
 *  was accepted on the grounds that it "errs toward the neutral badge, never toward a green one" — a
 *  justification this change outgrows, since the flag is no longer badge-only. Left as-is rather than
 *  re-cutting a shared primitive here; recorded on #1268.
 *  Keying on the first read outright would defeat the flap suppression the ramp exists for — status-determination.md's #1233 entry makes the point directly: a single transient 5xx
 *  across a 45-service parallel fetch is COMMON, and this flag is not scoping-only. It also flips the
 *  cached is-down SEO page and its OG image, blanks the uptime the Instatus return goes out
 *  of its way to preserve from an independent successful fetch, and gets stamped durably into the
 *  month-end archive. One unlucky timeout at archive time would mark a service stale for the whole
 *  month. The `sourceDead` (4xx) returns are unaffected: they set the flag inline and publish
 *  `unknown`, so they satisfy none of the three conjuncts above. A healthy direct probe may later
 *  promote that verdict to `operational` with `probeConfirmed` as its provenance.
 *
 *  Idempotent, and returns the SAME object when it changes nothing, so it cannot disturb
 *  `fetchService`'s identity-preserving return. */
export function withUnreadFeedFlag<T extends { sourceUnknown?: boolean; incidentSourceStale?: boolean; status?: string }>(svc: T): T {
  return svc.sourceUnknown && svc.status === 'unknown' && !svc.incidentSourceStale
    ? { ...svc, incidentSourceStale: true }
    : svc
}

/** #983 — the single tagging choke point. `fetchServiceUntagged` has ~10 return paths (flashduty feed,
 *  summary.json, AWS health, Azure RSS, BetterStack/Instatus/xAI/aistudio, plus the early operational
 *  and error bases); stamping `autoMonitor` on its result covers all of them, and is safe AFTER
 *  filtering because the tag is additive (no `title` mutation → `filterIncidents` is unaffected).
 *
 *  #989 — `applyTitleMap` (non-English → English) runs HERE too, and ORDER MATTERS: tag FIRST, then
 *  map. `autoMonitorTitles` patterns match the provider's ORIGINAL title (Moonshot's Chinese
 *  `Agentic 模型错误报警`, case-insensitively — robust to the auto-monitor's casing drift); mapping first
 *  would leave the tagger matching an English string its Chinese patterns never hit (the tag would
 *  silently never apply — grouping + Score-exclusion both break). Map is likewise AFTER `filterIncidents`
 *  (inside untagged), so every filter still reads the original title (#940). */
// Exported ONLY so a test can drive the REAL production call path end-to-end (parse → filterIncidents
// → includeUntaggedIncidents → tag → titleMap). Unit-testing the pure helpers alone would leave this
// wrapper unguarded: drop a call here, or swap the tag/map order, and every pure test stays green while
// the tag never reaches /api/status (the #966 / #940 "tested twin" failure class — a swapped tag/map
// order was caught in local verification before this shipped).
// #1224 — `trackingStore` is required, not optional-with-a-default: a missing argument here would
// silently hand every call its own throwaway `{}`, so a streak could never persist and the fetch-fail
// degrade path + #500 alert would quietly stop firing with no type error (the #970 "optional param
// re-empties the derived set" shape). Callers with nothing to track pass `{}` explicitly.
export async function fetchService(config: ServiceConfig, prefetched: PrefetchedData | undefined, kv: KVNamespace | undefined, trackingStore: TrackingStateBlob, tracker: FetchTracker = createFetchTracker()): Promise<ServiceStatus> {
  const svc = await fetchServiceUntagged(config, prefetched, kv, trackingStore, tracker)
  // #1389 — record whether official uptime survived THIS cycle, at this choke point for the same
  // reason the tagging is here: what the #957 detector needs to know is whether the READER got a
  // number, not which of the six uptime sources was asked. Placed here, a vendor migration and a
  // payload shape change look identical — which is what they are from the outside.
  //
  // The predicate is the PUBLISHED value, with no `uptimeSource === 'official'` conjunct: Better
  // Stack's five services publish `platform_avg`, a genuinely different computation (#1110) but a real
  // number that the card shows and the Score consumes. Requiring 'official' would classify all five as
  // having never had uptime, which is the one state this tracker treats as permanently unalertable.
  //
  // Unconditional, and deliberately ignorant of WHY the number is absent. `base` carries
  // `uptime30d: null` and every failure return spreads it, so an unreachable page looks identical here
  // to one that stopped publishing — and the two earlier attempts to tell them apart at this line both
  // failed (see `trackUptimeReading`). The distinction is not available here anyway: `sourceUnknown` /
  // `sourceDead` describe the summary.json leg, while the status-page HTML and `/uptime_showcase` legs
  // — the only ones that produce `uptime30d` for an Atlassian service — can fail on their own without
  // setting either. Whether an absence is worth reporting is `checkUptimeLiveness`'s call, at alert time.
  trackUptimeReading(trackingStore, config.id, svc.uptime30d != null)
  const normalize = (list: Incident[]) => {
    const durationUnknown = markZeroLengthResolvedIncidentsUnknown(normalizeIncidentTimes(list))
    const tagged = tagAutoMonitorIncidents(durationUnknown, config)  // matches ORIGINAL (e.g. Chinese) titles
    const mapped = applyTitleMap(tagged, config)                   // THEN rewrite to English
    return config.sharesXaiEvents ? stampXaiCrossEventKeys(mapped) : mapped
  }
  const incidents = normalize(svc.incidents)
  if (svc.componentGateDropped) svc.componentGateDropped = normalize(svc.componentGateDropped)
  // #1268 — the unread-feed invariant rides the same choke point, for the same reason the tagging does:
  // it must hold on every one of this function's ~10 return paths, and a per-return copy is a rule
  // nothing enforces. See `withUnreadFeedFlag`.
  return withUnreadFeedFlag(incidents === svc.incidents ? svc : { ...svc, incidents })
}

/** #880 — does this service's current outage fall outside its `fallbackComponents`? Pure. */
export function fallbackSuppressedFor(
  scopeNames: string[],
  components: Array<{ name: string; status: string }>,
  incidents: Array<{ status: string; componentNames?: string[] }>,
): boolean {
  if (components.length === 0) return false
  const scope = new Set(scopeNames.map((n) => n.toLowerCase()))
  const inScope = (name: string) => scope.has(name.toLowerCase())
  const affected = components.filter((c) => c.status !== 'operational')
  const active = incidents.filter((i) => i.status !== 'resolved')
  if (affected.length === 0 && active.length === 0) return false
  if (affected.some((c) => inScope(c.name))) return false
  return !active.some((i) => !i.componentNames?.length || i.componentNames.some(inScope))
}

function withFallbackScope(svc: ServiceStatus): ServiceStatus {
  const scope = SERVICES.find((c) => c.id === svc.id)?.fallbackComponents
  if (!scope) return svc
  return fallbackSuppressedFor(scope, svc.components ?? [], svc.incidents) ? { ...svc, fallbackSuppressed: true } : svc
}

// #1224 — `trackingStore` is the in-memory blob `trackFetchFailure`/etc. mutate directly (see
// utils.ts's tracking-state block); `fetchAllServices` reads it once and writes it back once, so
// every call site below is a synchronous in-memory op except `trackFetchFailure`'s own rare daily-
// counter write, which still needs `kv`.
async function fetchServiceUntagged(config: ServiceConfig, prefetched: PrefetchedData | undefined, kv: KVNamespace | undefined, trackingStore: TrackingStateBlob, tracker: FetchTracker): Promise<ServiceStatus> {
  const now = new Date().toISOString()
  let parseErrors = 0 // Track internal parse/fetch failures — prevents resetFetchFailure from masking repeated errors
  // #1089 — set when the Instatus incident parse failed STRUCTURALLY (payload shape moved), as
  // opposed to a page that genuinely lists no incidents. Only the former may not derive a status.
  let instatusParseFailure: InstatusParseFailure | null = null
  // #1234 — the same distinction for the generic path's independent legs: the scrape (ONE fetch,
  // whose URL is the RSS feed or gcloud's incidents.json), BetterStack's index.json, and the AI Studio
  // read of a service whose only source is the AI Studio feed. Unlike the two above, these do NOT early-return — see the accounting block near
  // the end of that path for why.
  let scrapeLegFailure: ScrapeLegParseFailure | null = null
  let aistudioReadFailure: StatusSourceReadFailure | undefined
  let betterStackLegFailure: ScrapeLegParseFailure | null = null
  const base: ServiceStatus = {
    id: config.id,
    name: config.name,
    provider: config.provider,
    category: config.category,
    status: 'operational',
    latency: null,
    uptime30d: null,
    lastChecked: now,
    incidents: [],
    // #591 — propagated from config to every return path (all spread `...base`), so a stale-source
    // service is flagged regardless of which fetch branch produces its status.
    ...(config.incidentSourceStale ? { incidentSourceStale: true } : {}),
    // #802 — coverage days from addedAt (absent when established), propagated like incidentSourceStale
    // so the ranking gate sees it on every return path. Computed once here at the service's lastChecked.
    ...(config.addedAt ? { coverageDays: coverageDaysFrom(config.addedAt, now) ?? undefined } : {}),
    // Propagated like the flags above so the breakdown order is known on every return path.
    ...(config.componentGroupsInline ? { componentGroupsInline: true } : {}),
  }

  try {
    // #618 — DeepSeek: prefer the browser-rendered Flashduty feed cached in KV by the scraper Action.
    // Fresh feed supersedes the frozen Atlassian mirror and clears incidentSourceStale; missing/
    // expired feed falls through to the apiUrl path below (which keeps the stale flag from base).
    // #1381 — Mistral: the Rootly page is unreadable server-side, so the only source is the pushed
    // feed. Feed-only (no apiUrl mirror), so this branch resolves the absent case itself
    // rather than falling through to the challenged statusUrl below.
    if (config.rootlyFeed && kv) {
      const fed = await readRootlyStatus(kv, config, base, now)
      if ('status' in fed) {
        resetFetchFailure(trackingStore, config.id)
        return fed.status
      }
      // #1650 — arms the #500 alert; the published verdict below does not depend on its return.
      await trackFetchFailure(trackingStore, kv, config.id, undefined, undefined, fed.failure)
      // `base` says `operational`, which for a feed-ONLY service would publish a green pill for a service we
      // have no reading of at all — so expiry against the 3h TTL is a realistic state to handle,
      // rather than a corner.
      // #1510 Slice 2 — before falling back to `unknown`, check whether the public API's cron-written
      // active-incident overlay has something in-scope to say.
      const { overlay, resolved } = await readMistralActiveOverlay(kv, config, base, now)
      if (overlay) return overlay
      // #1233's `unknown` is what this is:
      // neither an outage nor an all-clear. Warned as well, because every OTHER failure on this path
      // warns and a silent one is indistinguishable in the logs from a healthy quiet page.
      console.warn(`[fetchService] ${config.id} rootly feed unreadable (${fed.failure.phase}) — publishing unknown`)
      return { ...base, status: 'unknown' as const, sourceUnknown: true, incidents: resolved, liveIncidentsActiveOnly: true as const }
    }

    if (config.flashdutyFeed && kv) {
      const fed = await readFlashdutyStatus(kv, config, base, now)
      if (fed) return fed
      // Feed-only service (no apiUrl fallback, e.g. DeepSeek App) and the feed is absent/expired:
      // return an empty stale base rather than fetching the bot-walled statusUrl below (which would
      // reset and falsely mark degraded). base carries incidentSourceStale from config.
      if (!config.apiUrl) return base
    }

    if (config.cloudflareStatusComponentIds) {
      const summaryRes = await fetchWithRetry('https://www.cloudflarestatus.com/api/v3/summary', { svcId: config.id, tracker })
      if (!summaryRes.ok) {
        console.error(`[fetchService] ${config.id} Cloudflare Status summary returned HTTP ${summaryRes.status}`)
        summaryRes.body?.cancel()
        // The v3 API is a machine endpoint, but 403/429 can still be an egress restriction rather
        // than a retired source. Only unambiguous gone/auth statuses become a dead-source verdict.
        if (GONE_STATUSES.has(summaryRes.status)) {
          return { ...base, status: 'unknown', incidentSourceStale: true, sourceDead: true }
        }
        const shouldDegrade = await trackFetchFailure(trackingStore, kv, config.id)
        return { ...base, status: shouldDegrade ? 'unknown' : 'operational', sourceUnknown: true }
      }
      const raw = await summaryRes.json().catch(() => null)
      const parsed = parseCloudflareStatusSummary(raw, config.cloudflareStatusComponentIds)
      if (!parsed.ok) {
        console.warn(`[fetchService] ${config.id} Cloudflare Status summary unreadable (${parsed.reason})`)
        await recordParseFailure(kv, Date.now(), config.id, parsed.reason)
        const shouldDegrade = await trackFetchFailure(trackingStore, kv, config.id)
        return { ...base, status: shouldDegrade ? 'unknown' : 'operational', sourceUnknown: true }
      }
      resetFetchFailure(trackingStore, config.id)
      return { ...base, status: parsed.summary.status, incidents: parsed.summary.incidents }
    }

    // #1403 — Datadog Status Page. The hosted page is a client-rendered shell, but its whole state
    // (components + incidents + maintenances) hydrates from ONE unauthenticated static document, so
    // this is a single plain fetch with no scraper and no second endpoint. Shaped like the Cloudflare
    // arm above rather than threaded into the generic scrape path below: there is nothing to scrape.
    if (config.datadogStatusUrl) {
      const start = Date.now()
      const configUrl = `${config.datadogStatusUrl.replace(/\/$/, '')}/config.json`
      const configRes = await fetchWithRetry(configUrl, { svcId: config.id, tracker })
      const latency = Date.now() - start
      if (!configRes.ok) {
        console.error(`[fetchService] ${config.id} Datadog config.json returned HTTP ${configRes.status}`)
        configRes.body?.cancel()
        const sourceReadFailure: StatusSourceReadFailure = { source: 'datadog-config', phase: 'http', httpStatus: configRes.status }
        logStatusSourceReadFailure({ event: 'status_source_read_failure', serviceId: config.id, ...sourceReadFailure, latencyMs: latency })
        // Same split the Cloudflare arm makes: this is a static machine document, so an unambiguous
        // gone/auth 4xx is a retired source, while 403/429 can still be an egress restriction.
        if (GONE_STATUSES.has(configRes.status)) {
          return { ...base, status: 'unknown', incidentSourceStale: true, sourceDead: true }
        }
        // Booked, not just logged. The retired parser carried a caller-set `fetch-unreadable` for
        // exactly this, and it is the likeliest failure on THIS host — a 403 here is most often a
        // bot-management challenge to our egress, not a dead page. Without it an operator reading
        // `instatus-parse-fail:` (the counter kv-schema.md sends them to) sees zero while the source
        // is walled, and `fetch-fail:daily` cannot substitute: 48h TTL, rising edge only.
        await recordParseFailure(kv, Date.now(), config.id, 'dd-fetch-unreadable')
        const shouldDegrade = await trackFetchFailure(trackingStore, kv, config.id, 3, Date.now(), sourceReadFailure)
        return { ...base, status: shouldDegrade ? 'unknown' : 'operational', sourceUnknown: true }
      }
      // `.text()` then parse, not `.json()`: a 200 carrying HTML (a bot interstitial, or the app shell
      // this endpoint sits behind) is not a transiently-unreadable document, and letting the
      // SyntaxError escape would land in the outer catch with no reason booked (#1268).
      let configText: string
      try { configText = await configRes.text() } catch (err) {
        console.warn(`[fetchService] ${config.id} Datadog config.json body read failed:`, err instanceof Error ? err.message : err)
        await recordParseFailure(kv, Date.now(), config.id, 'dd-fetch-unreadable')
        const sourceReadFailure: StatusSourceReadFailure = { source: 'datadog-config', phase: 'transport', httpStatus: configRes.status, errorKind: statusSourceTransportErrorKind(err) }
        logStatusSourceReadFailure({ event: 'status_source_read_failure', serviceId: config.id, ...sourceReadFailure, latencyMs: latency })
        const shouldDegrade = await trackFetchFailure(trackingStore, kv, config.id, 3, Date.now(), sourceReadFailure)
        return { ...base, status: shouldDegrade ? 'unknown' : 'operational', sourceUnknown: true }
      }
      const datadogConfig = safeJsonParse(configText)
      const parsed = parseDatadogStatusPage(datadogConfig, config.datadogComponentGroupId ?? '')
      if (!parsed.ok) {
        console.warn(`[fetchService] ${config.id} Datadog config.json unreadable (${parsed.reason}) content-type=${configRes.headers.get('content-type') ?? 'none'} body[0..120]=${JSON.stringify(configText.slice(0, 120))}`)
        await recordParseFailure(kv, Date.now(), config.id, parsed.reason)
        const shouldDegrade = await trackFetchFailure(trackingStore, kv, config.id)
        return { ...base, status: shouldDegrade ? 'unknown' : 'operational', sourceUnknown: true }
      }
      resetFetchFailure(trackingStore, config.id)
      const scheduledMaintenances = withoutReferenceOnlyWindows(parseDatadogScheduledMaintenances(datadogConfig), config, parsed.page.pageComponents)
      const referenceIncidents = referenceIncidentsOf(parsed.page.incidents, config, parsed.page.pageComponents)
      const referenceIds = new Set(referenceIncidents.map((i) => i.id))
      const referenceComponents = parsed.page.pageComponents.filter((c) => config.referenceComponentIds?.includes(c.id))
      return {
        ...base,
        status: parsed.page.status,
        incidents: parsed.page.incidents.filter((i) => !referenceIds.has(i.id)),
        ...(scheduledMaintenances.length > 0 ? { scheduledMaintenances } : {}),
        ...(referenceIncidents.length > 0 ? { referenceIncidents } : {}),
        ...(referenceComponents.length > 0 ? { referenceComponents } : {}),
        ...(parsed.page.components.length >= 2 ? { components: parsed.page.components } : {}),
        // #1006 — the PROVIDER's own published records, computed by us over a trailing 30 days with
        // the /methodology weights. Not a copy of a figure on their page: they publish none.
        // #713 — a page whose records establish no window publishes NO uptime, and therefore no
        // `uptimeSource` either: the label would claim a provenance for a figure that is absent.
        ...(parsed.page.uptime30d != null
          ? { uptime30d: parsed.page.uptime30d, uptimeSource: 'official' as const }
          : {}),
        // #1004 — a page whose records reach back less than 30 days says so, instead of passing a
        // short window off as a full one.
        ...(parsed.page.uptimeWindowDays != null ? { uptimeWindowDays: parsed.page.uptimeWindowDays } : {}),
        todayWeightedOutageSec: parsed.page.todayWeightedOutageSec, // #1017
        // #1004/#1292 — this path publishes NO per-day impact record of its own, so any `dailyImpact`
        // on the snapshot was derived elsewhere (the archive restore). Saying so is what keeps
        // `calendar.js`'s Phase 2 painting openrouter's own incidents: without it the restore's map
        // reads as complete on a 30-day strip and the service's live incidents stop appearing.
        dailyImpactComplete: false,
      }
    }

    if (config.apiUrl) {
      // Atlassian Statuspage API — use pre-fetched data when available, else fetch directly
      let summaryData: StatuspageResponse
      let rawIncData: StatuspageResponse | null
      let incidentsLegFailure: StatuspageParseFailure | null = null

      if (prefetched) {
        summaryData = prefetched.summary
        rawIncData = prefetched.incidents
      } else {
        const baseUrl = config.apiUrl.replace('/summary.json', '')
        const [summaryRes, incidentsRes] = await Promise.all([
          fetchWithRetry(config.apiUrl, { svcId: config.id, tracker }).catch(async (err) => {
            await recordParseFailure(kv, Date.now(), config.id, 'statuspage-fetch-unreadable')
            throw err
          }),
          fetchWithRetry(`${baseUrl}/incidents.json`, { svcId: config.id, tracker }).catch((err) => {
            console.warn(`[fetchService] ${config.id} incidents.json failed:`, err.message)
            parseErrors++
            incidentsLegFailure = 'statuspage-incidents-unreadable'
            return null
          }),
        ])
        if (!summaryRes.ok) {
          console.error(`[fetchService] ${config.id} summary.json returned HTTP ${summaryRes.status}`)
          summaryRes.body?.cancel()
          incidentsRes?.body?.cancel()
          // #689 — a 4xx means the status page itself is GONE / deactivated / misconfigured (e.g.
          // a provider deactivating its Statuspage, which answers 401 "page inactive"),
          // NOT that the service is degraded. Don't trackFetchFailure → degraded (a false positive);
          // return a stale base flagged out of rankings (incidentSourceStale). We KEEP fetching apiUrl
          // every cycle, so it auto-recovers to real status the moment the page returns 200. A 5xx /
          // network error stays in the transient trackFetchFailure → degraded path below.
          if (classifyStatusPageFailure(summaryRes.status) === 'dead-source') {
            return { ...base, status: 'unknown', incidentSourceStale: true, sourceDead: true }
          }
          // #714 — a 5xx is an INDETERMINATE source verdict, not a recovery. Flag `sourceUnknown` so
          // the source-inactive alert HOLDS a prior dead state this cycle instead of misreading the
          // non-4xx outcome as "source recovered" (the Inactive/Recovered flap). (A 4xx — incl. 429 —
          // is classified `dead-source` above, NOT unknown.)
          await recordParseFailure(kv, Date.now(), config.id, 'statuspage-fetch-unreadable')
          const shouldDegrade = await trackFetchFailure(trackingStore, kv, config.id)
          return { ...base, status: shouldDegrade ? 'unknown' : 'operational', sourceUnknown: true }
        }
        // #1268 — a JSON API answering 200 with a NON-JSON body is not "temporarily unreadable": the
        // URL is no longer the API. Statuspage serves a DELETED page this way (302 → /page-deleted →
        // 200 text/html), so `ok` is true, the `dead-source` branch above never runs, and the
        // SyntaxError used to fall through to the catch at the bottom of this function — which flags
        // `sourceUnknown` and nothing else, leaving the Score to read an unread feed as zero incidents.
        //
        // Both the status verdict and the ranking flag ride #714's three-strike ramp; what changed is
        // that the flag now follows the VERDICT — every `sourceUnknown` return, via the choke point —
        // instead of the 4xx branch alone. Erring costs a ranking slot for a cycle; the reverse error
        // publishes a reliability score computed from an empty file.
        // The test is payload IDENTITY, not JSON syntax. Keying on a thrown `SyntaxError` would answer
        // the wrong question: `{}`, `{"message":"Not Found"}` and any gateway error envelope are valid
        // JSON, so they parse, resolve to the `none` indicator with no components, and produce the same
        // fabricated-operational + `incidents: []` verdict this branch exists to stop — the same
        // argument the `incidentIoGlobalPage` withhold makes for a rebuilt summary.
        let summaryText: string
        try {
          summaryText = await summaryRes.text()
        } catch (err) {
          incidentsRes?.body?.cancel()  // the sibling body must not leak on the rethrow path
          await recordParseFailure(kv, Date.now(), config.id, 'statuspage-fetch-unreadable')
          throw err
        }
        const summaryParsed = safeJsonParse(summaryText)
        if (!isStatuspageSummary(summaryParsed)) {
          // States the OBSERVATION and carries the evidence. It deliberately does not name a cause: the
          // comment above says a 200 body may be a bot interstitial, and a log that concludes "the URL
          // is no longer the status API" on cycle one contradicts that — the same cause-claim this
          // change removed from the reader-facing is-down copy. content-type and the body head are what
          // separate a Statuspage tombstone from a CF challenge from a truncated response.
          console.error(`[fetchService] ${config.id} summary.json: HTTP ${summaryRes.status} content-type=${summaryRes.headers.get('content-type') ?? 'none'} is not a Statuspage summary — body[0..120]=${JSON.stringify(summaryText.slice(0, 120))}`)
          incidentsRes?.body?.cancel()
          await recordParseFailure(kv, Date.now(), config.id, statuspageSummaryFailureReason(summaryParsed))
          const shouldDegrade = await trackFetchFailure(trackingStore, kv, config.id)
          // No `incidentSourceStale` here on purpose — `sourceUnknown` IS the claim, and
          // `withUnreadFeedFlag` derives the ranking flag from it at the choke point. Setting it here
          // too would re-establish the per-return rule the choke point exists to replace, and would
          // make this branch look special when it is one of nine.
          return { ...base, status: shouldDegrade ? 'unknown' : 'operational', sourceUnknown: true }
        }
        summaryData = summaryParsed
        if (incidentsRes?.ok) {
          // #1268 — this read was unguarded, and a deleted Statuspage answers 200 HTML here too, so it
          // threw out of the whole function into the outer catch: one unreadable supplementary feed
          // destroyed the readable summary alongside it. It now degrades exactly like the `!ok` branch
          // below — `parseIncidents(summaryData)` is the fallback. The summary is still a fresh status
          // reading, but its incident list has ACTIVE entries only: downstream absence readers must not
          // treat a missing resolved incident as a provider deletion (#1691).
          let incText: string | null = null
          try { incText = await incidentsRes.text() }
          catch (err) { console.warn(`[fetchService] ${config.id} incidents.json body read failed:`, err instanceof Error ? err.message : err) }
          const incParsed = incText == null ? null : safeJsonParse(incText)
          // Requires the `incidents` ARRAY, not merely an object — that array IS this endpoint's
          // contract. A weaker `typeof === 'object'` test accepted an error envelope, assigned it to
          // `rawIncData`, and thereby SKIPPED the `parseIncidents(summaryData)` fallback below: the
          // active incidents summary.json had successfully returned were thrown away, publishing an
          // empty list during a live outage. Worse than the defect this issue is about.
          if (incParsed && typeof incParsed === 'object' && Array.isArray((incParsed as Record<string, unknown>).incidents)) {
            rawIncData = incParsed as StatuspageResponse
          } else {
            console.warn(`[fetchService] ${config.id} incidents.json: HTTP ${incidentsRes.status} content-type=${incidentsRes.headers.get('content-type') ?? 'none'} has no incidents array — falling back to summary.json's list (active incidents only)`)
            rawIncData = null
          }
        } else {
          if (incidentsRes) console.warn(`[fetchService] ${config.id} incidents.json returned HTTP ${incidentsRes.status}`)
          incidentsRes?.body?.cancel()
          rawIncData = null
        }
      }

      // #1066 — incident.io "global"/multi-region pages (LangSmith migrated to one) serve `components: []`
      // from the Atlassian v2 compat API; the live data is in the page RSC (`uptimeHtml`). Rebuild
      // a summary.json-shaped object from that HTML so everything below (status resolution, incident parse,
      // calendar, the #135 miss-tracker) runs unchanged. Done here, before the incidents parse, so the
      // rebuilt `incidents` are what parseIncidents reads.
      let uptimeHtml = prefetched?.uptimeHtml
      // #1389 — prefetch-only, deliberately: the direct-fetch fallbacks below re-fetch the HTML for
      // INCIDENT-attribution correctness (#1004/#1032), which is an incident.io concern, and no
      // incident.io page serves the showcase. A prefetch miss therefore costs one cycle of null uptime
      // — exactly what a prefetch miss already cost when the payload was inline in that same HTML.
      const uptimeTimelines = prefetched?.uptimeTimelines
      if (config.incidentIoGlobalPage) {
        if (!uptimeHtml && config.incidentIoProxy) {
          uptimeHtml = (await fetchIncidentIoProxyHtml(config.statusUrl, (u) => fetchTracked(u, 5000, undefined, tracker))) ?? undefined
        } else if (!uptimeHtml) {
          try {
            const htmlRes = await fetchTracked(config.statusUrl, 5000, undefined, tracker)
            if (htmlRes.ok) uptimeHtml = await htmlRes.text()
            else { console.warn(`[fetchService] ${config.id} global-page HTML returned HTTP ${htmlRes.status}`); htmlRes.body?.cancel() }
          } catch (err) { console.warn(`[fetchService] ${config.id} global-page HTML fetch failed:`, err instanceof Error ? err.message : err) }
        }
        const rebuilt = uptimeHtml ? parseIncidentIoGlobalPage(uptimeHtml) : null
        if (rebuilt) {
          summaryData = rebuilt
          rawIncData = rebuilt
        } else {
          // Reconstruction failed — the source is UNREADABLE. Do NOT leave the empty summary.json in
          // place: with statusComponentIds set + `components: []`, resolveSvcStatus finds no match and
          // returns the overall indicator (`none`) = a fabricated OPERATIONAL badge during a possible
          // outage. Instead flag `sourceUnknown` + trackFetchFailure — the same path a 5xx summary takes
          // above — so the badge withholds (→ `unknown` after the strike threshold, the #1004 display
          // rule) rather than inventing operational (#713). Auto-recovers the moment the RSC parses again.
          console.warn(`[fetchService] ${config.id}: incidentIoGlobalPage RSC unreadable (HTML ${uptimeHtml ? 'present — upstream shape change?' : 'MISSING'}) — withholding status this cycle`)
          await recordParseFailure(kv, Date.now(), config.id, 'incidentio-global-unreadable')
          const shouldDegrade = await trackFetchFailure(trackingStore, kv, config.id)
          return { ...base, status: shouldDegrade ? 'unknown' : 'operational', sourceUnknown: true }
        }
      }

      // incidents.json has full history; summary.json only has active ones. `rawIncData === null`
      // means this cycle fell back to that active-only summary list, whether the direct secondary
      // request failed or the shared prefetch could not validate it. Keep that provenance on the
      // result: `prunePhantomIncidents` and `alerted-gone` must not infer a withdrawal from absence.
      const liveIncidentsActiveOnly = rawIncData === null
      let incidents: Incident[] = []
      let feedDepthStart: string | undefined
      let feedDepthGap: FeedDepthGap | undefined
      let feedRowsBeforeDepth: string[] = []
      const pageUrls = new Map<string, string>()
      if (rawIncData) {
        incidents = parseIncidents(rawIncData)
        feedDepthStart = cappedFeedDepthStart(rawIncData.incidents ?? [])
        feedRowsBeforeDepth = feedRowIdsBeforeDepth(rawIncData.incidents ?? [], feedDepthStart)
        feedDepthGap = cappedFeedDepthGap(rawIncData.incidents ?? [], Date.now())
        // Build shortlink map: incidentId → detail page URL (used by enrichIncidentIoText)
        for (const inc of rawIncData.incidents ?? []) {
          if (inc.shortlink) pageUrls.set(inc.id, inc.shortlink)
        }
      } else {
        incidents = parseIncidents(summaryData)
        for (const inc of summaryData.incidents ?? []) {
          if (inc.shortlink) pageUrls.set(inc.id, inc.shortlink)
        }
      }

      // #1004 — incident.io's Statuspage-compat API returns `components: []` on every incident (verified
      // on all four incident.io pages we monitor), so a service scoped by `incidentComponents` would have
      // EVERY incident dropped by the filter below — silently and forever, because the
      // `includeUntaggedIncidents` valve is gated on `incidentKeywords`, which such a service doesn't set.
      // The tags are rebuilt from the page HTML's `component_impacts`, which makes that HTML LOAD-BEARING
      // for correctness, not just for uptime. The prefetch may not have it (its own fetch 5s-timed out,
      // or the whole prefetch entry is missing because summary.json failed that cycle and fetchService
      // re-fetched it above) — so fetch it here rather than silently dropping every incident.
      // (uptimeHtml is declared + possibly populated above for the #1066 global-page rebuild.)
      const tagsNeedHtml = !!((config.incidentComponents || (config.referenceComponentIds && !canIdBypass(config))) && config.incidentIoComponentId)
      // #1032 — the id-axis twin (`canIdBypass`: exclude + badge group + incident.io page). The gate
      // states the reachable set rather than widening it. Deliberately NOT "every incident.io service":
      // `attachIncidentIoComponentIds` is cheap but its output would then ride the KV/API payload for
      // the OTHER 9 incident.io services, which can never use it.
      //
      // Side effect worth knowing: this admits the canIdBypass services to the 3s re-fetch below, which was
      // `incidentComponents`-only before. On a cycle where the PREFETCH's own HTML fetch failed, that
      // re-fetched HTML now also reaches `parseUptimeData` / `parseIncidentIoComponentImpacts` /
      // `computeIncidentIoUptime` for them — so uptime/calendar values appear where the cycle
      // previously yielded `null`. A strict improvement (fewer null cycles), but a real behaviour change
      // outside the #1032 blast radius, and it costs one serial 3s fetch on that failure path only.
      const idsNeedHtml = canIdBypass(config)
      if (!uptimeHtml && (tagsNeedHtml || idsNeedHtml)) {
        try {
          // 3s, not the prefetch's 5s: the prefetch already waited on this same host this cycle, so a
          // serial 5+5s would eat the batch's budget on exactly the page that's already slow.
          const htmlRes = await fetchTracked(config.statusUrl, 3000, undefined, tracker)
          if (htmlRes.ok) uptimeHtml = await htmlRes.text()
          else {
            // #1032 — a non-OK response logged NOTHING before, and the canIdBypass services depend on
            // this HTML for incident-attribution correctness. "MISSING" downstream doesn't say WHY, and
            // 403 (bot-wall — status.deepseek.com already does this) vs 503 are opposite diagnoses.
            console.warn(`[fetchService] ${config.id} status-page HTML returned HTTP ${htmlRes.status}`)
            htmlRes.body?.cancel()
          }
        } catch (err) {
          console.warn(`[fetchService] ${config.id} status-page HTML fetch failed:`, err instanceof Error ? err.message : err)
        }
      }
      // #1390 — repair incidents whose published timestamps establish an impossible window before
      // anything reads their dates. Must precede filterIncidents for the #940 reason the tag attachers below
      // give, and it must precede `score.ts` / `buildIncidentAlerts` too: the fabricated `1m` it
      // removes is exactly what MTTR is computed from.
      //
      // NOT gated on a service or platform flag. The first cut gated on `incidentIoBaseUrl` and
      // thereby skipped `turbopuffer` — an incident.io page configured without that field (see the
      // dispatch note above), and one of the four services measurably carrying the defect today. The
      // impossible ordering IS the gate; a config predicate beside it can only ever exclude someone.
      // It costs one `.some()` per service per cycle and returns the same array when no ordering is
      // impossible, which is every service on every ordinary cycle.
      //
      // Reach, stated rather than assumed: this is the `apiUrl` branch, so the Instatus / Rootly / RSS
      // / gcloud branches do not call it. Every service measured to carry the defect on 2026-09-14
      // (turbopuffer, elevenlabs, groq, junie, and perplexity once #1390 lands) arrives here, and those
      // other branches produced zero impossible records — but that is a measurement, not a guarantee,
      // and `buildHistoryRecord`'s own gate is what covers them for the store that cannot be re-derived.
      incidents = correctIncidentIoImpossibleTimes(incidents, uptimeHtml)
      incidents = preferEarlierImpactStart(incidents, uptimeHtml)
      if (tagsNeedHtml) {
        // Must precede filterIncidents: a transform after the filter can't resurrect what it dropped (#940).
        const tagged = uptimeHtml
          ? attachIncidentIoComponentNames(incidents, uptimeHtml, summaryData.components ?? [])
          : incidents
        // Fail LOUD, not silent — and OUTSIDE the html guard, so the "no HTML at all" case (the one that
        // drops every incident) is the loudest, not the quietest. Covers both: HTML missing, and HTML
        // present but its shape changed upstream.
        if (noIncidentTaggedInWindow(tagged, Date.now())) {
          console.warn(
            `[fetchService] ${config.id}: NO incident could be tagged from component_impacts ` +
            `(uptimeHtml ${uptimeHtml ? 'present — upstream shape change?' : 'MISSING'}) — ` +
            (config.incidentComponents
              ? 'incidentComponents is set, so every incident will be filtered out this cycle'
              : 'referenceComponentIds cannot be identified this cycle'),
          )
        }
        incidents = tagged
      }
      if (idsNeedHtml) {
        // Must precede filterIncidents, same reason as #1004 above (#940).
        const tagged = uptimeHtml ? attachIncidentIoComponentIds(incidents, uptimeHtml) : incidents
        // Fail LOUD — and OUTSIDE the html guard, so the "no HTML at all" case is the loudest, not the
        // quietest (the #1004 shape). Without this the #1032 failure mode is invisible: nothing gets
        // tagged, the bypass never fires, and the openai card silently reverts to `degraded` + empty
        // incident list — the exact bug #1032 fixed — with nothing in the logs.
        //
        // Checks CONTENT, not the array reference. `attachIncidentIoComponentIds` returns the same
        // reference only when `component_impacts` is entirely absent — but that array also drives the
        // 30/90-day calendar (`parseIncidentIoComponentImpacts`), so it spans the historical window and
        // is populated on any normal page load regardless of whether the CURRENT incidents join it. A
        // reference check would therefore be silent on the likeliest drift: `status_page_incident_id`
        // diverging from the v2 API's incident id (the #940 id-scheme lesson), where the map is
        // non-empty, `.map()` allocates, and nothing is tagged. Quiet in normal operation — 23 of the
        // 25 live incidents on the page join today, so this only fires when the join breaks entirely.
        if (incidents.length > 0 && !tagged.some((i) => (i.componentIds ?? []).length > 0)) {
          console.warn(
            `[fetchService] ${config.id}: canIdBypass but NO incident could be tagged with component_impacts ` +
            `ids (uptimeHtml ${uptimeHtml ? 'present — upstream shape change?' : 'MISSING'}) — the #1032 ` +
            'exclude-bypass cannot fire this cycle',
          )
        }
        incidents = tagged
      }

      incidents = attachBadgeComponentStatus(incidents, badgeGroupIds(config), rawIncData ?? summaryData, uptimeHtml)

      let filtered = filterIncidents(incidents, config)

      // #606 Cat B / #693 follow-up — source the component list from componentsUrl (components.json, a
      // SUPERSET on shared pages like status.openai.com) when set, else summary.json. This list is NOT
      // display-only — `grep breakdownComponents` before assuming a change here is cosmetic.
      // It matters because OpenAI's summary.json omits core API components; without the superset the badge
      // couldn't see a Chat Completions outage and the statusComponentId miss-check false-fired the
      // migration alert every cycle.
      // #1125 — that one fetch now happens once per PAGE in the prefetch, so reuse its result (every
      // service on a page agrees on one componentsUrl — 'every componentsUrl on a shared page agrees'
      // in page-components-source.test.ts). Fetch here only when the prefetch could not: no prefetch
      // entry for this page (summary.json failed and was re-fetched above), or its components.json read
      // failed — that degraded path costs one re-fetch per affected service, not one per page. Same
      // precedence either way (`pickBreakdownComponents`), so the badge/breakdown source is unchanged
      // by the move.
      let breakdownComponents = summaryData.components
      if (config.componentsUrl) {
        const reusable = prefetched?.componentsFetch
        if (reusable?.ok) {
          breakdownComponents = pickBreakdownComponents(summaryData.components, reusable.components)
        } else {
          const cRes = await fetchTracked(config.componentsUrl, 8000, undefined, tracker).catch(() => null)
          if (cRes?.ok) {
            try {
              const cJson = await cRes.json() as { components?: unknown }
              breakdownComponents = pickBreakdownComponents(summaryData.components, cJson.components)
            } catch (err) {
              console.warn(`[fetchService] ${config.id} components.json parse failed — using summary.json:`, err instanceof Error ? err.message : err)
            }
          } else cRes?.body?.cancel()
        }
      }
      const badgeSummary = { ...summaryData, components: breakdownComponents }
      const referenceIncidents = referenceIncidentsOf(incidents, config, breakdownComponents ?? [])
      const referenceComponents: ServiceComponent[] = (breakdownComponents ?? [])
        .filter((c) => config.referenceComponentIds?.includes(c.id))
        .map((c) => ({ id: c.id, name: c.name, status: normalizeStatus(c.status) }))

      // Compute svcStatus BEFORE includeUntaggedIncidents so the
      // cross-contamination guard (#361) can suppress untagged-include for
      // services on shared status pages whose keyword filter found nothing.
      // Without this ordering, an untagged ChatGPT-only incident on
      // status.openai.com leaks into Codex's filtered set: filterIncidents
      // (correctly) drops it, then includeUntaggedIncidents adds it back
      // because the page overall is non-operational. Computing svcStatus first
      // lets resolveSvcStatus detect the empty-filtered case (its scoped
      // statusComponentIds worst-of finds no Codex-component problem) and treat
      // the service as operational, suppressing untagged-include entirely.
      // (Pre-#693 Codex had no statusComponentId and this rode the no-component
      // branch; #693 gave it a scoped worst-of, which now serves the same role.)
      const svcStatus = resolveSvcStatus(config, badgeSummary, filtered)

      // Only fall back to untagged-include when this service is genuinely
      // non-operational. Operational services per the cross-contamination
      // guard above cannot legitimately have untagged incidents to surface.
      if (svcStatus !== 'operational') {
        filtered = includeUntaggedIncidents(filtered, incidents, config, breakdownComponents ?? [], summaryData.status?.indicator ?? 'none')
      }
      if (config.incidentIoBaseUrl) {
        filtered = await enrichIncidentIoText(filtered, config.incidentIoBaseUrl, pageUrls, kv, tracker, !!config.incidentIoGlobalPage && !config.incidentIoProxy)
      }

      // Compute daily impact for calendar from uptimeData HTML (Statuspage services only).
      // Daily impact for calendar: Statuspage uptimeData OR incident.io component_impacts
      // #1006 — the same scope the calendar uses: a multi-component service showed outages in its
      // incident list while uptime, read from one component, sat at 100%.
      //
      // #1389 — two transports, ONE computation. `uptimeTimelines` is present only when the prefetch
      // found this page had moved its payload to `/uptime_showcase` and read it; on every other page the
      // inline blob in `uptimeHtml` is still where the data lives.
      //
      // The timelines win only when NON-EMPTY. A `{}` (the response shape for a component the page does
      // not publish — verified live: 200, `{"components":{},"timelines":{},"values":[]}`) is truthy, so
      // taking mere presence as the signal would let an empty response shadow an inline blob that has
      // data: uptime goes null, and neither the parser's warn (guarded on a non-empty map) nor the warn
      // below (guarded on the timelines being absent) can fire. That is the #1389 failure shape exactly.
      // An earlier draft of this line called the overlap impossible "by construction" because a lazy
      // page carries no blob — but that is an assumption about someone else's rollout, not an invariant
      // we hold, and the transition window of the NEXT rollout is when both coexist.
      const uptimeScope = uptimeScopeOf(config, breakdownComponents)
      let uptimeResult: UptimeDataResult | null = null
      if (uptimeScope.length > 0) {
        uptimeResult = (uptimeTimelines && Object.keys(uptimeTimelines).length > 0)
          ? computeUptimeData(uptimeTimelines, uptimeScope)
          : uptimeHtml
            ? parseUptimeData(uptimeHtml, uptimeScope)
            : null
      }
      // The failure this issue exists to make un-repeatable: the page advertises lazy uptime
      // placeholders (so its timelines live at `/uptime_showcase`) and we could not read them at all.
      // Before #1389 the parser returned null here without a word, because "no inline blob" is also the
      // correct, silent outcome on an incident.io page — so a platform-wide Atlassian shape change read
      // exactly like business as usual, and 14 services sat at `uptime30d: null` for a day with no log
      // line.
      //
      // Scoped to the TRANSPORT failure (`!uptimeTimelines`) rather than to "uptime came out null",
      // because those are different diagnoses and only one of them is ours: a page can advertise
      // placeholders for components it publishes while publishing nothing for the one we track, and a
      // null-uptime condition would then warn every cycle forever about a source behaving correctly.
      // The component-absent case has its own, better-informed warn inside the parser (#989 — it names
      // the id), and an empty `timelines: {}` leaves both quiet.
      //
      // Note what this canNOT catch, plainly: it lives inside `hasLazyUptimeShowcase`, so if Atlassian
      // renames the attribute this predicate goes false and the warn goes with it. That is deliberate
      // layering, not an oversight — every log-level signal here is a backstop for a transport failure
      // on a page shape we already recognise. Detection of the NEXT unrecognised shape rests entirely
      // on `trackUptimeReading` below, which reads the published value and knows nothing about pages.
      if (uptimeScope.length > 0 && uptimeHtml && !uptimeTimelines && hasLazyUptimeShowcase(uptimeHtml)) {
        console.warn(`[fetchService] ${config.id}: status page advertises lazy uptime placeholders but its /uptime_showcase timelines could not be read — uptime30d will be null`)
      }
      // Aggregate the impact calendar over the whole badge group (statusComponentIds) when set, so a
      // multi-component service's calendar matches its badge scope + the official group calendar
      // (#693 follow-up); else the single primary component. incident.io HTML carries impacts for ALL
      // components (incl. ones absent from summary.json), so the group calendar can be more complete
      // than the summary.json-sourced badge.
      const ioDailyImpact = (uptimeHtml && config.incidentIoComponentId)
        ? parseIncidentIoComponentImpacts(uptimeHtml, incidentIoUptimeScopeFor(config, uptimeHtml))
        : null
      // Statuspage uptimeData is the preferred per-day source — but ONLY when it actually produced
      // days. For an incident.io service, parseUptimeData(incident.io HTML) returns an EMPTY map, which
      // must NOT clobber the incident.io impacts (the #693-follow-up calendar-blank regression). So
      // fall through to ioDailyImpact unless the Statuspage map is non-empty.
      const statuspageDaily = uptimeResult?.dailyImpact
      const usedStatuspageDaily = !!(statuspageDaily && Object.keys(statuspageDaily).length > 0)
      const dailyImpact = usedStatuspageDaily
        ? statuspageDaily
        : (ioDailyImpact && Object.keys(ioDailyImpact).length > 0 ? ioDailyImpact : null)
      // #1390 — WHICH branch won is the fact the calendar needs, so publish it rather than leaving the
      // client to infer provenance from the window length. Atlassian's buckets cover every day;
      // incident.io's `component_impacts` can omit an incident entirely.
      const dailyImpactComplete = usedStatuspageDaily

      // Uptime% — AIWatch COMPUTES it, from the provider's own published records. The two branches below
      // (Atlassian + incident.io) share ONE formula and ONE window (30 days); #1110 — the other sources
      // do NOT, so this sentence stops here and does not generalise to every service:
      //   Atlassian    → parseUptimeData sums the per-day outage SECONDS the page publishes, over the
      //                  TRAILING 30 of the ~90 days it embeds (#1006 — the pre-fix code divided by all
      //                  90, so `uptime30d` held a ninety-day figure).
      //   incident.io  → computeIncidentIoUptime sums the component_impacts intervals over 30 days.
      // Both use the weights on /methodology (full outage 1.0, partial/degraded 0.3, announced
      // maintenance excluded). This is what makes the Score coherent — its other components (Incidents
      // 25, Recovery 15) are 30-day — and the Reliability Ranking comparable at all.
      let uptimeValue: number | null = null
      let uptimeSrc: 'official' | undefined
      let uptimeWindow: number | undefined
      let uptimeRep: number | undefined
      let uptimeRepDays: number | undefined
      // #1017 — durable per-day archive input, rides whichever branch below actually computes uptime.
      let todayWeightedOutageSec: number | undefined
      if (uptimeResult?.uptimePercent != null) {
        uptimeValue = uptimeResult.uptimePercent
        uptimeSrc = 'official'
        if (uptimeResult.todayWeightedOutageSec != null) todayWeightedOutageSec = uptimeResult.todayWeightedOutageSec
        if (uptimeResult.windowDays != null && uptimeResult.windowDays < UPTIME_WINDOW_DAYS) uptimeWindow = uptimeResult.windowDays
        // The provider's own figure IS shown for Atlassian too — the ~90-day number a desktop visitor
        // sees on their page (status.claude.com: "90 days ago … 99.58%"). Its period is stated, because
        // theirs isn't fixed: the page renders 30 / 60 / 90 days depending on viewport width.
        if (uptimeResult.uptimeReported != null && uptimeResult.uptimeReported !== uptimeValue) {
          uptimeRep = uptimeResult.uptimeReported
          uptimeRepDays = uptimeResult.uptimeReportedDays ?? undefined
        }
      } else if (uptimeHtml && config.incidentIoComponentId) {
        // #1006 — LangSmith exposed the gap: its badge spans API + Run Ingestion + Application, but uptime read
        // only the API component — so a partial outage on Run Ingestion showed up in the incident list
        // while uptime sat at a spotless 100%. The old 90-day published figure happened to be low enough
        // that nobody noticed; computing an honest 30 days made the mismatch visible.
        // `incidentIoComponentId` still identifies which figure the PAGE displays (uptimeReported), except under `uptimeOverPageComponents`.
        const uptimeScope = incidentIoUptimeScopeFor(config, uptimeHtml)
        const io = computeIncidentIoUptime(uptimeHtml, uptimeScope, Date.now())
        if (io) {
          uptimeValue = io.pct
          uptimeSrc = 'official'
          todayWeightedOutageSec = io.todayWeightedOutageSec
          // A status-page migration creates a NEW component whose records may not reach back 30 days.
          // The figure is honest for the days it covers — surface WHICH, rather than passing a short
          // window off as a 30-day one. Absent when the window is whole.
          if (io.days < UPTIME_WINDOW_DAYS) uptimeWindow = io.days
          const reported = config.uptimeOverPageComponents ? null : parseIncidentIoReportedUptime(uptimeHtml, config.incidentIoComponentId, config.incidentIoGroupId)
          // Shown whenever it differs at all — no "meaningful gap" threshold. A cutoff would be an
          // editorial judgement made from one day's snapshot, and it would give the reader an invisible
          // rule ("why does LangSmith show two numbers and OpenAI one?"). A near-identical pair is not
          // noise either: it CORROBORATES our figure against the provider's. Identical → nothing to say.
          if (reported != null && reported !== uptimeValue) {
            uptimeRep = reported
            uptimeRepDays = parseIncidentIoReportedDays(uptimeHtml, config.incidentIoComponentId, config.incidentIoGroupId, Date.now()) ?? undefined
          }
          // #957 — the SAME operator path #1179 already gives a partial `statusComponentIds` resolve,
          // now ALSO fed from this second, independent resolution check. `io.missing` names ids that
          // `computeIncidentIoUptime` could not find in `component_uptimes`/`data_available_since`,
          // reported with `scope: 'uptime'` (see PartialResolveEntry in utils.ts).
          //
          // `io.missing` is only ever non-empty here for a
          // multi-id list that partially resolved — a single id either fully resolves or `io` itself is
          // null (see computeIncidentIoUptime).
          if (io.missing.length > 0) {
            console.warn(`[fetchService] ${config.id} uptime scope ids missing from component_uptimes: ${io.missing.join(', ')}`)
            await trackPartialResolve(kv, config.id, io.missing, Date.now(), false, 'uptime')
          }
        }
        // #713 — NO invented uptime. A component the page does not track at all (no
        // `data_available_since`) yields null here rather than a fabricated 100%: absence of impact
        // records is not evidence of absence of downtime. The service is then scored on its incidents +
        // recovery (+ probe), and the display reads "No official uptime".
      }
      // (a bare incidentIoComponentId with no uptime HTML also leaves uptime null — same #713 rule.)

      // Component-scope the incidents, then drop active ones when our component is operational
      // (#934/#1090 + #228). #970 — pass the resolved component list (the SAME superset the badge
      // resolves from) so the guard can map `statusComponentIds` → component NAMES and keep an
      // `impact: none` incident that genuinely names one of our badge-group components. `?? []`
      // mirrors includeUntaggedIncidents above. For the #970 branch an empty list still means fail
      // OPEN + warn; #1090's scoping does NOT consult `unjudgeable`, so for an opting-in service the
      // prefix fallback keeps judging (and a sibling-tagged incident is still dropped) — see its doc.
      const gateDropped: Incident[] = []
      filtered = filterByComponentStatus(filtered, svcStatus, config, breakdownComponents ?? [], (i) => gateDropped.push(i))
      const referenceIds = new Set(referenceIncidents.map((i) => i.id))
      const referenceCountable = filtered.filter((i) => referenceIds.has(i.id)).map((i) => i.id)
      filtered = filtered.filter((i) => !referenceIds.has(i.id))

      // Track component ID misses for migration detection (#135).
      // Primary statusComponentId drives the alerted-on tracker. Additional ids
      // from statusComponentIds (#379) are warn-logged so operators can reconcile
      // without triggering Discord alerts that would fire repeatedly per surface.
      // Track component ID misses against breakdownComponents (the SAME superset the badge resolves
      // from) — so a components.json-only primary (OpenAI's Chat Completions, absent from summary.json)
      // is correctly found and the migration alert (#135) doesn't false-fire (#693 follow-up).
      if (config.statusComponentId && breakdownComponents) {
        const compFound = breakdownComponents.some((c) => c.id === config.statusComponentId)
        if (!compFound) {
          const available = breakdownComponents.map((c) => `${c.id}:${c.name}`).join(', ')
          console.warn(`[fetchService] Component ID not found: ${config.id} (${config.statusComponentId}). Available: ${available}`)
          trackComponentMiss(trackingStore, config.id)
        } else {
          resetComponentMiss(trackingStore, config.id)
        }
      }
      // #1179 — the SECONDARY ids get their own operator path, because a partial resolve is exactly
      // what neither existing signal sees: `resolveSvcStatus` badges off the survivors without saying
      // so, and the #135 check above only watches the primary. `missing` is computed against the same
      // `breakdownComponents` the badge resolved from, so it IS the set that was silently dropped —
      // no separate resolution logic. The primary is excluded from it because #135 already pages for
      // that id.
      //
      // The ALERT is raised only when at least one configured id actually resolved. `anyResolved` is
      // over the FULL id list, primary included, because that is exactly the condition
      // `resolveSvcStatus` branches on: with nothing matched it returns the page's overall indicator
      // instead of a worst-of, so there is no narrowed badge to describe. (`missing` cannot stand in
      // for it — it omits the primary, so "nothing resolved" and "everything but the primary
      // resolved" produce the same list.) The WARN is not gated on it: enumerating the ids we could
      // not find is useful in both cases, and for most of these services it is the only enumeration
      // there is.
      //
      // There is no "clear" call: `trackPartialResolve` REPORTS a live partial resolve, and a cycle
      // with nothing to report says nothing. The record retires by TTL once reports stop.
      if (config.statusComponentIds && config.statusComponentIds.length > 0) {
        const resolves = (id: string) => (breakdownComponents ?? []).some((c) => c.id === id)
        const missing = config.statusComponentIds.filter((id) => id !== config.statusComponentId && !resolves(id))
        if (missing.length > 0) {
          console.warn(`[fetchService] ${config.id} additional component ids missing: ${missing.join(', ')}`)
        }
        const anyResolved = config.statusComponentIds.some(resolves)
        if (anyResolved && missing.length > 0) {
          // OBSERVED, not inferred from config: the badge resolved off the summary window, which is the
          // real #1175 revert signal rather than a guess the alert would otherwise have to make.
          const viaSummary = Boolean(config.componentsUrl) && breakdownComponents === summaryData.components
          // #957 — explicit `scope: 'badge'`: this check reads `breakdownComponents`, which drives
          // `resolveSvcStatus`'s worst-of badge, never `uptime30d`.
          await trackPartialResolve(kv, config.id, missing, Date.now(), viaSummary, 'badge')
        }
      }
      // #606 — drift signal for the breakdown list. Without this a renamed/removed
      // curated component would silently shrink the breakdown (or drop it under the ≥2 gate) with
      // no operator signal. Checks
      // breakdownComponents (the resolved source), so componentsUrl-backed ids aren't false-flagged.
      if (config.displayComponentIds && breakdownComponents) {
        const missing = config.displayComponentIds.filter(
          (id) => !breakdownComponents!.some((c) => c.id === id),
        )
        if (missing.length > 0) {
          console.warn(`[fetchService] ${config.id} displayComponentIds missing (breakdown drift): ${missing.join(', ')}`)
        }
      }
      // #662 — dailyImpact is kept as a PURE official record (no ongoing-incident augmentation here).
      // The removed augment keyed an ongoing incident by its UTC `startedAt` day, so Phase 1's
      // noon-UTC→local remap could land the cell on a different local day than the incident's true
      // local start; it also only ever painted the single start day (never extended to "today") and
      // used a coarser severity map (major→critical/red). That forward-fill now lives in the frontend
      // calendar (Phase 3, source-aware), which keys the incident directly in local time so "today" is
      // unambiguous. (dailyImpact is consumed only by buildCalendarFromIncidents.)

      // Successful fetch — reset or track based on parse errors
      if (parseErrors > 0) {
        console.warn(`[fetchService] ${config.id} completed with ${parseErrors} parse error(s)`)
        if (incidentsLegFailure) await recordParseFailure(kv, Date.now(), config.id, incidentsLegFailure)
        await trackFetchFailure(trackingStore, kv, config.id)
      } else {
        resetFetchFailure(trackingStore, config.id)
      }

      // #604 — preserve the curated per-component snapshot for the breakdown UI (source picked above).
      // resolveSvcComponents self-gates to ≥2 matched (a single component is redundant with the badge).
      const pageOrdered = config.displayAllComponents && config.incidentIoComponentId && uptimeHtml && breakdownComponents
        ? applyIncidentIoPageStructure(breakdownComponents, parseIncidentIoPageStructure(uptimeHtml))
        : breakdownComponents
      const components = resolveSvcComponents(config, { ...summaryData, components: pageOrdered })
      const maintenanceScope = maintenanceScopeFor(config)
      const scheduledMaintenances = withoutReferenceOnlyWindows(summaryData.scheduled_maintenances === undefined && uptimeHtml
        ? parseIncidentIoScheduledMaintenances(uptimeHtml, summaryData.components ?? [], maintenanceScope)
        : parseScheduledMaintenances(summaryData, maintenanceScope), config, summaryData.components ?? [])

      const carried = new Set([...filtered, ...referenceIncidents].map((i) => String(i.id)))
      const upstreamOnlyIncidentIds = incidents.filter((i) => i.status !== 'resolved').map((i) => String(i.id)).filter((id) => id && !carried.has(id))

      return {
        ...base,
        status: svcStatus,
        incidents: filtered,
        ...(upstreamOnlyIncidentIds.length > 0 ? { upstreamOnlyIncidentIds } : {}),
        ...(gateDropped.some((i) => !referenceIds.has(i.id)) ? { componentGateDropped: gateDropped.filter((i) => !referenceIds.has(i.id)) } : {}),
        ...(scheduledMaintenances.length > 0 ? { scheduledMaintenances } : {}),
        ...(referenceIncidents.length > 0 ? { referenceIncidents } : {}),
        ...(referenceCountable.length > 0 ? { referenceCountable } : {}),
        ...(referenceComponents.length > 0 ? { referenceComponents } : {}),
        ...(liveIncidentsActiveOnly ? { liveIncidentsActiveOnly: true as const } : {}),
        ...(feedDepthStart ? { feedDepthStart } : {}),
        ...(feedRowsBeforeDepth.length > 0 ? { feedRowsBeforeDepth } : {}),
        ...(feedDepthGap ? { feedDepthGap } : {}),
        ...(components.length > 0 ? { components: stripComponentPrefix(components, config.componentNamePrefix) } : {}),
        ...(dailyImpact && Object.keys(dailyImpact).length > 0 ? { dailyImpact, dailyImpactComplete } : {}),
        ...(uptimeValue != null ? { uptime30d: uptimeValue, uptimeSource: uptimeSrc } : {}),
        ...(uptimeWindow != null ? { uptimeWindowDays: uptimeWindow } : {}),
        ...(uptimeRep != null ? { uptimeReported: uptimeRep } : {}),
        ...(uptimeRepDays != null ? { uptimeReportedDays: uptimeRepDays } : {}),
        ...(todayWeightedOutageSec != null ? { todayWeightedOutageSec } : {}),
      }
    } else {
      // No Statuspage API — HTTP check + optional scraping (parallel)
      // Uses fetchWithTimeout (no retry) to stay within 50-subrequest budget — EXCEPT the Azure RSS
      // leg below, which retries (#1211); that costs +1 subrequest only on a failed first attempt.
      // #677 — AWS Health public events JSON API (one fetch, all regions, real start+end timestamps)
      if (config.awsHealthApi) {
        const start = Date.now()
        let transportError: unknown
        const res = await fetchTracked(config.awsHealthApi.url, 8000, {
          headers: { 'User-Agent': 'Mozilla/5.0 (compatible; AIWatch/1.0; +https://ai-watch.dev)' },
        }, tracker).catch((err) => {
          transportError = err
          return null
        })
        const latency = Date.now() - start
        if (!res || !res.ok) {
          const sourceReadFailure: StatusSourceReadFailure = res
            ? { source: 'aws-health', phase: 'http', httpStatus: res.status }
            : { source: 'aws-health', phase: 'transport', errorKind: statusSourceTransportErrorKind(transportError) }
          if (res) {
            logStatusSourceReadFailure({ event: 'status_source_read_failure', serviceId: config.id, ...sourceReadFailure, latencyMs: latency })
            res.body?.cancel()
          } else {
            logStatusSourceReadFailure({ event: 'status_source_read_failure', serviceId: config.id, ...sourceReadFailure, latencyMs: latency })
          }
          // #1212 — an unambiguous gone/auth 4xx is the source being GONE, which matters most on THIS
          // leg: the endpoint is undocumented, so its retirement is a live possibility, and without
          // this it would publish a permanent `degraded` with liveness `unknown` — which the
          // source-dead decision HOLDS, so nobody would ever be told the URL died.
          //
          // Everything else — 403/429 above all, this being an undocumented endpoint fetched with a
          // spoofed UA from Worker egress — falls through to the transient path so the streak advances
          // and the #500 persistent-failure alert stays armed.
          if (res && GONE_STATUSES.has(res.status)) {
            return { ...base, status: 'unknown', incidentSourceStale: true, sourceDead: true }
          }
          const shouldDegrade = await trackFetchFailure(trackingStore, kv, config.id, 3, Date.now(), sourceReadFailure)
          // A failed read is not a verdict about the provider.
          return { ...base, status: shouldDegrade ? 'unknown' : 'operational', incidents: [], sourceUnknown: true }
        }
        // Decode the utf-16 (BOM-detected) JSON. A 200 with an unparseable body means the endpoint's
        // shape/encoding drifted \u2014 treat that like a fetch failure (degrade + trip the persistent-failure
        // alert) instead of resetting the failure counter and silently showing "operational, no
        // incidents", which would hide a real outage on this undocumented endpoint (#677 review).
        // #1212 — a sentinel rather than `null`, because a body of literal `null` decodes fine and
        // would otherwise be indistinguishable from a decode that threw. The 30d reason counter exists
        // to outlive the logs, so it must not conflate the two: they take different fixes.
        const DECODE_FAILED = Symbol('decode-failed')
        let body: ArrayBuffer
        try {
          body = await res.arrayBuffer()
        } catch (err) {
          const sourceReadFailure: StatusSourceReadFailure = { source: 'aws-health', phase: 'transport', httpStatus: res.status, errorKind: statusSourceTransportErrorKind(err) }
          logStatusSourceReadFailure({ event: 'status_source_read_failure', serviceId: config.id, ...sourceReadFailure, latencyMs: latency })
          const shouldDegrade = await trackFetchFailure(trackingStore, kv, config.id, 3, Date.now(), sourceReadFailure)
          return { ...base, status: shouldDegrade ? 'unknown' : 'operational', incidents: [], sourceUnknown: true }
        }
        let json: unknown = DECODE_FAILED
        try {
          json = decodeAwsHealthJson(body, res.headers.get('content-type'))
        } catch {}
        // #1212 — the same verdict-not-a-list treatment the RSS leg gets. `parseAwsHealthEvents`
        // returns `[]` for anything it cannot read, which used to clear the streak and publish
        // `operational` — the false recovery this issue closes.
        const health = json === DECODE_FAILED
          ? { ok: false, reason: 'aws-health-unparseable' } as const
          : parseAwsHealthEventsResult(json, config.awsHealthApi.service)
        if (!health.ok) {
          const sourceReadFailure: StatusSourceReadFailure = { source: 'aws-health', phase: json === DECODE_FAILED ? 'decode' : 'shape', httpStatus: res.status }
          logStatusSourceReadFailure({ event: 'status_source_read_failure', serviceId: config.id, ...sourceReadFailure, latencyMs: latency })
          await recordParseFailure(kv, Date.now(), config.id, health.reason)
          const shouldDegrade = await trackFetchFailure(trackingStore, kv, config.id, 3, Date.now(), sourceReadFailure)
          // `sourceUnknown` is what says "our read failed" on the badge and to the withdrawal hold,
          // rather than only in the counter.
          return { ...base, status: shouldDegrade ? 'unknown' : 'operational', incidents: [], sourceUnknown: true }
        }
        resetFetchFailure(trackingStore, config.id)
        // #1212 — same split as the Azure leg: status from the unsliced list, display capped.
        const oursHealth = filterIncidents(health.incidents, config)
        const filtered = oursHealth.slice(0, PUBLISHED_INCIDENT_CAP)
        // #574 — derive currently-degraded AWS regions from the SAME events JSON (all AWS services),
        // attached to bedrock so the supply-chain banner can correlate without an extra fetch.
        const awsRegionHealth = config.id === 'bedrock' ? parseAwsRegionHealth(json) : undefined
        // #713 — AWS Health is an incident feed, NOT a rolling uptime %. We do NOT invent an estimate:
        // uptime stays null (display: "No official uptime published") and the Score is computed
        // on incidents + recovery only. The honest "official-first, no fabricated value" position.
        return {
          ...base,
          status: deriveAwsStatus(oursHealth),
          incidents: filtered,
          ...(awsRegionHealth && Object.keys(awsRegionHealth).length > 0 ? { awsRegionHealth } : {}),
        }
      }

      // Azure RSS — single feed, keyword-filtered (reuses AWS parser)
      if (config.azureRssUrl) {
        // #1211 — retried, on a 4s first attempt rather than the 8s default. This leg intermittently
        // aborts on its own timeout, and three such polls cross `trackFetchFailure`'s threshold into a
        // `degraded` that describes our connection rather than Azure. Nothing else catches it: one
        // source, no probe target, no cross-validation phase it qualifies for.
        const rssRes = await fetchWithRetry(config.azureRssUrl, { timeoutMs: 4000, svcId: config.id, tracker }).catch((err) => {
          console.warn(`[fetchService] ${config.id} Azure RSS failed:`, err instanceof Error ? err.message : err)
          return null
        })
        if (!rssRes || !rssRes.ok) {
          if (rssRes) { console.warn(`[fetchService] ${config.id} Azure RSS HTTP ${rssRes.status}`); rssRes.body?.cancel() }
          // #1212 — an unambiguous gone/auth 4xx is the source being GONE, not an indeterminate read,
          // and `sourceUnknown`'s contract (types.ts) excludes it. Same treatment as the summary.json
          // path: no degrade, out of rankings, and the #689 "status source inactive" operator alert
          // rather than a permanent amber badge nobody is told about. Everything else falls through to the
          // transient path — see the AWS Health leg above.
          if (rssRes && GONE_STATUSES.has(rssRes.status)) {
            return { ...base, status: 'unknown', incidentSourceStale: true, sourceDead: true }
          }
          const shouldDegrade = await trackFetchFailure(trackingStore, kv, config.id)
          // #1212 — `sourceUnknown`: this is our read failing, not a verdict about Azure. It drives the
          // #1004 `unknown` badge instead of a bare amber one, and holds the #1106 withdrawal notice
          // that an empty incident list would otherwise look like grounds for.
          return { ...base, status: shouldDegrade ? 'unknown' : 'operational', incidents: [], sourceUnknown: true }
        }
        // #1212 — a 200 is not a read. The body has to be a feed before its emptiness means anything;
        // otherwise "no incidents" is our own misreading and clearing the streak publishes a recovery
        // we have no evidence for.
        const body = await rssRes.text()
        const parsed = parseAwsRssIncidentsResult(body)
        if (!parsed.ok) {
          console.warn(`[fetchService] ${config.id} Azure RSS unreadable (${parsed.reason}, http=${rssRes.status}, ct=${rssRes.headers.get('content-type')}, chars=${body.length})`)
          await recordParseFailure(kv, Date.now(), config.id, parsed.reason)
          const shouldDegrade = await trackFetchFailure(trackingStore, kv, config.id)
          return { ...base, status: shouldDegrade ? 'unknown' : 'operational', incidents: [], sourceUnknown: true }
        }
        resetFetchFailure(trackingStore, config.id)
        // #1212 — cap AFTER the keyword filter, not inside the parser. This is the whole-Azure
        // firehose and azureopenai's only scoping is `incidentKeywords`, so a parser-side cap counted
        // every other Azure service's entries first: during a broad Azure event — exactly when ours is
        // most likely to be affected — an ONGOING incident was pushed past the cap by newer sibling
        // entries and silently un-published itself mid-outage.
        const ours = mergeSameIdIncidents(filterIncidents(parsed.incidents, config))
        // The cap is a DISPLAY bound. `deriveAwsStatus` reads the unsliced list, because the feed is
        // newest-first and nothing sorts unresolved entries up: deriving from the slice would
        // reintroduce the same silent un-publish, needing 20 newer incidents of our own instead of 20
        // of anyone's.
        const filtered = ours.slice(0, PUBLISHED_INCIDENT_CAP)
        const published = new Set(filtered.map((i) => i.id))
        const upstreamOnlyIncidentIds = parsed.incidents.filter((i) => i.status !== 'resolved' && !published.has(i.id)).map((i) => i.id)
        // #713 — Azure RSS is an incident feed, not a rolling uptime %. No invented estimate: uptime
        // stays null ("No official uptime published"), Score computed on incidents + recovery.
        return {
          ...base,
          status: deriveAwsStatus(ours),
          incidents: filtered,
          ...(upstreamOnlyIncidentIds.length > 0 ? { upstreamOnlyIncidentIds } : {}),
        }
      }

      const start = Date.now()
      const scrapeUrl = config.instatusUrl || config.rssFeedUrl || (config.gcloudProduct ? 'https://status.cloud.google.com/incidents.json' : null)
      let scrapeTransportError: unknown
      let aistudioTransportError: unknown
      let betterStackTransportError: unknown
      const [res, scrapeRes, betterStackRes, aistudioRes] = await Promise.all([
        fetchTracked(config.statusUrl, undefined, undefined, tracker),
        scrapeUrl
          ? fetchTracked(scrapeUrl, undefined, undefined, tracker).catch((err) => {
              scrapeTransportError = err
              console.warn(`[fetchService] ${config.id} scrape failed:`, err instanceof Error ? err.message : err)
              parseErrors++
              return null
            })
          : Promise.resolve(null),
        config.betterStackUrl
          ? fetchTracked(`${config.betterStackUrl}/index.json`, 5000, undefined, tracker).catch((err) => {
              betterStackTransportError = err
              console.warn(`[fetchService] ${config.id} BetterStack uptime fetch failed:`, err instanceof Error ? err.message : err)
              parseErrors++
              return null
            })
          : Promise.resolve(null),
        // aistudio.google.com/status is a secondary source for the gemini service (#310) and the only source of aistudio (#2179).
        // For gemini failure is silent — never break the primary gcloud Vertex feed if Google
        // rotates the public API key or tightens referer enforcement.
        config.aistudioStatus
          ? fetchTracked(AISTUDIO_ENDPOINT, 5000, {
              method: 'POST',
              headers: AISTUDIO_HEADERS,
              body: AISTUDIO_BODY,
            }, tracker).catch((err) => {
              aistudioTransportError = err
              console.warn(`[fetchService] ${config.id} aistudio fetch failed:`, err instanceof Error ? err.message : err)
              return null
            })
          : Promise.resolve(null),
      ])
      const latency = Date.now() - start

      let incidents: Incident[] = []
      let feedXml = ''
      let incidentHistoryStart: string | undefined
      let instatusUptime: number | null = null // #627 — Instatus per-component official uptime%
      // #1017 — MUST stay assigned together with instatusUptime above (both read off the same
      // `parseInstatusUptime()` result, same as instatusReported/instatusReportedDays below) — an edit
      // to one assignment site without the other silently drops todayWeightedOutageSec from the archive.
      let instatusTodayWeightedOutageSec: number | null = null
      let instatusReported: number | null = null // #1006 — the page's own published aggregate (disclosure)
      let instatusReportedDays: number | null = null
      let instatusComponents: ServiceComponent[] = [] // #761 — Instatus per-component snapshot (Next.js reads a published status; Nuxt derives one)
      if (config.instatusUrl) {
        // #1089 — this arm is entered for an Instatus service even when the scrape did NOT come back
        // ok, deliberately. Gating it on `scrapeRes?.ok` (the original shape) meant a failed scrape
        // skipped the whole block — including the MAIN-PAGE read below, which is a separate fetch and
        // usually still fine. That turned one unreadable incident list into a total loss of uptime +
        // the components snapshot. The scrape result is now checked inside, so the two fetches fail
        // independently, as they actually do.
        // #1089 — a STRUCTURAL parse failure must not read as "no incidents". On this branch the
        // badge is `hasOngoing ? 'degraded' : httpStatus`, so an empty list is what makes a service
        // look operational; collapsing a failed parse to `[]` published a false RECOVERY while the
        // incident was still open upstream (observed 2026-07-20, Mistral). The gap was already
        // written down at the top of this file in #761's note — that fix removed one trigger (a
        // 301'ing scrape URL), not the class.
        const parsed = scrapeRes?.ok
          ? parseInstatusIncidentsResult(await scrapeRes.text())
          // The scrape fetch itself failed (`.catch(() => null)`) or returned non-ok. The 404 case is
          // #761's URL-drift scenario — the likeliest real trigger — and it left `incidents` empty
          // with no marker, falling through to `httpStatus` exactly as a bad parse did.
          : ({ ok: false, reason: 'scrape-unreadable' } as const)
        if (!scrapeRes?.ok) {
          console.warn(`[fetchService] ${config.id} Instatus scrape unreadable (${scrapeRes == null ? 'fetch failed' : `HTTP ${scrapeRes.status}`}) — NOT treating as "no incidents"`)
          scrapeRes?.body?.cancel()
        }
        if (parsed.ok) {
          incidents = parsed.incidents
        } else {
          instatusParseFailure = parsed.reason
          console.warn(`[fetchService] ${config.id} Instatus incident parse failed (${parsed.reason}) — NOT treating as "no incidents"`)
          // Deliberately NOT `parseErrors++`: the guard below returns before this branch's
          // `if (parseErrors > 0)` accounting can run, so incrementing here would look like it
          // books the failure while doing nothing. The guard calls `trackFetchFailure` itself —
          // one accounting site, reachable.
        }
        // #627/#635 — Instatus exposes uptime per component (no summary.json). It lives on the MAIN
        // status page (res = statusUrl), not the /incidents listing scraped above — so read res
        // here to extract the named component's uptime% (mistral 'API' Nuxt flat-ref; perplexity
        // 'API' Next.js componentsUptime[id].uptime). Else it shows "Not provided".
        // #761 — the same main-page HTML also carries the per-component snapshot (Next.js publishes a
        // per-component status; Nuxt has none, so parseInstatusComponents derives it from that page's
        // component tree + ongoing-incident attribution), so read it ONCE for uptime + components.
        if (res.ok) {
          const mainHtml = await res.text()
          const instatusComps = parseInstatusComponents(mainHtml)
          const uptimeScope = instatusUptimeScope(config, instatusComps)
          if (uptimeScope) {
            const instatusResult = parseInstatusUptime(mainHtml, uptimeScope)
            instatusUptime = instatusResult?.pct ?? null
            instatusTodayWeightedOutageSec = instatusResult?.todayWeightedOutageSec ?? null // #1017
            // #1006 — the % the page itself shows (over its own ~90-day period), for the side-by-side
            // disclosure. Only kept when it differs from our computed figure. Withheld for a
            // multi-component scope: the page publishes one figure per component, never one for the set.
            if (typeof uptimeScope === 'string') {
              instatusReported = parseInstatusReportedUptime(mainHtml, uptimeScope)
              instatusReportedDays = parseInstatusUptimeDays(mainHtml)
            }
          }
          if (instatusComps.length > 0) {
            instatusComponents = resolveSvcComponents(config, { components: instatusComps })
            // #761 — the #606 curated-id drift signal above is inside the ATLASSIAN branch and gates on
            // `breakdownComponents`, so it never sees the Instatus services even though they carry the
            // same hand-maintained `displayComponentIds`. A rotated/renamed id would drop the breakdown
            // under the ≥2 gate AND silently revert #1062 routing (components.length === 0 →
            // routingTier null). Same warn, applied to the branch that actually produced these.
            if (config.displayComponentIds) {
              const missing = config.displayComponentIds.filter(
                (id) => !instatusComps.some((c) => c.id === id),
              )
              if (missing.length > 0) {
                console.warn(`[fetchService] ${config.id} displayComponentIds missing (Instatus breakdown drift): ${missing.join(', ')}`)
              }
            }
          } else if (config.displayComponentIds) {
            // A service we asserted SHOULD have a breakdown produced none. Distinguishes "parse
            // yielded nothing" from the ordinary "this page has no components" case, which the
            // bare `length > 0` guard otherwise collapses together.
            console.warn(`[fetchService] ${config.id} has displayComponentIds but the Instatus page yielded no components (parse/shape drift?)`)
          }
        } else {
          res.body?.cancel()
        }
      } else if (scrapeRes?.ok) {
        // Cancel statusUrl response body — only res.ok/status is needed for RSS / gcloud services
        res.body?.cancel()
        if (config.rssFeedUrl) {
          const rssText = await scrapeRes.text()
          incidents = config.rssFeedUrl.includes('status.x.ai')
            // #940 — collapse xAI per-region incidents (same event across us-east-1/eu-west-1/…) to
            // ONE canonical incident at the source, so the dashboard list, Analyze modal, RSS/Slack
            // feed, and Discord new+resolved alerts all see a single incident (the older per-surface
            // merges were cycle-local and leaked duplicates across cron cycles).
            // #1337 — the same collapse on the other axis status.x.ai splits an event across: one Grok
            // app outage filed once per SURFACE (`[Grok (iOS)]` / `(Android)` / `(Web)` / …). The two
            // operate on disjoint title shapes, so composing them is order-independent; nested this way
            // only to keep the #940 call visually intact.
            ? mergeXaiGrokSurfaceIncidents(mergeXaiRegionalIncidents(parseXaiRssIncidents(rssText)))
            : parseRssIncidents(rssText)
          feedXml = rssText
        } else if (config.gcloudProduct) {
          const data: GCloudIncident[] = await scrapeRes.json()
          const vertexIncidents = parseGCloudIncidents(data, config.gcloudProduct, config.gcloudProductId)
          if (config.aistudioStatus) {
            for (const inc of vertexIncidents) inc.id = `vertex:${inc.id}`
          }
          incidents = vertexIncidents
        }
      } else {
        // No parser matched — cancel unconsumed response bodies to free connections
        res.body?.cancel()
        scrapeRes?.body?.cancel()
        // #1234 — reaching here with a scrape CONFIGURED means the incident source was unreadable.
        // The arm immediately above is `else if (scrapeRes?.ok)` and every arm before it is guarded on
        // an `instatusUrl` this config does not carry, so a service with
        // `rssFeedUrl`/`gcloudProduct` is here only because the scrape returned non-ok or its fetch
        // threw (`.catch` → null). Before this,
        // the branch booked nothing: `incidents` stayed `[]`, `hasOngoing` was false, and
        // `derivedStatus` fell through to the MAIN page's HTTP code — a plain green badge with no
        // `sourceUnknown`, while `parseErrors === 0` let `resetFetchFailure` clear the streak (and,
        // since #1232, withdraw a live `failSince` pin) every cycle.
        //
        // A throw and a non-ok are the SAME verdict here — we could not read the source — and are
        // treated alike, matching the Instatus arm's `scrapeRes?.ok` test, which is the reference
        // implementation this mirrors (#1089). The throw already incremented `parseErrors` in the
        // fetch's own `.catch`, but that arm DISCARDS `trackFetchFailure`'s return, so it could never
        // reach `unknown` either. It gains the disclosure and the escalation together.
        //
        // A service with no scrape URL at all is NOT a failure and is left alone — that is the
        // genuine "no parser matched" case this arm was written for.
        //
        // A 4xx stays `sourceUnknown` and is deliberately NOT routed through
        // `classifyStatusPageFailure` the way #1212's legs are: there the failing URL IS the whole
        // source, whereas here the feed and the status page are separate fetches, so a 404 feed beside
        // a 200 page is #761's URL drift — a config error, not a retired service.
        scrapeLegFailure = config.rssFeedUrl
          ? 'rss-unreadable'
          : config.gcloudProduct
            ? 'gcloud-unreadable'
            : null
        if (scrapeLegFailure) {
          console.warn(`[fetchService] ${config.id} scrape unreadable (${scrapeRes == null ? 'fetch failed' : `HTTP ${scrapeRes.status}`}) — NOT treating as "no incidents"`)
        }
      }

      if (config.aistudioStatus) {
        // #717 — recover the last-known active aistudio incidents from the prior snapshot when the
        // gated/intermittent aistudio read fails (threw → null / non-OK / unparseable), instead of
        // silently dropping to vertex-only (which made a Gemini incident flap in/out of the dashboard
        // per refresh). All three failure modes funnel through mergeAistudioIncidents; the KV read is
        // lazy (only on a failed read).
        const getCarryOver = () => readLastKnownAistudioIncidents(kv, config.id, Date.now())
        const merge = await mergeAistudioIncidents(incidents, aistudioRes, config.id, getCarryOver, config.aistudioOnly ? AISTUDIO_SCOPE : undefined)
        incidents = merge.incidents
        incidentHistoryStart = merge.historyStart
        parseErrors += merge.parseErrors
        if (config.aistudioOnly && merge.failure) {
          scrapeLegFailure = 'aistudio-unreadable'
          aistudioReadFailure = merge.failure.phase === 'transport'
            ? { ...merge.failure, errorKind: statusSourceTransportErrorKind(aistudioTransportError) }
            : merge.failure
        }
      }

      // Better Stack uptime + status: parse /index.json for aggregate_state and availability
      let betterStackUptime: number | null = null
      let betterStackReported: number | null = null // #1006 — the page's displayed availability (disclosure)
      let betterStackWindow: number | null = null
      let betterStackStat: 'operational' | 'degraded' | 'down' | null = null
      let betterStackPartial = 0
      let betterStackComponents: ServiceComponent[] = []
      let bsDailyImpact: Record<string, DailyImpactLevel> | null = null
      let betterStackMaintenances: ServiceStatus['scheduledMaintenances'] = []
      // #1234 — an unreadable `index.json` is a lost STATUS VERDICT, not just lost uptime:
      // `derivedStatus` below reads `betterStackStat ?? httpStatus`, so a null `betterStackStat`
      // silently substitutes the marketing page's HTTP code for the provider's own aggregate state.
      // The substitution stays (there is nothing better to publish), but it is no longer silent —
      // the leg is booked here and the return carries `sourceUnknown`. Keyed on `betterStackUrl`
      // rather than on `betterStackRes` being non-null so a THROWN fetch (`.catch` → null) books the
      // same verdict as a non-ok one, as on the scrape leg above.
      if (config.betterStackUrl && !betterStackRes?.ok) {
        console.warn(`[fetchService] ${config.id} BetterStack index.json unreadable (${betterStackRes == null ? 'fetch failed' : `HTTP ${betterStackRes.status}`}) — the aggregate state is NOT readable this cycle`)
        betterStackRes?.body?.cancel()
        betterStackLegFailure = 'betterstack-unreadable'
      }
      if (betterStackRes?.ok) {
        try {
          const bsData: BetterStackIndex = await betterStackRes.json()
          // #1829 — uptime, status, partial count and calendar read the resources the breakdown shows.
          // The reported figure stays page-wide: it is what the provider's page displays.
          const bsScoped = withoutDeniedBetterStackResources(bsData, config.componentDenylist)
          betterStackUptime = parseBetterStackUptime(bsScoped)
          betterStackWindow = parseBetterStackUptimeWindowDays(bsScoped)
          betterStackReported = parseBetterStackReportedUptime(bsData)
          betterStackStat = parseBetterStackStatus(bsScoped)
          betterStackPartial = parseBetterStackPartialCount(bsScoped)
          // #606 Cat C — per-resource breakdown grouped by status_page_section. componentDenylist
          // drops noise sections (e.g. Website).
          betterStackComponents = parseBetterStackComponents(bsData, { denylist: config.componentDenylist })
          bsDailyImpact = parseBetterStackDailyImpact(bsScoped)
          // Filter out planned-maintenance events (report_type='maintenance') — signal 3 of 3.
          // Catches custom-titled maintenance events like "Authorization System Restart" (#503)
          // where the title contains no maintenance keyword (signal 1) and pubDate is not future (signal 2).
          const maintenanceIds = parseBetterStackMaintenanceIds(bsData)
          const declaredOutages = parseBetterStackDeclaredOutages(bsData)
          if (declaredOutages.size > 0) {
            incidents = parseRssIncidents(feedXml, Date.now(), new Set(declaredOutages.keys()))
          }
          betterStackMaintenances = parseBetterStackScheduledMaintenances(bsData)
          if (maintenanceIds.size > 0) {
            const before = incidents.length
            incidents = incidents.filter(inc => !maintenanceIds.has(inc.id))
            if (incidents.length < before) {
              console.debug(`[fetchService] ${config.id} filtered ${before - incidents.length} maintenance incident(s) via index.json report_type`)
            }
          }
          // Reconcile RSS incidents with index.json resolved status (authoritative)
          const resolvedIds = parseBetterStackResolvedIds(bsData)
          if (resolvedIds.size > 0) {
            let matched = 0
            for (const inc of incidents) {
              if (inc.status !== 'resolved' && resolvedIds.has(inc.id)) {
                matched++
                inc.status = 'resolved'
                if (!inc.resolvedAt && inc.timeline?.length) {
                  inc.resolvedAt = inc.timeline[inc.timeline.length - 1].at
                  const last = inc.timeline[inc.timeline.length - 1]
                  if (last.stage !== 'resolved') last.stage = 'resolved'
                }
                if (!inc.duration && inc.startedAt && inc.resolvedAt) {
                  inc.duration = formatDuration(new Date(inc.startedAt), new Date(inc.resolvedAt))
                }
                inc.title = inc.title.replace(/ — down$/, ' — recovered')
              }
            }
            const unresolved = incidents.filter(i => i.status !== 'resolved')
            if (matched === 0 && unresolved.length > 0) {
              console.debug(`[fetchService] ${config.id} resolvedIds=[${[...resolvedIds].join(',')}] but no RSS IDs matched (RSS IDs: ${incidents.map(i => i.id).join(',')})`)
            }
          }
          // #1292 — GAP-FILL from `status_history`. BetterStack stopped publishing its monitor
          // auto-events to `/feed`, so a service whose incident stream was entirely monitor-derived
          // (`helicone`, `together`) now parses a healthy 200 with zero items and publishes "no
          // incidents" over live downtime — and `score.ts` then pays out Incidents 25/25 and
          // Recovery 15/15 because both derive from `service.incidents`. Nothing books a failure,
          // so this is NOT reachable by #1199/#1234 (those need a read that FAILED — a non-ok
          // response or a thrown fetch — and this one succeeds).
          //
          // RSS stays AUTHORITATIVE: it carries real titles and intra-day granularity that
          // `status_history`'s per-day buckets cannot. Days the feed already accounts for are
          // excluded BEFORE runs are formed, so a feed item covering one day of a long outage
          // suppresses that day only — dropping the whole run would re-create the under-report this
          // change exists to end.
          //
          // Claiming is keyed by (RESOURCE, page-local day). A monitor-style title names its
          // resource ("eu.api.helicone.ai — down") and claims that one; a HAND-WRITTEN title
          // (modal, huggingface) names none, so it claims the whole day rather than risk duplicating
          // a declared incident. Either also claims the resources its report affects (#2228).
          //
          // The day is the PAGE-LOCAL one, because that is the bucket `status_history` is cut on. An
          // earlier version keyed on the UTC date and padded ±1 day to absorb the mismatch — which
          // over-claimed by construction: on a UTC page a 2-hour feed item on the 11th discarded 11
          // hours of unpublished downtime on the 10th and 12th, re-creating this issue's own failure
          // mode one day either side of every feed item. Converting the instant makes the comparison
          // exact, so no padding is needed.
          const ANY_RESOURCE = '*'
          const { tz: pageTz } = resolveBetterStackTimeZone(bsData.data?.attributes?.timezone)
          // Longest first: these names nest (`helicone.ai` is a substring of `eu.api.helicone.ai`), so
          // a first-match scan credits the eu.api item to the bare domain and leaves eu.api unclaimed.
          // EVERY resource name, denylist NOT applied: the denylist decides what gets synthesized, not
          // what a feed title may be attributed to. Filtering it would make a `"Website went down"`
          // item match nothing, fall to the catch-all, and suppress every other resource that day.
          const bsResourceNames = betterStackResourceNames(bsData).sort((a, b) => b.length - a.length)
          // Built from the RAW feed list, before `filterIncidents` drops anything: an incident that
          // `incidentExclude`/`incidentKeywords` will discard still proves the feed SPOKE about that
          // day, which is the only question here. No BetterStack service sets either option today.
          const claimedDays = new Set<string>()
          let unmatchedTitles = 0
          for (const inc of incidents) {
            // Case-insensitive, like every other name comparison on this payload: a feed title that
            // cases the host differently would otherwise match nothing, fall to the catch-all, and
            // suppress every resource that day.
            const title = inc.title.toLowerCase()
            const named = bsResourceNames.find((n) => title.includes(n.toLowerCase())) ?? ANY_RESOURCE
            // #1292 — the catch-all is deliberate for a hand-written title that names no resource, but
            // it is ALSO what fires if BetterStack changes its auto-event title format (dropping the
            // hostname, say) — and a title-format change is precisely what started this issue. Every
            // day with any feed item would then claim all resources and synthesis would silently stop.
            if (named === ANY_RESOURCE) unmatchedTitles++
            const from = Date.parse(inc.startedAt)
            // An UNRESOLVED item has no end, and collapsing it to its start day leaves day 3 of a
            // running outage unclaimed — the parser would then publish a closed "— recovered" for a
            // day the provider still calls down. It claims through now instead.
            const to = inc.resolvedAt ? Date.parse(inc.resolvedAt) : Date.now()
            if (Number.isNaN(from) || Number.isNaN(to)) continue
            // Step in half-days so every local day the incident touches is covered without needing
            // calendar arithmetic, and clamp the walk so a malformed far-future date cannot spin.
            const end = Math.min(Math.max(to, from), from + 366 * 86_400_000)
            const claimants = new Set([named, ...(declaredOutages.get(inc.id) ?? [])])
            for (let at = from; at < end; at += 43_200_000) {
              for (const c of claimants) claimedDays.add(`${c}\u0000${zonedDayOf(at, pageTz)}`)
            }
            // The loop stops short of `end`, so claim its day explicitly rather than stepping PAST
            // it — an extra half-day of slack silently claims the following day too.
            for (const c of claimants) claimedDays.add(`${c}\u0000${zonedDayOf(end, pageTz)}`)
          }
          // Every item falling through is the schema-drift signature, not the hand-written-incident one.
          if (unmatchedTitles > 0 && unmatchedTitles === incidents.length && bsResourceNames.length > 0) {
            console.warn(`[fetchService] ${config.id} #1292 no feed title matched any of the ${bsResourceNames.length} known resources (${unmatchedTitles} item(s)) — every day is being claimed for EVERY resource, which suppresses synthesis service-wide`)
          }
          // #1292 — synthesis gets its OWN try. It is the LAST statement in the enclosing one, and it
          // is now the sole incident source for a service whose feed died — so a throw anywhere in it
          // (an `Intl` call on a hostile timezone string, a malformed history row) used to be caught
          // by the outer handler as "BetterStack parse failed", discarding the uptime, status and
          // calendar results already computed above it. Worse, the card then reads green with zero
          // incidents, which is indistinguishable from a healthy service: the warn is the only trace.
          try {
            // How far back the FEED can still speak. A day older than its oldest surviving item is one
            // where silence proves nothing — the item aged out of the 20-group parse or off `/feed`
            // entirely — and the accumulator may already hold that outage from RSS. Same watermark
            // discipline `prunePhantomIncidents` uses for the same reason. An EMPTY feed sets no floor,
            // which is the #1292 case: nothing to age out, so silence across the window is real.
            let feedFloor: string | undefined
            for (const inc of incidents) {
              const at = Date.parse(inc.startedAt)
              if (Number.isNaN(at)) continue
              const day = zonedDayOf(at, pageTz)
              if (!feedFloor || day < feedFloor) feedFloor = day
            }
            const synthesized = parseBetterStackDowntimeIncidents(bsData, {
              denylist: config.componentDenylist,
              notBefore: feedFloor,
              isClaimed: (resource, day) =>
                claimedDays.has(`${resource}\u0000${day}`) || claimedDays.has(`${ANY_RESOURCE}\u0000${day}`),
            })
            if (!synthesized.some((i) => !i.accruing) && incidents.length > 0 && feedFloor) {
              // The transition, not the steady state. `feedFloor` is the day of the OLDEST surviving feed
              // item, so ONE hand-written incident published today sets the floor to today and every
              // history day is then either accruing or out of reach — the whole 30-day gap-fill vanishes
              // on the next poll and the live Score reverts, while `incidents:monthly` keeps the banked
              // rows (they are `finalStatus: 'resolved'`, which `prunePhantomIncidents` never touches).
              // Two published numbers for one service then disagree. Nothing else observes this: the
              // debug line below is guarded on `length > 0`, and an ABSENT log is not an observable
              // outcome. BetterStack's monitor auto-events died; its ability to post a manual incident
              // did not, so this is a live path, not a hypothetical.
              console.warn(`[fetchService] ${config.id} #1292 gap-fill fully suppressed — feedFloor=${feedFloor} from ${incidents.length} feed item(s); no status_history day is both inside the window and older than the floor`)
            }
            if (synthesized.length > 0) {
              // Debug, not warn: for a service whose feed died this is the permanent steady state, and
              // `fetchService` runs on every `/api/status` request — a warn would be traffic-shaped and
              // read as noise rather than as an anomaly. Nor is it counted: the durable record is the
              // synthesized incidents themselves, published on `/api/status` and stored in
              // `incidents:monthly`, each tagged `derived: 'status_history'`.
              console.debug(`[fetchService] ${config.id} #1292 synthesizing ${synthesized.length} downtime incident(s) the feed did not publish (feed yielded ${incidents.length})`)
              // Sorted as ONE list, not appended: `parseRssIncidents` output is feed order, so before
              // this change `incidents[0]` was the newest — and two consumers still read a raw prefix
              // (`api/_is-down/html-template.ts`'s "Last incident" header, `/api/v1/status/:id`'s
              // slice(0,5)). Appending would let an older RSS item head the array while the card below
              // it, which does sort, showed a newer one.
              //
              // ONGOING FIRST, then newest. Sorting by `startedAt` alone is not what those two prefix
              // consumers need: a feed item's claim walk credits only the resources it names or affects,
              // so other resources' buckets on later days survive beside a live incident and outrank it
              // by start time. The is-down header would then read "Last incident: <yesterday's bucket>"
              // directly under a "Yes — down" answer, while the incident LIST on the same page — which
              // sorts ongoing-first — named a different one. `/api/v1/status/:id`'s slice(0,5) could drop
              // the live incident entirely. Mirrors the SPA's `compareIncidents`.
              incidents = [...incidents, ...synthesized].sort(compareIncidentsOngoingFirst)
            }

          } catch (err) {
            // Scoped so the reader can tell WHICH half failed. Everything above survives.
            console.warn(`[fetchService] ${config.id} #1292 status_history synthesis failed — the feed is the only incident source this cycle:`, err instanceof Error ? err.message : err)
          }
        } catch (err) {
          console.warn(`[fetchService] ${config.id} BetterStack parse failed:`, err instanceof Error ? err.message : err)
          betterStackLegFailure = 'betterstack-unreadable'
        }
      }

      const filtered = filterIncidents(incidents, config)
      const hasOngoing = filtered.some((i) => i.status !== 'resolved')
      const httpStatus = res.ok || res.status === 403 ? 'operational' : 'degraded'
      // BetterStack: use aggregate_state + resource threshold only (RSS items are per-model
      // monitoring events, not service-level incidents — using them triggers false degraded)
      // Non-BetterStack: use RSS incidents for status determination
      const derivedStatus = config.betterStackUrl
        ? (betterStackStat ?? httpStatus)
        : (hasOngoing ? 'degraded' : httpStatus)

      // #1089 — the incident list is unreadable, so `hasOngoing === false` above carries no
      // information and `derivedStatus` must not be published. Route through the SAME primitive the
      // two sibling unknown-source paths already use (the summary 5xx / throw returns below):
      // `sourceUnknown` + `trackFetchFailure`'s consecutive-failure gate, so the UI says "we cannot
      // read this source" (`svc.sourceUnknown.*`, #1004) instead of showing a green badge, and a
      // single transient blip does not fabricate an outage either. This closes the case #761's note
      // at the top of this file described but only mitigated: the discarded `shouldDegrade`.
      // (Deliberately NOT annotated `string`: keeping the union means a typo'd or invented reason
      // fails the type-check instead of landing an unreadable bucket in the KV counter.)
      const sourceParseFailure = instatusParseFailure
      if (sourceParseFailure) {
        // #1089 follow-up — book EVERY failure, not just the 3-strike crossings `trackFetchFailure`
        // records. A single failed cycle already drops the service out of `/api/statusline/down` and
        // makes the plugin monitor emit a false "✅ recovered", so the rising-edge counter is blind to
        // the metric the remaining decision needs. 30d retention, so a weekly check sees the window.
        await recordParseFailure(kv, Date.now(), config.id, sourceParseFailure)
        const sourceReadFailure: StatusSourceReadFailure | undefined = sourceParseFailure === 'scrape-unreadable'
          ? scrapeRes
            ? { source: 'instatus-scrape', phase: 'http', httpStatus: scrapeRes.status }
            : { source: 'instatus-scrape', phase: 'transport', errorKind: statusSourceTransportErrorKind(scrapeTransportError) }
          : undefined
        if (sourceReadFailure) logStatusSourceReadFailure({ event: 'status_source_read_failure', serviceId: config.id, ...sourceReadFailure, latencyMs: latency })
        const shouldDegrade = await trackFetchFailure(trackingStore, kv, config.id, 3, Date.now(), sourceReadFailure)
        return {
          ...base,
          status: shouldDegrade ? 'unknown' : 'operational',
          sourceUnknown: true,
          // Carry what WAS measured successfully. The main-page fetch is independent of the scrape, so
          // uptime + components usually survive a scrape/parse failure — dropping them would turn one
          // unreadable list into a wholesale data loss. `uptimeSource` must travel WITH `uptime30d` or the figure ships
          // without provenance and the UI/archive treat it as unavailable.
          uptime30d: instatusUptime ?? base.uptime30d,
          ...(instatusUptime != null ? { uptimeSource: 'official' as const } : {}),
          ...(instatusTodayWeightedOutageSec != null ? { todayWeightedOutageSec: instatusTodayWeightedOutageSec } : {}), // #1017
          // #1006's side-by-side disclosure comes from the SAME independent main-page fetch as
          // `instatusUptime`, so carrying one without the others would silently drop the
          // comparison on every parse failure.
          ...(instatusReported != null ? { uptimeReported: instatusReported } : {}),
          ...(instatusReportedDays != null ? { uptimeReportedDays: instatusReportedDays } : {}),
          ...(instatusComponents.length > 0 ? { components: instatusComponents } : {}),
        }
      }

      // #1234 — ONE accounting site for this path's legs. The scrape and `index.json` are
      // independent fetches, so both can fail in a cycle, and the coalesce picks which reason is
      // ATTRIBUTED. Ordered scrape-first because the scrape is the incident source — the thing whose
      // absence makes an empty list read as health. The losing reason is not booked separately: two
      // failed legs are ONE unreadable cycle, and counting them twice would make a two-leg service
      // climb the ramp at a different rate than a one-leg service for the same outage.
      const legFailure = scrapeLegFailure ?? betterStackLegFailure
      const sourceReadFailure: StatusSourceReadFailure | undefined = legFailure === scrapeLegFailure && scrapeLegFailure
        ? aistudioReadFailure ?? (scrapeRes
          ? { source: config.rssFeedUrl ? 'rss' : 'gcloud', phase: 'http', httpStatus: scrapeRes.status }
          : { source: config.rssFeedUrl ? 'rss' : 'gcloud', phase: 'transport', errorKind: statusSourceTransportErrorKind(scrapeTransportError) })
        : legFailure === betterStackLegFailure && betterStackLegFailure
          ? betterStackRes
            ? { source: 'betterstack', phase: betterStackRes.ok ? 'decode' : 'http', httpStatus: betterStackRes.status }
            : { source: 'betterstack', phase: 'transport', errorKind: statusSourceTransportErrorKind(betterStackTransportError) }
          : undefined
      let legShouldDegrade = false
      // #1234 — an unreadable leg only reaches the WIRE where the verdict it leaves behind is a false
      // green. See the return below for why the other verdicts are untouched.
      const legFalseGreen = legFailure != null && derivedStatus === 'operational'

      // Reset or track. Written as ONE chain rather than a guard beside the old `if` so that
      // `resetFetchFailure` is structurally unreachable on a failed leg — the defect this issue is
      // about was precisely that the reset ran while a leg was dead.
      if (legFailure) {
        // Book EVERY failure, not just the 3-strike crossings `trackFetchFailure` records — the same
        // reasoning as the `sourceParseFailure` guard above: one failed cycle already publishes a
        // service with no incidents, so a rising-edge counter cannot answer how often this fires.
        await recordParseFailure(kv, Date.now(), config.id, legFailure)
        if (sourceReadFailure) logStatusSourceReadFailure({ event: 'status_source_read_failure', serviceId: config.id, ...sourceReadFailure, latencyMs: latency })
        legShouldDegrade = await trackFetchFailure(trackingStore, kv, config.id, 3, Date.now(), sourceReadFailure)
      } else if (parseErrors > 0) {
        console.warn(`[fetchService] ${config.id} completed with ${parseErrors} parse error(s)`)
        await trackFetchFailure(trackingStore, kv, config.id)
      } else {
        resetFetchFailure(trackingStore, config.id)
      }

      // aistudio has no uptime/impact RPC — derive dailyImpact from the
      // post-filter incident list.
      const aistudioDailyImpact = config.aistudioStatus
        ? computeDailyImpactFromIncidents(filtered)
        : null
      // #1012 — likewise synthesize the API/Multimodal Live component breakdown from the same
      // post-filter incident list (aistudio has no dedicated component-status endpoint either).
      // Shares aistudioDailyImpact's accepted limitation just above: both read only what `filtered`
      // currently holds, so a multi-day aistudio outage (past the #717 24h carry-over cap, nothing
      // left to hold) reads as a stale "operational"/clean calendar rather than an explicit unknown —
      // `ServiceComponent.status` has no unknown state to say otherwise. Not a NEW class of wrongness:
      // gemini's own badge (`derivedStatus` below) is ALSO derived vertex-only on a failed aistudio
      // read, so the breakdown asserts nothing more confidently than the badge already does from the
      // same incomplete data. A same-cycle trust gate was tried and reverted (#1012 review, 3 rounds):
      // the only reliable read-freshness signal would be a NEW persisted last-successful-read timestamp
      // (`cacheWrite` unconditionally re-caches gemini every cycle regardless of aistudio's own outcome,
      // so "was gemini ever cached" proves nothing here) — out of this issue's scope; tracked as a
      // follow-up rather than layering another heuristic.
      const aistudioComponents = config.aistudioStatus && !config.aistudioOnly
        ? synthesizeAistudioComponents(filtered)
        : []

      const dailyImpact = bsDailyImpact ?? aistudioDailyImpact

      return {
        ...base,
        // #1234 — the wire disclosure is scoped to the FALSE GREEN, which is what this issue measured:
        // all four services in its table published `operational` over a source nobody could read. A
        // `degraded`/`down` verdict is left exactly as it was — it is not a false all-clear, it was
        // never measured here, and touching it cost three defects across two review rounds (the
        // retired `degraded` + `sourceUnknown` pair that `normalizeCachedService` rewrites; then a
        // live corroborated outage collapsing to `unknown` at strike 1; then a readable provider
        // `down` erased at strike 3). Publishing `shouldDegrade ? 'unknown' : 'operational'` is what
        // every sibling arm does (#1089/#1123/#1212); this path's only difference is that it must
        // first ask whether `operational` is even what it was about to say.
        //
        // The BOOKING above is deliberately NOT scoped: `recordParseFailure` + `trackFetchFailure` run
        // on every unreadable leg whatever the verdict, so the durable counter still answers "how
        // often does this happen" on paths where the badge says nothing about it.
        status: legFalseGreen && legShouldDegrade ? 'unknown' : derivedStatus,
        ...(legFalseGreen ? { sourceUnknown: true } : {}),
        incidents: filtered,
        ...(betterStackMaintenances.length > 0 ? { scheduledMaintenances: betterStackMaintenances } : {}),
        ...(incidentHistoryStart ? { incidentHistoryStart } : {}),
        // Better Stack publishes its own per-day record, the same class as Atlassian's buckets. AI Studio's
        // map is derived from `filtered` (#1788), so the calendar still paints the incidents themselves.
        ...(dailyImpact && Object.keys(dailyImpact).length > 0 ? { dailyImpact, dailyImpactComplete: bsDailyImpact != null } : {}),
        ...(betterStackUptime != null
          ? {
              uptime30d: betterStackUptime,
              uptimeSource: 'platform_avg' as const,
              ...(betterStackWindow != null ? { uptimeWindowDays: betterStackWindow } : {}),
              // #1006 — Better Stack's own displayed availability (over its ~90-day window), shown beside
              // our 30-day figure when it differs.
              ...(betterStackReported != null && betterStackReported !== betterStackUptime
                ? { uptimeReported: betterStackReported, uptimeReportedDays: 90 }
                : {}),
            }
          : instatusUptime != null
            // #627 — Instatus component uptime. #1006 — COMPUTED by us over the trailing 30 days from the
            // page's own outage records (Next.js `componentsUptime[].outages`, Nuxt `days[].events`), not
            // copied from its published aggregate (their pages declare `maxUptimeDays: 90`).
            ? {
                uptime30d: instatusUptime,
                uptimeSource: 'official' as const,
                ...(instatusTodayWeightedOutageSec != null ? { todayWeightedOutageSec: instatusTodayWeightedOutageSec } : {}), // #1017
                ...(instatusReported != null && instatusReported !== instatusUptime
                  ? { uptimeReported: instatusReported, ...(instatusReportedDays != null ? { uptimeReportedDays: instatusReportedDays } : {}) }
                  : {}),
              }
            : {}),
        ...(betterStackPartial > 0 ? { partialCount: betterStackPartial } : {}),
        ...(betterStackComponents.length > 0
          ? { components: betterStackComponents }
          : instatusComponents.length > 0
            ? { components: instatusComponents } // #761 — Instatus per-component snapshot (Next.js + Nuxt)
            : aistudioComponents.length > 0
              ? { components: aistudioComponents } // #1012 — API + Multimodal Live, incident-derived
              : {}),
      }
    }
  } catch (err) {
    // Fetch failure (timeout/network) ≠ confirmed outage.
    // Require 3 consecutive failures before marking degraded to avoid transient timeout noise
    // (e.g., Together's status page is slow ~3s, intermittent timeouts under load).
    console.error(`[fetchService] ${config.id} failed:`, err)
    // #714 — a thrown fetch (timeout / connection reset / the cross-host 302→4xx redirect-follow
    // throwing from CF egress) is an INDETERMINATE verdict, NOT a recovery. Flag `sourceUnknown` so the
    // source-inactive alert holds a prior dead state instead of misreading the throw as "recovered"
    // (the #714 flap reproduced only from CF egress, where the redirect intermittently throws).
    const shouldDegrade = await trackFetchFailure(trackingStore, kv, config.id)
    return { ...base, status: shouldDegrade ? 'unknown' : 'operational', sourceUnknown: true }
  }
}

// ── Fetch All Services (parallel, with KV fallback) ──

export const CACHE_KEY = 'services:latest'

/** Service IDs that use statusComponentId — used by cron for component mismatch alerts */
export const COMPONENT_ID_SERVICES: { id: string; name: string; statusComponentId: string }[] =
  SERVICES.filter((s) => s.statusComponentId).map((s) => ({ id: s.id, name: s.name, statusComponentId: s.statusComponentId! }))

/** Pure — is `s` in the `statusComponentIds` badge-worst-of group (#1179's original scope)? Extracted
 *  so the roster's membership rule is testable against a synthetic config, not only against whatever
 *  `SERVICES` happens to hold today — a `SERVICES`-only assertion cannot fail if no live service
 *  currently exercises the boundary it's meant to guard (#957 review round 1). */
export function isBadgePartialGroup(s: Pick<ServiceConfig, 'statusComponentIds'>): boolean {
  return Boolean(s.statusComponentIds && s.statusComponentIds.length > 0)
}

/** Pure — is `s` in the uptime partial-resolve group? A configured multi-component uptime scope can
 *  come from `statusComponentIds`, or from a list-valued `incidentIoComponentId` when that field is
 *  absent. */
export function isUptimePartialGroup(s: Pick<ServiceConfig, 'statusComponentIds' | 'incidentIoComponentId'>): boolean {
  return Boolean(s.statusComponentIds?.length && s.incidentIoComponentId) ||
    (!s.statusComponentIds && Array.isArray(s.incidentIoComponentId) && s.incidentIoComponentId.length > 1)
}

/** #1179 (+ #957) — services whose uptime OR badge is a worst-of over more than one id, i.e. the ones
 *  that CAN resolve partially and so need `detectPartialResolves`' cron sweep. Derived from SERVICES so
 *  adding a service to either group enrolls it with no second list to keep in sync. Carries no
 *  `componentsUrl` flag: whether a resolve actually fell back to `summary.json` is an observation
 *  `fetchService` records on the entry, not something config can answer. */
export const PARTIAL_COMPONENT_SERVICES: { id: string; name: string; scope: 'badge' | 'uptime'; field: 'statusComponentIds' | 'incidentIoComponentId' }[] = [
  ...SERVICES.filter(isBadgePartialGroup).map((s) => ({ id: s.id, name: s.name, scope: 'badge' as const, field: 'statusComponentIds' as const })),
  ...SERVICES.filter(isUptimePartialGroup).map((s) => ({ id: s.id, name: s.name, scope: 'uptime' as const, field: s.statusComponentIds ? 'statusComponentIds' as const : 'incidentIoComponentId' as const })),
]

// ── Platform grouping for quorum-based outage detection ──
// When 70%+ of services on the same status page platform fail simultaneously,
// it's likely a platform outage (e.g., Atlassian Statuspage down), not individual service failures.

type StatusPlatform = 'atlassian' | 'incident-io' | 'betterstack' | 'instatus' | 'other'

function getServicePlatform(config: ServiceConfig): StatusPlatform {
  if (config.apiUrl?.includes('/api/v2/summary.json')) return 'atlassian'
  if (config.incidentIoBaseUrl) return 'incident-io'
  if (config.betterStackUrl) return 'betterstack'
  if (config.instatusUrl) return 'instatus'
  return 'other'
}

/** #1233 — "this verdict may be OUR read failing rather than the service": a status that is not
 *  `operational`, with no incident named to back it up.
 *
 *  `unknown` is the fetch-failure verdict since #1233; `degraded` with an empty incident list is kept
 *  because that is what the same test caught BEFORE the split (a page reporting degraded while naming
 *  no incident), and every caller here asks the same "is our read the problem?" question. Dropping the
 *  `degraded` arm would silently shrink what platform-outage quorum and cross-validation consider.
 *
 *  Shared by `detectPlatformOutage`'s quorum count, the `degradedFromFetch` set, and the three
 *  cross-validation phase guards in `fetchAllServices` — previously separate copies of the same inline
 *  test. The quorum copy is the one that would have broken SILENTLY when the fetch-failure verdict
 *  changed value: its comment said "degraded with no incidents = likely fetch failure" while no fetch
 *  failure produces `degraded` any more, so it would have stopped counting the population it exists to
 *  detect — under-counting, not counting zero, since a page reporting degraded while naming no incident
 *  still lands in the set — with nothing failing to say so. `platform-outage.test.ts` now pins both
 *  arms.
 *
 *  #1329 — `sourceDead` is excluded even though it now also publishes `unknown`: a dead status PAGE has
 *  its own dedicated promotion path (the `sourceDead` loop at the end of `fetchAllServices`, probe-only,
 *  never quorum), and admitting it here double-processes it — quorum could force it `operational` with
 *  no probe evidence at all, and a failing probe could force it `degraded` while the display layer still
 *  shows the neutral badge (`sourceDead` alone drives that). It would also inflate a platform's quorum
 *  ratio with a sibling whose SOURCE died, not whose SERVICE is failing. */
export function isReadSuspect(s: Pick<ServiceStatus, 'status' | 'incidents' | 'sourceDead'>): boolean {
  return !s.sourceDead && (s.status === 'unknown' || s.status === 'degraded') && s.incidents.length === 0
}

/** Detect platform-level outage: 70%+ simultaneous fetch failures on a platform.
 *  Returns set of service IDs affected by platform outage. */
export function detectPlatformOutage(
  services: ServiceStatus[],
  configs: ServiceConfig[],
  threshold = 0.7,
): Set<string> {
  if (services.length !== configs.length) {
    console.error(`[detectPlatformOutage] array length mismatch: ${services.length} services vs ${configs.length} configs — skipping`)
    return new Set<string>()
  }
  const platformGroups = new Map<StatusPlatform, { total: number; degraded: number; ids: string[] }>()

  for (let i = 0; i < services.length; i++) {
    const platform = getServicePlatform(configs[i])
    if (platform === 'other') continue
    if (!platformGroups.has(platform)) platformGroups.set(platform, { total: 0, degraded: 0, ids: [] })
    const group = platformGroups.get(platform)!
    group.total++
    group.ids.push(services[i].id)
    if (isReadSuspect(services[i])) {
      // status with no incidents named = likely fetch failure, not real incident
      group.degraded++
    }
  }

  const affected = new Set<string>()
  for (const [platform, group] of platformGroups) {
    if (group.total >= 3 && group.degraded / group.total >= threshold) {
      console.warn(`[platform-outage] ${platform}: ${group.degraded}/${group.total} services failed — platform outage detected`)
      for (const id of group.ids) affected.add(id)
    }
  }
  return affected
}

/** #1268 — 90 days, raised from 48h. The daily summary only ever reads TODAY's key, so retention was
 *  set to the shortest thing that satisfied that one reader — which left the counter unable to answer
 *  anything retrospective, and it is the only record we keep of when the probe overrode a service's
 *  verdict at all.
 *
 *  What a key on date D licenses, exactly: on D, this service was read-suspect for three consecutive
 *  cycles and its probe was healthy, so the probe overruled the fetch verdict. It does NOT by itself
 *  date a change in how a source fails — `isReadSuspect` also admits a page reporting `degraded` with
 *  no incident named, and an ordinary multi-cycle 5xx or timeout episode produces the same key. For a
 *  service already KNOWN to have been publishing `sourceDead`, the first key does bound when it stopped
 *  answering an unambiguous gone-4xx, because `isReadSuspect` excludes `sourceDead` outright (#1329) and
 *  that path never enters `degradedFromFetch` — but 403 and 429 are deliberately excluded from
 *  `dead-source` on the Statuspage summary leg, so even that reading is a bound and not a proof. Corroborate with `fetch-fail:daily`.
 *
 *  Character.AI's failure mode changed somewhere between 2026-08-01 and 2026-08-18 and dating it needed
 *  Wayback captures of a third-party status host, because these keys had expired. 90d covers the same
 *  window as the `history:` daily record so the two can be read for one day side by side; the precedent
 *  for extending a forensic counter is `AI_USAGE_TTL_S` (#995, 2d → 30d). Retention only — the write
 *  rate is unchanged, and no reader looks at a past date. */
export const CROSS_VALID_SUPPRESSED_TTL_S = 90 * 86400

/**
 * Increment the daily "probe overrode a status-page degraded status" suppression counter.
 * Surfaced in the daily summary alongside fetch-fail:daily to distinguish a probe-healthy
 * false positive from a real outage where the probe also spiked. Never throws — kvPut
 * swallows + logs its own KV failures (returns false). Extracted + unit-tested because the
 * inline call previously shipped with `kvPut` un-imported, throwing a ReferenceError that
 * crashed all of fetchAllServices() (#501).
 */
export async function recordProbeSuppression(kv: KVNamespace, svcId: string, date: string): Promise<void> {
  const supKey = `cross-valid:suppressed:${svcId}:${date}`
  const prev = parseInt(await kv.get(supKey).catch(() => null) ?? '0', 10) || 0
  await kvPut(kv, supKey, String(prev + 1), { expirationTtl: CROSS_VALID_SUPPRESSED_TTL_S })
}

/**
 * #1021 — down-classify a NON-reliability advisory incident (usage-limits / quota / billing / deprecation
 * / model-access, no outage signal) to `impact: null`, generalizing the #707 AWS-Health carve-out to EVERY
 * provider. A quota notice a provider posts as a `minor` status-page "incident" (e.g. Codex's June "Usage
 * Limits Depleting Faster Than Expected", 72h) is not an availability outage, so counting its duration as
 * downtime inflates `totalDowntimeMin` and drops the Score. Applied at the SINGLE fetchAllServices choke
 * point (alongside #904 suppression) so every downstream consumer of the returned list sees it consistently:
 *   - the live /api/status list;
 *   - the live Score (calculateAIWatchScore already excludes null-impact per #707/#261);
 *   - the go-forward monthly accumulator (stores `impact` from svc.incidents → future archives read null);
 *   - the cron alert path — `buildIncidentAlerts` REFRAMES an advisory informational (ℹ️ / blurple /
 *     "Advisory", no fallback), so the Discord alert, the Slack/RSS feed, and the #486 user webhooks (which
 *     all inherit the alert object) no longer frame a quota notice as a red "🔴 New Incident" outage;
 *     and the outage-promotion tooling skips it via the shared `isNonOutageAlert` predicate — the #778
 *     operator phone push included, since #1184. That reframing is keyed on `isNonReliabilityAdvisory`
 *     in alerts.ts (not this null impact), so a mis-parsed null-impact REAL incident keeps the outage alert.
 *     Flap/hold (`isFlapNotice`) is unchanged (both `minor` and `null` fall through to the title-shape test,
 *     which a usage-limit title does not match).
 * The incident stays in the LIST (unlike suppression, which drops it) — it's reclassified informational,
 * exactly as an AWS advisory or a post-mortem already is. PURE (new objects; never mutates the input or a
 * shared cache ref). An OUTAGE_SIGNAL term in the title always wins (isNonReliabilityAdvisory) — a real
 * fault is never hidden (the false-positive that would HIDE an outage is the dangerous direction).
 */
export function downclassifyAdvisoryIncidents(services: ServiceStatus[]): ServiceStatus[] {
  const isAdvisory = (i: Incident) => i.impact != null && isNonReliabilityAdvisory(i)
  const downclassify = (list: Incident[]) => list.map((i) => (isAdvisory(i) ? { ...i, impact: null } : i))
  return services.map((svc) => {
    const beyond = svc.incidentsBeyondFeed
    if (!svc.incidents.some(isAdvisory) && !beyond?.some(isAdvisory)) return svc
    return {
      ...svc,
      incidents: downclassify(svc.incidents),
      ...(beyond ? { incidentsBeyondFeed: downclassify(beyond) } : {}),
    }
  })
}

/** Format the durable monthly-archive duration back into the live Incident wire shape. */
function archivedDuration(durationMin: number): string | null {
  if (!Number.isFinite(durationMin) || durationMin <= 0) return null
  const hours = Math.floor(durationMin / 60)
  const minutes = durationMin % 60
  return hours > 0 ? `${hours}h ${minutes}m` : `${minutes}m`
}

/**
 * #1384 — Cloudflare Status v3 supplies current health and incidents from BOTH `active_incidents`
 * and `recent_incidents` (attributed by component id) — but the second is Cloudflare-wide and shallow
 * (~10 entries across every component on the page, observed spanning about four days), nowhere near
 * a 30-day history. A source migration can therefore still erase already-collected, resolved
 * incidents that AIWatch's own prior collection holds inside its live 30-day score window, which in
 * turn awards them full Incident + Recovery score and makes the is-down page say "zero incidents".
 * Convert the durable monthly shape once, then let the normal live consumers (score, SEO, cache, and
 * monthly accumulator) see one deduplicated Incident array.
 *
 * A migration bridge is time-bounded in ServiceConfig; Azure's use of this merge is not (#1664). Live rows win on an id collision because they carry the newest timeline/components.
 *
 * EVERY retained entry within the cutoff window is forwarded, resolved or not — this is deliberate,
 * and NOT the obvious choice. An entry the OLD source still had open at the moment of migration
 * (`finalStatus: 'investigating'`, `resolvedAt: null`) can never be genuinely closed by this bridge:
 * the old source stops being read the instant the migration ships, so nothing will ever write a
 * `resolvedAt` onto that record, and it is forwarded as a stuck 'investigating' incident every cron
 * cycle until `retainIncidentHistoryUntil` lapses and the whole bridge stops running for this service.
 * A prior version of this function excluded such an entry instead (skip on `resolvedAt == null`) on
 * the reasoning that a stale ongoing incident is worse than none — but excluding it removes the ONE
 * thing that kept it `seen` by `prunePhantomIncidents` (monthly-archive.ts): after
 * `PHANTOM_PRUNE_AFTER_MISSED_RUNS` cron cycles of confident absence it was deleted from the durable
 * accumulator and `diffPrunedIncidents` published a public "Incident Withdrawn" notice (Discord + RSS)
 * — a claim that is actively FALSE (the provider never withdrew anything; AIWatch simply stopped
 * reading their page). A stale ongoing status that self-corrects the moment `retainIncidentHistoryUntil`
 * lapses is a strictly smaller harm than a false public claim broadcast to subscribers, so forwarding
 * unconditionally is the accepted trade — see KNOWN LIMIT 1.
 *
 * Every forwarded entry carries `retainedBridge: true` (types.ts). ELEVEN readers act on it, each
 * excluding it from a different "is this fresh/current" judgment while still letting it satisfy its
 * OWN accumulator row's guard-2 presence check where relevant — it must count as itself, never as
 * evidence about anything else. Six were found in a SEPARATE review round each (4 through 9), one
 * `service.incidents` consumer at a time. Rounds 7 and 8 flagged that enumeration itself as the risk;
 * round 9's sixth find (reader 6 below, worse in kind — a silent PERMANENT loss, not a transient false
 * signal) settled the question: rather than trust a tenth review round to find a seventh, every OTHER
 * file matching this project's `.incidents`/`startedAt`/`duration`/etc. consumer scan was audited for
 * the same shape before shipping — which is where readers 7-11 came from — and
 * `src/utils/__tests__/derived-consumer-registry.test.js` (#1292) was extended with a SECOND axis so a
 * twelfth consumer fails CI instead of shipping silently, the same way that file already guards
 * `derived: 'status_history'`. That registry, not this list, is the ongoing source of truth for
 * completeness; this list is the record of what each one was and why.
 *   1. `prunePhantomIncidents` (monthly-archive.ts) still counts it in `liveIds` (guard 2: is THIS
 *      entry's own id present at all) — that is what keeps a still-open bridged entry `seen` and
 *      un-pruned, the round-4 fix. But it is excluded from the SEPARATE `oldestLiveStart` computation
 *      (guard 3: does the live list prove how far the CURRENT feed reaches for OTHER entries) — a
 *      round-5 review found that without this second exclusion, a RESOLVED forwarded row (real, but
 *      from AIWatch's own prior collection, not this cycle's feed) pushed that watermark back to a
 *      date the new source's feed never reached, which wrongly satisfied guard 3 for an unrelated,
 *      genuinely-unresolved incident that had simply fallen outside that shallow feed — the #1292
 *      false-withdrawal shape, reached through this bridge instead of a `status_history`-derived one.
 *   2. `refreshOrReanalyze` (ai-analysis.ts) excludes it from the active-incident set entirely, so a
 *      stuck-open entry does not draw a fresh Gemma/Sonnet re-analysis every 2 hours for the life of
 *      the bridge — it has no fresh timeline to analyze, only a frozen migration-time snapshot. One
 *      side effect: its `ai:analysis:` KV key (1h TTL) is then never refreshed, so any is-down AI card
 *      for it disappears within about an hour rather than growing indefinitely — see KNOWN LIMIT 1.
 *   3. `buildFeedWithMeta` (rss.ts) never emits it as an active RSS/Slack item — round-6 review found
 *      that without this, `feed:firstseen:`'s 7-day TTL would re-stamp a weeks-old bridged ghost as
 *      freshly seen once that key lapsed, repeatedly re-announcing it as a brand-new incident.
 *   4. `buildIncidentAlerts` (alerts.ts) excludes it from the NEW-incident trigger only (not a blanket
 *      skip) — round-7 review found that a still-unresolved bridged entry can fall inside
 *      `INCIDENT_ALERT_MAX_AGE_MS` right after a migration ships, producing a spurious "New Incident"
 *      Discord push. The RESOLVED-alert branch is deliberately left reachable: a bridged entry that WAS
 *      already alerted as new before the migration (same id, already in the alerted-roster) should
 *      still fire its matching "Resolved" alert — that is the bridge working as intended, not a hazard.
 *   5. `reportWindowFloor` (report.ts) excludes it from the `Math.min` earliest-active-start
 *      computation — round-8 review found that a stale bridged ghost (never resolved, per KNOWN LIMIT
 *      1) otherwise poisons the crowd-report surfacing floor for every OTHER, unrelated incident on
 *      the same service, resurrecting a prior-incident report during a new one (the exact #772 bug).
 *   6. `withdrawalHold` (withdrawn.ts) excludes it from its "is an incident running on this service"
 *      check — round-9 review found that a stale bridged ghost otherwise holds the PUBLIC WITHDRAWAL
 *      NOTICE for a completely unrelated, genuinely-withdrawn incident on the same service for as long
 *      as the bridge runs (up to 30 days), which outlasts the 6-day tombstone roster life and turns
 *      this function's documented "delay, not a loss" guarantee into a silent, permanent loss.
 *   7. `isMarkableOnStatusEdge` (recovery-mark.ts) refuses one outright — this path has no
 *      `alertedNewMap` gate (unlike `alerted:res:`, which only processes legitimately-tracked ids), so
 *      an old resolved bridged row would otherwise get its "Recently Resolved" banner re-lit, and its
 *      history record rewritten, every time ANY OTHER incident on the same service resolves.
 *   8. `hasActiveIncident` (fallback.ts) excludes it — otherwise a candidate could be permanently
 *      unrecommendable as a fallback over a stale ghost from a retiring source, while its real, current
 *      status source shows it healthy.
 *   9. `popupIncidents` (ext-claude.ts) excludes it from the extension popup's "current issue" list,
 *      for the same reason as 8.
 *   10. `causalIncidents` (incident-text.ts) excludes it — a stale ghost's text must never lend its
 *      tokens to an upstream-attribution claim ("X is down because of Y") about what is happening now.
 * Readers 7-10 were found by audit (this file's own review, before merge), not by a numbered PR round.
 *
 * KNOWN LIMIT 1 — an entry unresolved at the migration instant is displayed as an ongoing
 * 'investigating' incident for as long as the bridge runs, contributing to Score as such AND visible
 * on the is-down page's "Recent Incidents" list and its "(ongoing)" header line. This is not an
 * internal-only status — a prior version of this comment said so, which was wrong on the one axis the
 * accepted trade above is judged on. (It is NOT re-announced on RSS/Slack or Discord, and its AI card
 * fades within about an hour rather than growing — readers 2-4 above.) A migration bridge has no way to ever display
 * it as resolved. Bounded: it disappears the moment `retainIncidentHistoryUntil` passes, same as every
 * other retained row. Not fixed further here — see the paragraph above for why excluding it outright
 * is worse, not better.
 *
 * KNOWN LIMIT 2 — dedup among forwarded entries is by ID, and the two sides mint ids independently.
 * The archive holds pre-migration rows under the OLD provider's ids while the live list carries
 * `cloudflare:<id>`, so one real, RESOLVED outage seen by both sources cannot be matched and would be
 * counted twice in the rolling window: twice in `affectedDays30d`, twice on the is-down page. The
 * exposure is the overlap of this bridge's window with the new source's resolved history, which for
 * Cloudflare v3 is shallow, per above. Not fixed here on purpose: the only id-free match available is
 * a heuristic on start time and title, and a wrong merge (two genuine same-day outages collapsed into
 * one) is a quieter failure than a visible double entry. If an instance is observed, the fix is to
 * bound the retained set at the migration instant rather than to guess at equality.
 */
/** #1390 — the tags a stored `MonthlyIncidentEntry` carries that QUALIFY its measured fields, as one
 *  object an archive→live rehydration can spread. Each says the same kind of thing — "do not read these
 *  timestamps or this duration at face value" — and each has guards downstream that go quiet the moment
 *  it is dropped. `retainedBridge` is NOT here: it is stamped by the bridge itself, not carried from the
 *  entry. Pinned by `worker/src/__tests__/retained-tag-forwarding.test.ts`, which reads the entry type's
 *  own field list, so a tag added to the type in the ordinary `foo?: T` form and not added here fails CI.
 *
 *  SCOPE, stated rather than implied: this covers the WORKER-side rehydration. `src/utils/archiveMerge.js`
 *  rebuilds the same stored type for the SPA and cannot import this — it lists its tags inline. */
export function carriedIncidentTags(entry: MonthlyIncidentEntry): Partial<Incident> {
  return {
    ...(entry.autoMonitor ? { autoMonitor: true } : {}),
    ...(entry.derived ? { derived: entry.derived, ...(entry.derivedDay ? { derivedDay: entry.derivedDay } : {}) } : {}),
    ...(entry.startUnknown ? { startUnknown: true } : {}),
    ...(entry.zeroLengthRecord ? { zeroLengthRecord: true } : {}),
    ...(entry.crossEventKey ? { crossEventKey: entry.crossEventKey } : {}),
    ...(entry.keptAfterComponentRecovery ? { keptAfterComponentRecovery: true as const } : {}),
    ...(entry.badgeComponentStatus ? { badgeComponentStatus: entry.badgeComponentStatus } : {}),
  }
}

/** #2239 — a stored timeline as an incident's own; the same stage stored twice within a second is one step. */
function storedTimeline(stored: MonthlyIncidentEntry['timeline']): Incident['timeline'] {
  const steps: Incident['timeline'] = []
  for (const { at, stage, text } of stored ?? []) {
    const prev = steps.at(-1)
    if (prev?.stage === stage && Math.abs(Date.parse(at) - Date.parse(prev.at)) < 1000) prev.text ??= text ?? null
    else steps.push({ at, stage, text: text ?? null })
  }
  return steps
}

function recordedEntryToIncident(entry: MonthlyIncidentEntry): Incident {
  return {
    id: entry.id,
    title: entry.title,
    status: entry.finalStatus,
    impact: entry.impact ?? null,
    startedAt: entry.startedAt,
    resolvedAt: entry.resolvedAt,
    duration: archivedDuration(entry.durationMin),
    timeline: storedTimeline(entry.timeline),
    // Every qualifying tag on the stored entry, from ONE place. Listing them inline here is what let
    // #1390's `startUnknown` be forgotten: the row round-tripped through the bridge with the flag
    // silently gone, and the accumulator's `else delete` then erased it from the permanent archive.
    // A tag that qualifies a measured field and is not carried here stops every guard keyed on it.
    ...carriedIncidentTags(entry),
  }
}

export function mergeRetainedIncidentHistory(live: Incident[], retained: MonthlyIncidentEntry[], cutoffISO: string): Incident[] {
  const byId = new Map(live.map((incident) => [incident.id, incident]))
  for (const entry of normalizeIncidentTimes(retained)) {
    if (entry.startedAt < cutoffISO || byId.has(entry.id)) continue
    byId.set(entry.id, { ...recordedEntryToIncident(entry), retainedBridge: true })
  }
  return [...byId.values()].sort((a, b) => b.startedAt.localeCompare(a.startedAt))
}

/** #1614 — the smallest page-wide row count a Statuspage-compatible `incidents.json` was seen to stop
 *  at (incident.io pages 25, Atlassian 50; measured 2026-10-05). A shorter list is the whole history. */
export const STATUSPAGE_INCIDENTS_MIN_CAP = 25

/** #1614 — how far back a capped `incidents.json` reaches, page-wide (before any per-service filter).
 *  undefined when the list is below the cap, so nothing past it is missing.
 *  #1618 — the oldest `updated_at` when the rows are in `updated_at` order and out of `created_at`
 *  order; otherwise the oldest `created_at`. */
export function cappedFeedDepthStart(rows: ReadonlyArray<{ created_at?: string; updated_at?: string }>): string | undefined {
  if (rows.length < STATUSPAGE_INCIDENTS_MIN_CAP) return undefined
  const created = rows.map((r) => Date.parse(r.created_at ?? ''))
  const updated = rows.map((r) => Date.parse(r.updated_at ?? ''))
  const times = created.filter((t) => Number.isFinite(t))
  if (times.length === 0) return undefined
  const updatedOrdered = updated.every((t, i) => Number.isFinite(created[i]) && (i === 0 || t <= updated[i - 1]))
    && created.some((t, i) => i > 0 && t > created[i - 1])
  return new Date(updatedOrdered ? Math.min(...updated) : Math.min(...times)).toISOString()
}

/** #1618 — rows still in the feed that were created before its depth. */
export function feedRowIdsBeforeDepth(rows: ReadonlyArray<{ id?: string; created_at?: string }>, feedDepthStart: string | undefined): string[] {
  const depthMs = Date.parse(feedDepthStart ?? '')
  return rows.filter((r) => typeof r.id === 'string' && Date.parse(r.created_at ?? '') < depthMs).map((r) => r.id as string)
}

const FEED_DEPTH_GAP_WINDOW_MS = 30 * 86_400_000

/** #1618 — the hours of the trailing 30 days between the feed's oldest `created_at` and its oldest
 *  `updated_at`. */
export function cappedFeedDepthGap(rows: ReadonlyArray<{ created_at?: string; updated_at?: string }>, nowMs: number): FeedDepthGap | undefined {
  if (rows.length < STATUSPAGE_INCIDENTS_MIN_CAP) return undefined
  const times = (field: 'created_at' | 'updated_at') => rows.map((r) => Date.parse(r[field] ?? '')).filter((t) => Number.isFinite(t))
  const created = times('created_at')
  const updated = times('updated_at')
  if (created.length === 0 || updated.length === 0) return undefined
  const oldestUpdated = Math.min(...updated)
  return {
    gapHoursInWindow: Math.round(Math.max(0, oldestUpdated - Math.max(Math.min(...created), nowMs - FEED_DEPTH_GAP_WINDOW_MS)) / 360_000) / 10,
    oldestUpdatedAt: new Date(oldestUpdated).toISOString(),
  }
}

const FEED_DEPTH_GAP_PREFIX = 'feed-depth-gap:'
const FEED_DEPTH_GAP_TTL_S = 30 * 86_400

/** #1618 — the day's record with any wider gap taken in, or null when no service widened it. */
export function widerFeedDepthGaps(day: Record<string, FeedDepthGap>, services: ReadonlyArray<Pick<ServiceStatus, 'id' | 'feedDepthGap'>>): Record<string, FeedDepthGap> | null {
  let next: Record<string, FeedDepthGap> | null = null
  for (const { id, feedDepthGap } of services) {
    if (feedDepthGap && (!day[id] || feedDepthGap.gapHoursInWindow > day[id].gapHoursInWindow)) (next ??= { ...day })[id] = feedDepthGap
  }
  return next
}

/** #1618 — keeps each feed's widest gap of the UTC day: a row can leave a capped feed within hours. */
export async function recordFeedDepthGaps(kv: KVNamespace, services: ReadonlyArray<Pick<ServiceStatus, 'id' | 'feedDepthGap'>>, nowMs: number): Promise<void> {
  const key = `${FEED_DEPTH_GAP_PREFIX}${new Date(nowMs).toISOString().slice(0, 10)}`
  let day: Record<string, FeedDepthGap>
  try {
    day = JSON.parse((await kv.get(key)) ?? '{}')
  } catch (err) {
    console.warn('[cron] #1618 feed depth gap: day record unreadable, skipped:', err instanceof Error ? err.message : err)
    return
  }
  const next = widerFeedDepthGaps(day, services)
  if (next) await kvPut(kv, key, JSON.stringify(next), { expirationTtl: FEED_DEPTH_GAP_TTL_S })
}

/** #1614 — AIWatch's own resolved records older than the capped feed reaches, inside the 30-day window.
 *  Within the span the feed covers, the live array stays the authority. */
export function incidentsBeyondFeedDepth(feedDepthStart: string | undefined, live: Incident[], recorded: MonthlyIncidentEntry[], cutoffISO: string, feedRowIds: readonly string[] = []): Incident[] {
  if (!feedDepthStart) return []
  const depthMs = Date.parse(feedDepthStart)
  const cutoffMs = Date.parse(cutoffISO)
  const liveIds = new Set([...live.map((i) => i.id), ...feedRowIds])
  const byId = new Map<string, Incident>()
  for (const entry of normalizeIncidentTimes(recorded)) {
    const startMs = Date.parse(entry.startedAt)
    if (entry.resolvedAt == null || !(Date.parse(entry.resolvedAt) >= cutoffMs && startMs < depthMs)) continue
    if (liveIds.has(entry.id)) continue
    byId.set(entry.id, recordedEntryToIncident(entry))
  }
  return [...byId.values()].sort((a, b) => b.startedAt.localeCompare(a.startedAt))
}

function parseRetainedJson<T>(raw: string | null, key: string): T | null {
  if (!raw) return null
  try { return JSON.parse(raw) as T } catch {
    console.warn(`[fetchAllServices] corrupt retained incident history at ${key}`)
    return null
  }
}

/** The permanent archives of the two previous months, the previous month's accumulator and the current
 *  month's accumulator — AIWatch's own incident record across the trailing 30 days, plus the month before
 *  it (#2194 — a record sits in its start month). The previous accumulator (60d TTL) covers the hours
 *  after a rollover before that month's archive is built. */
async function readRecordedIncidents(kv: KVNamespace, now: Date): Promise<{ earlier: MonthlyArchive | null; previous: MonthlyArchive | null; previousAcc: MonthlyIncidents | null; current: MonthlyIncidents | null }> {
  const currentMonth = now.toISOString().slice(0, 7)
  const previousMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1)).toISOString().slice(0, 7)
  const earlierMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 2, 1)).toISOString().slice(0, 7)
  const read = (key: string) => kv.get(key).catch((err) => {
    console.warn(`[fetchAllServices] retained incident history read failed for ${key}:`, err instanceof Error ? err.message : err)
    return null
  })
  const [earlierRaw, previousRaw, previousAccRaw, currentRaw] = await Promise.all([
    read(`archive:monthly:${earlierMonth}`),
    read(`archive:monthly:${previousMonth}`),
    read(`incidents:monthly:${previousMonth}`),
    read(`incidents:monthly:${currentMonth}`),
  ])
  return {
    earlier: parseRetainedJson<MonthlyArchive>(earlierRaw, `archive:monthly:${earlierMonth}`),
    previous: parseRetainedJson<MonthlyArchive>(previousRaw, `archive:monthly:${previousMonth}`),
    previousAcc: parseRetainedJson<MonthlyIncidents>(previousAccRaw, `incidents:monthly:${previousMonth}`),
    current: parseRetainedJson<MonthlyIncidents>(currentRaw, `incidents:monthly:${currentMonth}`),
  }
}

function recordedFor(record: Awaited<ReturnType<typeof readRecordedIncidents>>, id: string): MonthlyIncidentEntry[] {
  return [
    ...(record.earlier?.services[id]?.incidentList ?? []),
    ...(record.previous?.services[id]?.incidentList ?? []),
    ...(record.previousAcc?.services[id]?.incidents ?? []),
    ...(record.current?.services[id]?.incidents ?? []),
  ]
}

/** #1922 — an incident the operational component gate dropped this cycle goes back on the card when this
 *  month's accumulator still holds it open. Clears `componentGateDropped` either way. */
export function keepCarriedOpenIncidents(services: ServiceStatus[], recorded: (svcId: string) => MonthlyIncidentEntry[]): void {
  for (const service of services) {
    const dropped = service.componentGateDropped
    delete service.componentGateDropped
    if (!dropped?.length) continue
    const open = new Set(recorded(service.id).filter((e) => e.finalStatus !== 'resolved').map((e) => String(e.id)))
    const kept = dropped.filter((i) => open.has(String(i.id)))
    if (kept.length === 0) continue
    console.log(`[keepCarriedOpenIncidents] #1922 ${service.id}: keeping ${kept.map((i) => i.id).join(', ')} — carried while open, component now operational`)
    service.incidents = [...service.incidents, ...kept.map((i) => ({ ...i, keptAfterComponentRecovery: true as const }))]
      .sort((a, b) => b.startedAt.localeCompare(a.startedAt))
  }
}

export const FEED_ABSENCE_RESOLVE_MS = 15 * 60_000

/** #1664 — for a feed that drops an ended item without ever marking it resolved: a recorded incident
 *  absent from it for `FEED_ABSENCE_RESOLVE_MS` is resolved with no stated end. An unreadable cycle
 *  judges nothing new and keeps what earlier ones found. */
export function resolveRecordsAbsentFromFeed(
  service: ServiceStatus,
  recorded: MonthlyIncidentEntry[],
  absences: Record<string, FeedAbsence>,
  cutoffISO: string,
  nowMs: number,
): { recorded: MonthlyIncidentEntry[]; absences: Record<string, FeedAbsence> } {
  const readable = listShowsResolved(service)
  const present = new Set([...service.incidents.map((i) => i.id), ...(service.upstreamOnlyIncidentIds ?? [])])
  const next: Record<string, FeedAbsence> = readable ? {} : absences
  const out = recorded.map((entry) => {
    const endStated = entry.finalStatus === 'resolved' && !isEntryWithoutEnd(entry)
    if (endStated || present.has(entry.id) || entry.startedAt < cutoffISO) return entry
    if (readable) {
      const since = absences[entry.id]?.since ?? new Date(nowMs).toISOString()
      const ended = nowMs - Date.parse(since) >= FEED_ABSENCE_RESOLVE_MS
      next[entry.id] = { since, ...(ended ? { ended: true as const } : {}) }
    }
    return next[entry.id]?.ended ? { ...entry, finalStatus: 'resolved' as const, resolvedAt: null, durationMin: 0 } : entry
  })
  return { recorded: out, absences: next }
}

/** #1384 — preserve a retiring source's recent AIWatch records until its last possible 30-day
 *  contribution has expired, by merging them into the live list (the migration bridge). #1614 — for
 *  every other service, attach the records older than its capped feed reaches as `incidentsBeyondFeed`,
 *  kept OUT of `incidents`. #1664 — the Azure feed carries current events only, so its records are
 *  merged into the live list permanently. */
export async function attachRecordedIncidentHistory(services: ServiceStatus[], kv: KVNamespace | undefined, now: Date, trackingStore: TrackingStateBlob): Promise<void> {
  if (!kv) {
    for (const service of services) delete service.componentGateDropped
    return
  }
  const record = await readRecordedIncidents(kv, now)
  keepCarriedOpenIncidents(services, (id) => record.current?.services[id]?.incidents ?? [])
  const cutoffISO = new Date(now.getTime() - 30 * 86_400_000).toISOString()
  const bridged = new Set(SERVICES.filter((config) =>
    config.retainIncidentHistoryUntil != null && Date.parse(config.retainIncidentHistoryUntil) > now.getTime(),
  ).map((config) => config.id))
  const currentEventsOnly = new Set(SERVICES.filter((config) => config.azureRssUrl).map((config) => config.id))

  for (const service of services) {
    const recorded = recordedFor(record, service.id)
    if (recorded.length === 0) continue
    if (currentEventsOnly.has(service.id)) {
      const judged = resolveRecordsAbsentFromFeed(service, recorded, trackingStore[service.id]?.feedAbsences ?? {}, cutoffISO, now.getTime())
      setFeedAbsences(trackingStore, service.id, judged.absences)
      service.incidents = mergeRetainedIncidentHistory(service.incidents, judged.recorded, cutoffISO)
      continue
    }
    if (bridged.has(service.id)) {
      service.incidents = mergeRetainedIncidentHistory(service.incidents, recorded, cutoffISO)
      continue
    }
    const beyond = incidentsBeyondFeedDepth(service.feedDepthStart, service.incidents, recorded, cutoffISO, service.feedRowsBeforeDepth)
    if (beyond.length > 0) service.incidentsBeyondFeed = beyond
  }
}

export async function fetchAllServices(kv?: KVNamespace, probeSnapshots?: ProbeSnapshot[], random: () => number = Math.random): Promise<{ raw: ServiceStatus[]; enriched: ServiceStatus[]; pageComponents: Record<string, Array<{ id: string; name: string }>>; upstreamFeeds: UpstreamCandidate[]; fetchStats: FetchRunStats }> {
  // #1224 — read the consolidated per-service tracking blob ONCE for this whole invocation (1 KV
  // read regardless of service count), thread the SAME mutable object through every batched
  // `fetchService` call below, then write it back AT MOST once (only if something actually changed)
  // after all batches resolve. See utils.ts's tracking-state block for why this replaced up to 3
  // separate KV reads PER SERVICE.
  const trackingBefore = await readTrackingState(kv)
  const trackingStore = JSON.parse(JSON.stringify(trackingBefore)) as typeof trackingBefore
  const tracker = createFetchTracker()
  // #1224 — drop entries for ids no longer in SERVICES. Nothing else ever touches a retired/renamed
  // service's entry again (no track/reset call names it), so without this an orphaned `failSince`
  // would page the #500 persistent-failure alert once every 24h forever. Pruned on the WORKING copy
  // only — `trackingBefore` stays the untouched read, so the removal itself registers as a change and
  // gets written back below even on a cycle where no real service's tracking state otherwise moved.
  const currentIds = new Set(SERVICES.map((s) => s.id))
  for (const svcId of Object.keys(trackingStore)) {
    if (!currentIds.has(svcId)) delete trackingStore[svcId]
  }

  // Pre-fetch unique Atlassian status API endpoints once.
  // Services sharing a status page (claude+claudeai+claudecode, openai+chatgpt) would each fetch
  // the same URLs independently. Deduplicating saves 6 subrequests, freeing budget for enrichment.
  const uniqueApiUrls = [...new Set(SERVICES.filter((s) => s.apiUrl).map((s) => s.apiUrl!))]
  const launchOrder = random() < 0.5 ? 'shuffled' : 'fixed'
  const prefetchMap = new Map<string, PrefetchedData>()
  await Promise.all(launchOrderOf(uniqueApiUrls, launchOrder, random).map(async (apiUrl) => {
    const baseUrl = apiUrl.replace('/summary.json', '')
    try {
      // #1125 — components.json (the superset) for any page that configures a componentsUrl, started
      // HERE so it runs alongside summary/incidents rather than adding a serial round-trip. It is still
      // awaited inside this page's prefetch entry, so if it is the slowest leg it delays that entry —
      // concurrently, not serially. `fetchPageComponents` never rejects, so this can't produce an unhandled
      // rejection on the early-return path below.
      const componentsUrl = SERVICES.find((s) => s.apiUrl === apiUrl && s.componentsUrl)?.componentsUrl
      const componentsFetch = componentsUrl ? fetchPageComponents(componentsUrl, tracker) : Promise.resolve(undefined)
      // Use fetchWithTimeout (no retry) — prefetch failure falls through to direct fetch
      // in fetchService, so retrying here would waste 2 subrequests before the fallback.
      const [summaryRes, incidentsRes] = await Promise.all([
        fetchTracked(apiUrl, 8000, undefined, tracker),
        fetchTracked(`${baseUrl}/incidents.json`, 8000, undefined, tracker).catch((err) => {
          console.warn(`[prefetch] incidents.json failed for ${baseUrl}:`, err.message)
          return null
        }),
      ])
      if (!summaryRes.ok) {
        console.warn(`[prefetch] ${apiUrl} returned HTTP ${summaryRes.status} — skipping; fetchService will fetch directly`)
        summaryRes.body?.cancel()
        incidentsRes?.body?.cancel()
        await componentsFetch // settle it on this path rather than abandon it mid-flight (its body is
        // consumed or cancelled inside). `componentsFetch` is scoped to the try, so the outer catch
        // cannot do the same — harmless, since fetchPageComponents never rejects.
        return
      }
      // #1268 — validate HERE, where the payload enters. Every Atlassian service is prefetched, so this
      // is the path production takes and `fetchService`'s own guard is the fallback; a check placed only
      // there is a check on the branch we skip. An HTML body reaches this by throwing out of `.json()`
      // into the catch below, which is why the deleted page was caught at all — but a body that is valid
      // JSON and simply is not a summary (`{}`, a gateway error envelope) parsed cleanly and was cached,
      // and `fetchService` then consumed it as a real reading: `operational`, `incidents: []`, no flag.
      // Not caching it is the whole fix — a prefetch miss already falls through to the direct fetch,
      // which re-reads the URL and produces the proper unreadable-source verdict. Known cost, taken
      // deliberately: that service is then fetched twice in the cycle. Negligible for one dead page; on
      // a platform-wide garbage-body event it roughly doubles Atlassian subrequests in one invocation.
      // The `!ok` path above already behaves this way, so this adds a case rather than a mechanism.
      const summaryRaw = await summaryRes.json()
      if (!isStatuspageSummary(summaryRaw)) {
        console.warn(`[prefetch] ${apiUrl} answered HTTP ${summaryRes.status} with a body that is not a Statuspage summary — skipping; fetchService will fetch directly and record it`)
        incidentsRes?.body?.cancel()
        await componentsFetch
        return
      }
      const summary: StatuspageResponse = summaryRaw
      let incidents: StatuspageResponse | null = null
      if (incidentsRes?.ok) {
        // #1268 — its contract IS the `incidents` array, so a body without one is not this feed. Left
        // null rather than cached, which routes `fetchService` to its `parseIncidents(summaryData)`
        // fallback instead of handing it an object whose `.incidents` is silently undefined.
        const incRaw = await incidentsRes.json().catch(() => null)
        if (incRaw && typeof incRaw === 'object' && Array.isArray((incRaw as Record<string, unknown>).incidents)) {
          incidents = incRaw as StatuspageResponse
        } else {
          console.warn(`[prefetch] ${baseUrl}/incidents.json answered HTTP ${incidentsRes.status} without an incidents array — falling back to summary.json's list`)
        }
      } else {
        incidentsRes?.body?.cancel()
      }
      // Fetch status page HTML for uptimeData/component_uptimes parsing
      const statusUrl = baseUrl.replace('/api/v2', '')
      const needsHtml = SERVICES.some((s) => s.apiUrl === apiUrl && (s.statusComponentId || s.incidentIoComponentId))
      const uptimeHtml = needsHtml ? await fetchPrefetchHtml(statusUrl, tracker) : undefined
      // #1389 — the page moved its uptime timelines to `/uptime_showcase`. Gated on the page's own
      // structural marker rather than on a list of which providers rolled the change out: that list is
      // Atlassian's deploy schedule, not ours, and a stale copy of it is what makes the next rollout
      // silent all over again. Measured 2026-09-11: 13 of the 19 Atlassian pages match, and no
      // incident.io page does — which is what keeps the extra subrequest off them.
      //
      // COST, stated rather than buried: this is a THIRD serial round-trip in this page's chain, for
      // every page that both matches and tracks a component; since #1489 a good read is reused
      // from KV for `SHOWCASE_CACHE_TTL_S`. 3s, not the prefetch's 5s, for the reason the in-service re-fetch below gives —
      // the page has already been waited on twice this cycle, and the one that is slow is the one that
      // would eat the batch budget. `scope` is computed first so a lazy page on which we track nothing
      // costs no request at all.
      const pageComponents = await componentsFetch
      const scope = uptimeScopeForPage(apiUrl, pickBreakdownComponents(summary?.components, pageComponents?.ok ? pageComponents.components : undefined))
      const uptimeTimelines = (uptimeHtml && scope.length > 0 && hasLazyUptimeShowcase(uptimeHtml))
        ? await readThroughUptimeShowcase(kv, statusUrl, scope, 3000, tracker)
        : undefined
      prefetchMap.set(apiUrl, { summary, incidents, uptimeHtml, uptimeTimelines: uptimeTimelines ?? undefined, componentsFetch: await componentsFetch })
    } catch (err) {
      const isJsonErr = err instanceof SyntaxError
      console.warn(`[prefetch] ${isJsonErr ? 'JSON parse' : 'network'} failure for ${baseUrl}:`, err instanceof Error ? err.message : err)
    }
  }))

  const pageComponents = buildPageComponents(prefetchMap)

  // #1072 — non-carded upstream feeds, built from the SAME prefetch map (zero extra subrequests).
  // These never enter `raw`/`enriched`: they are not services, and everything downstream of this
  // function (scoring, daily counters, alerts, badges, the service count) must never see them.
  const upstreamFeeds = buildUpstreamFeeds(prefetchMap)

  // Batch services to avoid exceeding Cloudflare Workers concurrent connection limit.
  // BetterStack services use 3 connections each (statusUrl + RSS + index.json).
  const BATCH_SIZE = 10
  const results: PromiseSettledResult<ServiceStatus>[] = []
  try {
    for (let i = 0; i < SERVICES.length; i += BATCH_SIZE) {
      const batch = SERVICES.slice(i, i + BATCH_SIZE)
      const batchResults = await Promise.allSettled(
        batch.map((config) => fetchService(config, config.apiUrl ? prefetchMap.get(config.apiUrl) : undefined, kv, trackingStore, tracker))
      )
      results.push(...batchResults)
    }
  } catch (err) {
    console.error(`[fetchAllServices] batch loop failed at index ${results.length}/${SERVICES.length}:`, err)
    // Fill remaining with rejected results to maintain index alignment
    while (results.length < SERVICES.length) {
      results.push({ status: 'rejected' as const, reason: err })
    }
  }

  // Raw results (for caching — no fallback substitution)
  const raw: ServiceStatus[] = results.map((result, i) => {
    if (result.status === 'fulfilled') return result.value
    return {
      id: SERVICES[i].id,
      name: SERVICES[i].name,
      provider: SERVICES[i].provider,
      category: SERVICES[i].category,
      // #1233 — this is a fetch failure like any other and must publish the same verdict. It used to say
      // `degraded` with NO source flag at all, so it was the one unreadable-source path that neither the
      // display guards nor `normalizeCachedService` could neutralise — and it is the widest one: it fills
      // in for EVERY service left when the batch loop itself throws, so up to the full roster could
      // publish a fabricated outage at once.
      status: 'unknown' as const,
      sourceUnknown: true,
      latency: null,
      uptime30d: null,
      lastChecked: new Date().toISOString(),
      incidents: [],
      // #591 carried the config flag here so a declared-stale service stayed ranking-excluded.
      // #1268 makes it unconditional, which subsumes that: this literal is built in place of a real
      // result — either the whole batch threw, or `Promise.allSettled` rejected this one service — so
      // its `incidents: []` is an unread feed, not a quiet month, whatever the config says.
      // `fetchService`'s choke point cannot reach here; there was no call to it.
      incidentSourceStale: true,
    }
  })
  applyProbeLatency(raw, probeSnapshots)

  // Cross-validate: override false-positive degraded status when probe RTT confirms service is healthy.
  // Order: Phase 3 (metastatuspage) → Phase 2 (quorum) → Phase 1 (probe)
  // Earlier phases see original degraded counts before later phases mutate them.
  // #1233 — `isReadSuspect` (see its docstring) replaces the inline `degraded && no incidents` test that
  // used to be repeated here and in each phase guard below, so the set and the guards cannot drift.
  const degradedFromFetch = raw.filter(isReadSuspect)
  if (degradedFromFetch.length > 0) {
    // Phase 3: Metastatuspage preemptive signal (if platform status was cached by cron)
    // Only overrides services where probe also confirms healthy (or no probe data exists).
    // This prevents hiding real outages that coincide with platform issues.
    if (kv) {
      try {
        const atlassianRaw = await kv.get(platformStatusKey('atlassian')).catch(() => null)
        if (atlassianRaw) {
          const platformStatus: PlatformStatus = JSON.parse(atlassianRaw)
          if (platformStatus.status !== 'operational') {
            for (const svc of raw) {
              if (!isReadSuspect(svc)) continue
              const config = SERVICES.find(c => c.id === svc.id)
              if (!config || getServicePlatform(config) !== 'atlassian') continue
              // If probe data shows spike, this is a real outage — don't override
              if (probeSnapshots && probeSnapshots.length > 0 && svc.id in (probeSnapshots[probeSnapshots.length - 1]?.data ?? {})) {
                if (!isProbeHealthy(probeSnapshots, svc.id)) {
                  console.log(`[cross-validation] ${svc.id}: metastatuspage degraded but probe confirms issue — keeping degraded`)
                  continue
                }
              }
              console.log(`[cross-validation] ${svc.id}: metastatuspage reports ${platformStatus.status} — holding operational`)
              svc.status = 'operational'
            }
          }
        }
      } catch (err) {
        console.warn('[cross-validation] metastatuspage KV read/parse failed, falling back to Phase 2:', err instanceof Error ? err.message : err)
      }
    }

    // Phase 2: Platform quorum detection (independent of probe data)
    // Runs after Phase 3 — catches cases where metastatuspage itself is unreachable
    const platformAffected = detectPlatformOutage(raw, SERVICES)
    if (platformAffected.size > 0) {
      for (const svc of raw) {
        if (isReadSuspect(svc) && platformAffected.has(svc.id)) {
          console.log(`[cross-validation] ${svc.id}: platform outage detected — holding operational`)
          svc.status = 'operational'
        }
      }
    }

    // Phase 1: Probe-based cross-validation (requires probe data)
    if (probeSnapshots && probeSnapshots.length > 0) {
      const date = new Date().toISOString().split('T')[0]
      for (const svc of degradedFromFetch) {
        if (!isReadSuspect(svc)) continue
        if (isProbeHealthy(probeSnapshots, svc.id)) {
          console.log(`[cross-validation] ${svc.id}: status page down but probe RTT normal — holding operational`)
          svc.status = 'operational'
          // #1268 — record WHY this is operational. This branch OVERRIDES a verdict: the fetch leg said
          // `unknown` (we could not read the source) and the probe is what overrules it. Until now the
          // override left no trace, so the surfaces could not tell a green backed by the provider from
          // a green backed by our own probe, and rendered a bare pill for both. `probeConfirmed` already
          // means exactly this — "a healthy direct probe independently confirms reachability" — it was
          // just set only on the `sourceDead` (4xx) path below.
          //
          // That gap is what the reader saw on Character.AI: while its Statuspage answered 401 the 4xx
          // path set `sourceDead`, this flag came with it, and the detail page explained the green. When
          // Statuspage moved the deleted page to `302 → /page-deleted → 200 text/html` (between
          // 2026-08-01 and 2026-08-18) the 4xx path stopped firing, the service arrived here instead,
          // and the same green lost its explanation — for a source we had stopped being able to read.
          // (Response shapes observed 2026-08-20; the 2026-07-15 web archive still shows `/inactive`.)
          //
          // Gated on `sourceUnknown`, NOT on mere membership of this loop. `isReadSuspect` also admits a
          // page that was read PERFECTLY and reported `degraded` while naming no incident, and this flag
          // is serialized onto /api/status: marking that one would put "a healthy probe confirms
          // reachability DESPITE an unreadable source" on the wire for a source we read fine. This gate is
          // the only thing keeping the field true: both reader-facing surfaces now branch on
          // `probeConfirmed` behind `incidentSourceStale` alone, so there is no second line of defence
          // downstream to catch a wrong mark.
          //
          // This closes ONE of three overrides, not the class. Phase 3 (metastatuspage) and Phase 2
          // (quorum) also force `operational` and record nothing — and because they run FIRST and mutate
          // these same objects, a service they flip fails this loop's `isReadSuspect` re-test, so on a
          // platform-incident day an unreadable source's green is bare again and no suppression key is
          // written for it. Their provenance is platform-held, not probe-backed, so it needs its own
          // flag rather than this one.
          if (svc.sourceUnknown) svc.probeConfirmed = true
          // Daily suppression counter — see recordProbeSuppression() docstring.
          if (kv) await recordProbeSuppression(kv, svc.id, date)
        } else if (isProbeFailing(probeSnapshots, svc.id)) {
          // #1004 — the probe INDEPENDENTLY corroborates the outage: our direct call to the service is
          // failing. A neutral "we can't read the source" badge would be a false reassurance here — this
          // outage is backed by evidence.
          //
          // #1233 — that promotion now happens HERE, in the value itself, instead of being published as
          // `unknown` + a flag for each surface to correct. `probeContradicted` used to be the correction
          // token, and three surfaces never applied it. The worker holds the probe data and already runs
          // this pass, so it is the one place that can resolve the question once.
          svc.status = 'degraded'
          svc.probeContradicted = true
        } else if (svc.id in (probeSnapshots[probeSnapshots.length - 1]?.data ?? {})) {
          // #1232 — a probe answering 5xx fast is no longer healthy (it used to force `operational`
          // here, and logged that it had), but it is not `isProbeFailing` either, since that predicate
          // judges RTT and sets 429s aside. Without this the branch is silent. It records that a probed service landed
          // in the middle verdict; WHICH reason (5xx, too few samples, jitter) is still not separated.
          console.log(`[cross-validation] ${svc.id}: probe neither healthy nor failing — keeping ${svc.status} (neutral badge)`)
        }
      }
    }
  }

  // #689 — for status-source-dead services (4xx → `sourceDead`, initially `unknown`), a healthy direct
  // probe independently confirms reachability and is the only path that promotes the verdict to
  // `operational`. A dead-source service with no healthy probe stays neutral.
  if (probeSnapshots && probeSnapshots.length > 0) {
    const probedNow = probeSnapshots[probeSnapshots.length - 1]?.data ?? {}
    for (const svc of raw) {
      if (!svc.sourceDead) continue
      if (isProbeHealthy(probeSnapshots, svc.id)) {
        svc.status = 'operational'
        svc.probeConfirmed = true
      }
      // #1232 — the second consumer of the stricter predicate: a dead-source service whose own probe
      // answers 5xx no longer gets the probe-backed operational badge, it falls to neutral Unknown.
      // Logged only for services we actually probed this cycle, so an un-probed dead source does not
      // emit a line every cron.
      else if (svc.id in probedNow) console.log(`[cross-validation] ${svc.id}: source dead and probe does not confirm reachability — no probeConfirmed`)
    }
  }

  // #1384 — the finite Replicate/Windsurf migration bridges, #1614 — the records past a capped
  // feed's depth, and #1664 — Azure's records. Runs before scoring/cache consumers receive `raw`.
  await attachRecordedIncidentHistory(raw, kv, new Date(), trackingStore)

  // Read cached snapshot
  let cachedServices: ServiceStatus[] | null = null
  if (kv) {
    const cached = await kv.get(CACHE_KEY).catch(() => null)
    if (cached) {
      // NOT normalised (#1233): the transitional decode only ever rewrites `degraded` → `unknown`, and the one status test on this
      // snapshot (`prev.status === 'operational'` below) fails both identically. A decode here would be a provable no-op, so it is left out rather than
      // added as reassurance. The read-side decode that matters is in `cacheRead` and `cronAlertCheck`.
      try { cachedServices = JSON.parse(cached).services } catch { console.warn('[fetchAllServices] corrupt services cache in KV — fallback not available') }
    }
  }
  carryForwardUptime(raw, cachedServices, Date.now())
  carryForwardIncidentHistoryStart(raw, cachedServices, Date.now())
  for (const svc of raw) svc.calendarDays = calendarWindowDays(svc, Date.now())
  holdReferenceClassification(raw, cachedServices)

  // Enriched results (with cache fallback for degraded services)
  //
  // #1233 — `unknown` is deliberately NOT smoothed here, and the `=== 'degraded'` test is what keeps it
  // out. Substituting the last cached snapshot means republishing a stale `operational` in place of a
  // verdict we no longer have — claiming health with no evidence, the defect class #1232 closed. Before
  // this refactor an unreadable source WAS `degraded`, so it fell into this branch and got replaced by
  // `prev` wholesale, which also dropped its `sourceUnknown` flag for that poll (#1235). Routing the
  // unreadable case to its own value takes it out of the branch rather than adding a guard to it.
  //
  // #1235 — a `degraded` flagged `probeContradicted` by the cross-validation above is not smoothed.
  const enriched: ServiceStatus[] = raw.map((svc) => {
    if (svc.status === 'degraded' && !svc.probeContradicted && cachedServices) {
      const prev = cachedServices.find((s) => s.id === svc.id)
      if (prev && prev.status === 'operational') {
        return { ...prev, latency: svc.latency, lastChecked: svc.lastChecked }
      }
    }
    return svc
  })

  // #575 Phase B — flag an active consecutive probe-RTT spike per service (reuses the same probe
  // snapshots as the cross-validation above; no extra fetch). The crowd-report display gate
  // cross-matches this: an operational page + a probe spike + enough crowd reports = early warning.
  if (probeSnapshots && probeSnapshots.length > 0) {
    const spiking = new Set(detectConsecutiveSpikes(probeSnapshots, enriched.map((s) => s.id)).map((sp) => sp.serviceId))
    for (const svc of enriched) {
      if (spiking.has(svc.id)) svc.probeSpike = true
    }
  }

  // #904 — operator suppression layer: drop policy-hidden incidents from every downstream consumer
  // (live /api/status list, scoreFor, the go-forward monthly accumulator, and the services:latest
  // cache) in one place. Applied AFTER attribution/status determination so the badge (already scoped
  // by e.g. #741) is unaffected — this only removes the incident from the LIST + Score inputs. Empty
  // list is identity (no churn); a KV read failure falls back to "nothing suppressed".
  const suppressions = await readSuppressions(kv)
  // #1021 — down-classify usage-limits/quota advisories to null impact BEFORE suppression (order-free:
  // suppression drops incidents, this only reclassifies survivors' impact) so the live Score + go-forward
  // accumulator never count a quota notice as downtime. Applied in the same one place as #904, for the same
  // "every downstream consumer, once" reason.

  // #1224 — write the tracking blob back once, only if any service actually changed state this cycle.
  // #1389 — an all-healthy cycle is no longer free: see `writeTrackingStateIfChanged` for the per-day
  // `uptimeSeenAt` flip that now costs one write per UTC day.
  await writeTrackingStateIfChanged(kv, trackingBefore, trackingStore)

  return {
    raw: applySuppressions(downclassifyAdvisoryIncidents(raw), suppressions).map(withFallbackScope),
    enriched: applySuppressions(downclassifyAdvisoryIncidents(enriched), suppressions).map(withFallbackScope),
    pageComponents,
    // NOT suppression-filtered: `applySuppressions` is an operator layer over AIWatch's OWN service
    // incidents (#904), and a feed has no card, no Score and no accumulator for a suppression to
    // protect. Passing it through would also let an operator silently disable an upstream
    // attribution from a UI built for a different purpose.
    upstreamFeeds,
    fetchStats: { ...tracker.stats(), launchOrder },
  }
}
