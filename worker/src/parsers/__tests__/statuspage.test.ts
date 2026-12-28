import { describe, it, expect, vi } from 'vitest'
import { MAINTENANCE_DESCRIPTION_MAX, maintenanceDescription, normalizeStatus, parseIncidents, parseScheduledMaintenances, parseUptimeData } from '../statuspage'

describe('normalizeStatus', () => {
  it('maps none/operational to operational', () => {
    expect(normalizeStatus('none')).toBe('operational')
    expect(normalizeStatus('operational')).toBe('operational')
  })

  it('maps minor/degraded_performance/partial_outage to degraded', () => {
    expect(normalizeStatus('minor')).toBe('degraded')
    expect(normalizeStatus('degraded_performance')).toBe('degraded')
    expect(normalizeStatus('partial_outage')).toBe('degraded')
  })

  it('maps major/critical/major_outage to down', () => {
    expect(normalizeStatus('major')).toBe('down')
    expect(normalizeStatus('critical')).toBe('down')
    expect(normalizeStatus('major_outage')).toBe('down')
  })

  it('maps full_outage to down (#1970 — incident.io vocabulary served by components.json)', () => {
    expect(normalizeStatus('full_outage')).toBe('down')
  })

  it('defaults unknown to operational', () => {
    expect(normalizeStatus('unknown')).toBe('operational')
  })
})

describe('parseIncidents', () => {
  it('parses incidents from Statuspage response', () => {
    const data = {
      status: { indicator: 'none', description: 'All Systems Operational' },
      incidents: [
        {
          id: 'inc1',
          name: 'API Errors',
          status: 'resolved',
          impact: 'major',
          created_at: '2026-03-01T10:00:00Z',
          resolved_at: '2026-03-01T12:00:00Z',
          incident_updates: [
            { status: 'resolved', body: 'Fixed', created_at: '2026-03-01T12:00:00Z' },
            { status: 'investigating', body: 'Looking into it', created_at: '2026-03-01T10:00:00Z' },
          ],
        },
      ],
    }

    const result = parseIncidents(data)
    expect(result).toHaveLength(1)
    expect(result[0].id).toBe('inc1')
    expect(result[0].title).toBe('API Errors')
    expect(result[0].status).toBe('resolved')
    expect(result[0].impact).toBe('major')
    expect(result[0].duration).toBe('2h 0m')
    expect(result[0].resolvedAt).toBe('2026-03-01T12:00:00Z')
    expect(result[0].timeline).toHaveLength(2)
    // Timeline reversed to oldest first: investigating → resolved
    expect(result[0].timeline[0].stage).toBe('investigating')
    expect(result[0].timeline[1].stage).toBe('resolved')
  })

  it('returns empty array when no incidents', () => {
    const data = { status: { indicator: 'none', description: '' } }
    expect(parseIncidents(data)).toEqual([])
  })

  it('deduplicates timeline entries by stage+time', () => {
    const data = {
      status: { indicator: 'none', description: '' },
      incidents: [{
        id: 'inc2',
        name: 'Dup test',
        status: 'resolved',
        impact: 'minor',
        created_at: '2026-03-01T10:00:00Z',
        resolved_at: '2026-03-01T11:00:00Z',
        incident_updates: [
          { status: 'investigating', body: 'First', created_at: '2026-03-01T10:00:00Z' },
          { status: 'investigating', body: 'Duplicate', created_at: '2026-03-01T10:00:00Z' },
          { status: 'resolved', body: 'Done', created_at: '2026-03-01T11:00:00Z' },
        ],
      }],
    }
    const result = parseIncidents(data)
    expect(result[0].timeline).toHaveLength(2) // deduped from 3
  })
})

describe('parseScheduledMaintenances (#1405)', () => {
  it('keeps a future window separate from incidents and skips completed history', () => {
    const result = parseScheduledMaintenances({
      status: { indicator: 'none', description: 'ok' },
      scheduled_maintenances: [
        { id: 'next', name: 'API maintenance', status: 'scheduled', scheduled_for: '2026-11-04T04:00:00Z', scheduled_until: '2026-11-04T06:00:00Z', components: [{ id: 'api', name: 'API' }] },
        { id: 'old', name: 'Completed maintenance', status: 'completed', scheduled_for: '2026-10-01T04:00:00Z', scheduled_until: '2026-10-01T06:00:00Z' },
      ],
    }, [], Date.parse('2026-11-02T00:00:00Z'))
    expect(result).toEqual([{ id: 'next', title: 'API maintenance', scheduledFor: '2026-11-04T04:00:00.000Z', scheduledUntil: '2026-11-04T06:00:00.000Z', componentNames: ['API'] }])
  })

  it('drops a window the provider marked completed before its planned end', () => {
    const data = {
      status: { indicator: 'none', description: 'ok' },
      scheduled_maintenances: [{ id: 'early', name: 'Finished early', status: 'completed', scheduled_for: '2026-11-02T04:00:00Z', scheduled_until: '2026-11-04T06:00:00Z' }],
    }
    expect(parseScheduledMaintenances(data, undefined, Date.parse('2026-11-03T00:00:00Z'))).toEqual([])
  })

  it('drops a window once its planned end has passed, even while the provider still says in_progress', () => {
    const data = {
      status: { indicator: 'none', description: 'ok' },
      scheduled_maintenances: [{ id: 'x', name: 'US Compute Maintenance', status: 'in_progress', scheduled_for: '2026-11-03T00:00:00Z', scheduled_until: '2026-11-03T06:00:00Z' }],
    }
    expect(parseScheduledMaintenances(data, undefined, Date.parse('2026-11-03T05:00:00Z'))).toHaveLength(1)
    expect(parseScheduledMaintenances(data, undefined, Date.parse('2026-11-03T07:00:00Z'))).toEqual([])
  })

  it('carries the provider\'s latest note as the description (status.bfl.ml, 2026-11-03)', () => {
    const body = 'DC team carries out work targeting storage reliability improvements, no downtime is expected, there can be occasional latency spikes.'
    const data = {
      status: { indicator: 'none', description: 'ok' },
      scheduled_maintenances: [
        { id: 'd6t9c8tqbz25', name: 'EU cluster storage maintenance', status: 'scheduled', scheduled_for: '2026-11-04T04:00:00.000Z', scheduled_until: '2026-11-04T10:00:00.000Z', incident_updates: [{ body, created_at: '2026-10-30T12:38:59.940Z' }] },
        { id: 'silent', name: 'No note', status: 'scheduled', scheduled_for: '2026-11-05T04:00:00.000Z', scheduled_until: null, incident_updates: [] },
      ],
    }
    const [bfl, silent] = parseScheduledMaintenances(data, undefined, Date.parse('2026-11-03T00:00:00Z'))
    expect(bfl.description).toBe(body)
    expect(silent).not.toHaveProperty('description')
  })

  it('on a shared page, keeps a window only for the service whose components it names', () => {
    // Shape of status.claude.com's 2025-08-29 window: claude.ai only.
    const data = {
      status: { indicator: 'none', description: 'ok' },
      scheduled_maintenances: [{ id: 'mw', name: 'claude.ai maintenance', status: 'scheduled', scheduled_for: '2026-11-04T01:25:00Z', scheduled_until: '2026-11-04T02:40:00Z', components: [{ id: 'rwppv331jlwc', name: 'claude.ai' }] }],
    }
    const now = Date.parse('2026-11-03T00:00:00Z')
    expect(parseScheduledMaintenances(data, ['rwppv331jlwc'], now)).toHaveLength(1)
    expect(parseScheduledMaintenances(data, ['k8w3r06qmzrp'], now)).toEqual([])
  })
})

describe('parseUptimeData', () => {
  const makeHtml = (uptimeData: object) =>
    `<script>var uptimeData = ${JSON.stringify(uptimeData)}</script>`

  it('parses uptime% with 30% partial weight', () => {
    const html = makeHtml({
      comp1: {
        days: [
          { date: '2026-03-01', outages: { p: 1000, m: 0 } },
          { date: '2026-03-02', outages: { p: 0, m: 0 } },
          { date: '2026-03-03', outages: {} },
        ],
      },
    })
    const result = parseUptimeData(html, 'comp1')
    expect(result.uptimePercent).not.toBeNull()
    // 3 valid days, weighted outage = 0 + 300 (1000*0.3) = 300
    // uptime = (1 - 300 / (3 * 86400)) * 100
    const expected = Math.floor((1 - 300 / (3 * 86400)) * 10000) / 100
    expect(result.uptimePercent).toBe(expected)
  })

  it('uses floor to avoid overstating uptime (tiny outage should not round to 100%)', () => {
    // #1006 — the window is the trailing 30 days of the ~90 the page embeds, so the outage has to sit
    // INSIDE it (here: the most recent day). A 302s partial outage → weighted = 90.6s
    // round: (1 - 90.6 / 2592000) * 10000 = 9999.65... → round = 10000 → 100.00% (wrong)
    // floor: 9999.65... → floor = 9999 → 99.99% (correct)
    const days = Array.from({ length: 90 }, (_, i) => ({
      date: `2026-${String(Math.floor(i / 28) + 1).padStart(2, '0')}-${String((i % 28) + 1).padStart(2, '0')}`,
      outages: i === 89 ? { p: 302, m: 0 } : { p: 0, m: 0 },
    }))
    const html = makeHtml({ comp1: { days } })
    const result = parseUptimeData(html, 'comp1')
    expect(result.uptimePercent).toBe(99.99)
    expect(result.uptimePercent).toBeLessThan(100)
  })

  it('sets dailyImpact from the day\'s weighted outage seconds, not from which bucket dominates (#2060)', () => {
    const html = makeHtml({
      comp1: {
        days: [
          // The first three days are the Kimi Code group figures from #2060's evidence table.
          { date: '2026-03-01', outages: { p: 50, m: 0 } },    // 15s weighted
          { date: '2026-03-02', outages: { p: 349, m: 0 } },   // 104.7s
          { date: '2026-03-03', outages: { p: 3610, m: 0 } },  // 1083s
          { date: '2026-03-04', outages: { p: 0, m: 3000 } },  // 3000s — exactly the critical cut
          { date: '2026-03-05', outages: { p: 100, m: 200 } }, // m > p, but only 230s
        ],
      },
    })
    const result = parseUptimeData(html, 'comp1')
    expect(result.dailyImpact['2026-03-01']).toBe('minor')
    expect(result.dailyImpact['2026-03-02']).toBe('minor')
    expect(result.dailyImpact['2026-03-03']).toBe('major')
    expect(result.dailyImpact['2026-03-04']).toBe('critical')
    expect(result.dailyImpact['2026-03-05']).toBe('minor') // the old `m > p` rule painted this critical
    // Lock the combined-impact uptime% formula: MAJOR_WEIGHT(1.0) × m + MINOR_WEIGHT(0.3) × p
    // Day 1: 15 ; Day 2: 104.7 ; Day 3: 1083 ; Day 4: 3000 ; Day 5: 1.0×200 + 0.3×100 = 230 ; total = 4432.7s over 5 days
    const expected = Math.floor((1 - 4432.7 / (5 * 86400)) * 10000) / 100
    expect(result.uptimePercent).toBe(expected)
  })

  it('a day with only partial-outage seconds stops at major, however long (#2060)', () => {
    const html = makeHtml({
      comp1: {
        days: [
          { date: '2026-03-01', outages: { p: 15301, m: 0 } }, // 4590s weighted: over the critical cut
          { date: '2026-03-02', outages: { p: 86400, m: 0 } }, // the whole day
          { date: '2026-03-03', outages: { p: 86400, m: 1 } }, // one major-outage second lifts the cap
          { date: '2026-03-04', outages: { p: 10000, m: 0 } }, // exactly 3000s weighted, still partial only
        ],
      },
    })
    const result = parseUptimeData(html, 'comp1')
    expect(result.dailyImpact['2026-03-01']).toBe('major')
    expect(result.dailyImpact['2026-03-02']).toBe('major')
    expect(result.dailyImpact['2026-03-03']).toBe('critical')
    expect(result.dailyImpact['2026-03-04']).toBe('major')
  })

  it('paints exactly the days with any outage, whatever the level (#2060)', () => {
    const days = [
      { p: 0, m: 0 }, { p: 1, m: 0 }, { p: 0, m: 1 }, { p: 1, m: 1 },
      { p: 86400, m: 0 }, { p: 0, m: 86400 }, { p: 599, m: 0 },
    ].map((outages, i) => ({ date: `2026-03-0${i + 1}`, outages }))
    const result = parseUptimeData(makeHtml({ comp1: { days } }), 'comp1')
    expect(Object.keys(result.dailyImpact)).toEqual(
      days.filter((d) => d.outages.p > 0 || d.outages.m > 0).map((d) => d.date),
    )
  })

  it('a multi-component scope takes the worst level over its members on each day (#2060)', () => {
    const html = makeHtml({
      compA: { days: [{ date: '2026-03-01', outages: { p: 50, m: 0 } }, { date: '2026-03-02', outages: { p: 0, m: 0 } }, { date: '2026-03-03', outages: { p: 0, m: 3000 } }] },
      compB: { days: [{ date: '2026-03-01', outages: { p: 15301, m: 0 } }, { date: '2026-03-02', outages: { p: 349, m: 0 } }, { date: '2026-03-03', outages: { p: 15301, m: 0 } }] },
    })
    const result = parseUptimeData(html, ['compA', 'compB'])
    expect(result.dailyImpact['2026-03-01']).toBe('major') // compB's 4590s partial-only governs, not compA's 15s
    expect(result.dailyImpact['2026-03-02']).toBe('minor')
    expect(result.dailyImpact['2026-03-03']).toBe('critical') // compA's major outage, not compB's capped partial
  })

  it('returns empty when component not found', () => {
    const html = makeHtml({ other: { days: [] } })
    const result = parseUptimeData(html, 'missing')
    expect(result.dailyImpact).toEqual({})
    expect(result.uptimePercent).toBeNull()
  })

  it('returns empty when no uptimeData in HTML', () => {
    const result = parseUptimeData('<html></html>', 'comp1')
    expect(result.dailyImpact).toEqual({})
    expect(result.uptimePercent).toBeNull()
  })

  // #1006 core coverage — the trailing-window + worst-of paths the rewrite hinges on.
  it('a clean window is exactly 100.00 (not null — a tracked, incident-free component)', () => {
    const days = Array.from({ length: 30 }, (_, i) => ({
      date: `2026-06-${String((i % 28) + 1).padStart(2, '0')}`,
      outages: { p: 0, m: 0 },
    }))
    const result = parseUptimeData(makeHtml({ comp1: { days } }), 'comp1')
    expect(result.uptimePercent).toBe(100)
  })

  it('an outage OUTSIDE the trailing 30-day window is dropped by slice(-windowDays)', () => {
    // 90 days; the ONLY outage sits on the oldest day (index 0) → outside the trailing 30 → 100%.
    const days = Array.from({ length: 90 }, (_, i) => ({
      date: `2026-${String(Math.floor(i / 28) + 1).padStart(2, '0')}-${String((i % 28) + 1).padStart(2, '0')}`,
      outages: i === 0 ? { p: 0, m: 86_400 } : { p: 0, m: 0 },
    }))
    const result = parseUptimeData(makeHtml({ comp1: { days } }), 'comp1')
    expect(result.uptimePercent).toBe(100)
  })

  it('a LIST of ids is a worst-of across the badge scope (LangSmith-class multi-component)', () => {
    const clean = Array.from({ length: 30 }, (_, i) => ({ date: `2026-06-${String((i % 28) + 1).padStart(2, '0')}`, outages: { p: 0, m: 0 } }))
    const withOutage = clean.map((d, i) => (i === 29 ? { ...d, outages: { p: 0, m: 86_400 } } : d)) // 1 full day down
    const html = makeHtml({ compA: { days: clean }, compB: { days: withOutage } })
    const result = parseUptimeData(html, ['compA', 'compB'])
    // worst-of → compB's 1-day-of-30 outage governs, not compA's clean 100%.
    expect(result.uptimePercent).toBe(parseUptimeData(html, 'compB').uptimePercent)
    expect(result.uptimePercent).toBeLessThan(100)
  })

  it('WARNS when a configured badge id no longer resolves — a rotated id must not silently shrink the worst-of', () => {
    const days = Array.from({ length: 30 }, (_, i) => ({ date: `2026-06-${String((i % 28) + 1).padStart(2, '0')}`, outages: { p: 0, m: 0 } }))
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const result = parseUptimeData(makeHtml({ compA: { days } }), ['compA', 'rotated-gone'])
    expect(result.uptimePercent).toBe(100) // still resolves compA
    expect(warn).toHaveBeenCalledOnce()
    expect(warn.mock.calls[0][0]).toContain('1/2 configured components absent')
    warn.mockRestore()
  })

  it('#989 — WARNS when a SINGLE configured badge id is absent (the #956/#958 silent-null trap)', () => {
    const days = Array.from({ length: 30 }, (_, i) => ({ date: `2026-06-${String((i % 28) + 1).padStart(2, '0')}`, outages: { p: 0, m: 0 } }))
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    // A single statusComponentId that isn't present in a NON-empty uptimeData → null uptime + a warn.
    const result = parseUptimeData(makeHtml({ compA: { days } }), 'typoed-id')
    expect(result.uptimePercent).toBeNull()
    expect(warn).toHaveBeenCalledOnce()
    expect(warn.mock.calls[0][0]).toContain("'typoed-id' absent from the page's uptime timelines")
    warn.mockRestore()
  })

  it('#989 — does NOT warn when the parsed uptime timelines are genuinely empty (no false alarm)', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    parseUptimeData(makeHtml({}), 'compA') // empty uptimeData object → quiet
    expect(warn).not.toHaveBeenCalled()
    warn.mockRestore()
  })
})

describe('maintenanceDescription (#1405)', () => {
  it('takes the most recent update, whatever order they arrive in', () => {
    expect(maintenanceDescription([
      { text: 'Scheduled for Tuesday.', at: '2026-11-01T00:00:00Z' },
      { text: 'Moved to Wednesday.', at: '2026-11-02T00:00:00Z' },
    ])).toBe('Moved to Wednesday.')
  })

  it('keeps plain text as written, on one line', () => {
    expect(maintenanceDescription([{ text: 'Requests > 30s may time out\nin us_east_1 (ticket #42, 2 * 3 retries)', at: null }]))
      .toBe('Requests > 30s may time out in us_east_1 (ticket #42, 2 * 3 retries)')
  })

  it('caps the length with an ellipsis', () => {
    const out = maintenanceDescription([{ text: 'word '.repeat(200), at: null }])!
    expect(out.length).toBe(MAINTENANCE_DESCRIPTION_MAX)
    expect(out.endsWith('…')).toBe(true)
  })

  it('is undefined when no update carries text', () => {
    expect(maintenanceDescription([])).toBeUndefined()
    expect(maintenanceDescription([{ text: '   ', at: null }, { text: 42, at: null }])).toBeUndefined()
  })
})

describe('HTML line breaks in update bodies', () => {
  // Incident 4vb3myg6142y at https://www.githubstatus.com/api/v2/incidents.json, read 2026-12-05.
  const BODY = '<br />We are investigating elevated error rates affecting requests to the MAI-Code-2 model. Some users may experience failed requests or temporary service unavailability.<br />Our engineering team is actively investigating the issue and working to restore normal service. We will provide updates as more information becomes available.<br />'
  const parse = (body: string) => parseIncidents({ incidents: [{
    id: '4vb3myg6142y', name: 'Disruption with some GitHub services', status: 'resolved', impact: 'minor',
    created_at: '2026-12-02T12:37:00.000Z', resolved_at: '2026-12-02T12:53:00.000Z',
    incident_updates: [{ status: 'monitoring', body, created_at: '2026-12-02T12:40:36.916Z' }],
  }] } as never)[0].timeline[0].text

  it('become newlines, with none left at the ends', () => {
    expect(parse(BODY)).toBe('We are investigating elevated error rates affecting requests to the MAI-Code-2 model. Some users may experience failed requests or temporary service unavailability.\nOur engineering team is actively investigating the issue and working to restore normal service. We will provide updates as more information becomes available.')
  })

  it.each(['a<br>b', 'a<br/>b', 'a<BR />b'])('%s', (body) => {
    expect(parse(body)).toBe('a\nb')
  })

  it('leaves other angle-bracket text as the provider wrote it', () => {
    // https://status.cerebras.ai/api/v2/incidents.json, read 2026-12-05.
    expect(parse("We've deployed the fix and<affected service> is now recovering.")).toBe("We've deployed the fix and<affected service> is now recovering.")
  })

  it('a body holding only breaks has no text', () => {
    expect(parse('<br />')).toBeNull()
  })

  it('a maintenance note carries no break tag', () => {
    expect(maintenanceDescription([{ text: 'Window starts.<br />Expect errors.<br />', at: '2026-12-02T01:00:00Z' }])).toBe('Window starts. Expect errors.')
    expect(maintenanceDescription([{ text: 'Older note', at: '2026-12-01T01:00:00Z' }, { text: '<br />', at: '2026-12-02T01:00:00Z' }])).toBe('Older note')
  })
})
