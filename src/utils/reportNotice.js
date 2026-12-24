// #2224 — the newest monthly report in the sidebar. The is-down pages run the same rule and share the
// read mark (api/_shared/report-notice.ts); report-notice-sync.test.ts runs both.

export const REPORT_READ_KEY = 'aiwatch-report-read'
export const REPORT_NEW_MS = 14 * 86_400_000

function readMonth() {
  try {
    return localStorage.getItem(REPORT_READ_KEY) || ''
  } catch {
    return ''
  }
}

export function isReportNew(report, now = Date.now()) {
  if (!report) return false
  return readMonth() < report.month && now - Date.parse(report.seenAt) < REPORT_NEW_MS
}

export function markReportRead(month) {
  try {
    if (readMonth() < month) localStorage.setItem(REPORT_READ_KEY, month)
  } catch {
    /* storage disabled: the badge ends with the 14-day window */
  }
}

export function reportMonthName(month, lang) {
  return new Date(`${month}-01T00:00:00Z`).toLocaleDateString(lang === 'ko' ? 'ko-KR' : 'en-US', { month: 'long', timeZone: 'UTC' })
}

const WORKER_BASE = (import.meta.env?.VITE_API_URL || 'http://localhost:8788').replace(/\/api\/status$/, '')

/** Consent-free count of a sidebar report click (worker/src/report-click.ts). */
export function sendReportClick(badge) {
  try {
    fetch(`${WORKER_BASE}/api/report-click`, { method: 'POST', keepalive: true, body: JSON.stringify({ surface: 'dashboard', badge }) }).catch(() => {})
  } catch {
    /* best-effort */
  }
}
