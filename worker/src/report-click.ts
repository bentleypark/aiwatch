// #2224 — consent-free count of clicks on the monthly report links of the dashboard sidebar and the is-down
// pages. One Analytics Engine point per click (POST /api/report-click).
//   index1 = 'report-click'
//   blob1  = surface, one of REPORT_CLICK_SURFACES
//   blob2  = 'new' | 'plain' — whether the clicked link was showing the NEW badge
//   blob3  = agent ('bot' | 'unflagged')

import { V1_DATASET } from './api-traffic'
import type { AudienceAgent } from './outage-audience'

export const REPORT_CLICK_INDEX = 'report-click'
export const REPORT_CLICK_SURFACES = ['dashboard', 'service', 'group'] as const
export type ReportClickSurface = (typeof REPORT_CLICK_SURFACES)[number]
export type ReportClickCounts = Record<ReportClickSurface, { total: number; badge: number }>

export function parseReportClickBody(body: unknown): { surface: ReportClickSurface; badge: boolean } | null {
  const b = body as { surface?: unknown; badge?: unknown } | null
  const surface = REPORT_CLICK_SURFACES.find((s) => s === b?.surface)
  return surface ? { surface, badge: b?.badge === true } : null
}

export function recordReportClick(
  analytics: AnalyticsEngineDataset | undefined,
  surface: ReportClickSurface,
  badge: boolean,
  agent: AudienceAgent,
): void {
  if (!analytics) return
  try {
    analytics.writeDataPoint({ blobs: [surface, badge ? 'new' : 'plain', agent], doubles: [1], indexes: [REPORT_CLICK_INDEX] })
  } catch (err) {
    console.warn('[wae] report-click writeDataPoint failed:', err instanceof Error ? err.message : err)
  }
}

export function buildReportClickSql(dataset = V1_DATASET): string {
  return (
    `SELECT blob1 AS surface, blob2 AS badge, SUM(_sample_interval) AS n ` +
    `FROM ${dataset} ` +
    `WHERE timestamp > NOW() - INTERVAL '1' DAY AND index1 = '${REPORT_CLICK_INDEX}' AND blob3 != 'bot' ` +
    `GROUP BY blob1, blob2 ` +
    `FORMAT JSON`
  )
}

export function parseReportClickResponse(json: unknown): ReportClickCounts | null {
  const data = (json as { data?: unknown } | null)?.data
  if (!Array.isArray(data)) return null
  const counts: ReportClickCounts = { dashboard: { total: 0, badge: 0 }, service: { total: 0, badge: 0 }, group: { total: 0, badge: 0 } }
  for (const row of data as Array<{ surface?: unknown; badge?: unknown; n?: unknown }>) {
    const surface = REPORT_CLICK_SURFACES.find((s) => s === row.surface)
    const n = Number(row.n)
    if (!surface || !Number.isFinite(n)) continue
    counts[surface].total += n
    if (row.badge === 'new') counts[surface].badge += n
  }
  return counts
}

export async function queryReportClicks(
  accountId: string | undefined,
  token: string | undefined,
  fetchImpl: typeof fetch = fetch,
): Promise<ReportClickCounts | null> {
  if (!accountId || !token) return null
  try {
    const res = await fetchImpl(
      `https://api.cloudflare.com/client/v4/accounts/${accountId}/analytics_engine/sql`,
      { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: buildReportClickSql() },
    )
    if (!res.ok) {
      console.warn(`[wae] ${REPORT_CLICK_INDEX} SQL query failed: HTTP ${res.status}`)
      return null
    }
    return parseReportClickResponse(await res.json())
  } catch (err) {
    console.warn(`[wae] ${REPORT_CLICK_INDEX} SQL query error:`, err instanceof Error ? err.message : err)
    return null
  }
}
