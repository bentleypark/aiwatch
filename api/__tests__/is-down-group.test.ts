// #1164 — provider-family group pages (/is-claude-down, /is-openai-down after the API pages moved
// to /is-claude-api-down, /is-openai-api-down). Mirrors is-down.test.ts's fetch-mocking pattern.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import handler from '../is-down-group'

vi.mock('../_shared/clarity', () => ({ clarityInitScript: () => '<script data-clarity-wired></script>' }))
import { isDownCacheControl } from '../_shared/is-down-cache'
import { LAST_CHECKED_CLIENT_JS, LOCAL_TIME_CLIENT_JS, REPORT_GUARD_CLIENT_JS } from '../_is-down/html-template'
import { makeLocalStorage } from '../../src/utils/__tests__/localStorageStub.js'
import { spyFetchAsWorker } from './fetch-stub'
import { runLocalTimeScript, viewIn } from './local-time-helpers'
import { expectEveryStoreLink } from '../_shared/__tests__/expect-store-links'
import { LAST_GOOD_COPY_URL } from '../../worker/src/last-good-copy-path'
import { DEVICE_CHECK_JS } from '../_shared/device-check'
import { SLACK_CTA_BUTTONS } from '../../worker/src/slack-cta-click'
import { loadPageLayout, clearPageLayout } from '../_shared/__tests__/page-layout'

// Every handler invocation begins with the status fetch, and a degraded/down fixture may make a
// second, best-effort report-feed request. Keep any unlisted call local to the test so a fixture
// cannot fall through to the real Worker after its explicitly queued responses are consumed.
beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn())
})

afterEach(() => {
  vi.unstubAllGlobals()
})

function makeReq(family: string, extraParams?: Record<string, string>): Request {
  const params = new URLSearchParams({ family, ...extraParams })
  return new Request(`https://ai-watch.dev/api/is-down-group?${params.toString()}`, { method: 'GET' })
}

interface MockIncident {
  id: string
  title: string
  status: 'investigating' | 'identified' | 'monitoring' | 'resolved'
  startedAt: string
  resolvedAt?: string | null
  duration: string | null
  crossEventKey?: string
  timeline?: Array<{ stage: string; text: string | null; at: string }>
}

interface MockService {
  id: string
  name: string
  status: string
  lastChecked?: string
  uptime30d?: number | null
  aiwatchScore?: number | null
  scoreGrade?: string | null
  scoreConfidence?: string | null
  partialCount?: number
  incidentSourceStale?: boolean
  probeConfirmed?: boolean
  probeContradicted?: boolean
  incidents?: MockIncident[]
  scheduledMaintenances?: Array<{ id: string; title: string; scheduledFor: string; scheduledUntil: string | null; componentNames: string[]; description?: string }>
}

function statusResponse(
  services: MockService[],
  aiAnalysis?: Record<string, Array<{ incidentId: string; summary: string; progress?: string; estimatedRecovery: string }>>,
): Response {
  return new Response(
    JSON.stringify({ services, ...(aiAnalysis ? { aiAnalysis } : {}) }),
    { status: 200, headers: { 'Content-Type': 'application/json' } },
  )
}

describe('is-down-group.ts', () => {
  let fetchMock: ReturnType<typeof vi.spyOn>

  afterEach(() => {
    fetchMock?.mockRestore()
  })

  it('#1405 — shows each member window once, ongoing then upcoming, directly above Recent Incidents', async () => {
    const shared = { id: 'm-shared', title: 'Console and claude.ai maintenance', scheduledFor: '2099-11-04T04:00:00Z', scheduledUntil: '2099-11-04T06:00:00Z', componentNames: ['claude.ai'], description: 'No downtime is expected.' }
    const earlier = { id: 'm-earlier', title: 'Code session storage upgrade', scheduledFor: '2099-11-01T04:00:00Z', scheduledUntil: null, componentNames: ['Claude Code'] }
    const ongoing = { id: 'm-now', title: 'API gateway maintenance', scheduledFor: '2000-01-01T00:00:00Z', scheduledUntil: '2099-01-01T00:00:00Z', componentNames: ['Claude API'] }
    const ended = { id: 'm-ended', title: 'Finished maintenance', scheduledFor: '2000-01-01T00:00:00Z', scheduledUntil: '2000-01-01T02:00:00Z', componentNames: [] }
    fetchMock = spyFetchAsWorker().mockResolvedValueOnce(statusResponse([
      { id: 'claude', name: 'Claude API', status: 'operational', scheduledMaintenances: [ongoing, ended],
        incidents: [{ id: 'i1', title: 'Elevated errors', status: 'resolved', startedAt: new Date(Date.now() - 3_600_000).toISOString(), resolvedAt: new Date().toISOString(), duration: '1h 0m' }] },
      { id: 'claudeai', name: 'claude.ai', status: 'operational', scheduledMaintenances: [shared] },
      { id: 'claudecode', name: 'Claude Code', status: 'operational', scheduledMaintenances: [shared, earlier] },
    ]))
    const html = await (await handler(makeReq('claude'))).text()
    const count = (s: string) => html.split(s).length - 1
    expect(count('Console and claude.ai maintenance')).toBe(1)
    expect(count('No downtime is expected.')).toBe(1)
    expect(html).not.toContain('Finished maintenance')
    const at = (s: string) => { const i = html.indexOf(s); expect(i).toBeGreaterThan(-1); return i }
    const list = at('<ul class="member-list">')
    const incidents = at('Recent Incidents')
    expect(list).toBeLessThan(at('Maintenance in progress'))
    expect(at('API gateway maintenance')).toBeLessThan(at('Code session storage upgrade'))
    expect(at('Code session storage upgrade')).toBeLessThan(at('Console and claude.ai maintenance'))
    expect(at('Console and claude.ai maintenance')).toBeLessThan(incidents)
    expect(html.slice(at('Maintenance in progress'), at('<h2>Recent Incidents'))).not.toMatch(/<h2|<section/)
  })

  it('#1405 — each card names the member services the window came from', async () => {
    const window = { id: 'c1', title: 'Scheduled maintenance', scheduledFor: '2000-01-01T00:00:00Z', scheduledUntil: '2099-01-01T00:00:00Z', componentNames: [] }
    fetchMock = spyFetchAsWorker().mockResolvedValueOnce(statusResponse([
      { id: 'xai', name: 'SpaceXSI', status: 'operational' },
      { id: 'grok', name: 'Grok', status: 'operational' },
      { id: 'grokbot', name: 'Grok Bot', status: 'operational', scheduledMaintenances: [window] },
      { id: 'cursor', name: 'Cursor', status: 'operational', scheduledMaintenances: [window] },
    ]))
    const html = await (await handler(makeReq('xai'))).text()
    const card = html.slice(html.indexOf('Maintenance in progress'), html.indexOf('Recent Incidents'))
    expect(card).toContain('Services: Grok Bot, Grok Build (Cursor)')
  })

  it('#2062 — ships the local-time script, hashed into script-src', async () => {
    fetchMock = spyFetchAsWorker().mockResolvedValueOnce(statusResponse([{ id: 'claude', name: 'Claude API', status: 'operational' }]))
    const res = await handler(makeReq('claude'))
    expect(await res.text()).toContain(`<script>${LOCAL_TIME_CLIENT_JS}</script>`)
    const { sha256Base64 } = await import('../_shared/csp-hash')
    expect(res.headers.get('Content-Security-Policy')).toContain(`'sha256-${await sha256Base64(LOCAL_TIME_CLIENT_JS)}'`)
  })

  it('#2062 — an incident row date follows the viewer, a stated day does not', async () => {
    const at = new Date(Date.now() - 2 * 86_400_000)
    at.setUTCHours(23, 0, 0, 0)
    const startedAt = at.toISOString()
    const day = startedAt.slice(0, 10)
    const seoulDay = new Date(at.getTime() + 9 * 3_600_000).toISOString().slice(0, 10)
    fetchMock = spyFetchAsWorker().mockResolvedValueOnce(statusResponse([
      { id: 'claude', name: 'Claude API', status: 'operational', incidents: [
        { id: 'published', title: 'Published', status: 'resolved', startedAt, duration: '1h 0m' },
        { id: 'record', title: 'Record', status: 'resolved', startedAt, duration: '2h 0m', derived: 'status_history', derivedDay: day } as MockIncident,
      ] },
    ]))
    const html = await (await handler(makeReq('claude'))).text()
    expect(html).toContain(`<span class="incident-meta"><time class="local-time" datetime="${startedAt}" data-format="date">${day}</time> · resolved after 1h</span>`)
    expect(html).toContain(`<span class="incident-meta"><time datetime="${day}">${day}</time> · down 2h that day</span>`)

    viewIn('Asia/Seoul')
    runLocalTimeScript([...html.matchAll(/<span class="incident-meta">.*?<\/span>/g)].map((m) => m[0]).join(''))
    expect([...document.querySelectorAll('.incident-meta')].map((el) => el.textContent).sort()).toEqual(
      [`${day} · down 2h that day`, `${seoulDay} · resolved after 1h`].sort())
    document.body.innerHTML = ''
  })

  it('requests the cached payload without the time series it never reads (#1531)', async () => {
    fetchMock = spyFetchAsWorker().mockResolvedValueOnce(statusResponse([
      { id: 'claude', name: 'Claude API', status: 'operational' },
    ]))
    await handler(makeReq('claude'))
    expect(new URL(String(fetchMock.mock.calls[0][0])).searchParams.get('series')).toBe('0')
  })

  it('asks for its family in full and the other families for their status only (#1831)', async () => {
    fetchMock = spyFetchAsWorker().mockResolvedValueOnce(statusResponse([
      { id: 'claude', name: 'Claude API', status: 'operational' },
    ]))
    await handler(makeReq('claude'))
    const params = new URL(String(fetchMock.mock.calls[0][0])).searchParams
    expect(params.get('view')).toBe('is-down-group')
    expect(params.get('ids')).toBe('claude,claudeai,claudecode')
    expect(params.get('status')).toBe('openai,chatgpt,codex,xai,grok,grokbot,cursor')
  })

  it('a stalled first status request is answered by the hedged second one, not the fallback (#1531 Part 5)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      fetchMock = spyFetchAsWorker()
        .mockImplementationOnce((_u, init) => new Promise((_, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')))
        }))
        .mockResolvedValueOnce(statusResponse([
          { id: 'claude', name: 'Claude API', status: 'operational' }, { id: 'claudeai', name: 'claude.ai', status: 'operational' }, { id: 'claudecode', name: 'Claude Code', status: 'operational' },
        ]))
      const pending = handler(makeReq('claude'))
      await vi.advanceTimersByTimeAsync(5000)
      expect((await pending).status).toBe(200)
    } finally {
      vi.useRealTimers()
    }
  })

  it('404s for an unknown family', async () => {
    const res = await handler(makeReq('gemini'))
    expect(res.status).toBe(404)
  })

  // #1164 follow-up — the group page originally shipped with NO gtag.js/consent-init/cookie-banner
  // (the [data-ga] listener was a dead no-op), unlike every individual is-down page. Regression guard
  // for the fix: both shared modules must actually render, not just be imported.
  it('wires GA4 (consent-init) + the cookie consent banner, same as the individual is-down pages', async () => {
    fetchMock = spyFetchAsWorker().mockResolvedValueOnce(statusResponse([
      { id: 'claude', name: 'Claude API', status: 'operational' },
      { id: 'claudeai', name: 'claude.ai', status: 'operational' },
      { id: 'claudecode', name: 'Claude Code', status: 'operational' },
    ]))
    const res = await handler(makeReq('claude'))
    const html = await res.text()
    expect(html).toContain('googletagmanager.com/gtag/js')
    expect(html).toContain("gtag('consent','default'")
    expect(html).toContain('id="aiwatch-cookie-banner"')
    expect(html).toContain('data-aiwatch-cb="accept"')
    expect(html).toContain('<script data-clarity-wired></script>')
  })

  describe('device check button (#2009)', () => {
    const family = (ids: Array<[string, string]>) => statusResponse(ids.map(([id, name]) => ({ id, name, status: 'operational' })))
    const claude = (): Response => family([['claude', 'Claude API'], ['claudeai', 'claude.ai'], ['claudecode', 'Claude Code']])
    const connectSrc = (res: Response) => (res.headers.get('Content-Security-Policy') ?? '').split(';').map((d) => d.trim()).find((d) => d.startsWith('connect-src')) ?? ''

    it('each family page gets its one block and exactly that host in its own connect-src', async () => {
      const cases: Array<[string, () => Response, string]> = [
        ['claude', claude, 'api.anthropic.com'],
        ['openai', () => family([['openai', 'OpenAI API'], ['chatgpt', 'ChatGPT'], ['codex', 'Codex']]), 'api.openai.com'],
        ['xai', () => family([['xai', 'SpaceXSI API'], ['grok', 'Grok'], ['grokbot', 'Grok Bot'], ['cursor', 'Cursor']]), 'api.x.ai'],
      ]
      for (const [fam, make, host] of cases) {
        fetchMock = spyFetchAsWorker().mockResolvedValueOnce(make())
        const res = await handler(makeReq(fam))
        const html = await res.text()
        expect(html.match(/data-device-check /g), fam).toHaveLength(1)
        expect(html, fam).toContain(`data-url="https://${host}/`)
        expect(connectSrc(res), fam).toContain(`https://${host}`)
        fetchMock.mockRestore()
      }
    })

    it('leaves room below the last footer line for the floating buttons (#2190)', async () => {
      fetchMock = spyFetchAsWorker().mockResolvedValueOnce(claude())
      const html = await (await handler(makeReq('claude'))).text()
      fetchMock.mockRestore()
      loadPageLayout(html)
      try {
        expect(document.querySelector('[data-device-check]')).toBeTruthy()
        expect(getComputedStyle(document.body).paddingBottom).toBe('120px')
      } finally {
        clearPageLayout()
      }
    })

    it('the block\'s click handler is hashed into this response\'s script-src', async () => {
      fetchMock = spyFetchAsWorker().mockResolvedValueOnce(claude())
      const res = await handler(makeReq('claude'))
      const { extractInlineScripts, sha256Base64 } = await import('../_shared/csp-hash')
      const script = extractInlineScripts(await res.text()).find((s) => s.includes('function runDeviceCheck'))!
      expect(res.headers.get('Content-Security-Policy')).toContain(`'sha256-${await sha256Base64(script)}'`)
    })

    it('tells the counter whether the family page was rendered during an outage', async () => {
      // The checked member (Claude API) stays operational: the flag is the page's, not the member's.
      const withClaudeAi = (status: string) => statusResponse([
        { id: 'claude', name: 'Claude API', status: 'operational' },
        { id: 'claudeai', name: 'claude.ai', status },
        { id: 'claudecode', name: 'Claude Code', status: 'operational' },
      ] as MockService[])
      for (const [status, active] of [['operational', 'false'], ['degraded', 'true'], ['down', 'true']] as const) {
        fetchMock = spyFetchAsWorker().mockResolvedValueOnce(withClaudeAi(status))
        const html = await (await handler(makeReq('claude'))).text()
        expect(html.match(/<section class="device-check"[^>]*>/)![0], status).toContain(`data-active="${active}"`)
        fetchMock.mockRestore()
      }
    })

    it('a click on the block reaches the check from the group page\'s own scripts', async () => {
      fetchMock = spyFetchAsWorker().mockResolvedValueOnce(claude())
      const html = await (await handler(makeReq('claude'))).text()
      const probe = vi.fn().mockResolvedValue({ status: 401, body: null })
      const block = html.match(/<section class="device-check"[\s\S]*?<\/section>/)![0]
      expect(html.split(DEVICE_CHECK_JS)).toHaveLength(2)
      document.body.innerHTML = block
      vi.stubGlobal('fetch', probe)
      ;(0, eval)(DEVICE_CHECK_JS)
      document.querySelector('button')!.click()
      await Promise.resolve()
      expect(probe.mock.calls.filter(([u]) => u === 'https://api.anthropic.com/v1/models')).toHaveLength(1)
      document.body.innerHTML = ''
    })
  })

  it('the Claude family page carries one install link per extension store (#1773)', async () => {
    fetchMock = spyFetchAsWorker().mockResolvedValueOnce(statusResponse([
      { id: 'claude', name: 'Claude API', status: 'operational' },
      { id: 'claudeai', name: 'claude.ai', status: 'operational' },
      { id: 'claudecode', name: 'Claude Code', status: 'operational' },
    ]))
    expectEveryStoreLink(await (await handler(makeReq('claude'))).text(), 'is_down_group_page')
  })

  // #1164 follow-up — the group page originally hardcoded the static site-wide og-intro.png for every
  // share, unlike the individual is-down pages' live status card. Regression guard: og:image must be
  // the dynamic worker endpoint, carrying the family name + CURRENT worst-of status (not a fixed image
  // that never reflects an outage) — plus a `v` cache-buster (#1103: a static og:image query string
  // behind a static og:url can make a social crawler unfurl with NO image at all, not just a stale one).
  it('uses the dynamic /api/og live-status card for og:image, reflecting the worst-of headline + cache-busted', async () => {
    fetchMock = spyFetchAsWorker().mockResolvedValueOnce(statusResponse([
      { id: 'openai', name: 'OpenAI API', status: 'operational' },
      { id: 'chatgpt', name: 'ChatGPT', status: 'down' },
      { id: 'codex', name: 'Codex', status: 'operational' },
    ]))
    const res = await handler(makeReq('openai'))
    const html = await res.text()
    expect(html).toContain('og:image" content="https://aiwatch-worker.p2c2kbf.workers.dev/api/og?service=OpenAI&amp;status=down&amp;v=')
    expect(html).not.toContain('og-intro.png')
  })

  it('renders operational when every family member is operational', async () => {
    fetchMock = spyFetchAsWorker().mockResolvedValueOnce(statusResponse([
      { id: 'claude', name: 'Claude API', status: 'operational' },
      { id: 'claudeai', name: 'claude.ai', status: 'operational' },
      { id: 'claudecode', name: 'Claude Code', status: 'operational' },
    ]))
    const res = await handler(makeReq('claude'))
    const html = await res.text()
    expect(res.status).toBe(200)
    expect(res.headers.get('Cache-Control')).toBe(isDownCacheControl(false))
    expect(html).toContain('Is Anthropic (Claude) Down? Operational')
    expect(html).toContain('/is-claude-api-down')
    expect(html).toContain('/is-claude-ai-down')
    expect(html).toContain('/is-claude-code-down')
  })

  it('#1586 — keeps current canonical member labels when the Worker payload still carries a former name', async () => {
    fetchMock = spyFetchAsWorker().mockResolvedValueOnce(statusResponse([
      { id: 'xai', name: 'xAI API', status: 'operational' },
      { id: 'grok', name: 'Grok', status: 'operational' },
      { id: 'cursor', name: 'Cursor', status: 'operational' },
    ]))
    const html = await (await handler(makeReq('xai'))).text()
    expect(html).toContain('SpaceXSI API')
    expect(html).not.toContain('>xAI API<')
  })

  it('#1586 — incident rows also use the canonical member label when the Worker payload carries a former name', async () => {
    const recent = new Date(Date.now() - 60 * 60_000).toISOString()
    fetchMock = spyFetchAsWorker().mockResolvedValueOnce(statusResponse([
      { id: 'xai', name: 'xAI API', status: 'operational', incidents: [{ id: 'x1', title: 'Elevated errors', status: 'resolved', startedAt: recent, duration: '20m' }] },
      { id: 'grok', name: 'Grok', status: 'operational' },
      { id: 'cursor', name: 'Cursor', status: 'operational' },
    ]))
    const html = await (await handler(makeReq('xai'))).text()
    expect(html).toContain('<a href="/is-xai-api-down">SpaceXSI API</a>')
    expect(html).not.toContain('<a href="/is-xai-api-down">xAI API</a>')
  })

  it('renders member measurements and a deduplicated 30-day family summary from the cached payload', async () => {
    const recent = new Date(Date.now() - 60 * 60_000).toISOString()
    const earlier = new Date(Date.now() - 14 * 86_400_000).toISOString()
    fetchMock = spyFetchAsWorker().mockResolvedValueOnce(statusResponse([
      { id: 'claude', name: 'Claude API', status: 'operational', lastChecked: new Date().toISOString(), uptime30d: 99.95, aiwatchScore: 92, scoreGrade: 'excellent', incidents: [{ id: 'shared', title: 'API latency', status: 'resolved', startedAt: recent, duration: '1h 0m' }, { id: 'older', title: 'Earlier outage', status: 'resolved', startedAt: earlier, duration: '2h 0m' }] },
      { id: 'claudeai', name: 'claude.ai', status: 'operational', lastChecked: new Date().toISOString(), uptime30d: 99.9, aiwatchScore: 90, scoreGrade: 'good', incidents: [{ id: 'shared', title: 'API latency', status: 'resolved', startedAt: recent, duration: '1h 0m' }] },
      { id: 'claudecode', name: 'Claude Code', status: 'operational', lastChecked: new Date().toISOString(), uptime30d: 100, aiwatchScore: 95, scoreGrade: 'excellent' },
    ]))
    const html = await (await handler(makeReq('claude'))).text()
    expect(html).toContain('Uptime: 99.95%')
    expect(html).toContain('AIWatch Score: 92 (Excellent)')
    expect(html).toContain('30-day family summary')
    expect(html).toContain('2 incidents across monitored services')
    expect(html).toContain('average recovery: 1h 30m')
    expect(html).toContain('<span class="member-checked">Last checked: <time class="last-checked" datetime=')
    expect(html).toContain(`<script>${LAST_CHECKED_CLIENT_JS}</script>`)
  })

  it('keeps issue reports attributable to a selected member and exposes monthly reports like single-service pages', async () => {
    fetchMock = spyFetchAsWorker().mockResolvedValueOnce(statusResponse([
      { id: 'openai', name: 'OpenAI API', status: 'operational' },
      { id: 'chatgpt', name: 'ChatGPT', status: 'operational' },
      { id: 'codex', name: 'Codex', status: 'operational' },
    ]))
    const html = await (await handler(makeReq('openai'))).text()
    expect(html).toContain('id="report-open"')
    expect(html).toContain('id="report-service"')
    expect(html).toContain('<option value="openai" selected>OpenAI API</option>')
    expect(html).toContain('<option value="chatgpt">ChatGPT</option>')
    expect(html).toContain('svcId: svcId')
    expect(html).toContain('aiwatch-reported-')
    expect(html).toContain('.report-input:is(select)')
    expect(html).toContain('padding-right:38px')
    // The report IIFE follows the copy-button listener in the same inline script. Its leading
    // semicolon is load-bearing: without it JavaScript treats the preceding addEventListener call
    // as the IIFE's callee and aborts before registering the report button click handler.
    expect(html).toContain(`\n;(function(){\n${REPORT_GUARD_CLIENT_JS}`)
    expect(html).toContain('Monthly AI reliability reports')
    expect(html).toContain('View monthly reports &rarr;')
    expect(html).toContain('data-ga-source="footer">Monthly reports</a>')
  })

  it('shows community reports only for a member with an independent problem signal', async () => {
    const now = Date.now()
    fetchMock = spyFetchAsWorker()
      .mockResolvedValueOnce(statusResponse([
        { id: 'claude', name: 'Claude API', status: 'degraded' },
        { id: 'claudeai', name: 'claude.ai', status: 'operational' },
        { id: 'claudecode', name: 'Claude Code', status: 'operational' },
      ]))
      .mockResolvedValueOnce(new Response(JSON.stringify({ reports: [{ cat: 'errors', desc: '500 responses', ts: now }] }), { status: 200 }))
    const html = await (await handler(makeReq('claude'))).text()
    expect(html).toContain('Recent user reports')
    expect(html).toContain('Claude API · errors')
    expect(html).toContain('500 responses')
    expect(String(fetchMock.mock.calls[1][0])).toContain('/api/report-feed?svc=claude')
  })

  it('does not fetch or publish community reports for an operational family', async () => {
    fetchMock = spyFetchAsWorker().mockResolvedValueOnce(statusResponse([
      { id: 'claude', name: 'Claude API', status: 'operational' },
      { id: 'claudeai', name: 'claude.ai', status: 'operational' },
      { id: 'claudecode', name: 'Claude Code', status: 'operational' },
    ]))
    const html = await (await handler(makeReq('claude'))).text()
    expect(html).not.toContain('Recent user reports')
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('withholds stale member measurements and publishes the same structured-data types as individual pages', async () => {
    fetchMock = spyFetchAsWorker().mockResolvedValueOnce(statusResponse([
      { id: 'openai', name: 'OpenAI API', status: 'operational', uptime30d: 99.9, aiwatchScore: 95, incidentSourceStale: true, incidents: [{ id: 'stale', title: 'Unverified incident', status: 'resolved', startedAt: new Date().toISOString(), duration: '1h 0m' }] },
      { id: 'chatgpt', name: 'ChatGPT', status: 'operational' },
      { id: 'codex', name: 'Codex', status: 'operational' },
    ]))
    const html = await (await handler(makeReq('openai'))).text()
    expect(html).not.toContain('Uptime: 99.90%')
    expect(html).not.toContain('AIWatch Score: 95')
    expect(html).toContain('Incident history unavailable')
    expect(html).not.toContain('30-day family summary')
    expect(html).toContain('"WebSite"')
    expect(html).not.toMatch(/"(Software|Web|Mobile)Application"/)
    expect(html).toContain('"FAQPage"')
    expect(html).toContain('"BreadcrumbList"')
  })

  it('does not publish the all-clear when a member whose source cannot be read leaves the family with no incidents', async () => {
    fetchMock = spyFetchAsWorker().mockResolvedValueOnce(statusResponse([
      { id: 'openai', name: 'OpenAI API', status: 'operational', incidentSourceStale: true },
      { id: 'chatgpt', name: 'ChatGPT', status: 'operational' },
      { id: 'codex', name: 'Codex', status: 'operational' },
    ]))
    const html = await (await handler(makeReq('openai'))).text()
    expect(html).not.toContain('No incidents reported')
    expect(html).toContain('Incident history unavailable for OpenAI API.')
  })

  it('claims no quiet window when the status fetch fails and no member was read at all', async () => {
    fetchMock = spyFetchAsWorker().mockRejectedValueOnce(new Error('worker unreachable'))
    const html = await (await handler(makeReq('claude'))).text()
    expect(html).not.toContain('No incidents reported')
    expect(html).toContain('Incident history unavailable for Claude API, claude.ai, Claude Code.')
    expect(html).not.toContain("can't currently read")
  })

  it('does not extend the quiet window to a member the Worker response left out', async () => {
    fetchMock = spyFetchAsWorker().mockResolvedValueOnce(statusResponse([
      { id: 'claude', name: 'Claude API', status: 'operational' },
    ]))
    const html = await (await handler(makeReq('claude'))).text()
    expect(html).not.toContain('No incidents reported')
    expect(html).toContain('Incident history unavailable for claude.ai, Claude Code.')
    expect(html).toContain('Unknown — AIWatch cannot confirm the status of claude.ai, Claude Code.')
    expect(html).not.toContain('cannot confirm the status of Claude API')
  })

  it('names only the unknown members in the alert block, not the family status page', async () => {
    fetchMock = spyFetchAsWorker().mockResolvedValueOnce(statusResponse([
      { id: 'claude', name: 'Claude API', status: 'operational' },
      { id: 'claudeai', name: 'claude.ai', status: 'unknown' },
      { id: 'claudecode', name: 'Claude Code', status: 'operational' },
    ]))
    const html = await (await handler(makeReq('claude'))).text()
    const title = html.match(/<p class="cta-title">([\s\S]*?)<\/p>/)?.[1] ?? ''
    expect(title).toContain('claude.ai')
    expect(title).not.toContain('Claude API')
    expect(title).not.toContain('Claude Code')
    expect(title).not.toContain('status page')
  })

  it('names every member in the alert block when every one of them is unknown', async () => {
    fetchMock = spyFetchAsWorker().mockResolvedValueOnce(statusResponse([
      { id: 'claude', name: 'Claude API', status: 'unknown' },
      { id: 'claudeai', name: 'claude.ai', status: 'unknown' },
      { id: 'claudecode', name: 'Claude Code', status: 'unknown' },
    ]))
    const html = await (await handler(makeReq('claude'))).text()
    const title = html.match(/<p class="cta-title">([\s\S]*?)<\/p>/)?.[1] ?? ''
    expect(title).toContain('Claude API, claude.ai, Claude Code')
    expect(title).not.toContain('status page')
  })

  it('keeps the outage wording in the alert block when a real outage outranks an unknown member', async () => {
    fetchMock = spyFetchAsWorker().mockResolvedValueOnce(statusResponse([
      { id: 'openai', name: 'OpenAI API', status: 'operational' },
      { id: 'chatgpt', name: 'ChatGPT', status: 'down' },
      { id: 'codex', name: 'Codex', status: 'unknown' },
    ]))
    const html = await (await handler(makeReq('openai'))).text()
    const title = html.match(/<p class="cta-title">([\s\S]*?)<\/p>/)?.[1] ?? ''
    expect(html).toContain('Is OpenAI Down? Down')
    expect(title).toContain('is down right now')
    expect(title).not.toContain('confirm')
  })

  describe('a family with some operational and some unknown members', () => {
    const meta = (html: string, attr: string, key: string) =>
      html.match(new RegExp(`<meta ${attr}="${key}" content="([^"]*)"`))?.[1] ?? ''
    const mixed = () => statusResponse([
      { id: 'claude', name: 'Claude API', status: 'operational' },
      { id: 'claudeai', name: 'claude.ai', status: 'unknown' },
      { id: 'claudecode', name: 'Claude Code', status: 'operational' },
    ])

    it('names the mixed state on the page title, description, headline, JSON-LD and share text', async () => {
      fetchMock = spyFetchAsWorker().mockResolvedValueOnce(mixed())
      const html = await (await handler(makeReq('claude'))).text()
      const sentence = 'Partly unknown — AIWatch cannot confirm the status of claude.ai. Operational: Claude API, Claude Code.'
      expect(html).toContain('<title>Is Anthropic (Claude) Down? Partly Unknown | AIWatch</title>')
      expect(meta(html, 'name', 'description')).toBe(sentence)
      expect(html).toContain(`<p class="headline">${sentence}</p>`)
      expect(html).toContain(`"@type":"WebPage","name":"Is Anthropic (Claude) Down? Partly Unknown | AIWatch","url":"https://ai-watch.dev/is-claude-down","description":"${sentence}"`)
      expect(html.match(/"@type":"FAQPage"[\s\S]*?"text":"([^"]*)"/)?.[1]).toBe(sentence)
      expect(html).toContain('Is Anthropic (Claude) down? Partly Unknown. Live status')
    })

    it('leaves the social card on the raw status', async () => {
      fetchMock = spyFetchAsWorker().mockResolvedValueOnce(mixed())
      const html = await (await handler(makeReq('claude'))).text()
      expect(meta(html, 'property', 'og:title')).toBe('Is Anthropic (Claude) Down? Unknown | AIWatch')
      expect(meta(html, 'name', 'twitter:title')).toBe('Is Anthropic (Claude) Down? Unknown | AIWatch')
      expect(meta(html, 'property', 'og:description')).toBe('Unknown — AIWatch cannot confirm the status of claude.ai.')
      expect(meta(html, 'name', 'twitter:description')).toBe('Unknown — AIWatch cannot confirm the status of claude.ai.')
      expect(html).toContain('status=unknown')
    })

    it('keeps Unknown when no member is operational', async () => {
      fetchMock = spyFetchAsWorker().mockResolvedValueOnce(statusResponse([
        { id: 'claude', name: 'Claude API', status: 'unknown' },
        { id: 'claudeai', name: 'claude.ai', status: 'unknown' },
        { id: 'claudecode', name: 'Claude Code', status: 'unknown' },
      ]))
      const html = await (await handler(makeReq('claude'))).text()
      expect(html).toContain('<title>Is Anthropic (Claude) Down? Unknown | AIWatch</title>')
      expect(html).not.toContain('Partly')
    })

    it('lets a real outage win over the mixed state', async () => {
      fetchMock = spyFetchAsWorker().mockResolvedValueOnce(statusResponse([
        { id: 'claude', name: 'Claude API', status: 'operational' },
        { id: 'claudeai', name: 'claude.ai', status: 'unknown' },
        { id: 'claudecode', name: 'Claude Code', status: 'down' },
      ]))
      const html = await (await handler(makeReq('claude'))).text()
      expect(html).toContain('<title>Is Anthropic (Claude) Down? Down | AIWatch</title>')
      expect(html).not.toContain('Partly')
    })

    it('leaves an all-operational family unchanged', async () => {
      fetchMock = spyFetchAsWorker().mockResolvedValueOnce(statusResponse([
        { id: 'claude', name: 'Claude API', status: 'operational' },
        { id: 'claudeai', name: 'claude.ai', status: 'operational' },
        { id: 'claudecode', name: 'Claude Code', status: 'operational' },
      ]))
      const html = await (await handler(makeReq('claude'))).text()
      expect(html).toContain('<title>Is Anthropic (Claude) Down? Operational | AIWatch</title>')
      expect(html).not.toContain('Partly')
    })
  })

  it("says a green member's status is AIWatch's own measurement when its source is unreadable and its probe answers", async () => {
    fetchMock = spyFetchAsWorker().mockResolvedValueOnce(statusResponse([
      { id: 'openai', name: 'OpenAI API', status: 'operational', incidentSourceStale: true, probeConfirmed: true },
      { id: 'chatgpt', name: 'ChatGPT', status: 'operational' },
      { id: 'codex', name: 'Codex', status: 'operational' },
    ]))
    const html = await (await handler(makeReq('openai'))).text()
    const rows = html.match(/<li class="member-row">[\s\S]*?<\/li>/g) ?? []
    expect(rows.filter((r) => r.includes("AIWatch's own checks"))).toHaveLength(1)
    expect(rows.find((r) => r.includes('OpenAI API'))).toContain("AIWatch's own checks")
    expect(html).toContain('Is OpenAI Down? Operational')
    expect(html).not.toContain('No incidents reported')
  })

  it('says a degraded member is AIWatch\'s own measurement when a failing probe promoted it past an unreadable source', async () => {
    fetchMock = spyFetchAsWorker().mockResolvedValueOnce(statusResponse([
      { id: 'openai', name: 'OpenAI API', status: 'degraded', incidentSourceStale: true, probeContradicted: true },
      { id: 'chatgpt', name: 'ChatGPT', status: 'operational' },
      { id: 'codex', name: 'Codex', status: 'operational' },
    ]))
    const html = await (await handler(makeReq('openai'))).text()
    const rows = html.match(/<li class="member-row">[\s\S]*?<\/li>/g) ?? []
    expect(rows.find((r) => r.includes('OpenAI API'))).toContain("AIWatch's own checks")
    expect(html).toContain('Is OpenAI Down? Degraded Performance')
    expect(html).not.toContain('No incidents reported')
  })

  it('does not credit AIWatch\'s own checks when an unreadable source has no probe behind it', async () => {
    fetchMock = spyFetchAsWorker().mockResolvedValueOnce(statusResponse([
      { id: 'openai', name: 'OpenAI API', status: 'operational', incidentSourceStale: true },
      { id: 'chatgpt', name: 'ChatGPT', status: 'operational' },
      { id: 'codex', name: 'Codex', status: 'operational' },
    ]))
    const html = await (await handler(makeReq('openai'))).text()
    expect(html).not.toContain("AIWatch's own checks")
  })

  it('does not credit AIWatch\'s own checks for a status the provider\'s readable page reported', async () => {
    fetchMock = spyFetchAsWorker().mockResolvedValueOnce(statusResponse([
      { id: 'openai', name: 'OpenAI API', status: 'degraded', probeContradicted: true },
      { id: 'chatgpt', name: 'ChatGPT', status: 'operational' },
      { id: 'codex', name: 'Codex', status: 'operational' },
    ]))
    const html = await (await handler(makeReq('openai'))).text()
    expect(html).not.toContain("AIWatch's own checks")
  })

  it('keeps another member\'s real outage as the headline when one member\'s source is unreadable', async () => {
    fetchMock = spyFetchAsWorker().mockResolvedValueOnce(statusResponse([
      { id: 'openai', name: 'OpenAI API', status: 'operational', incidentSourceStale: true },
      { id: 'chatgpt', name: 'ChatGPT', status: 'down' },
      { id: 'codex', name: 'Codex', status: 'operational' },
    ]))
    const html = await (await handler(makeReq('openai'))).text()
    expect(html).toContain('Is OpenAI Down? Down')
  })

  it('names every unreadable member and claims no quiet window when all of them are unreadable', async () => {
    fetchMock = spyFetchAsWorker().mockResolvedValueOnce(statusResponse([
      { id: 'openai', name: 'OpenAI API', status: 'operational', incidentSourceStale: true },
      { id: 'chatgpt', name: 'ChatGPT', status: 'operational', incidentSourceStale: true },
      { id: 'codex', name: 'Codex', status: 'operational', incidentSourceStale: true },
    ]))
    const html = await (await handler(makeReq('openai'))).text()
    expect(html).not.toContain('No incidents reported')
    expect(html).toContain('Incident history unavailable for OpenAI API, ChatGPT, Codex.')
  })

  it('keeps listing a readable member\'s incident and still says which member\'s history is missing', async () => {
    fetchMock = spyFetchAsWorker().mockResolvedValueOnce(statusResponse([
      { id: 'openai', name: 'OpenAI API', status: 'operational', incidentSourceStale: true },
      { id: 'chatgpt', name: 'ChatGPT', status: 'degraded', incidents: [
        { id: 'inc-chat', title: 'Slow responses', status: 'investigating', startedAt: new Date().toISOString(), resolvedAt: null, duration: null },
      ] },
      { id: 'codex', name: 'Codex', status: 'operational' },
    ]))
    const html = await (await handler(makeReq('openai'))).text()
    expect(html).toContain('Slow responses')
    expect(html).toContain('Incident history unavailable for OpenAI API.')
  })

  it('withholds the family summary when the status fetch fails', async () => {
    fetchMock = spyFetchAsWorker().mockRejectedValueOnce(new Error('worker unreachable'))
    const html = await (await handler(makeReq('claude'))).text()
    expect(html).not.toContain('30-day family summary')
    expect(html).not.toContain('incidents across monitored services')
  })

  it('withholds the family summary when a member status is unknown, even if others carry incidents', async () => {
    const recent = new Date(Date.now() - 60 * 60_000).toISOString()
    fetchMock = spyFetchAsWorker().mockResolvedValueOnce(statusResponse([
      { id: 'claude', name: 'Claude API', status: 'unknown', incidents: [{ id: 'a', title: 'A', status: 'resolved', startedAt: recent, duration: '1h 0m' }] },
      { id: 'claudeai', name: 'claude.ai', status: 'operational' },
      { id: 'claudecode', name: 'Claude Code', status: 'operational', incidents: [{ id: 'b', title: 'B', status: 'resolved', startedAt: recent, duration: '2h 0m' }] },
    ]))
    const html = await (await handler(makeReq('claude'))).text()
    expect(html).not.toContain('30-day family summary')
  })

  it('withholds the family summary when a member is missing from the payload', async () => {
    fetchMock = spyFetchAsWorker().mockResolvedValueOnce(statusResponse([
      { id: 'claude', name: 'Claude API', status: 'operational' },
      { id: 'claudeai', name: 'claude.ai', status: 'operational' },
    ]))
    const html = await (await handler(makeReq('claude'))).text()
    expect(html).not.toContain('30-day family summary')
  })

  it('excludes a status_history-derived incident from the family average recovery', async () => {
    const recent = new Date(Date.now() - 60 * 60_000).toISOString()
    fetchMock = spyFetchAsWorker().mockResolvedValueOnce(statusResponse([
      { id: 'claude', name: 'Claude API', status: 'operational', incidents: [
        { id: 'real', title: 'Real', status: 'resolved', startedAt: recent, duration: '1h 0m' },
        { id: 'day', title: 'Daily bucket', status: 'resolved', startedAt: recent, duration: '9h 0m', derived: 'status_history', derivedDay: recent.slice(0, 10) } as MockIncident,
      ] },
      { id: 'claudeai', name: 'claude.ai', status: 'operational' },
      { id: 'claudecode', name: 'Claude Code', status: 'operational' },
    ]))
    const html = await (await handler(makeReq('claude'))).text()
    expect(html).toContain('2 incidents across monitored services · average recovery: 1h')
    expect(html).not.toContain('average recovery: 1h 0m')
  })

  it('marks a medium-confidence score, like the per-service page', async () => {
    fetchMock = spyFetchAsWorker().mockResolvedValueOnce(statusResponse([
      { id: 'claude', name: 'Claude API', status: 'operational', aiwatchScore: 80, scoreGrade: 'good', scoreConfidence: 'medium' },
      { id: 'claudeai', name: 'claude.ai', status: 'operational', aiwatchScore: null, scoreGrade: null, scoreConfidence: 'low' },
      { id: 'claudecode', name: 'Claude Code', status: 'operational', aiwatchScore: 95, scoreGrade: 'excellent', scoreConfidence: 'high' },
    ]))
    const html = await (await handler(makeReq('claude'))).text()
    expect(html).toContain('AIWatch Score: 80 (Good, no official uptime metric)')
    expect(html).toContain('AIWatch Score: 95 (Excellent)')
  })

  it('worst-of headline: one member down dominates the others being operational', async () => {
    fetchMock = spyFetchAsWorker().mockResolvedValueOnce(statusResponse([
      { id: 'openai', name: 'OpenAI API', status: 'operational' },
      { id: 'chatgpt', name: 'ChatGPT', status: 'down' },
      { id: 'codex', name: 'Codex', status: 'operational' },
    ]))
    const res = await handler(makeReq('openai'))
    const html = await res.text()
    expect(html).toContain('Is OpenAI Down? Down')
    expect(html).toContain('/is-openai-api-down')
    expect(html).toContain('/is-codex-down')
  })

  it('worst-of headline: degraded beats operational but loses to down', async () => {
    fetchMock = spyFetchAsWorker().mockResolvedValueOnce(statusResponse([
      { id: 'claude', name: 'Claude API', status: 'degraded' },
      { id: 'claudeai', name: 'claude.ai', status: 'operational' },
      { id: 'claudecode', name: 'Claude Code', status: 'operational' },
    ]))
    const res = await handler(makeReq('claude'))
    const html = await res.text()
    expect(html).toContain('Is Anthropic (Claude) Down? Degraded Performance')
  })

  // #1164 review — two real bugs were caught and fixed here: (1) the headline used to render a false
  // "🟢 Operational" when every member was unknown (STATUS_RANK tied 'unknown' with 'operational');
  // (2) the fallback page used to render an EMPTY member list on total fetch failure, losing every
  // outbound link exactly when they matter most. Both tests below assert the HEADLINE, not just that
  // the word "Unknown" appears somewhere — the old bugs would still pass a mere `.toContain('Unknown')`
  // check, since a lone member row could say "Unknown" while the headline still lied.
  it('returns 503 + no-store, headline reads Unknown (never fabricated), and every member link still works', async () => {
    fetchMock = spyFetchAsWorker().mockRejectedValueOnce(new DOMException('aborted', 'AbortError'))
    const res = await handler(makeReq('claude'))
    const html = await res.text()
    expect(res.status).toBe(503)
    expect(res.headers.get('Cache-Control')).toMatch(/no-store/)
    expect(html).toContain('Is Anthropic (Claude) Down? Unknown')
    // the whole point of the group page — outbound links to every member — must survive a total
    // Worker outage, not just the confirmed-good case.
    expect(html).toContain('/is-claude-api-down')
    expect(html).toContain('/is-claude-ai-down')
    expect(html).toContain('/is-claude-code-down')
    // #1164 review — member rows must show real display names ("claude.ai", "Claude Code"), not the
    // raw worker ids ("claudeai", "claudecode"), even on a total fetch failure.
    expect(html).toContain('claude.ai')
    expect(html).toContain('Claude Code')
    expect(html).not.toContain('>claudeai<')
    expect(html).not.toContain('>claudecode<')
  })

  it('a failed Worker read is rendered from the last-good copy as a 200 that is not cached (#1531 Part 7)', async () => {
    fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const u = String(input)
      if (u === LAST_GOOD_COPY_URL) {
        const body = await statusResponse([
          { id: 'claude', name: 'Claude API', status: 'operational' },
          { id: 'claudeai', name: 'claude.ai', status: 'degraded' },
          { id: 'claudecode', name: 'Claude Code', status: 'operational' },
        ]).json()
        return new Response(JSON.stringify({ ...body, lastUpdated: new Date().toISOString() }), { status: 200 })
      }
      if (u.includes('/api/status/cached')) return new Response('upstream error', { status: 502 })
      return new Response(JSON.stringify({ reports: [] }), { status: 200 })
    })
    const res = await handler(makeReq('claude'))
    const html = await res.text()
    expect(fetchMock.mock.calls.map(([u]) => String(u))).toContain(LAST_GOOD_COPY_URL)
    expect(res.status).toBe(200)
    expect(res.headers.get('Cache-Control')).toBe(isDownCacheControl(true))
    expect(html).toContain('Is Anthropic (Claude) Down? Degraded Performance')
  })

  it('returns 503 + no-store when the Worker responds with a non-2xx status', async () => {
    fetchMock = spyFetchAsWorker().mockResolvedValueOnce(new Response('upstream error', { status: 502 }))
    const res = await handler(makeReq('openai'))
    const html = await res.text()
    expect(res.status).toBe(503)
    expect(res.headers.get('Cache-Control')).toMatch(/no-store/)
    expect(html).toContain('Is OpenAI Down? Unknown')
  })

  it('a member missing from the Worker response renders as unknown, not fabricated as operational', async () => {
    fetchMock = spyFetchAsWorker().mockResolvedValueOnce(statusResponse([
      { id: 'claude', name: 'Claude API', status: 'operational' },
      // claudeai / claudecode absent — e.g. a partial worker response
    ]))
    const res = await handler(makeReq('claude'))
    const html = await res.text()
    expect(res.status).toBe(200) // the fetch itself succeeded — a missing member is not a fetch failure
    expect(html).toContain('Unknown')
  })

  it('headline reads Unknown (not Operational) when EVERY member is missing from an otherwise-successful response', async () => {
    // The bug this guards: STATUS_RANK used to tie 'unknown' with 'operational' at rank 0, so the
    // reduce (seeded 'operational') never moved off it when every member came back unknown.
    fetchMock = spyFetchAsWorker().mockResolvedValueOnce(statusResponse([]))
    const res = await handler(makeReq('claude'))
    const html = await res.text()
    expect(res.status).toBe(200) // fetch succeeded — an empty/mismatched roster is not a fetch failure
    expect(html).toContain('Is Anthropic (Claude) Down? Unknown')
    expect(html).not.toContain('Is Anthropic (Claude) Down? Operational')
  })

  // #1233 — the defect this page was named for in the issue: on 2026-08-14, with status.claude.com
  // unreadable, it rendered "Degraded Performance" for all three Anthropic surfaces. The page could
  // already express `unknown` (#1164's STATUS_RANK / STATUS_EMOJI / STATUS_LABEL) — the VALUE never
  // arrived, because the worker published `degraded` + a flag this page never read. These cases pin the
  // value now that the worker sends it; the ones above only ever reach `unknown` via a MISSING member,
  // which is a different route into the same state and would not have caught a `normalizeStatus` that
  // dropped the new word.
  it('a member the worker reports as `unknown` renders Unknown — never Degraded Performance', async () => {
    fetchMock = spyFetchAsWorker().mockResolvedValueOnce(statusResponse([
      { id: 'claude', name: 'Claude API', status: 'unknown' },
      { id: 'claudeai', name: 'claude.ai', status: 'unknown' },
      { id: 'claudecode', name: 'Claude Code', status: 'unknown' },
    ]))
    const res = await handler(makeReq('claude'))
    const html = await res.text()
    expect(html).toContain('Is Anthropic (Claude) Down? Unknown')
    expect(html).not.toContain('Degraded Performance')
  })

  // #1233 round-3 review — the DESCRIPTION, not just the title. The two-valued form put `unknown` in the
  // else branch, so meta/og/twitter/JSON-LD and the visible headline all read "see which service IS
  // AFFECTED" under an "Unknown" title. Served 200 and cached, so that sentence is what crawlers carry.
  it('does not assert a confirmed outage in the description under an Unknown headline', async () => {
    fetchMock = spyFetchAsWorker().mockResolvedValueOnce(statusResponse([
      { id: 'claude', name: 'Claude API', status: 'unknown' },
      { id: 'claudeai', name: 'claude.ai', status: 'unknown' },
      { id: 'claudecode', name: 'Claude Code', status: 'unknown' },
    ]))
    const html = await (await handler(makeReq('claude'))).text()
    expect(html).not.toContain('service is affected and its live status')
    expect(html).toContain('Unknown — AIWatch cannot confirm the status of Claude API, claude.ai, Claude Code.')
    expect(html).not.toContain('could not read the official status source')
  })

  it('control: a real outage still says which service is affected', async () => {
    fetchMock = spyFetchAsWorker().mockResolvedValueOnce(statusResponse([
      { id: 'claude', name: 'Claude API', status: 'down' },
      { id: 'claudeai', name: 'claude.ai', status: 'operational' },
      { id: 'claudecode', name: 'Claude Code', status: 'operational' },
    ]))
    const html = await (await handler(makeReq('claude'))).text()
    expect(html).toContain('service is affected and its live status')
  })

  it('a CONFIRMED down member still outranks a worker-reported unknown sibling', async () => {
    fetchMock = spyFetchAsWorker().mockResolvedValueOnce(statusResponse([
      { id: 'claude', name: 'Claude API', status: 'down' },
      { id: 'claudeai', name: 'claude.ai', status: 'unknown' },
      { id: 'claudecode', name: 'Claude Code', status: 'operational' },
    ]))
    const res = await handler(makeReq('claude'))
    const html = await res.text()
    expect(html).toContain('Is Anthropic (Claude) Down? Down')
  })

  it('...and an unknown member is not masked by an operational sibling either', async () => {
    fetchMock = spyFetchAsWorker().mockResolvedValueOnce(statusResponse([
      { id: 'claude', name: 'Claude API', status: 'unknown' },
      { id: 'claudeai', name: 'claude.ai', status: 'operational' },
      { id: 'claudecode', name: 'Claude Code', status: 'operational' },
    ]))
    const res = await handler(makeReq('claude'))
    const html = await res.text()
    expect(html).toContain('Is Anthropic (Claude) Down? Unknown')
  })

  it('a CONFIRMED down member still wins over an unknown sibling (unknown does not mask a real outage)', async () => {
    fetchMock = spyFetchAsWorker().mockResolvedValueOnce(statusResponse([
      { id: 'claude', name: 'Claude API', status: 'down' },
      // claudeai / claudecode missing — unknown, must not outrank the confirmed 'down' above
    ]))
    const res = await handler(makeReq('claude'))
    const html = await res.text()
    expect(html).toContain('Is Anthropic (Claude) Down? Down')
  })
})

// #1194 — this page never got the #1063/#804 og:url pin the individual is-down pages (api/is-down.ts)
// and buildTweetForService got: og:url was ALWAYS the bare canonical, so a social platform's
// og:url-keyed card cache reused whatever it first fetched no matter how many real outages were
// shared afterward. Reproduced live 2026-08-02 via the operator's "Anthropic (Claude)" group tweet
// draft option (worker/src/alerts.ts buildGroupTweetDraft), which was ALSO never pinned. Both are
// fixed together — the worker now appends `?e=`/`&i=` to the group draft link, and this page now reads
// + reflects them.
describe('is-down-group.ts — og:url pin (#1063/#804 parity, group page)', () => {
  let fetchMock: ReturnType<typeof vi.spyOn>
  afterEach(() => { fetchMock?.mockRestore() })

  it('with no ?e=/&i=, og:url is the bare canonical (unpinned — unchanged legacy behavior)', async () => {
    fetchMock = spyFetchAsWorker().mockResolvedValueOnce(statusResponse([
      { id: 'claude', name: 'Claude API', status: 'operational' },
      { id: 'claudeai', name: 'claude.ai', status: 'operational' },
      { id: 'claudecode', name: 'Claude Code', status: 'operational' },
    ]))
    const html = await (await handler(makeReq('claude'))).text()
    expect(html).toContain('og:url" content="https://ai-watch.dev/is-claude-down">')
  })

  it('with ?e=degraded&i=<token>, og:url carries BOTH — a distinct, per-incident card identity', async () => {
    fetchMock = spyFetchAsWorker().mockResolvedValueOnce(statusResponse([
      { id: 'claude', name: 'Claude API', status: 'operational' }, // live status is IRRELEVANT once pinned
      { id: 'claudeai', name: 'claude.ai', status: 'operational' },
      { id: 'claudecode', name: 'Claude Code', status: 'operational' },
    ]))
    const html = await (await handler(makeReq('claude', { e: 'degraded', i: 'opus47' }))).text()
    expect(html).toContain('og:url" content="https://ai-watch.dev/is-claude-down?e=degraded&amp;i=opus47">')
    // The og:image reflects the PINNED status, not the live 'operational' data above.
    expect(html).toContain('og:image" content="https://aiwatch-worker.p2c2kbf.workers.dev/api/og?service=Anthropic+%28Claude%29&amp;status=degraded">')
    // og:title pins too — otherwise the card reads "Operational" over a "Degraded" image.
    expect(html).toContain('og:title" content="Is Anthropic (Claude) Down? Degraded Performance | AIWatch">')
    // The page <title> stays LIVE (unpinned) — only the social card pins.
    expect(html).toContain('<title>Is Anthropic (Claude) Down? Operational | AIWatch</title>')
  })

  it('a pinned share drops the 10-min cache-buster (the image must not move after the share moment)', async () => {
    fetchMock = spyFetchAsWorker().mockResolvedValueOnce(statusResponse([
      { id: 'openai', name: 'OpenAI API', status: 'operational' },
      { id: 'chatgpt', name: 'ChatGPT', status: 'operational' },
      { id: 'codex', name: 'Codex', status: 'operational' },
    ]))
    const html = await (await handler(makeReq('openai', { e: 'down', i: 'inc1' }))).text()
    expect(html).toContain('og:image" content="https://aiwatch-worker.p2c2kbf.workers.dev/api/og?service=OpenAI&amp;status=down">')
    expect(html).not.toContain('&amp;v=')
  })

  it('an unrecognized ?e= value is ignored (falls back to unpinned live behavior)', async () => {
    fetchMock = spyFetchAsWorker().mockResolvedValueOnce(statusResponse([
      { id: 'claude', name: 'Claude API', status: 'down' },
      { id: 'claudeai', name: 'claude.ai', status: 'operational' },
      { id: 'claudecode', name: 'Claude Code', status: 'operational' },
    ]))
    const html = await (await handler(makeReq('claude', { e: '__proto__' }))).text()
    expect(html).toContain('og:url" content="https://ai-watch.dev/is-claude-down">')
    expect(html).toContain('og:image" content="https://aiwatch-worker.p2c2kbf.workers.dev/api/og?service=Anthropic+%28Claude%29&amp;status=down&amp;v=')
  })

  it('?i= alone (no ?e=) still pins the og:url — an incident-token-only share is just as frozen', async () => {
    fetchMock = spyFetchAsWorker().mockResolvedValueOnce(statusResponse([
      { id: 'claude', name: 'Claude API', status: 'operational' },
      { id: 'claudeai', name: 'claude.ai', status: 'operational' },
      { id: 'claudecode', name: 'Claude Code', status: 'operational' },
    ]))
    const html = await (await handler(makeReq('claude', { i: 'opus47' }))).text()
    expect(html).toContain('og:url" content="https://ai-watch.dev/is-claude-down?i=opus47">')
    expect(html).not.toContain('&amp;v=')
  })
})

// #1164 round-3 — recent-incidents section added during the live design-review pass: merging a
// shared incident id across members, incidentId-scoped AI analysis matching (+ the 2h post-resolution
// window), ongoing-first sort, and the sibling-family "🔄 Alternative" recommendation. None of this had
// coverage before round 3's review — each test below pins the specific bug a naive
// simplification/regression would reintroduce (noted per case).
describe('is-down-group.ts — recent incidents (#1164 round-3)', () => {
  let fetchMock: ReturnType<typeof vi.spyOn>

  afterEach(() => {
    fetchMock?.mockRestore()
  })

  const NOW = Date.parse('2026-07-26T07:00:00Z')

  it('merges a shared incident id across two members into ONE row listing both', async () => {
    vi.useFakeTimers().setSystemTime(NOW)
    fetchMock = spyFetchAsWorker().mockResolvedValueOnce(statusResponse([
      { id: 'claude', name: 'Claude API', status: 'down', incidents: [
        { id: 'inc-shared', title: 'Elevated errors', status: 'investigating', startedAt: '2026-07-26T05:00:00Z', resolvedAt: null, duration: null },
      ] },
      { id: 'claudeai', name: 'claude.ai', status: 'down', incidents: [
        { id: 'inc-shared', title: 'Elevated errors', status: 'investigating', startedAt: '2026-07-26T05:00:00Z', resolvedAt: null, duration: null },
      ] },
      { id: 'claudecode', name: 'Claude Code', status: 'operational' },
    ]))
    const res = await handler(makeReq('claude'))
    const html = await res.text()
    vi.useRealTimers()
    expect((html.match(/class="incident-row"/g) ?? []).length).toBe(1)
    expect(html).toContain('<a href="/is-claude-api-down">Claude API</a>')
    expect(html).toContain('<a href="/is-claude-ai-down">claude.ai</a>')
  })

  describe('#2209 — one SpaceXSI event filed under several incident ids', () => {
    const startedAt = new Date(Date.now() - 3 * 3_600_000).toISOString()
    const at = (min: number) => new Date(Date.parse(startedAt) + min * 60_000).toISOString()
    const xai = { id: 'xai-evt:1', title: '[Grok API: Chat] Model outage', status: 'investigating' as const, startedAt, duration: null, crossEventKey: 'xai:k' }
    const page = { id: 'ps_1', title: 'Model outage', status: 'investigating' as const, startedAt, duration: null, crossEventKey: 'xai:k' }
    const render = async (byMember: Record<string, MockIncident[]>, ai?: Parameters<typeof statusResponse>[1]) => {
      vi.mocked(fetch).mockResolvedValueOnce(statusResponse([['xai', 'SpaceXSI API'], ['grok', 'Grok'], ['grokbot', 'Grok Bot'], ['cursor', 'Grok Build (Cursor)']]
        .map(([id, name]) => ({ id, name, status: 'operational', incidents: byMember[id] ?? [] })), ai))
      const html = await (await handler(makeReq('xai'))).text()
      return { html, rows: html.match(/<li class="incident-row">[\s\S]*?<\/li>/g) ?? [] }
    }

    it('is one row naming every affected member, and one incident in the 30-day summary', async () => {
      const { html, rows } = await render({ xai: [xai], grokbot: [page], cursor: [page] })
      expect(rows).toHaveLength(1)
      for (const slug of ['xai-api', 'grok-bot', 'cursor']) expect(rows[0]).toContain(`href="/is-${slug}-down"`)
      expect(html).toContain('<span>1 incident across monitored services')
    })

    it('reads as ongoing while either half is open, whichever half resolved first', async () => {
      const done = { status: 'resolved' as const, resolvedAt: at(30), duration: '30m' }
      for (const byMember of [{ xai: [{ ...xai, ...done }], cursor: [page] }, { xai: [xai], cursor: [{ ...page, ...done }] }]) {
        const { rows } = await render(byMember)
        expect(rows).toHaveLength(1)
        expect(rows[0]).toContain('ongoing')
        expect(rows[0]).toContain('href="/is-cursor-down"')
      }
    })

    it('reports the later end once both resolved', async () => {
      const { rows } = await render({
        xai: [{ ...xai, status: 'resolved', resolvedAt: at(30), duration: '30m' }],
        cursor: [{ ...page, status: 'resolved', resolvedAt: at(33), duration: '33m' }],
      })
      expect(rows).toHaveLength(1)
      expect(rows[0]).toContain('resolved after 33m')
    })

    it('keeps the AI analysis filed under either half', async () => {
      for (const [svc, incidentId] of [['xai', xai.id], ['cursor', page.id]]) {
        const { rows } = await render({ xai: [{ ...xai, status: 'monitoring' }], cursor: [page] }, { [svc]: [{ incidentId, summary: 'Root cause text', estimatedRecovery: '1h' }] })
        expect(rows).toHaveLength(1)
        expect(rows[0]).toContain('Root cause text')
        expect(rows[0]).toContain('Estimated recovery: 1h')
      }
    })

    it('an ongoing row never shows the closed half\'s analysis, whichever half that is', async () => {
      const done = { status: 'resolved' as const, resolvedAt: new Date(Date.now() - 10 * 60_000).toISOString(), duration: '2h 50m' }
      const analysis = (incidentId: string, who: string) => [{ incidentId, summary: `${who} summary`, progress: `${who} progress`, estimatedRecovery: `${who} eta` }]
      const both = { xai: analysis(xai.id, 'XAI'), cursor: analysis(page.id, 'CURSOR') }
      const cursorOpen = { xai: [{ ...xai, ...done }], cursor: [page] }
      const xaiOpen = { xai: [xai], cursor: [{ ...page, ...done }] }
      for (const [byMember, open, closed] of [[cursorOpen, 'CURSOR', 'XAI'], [xaiOpen, 'XAI', 'CURSOR']] as const) {
        const { rows: [row] } = await render(byMember, both)
        for (const part of ['summary', 'progress', 'eta']) expect(row).toContain(`${open} ${part}`)
        expect(row).not.toContain(closed)
      }
      for (const [byMember, ai] of [[cursorOpen, { xai: both.xai }], [xaiOpen, { cursor: both.cursor }]] as const) {
        const { rows } = await render(byMember, ai)
        expect(rows).toHaveLength(1)
        expect(rows[0]).not.toContain('AI Analysis')
      }
    })

    it('takes title and timeline from an investigating half over a monitoring one', async () => {
      const { rows } = await render({ xai: [{ ...xai, status: 'monitoring' }], cursor: [{ ...page, title: 'Investigating half' }] })
      expect(rows[0]).toContain('Investigating half')
    })

    it('counts an event once when one half is only beyond the live feed', async () => {
      const done = { status: 'resolved' as const, resolvedAt: at(30), duration: '30m' }
      vi.mocked(fetch).mockResolvedValueOnce(statusResponse([
        { id: 'xai', name: 'SpaceXSI API', status: 'operational', incidentsBeyondFeed: [{ ...xai, ...done }] },
        { id: 'grok', name: 'Grok', status: 'operational' }, { id: 'grokbot', name: 'Grok Bot', status: 'operational' },
        { id: 'cursor', name: 'Grok Build (Cursor)', status: 'operational', incidents: [{ ...page, ...done }] },
      ] as MockService[]))
      expect(await (await handler(makeReq('xai'))).text()).toContain('<span>1 incident across monitored services')
    })

    it('does not list a joined id again as a reference incident', async () => {
      vi.mocked(fetch).mockResolvedValueOnce(statusResponse([
        { id: 'xai', name: 'SpaceXSI API', status: 'operational', incidents: [xai] }, { id: 'grok', name: 'Grok', status: 'operational' },
        { id: 'grokbot', name: 'Grok Bot', status: 'operational', incidents: [page] },
        { id: 'cursor', name: 'Grok Build (Cursor)', status: 'operational', referenceIncidents: [{ ...page, componentNames: ['Dashboard'] }] },
      ] as MockService[]))
      const html = await (await handler(makeReq('xai'))).text()
      expect(html.match(/<li class="incident-row">/g)).toHaveLength(1)
    })

    it('leaves two incidents of one member, and different events, as separate rows', async () => {
      expect((await render({ cursor: [page, { ...page, id: 'ps_2' }] })).rows).toHaveLength(2)
      expect((await render({ xai: [xai], cursor: [{ ...page, crossEventKey: 'xai:other' }] })).rows).toHaveLength(2)
    })
  })

  it('does NOT merge two genuinely different incident ids — each renders its own row', async () => {
    vi.useFakeTimers().setSystemTime(NOW)
    fetchMock = spyFetchAsWorker().mockResolvedValueOnce(statusResponse([
      { id: 'claude', name: 'Claude API', status: 'down', incidents: [
        { id: 'inc-a', title: 'Elevated errors', status: 'investigating', startedAt: '2026-07-26T05:00:00Z', resolvedAt: null, duration: null },
      ] },
      { id: 'claudeai', name: 'claude.ai', status: 'down', incidents: [
        { id: 'inc-b', title: 'Login failures', status: 'investigating', startedAt: '2026-07-26T04:00:00Z', resolvedAt: null, duration: null },
      ] },
      { id: 'claudecode', name: 'Claude Code', status: 'operational' },
    ]))
    const res = await handler(makeReq('claude'))
    const html = await res.text()
    vi.useRealTimers()
    expect((html.match(/class="incident-row"/g) ?? []).length).toBe(2)
  })

  it('#887 — lists each member\'s error reference in its own disclosure (API open), and skips members without one', async () => {
    fetchMock = spyFetchAsWorker().mockResolvedValueOnce(statusResponse([
      { id: 'claude', name: 'Claude API', status: 'degraded' },
      { id: 'claudeai', name: 'claude.ai', status: 'operational' },
      { id: 'claudecode', name: 'Claude Code', status: 'operational' },
    ]))
    const html = await (await handler(makeReq('claude'))).text()
    expect(html).toContain('<h2>Common errors</h2>')
    expect((html.match(/<details class="err-group"/g) ?? []).length).toBe(2)
    expect(html).toContain('<details class="err-group" open><summary>Claude API errors')
    expect(html).toContain('<details class="err-group"><summary>Claude Code errors')
    expect(html).not.toContain('<summary>claude.ai errors')
    expect(html).toContain('.err-item{')
  })

  it('#1596 — shows the provider timeline under an incident row, and nothing for a row without one', async () => {
    vi.useFakeTimers().setSystemTime(NOW)
    fetchMock = spyFetchAsWorker().mockResolvedValueOnce(statusResponse([
      { id: 'claude', name: 'Claude API', status: 'down', incidents: [
        { id: 'inc-a', title: 'Elevated errors', status: 'identified', startedAt: '2026-07-26T05:00:00Z', resolvedAt: null, duration: null, timeline: [
          { stage: 'investigating', text: 'Looking into errors', at: '2026-07-26T05:00:00Z' },
          { stage: 'identified', text: 'Sign-in still affected', at: '2026-07-26T05:30:00Z' },
        ] },
      ] },
      { id: 'claudeai', name: 'claude.ai', status: 'down', incidents: [
        { id: 'inc-b', title: 'Login failures', status: 'investigating', startedAt: '2026-07-26T04:00:00Z', resolvedAt: null, duration: null },
      ] },
      { id: 'claudecode', name: 'Claude Code', status: 'operational' },
    ]))
    const res = await handler(makeReq('claude'))
    const html = await res.text()
    vi.useRealTimers()
    expect((html.match(/class="incident-timeline"/g) ?? []).length).toBe(1)
    expect(html).toContain('Latest update')
    expect(html).toContain('Sign-in still affected')
    expect(html).toContain('Timeline &middot; 2 updates')
    expect(html).toContain('.tl-latest{')
  })

  it('does NOT attach an AI analysis meant for a different, unrelated incident on the same service', async () => {
    vi.useFakeTimers().setSystemTime(NOW)
    fetchMock = spyFetchAsWorker().mockResolvedValueOnce(statusResponse(
      [{ id: 'claude', name: 'Claude API', status: 'down', incidents: [
        { id: 'inc-real', title: 'Elevated errors', status: 'investigating', startedAt: '2026-07-26T05:00:00Z', resolvedAt: null, duration: null },
      ] }],
      { claude: [{ incidentId: 'inc-unrelated', summary: 'Wrong incident', estimatedRecovery: '1h' }] },
    ))
    const res = await handler(makeReq('claude'))
    const html = await res.text()
    vi.useRealTimers()
    expect(html).not.toContain('class="incident-ai">')
    expect(html).not.toContain('Wrong incident')
  })

  // #1164 round-3 review (silent-failure-hunter + code-reviewer, independently) — the analysis for a
  // shared incident can be filed under ANY affected member's key, not necessarily the first one in
  // family.members order. A per-member-scoped lookup during the merge silently dropped it whenever the
  // analysis lived under a later member. Regression test: 'claude' is first in family.members, but the
  // analysis is filed under 'claudeai' only — it must still attach to the merged row.
  it('finds the AI analysis even when filed under a NON-first member of a merged incident', async () => {
    vi.useFakeTimers().setSystemTime(NOW)
    fetchMock = spyFetchAsWorker().mockResolvedValueOnce(statusResponse(
      [
        { id: 'claude', name: 'Claude API', status: 'down', incidents: [
          { id: 'inc-shared', title: 'Elevated errors', status: 'investigating', startedAt: '2026-07-26T05:00:00Z', resolvedAt: null, duration: null },
        ] },
        { id: 'claudeai', name: 'claude.ai', status: 'down', incidents: [
          { id: 'inc-shared', title: 'Elevated errors', status: 'investigating', startedAt: '2026-07-26T05:00:00Z', resolvedAt: null, duration: null },
        ] },
      ],
      // deliberately NOT under 'claude' (family.members[0]) — only under 'claudeai'
      { claudeai: [{ incidentId: 'inc-shared', summary: 'Filed under the second member', estimatedRecovery: '1h' }] },
    ))
    const res = await handler(makeReq('claude'))
    const html = await res.text()
    vi.useRealTimers()
    expect(html).toContain('Filed under the second member')
  })

  it('shows a RESOLVED incident\'s analysis as "Post-Incident Analysis" (no ETA) within the 2h window', async () => {
    vi.useFakeTimers().setSystemTime(NOW)
    fetchMock = spyFetchAsWorker().mockResolvedValueOnce(statusResponse(
      [{ id: 'claude', name: 'Claude API', status: 'operational', incidents: [
        { id: 'inc-recent', title: 'Brief spike', status: 'resolved', startedAt: '2026-07-26T06:00:00Z', resolvedAt: '2026-07-26T06:30:00Z', duration: '30m' },
      ] }],
      { claude: [{ incidentId: 'inc-recent', summary: 'Root cause explained', estimatedRecovery: '30m' }] },
    ))
    const res = await handler(makeReq('claude'))
    const html = await res.text()
    vi.useRealTimers()
    expect(html).toContain('Post-Incident Analysis')
    expect(html).toContain('Root cause explained')
    expect(html).not.toContain('<p class="incident-ai-eta">')
  })

  it('hides a RESOLVED incident\'s analysis once past the 2h window, but still renders the row', async () => {
    vi.useFakeTimers().setSystemTime(NOW)
    fetchMock = spyFetchAsWorker().mockResolvedValueOnce(statusResponse(
      [{ id: 'claude', name: 'Claude API', status: 'operational', incidents: [
        { id: 'inc-old', title: 'Old incident', status: 'resolved', startedAt: '2026-07-24T09:00:00Z', resolvedAt: '2026-07-24T10:30:00Z', duration: '1h 30m' },
      ] }],
      { claude: [{ incidentId: 'inc-old', summary: 'Stale analysis', estimatedRecovery: '15m' }] },
    ))
    const res = await handler(makeReq('claude'))
    const html = await res.text()
    vi.useRealTimers()
    expect(html).toContain('Old incident')
    expect(html).toContain('resolved after 1h 30m')
    expect(html).not.toContain('class="incident-ai">')
    expect(html).not.toContain('Stale analysis')
  })

  it('never shows analysis for a resolved incident with no resolvedAt (fails closed, not open)', async () => {
    vi.useFakeTimers().setSystemTime(NOW)
    fetchMock = spyFetchAsWorker().mockResolvedValueOnce(statusResponse(
      [{ id: 'claude', name: 'Claude API', status: 'operational', incidents: [
        { id: 'inc-no-date', title: 'Unclear resolution time', status: 'resolved', startedAt: '2026-07-26T05:00:00Z', resolvedAt: null, duration: null },
      ] }],
      { claude: [{ incidentId: 'inc-no-date', summary: 'Should never render', estimatedRecovery: '15m' }] },
    ))
    const res = await handler(makeReq('claude'))
    const html = await res.text()
    vi.useRealTimers()
    expect(html).not.toContain('class="incident-ai">')
    expect(html).not.toContain('Should never render')
  })

  it('sorts an ONGOING incident above a more-recently-resolved one, regardless of startedAt', async () => {
    vi.useFakeTimers().setSystemTime(NOW)
    fetchMock = spyFetchAsWorker().mockResolvedValueOnce(statusResponse([
      { id: 'claude', name: 'Claude API', status: 'operational', incidents: [
        { id: 'inc-resolved-recent', title: 'Just resolved', status: 'resolved', startedAt: '2026-07-26T06:00:00Z', resolvedAt: '2026-07-26T06:30:00Z', duration: '30m' },
      ] },
      { id: 'claudecode', name: 'Claude Code', status: 'degraded', incidents: [
        { id: 'inc-ongoing-old', title: 'Still ongoing', status: 'monitoring', startedAt: '2026-07-20T00:00:00Z', resolvedAt: null, duration: null },
      ] },
    ]))
    const res = await handler(makeReq('claude'))
    const html = await res.text()
    vi.useRealTimers()
    expect(html.indexOf('Still ongoing')).toBeLessThan(html.indexOf('Just resolved'))
  })

  // #1164 round-3 review (silent-failure-hunter) — `new Date(inc.startedAt).getTime()` is NaN for a
  // missing/malformed date, and the old bare `NaN < cutoff` comparison is always false, so a garbage
  // date used to fail OPEN (never filtered, kept in the list forever) instead of failing safe.
  it('excludes an incident with a malformed/missing startedAt instead of keeping it forever', async () => {
    vi.useFakeTimers().setSystemTime(NOW)
    fetchMock = spyFetchAsWorker().mockResolvedValueOnce(statusResponse([
      { id: 'claude', name: 'Claude API', status: 'operational', incidents: [
        { id: 'inc-bad-date', title: 'Should be dropped', status: 'resolved', startedAt: 'not-a-date', resolvedAt: null, duration: null },
      ] },
      { id: 'claudeai', name: 'claude.ai', status: 'operational' },
      { id: 'claudecode', name: 'Claude Code', status: 'operational' },
    ]))
    const res = await handler(makeReq('claude'))
    const html = await res.text()
    vi.useRealTimers()
    expect(html).not.toContain('Should be dropped')
    expect(html).toContain('No incidents reported for any Anthropic (Claude) service')
  })

  it('recommends a healthy sibling family inside an ongoing incident\'s AI card', async () => {
    vi.useFakeTimers().setSystemTime(NOW)
    fetchMock = spyFetchAsWorker().mockResolvedValueOnce(statusResponse(
      [
        { id: 'claude', name: 'Claude API', status: 'down', incidents: [
          { id: 'inc-x', title: 'Elevated errors', status: 'investigating', startedAt: '2026-07-26T05:00:00Z', resolvedAt: null, duration: null },
        ] },
        { id: 'openai', name: 'OpenAI API', status: 'operational' },
        { id: 'chatgpt', name: 'ChatGPT', status: 'operational' },
        { id: 'codex', name: 'Codex', status: 'operational' },
      ],
      { claude: [{ incidentId: 'inc-x', summary: 'Explains the outage', estimatedRecovery: '1h' }] },
    ))
    const res = await handler(makeReq('claude'))
    const html = await res.text()
    vi.useRealTimers()
    expect(html).toContain('incident-ai-alt')
    expect(html).toContain('🔄 Alternative')
    expect(html).toContain('href="/is-openai-down"')
  })

  it('does NOT recommend a sibling family that is itself degraded/down', async () => {
    vi.useFakeTimers().setSystemTime(NOW)
    fetchMock = spyFetchAsWorker().mockResolvedValueOnce(statusResponse(
      [
        { id: 'claude', name: 'Claude API', status: 'down', incidents: [
          { id: 'inc-x', title: 'Elevated errors', status: 'investigating', startedAt: '2026-07-26T05:00:00Z', resolvedAt: null, duration: null },
        ] },
        { id: 'openai', name: 'OpenAI API', status: 'operational' },
        { id: 'chatgpt', name: 'ChatGPT', status: 'down' },
        { id: 'codex', name: 'Codex', status: 'operational' },
      ],
      { claude: [{ incidentId: 'inc-x', summary: 'Explains the outage', estimatedRecovery: '1h' }] },
    ))
    const res = await handler(makeReq('claude'))
    const html = await res.text()
    vi.useRealTimers()
    expect(html).not.toContain('🔄 Alternative')
  })

  it('does NOT recommend an alternative on a RESOLVED incident\'s card, even with a healthy sibling', async () => {
    vi.useFakeTimers().setSystemTime(NOW)
    fetchMock = spyFetchAsWorker().mockResolvedValueOnce(statusResponse(
      [
        { id: 'claude', name: 'Claude API', status: 'operational', incidents: [
          { id: 'inc-resolved', title: 'Brief spike', status: 'resolved', startedAt: '2026-07-26T06:00:00Z', resolvedAt: '2026-07-26T06:30:00Z', duration: '30m' },
        ] },
        { id: 'openai', name: 'OpenAI API', status: 'operational' },
        { id: 'chatgpt', name: 'ChatGPT', status: 'operational' },
        { id: 'codex', name: 'Codex', status: 'operational' },
      ],
      { claude: [{ incidentId: 'inc-resolved', summary: 'Root cause explained', estimatedRecovery: '30m' }] },
    ))
    const res = await handler(makeReq('claude'))
    const html = await res.text()
    vi.useRealTimers()
    expect(html).toContain('Post-Incident Analysis')
    expect(html).not.toContain('🔄 Alternative')
  })

  it('shows "No incidents reported" (not an empty section) when the family has none in the window', async () => {
    fetchMock = spyFetchAsWorker().mockResolvedValueOnce(statusResponse([
      { id: 'claude', name: 'Claude API', status: 'operational' },
      { id: 'claudeai', name: 'claude.ai', status: 'operational' },
      { id: 'claudecode', name: 'Claude Code', status: 'operational' },
    ]))
    const res = await handler(makeReq('claude'))
    const html = await res.text()
    expect(html).toContain('No incidents reported for any Anthropic (Claude) service')
  })
})

describe('outage-audience beacon (#842-B / #1193)', () => {
  let fetchMock: ReturnType<typeof vi.spyOn>
  afterEach(() => {
    fetchMock?.mockRestore()
  })

  // The operator Reddit block hands out THIS page's URL for a family-wide incident, so a group page
  // that posts no pageview leaves every visitor arriving on a family link uncounted. That every
  // member id is valid is pinned in api/_is-down/__tests__/family-groups.test.ts.
  it('posts a pageview naming a family member, flagged inactive when all are healthy', async () => {
    fetchMock = spyFetchAsWorker().mockResolvedValueOnce(statusResponse([
      { id: 'claude', name: 'Claude API', status: 'operational' },
      { id: 'claudeai', name: 'claude.ai', status: 'operational' },
      { id: 'claudecode', name: 'Claude Code', status: 'operational' },
    ]))
    const html = await (await handler(makeReq('claude'))).text()
    expect(html).toContain('/api/pageview')
    expect(html).toContain('svc: "claude"')
    expect(html).toContain('active: false')
    // #1280 — and it must say it is the GROUP. `svc: "claude"` above is a member id, not this page's
    // identity: the per-service page at /is-claude-api-down posts the very same id. The surface is the
    // only thing separating them, so asserting the id without it would pin a value that means two
    // different screens.
    expect(html).toContain('surface: "group"')
    expect(html).not.toContain('surface: "service"')
  })

  it('flags the view active AND names the member that is actually down', async () => {
    // The flag separates outage-moment reach from ambient traffic, and worst-of is what the rest of
    // the page headlines with — a beacon reading only the first member would call a claude.ai-only
    // outage quiet. The svc must move with it: recordOutageView stores (source, active-flag, svcId)
    // as one row, so an active flag paired with a member that was operational at render time asserts
    // an outage view of a service that had no outage. That row is permanent and unbackfillable.
    fetchMock = spyFetchAsWorker().mockResolvedValueOnce(statusResponse([
      { id: 'claude', name: 'Claude API', status: 'operational' },
      { id: 'claudeai', name: 'claude.ai', status: 'down' },
      { id: 'claudecode', name: 'Claude Code', status: 'operational' },
    ]))
    const html = await (await handler(makeReq('claude'))).text()
    expect(html).toContain('active: true')
    expect(html).toContain('svc: "claudeai"')
    expect(html).not.toContain('svc: "claude"')
  })

  it('attributes to the worst-of member, not merely to any non-operational one', async () => {
    // down outranks degraded (STATUS_RANK), and the headline says "Down" — so the row must name the
    // down member. Naming the degraded one would pair a `down` headline with a service that was only
    // degraded.
    fetchMock = spyFetchAsWorker().mockResolvedValueOnce(statusResponse([
      { id: 'claude', name: 'Claude API', status: 'degraded' },
      { id: 'claudeai', name: 'claude.ai', status: 'operational' },
      { id: 'claudecode', name: 'Claude Code', status: 'down' },
    ]))
    const html = await (await handler(makeReq('claude'))).text()
    expect(html).toContain('active: true')
    expect(html).toContain('svc: "claudecode"')
  })

  it('survives the CSP hash pass — the beacon script is not stripped or unhashed', async () => {
    // The page hashes its own inline scripts; an added script that never made it into the policy
    // would render but be blocked in a browser, which no HTML assertion above would notice.
    fetchMock = spyFetchAsWorker().mockResolvedValueOnce(statusResponse([
      { id: 'claude', name: 'Claude API', status: 'operational' },
      { id: 'claudeai', name: 'claude.ai', status: 'operational' },
      { id: 'claudecode', name: 'Claude Code', status: 'operational' },
    ]))
    const res = await handler(makeReq('claude'))
    const html = await res.text()
    const csp = res.headers.get('content-security-policy') ?? ''
    const inlineScripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1])
    const beaconScript = inlineScripts.find((s) => s.includes('/api/pageview'))
    expect(beaconScript, 'no inline script carries the beacon').toBeTruthy()
    // #1243 — the executed harnesses below each parse their own slice; this covers the beacon region and
    // the text between slices. An unbalanced `})` anywhere in the block used to render fine, hash fine,
    // and ship a page whose copy handler, GA4 hook and audience beacon were all dead. `new Function`
    // parses without running, so no beacon fires.
    expect(() => new Function(beaconScript!), 'the page inline script does not parse').not.toThrow()
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(beaconScript!))
    const b64 = btoa(String.fromCharCode(...new Uint8Array(digest)))
    expect(csp, 'the beacon script is not hashed into the page CSP').toContain(`sha256-${b64}`)
  })
})

// #1243 — the page's PUBLIC share bar shared the BARE canonical (URL interpolated into the tweet text,
// no `?e=`/`&i=` pin, no UTM), so X — which keys its unfurl cache on `og:url` — re-served the card it
// crawled while the family was operational. #1194 above fixed this file's pin-CONSUMING side and the
// operator draft, but not the bar, so the page parsed a pin it never produced. Reproduced live
// 2026-08-19 during Anthropic incident `q7txxvbsftgq`. These cases pin the EMITTING side.
describe('is-down-group.ts — public share bar carries the OG pin + UTM (#1243)', () => {
  let fetchMock: ReturnType<typeof vi.spyOn>
  afterEach(() => { fetchMock?.mockRestore() })

  const ongoing: MockIncident = {
    id: 'q7txxvbsftgq', title: 'Degraded performance for multiple models',
    status: 'investigating', startedAt: new Date(Date.now() - 3_600_000).toISOString(), duration: null,
  }

  function degradedFamily(incidents: MockIncident[] = [ongoing]) {
    return statusResponse([
      { id: 'claude', name: 'Claude API', status: 'degraded', incidents },
      { id: 'claudeai', name: 'claude.ai', status: 'degraded', incidents },
      { id: 'claudecode', name: 'Claude Code', status: 'operational' },
    ])
  }

  it('X share URL carries the status pin, the x UTM and the active incident token', async () => {
    fetchMock = spyFetchAsWorker().mockResolvedValueOnce(degradedFamily())
    const html = await (await handler(makeReq('claude'))).text()
    const shared = 'https://ai-watch.dev/is-claude-down?e=degraded'
      + '&utm_source=x&utm_medium=social&utm_campaign=outage&i=q7txxvbsftgq'
    expect(html).toContain(`&amp;url=${encodeURIComponent(shared)}"`)
  })

  it('does NOT share the bare canonical during an outage — the defect this pins', async () => {
    fetchMock = spyFetchAsWorker().mockResolvedValueOnce(degradedFamily())
    const html = await (await handler(makeReq('claude'))).text()
    // The old bar interpolated the unpinned URL into the tweet TEXT, where it renders as the shared
    // link. Both `text=` and `url=` are encodeURIComponent'd, so match that form.
    expect(html).not.toContain(encodeURIComponent('Live status → https://ai-watch.dev/is-claude-down'))
    expect(html).not.toContain(`&amp;url=${encodeURIComponent('https://ai-watch.dev/is-claude-down')}"`)
  })

  it('copy-link shares the same pin under its own UTM (copy-link/share), not the bare URL', async () => {
    fetchMock = spyFetchAsWorker().mockResolvedValueOnce(degradedFamily())
    const html = await (await handler(makeReq('claude'))).text()
    expect(html).toContain('data-url="https://ai-watch.dev/is-claude-down?e=degraded'
      + '&amp;utm_source=copy-link&amp;utm_medium=share&amp;utm_campaign=outage&amp;i=q7txxvbsftgq"')
    expect(html).not.toContain('data-url="https://ai-watch.dev/is-claude-down"')
  })

  it('pins to the WORST-OF status, so one member down outranks another merely degraded', async () => {
    fetchMock = spyFetchAsWorker().mockResolvedValueOnce(statusResponse([
      { id: 'claude', name: 'Claude API', status: 'degraded', incidents: [ongoing] },
      { id: 'claudeai', name: 'claude.ai', status: 'down', incidents: [ongoing] },
      { id: 'claudecode', name: 'Claude Code', status: 'operational' },
    ]))
    const html = await (await handler(makeReq('claude'))).text()
    expect(html).toContain(encodeURIComponent('https://ai-watch.dev/is-claude-down?e=down'))
  })

  it('uses the ONGOING incident as the token, not a more-recently-resolved one', async () => {
    const resolvedLater: MockIncident = {
      id: 'resolved-newer', title: 'Elevated errors', status: 'resolved',
      startedAt: new Date(Date.now() - 1_800_000).toISOString(),
      resolvedAt: new Date(Date.now() - 600_000).toISOString(), duration: '20m',
    }
    fetchMock = spyFetchAsWorker().mockResolvedValueOnce(degradedFamily([resolvedLater, ongoing]))
    const html = await (await handler(makeReq('claude'))).text()
    expect(html).toContain(encodeURIComponent('&i=q7txxvbsftgq'))
    expect(html).not.toContain(encodeURIComponent('&i=resolved-newer'))
  })

  // The case above passes on `incidents[0]` alone, because the display sort already ranks ongoing
  // first — it pins the ORDER, not the predicate. This one varies the real input: a still-degraded
  // headline with nothing but resolved incidents. Picking one would hand a NEW outage the OLD
  // incident's card identity, which is the #804 collision inverted.
  it('emits NO &i= when every incident is resolved, even under a still-degraded headline', async () => {
    const resolvedOnly: MockIncident = {
      id: 'old-resolved-1', title: 'Elevated errors', status: 'resolved',
      startedAt: new Date(Date.now() - 7_200_000).toISOString(),
      resolvedAt: new Date(Date.now() - 3_600_000).toISOString(), duration: '1h',
    }
    fetchMock = spyFetchAsWorker().mockResolvedValueOnce(degradedFamily([resolvedOnly]))
    const html = await (await handler(makeReq('claude'))).text()
    expect(html).toContain(encodeURIComponent('https://ai-watch.dev/is-claude-down?e=degraded'))
    expect(html).not.toContain(encodeURIComponent('&i='))
  })

  it('still emits &i= for an ongoing incident older than the 7-day display window', async () => {
    const ancient: MockIncident = {
      id: 'long-running', title: 'Sustained degradation', status: 'monitoring',
      startedAt: new Date(Date.now() - 12 * 86_400_000).toISOString(), duration: null,
    }
    fetchMock = spyFetchAsWorker().mockResolvedValueOnce(degradedFamily([ancient]))
    const html = await (await handler(makeReq('claude'))).text()
    expect(html).toContain(encodeURIComponent('&i=long-running'))
    // #2193 — an open incident is listed whatever its start date, as on the single-service page.
    expect(html).toContain('Sustained degradation')
  })

  // The INBOUND `?e=`/`?i=` a visitor arrived on pins THIS page's card; it must never leak into the
  // URL the page hands out, or a recovered outage's card re-propagates through every fresh share.
  it('ignores the inbound ?e=/&i= pin when building the outbound share URL', async () => {
    fetchMock = spyFetchAsWorker().mockResolvedValueOnce(statusResponse([
      { id: 'claude', name: 'Claude API', status: 'operational' },
      { id: 'claudeai', name: 'claude.ai', status: 'operational' },
      { id: 'claudecode', name: 'Claude Code', status: 'operational' },
    ]))
    const html = await (await handler(makeReq('claude', { e: 'down', i: 'stale-incident' }))).text()
    expect(html).toContain(`&amp;url=${encodeURIComponent('https://ai-watch.dev/is-claude-down')}"`)
    expect(html).not.toContain(encodeURIComponent('?e=down&utm_source=x'))
    expect(html).not.toContain(encodeURIComponent('&i=stale-incident'))
  })

  it('an operational family still shares the plain canonical — no pin, no UTM', async () => {
    fetchMock = spyFetchAsWorker().mockResolvedValueOnce(statusResponse([
      { id: 'claude', name: 'Claude API', status: 'operational' },
      { id: 'claudeai', name: 'claude.ai', status: 'operational' },
      { id: 'claudecode', name: 'Claude Code', status: 'operational' },
    ]))
    const html = await (await handler(makeReq('claude'))).text()
    // Anchored on the attribute's closing quote: the ENCODED bare URL is a prefix of the encoded
    // pinned one (`…is-claude-down` vs `…is-claude-down%3Fe%3D…`), so an unanchored `toContain` would
    // pass on a pinned URL too and this case would assert nothing.
    expect(html).toContain(`&amp;url=${encodeURIComponent('https://ai-watch.dev/is-claude-down')}"`)
    expect(html).toContain('data-url="https://ai-watch.dev/is-claude-down"')
    expect(html).not.toContain('utm_source=x')
  })

  it('an UNREADABLE family (unknown) also shares the plain canonical — unknown is not an outage pin', async () => {
    fetchMock = spyFetchAsWorker().mockResolvedValueOnce(statusResponse([
      { id: 'claude', name: 'Claude API', status: 'unknown' },
      { id: 'claudeai', name: 'claude.ai', status: 'operational' },
      { id: 'claudecode', name: 'Claude Code', status: 'operational' },
    ]))
    const html = await (await handler(makeReq('claude'))).text()
    expect(html).toContain(`&amp;url=${encodeURIComponent('https://ai-watch.dev/is-claude-down')}"`)
    expect(html).toContain('data-url="https://ai-watch.dev/is-claude-down"')
    // No pin of ANY value — not merely no `e=unknown`. `buildShareUrl` early-returns the canonical for
    // any status other than `down`/`degraded`, rather than inventing an outage hint.
    expect(html).not.toContain(encodeURIComponent('?e='))
    expect(html).not.toContain('utm_campaign=outage')
  })
})

// #1243 — the Copy-link button was broken in two independent ways, both reported from the live page
// on 2026-08-19: it copied only the URL (the individual pages copy a MESSAGE via `data-text`), and it
// never showed its '✓ Copied' confirmation because the handler read `e.currentTarget` inside the async
// clipboard callback, where the DOM has already reset it to null.
describe('is-down-group.ts — Copy link parity with the individual pages (#1243)', () => {
  let fetchMock: ReturnType<typeof vi.spyOn>
  afterEach(() => { fetchMock?.mockRestore() })

  const ongoing = {
    id: 'q7txxvbsftgq', title: 'Degraded performance for multiple models',
    status: 'investigating' as const, startedAt: new Date(Date.now() - 3_600_000).toISOString(), duration: null,
  }

  function degraded() {
    return statusResponse([
      { id: 'claude', name: 'Claude API', status: 'degraded', incidents: [ongoing] },
      { id: 'claudeai', name: 'claude.ai', status: 'degraded', incidents: [ongoing] },
      { id: 'claudecode', name: 'Claude Code', status: 'operational' },
    ])
  }

  it('copies a MESSAGE (data-text), not just the URL', async () => {
    fetchMock = spyFetchAsWorker().mockResolvedValueOnce(degraded())
    const html = await (await handler(makeReq('claude'))).text()
    expect(html).toContain('data-text="🟡 Is Anthropic (Claude) down? Degraded Performance. Live status →\n'
      + 'https://ai-watch.dev/is-claude-down?e=degraded'
      + '&amp;utm_source=copy-link&amp;utm_medium=share&amp;utm_campaign=outage&amp;i=q7txxvbsftgq"')
  })

  it('keeps data-url as the fallback the handler reads when data-text is absent', async () => {
    fetchMock = spyFetchAsWorker().mockResolvedValueOnce(degraded())
    const html = await (await handler(makeReq('claude'))).text()
    expect(html).toContain('data-url="https://ai-watch.dev/is-claude-down?e=degraded')
  })

  it('tags the X link for GA4 so the delegated listener has something to forward', async () => {
    fetchMock = spyFetchAsWorker().mockResolvedValueOnce(degraded())
    const html = await (await handler(makeReq('claude'))).text()
    expect(html).toContain('data-ga="share" data-ga-method="x" data-ga-item="Anthropic (Claude)"')
  })

  // The copy button must NOT carry data-ga: the delegated listener fires on click while the handler
  // fires on successful copy, so one copy would emit two `share` events — and the click-side one would
  // count a copy that failed.
  it('does not double-count copy: the copy button carries no data-ga', async () => {
    fetchMock = spyFetchAsWorker().mockResolvedValueOnce(degraded())
    const html = await (await handler(makeReq('claude'))).text()
    expect(html).not.toMatch(/data-action="copy-link"[^>]*data-ga=/)
    expect(html).not.toMatch(/data-ga=[^>]*data-action="copy-link"/)
  })
})

// #1243 — the cases above are all assertions about RENDERED TEXT, and every one of them was
// green while the Copy button was broken in a way a user hits on the second click. So the handler gets
// executed here instead: `vitest.config.js` already runs `api/**` under happy-dom, and slicing the
// handler out of the page script runs it without the audience beacon (a separate statement region of
// the same block) ever firing.
describe('is-down-group.ts — Copy link handler, executed (#1243)', () => {
  let fetchMock: ReturnType<typeof vi.spyOn>
  // Teardown belongs here, not at the end of each test body: an assertion that fails mid-test would
  // otherwise leak a throwing `gtag`, a spy `prompt` and a stubbed `clipboard` into the next case.
  const realClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard')
  afterEach(() => {
    fetchMock?.mockRestore()
    vi.useRealTimers()
    vi.unstubAllGlobals()
    if (realClipboard) Object.defineProperty(navigator, 'clipboard', realClipboard)
    else delete (navigator as { clipboard?: unknown }).clipboard
    document.body.innerHTML = ''
  })

  const ongoing = {
    id: 'q7txxvbsftgq', title: 'Degraded performance for multiple models',
    status: 'investigating' as const, startedAt: new Date(Date.now() - 3_600_000).toISOString(), duration: null,
  }

  /** Render the page, mount its share bar, and run ONLY the copy-link handler against it.
   *  `clipboard` shapes: a function → a working clipboard; `{}` → the API present but `writeText`
   *  missing (non-secure context); `null` → no clipboard object at all. */
  async function mountCopyHandler(clipboard: ((t: string) => Promise<void>) | Record<string, never> | null) {
    const writeText = typeof clipboard === 'function' ? clipboard : undefined
    fetchMock = spyFetchAsWorker().mockResolvedValueOnce(statusResponse([
      { id: 'claude', name: 'Claude API', status: 'degraded', incidents: [ongoing] },
      { id: 'claudeai', name: 'claude.ai', status: 'degraded', incidents: [ongoing] },
      { id: 'claudecode', name: 'Claude Code', status: 'operational' },
    ]))
    const html = await (await handler(makeReq('claude'))).text()
    const shareRow = html.match(/<div class="share-row">[\s\S]*?<\/div>/)
    const script = html.match(/var copyBtn = document\.querySelector[\s\S]*?\n\}\)\n/)
    expect(shareRow, 'share bar markup not found — the harness selector needs updating').toBeTruthy()
    expect(script, 'copy handler not found — the harness selector needs updating').toBeTruthy()
    // The slice is non-greedy, so a new `})`-terminated statement inserted between the declarations and
    // the click listener would cut it short — and the cases below would then fail with product-shaped
    // messages instead of naming the harness. Assert the slice reached the clipboard call.
    expect(script![0], 'the slice is not the whole handler').toContain('navigator.clipboard.writeText(text).then(')
    document.body.innerHTML = shareRow![0]
    const value = writeText ? { writeText } : clipboard === null ? undefined : clipboard
    Object.defineProperty(navigator, 'clipboard', { value, configurable: true })
    new Function(script![0])()
    return document.querySelector('[data-action="copy-link"]') as HTMLButtonElement
  }

  it('puts the MESSAGE on the clipboard and confirms, then restores the label', async () => {
    vi.useFakeTimers()
    const written: string[] = []
    const btn = await mountCopyHandler((t) => { written.push(t); return Promise.resolve() })
    const original = btn.textContent

    btn.click()
    await vi.advanceTimersByTimeAsync(0)
    expect(written).toHaveLength(1)
    expect(written[0]).toContain('Is Anthropic (Claude) down? Degraded Performance')
    expect(written[0]).toContain('?e=degraded')
    expect(written[0]).toContain('&i=q7txxvbsftgq')
    expect(btn.textContent).toBe('✓ Copied')

    await vi.advanceTimersByTimeAsync(2000)
    expect(btn.textContent).toBe(original)
  })

  // The regression the rendered-text assertions could not see: re-reading the label per click made
  // the second click capture the CONFIRMATION as the "original", sticking the button on it forever.
  it('a DOUBLE click inside the restore window still returns to the original label', async () => {
    vi.useFakeTimers()
    const btn = await mountCopyHandler(() => Promise.resolve())
    const original = btn.textContent

    btn.click()
    await vi.advanceTimersByTimeAsync(1000)
    btn.click()
    await vi.advanceTimersByTimeAsync(0)
    expect(btn.textContent).toBe('✓ Copied')

    // The FIRST click's timer must not restore the label under the second click: without the
    // clearTimeout the confirmation would vanish here, 1s into the second click's own window.
    await vi.advanceTimersByTimeAsync(1100)
    expect(btn.textContent).toBe('✓ Copied')

    await vi.advanceTimersByTimeAsync(1000)
    expect(btn.textContent).toBe(original)
  })

  it('shows a failure state on the button when the clipboard rejects — not just a prompt', async () => {
    vi.useFakeTimers()
    const prompt = vi.fn()
    vi.stubGlobal('prompt', prompt)
    const btn = await mountCopyHandler(() => Promise.reject(new Error('denied')))

    btn.click()
    await vi.advanceTimersByTimeAsync(0)
    expect(btn.textContent).toBe('⚠ Copy failed')
    expect(prompt).toHaveBeenCalledOnce()
  })

  // Pins the OUTCOME, not either mechanism: the try/catch around the analytics call and the
  // two-callback .then(done, fail) each guarantee it alone, so no test can separate them.
  it('a successful copy is never reported as a failure, even if the analytics call throws', async () => {
    vi.useFakeTimers()
    const prompt = vi.fn()
    vi.stubGlobal('prompt', prompt)
    vi.stubGlobal('gtag', () => { throw new Error('gtag blew up') })
    const btn = await mountCopyHandler(() => Promise.resolve())

    btn.click()
    await vi.advanceTimersByTimeAsync(0)
    expect(btn.textContent).toBe('✓ Copied')
    expect(prompt).not.toHaveBeenCalled()
  })

  it('fires exactly one share event, with the family as item_id', async () => {
    vi.useFakeTimers()
    const gtag = vi.fn()
    vi.stubGlobal('gtag', gtag)
    const btn = await mountCopyHandler(() => Promise.resolve())

    btn.click()
    await vi.advanceTimersByTimeAsync(0)
    expect(gtag).toHaveBeenCalledOnce()
    // Exact object, not objectContaining: `content_type` is the param this diff adds to the `share`
    // row in ga4-events.md on the rationale that the event keeps ONE shape across surfaces, so leaving
    // it free to drift would unpin the very claim the doc makes.
    expect(gtag).toHaveBeenCalledWith('event', 'share', {
      method: 'copy', content_type: 'is_x_down', item_id: 'Anthropic (Claude)',
    })
  })

  it('falls back to a prompt when the browser has no clipboard API at all', async () => {
    vi.useFakeTimers()
    const prompt = vi.fn()
    vi.stubGlobal('prompt', prompt)
    const btn = await mountCopyHandler(null)

    btn.click()
    await vi.advanceTimersByTimeAsync(0)
    expect(prompt).toHaveBeenCalledOnce()
    expect(btn.textContent).toBe('⚠ Copy failed')
  })

  // The guard checks the METHOD, not just the namespace — a non-secure context exposes `clipboard`
  // without `writeText`, and only the whole-object-missing case above was exercised.
  it('falls back when clipboard exists but writeText does not', async () => {
    vi.useFakeTimers()
    const prompt = vi.fn()
    vi.stubGlobal('prompt', prompt)
    const btn = await mountCopyHandler({})

    btn.click()
    await vi.advanceTimersByTimeAsync(0)
    expect(prompt).toHaveBeenCalledOnce()
    expect(btn.textContent).toBe('⚠ Copy failed')
  })

  // Both attributes are always rendered today, so this is a floor, not a live path: without it a
  // server-render bug would copy the literal string "undefined" AND count it as a successful share.
  it('refuses to copy — and does not report a share — when the button carries no URL', async () => {
    vi.useFakeTimers()
    const gtag = vi.fn()
    vi.stubGlobal('gtag', gtag)
    const written: string[] = []
    const btn = await mountCopyHandler((t) => { written.push(t); return Promise.resolve() })
    btn.removeAttribute('data-text')
    btn.removeAttribute('data-url')

    btn.click()
    await vi.advanceTimersByTimeAsync(0)
    expect(written).toHaveLength(0)
    expect(gtag).not.toHaveBeenCalled()
    expect(btn.textContent).toBe('⚠ Nothing to copy')
  })
})

// #1243 round 2 — the delegated [data-ga] listener was asserted as SOURCE TEXT, which turned out to be
// inverted: disabling it (`closest('[data-ga-DISABLED]')`) left every assertion green while every GA4
// event on the page silently stopped firing, and merely reordering two assignments went red. Executed
// instead, with the same slice-and-run harness as the copy handler above.
describe('is-down-group.ts — delegated [data-ga] listener, executed (#1243)', () => {
  let fetchMock: ReturnType<typeof vi.spyOn>
  // This listener binds to `document`, so clearing document.body does not remove it — without this the
  // next mount would leave two live listeners and "one click fires once" could not be asserted at all.
  let mounted: EventListener | null = null
  afterEach(() => {
    fetchMock?.mockRestore()
    vi.unstubAllGlobals()
    if (mounted) document.removeEventListener('click', mounted)
    mounted = null
    document.body.innerHTML = ''
  })

  async function mountListener() {
    fetchMock = spyFetchAsWorker().mockResolvedValueOnce(statusResponse([
      { id: 'claude', name: 'Claude API', status: 'degraded' },
      { id: 'claudeai', name: 'claude.ai', status: 'degraded' },
      { id: 'claudecode', name: 'Claude Code', status: 'operational' },
    ]))
    const html = await (await handler(makeReq('claude'))).text()
    const shareRow = html.match(/<div class="share-row">[\s\S]*?<\/div>/)
    const alertCta = html.match(/<p class="cta-alt"><a [\s\S]*?<\/p>/)
    const installLink = html.match(/<a id="alert-slack-install"[\s\S]*?<\/a>/)
    const monthly = html.match(/<section class="monthly-report"[\s\S]*?<\/section>/)
    const listener = html.match(/document\.addEventListener\('click', function\(e\)\{[\s\S]*?\n\}\)\n/)
    expect(shareRow, 'share bar markup not found — the harness selector needs updating').toBeTruthy()
    expect(alertCta, 'alerts CTA markup not found — the harness selector needs updating').toBeTruthy()
    expect(installLink, 'Add to Slack link not found — the harness selector needs updating').toBeTruthy()
    expect(listener, 'delegated listener not found — the harness selector needs updating').toBeTruthy()
    expect(listener![0], 'the slice is not the whole listener').toContain("gtag('event', g.dataset.ga, p)")
    expect(monthly, 'monthly reports markup not found — the harness selector needs updating').toBeTruthy()
    document.body.innerHTML = shareRow![0] + alertCta![0] + installLink![0] + monthly![0]
    // Capture the registered handler so afterEach can unbind it; `new Function` gives us no reference.
    const realAdd = document.addEventListener.bind(document)
    const spy = vi.spyOn(document, 'addEventListener').mockImplementation((type, fn, opts) => {
      if (type === 'click') mounted = fn as EventListener
      realAdd(type, fn as EventListener, opts)
    })
    new Function(listener![0])()
    spy.mockRestore()
    expect(mounted, 'the sliced listener did not register on document').toBeTruthy()
  }

  it('forwards the X link\'s method/content_type/item_id when clicked', async () => {
    const gtag = vi.fn()
    vi.stubGlobal('gtag', gtag)
    await mountListener()

    ;(document.querySelector('.share-x') as HTMLAnchorElement).click()
    expect(gtag).toHaveBeenCalledOnce()
    expect(gtag).toHaveBeenCalledWith('event', 'share', {
      method: 'x', content_type: 'is_x_down', item_id: 'Anthropic (Claude)',
    })
  })

  // `location` is the only param mapping that predates #1243, and it is what every non-share CTA on the
  // page reports through — the alerts CTA here, and the extension-install strip when that URL is set.
  it('forwards a non-share CTA\'s location', async () => {
    const gtag = vi.fn()
    vi.stubGlobal('gtag', gtag)
    await mountListener()

    ;(document.querySelector('[data-ga="click_cta_alerts"]') as HTMLAnchorElement).click()
    expect(gtag).toHaveBeenCalledWith('event', 'click_cta_alerts', { location: 'is_down_group_page', source: 'status_banner_secondary' })
  })

  it('forwards the Add to Slack link\'s location and service (#1581)', async () => {
    const gtag = vi.fn()
    vi.stubGlobal('gtag', gtag)
    await mountListener()

    const link = document.querySelector('#alert-slack-install') as HTMLAnchorElement
    link.addEventListener('click', (e) => e.preventDefault())
    link.click()
    expect(gtag).toHaveBeenCalledWith('event', 'click_add_to_slack', { location: 'is_down_group_page', service_id: 'claude' })
  })

  it('forwards the monthly reports link\'s source', async () => {
    const gtag = vi.fn()
    vi.stubGlobal('gtag', gtag)
    await mountListener()

    ;(document.querySelector('.monthly-report a[data-ga="click_reports"]') as HTMLAnchorElement).click()
    expect(gtag).toHaveBeenCalledWith('event', 'click_reports', { location: 'is_down_group_page', source: 'family_summary' })
  })

  it('forwards the NEW badge flag of the monthly reports link (#2224)', async () => {
    const gtag = vi.fn()
    vi.stubGlobal('gtag', gtag)
    await mountListener()

    const link = document.querySelector('.monthly-report a[data-ga="click_reports"]') as HTMLAnchorElement
    link.dataset.gaBadge = 'new'
    link.click()
    expect(gtag).toHaveBeenCalledWith('event', 'click_reports', { location: 'is_down_group_page', source: 'family_summary', badge: 'new' })
  })

  it('stays silent on the copy button, which reports from its own success path', async () => {
    const gtag = vi.fn()
    vi.stubGlobal('gtag', gtag)
    await mountListener()

    ;(document.querySelector('[data-action="copy-link"]') as HTMLButtonElement).click()
    expect(gtag).not.toHaveBeenCalled()
  })
})

// #1243 round 2 — the token half of the share URL, executed against the render. Two agents reproduced
// the same defect here independently: picking the FIRST unresolved incident in member-declaration order
// hands the card identity to the ordinary `monitoring` tail of an older incident on an
// earlier-declared member (worker/src/services.ts keeps those on purpose), so two successive outages
// under one tail emit the same `&i=` — the #804 collision the token exists to prevent.
describe('is-down-group.ts — which incident becomes the card identity (#1243)', () => {
  let fetchMock: ReturnType<typeof vi.spyOn>
  afterEach(() => { fetchMock?.mockRestore() })

  const iso = (msAgo: number) => new Date(Date.now() - msAgo).toISOString()

  it('picks the NEWEST unresolved incident, not the first member that has one', async () => {
    fetchMock = spyFetchAsWorker().mockResolvedValueOnce(statusResponse([
      // openai is declared first in FAMILY_GROUPS and carries a `monitoring` tail…
      { id: 'openai', name: 'OpenAI API', status: 'operational', incidents: [
        { id: 'monitoring-tail', title: 'Elevated errors', status: 'monitoring', startedAt: iso(3 * 3_600_000), duration: null },
      ] },
      // …while the live outage the page is actually about is on codex.
      { id: 'codex', name: 'Codex', status: 'down', incidents: [
        { id: 'fresh-outage', title: 'API errors', status: 'investigating', startedAt: iso(10 * 60_000), duration: null },
      ] },
      { id: 'chatgpt', name: 'ChatGPT', status: 'operational' },
    ]))
    const html = await (await handler(makeReq('openai'))).text()
    expect(html).toContain(encodeURIComponent('&i=fresh-outage'))
    expect(html).not.toContain(encodeURIComponent('&i=monitoring-tail'))
  })

  it('an unparseable startedAt never wins the rank', async () => {
    fetchMock = spyFetchAsWorker().mockResolvedValueOnce(statusResponse([
      { id: 'claude', name: 'Claude API', status: 'degraded', incidents: [
        { id: 'garbage-date', title: 'Malformed', status: 'investigating', startedAt: 'not-a-date', duration: null },
        { id: 'real-outage', title: 'Degraded performance', status: 'investigating', startedAt: iso(20 * 60_000), duration: null },
      ] },
      { id: 'claudeai', name: 'claude.ai', status: 'operational' },
      { id: 'claudecode', name: 'Claude Code', status: 'operational' },
    ]))
    const html = await (await handler(makeReq('claude'))).text()
    expect(html).toContain(encodeURIComponent('&i=real-outage'))
    expect(html).not.toContain(encodeURIComponent('&i=garbage-date'))
  })

  it('emits NO &i= when the only unresolved incident has an unparseable date', async () => {
    fetchMock = spyFetchAsWorker().mockResolvedValueOnce(statusResponse([
      { id: 'claude', name: 'Claude API', status: 'degraded', incidents: [
        { id: 'garbage-only', title: 'Malformed', status: 'investigating', startedAt: 'not-a-date', duration: null },
      ] },
      { id: 'claudeai', name: 'claude.ai', status: 'operational' },
      { id: 'claudecode', name: 'Claude Code', status: 'operational' },
    ]))
    const html = await (await handler(makeReq('claude'))).text()
    expect(html).toContain(encodeURIComponent('?e=degraded'))
    expect(html).not.toContain(encodeURIComponent('&i='))
    // #2193 — still listed while open, as on the single-service page; only the share token declines it.
    expect(html).toContain('<span class="incident-title">Malformed</span>')
  })

  // The inbound-pin case in the block above uses an OPERATIONAL family, where buildShareUrl early-returns
  // before it ever reads a token — so its `&i=stale` negative cannot fail on that input. This is the
  // path that matters: a visitor arrives on a stale pin while the family is degraded for a NEW reason.
  it('a stale inbound ?i= never becomes the outbound token during a new outage', async () => {
    fetchMock = spyFetchAsWorker().mockResolvedValueOnce(statusResponse([
      { id: 'claude', name: 'Claude API', status: 'degraded', incidents: [
        { id: 'q7txxvbsftgq', title: 'Degraded performance', status: 'investigating', startedAt: iso(3_600_000), duration: null },
      ] },
      { id: 'claudeai', name: 'claude.ai', status: 'operational' },
      { id: 'claudecode', name: 'Claude Code', status: 'operational' },
    ]))
    const html = await (await handler(makeReq('claude', { e: 'down', i: 'stale-incident' }))).text()
    expect(html).toContain(encodeURIComponent('&i=q7txxvbsftgq'))
    expect(html).not.toContain(encodeURIComponent('&i=stale-incident'))
    // The status pin follows the LIVE headline too, not the inbound hint.
    expect(html).toContain(encodeURIComponent('?e=degraded'))
    expect(html).not.toContain(encodeURIComponent('?e=down&utm_source=x'))
  })
})

// #1243 round 3 — three surviving mutations from the round-2 suite, each closed by executing the path
// rather than asserting the rendered text that describes it.
describe('is-down-group.ts — share paths the rendered assertions could not reach (#1243)', () => {
  let fetchMock: ReturnType<typeof vi.spyOn>
  afterEach(() => {
    fetchMock?.mockRestore()
    vi.useRealTimers()
    vi.unstubAllGlobals()
    document.body.innerHTML = ''
  })

  const ongoing = {
    id: 'q7txxvbsftgq', title: 'Degraded performance for multiple models',
    status: 'investigating' as const, startedAt: new Date(Date.now() - 3_600_000).toISOString(), duration: null,
  }

  function degradedFamily() {
    return statusResponse([
      { id: 'claude', name: 'Claude API', status: 'degraded', incidents: [ongoing] },
      { id: 'claudeai', name: 'claude.ai', status: 'degraded', incidents: [ongoing] },
      { id: 'claudecode', name: 'Claude Code', status: 'operational' },
    ])
  }

  // The X intent takes two params and only `url=` was ever asserted, so shipping an empty tweet body
  // stayed green.
  it('sends BOTH intent params — a share with an empty tweet body is not a share', async () => {
    fetchMock = spyFetchAsWorker().mockResolvedValueOnce(degradedFamily())
    const html = await (await handler(makeReq('claude'))).text()
    const text = encodeURIComponent('🟡 Is Anthropic (Claude) down? Degraded Performance. Live status →')
    expect(html).toContain(`tweet?text=${text}&amp;url=`)
  })

  // The handler reads `data-text || data-url`, but every executed case either has both or neither, so
  // dropping the fallback survived. Removing ONLY data-text exercises it.
  it('falls back to data-url when only data-text is missing', async () => {
    fetchMock = spyFetchAsWorker().mockResolvedValueOnce(degradedFamily())
    const html = await (await handler(makeReq('claude'))).text()
    const shareRow = html.match(/<div class="share-row">[\s\S]*?<\/div>/)
    const script = html.match(/var copyBtn = document\.querySelector[\s\S]*?\n\}\)\n/)
    expect(shareRow, 'share bar markup not found — the harness selector needs updating').toBeTruthy()
    expect(script, 'copy handler not found — the harness selector needs updating').toBeTruthy()
    document.body.innerHTML = shareRow![0]
    const btn = document.querySelector('[data-action="copy-link"]') as HTMLButtonElement
    const expected = btn.dataset.url
    btn.removeAttribute('data-text')
    const written: string[] = []
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: (t: string) => { written.push(t); return Promise.resolve() } }, configurable: true,
    })
    new Function(script![0])()

    btn.click()
    await Promise.resolve()
    expect(written).toEqual([expected])
    expect(expected).toContain('?e=degraded')
  })
})

// #1328 - `/is-claude-down`, `/is-openai-down` and `/is-xai-down` are served by THIS handler, not by
// `api/is-down.ts`, and it keeps its own hand-written analysis map. It renders a RESOLVED incident's
// analysis too (the "Post-Incident Analysis" branch), which is precisely where a status sentence
// written during `investigating` contradicts the card it sits in - and on a LIVE incident it would
// otherwise show less prose than before the split, because `summary` no longer carries the status
// clause. The individual-page render tests cannot see this file at all.
describe('is-down-group.ts - the AI card splits durable from perishable prose (#1328)', () => {
  let fetchMock: ReturnType<typeof vi.spyOn> | undefined
  afterEach(() => { fetchMock?.mockRestore(); vi.useRealTimers() })

  const NOW = Date.parse('2026-07-26T07:00:00Z')
  const DURABLE = 'Elevated error rates on the Messages API.'
  const PERISHABLE = 'Currently identified and rolling out a fix.'

  const page = async (status: 'investigating' | 'resolved', progress?: string) => {
    vi.useFakeTimers().setSystemTime(NOW)
    const inc = status === 'resolved'
      ? { id: 'inc-1', title: 'Elevated errors', status: 'resolved', startedAt: '2026-07-26T05:00:00Z', resolvedAt: '2026-07-26T06:30:00Z', duration: '1h 30m' }
      : { id: 'inc-1', title: 'Elevated errors', status: 'investigating', startedAt: '2026-07-26T05:00:00Z', resolvedAt: null, duration: null }
    fetchMock = spyFetchAsWorker().mockResolvedValueOnce(statusResponse(
      [{ id: 'claude', name: 'Claude API', status: status === 'resolved' ? 'operational' : 'down', incidents: [inc] }],
      { claude: [{ incidentId: 'inc-1', summary: DURABLE, ...(progress ? { progress } : {}), estimatedRecovery: '30m-1h' }] },
    ))
    const html = await (await handler(makeReq('claude'))).text()
    vi.useRealTimers()
    return html
  }

  it('a LIVE card carries both halves', async () => {
    const html = await page('investigating', PERISHABLE)
    expect(html).toContain(DURABLE)
    expect(html).toContain(PERISHABLE)
  })

  it('a RESOLVED card drops the perishable half - the defect, on the highest-traffic routes', async () => {
    const html = await page('resolved', PERISHABLE)
    expect(html).toContain('Post-Incident Analysis')
    expect(html).toContain(DURABLE)
    expect(html).not.toContain(PERISHABLE)
  })

  it('a pre-split analysis appends no stray separator in either state', async () => {
    expect(await page('investigating')).toContain(DURABLE + '</p>')
    expect(await page('resolved')).toContain(DURABLE + '</p>')
  })
})

describe('is-down-group.ts — the report modal gates on the shared guard (#1369)', () => {
  let fetchMock: ReturnType<typeof vi.spyOn>

  async function bootReportModal(stored: Record<string, string>, statuses: Record<string, string> = {}) {
    vi.stubGlobal('localStorage', makeLocalStorage())
    for (const [svc, day] of Object.entries(stored)) localStorage.setItem(`aiwatch-reported-${svc}`, day)
    fetchMock = spyFetchAsWorker().mockResolvedValueOnce(statusResponse([
      { id: 'claude', name: 'Claude API', status: statuses.claude ?? 'operational' },
      { id: 'claudeai', name: 'claude.ai', status: statuses.claudeai ?? 'operational' },
      { id: 'claudecode', name: 'Claude Code', status: statuses.claudecode ?? 'operational' },
    ]))
    const html = await (await handler(makeReq('claude'))).text()
    const start = html.indexOf(`\n;(function(){\n${REPORT_GUARD_CLIENT_JS}`)
    expect(start, 'report IIFE not found — the harness selector needs updating').toBeGreaterThan(-1)
    const iife = [html.slice(start, html.indexOf('\n})()\n', start) + '\n})()\n'.length)]
    document.body.innerHTML = html.slice(html.indexOf('<body'), html.indexOf('<script', html.indexOf('<body')))
    new Function(iife![0])()
    return {
      open: document.getElementById('report-open') as HTMLButtonElement,
      modal: document.getElementById('report-modal') as HTMLElement,
      service: document.getElementById('report-service') as HTMLSelectElement,
      submit: document.getElementById('report-submit') as HTMLButtonElement,
      message: document.getElementById('report-msg') as HTMLElement,
    }
  }

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(Date.parse('2026-09-09T12:00:00Z'))
  })
  afterEach(() => {
    fetchMock?.mockRestore()
    document.body.innerHTML = ''
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('opens with submit disabled for a member already reported today', async () => {
    const { open, modal, submit, message } = await bootReportModal({ claude: '2026-09-09' })
    open.click()
    expect(modal.hidden).toBe(false)
    expect(submit.disabled).toBe(true)
    expect(message.textContent).toContain('Already reported for this service today')
  })

  it('re-enables submit when the selection moves to a member not reported today', async () => {
    const { open, service, submit } = await bootReportModal({ claude: '2026-09-09' })
    open.click()
    service.value = 'claudeai'
    service.dispatchEvent(new Event('change'))
    expect(submit.disabled).toBe(false)
  })

  it("treats the legacy permanent '1' as not reported", async () => {
    const { open, submit } = await bootReportModal({ claude: '1' })
    open.click()
    expect(submit.disabled).toBe(false)
  })

  it('stamps the selected member with the UTC day after a successful submit', async () => {
    const { open, submit } = await bootReportModal({})
    open.click()
    fetchMock.mockResolvedValueOnce(new Response('{}', { status: 200 }))
    submit.click()
    await vi.waitFor(() => expect(localStorage.getItem('aiwatch-reported-claude')).toBe('2026-09-09'))
  })

  it('stamps the member chosen in the picker, not the default one', async () => {
    const { open, service, submit } = await bootReportModal({})
    open.click()
    service.value = 'claudecode'
    service.dispatchEvent(new Event('change'))
    fetchMock.mockResolvedValueOnce(new Response('{}', { status: 200 }))
    submit.click()
    await vi.waitFor(() => expect(localStorage.getItem('aiwatch-reported-claudecode')).toBe('2026-09-09'))
    expect(localStorage.getItem('aiwatch-reported-claude')).toBeNull()
  })

  // happy-dom reports the second option as selected when the third carries `selected`, so these read
  // the attribute a browser applies rather than `select.value`.
  const defaultReportMember = (service: HTMLSelectElement) => service.querySelector('option[selected]')?.getAttribute('value')

  it('#1248 — defaults the picker to the member carrying the headline status, not the first member', async () => {
    expect(defaultReportMember((await bootReportModal({}, { claudecode: 'degraded' })).service)).toBe('claudecode')
    expect(defaultReportMember((await bootReportModal({}, { claudeai: 'down', claudecode: 'degraded' })).service)).toBe('claudeai')
  })

  it('#1248 — defaults to the first member when the whole family is operational', async () => {
    expect(defaultReportMember((await bootReportModal({})).service)).toBe('claude')
  })

  it('leaves the member reportable when the POST fails', async () => {
    const { open, submit, message } = await bootReportModal({})
    open.click()
    fetchMock.mockResolvedValueOnce(new Response('', { status: 500 }))
    submit.click()
    await vi.waitFor(() => expect(message.textContent).toContain('Could not send'))
    expect(localStorage.getItem('aiwatch-reported-claude')).toBeNull()
    expect(submit.disabled).toBe(false)
  })
})

describe('is-down-group.ts — the alert block matches the per-service page, per selected member', () => {
  let fetchMock: ReturnType<typeof vi.spyOn>

  async function render(statuses: Record<string, string> = {}) {
    fetchMock = spyFetchAsWorker().mockResolvedValueOnce(statusResponse([
      { id: 'claude', name: 'Claude API', status: statuses.claude ?? 'operational' },
      { id: 'claudeai', name: 'claude.ai', status: statuses.claudeai ?? 'operational' },
      { id: 'claudecode', name: 'Claude Code', status: statuses.claudecode ?? 'operational' },
    ]))
    return (await handler(makeReq('claude'))).text()
  }

  async function bootAlerts(statuses: Record<string, string> = {}) {
    const html = await render(statuses)
    const block = html.match(/<div class="cta">[\s\S]*?Prefer Discord push alerts\?[\s\S]*?<\/p>\n<\/div>/)
    expect(block, 'alert block not found — the harness selector needs updating').toBeTruthy()
    const start = html.indexOf('function copyRss(b){')
    expect(start, 'alert copy script not found — the harness selector needs updating').toBeGreaterThan(-1)
    const script = html.slice(start, html.indexOf('\n})()\n', start) + '\n})()\n'.length)
    document.body.innerHTML = block![0]
    new Function(script)()
    return {
      html,
      picker: document.getElementById('alert-service') as HTMLSelectElement,
      slack: document.getElementById('alert-slack') as HTMLButtonElement,
      rss: document.getElementById('alert-rss') as HTMLButtonElement,
    }
  }

  afterEach(() => {
    fetchMock?.mockRestore()
    document.body.innerHTML = ''
    vi.unstubAllGlobals()
  })

  it('offers every member and points the buttons at the first member feed by default', async () => {
    const html = await render()
    expect(html).toContain('<option value="claude" data-slug="claude-api">Claude API</option>')
    expect(html).toContain('<option value="claudeai" data-slug="claude-ai">claude.ai</option>')
    expect(html).toContain('<option value="claudecode" data-slug="claude-code">Claude Code</option>')
    expect(html).toContain('data-slack="/feed subscribe https://api.ai-watch.dev/feed/claude-api" data-svc="claude"')
    expect(html).toContain('data-rss="https://api.ai-watch.dev/feed/claude-api" data-svc="claude"')
    expect(html).toContain('Get notified the next time Anthropic (Claude) goes down.')
  })

  it('uses the per-service status-aware headline for the family verdict', async () => {
    expect(await render({ claudeai: 'degraded' })).toContain('Anthropic (Claude) is having issues right now. Stop refreshing')
  })

  it('copies the selected member Slack command and reports it with the group location', async () => {
    const gtag = vi.fn()
    const writeText = vi.fn().mockResolvedValue(undefined)
    vi.stubGlobal('gtag', gtag)
    vi.stubGlobal('navigator', { clipboard: { writeText } })
    const { picker, slack } = await bootAlerts()
    picker.value = 'claudecode'
    picker.dispatchEvent(new Event('change'))
    slack.click()
    expect(writeText).toHaveBeenCalledWith('/feed subscribe https://api.ai-watch.dev/feed/claude-code')
    await vi.waitFor(() => expect(gtag).toHaveBeenCalledWith('event', 'copy_slack_feed', { location: 'is_down_group_page', service_id: 'claudecode' }))
  })

  it('copies the member the picker shows even when the browser restored it without a change event', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    vi.stubGlobal('gtag', vi.fn())
    vi.stubGlobal('navigator', { clipboard: { writeText } })
    const html = await render()
    const block = html.match(/<div class="cta">[\s\S]*?Prefer Discord push alerts\?[\s\S]*?<\/p>\n<\/div>/)
    const start = html.indexOf('function copyRss(b){')
    const script = html.slice(start, html.indexOf('\n})()\n', start) + '\n})()\n'.length)
    document.body.innerHTML = block![0]
    ;(document.getElementById('alert-service') as HTMLSelectElement).value = 'claudecode'
    new Function(script)()
    ;(document.getElementById('alert-slack') as HTMLButtonElement).click()
    expect(writeText).toHaveBeenCalledWith('/feed subscribe https://api.ai-watch.dev/feed/claude-code')
  })

  it('points Add to Slack at the selected member (#1581)', async () => {
    const { picker } = await bootAlerts()
    const link = document.getElementById('alert-slack-install') as HTMLAnchorElement
    expect(link.getAttribute('href')).toBe('https://aiwatch-worker.p2c2kbf.workers.dev/api/slack/install?services=claude')
    picker.value = 'claudecode'
    picker.dispatchEvent(new Event('change'))
    expect(link.getAttribute('href')).toBe('https://aiwatch-worker.p2c2kbf.workers.dev/api/slack/install?services=claudecode')
    expect(link.dataset.gaSvc).toBe('claudecode')
  })

  it('leads with the /feed copy command, ahead of RSS, and keeps Add to Slack as a text link (#2129)', async () => {
    const html = await render()
    expect(html.indexOf('id="alert-slack"')).toBeGreaterThan(-1)
    expect(html.indexOf('id="alert-slack"')).toBeLessThan(html.indexOf('id="alert-rss"'))
    expect(html).toContain('<span class="btn-label">Copy Slack /feed command</span></button>')
    expect(html).toMatch(/<p class="cta-alt">Or install the AIWatch app in a Slack channel: <a id="alert-slack-install" href="[^"]+" data-ga="click_add_to_slack"/)
  })

  it('marks one element per button the Worker counts, and no value it would reject (#2129)', async () => {
    const rendered = [...(await render()).matchAll(/data-slack-cta="([^"]*)"/g)].map((m) => m[1])
    expect([...rendered].sort()).toEqual([...SLACK_CTA_BUTTONS].sort())
  })

  describe('click beacon (#2129)', () => {
    const registered: EventListener[] = []
    afterEach(() => { for (const fn of registered.splice(0)) document.removeEventListener('click', fn) })

    async function bootBeacons(statuses: Record<string, string>) {
      const { html, picker, slack } = await bootAlerts(statuses)
      const slice = html.match(/document\.addEventListener\('click', function \(e\) \{\n  var t = e\.target\.closest\('\[data-slack-cta\]'\);[\s\S]*?\n\}\);/)
      expect(slice, 'Slack CTA beacon not found — the harness selector needs updating').toBeTruthy()
      const realAdd = document.addEventListener.bind(document)
      const spy = vi.spyOn(document, 'addEventListener').mockImplementation((type, fn, opts) => {
        if (type === 'click') registered.push(fn as EventListener)
        realAdd(type, fn as EventListener, opts)
      })
      new Function(slice![0])()
      spy.mockRestore()
      fetchMock.mockClear()
      fetchMock.mockResolvedValue(new Response(null, { status: 204 }))
      vi.stubGlobal('gtag', vi.fn())
      vi.stubGlobal('navigator', { clipboard: { writeText: vi.fn().mockResolvedValue(undefined) } })
      const install = document.getElementById('alert-slack-install') as HTMLAnchorElement
      install.addEventListener('click', (e) => e.preventDefault())
      const posted = () => fetchMock.mock.calls
        .filter((c) => String(c[0]).endsWith('/api/slack-cta'))
        .map((c) => JSON.parse(String((c[1] as { body: string }).body)))
      return { picker, slack, install, posted }
    }

    it('counts both buttons against the member the picker shows, tagged as the group surface with the family phase', async () => {
      const { picker, slack, install, posted } = await bootBeacons({ claude: 'degraded' })
      picker.value = 'claudeai'
      picker.dispatchEvent(new Event('change'))
      slack.click()
      install.click()
      expect(posted()).toEqual([
        { svc: 'claudeai', button: 'copy', active: true, surface: 'group' },
        { svc: 'claudeai', button: 'install', active: true, surface: 'group' },
      ])
    })

    it('counts the default member on a clear family, and nothing for a click elsewhere in the block', async () => {
      const { slack, posted } = await bootBeacons({})
      ;(document.getElementById('alert-rss') as HTMLButtonElement).click()
      expect(posted()).toEqual([])
      slack.click()
      expect(posted()).toEqual([{ svc: 'claude', button: 'copy', active: false, surface: 'group' }])
    })
  })

  it('copies the selected member RSS link', async () => {
    const gtag = vi.fn()
    const writeText = vi.fn().mockResolvedValue(undefined)
    vi.stubGlobal('gtag', gtag)
    vi.stubGlobal('navigator', { clipboard: { writeText } })
    const { picker, rss } = await bootAlerts()
    picker.value = 'claudeai'
    picker.dispatchEvent(new Event('change'))
    rss.click()
    expect(writeText).toHaveBeenCalledWith('https://api.ai-watch.dev/feed/claude-ai')
    await vi.waitFor(() => expect(gtag).toHaveBeenCalledWith('event', 'copy_rss', { location: 'is_down_group_page', service_id: 'claudeai' }))
    expect(rss.querySelector('.btn-label')!.textContent).toBe('Copied! Paste into your RSS reader')
    expect(rss.querySelector('svg'), 'the copied state keeps the RSS icon').not.toBeNull()
  })
})

// #1612 — one "30-day history" link per member whose incident source is readable, plus the
// consent-free click beacon in the page's delegated listener.
describe('is-down-group.ts — 30-day history links (#1612)', () => {
  it('links each readable member to its own 30-day Incidents view', async () => {
    spyFetchAsWorker().mockResolvedValueOnce(statusResponse([
      { id: 'claude', name: 'Claude API', status: 'operational' },
      { id: 'claudeai', name: 'claude.ai', status: 'operational', incidentSourceStale: true },
      { id: 'claudecode', name: 'Claude Code', status: 'operational' },
    ]))
    const html = await (await handler(makeReq('claude'))).text()
    expect(html).toContain('href="https://ai-watch.dev/#incidents?service=claude&amp;period=30" data-ga="click_incident_history" data-ga-loc="is_down_group_page" data-ga-svc="claude"')
    expect(html).toContain('data-ga-svc="claudecode">Claude Code</a>')
    expect(html).not.toContain('service=claudeai&amp;period=30')
  })

  it('posts the clicked member and the family headline phase, tagged as the group surface', async () => {
    spyFetchAsWorker().mockResolvedValueOnce(statusResponse([
      { id: 'claude', name: 'Claude API', status: 'degraded' },
      { id: 'claudeai', name: 'claude.ai', status: 'operational' },
      { id: 'claudecode', name: 'Claude Code', status: 'operational' },
    ]))
    const html = await (await handler(makeReq('claude'))).text()
    expect(html).toContain(`/api/history-click', { method: 'POST', keepalive: true, body: JSON.stringify({ svc: d.gaSvc, active: true, surface: "group" })`)
    // The beacon must run whether or not GA is loaded: it sits before the gtag guard.
    expect(html.indexOf('/api/history-click')).toBeLessThan(html.indexOf("if (typeof gtag !== 'function') return"))
  })
})

describe('is-down-group.ts — 30-day summary includes records past the feed depth (#1614)', () => {
  it('counts a member incident that only incidentsBeyondFeed carries', async () => {
    const ago = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString()
    spyFetchAsWorker().mockResolvedValueOnce(new Response(JSON.stringify({ services: [
      { id: 'openai', name: 'OpenAI API', status: 'operational', incidents: [
        { id: 'live', title: 'Live', status: 'resolved', startedAt: ago(2), resolvedAt: ago(1.9), duration: '30m' },
      ], incidentsBeyondFeed: [
        { id: 'gap', title: 'Older', status: 'resolved', startedAt: ago(25), resolvedAt: ago(24.9), duration: '1h 30m' },
      ] },
      { id: 'chatgpt', name: 'ChatGPT', status: 'operational', incidents: [] },
      { id: 'codex', name: 'Codex', status: 'operational', incidents: [] },
    ] }), { status: 200, headers: { 'Content-Type': 'application/json' } }))
    const html = await (await handler(makeReq('openai'))).text()
    expect(html).toContain('2 incidents across monitored services · average recovery: 1h')
    expect(html).not.toContain('average recovery: 1h 0m')
  })
})

// #1669 — a console component is not a family member: listed apart, never in the headline or the summary.
describe('is-down-group.ts — reference components (#1669)', () => {
  const CONSOLE = 'Claude Console (platform.claude.com)'
  const hoursAgo = (h: number) => new Date(Date.now() - h * 3_600_000).toISOString()
  const consoleIncident = {
    id: '978mjkgw6mh7', title: 'Elevated errors on platform.claude.com', status: 'monitoring', startedAt: hoursAgo(5),
    duration: null, componentNames: [CONSOLE],
  }
  const services = () => [
    {
      id: 'claude', name: 'Claude API', status: 'operational', incidents: [],
      referenceComponents: [{ id: '0qbwn08sd68x', name: CONSOLE, status: 'degraded' }],
      referenceIncidents: [consoleIncident],
    },
    { id: 'claudeai', name: 'claude.ai', status: 'operational', incidents: [] },
    { id: 'claudecode', name: 'Claude Code', status: 'operational', incidents: [] },
  ]

  it('lists the Console row and its incident, labelled with the component, not a member link', async () => {
    spyFetchAsWorker().mockResolvedValueOnce(statusResponse(services() as never))
    const html = await (await handler(makeReq('claude'))).text()
    expect(html).toContain('not monitored services, not counted above')
    expect(html).toContain(`<span class="member-name">${CONSOLE}</span>`)
    expect(html).toContain(`<span class="incident-service">${CONSOLE}</span>`)
    expect(html).toContain('Elevated errors on platform.claude.com')
  })

  it('lists a component two members share on one status page once, not once per member', async () => {
    const compliance = { id: '01JNKS9D9S72PMP1938PVFFQN4', name: 'Compliance API', status: 'operational' }
    spyFetchAsWorker().mockResolvedValueOnce(statusResponse([
      { id: 'openai', name: 'OpenAI API', status: 'operational', incidents: [], referenceComponents: [compliance] },
      { id: 'chatgpt', name: 'ChatGPT', status: 'operational', incidents: [], referenceComponents: [compliance] },
      { id: 'codex', name: 'Codex', status: 'operational', incidents: [] },
    ] as never))
    const html = await (await handler(makeReq('openai'))).text()
    expect(html.split('<span class="member-name">Compliance API</span>').length - 1).toBe(1)
  })

  it('drops a reference incident older than the 7-day window', async () => {
    const old = { ...consoleIncident, id: 'old-1', title: 'Old console outage', status: 'resolved', startedAt: hoursAgo(24 * 9) }
    const svcs = services()
    svcs[0].referenceIncidents = [old]
    spyFetchAsWorker().mockResolvedValueOnce(statusResponse(svcs as never))
    const html = await (await handler(makeReq('claude'))).text()
    expect(html).not.toContain('Old console outage')
  })

  it('keeps a reference incident that started before the 7 days but resolved inside them (#2193)', async () => {
    const long = { ...consoleIncident, id: 'long-1', title: 'Long console outage', status: 'resolved', startedAt: hoursAgo(24 * 9), resolvedAt: hoursAgo(1) }
    const svcs = services()
    svcs[0].referenceIncidents = [long]
    spyFetchAsWorker().mockResolvedValueOnce(statusResponse(svcs as never))
    const html = await (await handler(makeReq('claude'))).text()
    expect(html).toContain('Long console outage')
  })

  it('keeps an open reference incident that started before the 7 days (#2193)', async () => {
    const open = { ...consoleIncident, id: 'open-1', title: 'Old open console incident', status: 'monitoring', startedAt: hoursAgo(24 * 9) }
    const svcs = services()
    svcs[0].referenceIncidents = [open]
    spyFetchAsWorker().mockResolvedValueOnce(statusResponse(svcs as never))
    const html = await (await handler(makeReq('claude'))).text()
    expect(html).toContain('Old open console incident')
  })

  it('lists none for a member whose source is unreadable', async () => {
    const svcs = services()
    Object.assign(svcs[0], { incidentSourceStale: true })
    spyFetchAsWorker().mockResolvedValueOnce(statusResponse(svcs as never))
    const html = await (await handler(makeReq('claude'))).text()
    expect(html).not.toContain('Elevated errors on platform.claude.com')
  })

  it('a member row for the same incident id keeps its member link', async () => {
    const svcs = services()
    svcs[1].incidents = [{ ...consoleIncident, title: 'Elevated errors on platform.claude.com' }] as never
    spyFetchAsWorker().mockResolvedValueOnce(statusResponse(svcs as never))
    const html = await (await handler(makeReq('claude'))).text()
    expect(html).toContain('<span class="incident-service"><a href="/is-claude-ai-down">claude.ai</a></span>')
    expect(html).not.toContain(`<span class="incident-service">${CONSOLE}</span>`)
  })

  it('a degraded Console does not move the family headline or the 30-day summary', async () => {
    spyFetchAsWorker().mockResolvedValueOnce(statusResponse(services() as never))
    const html = await (await handler(makeReq('claude'))).text()
    expect(html).toContain('<title>Is Anthropic (Claude) Down? Operational')
    expect(html).toContain('0 incidents across monitored services')
  })
})

describe('is-down-group.ts — what it records when it degrades (#1250)', () => {
  let fetchMock: ReturnType<typeof vi.spyOn>
  let alerts: Array<{ surface: string; slug: string; reason: string }>
  let errorSpy: ReturnType<typeof vi.spyOn>

  const freshHandler = async () => {
    vi.resetModules()
    return (await import('../is-down-group')).default
  }

  beforeEach(() => {
    process.env.EDGE_ALERT_TOKEN = 'test-token'
    alerts = []
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    fetchMock = spyFetchAsWorker().mockImplementation(async (input, init) => {
      const u = String(input)
      if (u.includes('/api/internal/edge-fallback')) {
        alerts.push(JSON.parse(String(init?.body ?? '{}')))
        return new Response(null, { status: 200 })
      }
      if (u === LAST_GOOD_COPY_URL) return new Response('', { status: 404 })
      if (u.includes('/api/report-feed')) return new Response(JSON.stringify({ reports: [] }), { status: 200 })
      throw new Error('worker unreachable')
    })
  })

  afterEach(() => {
    delete process.env.EDGE_ALERT_TOKEN
    vi.restoreAllMocks()
  })

  const allThree = () => statusResponse([
    { id: 'claude', name: 'Claude API', status: 'operational' },
    { id: 'claudeai', name: 'claude.ai', status: 'operational' },
    { id: 'claudecode', name: 'Claude Code', status: 'operational' },
  ])
  const memberLogs = () => errorSpy.mock.calls.map((c: unknown[]) => String(c[0])).filter((l: string) => l.includes('FAMILY_GROUPS'))

  it('a member the Worker left out stays a 200, is not cached, is logged by id, and is alerted', async () => {
    const handler = await freshHandler()
    fetchMock.mockResolvedValueOnce(statusResponse([{ id: 'claude', name: 'Claude API', status: 'operational' }]))
    const res = await handler(makeReq('claude'))
    expect(res.status).toBe(200)
    expect(res.headers.get('Cache-Control')).toBe(isDownCacheControl(true))
    expect(memberLogs()).toHaveLength(2)
    expect(memberLogs().join('\n')).toContain('"claudeai"')
    expect(memberLogs().join('\n')).toContain('"claudecode"')
    expect(memberLogs().join('\n')).not.toContain('"claude"')
    expect(alerts).toEqual([{ surface: 'is-down-group', slug: 'claude', reason: 'service_missing' }])
  })

  it('logs a missing member once per isolate, not on every request', async () => {
    const handler = await freshHandler()
    for (let i = 0; i < 3; i++) {
      fetchMock.mockResolvedValueOnce(statusResponse([{ id: 'claude', name: 'Claude API', status: 'operational' }]))
      await handler(makeReq('claude'))
    }
    expect(memberLogs()).toHaveLength(2)
  })

  it('a family the Worker answered in full is cached as before and records nothing', async () => {
    const handler = await freshHandler()
    fetchMock.mockResolvedValueOnce(allThree())
    const res = await handler(makeReq('claude'))
    expect(res.status).toBe(200)
    expect(res.headers.get('Cache-Control')).toBe(isDownCacheControl(false))
    expect(memberLogs()).toEqual([])
    expect(alerts).toEqual([])
  })

  it.each([
    ['an HTTP 502', () => fetchMock.mockResolvedValueOnce(new Response('upstream', { status: 502 })), 'worker_http_502'],
    ['an unparseable body', () => fetchMock.mockResolvedValueOnce(new Response('{not json', { status: 200 })), 'parse_error'],
    ['an unreachable Worker', () => fetchMock.mockRejectedValueOnce(new TypeError('fetch failed')), 'worker_unreachable'],
  ])('%s is a 503 that alerts with its own reason', async (_label, arrange, reason) => {
    const handler = await freshHandler()
    arrange()
    const res = await handler(makeReq('openai'))
    expect(res.status).toBe(503)
    expect(res.headers.get('Cache-Control')).toBe(isDownCacheControl(true))
    expect(alerts).toEqual([{ surface: 'is-down-group', slug: 'openai', reason }])
  })

  it('a 200 with no services array is a 503 that alerts as unexpected_error', async () => {
    const handler = await freshHandler()
    fetchMock.mockResolvedValueOnce(new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } }))
    const res = await handler(makeReq('openai'))
    expect(res.status).toBe(503)
    expect(res.headers.get('Cache-Control')).toBe(isDownCacheControl(true))
    expect(alerts).toEqual([{ surface: 'is-down-group', slug: 'openai', reason: 'unexpected_error' }])
  })

  it('a page served from the last-good copy alerts with the served_copy suffix', async () => {
    const handler = await freshHandler()
    fetchMock.mockImplementation(async (input, init) => {
      const u = String(input)
      if (u.includes('/api/internal/edge-fallback')) {
        alerts.push(JSON.parse(String(init?.body ?? '{}')))
        return new Response(null, { status: 200 })
      }
      if (u === LAST_GOOD_COPY_URL) return new Response(JSON.stringify({ ...(await allThree().json()), lastUpdated: new Date().toISOString() }), { status: 200 })
      if (u.includes('/api/status/cached')) return new Response('upstream error', { status: 502 })
      return new Response(JSON.stringify({ reports: [] }), { status: 200 })
    })
    const res = await handler(makeReq('claude'))
    expect(res.status).toBe(200)
    expect(alerts).toEqual([{ surface: 'is-down-group', slug: 'claude', reason: 'worker_http_502_served_copy' }])
  })
})

describe('#2193 — group Recent Incidents window', () => {
  const DAY = 86_400_000
  const outage = (resolvedAgoMs: number): MockIncident => ({
    id: 'long', title: 'Long connector outage', status: 'resolved', duration: '240h', timeline: [],
    startedAt: new Date(Date.now() - 10 * DAY).toISOString(), resolvedAt: new Date(Date.now() - resolvedAgoMs).toISOString(),
  })
  const render = async (inc: MockIncident) => {
    const fetchMock = spyFetchAsWorker().mockResolvedValueOnce(statusResponse([{ id: 'claude', name: 'Claude API', status: 'operational', incidents: [inc] }]))
    try {
      const html = await (await handler(makeReq('claude'))).text()
      return html.slice(html.indexOf('<h2>Recent Incidents'))
    } finally {
      fetchMock.mockRestore()
    }
  }

  it('lists an outage that started before the 7 days but resolved inside them', async () => {
    expect(await render(outage(3_600_000))).toContain('Long connector outage')
  })

  it('CONTROL — drops it once the resolution is older than 7 days', async () => {
    expect(await render(outage(8 * DAY))).not.toContain('Long connector outage')
  })

  it('counts it in the 30-day family summary even when it started 35 days ago', async () => {
    const fetchMock = spyFetchAsWorker().mockResolvedValueOnce(statusResponse([
      { id: 'claude', name: 'Claude API', status: 'operational', incidents: [{ ...outage(3_600_000), startedAt: new Date(Date.now() - 35 * DAY).toISOString() }] },
      { id: 'claudeai', name: 'claude.ai', status: 'operational', incidents: [] },
      { id: 'claudecode', name: 'Claude Code', status: 'operational', incidents: [] },
    ]))
    try {
      const full = await (await handler(makeReq('claude'))).text()
      expect(full).toContain('1 incident across monitored services')
    } finally {
      fetchMock.mockRestore()
    }
  })

  const family = (incidents: MockIncident[]) => statusResponse([
    { id: 'claude', name: 'Claude API', status: 'operational', incidents },
    { id: 'claudeai', name: 'claude.ai', status: 'operational', incidents: [] },
    { id: 'claudecode', name: 'Claude Code', status: 'operational', incidents: [] },
  ])
  const page = async (incidents: MockIncident[]) => {
    const fetchMock = spyFetchAsWorker().mockResolvedValueOnce(family(incidents))
    try { return await (await handler(makeReq('claude'))).text() } finally { fetchMock.mockRestore() }
  }

  it('counts in the 30-day summary an outage whose resolution is only in its timeline', async () => {
    const html = await page([{
      id: 'tl', title: 'Timeline-resolved outage', status: 'resolved', duration: null, resolvedAt: null,
      startedAt: new Date(Date.now() - 35 * DAY).toISOString(),
      timeline: [{ stage: 'resolved', text: null, at: new Date(Date.now() - DAY).toISOString() }],
    }])
    expect(html).toContain('Timeline-resolved outage')
    expect(html).toContain('1 incident across monitored services')
  })

  it('heads the list "+ still open" when an open incident started before the 7 days, as the single page does', async () => {
    const open = (status: MockIncident['status']): MockIncident => ({
      id: 'o', title: 'Old open', status, duration: null, startedAt: new Date(Date.now() - 12 * DAY).toISOString(),
      timeline: [{ stage: status, text: null, at: new Date(Date.now() - 3_600_000).toISOString() }],
    })
    expect(await page([open('investigating')])).toContain('(last 7 days + still open)')
    expect(await page([open('monitoring')])).not.toContain('+ still open')
    expect(await page([{ ...open('investigating'), startedAt: new Date(Date.now() - DAY).toISOString() }])).not.toContain('+ still open')
  })

  it('counts an open incident that started before the 30 days in the family summary', async () => {
    const html = await page([{ id: 'o30', title: 'Month-long degradation', status: 'investigating', duration: null, startedAt: new Date(Date.now() - 35 * DAY).toISOString() }])
    expect(html).toContain('1 incident across monitored services')
  })

  it('keeps it among the five newest by activity when five shorter incidents started after it', async () => {
    const short = (i: number): MockIncident => ({
      id: `s${i}`, title: `Short blip ${i}`, status: 'resolved', duration: '10m', timeline: [],
      startedAt: new Date(Date.now() - (2 + i * 0.5) * DAY).toISOString(), resolvedAt: new Date(Date.now() - (2 + i * 0.5) * DAY + 600_000).toISOString(),
    })
    const fetchMock = spyFetchAsWorker().mockResolvedValueOnce(statusResponse([{ id: 'claude', name: 'Claude API', status: 'operational', incidents: [outage(3_600_000), ...[0, 1, 2, 3, 4].map(short)] }]))
    try {
      const html = await (await handler(makeReq('claude'))).text()
      const list = html.slice(html.indexOf('<h2>Recent Incidents'))
      expect(list).toContain('Long connector outage')
      expect(list).not.toContain('Short blip 4')
    } finally {
      fetchMock.mockRestore()
    }
  })
})
