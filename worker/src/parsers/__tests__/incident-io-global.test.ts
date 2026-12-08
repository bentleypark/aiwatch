import { describe, it, expect, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { parseIncidentIoGlobalPage, computeIncidentIoUptime, correctIncidentIoImpossibleTimes, enrichIncidentIoText, applyTextCache } from '../incident-io'
import { parseIncidents, normalizeStatus } from '../statuspage'
import { SERVICES, resolveSvcStatus, resolveSvcComponents, fetchService } from '../../services'
import { markZeroLengthResolvedIncidentsUnknown, createFetchTracker } from '../../utils'
import type { Incident } from '../../types'
import { markIncidentResolved } from '../../recovery-mark'

// #1066 — LangSmith migrated to an incident.io "global"/multi-region page whose Atlassian v2 compat API
// returns `components: []`. parseIncidentIoGlobalPage rebuilds the summary.json shape from the page-root
// RSC so the rest of the pipeline (resolveSvcStatus / parseIncidents / calendar / miss-tracker) is unchanged.

// ── Synthetic RSC builder (the real backslash-escaped `self.__next_f.push` shape) ────────────────────
// A component catalog entry, and an incidents array, both as they appear escaped inside the RSC string.
const comp = (id: string, name: string) =>
  `\\"component\\":{\\"component_id\\":\\"${id}\\",\\"data_available_since\\":\\"2026-07-10T00:00:00Z\\",` +
  `\\"description\\":\\"$undefined\\",\\"display_uptime\\":true,\\"hidden\\":false,\\"name\\":\\"${name}\\"}`

interface SynIncident {
  id: string; name: string; status: string; type?: string; published_at: string
  affected: Array<{ id: string; current: string; status: string }>
  end_at?: string
  updates?: Array<{ to: string; msg: string; at: string }>
}
const incident = (i: SynIncident) => {
  const acs = i.affected.map((a) =>
    `{\\"component_id\\":\\"${a.id}\\",\\"current_status\\":\\"${a.current}\\",\\"status\\":\\"${a.status}\\"}`).join(',')
  const updates = (i.updates ?? []).map((u) =>
    `{\\"message_string\\":\\"${u.msg}\\",\\"published_at\\":\\"${u.at}\\",\\"to_status\\":\\"${u.to}\\"}`).join(',')
  const summaries = `[{\\"start_at\\":\\"${i.published_at}\\",\\"end_at\\":\\"${i.end_at ?? '$undefined'}\\",\\"worst_component_status\\":\\"partial_outage\\"}]`
  return `{\\"affected_components\\":[${acs}],\\"id\\":\\"${i.id}\\",\\"name\\":\\"${i.name}\\",` +
    `\\"published_at\\":\\"${i.published_at}\\",\\"status\\":\\"${i.status}\\",\\"status_page_id\\":\\"PG\\",` +
    `\\"status_summaries\\":${summaries},\\"type\\":\\"${i.type ?? 'incident'}\\",\\"updates\\":[${updates}]}`
}
// incident_links = the FULL history feed (lightweight); component_impacts = timing + attribution.
const link = (l: { id: string; name: string; status: string; at: string }) =>
  `{\\"id\\":\\"${l.id}\\",\\"name\\":\\"${l.name}\\",\\"permalink\\":\\"https://statuspage.incident.io/x/${l.id}\\",` +
  `\\"published_at\\":\\"${l.at}\\",\\"status\\":\\"${l.status}\\"}`
const impact = (i: { inc: string; comp: string; start: string; end: string; status: string }) =>
  `{\\"component_id\\":\\"${i.comp}\\",\\"end_at\\":\\"${i.end}\\",\\"id\\":\\"IMP\\",\\"start_at\\":\\"${i.start}\\",` +
  `\\"status\\":\\"${i.status}\\",\\"status_page_incident_id\\":\\"${i.inc}\\"}`
const page = (comps: string[], incs: string[], links: string[] = [], impacts: string[] = [], ongoing: string[] = []) =>
  `<script>self.__next_f.push([1,"x:[{${comps.join('},{')}}],` +
  `\\"incident_links\\":[${links.join(',')}],\\"ongoing_incidents\\":[${ongoing.join(',')}],` +
  `\\"component_impacts\\":[${impacts.join(',')}],\\"component_uptimes\\":[],` +
  `\\"incidents\\":[${incs.join(',')}]"])</script>`

const API = '01KX6FV0RRSSTKC5V2GPAMCEQR'
const RUN = '01KX6FV0RR5XXJ0SM3NXZRKMBY'
const APP = '01KX6FV0RRKA56PXCRWEHJTMXM'

describe('parseIncidentIoGlobalPage (#1066)', () => {
  it('rebuilds the component catalog with all-operational default (no active incidents)', () => {
    const html = page([comp(API, 'LangSmith API'), comp(RUN, 'LangSmith Run Ingestion')], [])
    const res = parseIncidentIoGlobalPage(html)
    expect(res).not.toBeNull()
    expect(res!.components).toEqual([
      { id: API, name: 'LangSmith API', status: 'operational' },
      { id: RUN, name: 'LangSmith Run Ingestion', status: 'operational' },
    ])
    expect(res!.status.indicator).toBe('none')
  })

  it('an ACTIVE partial_outage degrades exactly its component; a resolved one does not', () => {
    const html = page(
      [comp(API, 'LangSmith API'), comp(RUN, 'LangSmith Run Ingestion')],
      [
        incident({ id: 'I1', name: 'API errors', status: 'investigating', published_at: '2026-07-18T10:00:00Z',
          affected: [{ id: API, current: 'partial_outage', status: 'partial_outage' }] }),
        incident({ id: 'I2', name: 'old', status: 'resolved', published_at: '2026-07-01T00:00:00Z', end_at: '2026-07-01T01:00:00Z',
          affected: [{ id: RUN, current: 'operational', status: 'partial_outage' }] }),
      ],
    )
    const res = parseIncidentIoGlobalPage(html)!
    const byId = Object.fromEntries(res.components!.map((c) => [c.id, c.status]))
    expect(byId[API]).toBe('partial_outage')  // active → degraded
    expect(byId[RUN]).toBe('operational')     // resolved incident must not degrade
    // normalizeStatus maps the emitted vocab correctly (partial_outage → degraded).
    expect(normalizeStatus(byId[API])).toBe('degraded')
    expect(res.status.indicator).toBe('minor')
  })

  it('full_outage is emitted as major_outage so normalizeStatus reads it as down (not operational)', () => {
    const html = page([comp(API, 'LangSmith API')],
      [incident({ id: 'I3', name: 'API down', status: 'investigating', published_at: '2026-07-18T10:00:00Z',
        affected: [{ id: API, current: 'full_outage', status: 'full_outage' }] })])
    const res = parseIncidentIoGlobalPage(html)!
    expect(res.components![0].status).toBe('major_outage')
    expect(normalizeStatus(res.components![0].status)).toBe('down')
    expect(res.status.indicator).toBe('critical')
  })

  it('drops maintenance-type entries (announced maintenance is not an outage)', () => {
    const html = page([comp(API, 'LangSmith API')],
      [incident({ id: 'M1', name: 'API Maintenance', status: 'investigating', type: 'maintenance',
        published_at: '2026-07-18T10:00:00Z', affected: [{ id: API, current: 'under_maintenance', status: 'under_maintenance' }] })])
    const res = parseIncidentIoGlobalPage(html)!
    expect(res.components![0].status).toBe('operational')
    expect(res.incidents).toHaveLength(0)
  })

  it('maps a resolved incident to the Atlassian shape parseIncidents consumes (text + resolvedAt)', () => {
    const html = page([comp(RUN, 'LangSmith Run Ingestion')],
      [incident({ id: 'I4', name: 'Ingestion is delayed', status: 'resolved',
        published_at: '2026-07-12T21:28:58Z', end_at: '2026-07-12T21:59:18Z',
        affected: [{ id: RUN, current: 'operational', status: 'partial_outage' }],
        updates: [
          { to: 'investigating', msg: 'We are seeing some failures in trace ingestion.', at: '2026-07-12T21:28:58Z' },
          { to: 'resolved', msg: 'Ingestion has recovered.', at: '2026-07-12T21:59:18Z' },
        ] })])
    const res = parseIncidentIoGlobalPage(html)!
    const incidents = parseIncidents(res)
    expect(incidents).toHaveLength(1)
    const inc = incidents[0]
    expect(inc.title).toBe('Ingestion is delayed')
    expect(inc.status).toBe('resolved')
    expect(inc.resolvedAt).toBe('2026-07-12T21:59:18Z')
    expect(inc.componentNames).toEqual(['LangSmith Run Ingestion'])
    // timeline text comes straight from message_string → no enrichment fetch needed
    expect(inc.timeline.map((t) => t.text)).toEqual([
      'We are seeing some failures in trace ingestion.',
      'Ingestion has recovered.',
    ])
  })

  it('includes the FULL history from incident_links (not just the recent `incidents` feed), joined with impacts', () => {
    // A history-only incident (in incident_links + component_impacts, absent from the recent feed) must
    // still appear, with resolvedAt + duration derived from its impact record.
    const html = page(
      [comp(RUN, 'LangSmith Run Ingestion')],
      [], // empty recent feed
      [
        link({ id: 'H1', name: 'Old outage', status: 'resolved', at: '2026-05-13T12:00:00Z' }),
        link({ id: 'H2', name: 'Older outage', status: 'resolved', at: '2026-04-30T09:00:00Z' }),
      ],
      [
        impact({ inc: 'H1', comp: RUN, start: '2026-05-13T12:00:00Z', end: '2026-05-13T12:45:00Z', status: 'partial_outage' }),
        impact({ inc: 'H2', comp: RUN, start: '2026-04-30T09:00:00Z', end: '2026-04-30T12:31:00Z', status: 'full_outage' }),
      ],
    )
    const incidents = parseIncidents(parseIncidentIoGlobalPage(html)!)
    expect(incidents.map((i) => i.id).sort()).toEqual(['H1', 'H2'])
    const h1 = incidents.find((i) => i.id === 'H1')!
    expect(h1.title).toBe('Old outage')
    expect(h1.status).toBe('resolved')
    expect(h1.resolvedAt).toBe('2026-05-13T12:45:00Z') // from the impact end_at
    expect(h1.duration).toBe('45m')
    expect(h1.componentNames).toEqual(['LangSmith Run Ingestion'])
  })

  it('derives the outage window from impact records, not published_at (no negative duration)', () => {
    // Real case: "Increased latency" was published_at 12:58, but its impacts ran 12:18→12:56 — using
    // published_at as the start gave a −3m duration. Start must come from the earliest impact.
    const html = page(
      [comp(API, 'LangSmith API')],
      [],
      [link({ id: 'LATE', name: 'Increased latency', status: 'resolved', at: '2026-05-13T12:58:36Z' })],
      [
        impact({ inc: 'LATE', comp: API, start: '2026-05-13T12:18:00Z', end: '2026-05-13T12:40:00Z', status: 'degraded_performance' }),
        impact({ inc: 'LATE', comp: API, start: '2026-05-13T12:52:00Z', end: '2026-05-13T12:56:00Z', status: 'degraded_performance' }),
      ],
    )
    const inc = parseIncidents(parseIncidentIoGlobalPage(html)!)[0]
    expect(inc.startedAt).toBe('2026-05-13T12:18:00Z') // earliest impact start, NOT published_at
    expect(inc.resolvedAt).toBe('2026-05-13T12:56:00Z') // latest impact end
    expect(inc.duration).toBe('38m')
    expect(Date.parse(inc.resolvedAt!)).toBeGreaterThanOrEqual(Date.parse(inc.startedAt))
  })

  it('drops maintenance-status entries from incident_links', () => {
    const html = page(
      [comp(API, 'LangSmith API')],
      [],
      [
        link({ id: 'H1', name: 'Real outage', status: 'resolved', at: '2026-05-01T00:00:00Z' }),
        link({ id: 'MNT', name: 'API Maintenance', status: 'maintenance_complete', at: '2026-04-28T00:00:00Z' }),
      ],
      [impact({ inc: 'H1', comp: API, start: '2026-05-01T00:00:00Z', end: '2026-05-01T00:30:00Z', status: 'partial_outage' })],
    )
    const res = parseIncidentIoGlobalPage(html)!
    expect(res.incidents!.map((i) => i.name)).toEqual(['Real outage'])
  })

  it('the recent detailed feed wins over its history link (keeps timeline text), no duplicate row', () => {
    const html = page(
      [comp(RUN, 'LangSmith Run Ingestion')],
      [incident({ id: 'D1', name: 'Ingestion is delayed', status: 'resolved',
        published_at: '2026-07-12T21:28:58Z', end_at: '2026-07-12T21:59:18Z',
        affected: [{ id: RUN, current: 'operational', status: 'partial_outage' }],
        updates: [{ to: 'investigating', msg: 'trace ingestion failing', at: '2026-07-12T21:28:58Z' }] })],
      [link({ id: 'D1', name: 'Ingestion is delayed', status: 'resolved', at: '2026-07-12T21:28:58Z' })],
    )
    const incidents = parseIncidents(parseIncidentIoGlobalPage(html)!)
    expect(incidents).toHaveLength(1) // deduped by id
    expect(incidents[0].timeline.map((t) => t.text)).toEqual(['trace ingestion failing'])
  })

  it('reads a component name that quotes a word and carries a backslash', () => {
    const res = parseIncidentIoGlobalPage(page([comp(API, 'Models \\\\\\"beta\\\\\\" A\\\\\\\\B')], []))
    expect(res!.components).toEqual([{ id: API, name: 'Models "beta" A\\B', status: 'operational' }])
  })

  it('returns null when the page carries no component catalog (shape change / wrong format)', () => {
    expect(parseIncidentIoGlobalPage('<html>not incident.io</html>')).toBeNull()
    expect(parseIncidentIoGlobalPage('')).toBeNull()
    // a page that carries its data but lists no component — the catalog guard itself, not the data guard
    expect(parseIncidentIoGlobalPage('<script>self.__next_f.push([1,"\\"component_uptimes\\":[]"])</script>')).toBeNull()
  })
})

// ── Shape-lock against the REAL migrated page (captured 2026-07-18) ──────────────────────────────────
describe('parseIncidentIoGlobalPage — real LangSmith global page fixture (#1066)', () => {
  const html = readFileSync(resolve(__dirname, 'fixtures/langsmith-global-page.html'), 'utf8')

  it('extracts all 10 LangSmith components', () => {
    const res = parseIncidentIoGlobalPage(html)
    expect(res).not.toBeNull()
    expect(res!.components).toHaveLength(10)
    const byId = Object.fromEntries(res!.components!.map((c) => [c.id, c]))
    expect(byId[API]?.name).toBe('LangSmith API')
    expect(byId[RUN]?.name).toBe('LangSmith Run Ingestion')
    expect(byId[APP]?.name).toBe('LangSmith Application')
    // The page is currently clean → the badge worst-of resolves operational.
    for (const id of [API, RUN, APP]) expect(byId[id]?.status).toBe('operational')
    expect(res!.status.indicator).toBe('none')
  })

  it('reconstructs the FULL ~90-day history (14 links − 3 maintenance = 11), with durations', () => {
    const res = parseIncidentIoGlobalPage(html)!
    const incidents = parseIncidents(res)
    // The bug this fixes: only the 2 recent `incidents`-feed entries showed; the older history
    // (incident_links) was dropped. All 11 non-maintenance incidents must now be present.
    expect(incidents).toHaveLength(11)
    // Maintenance entries are excluded.
    expect(incidents.some((i) => /maintenance/i.test(i.title))).toBe(false)
    // History reaches back to April (not just July), and every incident has title + valid startedAt.
    const dates = incidents.map((i) => i.startedAt).sort()
    expect(dates[0] < '2026-05-01').toBe(true)
    for (const inc of incidents) {
      expect(inc.title.length).toBeGreaterThan(0)
      expect(Date.parse(inc.startedAt)).not.toBeNaN()
      expect(inc.duration).toBeTruthy() // computed from component_impacts start/end
      // No resolve before its start (the published_at-after-impact bug would produce a negative duration).
      expect(Date.parse(inc.resolvedAt!)).toBeGreaterThanOrEqual(Date.parse(inc.startedAt))
    }
  })

  it('uptime still computes from the same RSC (the badge worst-of), with a sub-30-day window', () => {
    // component data_available_since is 2026-07-10 on the migrated page → the window is short and honest.
    const io = computeIncidentIoUptime(html, [RUN, API, APP], Date.parse('2026-07-18T00:00:00Z'))
    expect(io).not.toBeNull()
    expect(io!.pct).toBeGreaterThan(0)
    expect(io!.pct).toBeLessThanOrEqual(100)
    expect(io!.days).toBeLessThan(30)
  })
})

// ── Incident severity, multi-component, active rows, shortlink ───────────────────────────────────────
describe('parseIncidentIoGlobalPage — incident row fields (#1066)', () => {
  it('maps impact severity worst-of across an incident\'s components (full>partial>degraded)', () => {
    const cases: Array<[string, 'critical' | 'major' | 'minor']> = [
      ['full_outage', 'critical'], ['partial_outage', 'major'], ['degraded_performance', 'minor'],
    ]
    for (const [ioStatus, atlassian] of cases) {
      const html = page([comp(API, 'LangSmith API')], [],
        [link({ id: 'S', name: 'x', status: 'resolved', at: '2026-05-01T00:00:00Z' })],
        [impact({ inc: 'S', comp: API, start: '2026-05-01T00:00:00Z', end: '2026-05-01T01:00:00Z', status: ioStatus })])
      expect(parseIncidents(parseIncidentIoGlobalPage(html)!)[0].impact).toBe(atlassian)
    }
  })

  it('an incident spanning multiple components: worst-of severity + ALL component names', () => {
    const html = page(
      [comp(API, 'LangSmith API'), comp(RUN, 'LangSmith Run Ingestion')],
      [],
      [link({ id: 'M', name: 'Multi', status: 'resolved', at: '2026-05-01T00:00:00Z' })],
      [
        impact({ inc: 'M', comp: RUN, start: '2026-05-01T00:00:00Z', end: '2026-05-01T00:30:00Z', status: 'degraded_performance' }),
        impact({ inc: 'M', comp: API, start: '2026-05-01T00:05:00Z', end: '2026-05-01T00:40:00Z', status: 'full_outage' }),
      ],
    )
    const inc = parseIncidents(parseIncidentIoGlobalPage(html)!)[0]
    expect(inc.impact).toBe('critical') // worst-of full_outage
    expect([...(inc.componentNames ?? [])].sort()).toEqual(['LangSmith API', 'LangSmith Run Ingestion'])
    expect(inc.startedAt).toBe('2026-05-01T00:00:00Z') // earliest across both impacts
    expect(inc.resolvedAt).toBe('2026-05-01T00:40:00Z') // latest across both impacts
  })

  it('an ACTIVE (ongoing) incident: resolved_at null + non-resolved status + degraded component', () => {
    const html = page([comp(API, 'LangSmith API')],
      [incident({ id: 'A', name: 'ongoing', status: 'investigating', published_at: '2026-07-18T10:00:00Z',
        affected: [{ id: API, current: 'partial_outage', status: 'partial_outage' }] })])
    const res = parseIncidentIoGlobalPage(html)!
    const inc = parseIncidents(res)[0]
    expect(inc.status).toBe('investigating')
    expect(inc.resolvedAt).toBeNull()
    expect(res.components!.find((c) => c.id === API)!.status).toBe('partial_outage')
  })

  it('emits no shortlink from the statuspage.incident.io permalink, which carries no update text (#2137)', () => {
    const html = page([comp(API, 'LangSmith API')], [],
      [link({ id: 'P', name: 'x', status: 'resolved', at: '2026-05-01T00:00:00Z' })],
      [impact({ inc: 'P', comp: API, start: '2026-05-01T00:00:00Z', end: '2026-05-01T00:10:00Z', status: 'partial_outage' })])
    const res = parseIncidentIoGlobalPage(html)!
    expect((res.incidents![0] as { shortlink?: string }).shortlink).toBeUndefined()
  })

  it('takes an incident\'s updates from ongoing_incidents when the incidents array lacks it (#2137)', () => {
    const ongoing = incident({ id: 'O', name: 'ongoing', status: 'monitoring', published_at: '2026-11-23T20:12:13Z',
      affected: [{ id: API, current: 'operational', status: 'full_outage' }],
      updates: [{ to: 'investigating', msg: 'first', at: '2026-11-23T20:12:13Z' }, { to: 'monitoring', msg: 'second', at: '2026-11-23T20:31:47Z' }] })
    const html = page([comp(API, 'LangSmith API')], [],
      [link({ id: 'O', name: 'ongoing', status: 'monitoring', at: '2026-11-23T20:12:13Z' })],
      [impact({ inc: 'O', comp: API, start: '2026-11-23T20:12:13Z', end: '2026-11-23T20:31:47Z', status: 'full_outage' })],
      [ongoing])
    const inc = parseIncidents(parseIncidentIoGlobalPage(html)!)[0]
    expect(inc.timeline.map((e) => [e.stage, e.text])).toEqual([['investigating', 'first'], ['monitoring', 'second']])
  })

  it('the incidents array wins over ongoing_incidents for the same id (#2137)', () => {
    const base = { id: 'B', name: 'both', status: 'monitoring', published_at: '2026-11-23T20:12:13Z',
      affected: [{ id: API, current: 'operational', status: 'full_outage' }] }
    const html = page([comp(API, 'LangSmith API')],
      [incident({ ...base, updates: [{ to: 'monitoring', msg: 'from incidents', at: '2026-11-23T20:31:47Z' }] })],
      [], [],
      [incident({ ...base, updates: [{ to: 'monitoring', msg: 'from ongoing', at: '2026-11-23T20:31:47Z' }] })])
    const incs = parseIncidents(parseIncidentIoGlobalPage(html)!)
    expect(incs).toHaveLength(1)
    expect(incs[0].timeline.map((e) => e.text)).toEqual(['from incidents'])
  })

  it('an ACTIVE incident present only in incident_links is not mislabeled resolved', () => {
    // Row-level honesty: status stays non-resolved. (Component degrade still needs the detailed feed's
    // affected_components, which links lack — documented limitation, active always carries a detailed entry.)
    const html = page([comp(API, 'LangSmith API')], [],
      [link({ id: 'L', name: 'stuck', status: 'investigating', at: '2026-07-18T10:00:00Z' })],
      [impact({ inc: 'L', comp: API, start: '2026-07-18T10:00:00Z', end: '2026-07-18T10:30:00Z', status: 'partial_outage' })])
    const inc = parseIncidents(parseIncidentIoGlobalPage(html)!)[0]
    expect(inc.status).toBe('investigating')
    expect(inc.resolvedAt).toBeNull()
  })
})

// ── Fail-safe: unreadable load-bearing data withholds (does not fabricate operational) ───────────────
describe('parseIncidentIoGlobalPage — fail-safe (#1066/#713)', () => {
  it('returns null when the `incidents` array is present but unparseable (withhold, not fabricate)', () => {
    // Component catalog is fine, but the load-bearing `incidents` array is corrupt → must withhold so the
    // caller flags sourceUnknown instead of showing an all-operational badge during a possible outage.
    const broken = `<script>self.__next_f.push([1,"x:[{${comp(API, 'LangSmith API')}}],\\"component_uptimes\\":[],` +
      `\\"incidents\\":[{\\"id\\":\\"BAD\\",\\"status\\":\\"investigating\\",\\"affected_\`corrupt"])</script>`
    expect(parseIncidentIoGlobalPage(broken)).toBeNull()
  })

  it('reads an incident whose title quotes a word and whose update carries a newline and a backslash', () => {
    const html = page([comp(API, 'LangSmith API')], [
      incident({ id: 'Q1', name: 'Errors on \\\\\\"v2\\\\\\" runs', status: 'investigating', published_at: '2026-07-18T10:00:00Z',
        affected: [{ id: API, current: 'partial_outage', status: 'partial_outage' }],
        updates: [{ to: 'investigating', msg: 'Line one\\\\nC:\\\\\\\\path', at: '2026-07-18T10:00:00Z' }] }),
    ])
    const res = parseIncidentIoGlobalPage(html)
    expect(res).not.toBeNull()
    expect(res!.incidents![0].name).toBe('Errors on "v2" runs')
    expect(res!.incidents![0].incident_updates![0].body).toBe('Line one\nC:\\path')
    expect(res!.components![0].status).toBe('partial_outage')
  })

  it('a missing/empty `incidents` array is a VALID no-active-incidents state (not a failure)', () => {
    const html = page([comp(API, 'LangSmith API')], []) // empty incidents array
    const res = parseIncidentIoGlobalPage(html)
    expect(res).not.toBeNull()
    expect(res!.components![0].status).toBe('operational')
  })

  it('drops an incident that can be placed nowhere in time (no impact start AND no published_at)', () => {
    // A history link lacking published_at, with no matching component_impacts → un-timeable. It must be
    // dropped, NOT emitted with a 1970 `new Date(0)` start. A well-formed sibling is still kept.
    const noTimeLink = `{\\"id\\":\\"NOTIME\\",\\"name\\":\\"broken\\",\\"permalink\\":\\"https://x/NOTIME\\",\\"status\\":\\"resolved\\"}`
    const html = page([comp(API, 'LangSmith API')], [],
      [noTimeLink, link({ id: 'OK', name: 'fine', status: 'resolved', at: '2026-05-01T00:00:00Z' })],
      [impact({ inc: 'OK', comp: API, start: '2026-05-01T00:00:00Z', end: '2026-05-01T00:10:00Z', status: 'partial_outage' })])
    const incidents = parseIncidents(parseIncidentIoGlobalPage(html)!)
    expect(incidents.map((i) => i.id)).toEqual(['OK']) // NOTIME dropped, no 1970 timestamp emitted
  })
})

// ── Integration: the reconstructed summary flows through the real langsmith config ───────────────────
describe('parseIncidentIoGlobalPage → resolveSvcStatus with the real langsmith config (#1066)', () => {
  const langsmith = SERVICES.find((s) => s.id === 'langsmith')!
  const fixture = readFileSync(resolve(__dirname, 'fixtures/langsmith-global-page.html'), 'utf8')

  it('the clean real page resolves the badge worst-of to operational + a 9-component breakdown (Billing is Reference, #1821)', () => {
    const rebuilt = parseIncidentIoGlobalPage(fixture)!
    expect(resolveSvcStatus(langsmith, rebuilt, [])).toBe('operational')
    expect(resolveSvcComponents(langsmith, rebuilt)).toHaveLength(9)
  })

  it('an active full_outage on a badge component drives the real config to `down`', () => {
    const html = page(
      [comp(API, 'LangSmith API'), comp(RUN, 'LangSmith Run Ingestion'), comp(APP, 'LangSmith Application')],
      [incident({ id: 'D', name: 'API down', status: 'investigating', published_at: '2026-07-18T10:00:00Z',
        affected: [{ id: API, current: 'full_outage', status: 'full_outage' }] })],
    )
    const rebuilt = parseIncidentIoGlobalPage(html)!
    // API is in langsmith.statusComponentIds → worst-of major_outage → down.
    expect(resolveSvcStatus(langsmith, rebuilt, [])).toBe('down')
  })
})

describe('#1645 an inverted global-page record reaches the #1390 repair, not the zero-length path', () => {
  it('resolved, published 05:00, summary end 01:00, no impact rows → anchored on the published end, startUnknown only → withheld', async () => {
    const html = page([comp(API, 'LangSmith API')], [
      incident({ id: 'RETRO', name: 'Retro', status: 'resolved', published_at: '2026-09-01T05:00:00.000Z', end_at: '2026-09-01T01:00:00.000Z',
        affected: [{ id: API, current: 'operational', status: 'partial_outage' }] }),
    ])
    const [inc] = markZeroLengthResolvedIncidentsUnknown(correctIncidentIoImpossibleTimes(parseIncidents(parseIncidentIoGlobalPage(html)!), html))
    expect(inc).toMatchObject({ startedAt: '2026-09-01T01:00:00.000Z', resolvedAt: '2026-09-01T01:00:00.000Z', duration: null, startUnknown: true })
    expect(inc.zeroLengthRecord).toBeUndefined()

    const kv: Record<string, string> = { 'ai:analysis:langsmith:RETRO': JSON.stringify({ summary: 'x', firstEstimatedRecoveryHours: 2 }) }
    const api = { get: async (k: string) => kv[k] ?? null, put: async (k: string, v: string) => { kv[k] = v }, delete: async (k: string) => { delete kv[k] } }
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      expect(await markIncidentResolved(api as never, 'langsmith', inc, '2026-10-08T00:00:00Z')).toBeNull()
      expect(Object.keys(kv).some((k) => k.startsWith('recovered:'))).toBe(false)
      expect(JSON.parse(kv['ai:analysis:langsmith:RETRO']).resolvedAt).toBeUndefined()
    } finally { warn.mockRestore() }
  })

  it('fetchService routes a langsmith global-page record through the same repair', async () => {
    const langsmith = SERVICES.find((x) => x.id === 'langsmith')!
    const html = page([comp(API, 'LangSmith API')], [
      incident({ id: 'RETRO', name: 'Retro', status: 'resolved', published_at: '2026-09-01T05:00:00.000Z', end_at: '2026-09-01T01:00:00.000Z',
        affected: [{ id: API, current: 'operational', status: 'partial_outage' }] }),
    ])
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 200 })))
    try {
      const svc = await fetchService(langsmith, { summary: null, incidents: null, uptimeHtml: html } as never, undefined, {})
      expect(svc.incidents.find((x) => x.id === 'RETRO')).toMatchObject({ startedAt: '2026-09-01T01:00:00.000Z', resolvedAt: '2026-09-01T01:00:00.000Z', startUnknown: true })
    } finally { vi.unstubAllGlobals() }
  })
})

// ── #2137 — the live LangSmith page of 2026-12-08: `"incidents":[]`, the ongoing incident's updates sit in
// `ongoing_incidents`, and the history incidents carry no updates at all.
describe('LangSmith incident timelines (#2137)', () => {
  const pageHtml = readFileSync(resolve(__dirname, 'fixtures/langsmith-global-page-2026-12-08.html'), 'utf8')
  const detailHtml = readFileSync(resolve(__dirname, 'fixtures/langsmith-incident-detail-2026-12-08.html'), 'utf8')
  const BASE = 'https://global.status.smith.langchain.com/gcp-us/incidents'
  const ONGOING = '01M850K8N45Y9A6ZD8GEC76BFC'
  const HISTORY = '01M67EWW2MFF45JR9F57QNNY8C'
  const LATE = '01M4QA4QC98WCYP8Y2MXB1QF8T'
  const lateHtml = readFileSync(resolve(__dirname, 'fixtures/langsmith-incident-detail-late-resolve-2026-12-08.html'), 'utf8')
  const detailPage = (incidentJson: string) => `<script>self.__next_f.push([1,${JSON.stringify(`y:{"incident":${incidentJson}}`)}])</script>`

  const memKv = () => {
    const store = new Map<string, string>()
    const puts: Array<{ key: string; ttl?: number }> = []
    const kv = {
      get: async (k: string) => store.get(k) ?? null,
      put: async (k: string, v: string, o?: { expirationTtl?: number }) => { store.set(k, v); puts.push({ key: k, ttl: o?.expirationTtl }) },
    }
    return { kv: kv as unknown as KVNamespace, store, puts }
  }
  const stubFetch = (html: string) => {
    const calls: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (url: string) => { calls.push(String(url)); return new Response(html, { status: 200 }) }))
    return calls
  }

  it('the ongoing incident gets its two updates from ongoing_incidents', () => {
    const incs = parseIncidents(parseIncidentIoGlobalPage(pageHtml)!)
    const inc = incs.find((i) => i.id === ONGOING)!
    expect(inc.status).toBe('monitoring')
    expect(inc.timeline.map((e) => [e.stage, e.at])).toEqual([
      ['investigating', '2026-11-23T20:12:13.347Z'],
      ['monitoring', '2026-11-23T20:31:47.848Z'],
    ])
    expect(inc.timeline[0].text).toMatch(/^We are seeing a degradation across the platform related to postgres/)
  })

  it('a resolved history incident is scraped from incidentIoBaseUrl, keeps only its own updates, and is cached', async () => {
    const incs = parseIncidents(parseIncidentIoGlobalPage(pageHtml)!).filter((i) => i.id === HISTORY)
    expect(incs[0].timeline).toEqual([])
    const { kv, store, puts } = memKv()
    const calls = stubFetch(detailHtml)
    try {
      const out = await enrichIncidentIoText(incs, BASE, new Map(), kv, createFetchTracker(), true)
      expect(calls).toEqual([`${BASE}/${HISTORY}`])
      expect(out[0].timeline).toEqual([{ stage: 'resolved', at: '2026-10-29T19:56:00Z', text: expect.stringMatching(/^A migration caused an unexpected spike/) }])
      expect(puts).toEqual([{ key: `inctext:${HISTORY}`, ttl: 90 * 86_400 }])
      expect(Object.keys(JSON.parse(store.get(`inctext:${HISTORY}`)!).textByKey)).toEqual(['resolved:2026-10-29T19:56:00Z'])
    } finally { vi.unstubAllGlobals() }
  })

  it('a cached history incident is rebuilt from KV without fetching', async () => {
    const incs = parseIncidents(parseIncidentIoGlobalPage(pageHtml)!).filter((i) => i.id === HISTORY)
    const { kv, store } = memKv()
    store.set(`inctext:${HISTORY}`, JSON.stringify({ textByKey: { 'resolved:2026-10-29T19:56:00Z': 'cached text' }, cachedAt: 'x' }))
    const calls = stubFetch(detailHtml)
    try {
      const out = await enrichIncidentIoText(incs, BASE, new Map(), kv, createFetchTracker(), true)
      expect(calls).toEqual([])
      expect(out[0].timeline).toEqual([{ stage: 'resolved', at: '2026-10-29T19:56:00Z', text: 'cached text' }])
    } finally { vi.unstubAllGlobals() }
  })

  it('keeps a resolve posted days after the impact ended (impact end is not the update clock)', async () => {
    const inc = parseIncidents(parseIncidentIoGlobalPage(pageHtml)!).find((i) => i.id === LATE)!
    expect(inc.resolvedAt).toBe('2026-10-12T06:10:18.76Z')
    stubFetch(lateHtml)
    try {
      const out = await enrichIncidentIoText([inc], BASE, new Map(), memKv().kv, createFetchTracker(), true)
      expect(out[0].timeline.map((e) => [e.stage, e.at])).toEqual([
        ['investigating', '2026-10-12T05:42:35.144Z'],
        ['monitoring', '2026-10-12T06:10:18.76Z'],
        ['resolved', '2026-10-14T16:02:32.123Z'],
      ])
    } finally { vi.unstubAllGlobals() }
  })

  it('takes no other incident\'s updates when the page does not carry this incident, and caches nothing', async () => {
    const inc: Incident = { id: 'H', title: 'x', status: 'resolved', impact: 'minor', startedAt: '2026-11-23T19:30:00Z',
      resolvedAt: '2026-11-23T20:05:00Z', duration: null, timeline: [] }
    const { kv, puts } = memKv()
    stubFetch(detailHtml)
    try {
      const out = await enrichIncidentIoText([inc], BASE, new Map(), kv, createFetchTracker(), true)
      expect(out[0].timeline).toEqual([])
      expect(puts).toEqual([])
    } finally { vi.unstubAllGlobals() }
  })

  it('an incident whose page carries no updates is cached empty and not fetched again', async () => {
    const inc: Incident = { id: 'NOWIN', title: 'x', status: 'resolved', impact: 'minor', startedAt: '2026-06-01T00:00:00Z',
      resolvedAt: '2026-06-01T00:10:00Z', duration: '10m', timeline: [] }
    const { kv, store } = memKv()
    const calls = stubFetch(detailPage('{"id":"NOWIN","status":"resolved","updates":[]}'))
    try {
      const first = await enrichIncidentIoText([inc], BASE, new Map(), kv, createFetchTracker(), true)
      expect(first[0].timeline).toEqual([])
      expect(JSON.parse(store.get('inctext:NOWIN')!).textByKey).toEqual({})
      await enrichIncidentIoText([inc], BASE, new Map(), kv, createFetchTracker(), true)
      expect(calls).toHaveLength(1)
    } finally { vi.unstubAllGlobals() }
  })

  it('an active incident with no entries is not scraped', async () => {
    const inc: Incident = { id: 'ACT', title: 'x', status: 'investigating', impact: 'minor', startedAt: '2026-11-23T20:12:13Z',
      resolvedAt: null, duration: null, timeline: [] }
    const calls = stubFetch(detailHtml)
    try {
      await enrichIncidentIoText([inc], BASE, new Map(), memKv().kv, createFetchTracker(), true)
      expect(calls).toEqual([])
    } finally { vi.unstubAllGlobals() }
  })

  it('fetchService fills both LangSmith timelines from the live page shapes', async () => {
    const langsmith = SERVICES.find((x) => x.id === 'langsmith')!
    const calls: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      calls.push(String(url))
      return new Response(String(url) === `${BASE}/${HISTORY}` ? detailHtml : '{}', { status: 200 })
    }))
    try {
      const svc = await fetchService(langsmith, { summary: null, incidents: null, uptimeHtml: pageHtml } as never, memKv().kv, {})
      expect(svc.incidents.find((i) => i.id === ONGOING)!.timeline).toHaveLength(2)
      expect(svc.incidents.find((i) => i.id === HISTORY)!.timeline.map((e) => e.stage)).toEqual(['resolved'])
      expect(calls).toContain(`${BASE}/${HISTORY}`)
    } finally { vi.unstubAllGlobals() }
  })

  it('applyTextCache rebuilds an empty timeline from cached keys, oldest first, skipping null text', () => {
    const inc: Incident = { id: 'C', title: 'x', status: 'resolved', impact: null, startedAt: '2026-10-29T19:00:00Z',
      resolvedAt: '2026-10-29T20:00:00Z', duration: null, timeline: [] }
    const out = applyTextCache(inc, { textByKey: {
      'resolved:2026-10-29T19:56:00Z': 'b', 'investigating:2026-10-29T19:10:00Z': 'a', 'monitoring:2026-10-29T19:30:00Z': null,
    }, cachedAt: 'x' })
    expect(out.timeline).toEqual([
      { stage: 'investigating', at: '2026-10-29T19:10:00Z', text: 'a' },
      { stage: 'resolved', at: '2026-10-29T19:56:00Z', text: 'b' },
    ])
  })
})
