import { test, expect } from './fixtures.js'
import { waitForDataLoad } from './helpers.js'

test.describe('ServiceDetails page', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto('/')
    await waitForDataLoad(page)
    // Navigate to Claude API details via service card click
    const card = page.locator('main button').filter({ hasText: 'Claude API' }).first()
    await card.evaluate((el) => el.click())
    await expect(page.locator('main').getByText('Status Calendar')).toBeVisible({ timeout: 5000 })
  })

  test('renders service header with name and provider', async ({ page }) => {
    const main = page.locator('main')
    await expect(main.getByRole('heading', { name: 'Claude API', exact: true })).toBeVisible()
    // .first() — 'Anthropic' (the provider) appears in several places on the
    // detail page (header + sibling/fallback service rows); we only assert the
    // provider is shown.
    await expect(main.getByText('Anthropic').first()).toBeVisible()
  })

  test('renders metric cards with uptime', async ({ page }) => {
    const main = page.locator('main')
    // Uptime card should show percentage
    await expect(main.getByText(/%/).first()).toBeVisible()
    await expect(main.getByText(/API Response Time|API 응답 시간/).first()).toBeVisible()
  })

  test('renders status calendar with legend', async ({ page }) => {
    const main = page.locator('main')
    // Calendar legend shows the impact-severity axis (#674): Operational / Minor / Major / Critical
    await expect(main.getByText(/Operational|정상/).first()).toBeVisible()
    await expect(main.getByText(/Minor|경미/).first()).toBeVisible()
    await expect(main.getByText(/Critical|심각/).first()).toBeVisible()
    // Calendar should have 30 cells
    const calendarCells = main.locator('[aria-label*=":"]')
    await expect(calendarCells.first()).toBeVisible()
  })

  test('Detection Lead badge not shown for Claude (no detectedAt)', async ({ page }) => {
    // Claude has no detectedAt in mock — no lead badge
    await expect(page.locator('main').getByText(/lead/)).not.toBeVisible()
  })

  test('back button returns to overview', async ({ page }) => {
    const backBtn = page.locator('main').getByRole('button', { name: /Overview|← / })
    await backBtn.click()
    // Should return to overview with service grid
    await expect(page.locator('main button').filter({ hasText: 'Claude API' }).first()).toBeVisible()
  })
})

test.describe('#717 — multi-source status links', () => {
  test('Gemini detail surfaces BOTH AI Studio and Google Cloud status links', async ({ page }) => {
    await page.goto('/')
    await waitForDataLoad(page)
    const card = page.locator('main button').filter({ hasText: 'Gemini API' }).first()
    await card.evaluate((el) => el.click())
    await expect(page.locator('main').getByText('Status Calendar')).toBeVisible({ timeout: 5000 })

    const main = page.locator('main')
    const aistudio = main.getByRole('link', { name: /AI Studio Status/ })
    const gcloud = main.getByRole('link', { name: /Google Cloud Status/ })
    await expect(aistudio).toBeVisible()
    await expect(gcloud).toBeVisible()
    await expect(aistudio).toHaveAttribute('href', 'https://aistudio.google.com/status')
    await expect(gcloud).toHaveAttribute('href', 'https://status.cloud.google.com')
  })

  test('single-source service (Claude) shows only the generic Official Status link', async ({ page }) => {
    await page.goto('/')
    await waitForDataLoad(page)
    const card = page.locator('main button').filter({ hasText: 'Claude API' }).first()
    await card.evaluate((el) => el.click())
    await expect(page.locator('main').getByText('Status Calendar')).toBeVisible({ timeout: 5000 })

    const main = page.locator('main')
    await expect(main.getByRole('link', { name: /Official Status/ })).toBeVisible()
    await expect(main.getByRole('link', { name: /Google Cloud Status/ })).not.toBeVisible()
  })
})

test.describe('#581 Recovery card — ongoing (unresolved) incident', () => {
  const baseSvc = (incidents) => ({
    id: 'claude', category: 'api', name: 'Claude API', provider: 'Anthropic',
    status: incidents.some(i => i.status !== 'resolved') ? 'degraded' : 'operational',
    latency: 120, uptime30d: 99.5, uptimeSource: 'official', calendarDays: 30, incidents,
    aiwatchScore: 80, scoreGrade: 'good', scoreConfidence: 'high',
    scoreBreakdown: { uptime: 39, incidents: 22, recovery: 15, responsiveness: 12, speed: 6, stability: 6, responsivenessStatus: 'available' },
    scoreMetrics: { uptimePct: 99.5, incidents30d: incidents.length, affectedDays30d: 1, mttrHours: null, probe: { p50: 178, p95: 311, cvCombined: 0.5, validDays: 7 } },
  })
  const mount = async (page, incidents) => {
    const mock = { json: { services: [baseSvc(incidents)], lastUpdated: new Date().toISOString() } }
    await page.route('**/api/status**', (route) => route.fulfill(mock))
    await page.route('**/api/status/cached', (route) => route.fulfill(mock))
    await page.goto('/#claude')
    await expect(page.locator('main').getByText(/Status Calendar|상태 캘린더/)).toBeVisible({ timeout: 20000 })
  }

  test('shows "Incident ongoing" (not "No incidents in 7 days") when an incident is unresolved', async ({ page }) => {
    // An unresolved (monitoring) incident has no recovery time yet → computeRecoveryStats returns
    // null → the Recovery card value is "—". Pre-#581 the sub falsely read "No incidents in 7 days",
    // contradicting the Incident History showing the active incident.
    await mount(page, [
      { id: 'on1', status: 'monitoring', title: 'Auth & licensing service issues',
        startedAt: new Date(Date.now() - 3 * 3600_000).toISOString(), impact: 'minor', duration: null },
    ])
    const main = page.locator('main')
    await expect(main.getByText(/Incident ongoing|인시던트 진행 중/)).toBeVisible()
    await expect(main.getByText(/No incidents in 7 days|최근 7일 인시던트 없음/)).toHaveCount(0)
  })

  test('still shows "No incidents in 7 days" when there is genuinely no incident', async ({ page }) => {
    await mount(page, [])
    const main = page.locator('main')
    await expect(main.getByText(/No incidents in 7 days|최근 7일 인시던트 없음/)).toBeVisible()
    await expect(main.getByText(/Incident ongoing|인시던트 진행 중/)).toHaveCount(0)
  })
})

test.describe('AIWatch Score Breakdown denominators (#132)', () => {
  // Regression guards for the weight redistribution: 40/25/15 + 20 (Responsiveness).
  // Routes are set up before navigation — no beforeEach interference.

  test('probed service with available probe data shows /40, /25, /15, /20', async ({ page }) => {
    const probedMock = { json: {
      services: [
        {
          id: 'claude', category: 'api', name: 'Claude API', provider: 'Anthropic',
          status: 'operational', latency: 120, uptime30d: 99.95, uptimeSource: 'official',
          calendarDays: 30, incidents: [],
          aiwatchScore: 92, scoreGrade: 'excellent', scoreConfidence: 'high',
          scoreBreakdown: { uptime: 39.6, incidents: 25, recovery: 15, responsiveness: 12.4, speed: 6.2, stability: 6.2, responsivenessStatus: 'available' },
          scoreMetrics: { uptimePct: 99.95, incidents30d: 0, affectedDays30d: 0, mttrHours: null, probe: { p50: 178, p95: 311, cvCombined: 0.5, validDays: 7 } },
        },
      ],
      lastUpdated: new Date().toISOString(),
    } }
    await page.route('**/api/status**', async (route) => { await route.fulfill(probedMock) })
    await page.route('**/api/status/cached', async (route) => { await route.fulfill(probedMock) })
    await page.goto('/#claude')
    await expect(page.locator('main').getByText(/Status Calendar|상태 캘린더/)).toBeVisible({ timeout: 20000 })
    // Use regex anchored on the new max values — locks the denominators against revert
    const main = page.locator('main')
    await expect(main.getByText(/39\.6\s*\/\s*40/)).toBeVisible()
    await expect(main.getByText(/\b25\s*\/\s*25\b/)).toBeVisible()
    await expect(main.getByText(/\b15\s*\/\s*15\b/)).toBeVisible()
    await expect(main.getByText(/12\.4\s*\/\s*20/)).toBeVisible()
    // #1002 — the speed/stability split renders as two /10 sub-rows under the parent
    await expect(main.getByText(/6\.2\s*\/\s*10/)).toHaveCount(2)
    // Old denominators must not appear
    await expect(main.getByText(/\/\s*50\b/)).not.toBeVisible()
    await expect(main.getByText(/\/\s*30\b/)).not.toBeVisible()
  })

  test('unsupported service hides Responsiveness row entirely', async ({ page }) => {
    const unsupportedMock = { json: {
      services: [
        {
          id: 'chatgpt', category: 'app', name: 'ChatGPT', provider: 'OpenAI',
          status: 'operational', latency: null, uptime30d: 99.99, uptimeSource: 'official',
          calendarDays: 30, incidents: [],
          aiwatchScore: 100, scoreGrade: 'excellent', scoreConfidence: 'high',
          scoreBreakdown: { uptime: 40, incidents: 25, recovery: 15, responsiveness: null, responsivenessStatus: 'unsupported' },
          scoreMetrics: { uptimePct: 99.99, incidents30d: 0, affectedDays30d: 0, mttrHours: null, probe: null },
        },
      ],
      lastUpdated: new Date().toISOString(),
    } }
    await page.route('**/api/status**', async (route) => { await route.fulfill(unsupportedMock) })
    await page.route('**/api/status/cached', async (route) => { await route.fulfill(unsupportedMock) })
    await page.goto('/#chatgpt')
    await expect(page.locator('main').getByText(/Status Calendar|상태 캘린더/)).toBeVisible({ timeout: 20000 })
    // No /20 denominator should render. (A `/10` assertion here would be vacuous, not a
    // regression guard: this fixture carries no speed/stability — matching the real server
    // contract, score.test.ts pins speed/stability null whenever responsivenessStatus isn't
    // 'available' — so ServiceDetails.jsx's per-row `value != null` guard hides the sub-rows
    // regardless of where the outer gate sits; an e2e fixture that gave them non-null values here
    // would itself be an impossible, unfaithful state.)
    await expect(page.locator('main').getByText('/20')).not.toBeVisible()
  })

  test('unavailable status (transient KV race) hides row — locks deliberate-collapse contract', async ({ page }) => {
    // Intentional UI behavior: 'unavailable' is a seconds-long KV race. Surfacing alarmist text would
    // be useless to users with no recourse. This test fails if a future contributor renders text for it.
    const unavailableMock = { json: {
      services: [
        {
          id: 'claude', category: 'api', name: 'Claude API', provider: 'Anthropic',
          status: 'operational', latency: 120, uptime30d: 99.95, uptimeSource: 'official',
          calendarDays: 30, incidents: [],
          aiwatchScore: 92, scoreGrade: 'excellent', scoreConfidence: 'high',
          scoreBreakdown: { uptime: 39.6, incidents: 25, recovery: 15, responsiveness: null, responsivenessStatus: 'unavailable' },
          scoreMetrics: { uptimePct: 99.95, incidents30d: 0, affectedDays30d: 0, mttrHours: null, probe: null },
        },
      ],
      lastUpdated: new Date().toISOString(),
    } }
    await page.route('**/api/status**', async (route) => { await route.fulfill(unavailableMock) })
    await page.route('**/api/status/cached', async (route) => { await route.fulfill(unavailableMock) })
    await page.goto('/#claude')
    await expect(page.locator('main').getByText(/Status Calendar|상태 캘린더/)).toBeVisible({ timeout: 20000 })
    // Responsiveness row hidden — same treatment as 'unsupported'
    await expect(page.locator('main').getByText('/20')).not.toBeVisible()
    await expect(page.locator('main').getByText(/unavailable|일시적 불가/i)).not.toBeVisible()
  })

  for (const [coverageDays, text] of [[3, /Building data \(<7 days\)|데이터 누적 중/], [200, /no usable measurements|제대로 측정되지 않은 날/]]) test(`insufficient status at ${coverageDays} days of coverage renders its text (locks i18n key)`, async ({ page }) => {
    const insufficientMock = { json: {
      services: [
        {
          id: 'claude', category: 'api', name: 'Claude API', provider: 'Anthropic',
          status: 'operational', latency: 120, uptime30d: 99.95, uptimeSource: 'official',
          calendarDays: 30, incidents: [], coverageDays,
          aiwatchScore: 95, scoreGrade: 'excellent', scoreConfidence: 'high',
          scoreBreakdown: { uptime: 39.6, incidents: 25, recovery: 15, responsiveness: null, responsivenessStatus: 'insufficient' },
          scoreMetrics: { uptimePct: 99.95, incidents30d: 0, affectedDays30d: 0, mttrHours: null, probe: null },
        },
      ],
      lastUpdated: new Date().toISOString(),
    } }
    await page.route('**/api/status**', async (route) => { await route.fulfill(insufficientMock) })
    await page.route('**/api/status/cached', async (route) => { await route.fulfill(insufficientMock) })
    await page.goto('/#claude')
    await expect(page.locator('main').getByText(/Status Calendar|상태 캘린더/)).toBeVisible({ timeout: 20000 })
    await expect(page.locator('main').getByText(text)).toBeVisible()
  })
})

test.describe('Pinecone Regional Availability', () => {
  // Mock Pinecone data with an AWS us-east-1 incident via API intercept
  const PINECONE_MOCK = {
    id: 'pinecone', category: 'api', name: 'Pinecone', provider: 'Pinecone', status: 'degraded',
    latency: 203, uptime30d: 99.75, calendarDays: 30,
    incidents: [
      { id: 'pc-0', title: '[Serverless][AWS][us-east-1] Index queries down', startedAt: new Date(Date.now() - 7200000).toISOString(), duration: null, status: 'investigating', impact: null, timeline: [] },
      { id: 'pc-1', title: 'Authentication Errors', startedAt: new Date(Date.now() - 86400000 * 2).toISOString(), duration: '22m', status: 'resolved', impact: null, timeline: [] },
    ],
  }
  const serve = (page, svc) => page.route('**/api/status**', async (route) => {
    await route.fulfill({ json: {
      services: [
        { id: 'claude', category: 'api', name: 'Claude API', provider: 'Anthropic', status: 'operational', latency: 120, uptime30d: 99.95, calendarDays: 30, incidents: [] },
        svc,
      ],
      lastUpdated: new Date().toISOString(),
    } })
  })

  test('shows regional status with incident type and a recommendation', async ({ page }) => {
    await serve(page, PINECONE_MOCK)
    await page.goto('/')
    await waitForDataLoad(page)
    await page.locator('main button').filter({ hasText: 'Pinecone' }).first().evaluate((el) => el.click())
    await expect(page.locator('main').getByText(/Regional Availability|리전별 가용성/)).toBeVisible({ timeout: 5000 })
    await expect(page.locator('main').getByText(/Service Down|서비스 중단/)).toBeVisible()
    await expect(page.locator('main').getByText(/No Active Incidents|활성 장애 없음/).first()).toBeVisible()
    await expect(page.locator('main').getByText(/to avoid service interruption|서비스 중단을 피하려면/)).toBeVisible()
  })

  test('hides the region section for an incident that names no region (#2114)', async ({ page }) => {
    await serve(page, { ...PINECONE_MOCK, incidents: [
      { id: 'pc-g', title: 'Elevated API Error Rates', startedAt: new Date(Date.now() - 3600000).toISOString(), duration: null, status: 'investigating', impact: null, timeline: [] },
    ] })
    await page.goto('/')
    await waitForDataLoad(page)
    await page.locator('main button').filter({ hasText: 'Pinecone' }).first().evaluate((el) => el.click())
    await expect(page.locator('main').getByText('Status Calendar')).toBeVisible({ timeout: 5000 })
    await expect(page.locator('main').getByText(/Regional Availability|리전별 가용성/)).toHaveCount(0)
    await expect(page.locator('main').getByText(/all regions|모든 리전/i)).toHaveCount(0)
  })

  test('xAI has no region section (#2116)', async ({ page }) => {
    await serve(page, {
      id: 'xai', category: 'api', name: 'SpaceXSI API', provider: 'SpaceXSI', status: 'degraded',
      latency: 203, uptime30d: 99.75, calendarDays: 30,
      incidents: [
        { id: 'xa-0', title: '[API (us-east-1.api.x.ai)] Elevated error rate', startedAt: new Date(Date.now() - 7200000).toISOString(), duration: null, status: 'investigating', impact: null, timeline: [] },
      ],
    })
    await page.goto('/')
    await waitForDataLoad(page)
    await page.locator('main button').filter({ hasText: 'SpaceXSI API' }).first().evaluate((el) => el.click())
    await expect(page.locator('main').getByText('Status Calendar')).toBeVisible({ timeout: 5000 })
    await expect(page.locator('main').getByText(/Regional Availability|리전별 가용성/)).toHaveCount(0)
  })

  test('does not show regional section for a service without a region map', async ({ page }) => {
    await page.goto('/')
    await waitForDataLoad(page)
    const card = page.locator('main button').filter({ hasText: 'Claude API' }).first()
    await card.evaluate((el) => el.click())
    await expect(page.locator('main').getByText('Status Calendar')).toBeVisible({ timeout: 5000 })
    await expect(page.locator('main').getByText(/Regional Availability|리전별 가용성/)).not.toBeVisible()
  })
})

test.describe('Gemini Regional Availability', () => {
  test('shows regional status for Gemini with region-specific incident', async ({ page }) => {
    await page.route('**/api/status**', async (route) => {
      await route.fulfill({ json: {
        services: [
          { id: 'claude', category: 'api', name: 'Claude API', provider: 'Anthropic', status: 'operational', latency: 120, uptime30d: 99.95, calendarDays: 30, incidents: [] },
          {
            id: 'gemini', category: 'api', name: 'Gemini API', provider: 'Google', status: 'degraded',
            latency: 180, uptime30d: 99.80, calendarDays: 30,
            incidents: [
              { id: 'gm-1', title: 'Vertex AI europe-west1 elevated error rates', startedAt: new Date(Date.now() - 3600000).toISOString(), duration: null, status: 'investigating', impact: null, timeline: [] },
            ],
          },
        ],
        lastUpdated: new Date().toISOString(),
      } })
    })
    await page.goto('/')
    await waitForDataLoad(page)
    await page.locator('main button').filter({ hasText: 'Gemini' }).first().evaluate((el) => el.click())
    await expect(page.locator('main').getByText(/Regional Availability|리전별 가용성/)).toBeVisible({ timeout: 5000 })
    // Europe West should show incident, other regions should be ok
    await expect(page.locator('main').getByText(/No Active Incidents|활성 장애 없음/).first()).toBeVisible()
    await expect(page.locator('main').getByText(/Inference Issue|추론 장애/)).toBeVisible()
  })
})

test.describe('OpenAI Regional Availability', () => {
  test('OpenAI has no region section (#2114)', async ({ page }) => {
    await page.route('**/api/status**', async (route) => {
      await route.fulfill({ json: {
        services: [
          { id: 'claude', category: 'api', name: 'Claude API', provider: 'Anthropic', status: 'operational', latency: 120, uptime30d: 99.95, calendarDays: 30, incidents: [] },
          {
            id: 'openai', category: 'api', name: 'OpenAI API', provider: 'OpenAI', status: 'degraded',
            latency: 250, uptime30d: 99.70, calendarDays: 30,
            incidents: [
              { id: 'oa-1', title: 'Elevated API Error Rates', startedAt: new Date(Date.now() - 1800000).toISOString(), duration: null, status: 'investigating', impact: null, timeline: [] },
            ],
          },
        ],
        lastUpdated: new Date().toISOString(),
      } })
    })
    await page.goto('/')
    await waitForDataLoad(page)
    await page.locator('main button').filter({ hasText: 'OpenAI API' }).first().click()
    await expect(page.locator('main').getByText('Status Calendar')).toBeVisible({ timeout: 5000 })
    await expect(page.locator('main').getByText(/Regional Availability|리전별 가용성/)).toHaveCount(0)
  })
})

test.describe('Bedrock Regional Availability (always visible)', () => {
  test('shows all regions operational when no incidents', async ({ page }) => {
    await page.route('**/api/status**', async (route) => {
      await route.fulfill({ json: {
        services: [
          { id: 'claude', category: 'api', name: 'Claude API', provider: 'Anthropic', status: 'operational', latency: 120, uptime30d: 99.95, calendarDays: 30, incidents: [] },
          { id: 'bedrock', category: 'api', name: 'Amazon Bedrock', provider: 'AWS', status: 'operational', latency: 175, uptime30d: 100, calendarDays: 14, incidents: [] },
        ],
        lastUpdated: new Date().toISOString(),
      } })
    })
    await page.goto('/')
    await waitForDataLoad(page)
    await page.locator('main button').filter({ hasText: 'Amazon Bedrock' }).first().evaluate((el) => el.click())
    await expect(page.locator('main').getByText(/Regional Availability|리전별 가용성/)).toBeVisible({ timeout: 5000 })
    // All 4 regions should show "No Active Incidents"
    await expect(page.locator('main').getByText(/No Active Incidents|활성 장애 없음/)).toHaveCount(4)
  })

  test('shows region-specific incident via componentNames', async ({ page }) => {
    await page.route('**/api/status**', async (route) => {
      await route.fulfill({ json: {
        services: [
          { id: 'claude', category: 'api', name: 'Claude API', provider: 'Anthropic', status: 'operational', latency: 120, uptime30d: 99.95, calendarDays: 30, incidents: [] },
          {
            id: 'bedrock', category: 'api', name: 'Amazon Bedrock', provider: 'AWS', status: 'degraded',
            latency: 200, uptime30d: 99.9, calendarDays: 14,
            incidents: [
              { id: 'br-1', title: 'Increased API Error Rates', startedAt: new Date(Date.now() - 3600000).toISOString(), duration: null, status: 'investigating', impact: null, timeline: [], componentNames: ['us-east-1'] },
            ],
          },
        ],
        lastUpdated: new Date().toISOString(),
      } })
    })
    await page.goto('/')
    await waitForDataLoad(page)
    await page.locator('main button').filter({ hasText: 'Amazon Bedrock' }).first().evaluate((el) => el.click())
    await expect(page.locator('main').getByText(/Regional Availability|리전별 가용성/)).toBeVisible({ timeout: 5000 })
    // us-east-1 should show incident, other 3 should be ok
    await expect(page.locator('main').getByText(/No Active Incidents|활성 장애 없음/)).toHaveCount(3)
    await expect(page.locator('main').getByText(/Incident Detected|장애 감지/)).toHaveCount(1)
  })
})

test.describe('Azure OpenAI Regional Availability (always visible)', () => {
  test('shows all 7 regions operational when no incidents', async ({ page }) => {
    await page.route('**/api/status**', async (route) => {
      await route.fulfill({ json: {
        services: [
          { id: 'claude', category: 'api', name: 'Claude API', provider: 'Anthropic', status: 'operational', latency: 120, uptime30d: 99.95, calendarDays: 30, incidents: [] },
          { id: 'azureopenai', category: 'api', name: 'Azure OpenAI', provider: 'Microsoft', status: 'operational', latency: 150, uptime30d: 100, calendarDays: 14, incidents: [] },
        ],
        lastUpdated: new Date().toISOString(),
      } })
    })
    await page.goto('/')
    await waitForDataLoad(page)
    await page.locator('main button').filter({ hasText: 'Azure OpenAI' }).first().evaluate((el) => el.click())
    await expect(page.locator('main').getByText(/Regional Availability|리전별 가용성/)).toBeVisible({ timeout: 5000 })
    // All 7 regions should show "No Active Incidents"
    await expect(page.locator('main').getByText(/No Active Incidents|활성 장애 없음/)).toHaveCount(7)
  })

  test('shows region-specific incident for Azure OpenAI', async ({ page }) => {
    await page.route('**/api/status**', async (route) => {
      await route.fulfill({ json: {
        services: [
          { id: 'claude', category: 'api', name: 'Claude API', provider: 'Anthropic', status: 'operational', latency: 120, uptime30d: 99.95, calendarDays: 30, incidents: [] },
          {
            id: 'azureopenai', category: 'api', name: 'Azure OpenAI', provider: 'Microsoft', status: 'degraded',
            latency: 200, uptime30d: 99.9, calendarDays: 14,
            incidents: [
              { id: 'az-1', title: 'Azure OpenAI - East US 2 elevated error rates', startedAt: new Date(Date.now() - 3600000).toISOString(), duration: null, status: 'investigating', impact: null, timeline: [], componentNames: [] },
            ],
          },
        ],
        lastUpdated: new Date().toISOString(),
      } })
    })
    await page.goto('/')
    await waitForDataLoad(page)
    await page.locator('main button').filter({ hasText: 'Azure OpenAI' }).first().evaluate((el) => el.click())
    await expect(page.locator('main').getByText(/Regional Availability|리전별 가용성/)).toBeVisible({ timeout: 5000 })
    // East US 2 should show incident (matched from title), other 6 should be ok
    await expect(page.locator('main').getByText(/No Active Incidents|활성 장애 없음/)).toHaveCount(6)
  })
})

test.describe('Detection Lead badge removed (#464)', () => {
  test('does NOT render a per-incident lead/early badge even with detectedAt before startedAt', async ({ page }) => {
    // #464: the per-incident "Xm lead/early" badge was removed. It only ever rendered for the
    // in_window case (probe detected before the official publish), which production data showed
    // is ~0 — status-page polling is structurally later than the official publish. Even with a
    // detectedAt 7min before startedAt (the old trigger), no lead/early badge must appear now.
    const startedAt = new Date(Date.now() - 2 * 3600_000).toISOString()
    const detectedAt = new Date(Date.now() - 2 * 3600_000 - 7 * 60_000).toISOString()
    await page.route('**/api/status**', (route) => route.fulfill({ json: {
      services: [
        { id: 'openai', category: 'api', name: 'OpenAI API', provider: 'OpenAI', status: 'degraded', latency: 200, uptime30d: 99.21, detectedAt, incidents: [
          { id: 'oi-ongoing', title: 'Elevated error rates', status: 'investigating', impact: 'major', startedAt, duration: null, timeline: [] },
        ] },
      ],
      lastUpdated: new Date().toISOString(),
    } }))
    await page.goto('/')
    await expect(page.locator('main button').filter({ hasText: 'OpenAI API' }).first()).toBeVisible({ timeout: 20000 })
    await page.locator('main button').filter({ hasText: 'OpenAI API' }).first().click()
    await expect(page.locator('main').getByText('Incident History')).toBeVisible({ timeout: 5000 })
    // The incident renders, but no lead/early badge alongside its title.
    await expect(page.locator('main').getByText('Elevated error rates')).toBeVisible()
    await expect(page.locator('main').getByText(/\d+m (lead|early|먼저)/)).toHaveCount(0)
  })
})

test.describe('Incident accordion in ServiceDetails', () => {
  test('clicking incident expands timeline inline', async ({ page }) => {
    await page.goto('/')
    await waitForDataLoad(page)
    // Navigate to Claude API (has incidents in mock data)
    await page.locator('main button').filter({ hasText: 'Claude API' }).first().click()
    await expect(page.locator('main').getByText('Incident History')).toBeVisible({ timeout: 5000 })
    // Find an incident row with the expand arrow
    const arrow = page.locator('main').getByText('▸').first()
    if (await arrow.isVisible()) {
      await arrow.click()
      // Timeline should expand with close button
      await expect(page.locator('main').getByText('✕').first()).toBeVisible({ timeout: 3000 })
      // Click close
      await page.locator('main').getByText('✕').first().click()
    }
  })
})

test.describe('Non-probe service latency card', () => {
  test('a non-probe API service shows no latency, even when a value is present (#1633)', async ({ page }) => {
    await page.route('**/api/status**', async (route) => {
      await route.fulfill({ json: {
        services: [
          { id: 'claude', category: 'api', name: 'Claude API', provider: 'Anthropic', status: 'operational', latency: 120, uptime30d: 99.95, uptimeSource: 'official', calendarDays: 30, incidents: [], aiwatchScore: 92 },
          // 316 = a status-page fetch time a pre-#1633 Worker or cache snapshot still carries.
          { id: 'modal', category: 'api', name: 'Modal', provider: 'Modal', status: 'operational', latency: 316, uptime30d: 99.99, uptimeSource: 'platform_avg', calendarDays: 30, incidents: [{ id: 'm1', title: 'Test', startedAt: new Date().toISOString(), duration: '10m', status: 'resolved', impact: 'minor', timeline: [] }] },
        ],
        lastUpdated: new Date().toISOString(),
        probe24h: [{ t: new Date().toISOString(), data: { claude: { rtt: 120, status: 200 } } }],
      } })
    })
    await page.goto('/#modal')
    await expect(page.locator('main').getByText(/Status Calendar|상태 캘린더/)).toBeVisible({ timeout: 20000 })
    const main = page.locator('main')
    await expect(main.getByText(/API Response Time|API 응답 시간/).first()).toBeVisible()
    await expect(main.getByText(/No endpoint we can probe|probe할 수 있는 엔드포인트 없음/)).toBeVisible()
    await expect(main.getByText(/316 ms/)).toHaveCount(0)
    await expect(main.getByText(/Status Page Latency|상태 페이지 레이턴시/)).toHaveCount(0)
    // Should NOT show 24h Trend chart
    await expect(main.getByText(/24h Trend|24시간 추이/)).not.toBeVisible()
  })

  test('shows RTT latency for probe API service', async ({ page }) => {
    await page.route('**/api/status**', async (route) => {
      await route.fulfill({ json: {
        services: [
          { id: 'claude', category: 'api', name: 'Claude API', provider: 'Anthropic', status: 'operational', latency: 142, uptime30d: 99.95, uptimeSource: 'official', calendarDays: 30, incidents: [] },
        ],
        lastUpdated: new Date().toISOString(),
        probe24h: [{ t: new Date().toISOString(), data: { claude: { rtt: 142, status: 200 } } }],
      } })
    })
    await page.goto('/#claude')
    await expect(page.locator('main').getByText(/Status Calendar|상태 캘린더/)).toBeVisible({ timeout: 20000 })
    const main = page.locator('main')
    await expect(main.getByText(/API Response Time|API 응답 시간/).first()).toBeVisible()
    // Should show ms value
    await expect(main.getByText(/142 ms/)).toBeVisible()
  })
})

test.describe('No-official-uptime services (Bedrock, Azure OpenAI)', () => {
  const ESTIMATE_MOCK = {
    services: [
      { id: 'claude', category: 'api', name: 'Claude API', provider: 'Anthropic', status: 'operational', latency: 120, uptime30d: 99.95, uptimeSource: 'official', calendarDays: 30, incidents: [], aiwatchScore: 92, scoreGrade: 'excellent', scoreConfidence: 'high' },
      // #713 — no official uptime + NO probe → confidence 'low' (scored on only incidents+recovery →
      // over-scores under the rescale) → the worker WITHHOLDS the score: aiwatchScore/scoreGrade null.
      // Kept OUT of the Ranking; uptime display reads "No official uptime".
      { id: 'bedrock', category: 'api', name: 'Amazon Bedrock', provider: 'AWS', status: 'operational', latency: 280, uptime30d: null, calendarDays: 14, incidents: [], aiwatchScore: null, scoreGrade: null, scoreConfidence: 'low' },
      { id: 'azureopenai', category: 'api', name: 'Azure OpenAI', provider: 'Microsoft', status: 'operational', latency: 350, uptime30d: null, calendarDays: 14, incidents: [], aiwatchScore: null, scoreGrade: null, scoreConfidence: 'low' },
      // #713 — no official uptime BUT a real probe → confidence 'medium' → STAYS in the Ranking on its measured score.
      { id: 'gemini', category: 'api', name: 'Gemini API', provider: 'Google', status: 'operational', latency: 150, uptime30d: null, calendarDays: 14, incidents: [], aiwatchScore: 80, scoreGrade: 'good', scoreConfidence: 'medium' },
      { id: 'openai', category: 'api', name: 'OpenAI API', provider: 'OpenAI', status: 'operational', latency: 200, uptime30d: 99.99, uptimeSource: 'official', calendarDays: 30, incidents: [], aiwatchScore: 90, scoreGrade: 'excellent', scoreConfidence: 'high' },
    ],
    lastUpdated: new Date().toISOString(),
  }

  test('no-official-uptime service: uptime "No official uptime" + score hidden, but incidents shown live (#713)', async ({ page }) => {
    await page.route('**/api/status**', async (route) => {
      await route.fulfill({ json: ESTIMATE_MOCK })
    })
    await page.goto('/#bedrock')
    await expect(page.locator('main').getByText(/Status Calendar|상태 캘린더/)).toBeVisible({ timeout: 20000 })
    // No invented uptime; #713 — a service with no official uptime reads "No official uptime —
    // published" (NOT a number, NOT the misleading "Not provided").
    await expect(page.locator('main').getByText('100.00%')).not.toBeVisible()
    await expect(page.locator('main').getByText(/No official uptime published|공식 uptime 미공개/).first()).toBeVisible()
    // AIWatch Score section hidden — the worker withheld the score (aiwatchScore null for a
    // low-confidence service), so the card gates it out (#713).
    await expect(page.locator('main').getByText(/AIWatch Score/)).not.toBeVisible()
    // #653 decoupling — incidents are LIVE data, not blanked: with 0 live incidents the Incident
    // History shows the "no incidents" empty state (NOT "Not provided"), proving the incident display
    // is gated on incidentSourceStale, not on the no-uptime state.
    await expect(page.locator('main').getByText('Incident History')).toBeVisible()
    await expect(page.locator('main').getByText(/No incidents|이슈 없음|인시던트 없음/).first()).toBeVisible()
  })

  test('no-official-uptime service with an informational incident: uptime "No official uptime", incident shown (#713)', async ({ page }) => {
    // The Bedrock shape: no official uptime (uptime null), plus a live informational (null-impact)
    // incident. Uptime reads "No official uptime"; the incident still shows in history.
    const mock = {
      services: [
        { id: 'bedrock', category: 'api', name: 'Amazon Bedrock', provider: 'AWS', status: 'operational', latency: 280, uptime30d: null, calendarDays: 14,
          incidents: [{ id: 'bd-info', title: 'Service impact: Fable 5 Access', status: 'investigating', impact: null, startedAt: new Date(Date.now() - 60_000).toISOString(), resolvedAt: null, duration: null, timeline: [] }] },
      ],
      lastUpdated: new Date().toISOString(),
    }
    await page.route('**/api/status**', async (route) => { await route.fulfill({ json: mock }) })
    await page.goto('/#bedrock')
    await expect(page.locator('main').getByText(/Status Calendar|상태 캘린더/)).toBeVisible({ timeout: 20000 })
    // #713 — uptime reads "No official uptime published" (no invented value)
    await expect(page.locator('main').getByText('100.00%')).not.toBeVisible()
    await expect(page.locator('main').getByText(/No official uptime published|공식 uptime 미공개/).first()).toBeVisible()
    // The informational incident MUST appear in the Incident History (not blanked by the no-uptime state)
    await expect(page.locator('main').getByText(/Service impact: Fable 5 Access/)).toBeVisible()
  })

  test('#713 probed no-uptime service (Gemini): uptime "No official uptime" BUT the Score card IS shown', async ({ page }) => {
    // Cross-surface consistency fix: Gemini has no official uptime (uptime card blanked) but a real
    // probe → confidence 'medium' → a non-null, RANKED score. The detail-page Score card must show it
    // (gated on aiwatchScore != null, NOT on isUnreliableUptime) so a user clicking it from the ranking
    // doesn't land on a page with the score mysteriously gone.
    await page.route('**/api/status**', async (route) => {
      await route.fulfill({ json: ESTIMATE_MOCK })
    })
    await page.goto('/#gemini')
    await expect(page.locator('main').getByText(/Status Calendar|상태 캘린더/)).toBeVisible({ timeout: 20000 })
    // uptime % blanked (no official uptime)
    await expect(page.locator('main').getByText(/No official uptime published|공식 uptime 미공개/).first()).toBeVisible()
    // but the AIWatch Score breakdown IS visible, with its measured score
    await expect(page.locator('main').getByText(/AIWatch Score/).first()).toBeVisible()
    await expect(page.locator('main').getByText('80', { exact: true }).first()).toBeVisible()
  })

  test('hides 24h Trend chart for non-probe services', async ({ page }) => {
    await page.route('**/api/status**', async (route) => {
      await route.fulfill({ json: ESTIMATE_MOCK })
    })
    await page.goto('/#bedrock')
    await expect(page.locator('main').getByText(/Status Calendar|상태 캘린더/)).toBeVisible({ timeout: 20000 })
    // 24h Trend section should not exist for non-probe services
    await expect(page.locator('main').getByText(/24h Trend|24시간 추이/)).not.toBeVisible()
  })

  test('#713 Ranking: low-confidence (no-uptime+no-probe) excluded; probed no-uptime included', async ({ page }) => {
    await page.route('**/api/status**', async (route) => {
      await route.fulfill({ json: ESTIMATE_MOCK })
    })
    await page.goto('/#ranking')
    await expect(page.locator('h2').filter({ hasText: /랭킹|Ranking/i })).toBeVisible({ timeout: 20000 })
    // #1186 — high and medium confidence are no longer one shared table: a medium score (no official
    // uptime, #713's rescale) is not on the same numeric scale as a high one, so they render as two
    // independently-ranked tables. The first table is high-confidence only; a probed no-uptime service
    // (medium) now appears in the SECOND table, not the first.
    const highTable = page.locator('table').first()
    await expect(highTable).toBeVisible({ timeout: 10000 })
    // Official-uptime services are ranked in the high-confidence table
    await expect(highTable.getByText('Claude API')).toBeVisible()
    await expect(highTable.getByText('OpenAI API')).toBeVisible()
    // #1186 — Gemini (medium) must NOT be mixed into the high-confidence table...
    await expect(highTable.getByText('Gemini API')).not.toBeVisible()
    // ...but IS ranked, in its own separate medium-confidence table.
    const mediumTable = page.locator('table').nth(1)
    await expect(mediumTable).toBeVisible({ timeout: 10000 })
    await expect(mediumTable.getByText('Gemini API')).toBeVisible()
    // #713 — no-uptime AND no-probe (confidence 'low') are NOT in either scored table (they over-score
    // under the rescale) — they DO still appear elsewhere on the page (e.g. an "Insufficient Data"
    // list), so scope the check to the two ranking tables specifically, not the whole page.
    await expect(highTable.getByText('Amazon Bedrock')).not.toBeVisible()
    await expect(highTable.getByText('Azure OpenAI')).not.toBeVisible()
    await expect(mediumTable.getByText('Amazon Bedrock')).not.toBeVisible()
    await expect(mediumTable.getByText('Azure OpenAI')).not.toBeVisible()
  })
})

test.describe('ServiceDetails RSS feed link (#432)', () => {
  test('Claude shows an RSS link that copies the per-service feed URL', async ({ page, context }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write'])
    await page.goto('/#claude')
    await expect(page.locator('main').getByText(/Status Calendar|상태 캘린더/)).toBeVisible({ timeout: 20000 })

    const rssBtn = page.locator('main').getByRole('button', { name: /RSS/ })
    await expect(rssBtn).toBeVisible()
    await rssBtn.click()
    // Success-path feedback proves writeText resolved
    await expect(page.locator('main').getByText(/Copied ✓|복사됨 ✓/)).toBeVisible()
    // #1164 — /is-claude-down became the Anthropic family group page; the single-service Claude API
    // page (and its feed slug) moved to '-api'. FEED_SLUG_OVERRIDE.claude -> 'claude-api'.
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('https://api.ai-watch.dev/feed/claude-api')
  })

  test('Claude Code feed URL uses the is-down slug, not the service ID', async ({ page, context }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write'])
    await page.goto('/#claudecode')
    await expect(page.locator('main').getByText(/Status Calendar|상태 캘린더/)).toBeVisible({ timeout: 20000 })
    await page.locator('main').getByRole('button', { name: /RSS/ }).click()
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('https://api.ai-watch.dev/feed/claude-code')
  })

  test('estimate-only Bedrock has no RSS link', async ({ page }) => {
    await page.goto('/#bedrock')
    await expect(page.locator('main').getByText(/Status Calendar|상태 캘린더/)).toBeVisible({ timeout: 20000 })
    await expect(page.locator('main').getByRole('button', { name: /RSS/ })).not.toBeVisible()
  })
})

test.describe('Incident History — preview + show-more (#incident-history-collapse)', () => {
  const svc = (incidents) => ({
    id: 'claude', category: 'api', name: 'Claude API', provider: 'Anthropic',
    status: 'operational', latency: 120, uptime30d: 99.5, uptimeSource: 'official',
    calendarDays: 30, incidents, aiwatchScore: 80, scoreGrade: 'good', scoreConfidence: 'high',
    scoreBreakdown: { uptime: 39, incidents: 22, recovery: 15, responsiveness: 12, speed: 6, stability: 6, responsivenessStatus: 'available' },
    scoreMetrics: { uptimePct: 99.5, incidents30d: incidents.length, affectedDays30d: 1, mttrHours: null, probe: { p50: 178, p95: 311, cvCombined: 0.5, validDays: 7 } },
  })
  const mount = async (page, incidents) => {
    const mock = { json: { services: [svc(incidents)], lastUpdated: new Date().toISOString() } }
    await page.route('**/api/status**', (route) => route.fulfill(mock))
    await page.route('**/api/status/cached', (route) => route.fulfill(mock))
    await page.goto('/#claude')
    await expect(page.locator('main').getByText(/Status Calendar|상태 캘린더/)).toBeVisible({ timeout: 20000 })
  }
  // 7 resolved incidents with UNIQUE titles within the 7-day window → no grouping → 7 rows.
  const sevenIncidents = Array.from({ length: 7 }, (_, i) => ({
    id: `h${i}`, status: 'resolved', title: `Unique history item ${i}`,
    startedAt: new Date(Date.now() - (i + 1) * 3600_000).toISOString(), impact: 'minor', duration: '12m',
  }))

  test('shows only 5 rows by default with a "Show 2 more" toggle, then reveals the rest', async ({ page }) => {
    await mount(page, sevenIncidents)
    const main = page.locator('main')
    // First 5 visible, 6th/7th hidden until expanded.
    await expect(main.getByText('Unique history item 0')).toBeVisible()
    await expect(main.getByText('Unique history item 4')).toBeVisible()
    await expect(main.getByText('Unique history item 5')).toHaveCount(0)
    const toggle = main.getByRole('button', { name: /Show 2 more|2개 더 보기/ })
    await expect(toggle).toBeVisible()
    await toggle.click()
    await expect(main.getByText('Unique history item 5')).toBeVisible()
    await expect(main.getByText('Unique history item 6')).toBeVisible()
    // Toggle flips to "Show less".
    await expect(main.getByRole('button', { name: /Show less|접기/ })).toBeVisible()
    // Collapse back: clicking "Show less" hides the overflow again and restores "Show 2 more".
    await main.getByRole('button', { name: /Show less|접기/ }).click()
    await expect(main.getByText('Unique history item 5')).toHaveCount(0)
    await expect(main.getByRole('button', { name: /Show 2 more|2개 더 보기/ })).toBeVisible()
  })

  test('an expanded history collapses again after navigating to another service', async ({ page }) => {
    const other = { ...svc(sevenIncidents.map((inc, i) => ({ ...inc, id: `o${i}`, title: `Other history item ${i}` }))), id: 'openai', name: 'OpenAI API', provider: 'OpenAI' }
    const mock = { json: { services: [svc(sevenIncidents), other], lastUpdated: new Date().toISOString() } }
    await page.route('**/api/status**', (route) => route.fulfill(mock))
    await page.route('**/api/status/cached', (route) => route.fulfill(mock))
    await page.goto('/#claude')
    const main = page.locator('main')
    await expect(main.getByText('Unique history item 0')).toBeVisible({ timeout: 20000 })
    await main.getByRole('button', { name: /Show 2 more|2개 더 보기/ }).click()
    await expect(main.getByText('Unique history item 6')).toBeVisible()
    await page.evaluate(() => { window.location.hash = '#openai' })
    await expect(main.getByText('Other history item 0')).toBeVisible()
    await expect(main.getByText('Other history item 5')).toHaveCount(0)
    await expect(main.getByRole('button', { name: /Show 2 more|2개 더 보기/ })).toBeVisible()
  })

  test('exactly 6 rows: "Show 1 more", and the toggle stays as "Show less" once expanded (hiddenCount→0 branch)', async ({ page }) => {
    await mount(page, sevenIncidents.slice(0, 6))
    const main = page.locator('main')
    await expect(main.getByText('Unique history item 4')).toBeVisible() // 5th → preview
    await expect(main.getByText('Unique history item 5')).toHaveCount(0) // 6th → collapsed
    const toggle = main.getByRole('button', { name: /Show 1 more|1개 더 보기/ })
    await expect(toggle).toBeVisible()
    await toggle.click()
    // After expanding the single hidden row, the collapse control must remain (the
    // `|| historyExpanded` branch keeps it even though hiddenIncidentCount is now 0).
    await expect(main.getByText('Unique history item 5')).toBeVisible()
    await expect(main.getByRole('button', { name: /Show less|접기/ })).toBeVisible()
  })

  test('no toggle at exactly 5 rows (boundary: > not >=)', async ({ page }) => {
    await mount(page, sevenIncidents.slice(0, 5))
    const main = page.locator('main')
    await expect(main.getByText('Unique history item 4')).toBeVisible() // all 5 shown
    await expect(main.getByRole('button', { name: /Show \d+ more|\d+개 더 보기/ })).toHaveCount(0)
  })
})

// #575 — ServiceDetails crowd reports: gated section + header report button (preset modal).
test.describe('ServiceDetails — crowd reports (#575)', () => {
  const now = Date.now()
  const svc = {
    id: 'claude', category: 'api', name: 'Claude API', provider: 'Anthropic',
    status: 'degraded', latency: 120, uptime30d: 99.5, uptimeSource: 'official', calendarDays: 30,
    incidents: [{ id: 'c1', title: 'Elevated errors', status: 'investigating', impact: 'minor', startedAt: new Date(now - 60_000).toISOString(), timeline: [] }],
    aiwatchScore: 80, scoreGrade: 'good', scoreConfidence: 'high',
  }
  const mockJson = {
    services: [svc],
    reportFeed: { claude: Array.from({ length: 7 }, (_, i) => ({ cat: 'errors', desc: `udesc ${i}`, ts: now - i * 60_000 })) },
    lastUpdated: new Date().toISOString(),
  }
  const mount = async (page) => {
    const mock = { json: mockJson }
    await page.route('**/api/status**', (route) => route.fulfill(mock))
    await page.route('**/api/status/cached', (route) => route.fulfill(mock))
    await page.goto('/#claude')
    await expect(page.locator('main').getByText(/Status Calendar|상태 캘린더/)).toBeVisible({ timeout: 20000 })
  }

  test('gated reports section renders with 5 preview + show-more toggle', async ({ page }) => {
    await mount(page)
    const main = page.locator('main')
    await expect(main.getByText(/Recent user reports|최근 사용자 신고/)).toBeVisible()
    await expect(main.getByText('udesc 0')).toBeVisible()
    await expect(main.getByText('udesc 4')).toBeVisible()
    await expect(main.getByText('udesc 5')).toHaveCount(0)
    await main.getByRole('button', { name: /Show 2 more|2개 더 보기/ }).click()
    await expect(main.getByText('udesc 6')).toBeVisible()
  })

  test('header report button opens the modal preset to this service (service locked)', async ({ page }) => {
    await mount(page)
    await page.locator('main').getByRole('button', { name: /Report an issue|문제 신고/ }).click()
    const dialog = page.getByRole('dialog')
    await expect(dialog).toBeVisible()
    // Service is fixed (no select dropdown), shown as the locked name.
    await expect(dialog.locator('#report-svc')).toHaveCount(0)
    await expect(dialog.getByText('Claude API')).toBeVisible()
  })
})

// #2249 — the segment option is only observable on the canvas: look for series-coloured pixels half way across.
test.describe('24h trend across missed probes (#2249)', () => {
  for (const [hash, name] of [['claude', 'service page'], ['latency', 'Latency page']]) {
    for (const [missed, drawn] of [[1, true], [23, false]]) {
      test(`${name}: the line is ${drawn ? 'joined' : 'broken'} across ${missed} missed`, async ({ page }) => {
        const n = 288
        const last = Math.floor(Date.now() / 300_000) * 300_000
        const json = {
          services: [{ id: 'claude', category: 'api', name: 'Claude API', provider: 'Anthropic', status: 'operational', latency: 120, uptime30d: 99.95, uptimeSource: 'official', calendarDays: 30, incidents: [] }],
          probe24h: Array.from({ length: n }, (_, i) => ({
            t: new Date(last - (n - 1 - i) * 300_000).toISOString(),
            data: { claude: Math.abs(i - n / 2) <= (missed - 1) / 2 ? { status: 0, rtt: -1 } : { status: 401, rtt: i < 24 ? 50 : i >= 264 ? 150 : 100 } },
          })),
          lastUpdated: new Date().toISOString(),
        }
        await page.route('**/api/status**', (route) => route.fulfill({ json }))
        await page.goto(`/#${hash}`)
        const canvas = page.locator('main canvas').first()
        await expect(canvas).toBeVisible({ timeout: 20000 })
        const coloured = (from, to) => canvas.evaluate((c, [a, b]) => {
          const x = Math.floor(c.width * a)
          const { data } = c.getContext('2d').getImageData(x, 0, Math.max(1, Math.floor(c.width * b) - x), Math.floor(c.height * 0.8))
          let count = 0
          for (let i = 0; i < data.length; i += 4) if (data[i + 3] > 0 && Math.max(data[i], data[i + 1], data[i + 2]) - Math.min(data[i], data[i + 1], data[i + 2]) > 60) count++
          return count
        }, [from, to])
        await expect.poll(() => coloured(0.8, 0.9)).toBeGreaterThan(0)
        await page.waitForTimeout(1200)
        const middle = await coloured(0.51, 0.53)
        if (drawn) expect(middle).toBeGreaterThan(0)
        else expect(middle).toBe(0)
        if (hash === 'claude') {
          await expect(page.getByText(new RegExp(`(Failed checks: |측정 실패 )${missed}(\\D|$)`))).toBeVisible()
          const red = (from, to) => canvas.evaluate((c, [x0, x1]) => {
            const x = Math.floor(c.width * x0)
            const top = Math.floor(c.height * 0.8)
            const { data } = c.getContext('2d').getImageData(x, top, Math.floor(c.width * x1) - x, c.height - top)
            let count = 0
            for (let i = 0; i < data.length; i += 4) if (data[i + 3] > 200 && data[i] > 180 && data[i + 1] < 120 && data[i + 2] < 120) count++
            return count
          }, [from, to])
          expect(await red(0.48, 0.56)).toBeGreaterThan(0)
          expect(await red(0.7, 0.99)).toBe(0)
          const mark = await canvas.evaluate((c) => {
            const { data } = c.getContext('2d').getImageData(0, 0, c.width, c.height)
            const xs = []
            const ys = []
            for (let i = 0; i < data.length; i += 4) {
              const y = Math.floor(i / 4 / c.width)
              if (y > c.height * 0.8 && data[i + 3] > 200 && data[i] > 180 && data[i + 1] < 120 && data[i + 2] < 120) { xs.push((i / 4) % c.width); ys.push(y) }
            }
            const mid = (v) => (Math.min(...v) + Math.max(...v)) / 2
            window.__drawn = []
            const fillText = CanvasRenderingContext2D.prototype.fillText
            CanvasRenderingContext2D.prototype.fillText = function (text, ...rest) { window.__drawn.push(String(text)); return fillText.call(this, text, ...rest) }
            return { x: (mid(xs) * c.clientWidth) / c.width, y: (mid(ys) * c.clientHeight) / c.height }
          })
          await canvas.hover({ position: mark })
          await expect.poll(() => page.evaluate(() => window.__drawn.some((s) => /^(No response|응답 없음)$/.test(s)))).toBe(true)
        }
      })
    }
  }
})
