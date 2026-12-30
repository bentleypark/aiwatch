import { test, expect } from './fixtures.js'
import { waitForDataLoad, navigateVia } from './helpers.js'

const SLOT = 5 * 60_000
const service = (id, name, latency) => ({ id, name, category: 'api', provider: name, status: 'operational', latency, uptime30d: 99.9, calendarDays: 30, incidents: [] })
const SERVICES = [
  service('claude', 'Claude API', 900), service('openai', 'OpenAI API', 130), service('gemini', 'Gemini API', 60),
  service('xai', 'SpaceXSI API', 120), service('groq', 'GroqCloud', 200), service('luma', 'Luma (Dream Machine)', null),
  ...Array.from({ length: 24 }, (_, i) => service(`filler${i}`, `Filler ${i}`, 210 + i)),
]

// 6 hours of probes: Claude is 100 ms but its latest probe took 900; Luma stopped answering 2 hours ago.
function payload() {
  const last = Math.floor(Date.now() / SLOT) * SLOT
  const probe24h = Array.from({ length: 72 }, (_, i) => {
    const data = Object.fromEntries(SERVICES.map((s) => [s.id, { status: 401, rtt: s.id === 'claude' ? (i === 71 ? 900 : 100) : (s.latency ?? 400) }]))
    if (i >= 48) data.luma = { status: 0, rtt: -1 }
    return { t: new Date(last - (71 - i) * SLOT).toISOString(), data }
  })
  return { services: SERVICES, probe24h, lastUpdated: new Date().toISOString() }
}

async function open(page) {
  await page.route('**/api/status**', (route) => route.fulfill({ json: payload() }))
  await page.goto('/#latency')
  await expect(page.getByTestId('latency-row').first()).toBeVisible()
}

const row = (page, name) => page.getByTestId('latency-row').filter({ hasText: name })
const picks = (page) => page.getByTestId('latency-pick')

test.describe('Latency page', () => {
  test('without probe data it still lists the services', async ({ page }) => {
    await page.route('**/api/status**', (route) => route.abort())
    await page.goto('/')
    await waitForDataLoad(page)
    await navigateVia(page, 'Latency')
    await expect(row(page, 'Claude API')).toContainText('145 ms')
    await expect(page.getByText('Collecting data')).toBeVisible()
  })

  test('shows the 24h median beside the latest probe, and keeps a service that is not answering', async ({ page }) => {
    await open(page)
    await expect(row(page, 'Claude API')).toContainText('100 ms')
    await expect(row(page, 'Claude API')).toContainText('900 ms')
    await expect(page.getByTestId('latency-row').first()).toContainText('Luma')
    await expect(row(page, 'Luma')).toContainText('No response')
  })

  test('the summary cards and the sort follow the medians', async ({ page }) => {
    await open(page)
    const main = page.locator('main')
    await expect(main.getByText('60ms', { exact: true })).toBeVisible()
    await expect(main.getByText('400ms', { exact: true })).toBeVisible()
    await expect(main.getByText('30 services')).toBeVisible()
    const second = page.getByTestId('latency-row').nth(1)
    await expect(second).toContainText('Gemini API')
    await page.getByRole('combobox', { name: 'Sort' }).selectOption('slow')
    await expect(second).toContainText('Filler 23')
    await page.getByRole('combobox', { name: 'Sort' }).selectOption('name')
    await expect(page.getByTestId('latency-row').first()).toContainText('Claude API')
  })

  test('the chart draws the picked services in their colours, and failures in red', async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem('aiwatch-latency-services', '["claude","luma"]'))
    await open(page)
    const painted = () => page.locator('.latency-plot canvas').evaluate((canvas) => {
      const { data } = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height)
      const styles = getComputedStyle(document.documentElement)
      return ['--series-1', '--series-2', '--series-3', '--red'].map((name) => {
        const rgb = [1, 3, 5].map((i) => parseInt(styles.getPropertyValue(name).trim().slice(i, i + 2), 16))
        for (let p = 0; p < data.length; p += 4) if (data[p + 3] === 255 && rgb.every((v, i) => Math.abs(data[p + i] - v) < 3)) return true
        return false
      })
    })
    await expect.poll(painted).toEqual([true, true, false, true])
  })

  test('a short landscape screen pins nothing', async ({ page }) => {
    await page.setViewportSize({ width: 740, height: 360 })
    await open(page)
    await expect(page.locator('.latency-plot')).toHaveCSS('position', 'static')
  })

  test('every service name fits its row at narrow and mid widths', async ({ page }) => {
    await page.route('**/api/status**', (route) => route.abort())
    await page.goto('/#latency')
    await expect(row(page, 'Black Forest Labs (FLUX)')).toBeVisible()
    await page.evaluate(() => document.fonts.ready)
    for (const width of [320, 360, 375, 412, 768, 1024, 1280]) {
      await page.setViewportSize({ width, height: 812 })
      const { count, bad } = await page.getByTestId('latency-name').evaluateAll((names) => ({
        count: names.length,
        bad: names.filter((n) => n.scrollWidth > n.clientWidth || n.offsetHeight > 36).map((n) => `${n.textContent} ${n.clientWidth}px ${n.offsetHeight}px`),
      }))
      expect(count).toBeGreaterThan(20)
      expect(bad, `${width}px`).toEqual([])
    }
  })

  test('a stored service that is no longer listed is dropped', async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem('aiwatch-latency-services', '["gone","claude"]'))
    await open(page)
    await expect(picks(page)).toHaveCount(1)
    await expect(picks(page)).toContainText('Claude API')
    await expect(page.getByText('It is not how fast the AI generates an answer', { exact: false })).toBeVisible()
  })

  for (const viewport of [{ width: 375, height: 700 }, { width: 820, height: 1180 }, { width: 1200, height: 700 }]) {
    test(`keyboard focus is never under the pinned chart at ${viewport.width}x${viewport.height}`, async ({ page }) => {
      await page.setViewportSize(viewport)
      await open(page)
      await expect(page.locator('.latency-plot canvas')).toBeVisible()
      await page.getByTestId('latency-row').first().getByRole('button').first().focus()
      const covered = []
      for (const [key, presses] of [['Tab', 40], ['Shift+Tab', 44]]) {
        for (let i = 0; i < presses; i++) {
          await page.keyboard.press(key)
          await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))))
          const hidden = await page.evaluate(() => {
            const { x, y, width, height } = document.activeElement.getBoundingClientRect()
            return document.elementFromPoint(x + width / 2, y + height / 2)?.closest('.latency-plot') ? document.activeElement.textContent || document.activeElement.tagName : null
          })
          if (hidden != null) covered.push(`${key} ${i} ${hidden}`)
        }
      }
      expect(covered).toEqual([])
    })

    test(`keyboard focus moved from a row scrolled off the top lands in view at ${viewport.width}x${viewport.height}`, async ({ page }) => {
      await page.setViewportSize(viewport)
      await open(page)
      const start = row(page, 'Filler 12').getByRole('button').first()
      const covered = []
      for (const key of ['Tab', 'Shift+Tab']) {
        for (const top of [-40, 0, 20, 60]) {
          await start.focus()
          await start.evaluate((el, y) => window.scrollBy(0, el.getBoundingClientRect().top - y), top)
          await page.keyboard.press(key)
          await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))))
          const hidden = await page.evaluate(() => {
            const el = document.activeElement
            const { x, y, width, height } = el.getBoundingClientRect()
            return !el.contains(document.elementFromPoint(x + width / 2, y + height / 2))
          })
          if (hidden) covered.push(`${key} from ${top}`)
        }
      }
      expect(covered).toEqual([])
    })

    test(`coming back to the browser tab keeps the scroll position at ${viewport.width}x${viewport.height}`, async ({ page }) => {
      await page.addInitScript(() => localStorage.setItem('aiwatch-cookie-consent', 'denied'))
      await page.setViewportSize(viewport)
      await open(page)
      await page.getByRole('searchbox').click()
      await page.evaluate(() => window.scrollBy(0, 700))
      const before = await page.evaluate(() => window.scrollY)
      await page.evaluate(() => document.activeElement.dispatchEvent(new FocusEvent('focusin', { bubbles: true })))
      await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))))
      expect(await page.evaluate(() => window.scrollY)).toBe(before)
    })

    for (const [before, act] of [
      ['nothing picked', () => {}],
      ['the search box', (page) => page.getByRole('searchbox').click()],
      ['the sort menu', async (page) => { await page.getByRole('combobox', { name: 'Sort' }).click(); await page.keyboard.press('Escape') }],
    ]) {
      test(`a row clicked right under the chart is picked and stays in view at ${viewport.width}x${viewport.height}, after ${before}`, async ({ page }) => {
        await page.addInitScript(() => localStorage.setItem('aiwatch-cookie-consent', 'denied'))
        if (before === 'nothing picked') await page.addInitScript(() => localStorage.setItem('aiwatch-latency-services', '[]'))
        await page.setViewportSize(viewport)
        await open(page)
        await act(page)
        const target = row(page, 'Filler 12').getByRole('button').first()
        await target.evaluate((el) => {
          window.scrollTo(0, 400)
          window.scrollBy(0, el.getBoundingClientRect().top - document.querySelector('.latency-plot').getBoundingClientRect().bottom - 4)
        })
        const { x, y, height } = await target.boundingBox()
        await page.mouse.move(x + 40, y + height / 2)
        await page.mouse.down()
        await page.waitForTimeout(80)
        await page.mouse.up()
        await expect(target).toHaveAttribute('aria-pressed', 'true')
        await expect(page.locator('.latency-plot canvas')).toBeVisible()
        expect(await target.evaluate((el) => {
          const r = el.getBoundingClientRect()
          return el.contains(document.elementFromPoint(r.x + 40, r.y + r.height / 2))
        })).toBe(true)
      })
    }
  }

  test('any service can be picked for the trend, and the choice survives a reload', async ({ page }) => {
    await open(page)
    await expect(picks(page)).toHaveCount(4)
    await page.getByRole('searchbox').fill('luma')
    await expect(page.getByTestId('latency-row')).toHaveCount(1)
    await row(page, 'Luma').getByRole('button', { name: /No response/ }).click()
    await expect(row(page, 'Luma').getByRole('button', { name: /No response/ })).toHaveAttribute('aria-pressed', 'true')
    await expect(picks(page)).toHaveCount(4)
    await expect(picks(page).filter({ hasText: 'Claude API' })).toHaveCount(0)
    await expect(picks(page).filter({ hasText: 'Luma' })).toContainText('Failed checks: 24')
    await page.reload()
    await expect(picks(page).filter({ hasText: 'Luma' })).toBeVisible()
    for (let left = 4; left > 0; left--) {
      await picks(page).first().click()
      await expect(picks(page)).toHaveCount(left - 1)
    }
    await expect(page.getByText('Pick a service from the list')).toBeVisible()
  })

  test('the arrow on a row opens the service page', async ({ page }) => {
    await open(page)
    await page.getByRole('button', { name: 'GroqCloud details' }).click()
    await expect(page).toHaveURL(/#groq$/)
  })

  for (const [name, viewport, top] of [['a phone', { width: 320, height: 812 }, 48], ['a tablet', { width: 820, height: 900 }, 82], ['a desktop', { width: 1280, height: 600 }, 96]]) {
    test(`the chart stays in view while the list scrolls on ${name}`, async ({ page }) => {
      await page.setViewportSize(viewport)
      await open(page)
      const pinned = page.locator(viewport.width < 1280 ? '.latency-plot' : '.latency-trend')
      await expect(page.locator('.latency-plot canvas')).toBeVisible()
      const before = (await pinned.boundingBox()).y
      expect(before).toBeGreaterThan(top + 20)
      await page.evaluate((by) => window.scrollBy(0, by), before - top + 20)
      await expect.poll(async () => Math.round((await pinned.boundingBox()).y)).toBe(top)
      expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0)
    })
  }

  test('the Overview card says the latest probe failed, on desktop and mobile', async ({ page }) => {
    await page.route('**/api/status**', (route) => route.fulfill({ json: payload() }))
    await page.goto('/')
    const card = page.getByTestId('service-card').filter({ hasText: 'Luma' })
    await expect(card.getByText('No response', { exact: true })).toBeVisible()
    await page.setViewportSize({ width: 375, height: 812 })
    await expect(card.getByText('API: No response')).toBeVisible()
    await expect(page.getByTestId('service-card').filter({ hasText: 'GroqCloud' }).getByText(/^API: /)).toHaveCount(0)
  })
})
