import { describe, it, expect } from 'vitest'
import { mapBetterStackImpact, parseRssIncidents, parseXaiRssIncidents } from '../parsers/betterstack'

describe('mapBetterStackImpact (#564)', () => {
  it('maps ONLY explicit broad-outage wording to major', () => {
    expect(mapBetterStackImpact('Partial outage of the API')).toBe('major')
    expect(mapBetterStackImpact('Dashboard unavailable')).toBe('major')
    expect(mapBetterStackImpact('Region offline')).toBe('major')
  })

  it('maps BetterStack generic "went down" monitor flaps to minor (not major) — the #564 calibration', () => {
    // "down" is BetterStack's default phrasing for ANY failed monitor check, not a declared outage,
    // so it must NOT inflate to major (would over-penalize Together/Fireworks's 20/20 "went down").
    expect(mapBetterStackImpact('Whisper Large V3 went down')).toBe('minor')
    expect(mapBetterStackImpact('Web endpoints, Volumes, and 2 other services are down')).toBe('minor')
    expect(mapBetterStackImpact('us-west input plane down')).toBe('minor')
  })

  it('maps degraded / everything else to minor (and never null — that was the bug)', () => {
    expect(mapBetterStackImpact('H200 Scheduling is degraded')).toBe('minor')
    expect(mapBetterStackImpact('Elevated latency on inference')).toBe('minor')
    expect(mapBetterStackImpact('Internal data stores are failing')).toBe('minor')
    expect(mapBetterStackImpact('')).toBe('minor')
  })
})

describe('parseRssIncidents impact mapping (#564)', () => {
  const NOW = Date.parse('2026-06-02T00:00:00Z')
  const item = (title: string, desc: string, incId: string) =>
    `<item><title>${title}</title><link>https://status.modal.com/incident/${incId}</link>` +
    `<pubDate>Mon, 01 Jun 2026 10:00:00 -0000</pubDate>` +
    `<guid>https://status.modal.com/incident/${incId}#a</guid><description>${desc}</description></item>`

  it('maps a "went down" RSS incident to minor (non-null; the #564 calibration — was null before)', () => {
    const xml = `<rss><channel>${item('Web endpoints and Volumes are down', 'Volumes went down.', '1001')}</channel></rss>`
    const incidents = parseRssIncidents(xml, NOW)
    expect(incidents).toHaveLength(1)
    expect(incidents[0].impact).toBe('minor')
  })

  it('maps an explicit "outage" RSS incident to major', () => {
    const xml = `<rss><channel>${item('Major outage across all regions', 'Full service outage', '1005')}</channel></rss>`
    const incidents = parseRssIncidents(xml, NOW)
    expect(incidents[0].impact).toBe('major')
  })

  it('maps a "degraded" RSS incident to minor', () => {
    const xml = `<rss><channel>${item('H200 Scheduling is degraded', 'Investigating elevated latency', '1002')}</channel></rss>`
    const incidents = parseRssIncidents(xml, NOW)
    expect(incidents).toHaveLength(1)
    expect(incidents[0].impact).toBe('minor')
  })

  it('derives severity from the RAW title, not the normalized "— down" display title', () => {
    // The display title is reconstructed as "… — down" for an unresolved incident, but the incident
    // is a *degraded* one — impact must reflect the raw "degraded" wording, not the display word "down".
    const xml = `<rss><channel>${item('Image builds degraded', 'partial degradation', '1003')}</channel></rss>`
    const incidents = parseRssIncidents(xml, NOW)
    expect(incidents[0].title).toContain('— down')   // display title normalizes (unchanged behavior)
    expect(incidents[0].impact).toBe('minor')         // but impact is correctly 'minor'
  })

  it('never emits a null impact for a real incident', () => {
    const xml = `<rss><channel>${item('Internal data stores are failing', 'root cause unknown', '1004')}</channel></rss>`
    expect(parseRssIncidents(xml, NOW)[0].impact).not.toBeNull()
  })

  it('aggregates severity across ALL events in a grouped incident (escalation degraded → outage = major)', () => {
    // Two updates of ONE incident (same /incident/ link). First "degraded", later escalates to "outage".
    // severityText joins all events, so the "outage" wording must win → major (not minor from event 1).
    const ev = (title: string, desc: string, date: string) =>
      `<item><title>${title}</title><link>https://status.modal.com/incident/2001</link>` +
      `<pubDate>${date}</pubDate><guid>https://status.modal.com/incident/2001#${date}</guid>` +
      `<description>${desc}</description></item>`
    const xml = `<rss><channel>` +
      ev('API is degraded', 'investigating elevated errors', 'Mon, 01 Jun 2026 10:00:00 -0000') +
      ev('API recovered', 'full outage resolved', 'Mon, 01 Jun 2026 11:00:00 -0000') +
      `</channel></rss>`
    const incidents = parseRssIncidents(xml, NOW)
    expect(incidents).toHaveLength(1)
    expect(incidents[0].status).toBe('resolved')
    expect(incidents[0].impact).toBe('major') // "outage" in the later event wins over event 1's "degraded"
  })

  it('still drops sub-60s micro-incidents (unchanged by #564)', () => {
    const ev = (title: string, desc: string, date: string) =>
      `<item><title>${title}</title><link>https://status.modal.com/incident/2002</link>` +
      `<pubDate>${date}</pubDate><guid>https://status.modal.com/incident/2002#${date}</guid>` +
      `<description>${desc}</description></item>`
    const xml = `<rss><channel>` +
      ev('Blip went down', 'down', 'Mon, 01 Jun 2026 10:00:00 -0000') +
      ev('Blip recovered', 'recovered', 'Mon, 01 Jun 2026 10:00:30 -0000') + // +30s → micro
      `</channel></rss>`
    expect(parseRssIncidents(xml, NOW)).toHaveLength(0)
  })
})

describe('parseXaiRssIncidents update text (#2121)', () => {
  it('keeps an update body that spans a newline, beside one that does not', () => {
    const xml = `<rss><channel><item><title>[Grok API: Chat (Global, api.x.ai)] API Document Search Outage</title>` +
      `<guid>ps_665a368941fa8b5a</guid>` +
      `<description><![CDATA[` +
      `<div><p><strong>Fri, 27 Nov 2026 16:31:07 GMT</strong></p><h3>Investigating</h3><p>Working closely with our providers for this service.\nAiming to resolve within the hour.</p></div>` +
      `<div><p><strong>Fri, 27 Nov 2026 05:47:13 GMT</strong></p><h3>Investigating</h3><p>Document search on the API is currently unavailable.</p></div>` +
      `]]></description></item></channel></rss>`
    const [inc] = parseXaiRssIncidents(xml)
    expect(inc.timeline.map((t) => [t.at, t.text])).toEqual([
      ['2026-11-27T05:47:13.000Z', 'Document search on the API is currently unavailable.'],
      ['2026-11-27T16:31:07.000Z', 'Working closely with our providers for this service.\nAiming to resolve within the hour.'],
    ])
  })
})

describe('parseXaiRssIncidents impact mapping (#564)', () => {
  it('maps the xAI incident title to a non-null impact', () => {
    const xml = `<rss><channel><item><title>[API] Elevated error rates</title>` +
      `<guid>xai-1</guid>` +
      `<description><![CDATA[<div><strong>Jun 01, 2026 - 10:00 UTC</strong><h3>Investigating</h3><p>Looking into elevated errors</p></div>]]></description>` +
      `</item></channel></rss>`
    const incidents = parseXaiRssIncidents(xml)
    expect(incidents).toHaveLength(1)
    expect(incidents[0].impact).toBe('minor') // "elevated" → minor; was null before #564
  })

  it('maps an explicit "outage" in the xAI timeline text to major', () => {
    const xml = `<rss><channel><item><title>[API] Service disruption</title>` +
      `<guid>xai-2</guid>` +
      `<description><![CDATA[<div><strong>Jun 01, 2026 - 10:00 UTC</strong><h3>Investigating</h3><p>Complete API outage in us-east</p></div>]]></description>` +
      `</item></channel></rss>`
    expect(parseXaiRssIncidents(xml)[0].impact).toBe('major')
  })

  it('does NOT false-match severity in raw CDATA markup (severity comes from stripped timeline text)', () => {
    // The raw desc contains class="offline-banner" — must NOT make this 'major'; the <p> text is benign.
    const xml = `<rss><channel><item><title>[API] Minor latency</title>` +
      `<guid>xai-3</guid>` +
      `<description><![CDATA[<div class="offline-banner"><strong>Jun 01, 2026 - 10:00 UTC</strong><h3>Investigating</h3><p>Slightly elevated latency</p></div>]]></description>` +
      `</item></channel></rss>`
    expect(parseXaiRssIncidents(xml)[0].impact).toBe('minor') // not major from the "offline" CSS class
  })

  // #1337 — the resolution update's stage comes from the provider's `Resolved:` marker, not its prose.
  describe('resolution stage (#1337)', () => {
    /** An xAI item with two updates: an opening one and a closing one at `resolvedAt`. */
    const xaiItem = (closingHeading: string, opts: { resolved?: string; closingAt?: string; status?: string } = {}) => {
      const { resolved = 'Thu, 03 Sep 2026 17:08:11 GMT', closingAt = resolved, status = 'RESOLVED' } = opts
      return `<rss><channel><item><title>[Grok (iOS)] Models outage</title><guid>INCc33a8af</guid>` +
        `<description><![CDATA[` +
        `<h3>Status: ${status}</h3><p>Resolved: ${resolved}</p>` +
        `<div><strong>${closingAt}</strong><h3>${closingHeading}</h3>` +
        `<p>We have resolved the situation, and traffic is healthy again.</p></div>` +
        `<div><strong>Thu, 03 Sep 2026 13:30:00 GMT</strong><h3>Investigating outage</h3>` +
        `<p>Grok is experiencing issues.</p></div>` +
        `]]></description></item></channel></rss>`
    }
    const stages = (xml: string) => parseXaiRssIncidents(xml)[0].timeline.map(t => t.stage)

    it('marks the resolution update resolved even when the heading says nothing of the sort', () => {
      // The real 2026-09-03 heading. Before #1337 this row rendered as "Investigating" while its own
      // text said the service was back.
      expect(stages(xaiItem('Traffic is healthy again'))).toEqual(['investigating', 'resolved'])
    })

    it('covers the other wordings the substring ladder missed', () => {
      // Each previously fell through to `investigating`.
      for (const heading of ['Issue fixed', 'Service Restored', 'Normal Operation Restored', 'Outage is Fixed', 'Solved']) {
        expect(stages(xaiItem(heading)), heading).toEqual(['investigating', 'resolved'])
      }
    })

    it('leaves a heading the ladder already handled unchanged', () => {
      expect(stages(xaiItem('Incident has been resolved'))).toEqual(['investigating', 'resolved'])
    })

    it('does NOT touch an update that is not the resolution instant', () => {
      // Only the entry AT `Resolved:` is stamped — the opening entry keeps the ladder's verdict.
      expect(stages(xaiItem('Traffic is healthy again'))[0]).toBe('investigating')
    })

    it('changes nothing when no update matches the Resolved: instant', () => {
      // Some resolved items carry a `Resolved:` that lines up with no update. They keep today's behaviour.
      const xml = xaiItem('Traffic is healthy again', { closingAt: 'Thu, 03 Sep 2026 17:08:11 GMT', resolved: 'Thu, 03 Sep 2026 19:00:00 GMT' })
      expect(stages(xml)).toEqual(['investigating', 'investigating'])
    })

    it('changes nothing for an incident the provider has not marked RESOLVED', () => {
      const xml = xaiItem('Traffic is healthy again', { status: 'INVESTIGATING' })
      expect(stages(xml)).toEqual(['investigating', 'investigating'])
    })
  })

  it('skips an xAI maintenance entry (#564 — no upstream maintenance filter on this path)', () => {
    const xml = `<rss><channel><item><title>[API] Scheduled maintenance</title>` +
      `<guid>xai-maint</guid>` +
      `<description><![CDATA[<div><strong>Jun 01, 2026 - 10:00 UTC</strong><h3>Scheduled</h3><p>Planned upgrade window</p></div>]]></description>` +
      `</item></channel></rss>`
    expect(parseXaiRssIncidents(xml)).toHaveLength(0)
  })
})

describe('parseRssIncidents — stale-ongoing guard (#602)', () => {
  const NOW = Date.parse('2026-06-02T00:00:00Z')
  // Single unresolved item (no "recovered/resolved" wording), human-titled like Luma's feed.
  const lone = (title: string, date: string, incId: string) =>
    `<item><title>${title}</title><link>https://status.lumalabs.ai/incident/${incId}</link>` +
    `<pubDate>${date}</pubDate><guid>https://status.lumalabs.ai/incident/${incId}#a</guid>` +
    `<description>${title}</description></item>`

  it('marks a months-old unresolved incident as resolved (Luma ray3 Jan-21 case)', () => {
    // No paired "recovered" + last activity ~4.5 months before NOW → stale → resolved.
    const xml = `<rss><channel>${lone('ray3 service degraded', 'Wed, 21 Jan 2026 14:55:00 -0000', 'r1')}</channel></rss>`
    const incidents = parseRssIncidents(xml, NOW)
    expect(incidents).toHaveLength(1)
    expect(incidents[0].status).toBe('resolved')
    expect(incidents[0].resolvedAt).not.toBeNull()
  })

  it('keeps a recent (<7d) unresolved incident as investigating — a real ongoing outage', () => {
    const xml = `<rss><channel>${lone('Dream Machine is degraded', 'Mon, 01 Jun 2026 10:00:00 -0000', 'r2')}</channel></rss>`
    const incidents = parseRssIncidents(xml, NOW)
    expect(incidents).toHaveLength(1)
    expect(incidents[0].status).toBe('investigating')
    expect(incidents[0].resolvedAt).toBeNull()
  })
})
