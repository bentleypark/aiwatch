// #2249 — a probed API that has stopped answering: the run of failed probes in progress, the operator alert
// for it, and its line in the daily report. Operator channel only.

import { hasActiveIncident } from './fallback'
import { maintenanceHasEnded, maintenanceIsOngoing } from './maintenance-phase'
import { type ProbeResult, type ProbeSnapshot, probeFailureKind } from './probe'
import { isHealthyStatus } from './status-verdict'
import type { ServiceStatus } from './types'
import { kvPut } from './utils'

/** Consecutive failed 5-minute probes (1h) before the operator is told. */
export const PROBE_OUTAGE_MIN_RUN = 12
/** Consecutive answered probes that end an alerted outage. */
export const PROBE_OUTAGE_CLEAR_RUN = 3
export const PROBE_OUTAGE_KEY = 'alerted:probe-outage'
const PROBE_INTERVAL_MS = 300_000
const PROBE_WINDOW_STALE_MS = 2 * PROBE_INTERVAL_MS
export const PROBE_OUTAGE_PER_MESSAGE = 15

export interface ProbeOutage {
  serviceId: string
  since: string
  durationMs: number
  /** The run fills the whole retained window, so it may have started earlier. */
  openStart: boolean
  /** HTTP status of the latest probe; 0 = no response. */
  lastStatus: number
}

const failed = (r: ProbeResult): boolean => {
  const kind = probeFailureKind(r)
  return kind === 'timeout' || kind === 'http5xx'
}

/** Index where the newest unbroken run of `match` starts; `snapshots.length` when the latest does not match. */
function trailingRunStart(snapshots: ProbeSnapshot[], id: string, match: (r: ProbeResult) => boolean): number {
  let i = snapshots.length
  while (i > 0 && snapshots[i - 1].data[id] && match(snapshots[i - 1].data[id])) i--
  return i
}

export function probeOutageOf(snapshots: ProbeSnapshot[], serviceId: string): ProbeOutage | null {
  const start = trailingRunStart(snapshots, serviceId, failed)
  if (snapshots.length - start < PROBE_OUTAGE_MIN_RUN) return null
  const last = snapshots[snapshots.length - 1]
  const result = last.data[serviceId]
  return {
    serviceId,
    since: snapshots[start].t,
    durationMs: Date.parse(last.t) - Date.parse(snapshots[start].t) + PROBE_INTERVAL_MS,
    openStart: start === 0,
    lastStatus: result.status,
  }
}

const windowIsLive = (snapshots: ProbeSnapshot[], now: number): boolean =>
  snapshots.length > 0 && now - Date.parse(snapshots[snapshots.length - 1].t) < PROBE_WINDOW_STALE_MS

/** Empty when the window has stopped updating. */
export function currentProbeOutages(snapshots: ProbeSnapshot[], now = Date.now()): ProbeOutage[] {
  if (!windowIsLive(snapshots, now)) return []
  return Object.keys(snapshots[snapshots.length - 1].data)
    .map((id) => probeOutageOf(snapshots, id))
    .filter((o): o is ProbeOutage => o !== null)
}

function formatSpan(ms: number): string {
  const min = Math.round(ms / 60_000)
  const d = Math.floor(min / 1440)
  const h = Math.floor((min % 1440) / 60)
  if (d > 0) return h > 0 ? `${d}d ${h}h` : `${d}d`
  return h > 0 ? (min % 60 > 0 ? `${h}h ${min % 60}m` : `${h}h`) : `${min}m`
}

const spanOf = (o: ProbeOutage): string => `${formatSpan(o.durationMs)}${o.openStart ? '+' : ''}`
const kindOf = (o: ProbeOutage): string => (o.lastStatus === 0 ? 'no response' : `HTTP ${o.lastStatus}`)
const discordTime = (iso: string): string => `<t:${Math.floor(Date.parse(iso) / 1000)}:f>`

export interface OfficialStatus { text: string; unreported: boolean }

/** What the provider's own status page says, from the cached service. */
export function officialStatusOf(svc: ServiceStatus | undefined): OfficialStatus {
  if (!svc || svc.status === 'unknown' || svc.sourceUnknown || svc.sourceDead || svc.incidentSourceStale || svc.probeContradicted) {
    return { text: 'could not be read', unreported: false }
  }
  const affected = (svc.components ?? []).filter((c) => !isHealthyStatus(c.status)).map((c) => `${c.name} ${c.status}`)
  const shown = affected.slice(0, 3).join(', ') + (affected.length > 3 ? ` +${affected.length - 3} more` : '')
  const openIncident = hasActiveIncident({ ...svc, incidents: [...(svc.incidents ?? []), ...(svc.referenceIncidents ?? [])] })
  const inMaintenance = (svc.scheduledMaintenances ?? []).some((m) => maintenanceIsOngoing(m) && !maintenanceHasEnded(m))
  const posted = openIncident ? ', with an open incident' : inMaintenance ? ', with maintenance in progress' : ''
  return {
    text: (shown ? `${svc.status} (${shown})` : `${svc.status}${posted}`).slice(0, 120),
    unreported: affected.length === 0 && !posted && isHealthyStatus(svc.status),
  }
}

const batches = <T>(items: T[]): T[][] =>
  Array.from({ length: Math.ceil(items.length / PROBE_OUTAGE_PER_MESSAGE) }, (_, i) =>
    items.slice(i * PROBE_OUTAGE_PER_MESSAGE, (i + 1) * PROBE_OUTAGE_PER_MESSAGE))

type Embed = { title: string; description: string; color: number }

export function formatProbeOutageAlert(outages: ProbeOutage[], services: Map<string, ServiceStatus>): Embed {
  const name = (id: string): string => services.get(id)?.name ?? id
  const lines = outages.map((o) => {
    const official = officialStatusOf(services.get(o.serviceId))
    return `**${name(o.serviceId)}** — ${kindOf(o)} since ${discordTime(o.since)} (${spanOf(o)})\n`
      + (official.unreported
        ? `⚠️ **Not reported by the provider** — official status: ${official.text}`
        : `Official status: ${official.text}`)
  })
  const [first] = outages
  return {
    title: outages.length === 1
      ? `🚫 API ${first.lastStatus === 0 ? 'not responding' : `returning HTTP ${first.lastStatus}`} for ${spanOf(first)} — ${name(first.serviceId)}`
      : `🚫 ${outages.length} APIs are failing our probe`,
    description: lines.join('\n\n'),
    color: 0xED4245,
  }
}

export function formatProbeRecoveryAlert(ended: Array<{ serviceId: string; since: string; endedAt: string }>, services: Map<string, ServiceStatus>): Embed {
  const name = (id: string): string => services.get(id)?.name ?? id
  return {
    title: ended.length === 1 ? `🟢 API answering again — ${name(ended[0].serviceId)}` : `🟢 ${ended.length} APIs are answering again`,
    description: ended.map((e) =>
      `**${name(e.serviceId)}** — answering since ${discordTime(e.endedAt)}, after ${formatSpan(Date.parse(e.endedAt) - Date.parse(e.since))}`,
    ).join('\n'),
    color: 0x57F287,
  }
}

/** One cron cycle. The key holds `{ serviceId: since }` for every alerted outage; an entry changes only after its
 *  message was accepted. Nothing is sent from a probe window that has stopped updating. */
export async function runProbeOutageCycle(
  kv: KVNamespace,
  send: (embed: Embed) => Promise<boolean>,
  snapshots: ProbeSnapshot[],
  services: ServiceStatus[],
  now = Date.now(),
): Promise<void> {
  if (!windowIsLive(snapshots, now)) return
  const latest = snapshots[snapshots.length - 1].data
  const raw = await kv.get(PROBE_OUTAGE_KEY)
  let held: Record<string, string> = {}
  try {
    held = raw ? JSON.parse(raw) : {}
  } catch {
    console.warn('[probe-outage] stored state is unreadable — starting over')
  }
  const byId = new Map(services.map((s) => [s.id, s]))
  const next = Object.fromEntries(Object.entries(held).filter(([id]) => latest[id]))

  const ended = Object.entries(next).flatMap(([serviceId, since]) => {
    const start = trailingRunStart(snapshots, serviceId, (r) => !failed(r))
    return snapshots.length - start >= PROBE_OUTAGE_CLEAR_RUN ? [{ serviceId, since, endedAt: snapshots[start].t }] : []
  })
  for (const batch of batches(currentProbeOutages(snapshots, now).filter((o) => !(o.serviceId in held)))) {
    if (await send(formatProbeOutageAlert(batch, byId))) for (const o of batch) next[o.serviceId] = o.since
  }
  for (const batch of batches(ended)) {
    if (await send(formatProbeRecoveryAlert(batch, byId))) for (const e of batch) delete next[e.serviceId]
  }

  const value = JSON.stringify(next)
  if (value !== JSON.stringify(held)) await kvPut(kv, PROBE_OUTAGE_KEY, value)
}

/** The daily report's lines for the outages in progress. Empty string when there are none. */
export function formatProbeOutageSection(outages: ProbeOutage[], services: ServiceStatus[]): string {
  if (outages.length === 0) return ''
  const byId = new Map(services.map((s) => [s.id, s]))
  const rows = outages.map((o) => {
    const svc = byId.get(o.serviceId)
    const official = officialStatusOf(svc)
    return `🔴 ${svc?.name ?? o.serviceId} — ${kindOf(o)} for ${spanOf(o)} · official: ${official.text}${official.unreported ? ' ⚠️ not reported' : ''}`
  })
  return `\n🚫 **API not answering now**\n${rows.join('\n')}`
}
