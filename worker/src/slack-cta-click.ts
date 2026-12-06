// #2129 — consent-free count of clicks on the two Slack alert buttons of the is-down pages: the `/feed`
// copy command and the "Add to Slack" install link. One Analytics Engine point per click
// (POST /api/slack-cta), on the same dataset as the is-down page views (outage-audience.ts, index `isdown-view`).
//   index1 = SLACK_CTA_INDEX[button]  — one index per button
//   blob1  = service id (an unrecognised id → AUDIENCE_UNKNOWN_SCREEN, as parsePageviewBody does)
//   blob2  = 'active' | 'clear' — the page's SSR-time outage status (same position as `isdown-view`)
//   blob3  = agent ('bot' | 'unflagged')
//   blob4  = surface ('service' | 'group' | 'unknown')

import {
  AUDIENCE_SURFACES, AUDIENCE_SURFACE_UNKNOWN, AUDIENCE_UNKNOWN_SCREEN,
  type AudienceAgent, type AudienceSurface, type AudienceSurfaceKey,
} from './outage-audience'
import { queryClickRate, type ClickRateCounts } from './history-click'

/** What the pages' `data-slack-cta` attribute can carry; pinned against the rendered pages by a test. */
export const SLACK_CTA_BUTTONS = ['copy', 'install'] as const
export type SlackCtaButton = (typeof SLACK_CTA_BUTTONS)[number]

export const SLACK_CTA_INDEX: Record<SlackCtaButton, string> = {
  copy: 'isdown-slack-copy',
  install: 'isdown-slack-install',
}

export interface SlackCtaCounts { copy: ClickRateCounts; install: ClickRateCounts }

export function parseSlackCtaBody(
  body: unknown,
  validIds: Set<string>,
): { svc: string; active: boolean; surface: AudienceSurfaceKey; button: SlackCtaButton } | null {
  if (!body || typeof body !== 'object') return null
  const b = body as Record<string, unknown>
  const rawSvc = typeof b.svc === 'string' ? b.svc : ''
  if (!rawSvc) return null
  const button = SLACK_CTA_BUTTONS.find((x) => x === b.button)
  if (!button) return null
  const surface: AudienceSurfaceKey = AUDIENCE_SURFACES.includes(b.surface as AudienceSurface)
    ? (b.surface as AudienceSurface)
    : AUDIENCE_SURFACE_UNKNOWN
  return { svc: validIds.has(rawSvc) ? rawSvc : AUDIENCE_UNKNOWN_SCREEN, active: b.active === true, surface, button }
}

export function recordSlackCtaClick(
  analytics: AnalyticsEngineDataset | undefined,
  button: SlackCtaButton,
  svcId: string,
  active: boolean,
  surface: AudienceSurfaceKey,
  agent: AudienceAgent,
): void {
  if (!analytics) return
  try {
    analytics.writeDataPoint({
      blobs: [svcId, active ? 'active' : 'clear', agent, surface],
      doubles: [1],
      indexes: [SLACK_CTA_INDEX[button]],
    })
  } catch (err) {
    console.warn('[wae] slack-cta writeDataPoint failed:', err instanceof Error ? err.message : err)
  }
}

/** `null` when either read failed. */
export async function querySlackCtaClicks(
  accountId: string | undefined,
  token: string | undefined,
  fetchImpl: typeof fetch = fetch,
): Promise<SlackCtaCounts | null> {
  const [copy, install] = await Promise.all(
    SLACK_CTA_BUTTONS.map((button) => queryClickRate(SLACK_CTA_INDEX[button], accountId, token, fetchImpl)),
  )
  return copy && install ? { copy, install } : null
}
