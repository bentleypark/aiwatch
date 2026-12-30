// Health Check Probing — direct RTT measurement to API endpoints
// Pure functions extracted for testability. Integration in index.ts.

export interface ProbeResult { status: number; rtt: number }
export interface ProbeSnapshot { t: string; data: Record<string, ProbeResult> }
export interface ProbeTarget { id: string; url: string }

export const PROBE_TARGETS: ProbeTarget[] = [
  // API services — auth not required for RTT measurement (401/403/405 = server alive)
  { id: 'claude', url: 'https://api.anthropic.com/v1/models' },
  { id: 'openai', url: 'https://api.openai.com/v1/models' },
  { id: 'gemini', url: 'https://generativelanguage.googleapis.com/v1beta/models' },
  { id: 'mistral', url: 'https://api.mistral.ai/v1/models' },
  { id: 'cohere', url: 'https://api.cohere.ai/v1/models' },
  { id: 'groq', url: 'https://api.groq.com/openai/v1/models' },
  { id: 'together', url: 'https://api.together.xyz/v1/models' },
  { id: 'fireworks', url: 'https://api.fireworks.ai/inference/v1/models' },
  { id: 'cerebras', url: 'https://api.cerebras.ai/v1/models' }, // #391 — GET returns 403 (auth not required for RTT)
  { id: 'perplexity', url: 'https://api.perplexity.ai/chat/completions' },
  { id: 'huggingface', url: 'https://huggingface.co/api/models?limit=1' },
  { id: 'replicate', url: 'https://api.replicate.com/v1/models' },
  { id: 'fal', url: 'https://fal.run/fal-ai/flux/dev' },                            // #758 — real inference gateway model path, 401 (auth not required for RTT)
  { id: 'elevenlabs', url: 'https://api.elevenlabs.io/v1/voices' },
  { id: 'xai', url: 'https://api.x.ai/v1/models' },
  { id: 'deepseek', url: 'https://api.deepseek.com/v1/models' },
  { id: 'kimi', url: 'https://api.moonshot.ai/v1/models' },                          // #989 — 401 (auth not required for RTT), TTFB ~0.14s
  { id: 'openrouter', url: 'https://openrouter.ai/api/v1/models' },
  // #2197 — the gateway's own model list (no auth). From Workers 200 in 156-761 ms, where a garbage path and a GET on
  // /chat/completions answer 405 in ~50 ms and the root 404 in ~20 ms.
  { id: 'kilogateway', url: 'https://ai-gateway.kilo.ai/api/v1/models' },
  { id: 'stability', url: 'https://api.stability.ai/v1/engines/list' },
  { id: 'bfl', url: 'https://api.bfl.ai/v1/get_result' },                            // #756 — real API handler, 422 (missing id), no auth for RTT
  { id: 'assemblyai', url: 'https://api.assemblyai.com/v2/transcript' },
  { id: 'deepgram', url: 'https://api.deepgram.com/v1/models' },
  { id: 'fishaudio', url: 'https://api.fish.audio/wallet/self/api-credit' },       // #1549 — app 401 (root 404s like any garbage path)
  { id: 'speechmatics', url: 'https://asr.api.speechmatics.com/v2/jobs' },         // #1973 — app 401 (root 200, unknown /v2 path 404)
  { id: 'voyageai', url: 'https://api.voyageai.com/v1/embeddings' },
  { id: 'jina', url: 'https://api.jina.ai/v1/embeddings' },                       // #880 — app 401 (unknown /v1 path 404s), same path as voyageai
  { id: 'twelvelabs', url: 'https://api.twelvelabs.io/v1.3/indexes' },             // control-plane, 401
  { id: 'lyceum', url: 'https://api.lyceum.technology/openai/v1/models' },         // #1979 — the API's own 401 (unknown /openai path 404)
  { id: 'tavily', url: 'https://api.tavily.com/usage' },                            // #392 — app 401 from Workers (garbage path 404)
  { id: 'firecrawl', url: 'https://api.firecrawl.dev/v2/team/credit-usage' },      // #2143 — app 401 from Workers (garbage 404; /v1/scrape 405 answers like its sibling /v1/crawl)
  // #678 — added after a live cross-check showed these have a stable, representative API path that
  // returns a fast status without auth (the probe measures RTT and treats ANY HTTP response as
  // "server alive", so the old "requires auth" exclusions were invalid):
  { id: 'pinecone', url: 'https://api.pinecone.io/indexes' },                       // control-plane, 401
  { id: 'langsmith', url: 'https://api.smith.langchain.com/info' },                 // public /info, 200
  { id: 'runway', url: 'https://api.runwayml.com/v1/tasks' },                       // 401
  { id: 'luma', url: 'https://api.lumalabs.ai/dream-machine/v1/generations' },      // 403
  // #601 — LLM observability siblings; both expose a public, no-auth health endpoint (verified 2026-06-23)
  { id: 'helicone', url: 'https://api.helicone.ai/healthcheck' },                   // public 200 {"status":"healthy :)"}
  { id: 'langfuse', url: 'https://cloud.langfuse.com/api/public/health' },          // public 200 {"status":"OK"}
  // #857 — turbopuffer's probe supplies the Responsiveness component. (It is NOT the sole measured signal:
  // the page publishes official uptime via incident.io `component_uptimes`, read as a worst-of over the API-component
  // roster — see the turbopuffer config in services.ts — so confidence is `high`.) Verified 2026-07-01.
  { id: 'turbopuffer', url: 'https://api.turbopuffer.com' },                        // public 200 {"status":"🐡"}
  // #883 — cursor (coding agent) runs on its OWN API infra, independent of any other probed target.
  // Live cross-check 2026-07-03: api2.cursor.sh routes real paths (200, body "Welcome to Cursor. From
  // <build>…") but 404s garbage → representative gateway, NOT a CDN catch-all (unlike windsurf.com).
  { id: 'cursor', url: 'https://api2.cursor.sh/' },                                 // 200, real API gateway
  // #1690 — the Kimi Code plan's overseas API base (official docs). From Workers, /models answers 401 (~0.4s) where the sibling /v1/models and a
  // garbage path answer 404. api.kimi.com answers every path 403 in ~2ms from Workers, so it would measure a block, not the gateway.
  { id: 'kimicode', url: 'https://api.kimi.ai/coding/v1/models' },                  // 401 from Workers, distinct from its controls
  // #1633 — control-plane model list (the /v1/models analogue), 403 without auth. Not bedrock-runtime:
  // it answers the same 404 UnknownOperationException for any path.
  { id: 'bedrock', url: 'https://bedrock.us-east-1.amazonaws.com/foundation-models' },
  // #2175 — AI app builders: each public API gateway answers 401 from Workers (garbage path 404). It is not the web editor.
  { id: 'lovable', url: 'https://api.lovable.dev/v1/me' },
  { id: 'v0', url: 'https://api.v0.dev/v1/user' },
  // #2252 — the "API service for Copilot suggestions" (docs.github.com, Copilot allowlist reference). From Workers /models answers 400 (missing Authorization), a garbage path 404.
  { id: 'copilot', url: 'https://api.githubcopilot.com/models' },
  // Not probed: azureopenai (regional gateways such as eastus.api.cognitive.microsoft.com can be probed; on hold until
  // #1664, see #2252), modal (api.modal.com answers 415 on every path, a garbage one included, so it
  // would not show whether the API works)
]

// #883 — Parent-probe inheritance for the Score's Responsiveness component. Some ranked services run
// on an endpoint another service ALREADY probes: Claude Code uses api.anthropic.com (probed as
// `claude`), Codex uses api.openai.com (probed as `openai`). Adding a separate PROBE_TARGETS entry
// would fire a redundant network probe to the identical host, so instead these inherit the parent's
// ProbeSummary at scoring time (score-only — they get NO Latency-page probe entry of their own). Keep
// this to true endpoint-sharing pairs; a service with its own infra (e.g. cursor) is probed directly.
export const PROBE_INHERIT: Record<string, string> = {
  claudecode: 'claude',
  codex: 'openai',
}

/** Resolve the probe id whose RTT represents a service — itself, unless it inherits a parent's
 *  probe (#883). Used by the score's probe classification so an inheriting service is measured on
 *  the parent's endpoint instead of falling through to the probe-less rescale. */
export function resolveProbeId(serviceId: string): string {
  return PROBE_INHERIT[serviceId] ?? serviceId
}

/** Compute 5-minute aligned slot string from a Date */
export function computeProbeSlot(date: Date): string {
  const mins = date.getUTCMinutes()
  const slot5 = mins - (mins % 5)
  return `${date.toISOString().slice(0, 14)}${String(slot5).padStart(2, '0')}`
}

/** Convert slot to ISO timestamp */
export function slotToTimestamp(slot: string): string {
  return `${slot}:00Z`
}

/** Trim snapshots to max count, keeping most recent */
export function trimSnapshots(snapshots: ProbeSnapshot[], max: number): ProbeSnapshot[] {
  return snapshots.slice(-max)
}

/** Check if a slot already exists in snapshots */
export function hasSlot(snapshots: ProbeSnapshot[], slotTs: string): boolean {
  return snapshots.some((s) => s.t === slotTs)
}

/** Build ProbeResult for a timeout/network failure */
export function failedProbe(): ProbeResult {
  return { status: 0, rtt: -1 }
}

/** #2254 — a Worker may have six connections waiting for headers and queues the rest, which would count as RTT.
 *  Three, because the cron can have three other requests waiting when the probes start. */
const PROBE_CONCURRENCY = 3

export async function runProbes(targets: readonly ProbeTarget[]): Promise<Record<string, ProbeResult>> {
  const data: Record<string, ProbeResult> = {}
  const queue = [...targets]
  await Promise.all(Array.from({ length: PROBE_CONCURRENCY }, async () => {
    for (let target = queue.shift(); target; target = queue.shift()) {
      const { id, url } = target
      try {
        const start = Date.now()
        const res = await fetch(url, {
          method: 'GET',
          headers: { 'User-Agent': 'ai-watch.dev-monitoring (contact@ai-watch.dev)' },
          signal: AbortSignal.timeout(5000),
        })
        data[id] = { status: res.status, rtt: Date.now() - start }
        res.body?.cancel()
      } catch (err) {
        console.warn(`[probe] fetch failed for ${id}:`, err instanceof Error ? err.message : err)
        data[id] = failedProbe()
      }
    }
  }))
  return data
}

/** #1644 — the RTT a probe measured, or null when it measured none: a timeout/network failure, or a
 *  5xx (the time it took a server to fail is not the service's latency). A 4xx is a live server
 *  refusing an unauthenticated request, so its RTT counts — as does a 429, whose verdict is #576's. */
export function measuredRtt(result: ProbeResult | undefined): number | null {
  if (!result || !(result.rtt > 0) || result.status >= 500) return null
  return result.rtt
}

export type ProbeFailureKind = 'timeout' | 'http5xx' | 'http429'

/** #1644 — what kind of failure a probe result records, if any. `http429` is recorded, not judged:
 *  `measuredRtt` still returns its RTT. */
export function probeFailureKind(result: ProbeResult): ProbeFailureKind | null {
  if (!(result.rtt > 0)) return 'timeout'
  if (result.status >= 500) return 'http5xx'
  if (result.status === 429) return 'http429'
  return null
}

export interface ProbeSpike {
  serviceId: string
  consecutiveCount: number
  avgRtt: number
  medianRtt: number
  threshold: number
  since: string // ISO timestamp of first spike in the streak
  failedCount: number // #1778 — probes in the streak with no measured RTT (`measuredRtt` null)
}

export const SPIKE_RTT_MULTIPLIER = 3
export const SPIKE_MIN_CONSECUTIVE = 3
export const DEGRADATION_DEDUP_TTL_SEC = 3600

/**
 * Detect services with consecutive RTT spikes in the most recent probes.
 * Returns a ProbeSpike for each service that has >= minConsecutive spikes.
 * A spike is defined as RTT > 3× median or a failed probe (no `measuredRtt`).
 */
export function detectConsecutiveSpikes(
  snapshots: ProbeSnapshot[],
  serviceIds: string[],
  minConsecutive: number = SPIKE_MIN_CONSECUTIVE,
): ProbeSpike[] {
  const results: ProbeSpike[] = []
  for (const serviceId of serviceIds) {
    const median = computeMedianRtt(snapshots, serviceId)
    if (median === null) continue
    const threshold = median * SPIKE_RTT_MULTIPLIER

    // Walk backwards from the most recent snapshot
    let count = 0
    let rttSum = 0
    let rttCount = 0
    let since = ''
    for (let i = snapshots.length - 1; i >= 0; i--) {
      const probe = snapshots[i].data[serviceId]
      if (!probe) break // no data for this service → stop
      const rtt = measuredRtt(probe)
      const isSpike = rtt === null || rtt > threshold
      if (!isSpike) break // streak broken
      count++
      if (rtt !== null) { rttSum += rtt; rttCount++ }
      since = snapshots[i].t
    }

    if (count >= minConsecutive) {
      results.push({
        serviceId,
        consecutiveCount: count,
        avgRtt: rttCount > 0 ? Math.round(rttSum / rttCount) : 0,
        medianRtt: median,
        threshold: Math.round(threshold),
        since,
        failedCount: count - rttCount,
      })
    }
  }
  return results
}

/** Compute median RTT from probe snapshots for a given service.
 *  Uses floor-index median (no averaging for even-length arrays).
 *  Returns null when no valid probe data exists. */
export function computeMedianRtt(snapshots: ProbeSnapshot[], serviceId: string): number | null {
  const rtts = snapshots
    .map((s) => s.data[serviceId]?.rtt)
    .filter((r): r is number => typeof r === 'number' && r > 0)
  if (rtts.length === 0) return null
  const sorted = [...rtts].sort((a, b) => a - b)
  return sorted[Math.floor(sorted.length / 2)]
}

// Mistral-only probe corroboration filter (#91 Phase 2 → #372 retune) was removed in #373.
// The asymmetry it created — Mistral incidents filtered by RTT cross-validation, all other
// services shown raw — was epistemically weak (probe `/v1/models` couldn't measure the
// `/v1/chat/completions` endpoint the incidents were actually on) and not generalizable to
// other auto-monitoring sources (BetterStack/Together AI, Instatus/Perplexity). Replaced by
// same-title incident grouping in `src/utils/incidentGrouping.js`, which consolidates noise
// uniformly across all services without overriding what status pages report.
//
// `computeMedianRtt` is still exported below — it's used by the probe-spike degradation logic
// in alerts.ts, independently of the removed corroboration path.

/** Absolute floor under the `median × 3` slow-sample bar in `isProbeFailing` below. That bar has no
 *  lower bound, so the faster a service is the tighter its own outage bar becomes — on 2026-08-13
 *  `claude` ran bimodal, the daily archive recording 119 spikes across its 288 samples while its
 *  non-spike p95 was 131ms. Same shape and same reasoning as `P50_FLOOR_MS` (`score.ts`): a fast
 *  service should not be punished by its own baseline.
 *
 *  Reach is exact — `Math.max` is inert for a service whose median is at or above a third of this
 *  floor, and binding only below it. The value is a judgement, not a measurement: a probe that
 *  returned an HTTP response inside a second is not on its own evidence of an outage, least of all as
 *  grounds to overturn "we could not read this source" into an outage claim. It is deliberately NOT
 *  derived from the daily archive's `max` (`probe-archival.ts`).
 *
 *  The cost is the part worth knowing: under that median the slow clause becomes effectively a flat
 *  1s absolute, so a degradation that still answers inside a second stops corroborating and the badge
 *  stays neutral rather than going amber. `rtt <= 0` is what stays sensitive for those services.
 *
 *  NOT applied to `isProbeHealthy`, and the asymmetry is deliberate: raising THIS bar can only
 *  withdraw an outage claim, while raising THAT one hands out all-clears — a healthy verdict forces a
 *  fetch-failed service back to `operational` (`services.ts`). When the source is unreadable, the bar
 *  to CLAIM an outage and the bar to CLEAR one should not be the same number. */
export const PROBE_FAILING_FLOOR_MS = 1000

/** #576 — the service's results inside the window that bear on its health: a 429 is dropped, because
 *  the service throttling our prober says nothing about the service either way (it is neither an
 *  answer that confirms health nor an outage). Both verdicts below count what remains, so a window of
 *  mostly 429s holds too few samples to decide and neither verdict is reached. */
function recentInformativeProbes(snapshots: ProbeSnapshot[], serviceId: string, maxAgeMs: number): ProbeResult[] {
  const now = Date.now()
  return snapshots
    .filter((s) => {
      const age = now - new Date(s.t).getTime()
      return age >= 0 && age < maxAgeMs && serviceId in s.data
    })
    .map((s) => s.data[serviceId])
    .filter((probe) => probe.status !== 429)
}

/** #1004 — does our own probe INDEPENDENTLY corroborate an outage? A fetch-failure `degraded` renders as
 *  a neutral "unknown" badge ("we can't read the source") — but that would be a false reassurance when
 *  the service is probed and the probe is failing. #1233 — that correction is no longer applied by the
 *  display: `fetchAllServices` PROMOTES such a case to `degraded` in the value itself, and this
 *  predicate is what decides the promotion.
 *
 *  Deliberately a POSITIVE test, not `!isProbeHealthy`: that negation also swallows "not enough data"
 *  (one recent sample, no median), so a perfectly healthy service with a single sample would have been
 *  read as contradicting and the #1004 fix would silently not apply to it. Mirrors `isProbeHealthy`'s
 *  evidence bar — ≥2 recent samples, majority rule — and requires the samples to be actually BAD:
 *  a failed probe (`rtt <= 0`, written by `failedProbe()`) or a spike past the bar that
 *  `PROBE_FAILING_FLOOR_MS` floors. Only this verdict promotes an unreadable source to a real outage. */
export function isProbeFailing(
  snapshots: ProbeSnapshot[],
  serviceId: string,
  maxAgeMs = 900_000,
): boolean {
  const recent = recentInformativeProbes(snapshots, serviceId, maxAgeMs)
  if (recent.length < 2) return false // not enough evidence to contradict anything

  const median = computeMedianRtt(snapshots, serviceId)
  // No usable median (every sample failed) → the probe is unambiguously failing.
  const threshold = median !== null && median > 0 ? Math.max(median * 3, PROBE_FAILING_FLOOR_MS) : Infinity
  const failing = recent.filter((probe) => probe.rtt <= 0 || probe.rtt > threshold).length
  return failing >= Math.ceil(recent.length * 2 / 3)
}

/**
 * Check if a service's recent probe data indicates it is healthy.
 * Used to cross-validate status page fetch failures — if the API responds normally
 * but the status page is down, the service is likely operational (false positive).
 *
 * Returns true if recent probes answered without a server error, at a normal RTT.
 * Returns false if probes show spikes/failures/5xx or no recent data exists.
 * Conservative: returns false (don't override) when data is insufficient.
 *
 * Three call sites, all moving in the same direction as this predicate tightens (`services.ts`):
 * Phase-1 cross-validation (forces `operational`), the Phase-3 metastatuspage gate (blocks that
 * override), and the #689 `probeConfirmed` mark for dead-source services.
 *
 * Note the resulting third state, which the #1232 tests rest on: a fast 5xx is neither healthy here
 * nor failing per `isProbeFailing`, which judges RTT and sets 429s aside.
 */
export function isProbeHealthy(
  snapshots: ProbeSnapshot[],
  serviceId: string,
  maxAgeMs = 900_000, // 15 minutes — probes run every 5min, so 3 cycles
): boolean {
  if (snapshots.length === 0) return false

  const recent = recentInformativeProbes(snapshots, serviceId, maxAgeMs)

  // Need at least 2 recent probes for confidence
  if (recent.length < 2) return false

  const median = computeMedianRtt(snapshots, serviceId)
  if (median === null || median <= 0) return false

  const threshold = median * 3
  // Majority rule: ≥ ⌈2/3⌉ of recent probes must be healthy.
  // Previously required ALL probes healthy, which caused false-positive degraded alerts
  // when a single transient RTT blip coincided with a structural status-page fetch failure
  // (e.g. DeepSeek — status.deepseek.com blocks Workers IPs, so degradedFromFetch fires
  // every cron cycle; one probe blip prevented cross-validation from overriding to operational).
  // A single outlier probe in 3 cycles is network noise; a genuine degradation spikes
  // multiple consecutive probes, which majority correctly identifies as unhealthy.
  // #1232 — RTT alone is not health. A verdict here FORCES a fetch-failed service back to
  // `operational` (`services.ts`' probe cross-validation runs this first), so a service answering a
  // prompt 5xx while its status page is unreadable was published green, backed by an error response.
  // The bar is `>= 500`, not non-2xx: most targets are hit WITHOUT credentials (see PROBE_TARGETS
  // above), so an unauthenticated 4xx is a healthy server and only a server error is unambiguous.
  const healthyCount = recent.filter(probe => probe.rtt > 0 && probe.rtt <= threshold && probe.status < 500).length
  return healthyCount >= Math.ceil(recent.length * 2 / 3)
}

/** #1633 — the one writer of `ServiceStatus.latency`: the service's own RTT from the latest probe
 *  snapshot, else null. A service with no probe has no latency — nothing else is published under it. */
export function applyProbeLatency(services: Array<{ id: string; latency: number | null }>, snapshots?: ProbeSnapshot[]): void {
  const latest: Record<string, ProbeResult> = snapshots?.[snapshots.length - 1]?.data ?? {}
  for (const svc of services) svc.latency = measuredRtt(latest[svc.id])
}
