import { test, expect } from './fixtures.js'

test.describe('Landing page (/intro)', () => {
  test('renders with correct title and meta', async ({ page }) => {
    await page.goto('/intro', { waitUntil: 'domcontentloaded' })
    await expect(page).toHaveTitle(/AIWatch/)
    const desc = page.locator('meta[name="description"]')
    await expect(desc).toHaveAttribute('content', /Claude|OpenAI|Gemini/)
    const ogImage = page.locator('meta[property="og:image"]')
    await expect(ogImage).toHaveAttribute('content', /og-intro\.png/)
  })

  test('hero section is visible with CTA buttons', async ({ page }) => {
    await page.goto('/intro', { waitUntil: 'domcontentloaded' })
    const hero = page.locator('.hero-left')
    await expect(hero.locator('h1')).toBeVisible()
    await expect(hero.locator('a.btn-primary')).toBeVisible()
    await expect(hero.locator('a.btn-secondary')).toBeVisible()
  })

  test('dashboard mock shows service cards', async ({ page }) => {
    await page.goto('/intro', { waitUntil: 'domcontentloaded' })
    await expect(page.locator('.dashboard-mock')).toBeVisible()
    await expect(page.locator('.mock-cards > .mock-card')).toHaveCount(4) // 3 services + 1 "more"
  })

  test('no announcement banner by default (stale PH banner removed, #265)', async ({ page }) => {
    await page.goto('/intro', { waitUntil: 'domcontentloaded' })
    await expect(page.locator('#announcement-banner')).toHaveCount(0)
    // the time-bound Product Hunt banner must be fully gone
    await expect(page.locator('body')).not.toContainText('Product Hunters')
  })

  test('unknown ?banner key renders no banner and no PH remnants', async ({ request }) => {
    const res = await request.get('/intro?banner=does-not-exist')
    expect(res.status()).toBe(200)
    const html = await res.text()
    expect(html).not.toContain('id="announcement-banner"')
    expect(html).not.toContain('producthunt.com')
  })

  test('i18n toggle switches language', async ({ page }) => {
    await page.goto('/intro', { waitUntil: 'domcontentloaded' })
    const toggle = page.locator('.lang-toggle button')
    // Playwright Chrome defaults to en-US, so page starts in EN
    // Switch to KO
    await toggle.filter({ hasText: 'KO' }).click()
    await expect(page.locator('.hero-left h1')).toContainText('갈아탈 대안까지')
    // Switch back to EN
    await toggle.filter({ hasText: 'EN' }).click()
    await expect(page.locator('.hero-left h1')).toContainText('what to switch to')
  })

  test.describe('Korean browser (#2220)', () => {
    test.use({ locale: 'ko-KR' })
    test('opens in Korean', async ({ page }) => {
      await page.goto('/intro', { waitUntil: 'domcontentloaded' })
      await expect(page.locator('.hero-left h1')).toContainText('갈아탈 대안까지')
      await expect(page.locator('.lang-btn.active')).toHaveText('KO')
    })
  })

  test('flow animation elements exist', async ({ page }) => {
    await page.goto('/intro', { waitUntil: 'domcontentloaded' })
    for (const id of ['fw1', 'fw2', 'fw3', 'fw4']) {
      await expect(page.locator(`#${id}`)).toBeAttached()
    }
  })

  test('page-wrap wrapper has overflow-x:clip (not on html/body)', async ({ page }) => {
    await page.goto('/intro', { waitUntil: 'domcontentloaded' })
    // overflow-x must be on .page-wrap, not html/body (iOS IO compatibility)
    await expect(page.locator('.page-wrap')).toBeAttached()
    const wrapOverflow = await page.locator('.page-wrap').evaluate(el => getComputedStyle(el).overflowX)
    expect(wrapOverflow).toBe('clip')
    const htmlOverflow = await page.locator('html').evaluate(el => getComputedStyle(el).overflowX)
    expect(htmlOverflow).not.toBe('clip')
    expect(htmlOverflow).not.toBe('hidden')
  })

  test('flow steps get .show class via IntersectionObserver', async ({ page }) => {
    await page.goto('/intro', { waitUntil: 'domcontentloaded' })
    // Flow widget is in viewport on desktop — IO triggers .show (auto-retry)
    for (const id of ['fw1', 'fw2', 'fw3', 'fw4']) {
      await expect(page.locator(`#${id}`)).toHaveClass(/show/, { timeout: 5000 })
    }
  })

  test('flow steps have CSS keyframe animation when .show', async ({ page }) => {
    await page.goto('/intro', { waitUntil: 'domcontentloaded' })
    await expect(page.locator('#fw1')).toHaveClass(/show/, { timeout: 5000 })
    const fw1Anim = await page.locator('#fw1').evaluate(el => getComputedStyle(el).animationName)
    expect(fw1Anim).toContain('fc1')
  })

  test('mobile: hero-right has no fadeInUp animation', async ({ page }) => {
    await page.setViewportSize({ width: 375, height: 812 })
    await page.goto('/intro', { waitUntil: 'domcontentloaded' })
    const heroRight = page.locator('.hero-right')
    await expect(heroRight).toHaveCSS('animation-name', 'none')
    await expect(heroRight).toHaveCSS('opacity', '1')
  })

  test('fade-up sections become visible on scroll', async ({ page }) => {
    await page.goto('/intro', { waitUntil: 'domcontentloaded' })
    await page.locator('.features-section').scrollIntoViewIfNeeded()
    const featureCard = page.locator('.feature-card.fade-up').first()
    await expect(featureCard).toHaveClass(/visible/, { timeout: 5000 })
  })

  test('alerts section RSS channel badge copies the feed URL + restores its label (#434)', async ({ page, context }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write'])
    await page.goto('/intro', { waitUntil: 'domcontentloaded' })
    const rssBadge = page.locator('.alert-channels .ch-rss')
    await rssBadge.scrollIntoViewIfNeeded()
    await expect(rssBadge).toBeVisible()
    const label = rssBadge.locator('.rss-label')
    await rssBadge.click()
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('https://api.ai-watch.dev/feed.xml')
    await expect(label).toHaveText(/Copied ✓|복사됨 ✓/)
    // Restores to "RSS" after the 2s feedback window (guards the data-busy/reset path)
    await expect(label).toHaveText('RSS', { timeout: 4000 })
  })

  test('final CTA box offers a localized RSS subscribe link that copies the feed URL (#434)', async ({ page, context }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write'])
    await page.goto('/intro', { waitUntil: 'domcontentloaded' })
    const ctaRss = page.locator('.cta-rss button')
    const label = ctaRss.locator('.rss-label')
    await ctaRss.scrollIntoViewIfNeeded()

    // EN i18n wiring + copy + restore
    await page.locator('.lang-toggle button').filter({ hasText: 'EN' }).click()
    await expect(label).toHaveText('Copy RSS feed')
    await ctaRss.click()
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('https://api.ai-watch.dev/feed.xml')
    await expect(label).toHaveText('Copied ✓')
    await expect(label).toHaveText('Copy RSS feed', { timeout: 4000 }) // restores after the timeout

    // KO i18n wiring (pins the cta.rss key in both locales)
    await page.locator('.lang-toggle button').filter({ hasText: 'KO' }).click()
    await expect(label).toHaveText('RSS 피드 복사')
  })
})
