// Instatus Next.js pages as served on 2026-12-20: component definitions without a `group` field, keys
// between `notices` and `metrics`, and notices that no longer list their components. The fixtures are
// cut from the live pages (status.fal.ai; instatus.instatus.com, which had two open incidents; and
// lyceum-status.instatus.com, read 2026-12-24).

import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest'
import { __resetInstatusUptimeWarnings, parseInstatusComponents, parseInstatusIncidentsResult, parseInstatusReportedUptime, parseInstatusUptime } from '../parsers/instatus'
import { SERVICES, filterIncidents } from '../services'

const read = (name: string) => readFileSync(fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url)), 'utf8')
const falPage = read('instatus-next-fal-2026-12-20.html')
const ongoingPage = read('instatus-next-ongoing-2026-12-20.html')
const lyceumPage = read('instatus-next-lyceum-2026-12-24.html')
const fal = SERVICES.find((s) => s.id === 'fal')!

const incidentsOf = (page: string) => {
  const result = parseInstatusIncidentsResult(page)
  if (!result.ok) throw new Error(`parse failed: ${result.reason}`)
  return result.incidents
}

describe('fal.ai page, 2026-12-20', () => {
  it('lists the three top-level components, not their children', () => {
    expect(parseInstatusComponents(falPage).map((c) => [c.name, c.status])).toEqual([
      ['Website', 'operational'], ['API', 'operational'], ['Official Models', 'operational'],
    ])
  })

  it('computes API uptime from the outage records', () => {
    expect(parseInstatusUptime(falPage, 'API', Date.parse('2026-10-01T00:00:00Z'))?.pct).toBe(99.98)
    expect(parseInstatusReportedUptime(falPage, 'API')).toBe(100)
  })

  it('attributes a notice that lists no components to the components whose outage records cite it', () => {
    const incidents = incidentsOf(falPage)
    expect(incidents.map((i) => i.id)).toEqual(['cmumesz6f02sk0wmobbyr9i01'])
    expect([...incidents[0].componentNames!].sort()).toEqual(['API', 'Model API', 'Serverless API'])
    expect(filterIncidents(incidents, fal)).toHaveLength(1)
  })
})

describe('a page with open incidents, 2026-12-20', () => {
  it('keeps both open incidents and skips the maintenance notice', () => {
    expect(incidentsOf(ongoingPage).map((i) => [i.title, i.status, i.impact]).sort()).toEqual([
      ['degraded', 'investigating', 'minor'], ['partial', 'investigating', 'minor'],
    ])
  })

  const partialNames = (page: string) => [...incidentsOf(page).find((i) => i.title === 'partial')!.componentNames!].sort()

  it('names components from `activeIncidents` as well as from outage records', () => {
    expect(partialNames(ongoingPage)).toEqual(['App', 'IT Dept', 'Website'])
  })

  it('names an open incident from `activeIncidents` when there are no outage records to read', () => {
    const noRecords = ongoingPage.replace('\\"componentsUptime\\":', '\\"unread\\":')
    expect(noRecords).not.toBe(ongoingPage)
    expect(partialNames(noRecords)).toEqual(['App', 'Website'])
  })
})

describe('component definitions outside a `components` list', () => {
  it('returns nothing and says so', () => {
    const html = `<script>self.__next_f.push([1,${JSON.stringify('x:{"id":"a1","name":{"default":"API"},"nameHtml":{"default":"API"}}')}])</script>`
    const warnings: string[] = []
    const original = console.warn
    console.warn = (message: string) => { warnings.push(message) }
    try {
      expect(parseInstatusComponents(html)).toEqual([])
    } finally {
      console.warn = original
    }
    expect(warnings.join()).toContain('no `components` list')
  })
})

describe('a component with no `outages` key (Lyceum page, 2026-12-24)', () => {
  const NOW = Date.parse('2026-12-24T05:00:00Z')
  const SCOPE = ['Model Inference', 'Serverless Inference API', 'API Gateway']
  // Rewrites the page's componentsUptime entries, asserting the rewrite took.
  const withUptime = (edit: (entries: Record<string, { uptime: string; outages?: unknown }>) => void) => {
    const [, escaped] = lyceumPage.match(/push\(\[1,("[\s\S]*")\]\)/)!
    const payload = JSON.parse(JSON.parse(escaped) as string)
    const before = JSON.stringify(payload)
    edit(payload.componentsUptime)
    expect(JSON.stringify(payload)).not.toBe(before)
    return `<script>self.__next_f.push([1,${JSON.stringify(JSON.stringify(payload))}])</script>`
  }
  const SERVERLESS_ID = 'cmrjn3yjw02pv1bo2ap0pac7p'
  let warn: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    __resetInstatusUptimeWarnings()
    warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  })
  afterEach(() => vi.restoreAllMocks())

  it('reads 100% when the page records no outage for it, without a shape warning', () => {
    expect(parseInstatusUptime(lyceumPage, 'Serverless Inference API', NOW)).toEqual({ pct: 100, todayWeightedOutageSec: 0 })
    expect(warn).not.toHaveBeenCalled()
  })

  it('reads the two counted components as 100%, with neither missing from the scope', () => {
    expect(parseInstatusUptime(lyceumPage, ['Serverless Inference API', 'API Gateway'], NOW)?.pct).toBe(100)
    expect(warn).not.toHaveBeenCalled()
  })

  it('a wider scope takes its worst component and is not partial', () => {
    expect(parseInstatusUptime(lyceumPage, SCOPE, NOW)?.pct).toBe(91.06)
    expect(warn).not.toHaveBeenCalled()
  })

  it('has no figure when the page shows less than 100 with no records', () => {
    const page = withUptime((e) => { e[SERVERLESS_ID].uptime = '99.50' })
    expect(parseInstatusUptime(page, 'Serverless Inference API', NOW)).toBeNull()
    expect(warn).toHaveBeenCalled()
  })

  it('has no figure when no component carries the key (a renamed key reads the same)', () => {
    const page = withUptime((e) => { for (const entry of Object.values(e)) delete entry.outages })
    expect(parseInstatusUptime(page, 'Model Inference', NOW)).toBeNull()
    expect(warn).toHaveBeenCalled()
  })
})
