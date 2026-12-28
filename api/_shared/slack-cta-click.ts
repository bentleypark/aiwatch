// #2129 — the consent-free click beacon for the two Slack alert buttons of the is-down pages (the `/feed`
// copy command and "Add to Slack"), as one primitive the per-service and family pages both emit.

export type SlackCtaButton = 'copy' | 'install'

const SLACK_CTA_ENDPOINT = 'https://aiwatch-worker.p2c2kbf.workers.dev/api/slack-cta'

/** The attribute that marks an element as one of the two buttons; the beacon below reads it. */
export function slackCtaAttr(button: SlackCtaButton): string {
  return `data-slack-cta="${button}"`
}

/** A statement for the page's inline script. `active` is the page's SSR-time outage status. The service is
 *  read at click time from `data-svc` (copy button) or `data-ga-svc` (install link). */
export function slackCtaClickBeacon(active: boolean, surface: 'service' | 'group'): string {
  return `document.addEventListener('click', function (e) {
  var t = e.target.closest('[data-slack-cta]');
  var svc = t && (t.dataset.svc || t.dataset.gaSvc);
  if (!svc) return;
  try { fetch('${SLACK_CTA_ENDPOINT}', { method: 'POST', keepalive: true, body: JSON.stringify({ svc: svc, button: t.dataset.slackCta, active: ${active ? 'true' : 'false'}, surface: ${JSON.stringify(surface)} }) }).catch(function () {}); } catch (e4) {}
});`
}
