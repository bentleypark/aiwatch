// #2124 — the daily report leads with growth (against a 7-day mean), then needs-action, then today's
// status; a report over Discord's embed cap is split, never truncated.

import { describe, it, expect } from 'vitest'
import type { ServiceStatus } from '../types'
import { buildDailySummaryGroups, formatGrowthTrend, packDailyReport, DISCORD_DESCRIPTION_MAX, type DailySummaryData, type DailySummaryGroupKey } from '../daily-summary'
import { priorWeekRows, meanOver, GROWTH_TREND_METRICS, type GrowthDailyRow } from '../growth-series'

function row(date: string, over: Partial<GrowthDailyRow> = {}): GrowthDailyRow {
  return {
    date, alertedIncidents: 0, alertedResolved: 0, referralTotal: 0, subscribers: 6, subscriberNewToday: 0,
    audienceTotal: 0, audienceActiveTotal: 0, audienceBySource: null, ...over,
  }
}

const groupOf = (groups: ReturnType<typeof buildDailySummaryGroups>, marker: string) =>
  groups.find((g) => g.text.includes(marker))?.key

const base: DailySummaryData = { services: [], aiUsage: null, incidentCountToday: { newCount: 0, resolvedCount: 0 }, redditCount: 0, drops: [] }

describe('priorWeekRows', () => {
  it('keeps the 7 days before today across a month boundary, and excludes today and day −8', () => {
    const dates = ['2026-11-25', '2026-11-26', '2026-11-30', '2026-12-01', '2026-12-02', '2026-12-03']
    expect(priorWeekRows(dates.map((d) => row(d)), '2026-12-03').map((r) => r.date).sort())
      .toEqual(['2026-11-26', '2026-11-30', '2026-12-01', '2026-12-02'])
  })
})

describe('meanOver', () => {
  it('leaves a null or absent field out of the mean and counts only the days it used', () => {
    const read = GROWTH_TREND_METRICS.find((m) => m.label === 'is-down views')!.read
    const rows = [row('2026-12-01', { audienceTotal: 10 }), row('2026-12-02', { audienceTotal: null }), row('2026-12-03', { audienceTotal: 30 })]
    expect(meanOver(rows, read)).toEqual({ mean: 20, days: 2 })
    expect(meanOver([row('2026-12-02', { audienceTotal: null })], read)).toBeNull()
  })

  it('reads each metric from its own field', () => {
    const r = row('2026-12-01', {
      audienceTotal: 11, audienceActiveTotal: 12, subscribers: 13, referralTotal: 14,
      feedPolls: { claude: { slack: 15 } }, extPolls: 16,
      pluginPolls: { monitor: 17, brief: 99 }, statuslinePolls: { serverRenderTotal: 18, legacyProxy: 80, total: 98 },
    })
    expect(Object.fromEntries(GROWTH_TREND_METRICS.map((m) => [m.label, m.read(r)]))).toEqual({
      'is-down views': 11, 'during outages': 12, subscribers: 13, referrals: 14,
      'feed polls (classified)': 15, 'extension polls': 16, 'plugin monitor polls': 17, 'statusline server-render polls': 18,
    })
  })

  it('leaves out a stored poll value the module\'s own measured-value check rejects', () => {
    const read = (label: string) => GROWTH_TREND_METRICS.find((m) => m.label === label)!.read
    expect(read('extension polls')(row('2026-12-01', { extPolls: -5 }))).toBeNull()
    expect(read('plugin monitor polls')(row('2026-12-01', { pluginPolls: { monitor: 7, brief: null } as never }))).toBeNull()
    expect(read('statusline server-render polls')(row('2026-12-01', { statuslinePolls: { serverRenderTotal: 900, legacyProxy: 0, total: 1 } }))).toBeNull()
    expect(read('extension polls')(row('2026-12-01', { extPolls: 0 }))).toBe(0)
  })

  it('reads feed polls as the sum of the stored map, and null when no map was stored', () => {
    const read = GROWTH_TREND_METRICS.find((m) => m.label.startsWith('feed polls'))!.read
    expect(read(row('2026-12-01', { feedPolls: { claude: { slack: 3, bot: 1 }, __all__: { reader: 6 } } }))).toBe(10)
    expect(read(row('2026-12-01', { feedPolls: null }))).toBeNull()
    expect(read(row('2026-12-01'))).toBeNull()
  })
})

describe('formatGrowthTrend', () => {
  const week = ['2026-11-28', '2026-11-29', '2026-11-30', '2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04']

  it('prints today against the mean, and the day count only when under 7', () => {
    const full = formatGrowthTrend(row('2026-12-05', { audienceTotal: 36 }), week.map((d, i) => row(d, { audienceTotal: 40 + i })))
    expect(full).toContain('is-down views: 36 · 7d avg 43\n')
    const short = formatGrowthTrend(row('2026-12-05', { audienceTotal: 36 }), week.slice(0, 3).map((d) => row(d, { audienceTotal: 4 })))
    expect(short).toContain('is-down views: 36 · 7d avg 4 (3d)')
  })

  it('keeps one decimal under 10, so a small mean is not rounded away', () => {
    const out = formatGrowthTrend(row('2026-12-05', { subscribers: 6 }), [row('2026-12-03', { subscribers: 6 }), row('2026-12-04', { subscribers: 7 })])
    expect(out).toContain('subscribers: 6 · 7d avg 6.5 (2d)')
  })

  it('says the history was unreadable rather than printing today alone as if no history existed', () => {
    const out = formatGrowthTrend(row('2026-12-05', { audienceTotal: 36 }), null)
    expect(out.split('\n')[0]).toContain('7-day history unreadable')
    expect(out).toContain('is-down views: 36\n')
  })

  it('prints n/a for a metric today could not read while its history exists', () => {
    expect(formatGrowthTrend(row('2026-12-05', { extPolls: null }), [row('2026-12-04', { extPolls: 300 })]))
      .toContain('extension polls: n/a · 7d avg 300 (1d)')
  })

  it('is empty with no today row', () => {
    expect(formatGrowthTrend(undefined, [row('2026-12-04')])).toBe('')
  })
})

describe('buildDailySummaryGroups', () => {
  const degraded = { id: 'claude', name: 'Claude API', status: 'degraded', incidents: [] } as unknown as ServiceStatus

  it('orders growth, needs-action, status', () => {
    const groups = buildDailySummaryGroups({
      ...base,
      services: [degraded],
      growthToday: row('2026-12-05', { audienceTotal: 36 }),
      growthPrior: [row('2026-12-04', { audienceTotal: 30 })],
      pluginTraffic: { monitor: 5, brief: 1 },
    })
    expect(groups.map((g) => g.key)).toEqual(['growth', 'action', 'status'])
    expect(groups[0].text).toMatch(/^📈 \*\*Growth\*\*/)
  })

  it('puts every section in its group', () => {
    const src = (x: number) => ({ x, search: 0, feed: 0, owned: 0, direct: 0, plugin: 0, reddit: 0, bsky: 0, hn: 0, refhost: 0 })
    const groups = buildDailySummaryGroups({
      ...base,
      services: [{ ...degraded, uptime30d: 98 }, { id: 'a', name: 'A', status: 'operational', uptime30d: 99.9 }, { id: 'b', name: 'B', status: 'operational', uptime30d: 99.5 }] as unknown as ServiceStatus[],
      growthToday: row('2026-12-05', { audienceTotal: 5 }),
      growthPrior: [],
      audience: { total: 5, activeTotal: 1, bySource: src(5), activeBySource: src(1), byScreen: null, byAgent: { bot: 0, unflagged: 5, unknown: 0 }, activeByAgent: { bot: 0, unflagged: 1, unknown: 0 } } as unknown as DailySummaryData['audience'],
      webhookCounts: { discord: 5, slack: 1 },
      referralCounts: { total: 2, byService: { claude: 2 } },
      historyClicks: { active: { clicks: 0, views: 3 }, clear: { clicks: 2, views: 50 } },
      deviceChecks: { active: { clicks: 1, views: 3 }, clear: { clicks: 4, views: 50 } },
      slackCtaClicks: {
        copy: { active: { clicks: 1, views: 3 }, clear: { clicks: 4, views: 50 } },
        install: { active: { clicks: 0, views: 3 }, clear: { clicks: 1, views: 50 } },
      },
      feedTraffic: { all: 10, service: 5, total: 15, byFeed: { __all__: { slack: 10 }, claude: { slack: 5 } } },
      badgeTraffic: { byService: { claude: 7 }, total: 7 },
      extActivity: { polls: 300, reports: 0 },
      statuslineTraffic: { byPreset: { branded: 8 }, serverRenderTotal: 8, legacyProxy: 0, total: 8 },
      pluginTraffic: { monitor: 5, brief: 1 },
      v1Traffic: { today: { all: 5, service: 2, total: 7 }, cumulative: 7, since: '2026-06-01' },
      reportCounts: { claude: 2 },
      archiveHealth: { state: 'missing', period: '2026-11' },
      withheldMonitoring: [{ incId: 'i', names: ['Claude API'], title: 'Elevated errors', status: 'monitoring', startedAt: '2026-12-05T06:00:00Z', resolvedAt: null, duration: null }],
      fetchFailureCounts: { claude: 3 },
      redditSourceDead: { reason: 'block', at: Date.now() },
      securityCount: 1,
      guardSkips: 1,
      drops: null,
      deliveryCounts: { discord: 4, failed: 1 },
      alertCounts: { incidents: 2, resolved: 1, down: 0, degraded: 0, recovered: 0 },
      pushCount: 1,
      fanoutCounts: { discord: { delivered: 3, failed: 0 }, slack: { delivered: 1, failed: 0 } },
      aiUsage: { calls: 3, success: 3, failed: 0 } as DailySummaryData['aiUsage'],
    })
    const expected: Array<[string, DailySummaryGroupKey]> = [
      ['**Growth**', 'growth'], ['**is-down Audience**', 'growth'], ['**Active Alert Webhooks**', 'growth'], ['**Outbound Referrals**', 'growth'],
      ['**30-day History Link**', 'growth'], ['**Check Connection**', 'growth'], ['**Slack Alert Buttons**', 'growth'], ['**Feed Polls (RSS/Slack)**', 'growth'], ['**Badge Requests**', 'growth'],
      ['**Chrome Extension**', 'growth'], ['**Statusline Polls (Claude Code)**', 'growth'], ['**Plugin (Claude Code)**', 'growth'],
      ['**Public API (/api/v1)**', 'growth'], ['**User Reports (today)**', 'growth'],
      ['**Active Issues**', 'action'], ['**Monthly archive MISSING**', 'action'], ['**Services with no New Incident alert for a monitoring incident**', 'action'], ['**Unreadable Status Sources Today**', 'action'],
      ['**Reddit source DOWN**', 'action'], ['**Security**', 'action'], ['**Monthly dedup guard**', 'action'], ['**Silent drops** (24h): unreadable', 'action'],
      ['**User Webhook Delivery**', 'action'],
      ['**Services**', 'status'], ['**Alerts Sent Today**', 'status'], ['**Tier-1 Pushes Sent**', 'status'], ['**Subscriber Alerts Sent**', 'status'],
    ]
    for (const [marker, group] of expected) {
      expect([marker, groupOf(groups, marker)]).toEqual([marker, group])
    }
    const text = groups.map((g) => g.text).join('\n')
    for (const weeklyOnly of ['Ops detail', '**AI Analysis Usage**', '**Uptime**', '**API Response Time']) expect([weeklyOnly, text.includes(weeklyOnly)]).toEqual([weeklyOnly, false])
  })

  // Sections whose group depends on their own state, one case each.
  const probeSnaps = Array.from({ length: 20 }, (_, i) => ({
    t: new Date(Date.UTC(2026, 11, 5, 8, i)).toISOString(),
    data: { claude: { status: i < 4 ? 502 : 401, rtt: 200 }, openai: { status: 401, rtt: 300 }, gemini: { status: 401, rtt: 400 } },
  }))
  it.each<[string, Partial<DailySummaryData>, string, DailySummaryGroupKey]>([
    ['probe failures', { probeSnapshots: probeSnaps }, '**Probe failures (24h)**', 'action'],
    ['phantom prune holds', { guard3Holds: [{ svc: 'claude', id: 'x', title: 't', startedAt: '2026-12-01T00:00:00Z', firstSeen: '2026-12-01T00:00:00Z' }] }, '**Phantom prune holds**', 'action'],
    ['Reddit health unknown', { redditSourceDead: 'unknown' }, '**Reddit source health UNKNOWN**', 'action'],
    ['Reddit rate-limited', { redditSourceDead: { reason: 'throttled', at: Date.now() }, redditCount: 3 }, '**Reddit rate-limited**', 'status'],
    ['Reddit posts', { redditCount: 3 }, '📢 **Reddit**', 'status'],
    ['delivery without failures', { deliveryCounts: { discord: 4, failed: 0 } }, '**User Webhook Delivery**', 'status'],
    ['recorded silent drops', { drops: [{ site: 'feed', reason: 'parse', n: 2 }] }, '**Silent drops** (24h): feed', 'action'],
    ['alerts from this cycle when the day counter is absent', { alertCounts: null, incidentCountToday: { newCount: 2, resolvedCount: 0 } }, '**Alerts Sent Today**', 'status'],
  ])('%s lands in %s', (_name, data, marker, want) => {
    const groups = buildDailySummaryGroups({ ...base, ...data, aiUsage: { calls: 1, success: 1, failed: 0 } as DailySummaryData['aiUsage'] })
    expect(groupOf(groups, marker)).toBe(want)
  })

  it.each<[string, Partial<NonNullable<DailySummaryData['aiUsage']>>]>([
    ['a failed analysis', { failed: 1 }],
    ['a timed-out analysis', { timedOut: 1 }],
    ['a Sonnet fallback that never succeeds', { sonnetAttempts: 2, sonnet: 0 }],
  ])('puts AI usage in needs-action on %s', (_name, extra) => {
    const groups = buildDailySummaryGroups({ ...base, aiUsage: { calls: 3, success: 2, failed: 0, ...extra } as DailySummaryData['aiUsage'] })
    expect(groupOf(groups, '**AI Analysis Usage**')).toBe('action')
  })

  it('leaves AI usage out on a day whose only record is an enrichment outcome', () => {
    const groups = buildDailySummaryGroups({ ...base, aiUsage: { calls: 0, success: 0, failed: 0, aiLessSent: 1, enrichExpired: 1 } as DailySummaryData['aiUsage'] })
    expect(groups.map((g) => g.text).join('\n')).not.toContain('AI Analysis Usage')
  })

  it('leaves AI usage out on a day whose analyses all succeeded', () => {
    const groups = buildDailySummaryGroups({ ...base, aiUsage: { calls: 3, success: 3, failed: 0, sonnetAttempts: 1, sonnet: 1, aiLessSent: 0, enriched: 2 } as DailySummaryData['aiUsage'] })
    expect(groups.map((g) => g.text).join('\n')).not.toContain('AI Analysis Usage')
  })

  it('has no needs-action group on a day with nothing to act on', () => {
    const groups = buildDailySummaryGroups({ ...base, services: [{ ...degraded, status: 'operational' } as ServiceStatus] })
    expect(groups.map((g) => g.key)).toEqual(['status'])
    expect(groupOf(groups, 'Silent drops** (24h): none')).toBe('status')
  })

  it('moves a failed webhook delivery and an unread drop log into needs-action', () => {
    const groups = buildDailySummaryGroups({ ...base, deliveryCounts: { discord: 4, failed: 1 }, drops: null })
    expect(groupOf(groups, '1 failed')).toBe('action')
    expect(groupOf(groups, 'Silent drops** (24h): unreadable')).toBe('action')
  })
})

describe('packDailyReport', () => {
  const lines = (prefix: string, n: number, width: number) => Array.from({ length: n }, (_, i) => `${prefix}${i} ${'x'.repeat(width)}`).join('\n')

  it('returns one part when everything fits', () => {
    expect(packDailyReport(['\nA', 'B'])).toEqual(['A\n\nB'])
  })

  it('splits at group boundaries before splitting a group', () => {
    const a = lines('a', 30, 100)
    const b = lines('b', 30, 100)
    expect(packDailyReport([a, b])).toEqual([a, b])
  })

  it('splits a group over the cap at line boundaries, every part under the cap, every line kept', () => {
    const big = lines('g', 120, 80)
    const parts = packDailyReport(['📈 head', big, 'tail'])
    expect(parts.length).toBeGreaterThan(2)
    for (const p of parts) expect(p.length).toBeLessThanOrEqual(DISCORD_DESCRIPTION_MAX)
    const out = parts.join('\n').split('\n').filter(Boolean)
    expect(out).toEqual(['📈 head', ...big.split('\n'), 'tail'])
  })

  it('counts the separators it adds against the cap', () => {
    expect(packDailyReport(['aaaa', 'bbbb'], 10)).toEqual(['aaaa\n\nbbbb'])
    expect(packDailyReport(['aaaaa', 'bbbb'], 10)).toEqual(['aaaaa', 'bbbb'])
    expect(packDailyReport(['aaaaa\nbbbbb'], 10)).toEqual(['aaaaa', 'bbbbb'])
  })

  it('cuts a single line longer than the cap rather than dropping it', () => {
    const parts = packDailyReport(['y'.repeat(DISCORD_DESCRIPTION_MAX + 10)])
    expect(parts.map((p) => p.length)).toEqual([DISCORD_DESCRIPTION_MAX, 10])
  })
})
