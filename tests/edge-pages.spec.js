import { test, expect } from './fixtures.js'
import { PLUGIN_MARKETPLACE_ADD, PLUGIN_INSTALL_CMD } from '../api/_shared/plugin-cta'

// #1051 — the Edge SSR pages that shipped with NO e2e: plugin, methodology, badges,
// plugin-privacy, extension-privacy (+ the confirm 400 path). `test:edge` ran only
// is-down/intro/reports/consent, so "Edge E2E (Vercel Preview) pass" was green on PRs that
// changed a page it never loaded — which is how #920's /plugin published an install command
// that resolved for nobody, for months, behind green CI.
//
// What this adds over the SSR unit tests (plugin-page.test.ts et al): those render the template
// in-process and prove the STRING is right. Only an e2e proves the DEPLOYED page is reachable
// and serves it — locally via `vercel dev` :3333, in CI against the PR's Vercel Preview.
//
// NOTE adding an Edge spec takes THREE edits, not two: its project (playwright.config.js), the
// `desktop` project's testIgnore (desktop points at Vite :5173, where these paths 404), AND
// `--project=<name>` in package.json test:edge. The third is the one #1051 actually missed.
// scripts/check-edge-e2e-coverage.mjs enforces all three.

// path → the title it must serve. Derived from the live pages, not guessed.
const PAGES = [
  { path: '/plugin', title: /AIWatch for Claude Code/ },
  { path: '/methodology', title: /Methodology/ },
  { path: '/badges', title: /AI Status Badges/ },
  { path: '/plugin-privacy', title: /Privacy Policy/ },
  { path: '/extension-privacy', title: /Privacy Policy/ },
]

test.describe('Edge SSR pages — shared contract (#1051)', () => {
  for (const { path, title } of PAGES) {
    test(`${path} is served, indexable, canonical + CSP-enforced`, async ({ page, request }) => {
      // Status + header first: a page that 500s, or a preview serving the Deployment-Protection
      // wall (401 to anonymous requests — see edge-e2e.yml) must fail HERE, not as a confusing
      // empty-locator error further down. maxRedirects:0 so a redirect to an SSO page is caught as
      // a redirect rather than followed and reported as the wall's own status.
      const res = await request.get(path, { maxRedirects: 0 })
      expect(res.status(), `${path} must serve 200`).toBe(200)
      expect(res.headers()['content-security-policy'], `${path} must enforce a CSP`).toBeTruthy()

      await page.goto(path, { waitUntil: 'domcontentloaded' })
      await expect(page).toHaveTitle(title)
      await expect(page.locator('link[rel="canonical"]')).toHaveAttribute(
        'href',
        `https://ai-watch.dev${path}`,
      )
      // Anchored: /index/ also matches "noindex" — a page silently flipped to noindex would pass.
      // Not hypothetical, api/confirm.ts ships content="noindex". For methodology/badges/*-privacy
      // this is the ONLY robots check in the repo (plugin-page.test.ts pins /plugin at unit level).
      await expect(page.locator('meta[name="robots"]')).toHaveAttribute('content', /^index\b/)
    })
  }
})

// #2026 — production CSP blocked the SPA's GitHub star fetch and a gtag beacon, and no test failed. '/' is
// the SPA, which carries vercel.json's policy only when served by Vercel (`vercel dev` or the Preview).
const CSP_PAGES = ['/', '/is-claude-down', '/is-openai-api-down', '/intro', '/methodology', '/badges', '/plugin', '/plugin-privacy', '/extension-privacy', '/slack?result=installed']

test.describe('no CSP violation on load (#2026)', () => {
  for (const consent of [null, 'denied', 'granted']) {
    for (const path of CSP_PAGES) {
      test(`${path} with consent ${consent}`, async ({ page, baseURL }) => {
        test.skip(path === '/' && /localhost/.test(baseURL), '`vercel dev` answers / with a 307 to itself; the Preview run checks it')
        if (consent) await page.addInitScript((c) => localStorage.setItem('aiwatch-cookie-consent', c), consent)
        const origin = new URL(baseURL).origin
        await page.route((u) => u.origin === origin, async (route) =>
          route.continue({ headers: { ...(await route.request().allHeaders()), 'x-vercel-skip-toolbar': '1' } }))
        const violations = []
        page.on('console', (m) => {
          if (/Content Security Policy/.test(m.text())) violations.push(m.text())
        })
        await page.goto(path, { waitUntil: 'networkidle' })
        await page.waitForTimeout(2000)
        expect(violations).toEqual([])
      })
    }
  }
})

test.describe('/methodology language toggle (#2220)', () => {
  test('opens in English and switches to Korean and back', async ({ page }) => {
    await page.goto('/methodology', { waitUntil: 'domcontentloaded' })
    const h1 = page.locator('h1')
    await expect(h1).toContainText('How AIWatch Works')
    await page.locator('.lang-btn[data-lang="ko"]').click()
    await expect(h1).toContainText('측정 방법론')
    await page.locator('.lang-btn[data-lang="en"]').click()
    await expect(h1).toContainText('How AIWatch Works')
  })
})

test.describe('/plugin serves install commands that resolve (#920)', () => {
  test('renders the exact commands the code publishes', async ({ page }) => {
    await page.goto('/plugin', { waitUntil: 'domcontentloaded' })
    const cmd = page.locator('.install .cmd')
    await expect(cmd).toBeVisible()
    // Imported, never re-typed: a copy here would drift the same way the page drifted from the
    // (absent) catalog. plugin-page.test.ts pins these constants against .claude-plugin/marketplace.json;
    // this pins the DEPLOYED page against the constants. Together: page → constants → shipped catalog.
    await expect(cmd).toContainText(PLUGIN_MARKETPLACE_ADD)
    await expect(cmd).toContainText(PLUGIN_INSTALL_CMD)
    // The pre-#1050 state: a "🚧 In review" note gating commands nobody could run.
    await expect(page.locator('body')).not.toContainText('In review')
  })
})

test.describe('/slack install result + manage pages (#1581)', () => {
  test('/slack renders a result page with an enforced CSP and noindex', async ({ page, request }) => {
    const res = await request.get('/slack?result=installed', { maxRedirects: 0 })
    expect(res.status()).toBe(200)
    expect(res.headers()['content-security-policy']).toBeTruthy()
    await page.goto('/slack?result=denied', { waitUntil: 'domcontentloaded' })
    await expect(page.locator('h1')).toHaveText('Slack install cancelled')
    await expect(page.locator('meta[name="robots"]')).toHaveAttribute('content', 'noindex')
  })
  test('/slack/manage without a token says the link is incomplete', async ({ page }) => {
    await page.goto('/slack/manage', { waitUntil: 'domcontentloaded' })
    await expect(page.locator('#status')).toContainText('This link is incomplete')
  })
})

test.describe('/confirm token gate (#486)', () => {
  // A VALID token needs the worker's signing secret, so the happy path isn't reachable from e2e
  // (confirm.test.ts unit-tests it). What e2e can prove: the deployed function rejects a bad token
  // deliberately instead of crashing or 500ing — i.e. it is wired and running at all.
  test('rejects a malformed token with 400 rather than crashing', async ({ request }) => {
    const res = await request.get('/confirm?h=bogus&c=bogus', { maxRedirects: 0 })
    // 400 distinguishes "deployed and routed" from 404 (route miss) and 500 (crashed) — the wiring
    // proof confirm.test.ts can't give.
    expect(res.status()).toBe(400)
    // The invalid state must render NO activate button: the button is what a crawler prefetching
    // the link would trigger, so its absence is the #486 crawler-safety invariant. Nothing else
    // pins it end-to-end.
    expect(await res.text()).not.toContain('<button')
  })
})

test.describe('/sitemap.xml is served by the Edge sitemap (#887)', () => {
  // Which pages carry a lastmod depends on live incidents, so that is pinned in sitemap.test.ts, not here.
  test('serves XML listing an is-down page, with no changefreq or priority', async ({ request }) => {
    const res = await request.get('/sitemap.xml', { maxRedirects: 0 })
    expect(res.status()).toBe(200)
    expect(res.headers()['content-type']).toContain('application/xml')
    const xml = await res.text()
    expect(xml).toContain('<loc>https://ai-watch.dev/is-groq-down</loc>')
    expect(xml).not.toMatch(/changefreq|priority/)
  })
})
