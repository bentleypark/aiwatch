// #2224 — the newest monthly report on the is-down pages: its name, a direct link, and a NEW badge.
// The HTML is cached and shared between visitors, so the browser decides whether the badge shows.
// src/utils/reportNotice.js holds the dashboard's copy of the rule; report-notice-sync.test.ts runs both.

export interface ReportNotice {
  month: string
  seenAt: string
}

export function parseReportNotice(v: unknown): ReportNotice | null {
  const n = v as ReportNotice | null | undefined
  return typeof n?.month === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(n.month)
    && typeof n.seenAt === 'string' && /^[\d:.TZ-]+$/.test(n.seenAt) ? { month: n.month, seenAt: n.seenAt } : null
}

export function reportLinkHtml(opts: {
  notice: ReportNotice | null
  /** False during an outage: the link stays, the badge does not. */
  badge: boolean
  fallbackLabel: string
  location: string
  source: string
}): string {
  const ga = `data-ga="click_reports" data-ga-loc="${opts.location}" data-ga-source="${opts.source}"`
  if (!opts.notice) return `<a href="/reports/" ${ga}>${opts.fallbackLabel} &rarr;</a>`
  const { month, seenAt } = opts.notice
  const name = new Date(`${month}-01T00:00:00Z`).toLocaleDateString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' })
  const badge = opts.badge ? ` <span class="report-new" data-seen="${seenAt}" hidden>NEW</span>` : ''
  return `<a href="/reports/${month}/" data-report-month="${month}" ${ga}>${name} report${badge} &rarr;</a>`
}

export const REPORT_NEW_CSS = `.report-new{display:inline-block;margin:0 2px;padding:1px 5px;border-radius:3px;background:#58a6ff;color:#080c10;font-size:10px;font-weight:700;line-height:1.4;vertical-align:middle}
.report-new[hidden]{display:none}`

export const REPORT_NEW_CLIENT_JS = `
function reportIsNew(month,seenAt){var read='';try{read=localStorage.getItem('aiwatch-report-read')||''}catch(e){}return read<month&&Date.now()-Date.parse(seenAt)<14*86400000}
function reportMarkRead(month){try{if((localStorage.getItem('aiwatch-report-read')||'')<month)localStorage.setItem('aiwatch-report-read',month)}catch(e){}}
(function(){
  var link=document.querySelector('[data-report-month]')
  if(!link)return
  var month=link.dataset.reportMonth,badge=link.querySelector('.report-new')
  if(badge&&reportIsNew(month,badge.dataset.seen)){badge.hidden=false;link.dataset.gaBadge='new'}
  link.addEventListener('click',function(){reportMarkRead(month);if(!badge)return;if(badge.hidden)delete link.dataset.gaBadge;badge.hidden=true})
})()
`

/** The consent-free click beacon for every report link of the page. `surface` is one of REPORT_CLICK_SURFACES
 *  in worker/src/report-click.ts. */
export function reportClickBeacon(surface: 'service' | 'group'): string {
  return `document.addEventListener('click', function (e) {
  var r = e.target.closest('[data-ga]');
  if (!r || r.dataset.ga !== 'click_reports') return;
  try { fetch('https://aiwatch-worker.p2c2kbf.workers.dev/api/report-click', { method: 'POST', keepalive: true, body: JSON.stringify({ surface: '${surface}', badge: r.dataset.gaBadge === 'new' }) }).catch(function () {}); } catch (e5) {}
});`
}
