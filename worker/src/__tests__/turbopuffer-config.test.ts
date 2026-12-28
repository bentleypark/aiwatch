// #857 — pin the turbopuffer service config. turbopuffer is a serverless vector-search DB added as the
// Vector fallback sibling for Pinecone (un-blocks the vector sub-tier, #601). Its status page is an
// **incident.io** page (ULID component ids, `component_uptimes`) that merely serves a Statuspage-compatible
// summary.json; it has no overall component, so the badge deliberately rides the overall page indicator and
// official uptime is a worst-of over the API-component roster (`incidentIoComponentId`).
// Several load-bearing fields are intentionally ABSENT — a regression that silently ADDS them (or drops
// addedAt) has no other runtime signal. Mirrors fal-config.test.ts (#758) / image-services-config.test.ts (#756).
//
// The uptime roster (Dashboard excluded) is pinned by value below; the worst-of parser in
// turbopuffer-uptime.test.ts.

import { describe, it, expect } from 'vitest'
import { SERVICES, SERVICE_ADDED_AT } from '../services'
import { EXCLUDE_FALLBACK, API_TIER, TIER_LABEL, getFallbacks, tierLabelFor, routingTier, routedCapability } from '../fallback'
import { PROBE_TARGETS } from '../probe'

describe('#857 turbopuffer vector service config', () => {
  it('turbopuffer is an incident.io service with the overall-indicator badge (no statusComponentId)', () => {
    const s = SERVICES.find((x) => x.id === 'turbopuffer')
    expect(s, 'turbopuffer missing from SERVICES').toBeDefined()
    expect(s!.name).toBe('turbopuffer')
    expect(s!.provider).toBe('turbopuffer')
    expect(s!.category).toBe('api')
    expect(s!.statusUrl).toBe('https://status.turbopuffer.com')
    expect(s!.apiUrl).toBe('https://status.turbopuffer.com/api/v2/summary.json')
    // The page has no overall component, so the badge rides the overall page indicator
    // (status-determination step 4). These MUST stay absent — adding a statusComponentId would silently
    // point the badge/calendar at a single component (and activate the Atlassian-only parseUptimeData).
    expect(s!.statusComponentId, 'turbopuffer must have no statusComponentId (no overall component)').toBeUndefined()
    expect(s!.statusComponentIds).toBeUndefined()
  })

  it('#1673 / #2131 — the breakdown lists every API component, in page order, and not the Dashboard', () => {
    const s = SERVICES.find((x) => x.id === 'turbopuffer')!
    expect(s.displayComponentIds).toEqual([
      '01KMGBMBN21AW19JHKPFJJJFN1', // gcp-asia-northeast3
      '01K0Q28Y80TDVJ2HYNEJ99W98G', // gcp-asia-southeast1
      '01K0Q28Y80K7Y1SSEX7Z2NYXNK', // gcp-europe-west3
      '01K0Q28Y80NZ19ARGHR79HTKZJ', // gcp-northamerica-northeast2
      '01K0Q1X4P70458SR04MTQ2CA7F', // gcp-us-central1
      '01K0Q28Y80TXNQD9N86J2EXSRT', // gcp-us-east4
      '01K0Q28Y80N7CW8FF73CEVK0YD', // gcp-us-west1
      '01M4H3T50F41JZN21BTJ5746QM', // aws-ap-southeast-1
      '01K0Q28Y8010Y0QES8NQ9TSA0N', // aws-ap-southeast-2
      '01K0Q28Y8002ZDVXC1HEM8WBRA', // aws-eu-central-1
      '01KMGBMBN2VKMTFD9T6WBBY1DQ', // aws-eu-west-1
      '01K0Q28Y80F4SGGMEYYG7G9GWZ', // aws-us-east-1
      '01K0Q28Y80DA6WT9WN08K0N96C', // aws-us-east-2
      '01K0Q28Y801TPC8YT7PS1CXVMR', // aws-us-west-2
      '01KMGBMBN2JWWWC92RADN719MQ', // aws-ap-south-1
      '01KMGBMBN2JJYP251E9JA8WB1H', // aws-eu-west-2
      '01M1EB2MF3HY0FGY4G4XKG6NWD', // aws-ca-central-1
      '01M1ENXV57AJASWNHCRYDGS5N8', // aws-sa-east-1
      '01M1ENXV5779G7VTW967EJHE5H', // gcp-us-east1
      '01M1ENXV572CR9QK3M3RB2236R', // gcp-europe-west1
      '01M970Z7HQRJ1V1FHMPGX8AM0F', // embeddings (#2131)
    ])
  })

  it('#1673 — every component in the uptime roster is also in the breakdown', () => {
    const s = SERVICES.find((x) => x.id === 'turbopuffer')!
    const missing = (s.incidentIoComponentId as string[]).filter((id) => !(s.displayComponentIds ?? []).includes(id))
    expect(missing).toEqual([])
  })

  it('turbopuffer sources official uptime from incident.io (the #857 uptime regression guard)', () => {
    // The original bug: with NEITHER statusComponentId NOR incidentIoComponentId, services.ts `needsHtml`
    // never fetched the status page HTML, so no uptime parser ran and uptime30d stayed null — the score
    // silently used the /60 no-uptime rescale even though the page published uptime all along. Dropping
    // incidentIoComponentId would reinstate exactly that, with no runtime signal.
    const s = SERVICES.find((x) => x.id === 'turbopuffer')!
    expect(Array.isArray(s.incidentIoComponentId), 'turbopuffer uptime = worst-of an API-component roster').toBe(true)
    expect((s.incidentIoComponentId as string[]).length, 'an empty roster is a silent uptime drop').toBeGreaterThan(0)
  })

  it('turbopuffer\'s uptime roster is exactly the API components, Dashboard excluded, pinned by value (#1452, #2131)', () => {
    const s = SERVICES.find((x) => x.id === 'turbopuffer')!
    expect(s.incidentIoComponentId).toEqual([
      '01KMGBMBN2JWWWC92RADN719MQ', '01K0Q28Y8010Y0QES8NQ9TSA0N', '01K0Q28Y8002ZDVXC1HEM8WBRA',
      '01KMGBMBN2VKMTFD9T6WBBY1DQ', '01KMGBMBN2JJYP251E9JA8WB1H', '01K0Q28Y80F4SGGMEYYG7G9GWZ',
      '01K0Q28Y80DA6WT9WN08K0N96C', '01K0Q28Y801TPC8YT7PS1CXVMR', '01KMGBMBN21AW19JHKPFJJJFN1',
      '01K0Q28Y80TDVJ2HYNEJ99W98G', '01K0Q28Y80K7Y1SSEX7Z2NYXNK', '01K0Q28Y80NZ19ARGHR79HTKZJ',
      '01K0Q1X4P70458SR04MTQ2CA7F', '01K0Q28Y80TXNQD9N86J2EXSRT', '01K0Q28Y80N7CW8FF73CEVK0YD',
      '01M1EB2MF3HY0FGY4G4XKG6NWD', '01M1ENXV57AJASWNHCRYDGS5N8', '01M1ENXV5779G7VTW967EJHE5H',
      '01M1ENXV572CR9QK3M3RB2236R', '01M4H3T50F41JZN21BTJ5746QM', // aws-ap-southeast-1 (created 2026-10-09)
      '01M970Z7HQRJ1V1FHMPGX8AM0F', // embeddings (#2131)
    ])
  })

  it('turbopuffer carries addedAt so the #802 coverage gate holds it out of the ranking for 30 days', () => {
    // Dropping addedAt would let turbopuffer rank immediately on a thin observed window.
    const s = SERVICES.find((x) => x.id === 'turbopuffer')!
    expect(s.addedAt).toBe('2026-07-01')
    expect(SERVICE_ADDED_AT['turbopuffer']).toBe('2026-07-01')
  })

  it('turbopuffer is probed (the Responsiveness component — uptime comes from the status page)', () => {
    const t = PROBE_TARGETS.find((x) => x.id === 'turbopuffer')
    expect(t, 'turbopuffer probe target missing').toBeDefined()
    expect(t!.url).toBe('https://api.turbopuffer.com')
  })

  it('#857 — pinecone + turbopuffer form the Tier 8 "Vector" fallback pair (both un-excluded)', () => {
    expect(EXCLUDE_FALLBACK.includes('turbopuffer'), 'turbopuffer must NOT be excluded').toBe(false)
    expect(EXCLUDE_FALLBACK.includes('pinecone'), 'pinecone must be un-excluded (#857)').toBe(false)
    expect(API_TIER['turbopuffer']).toBe(8)
    expect(API_TIER['pinecone']).toBe(8)
    expect(TIER_LABEL[8]).toBe('Vector')
    expect(tierLabelFor(8)).toBe('Vector')
  })

  it('a down vector DB recommends its vector sibling even with a null (withheld) score', () => {
    // A score can be null (withheld at low confidence, or during a coverage/probe ramp); a service must
    // still be recommendable in that state (getFallbacks filters on status/incident, not score).
    const services = [
      { id: 'pinecone', name: 'Pinecone', category: 'api', status: 'down', aiwatchScore: 40 },
      { id: 'turbopuffer', name: 'turbopuffer', category: 'api', status: 'operational', aiwatchScore: null },
      { id: 'claude', name: 'Claude API', category: 'api', status: 'operational', aiwatchScore: 95 },
    ]
    expect(getFallbacks('pinecone', 'api', services)[0].name).toBe('turbopuffer')
    expect(getFallbacks('turbopuffer', 'api', services.map(s => s.id === 'turbopuffer' ? { ...s, status: 'down' } : s.id === 'pinecone' ? { ...s, status: 'operational' } : s))[0].name).toBe('Pinecone')
  })

  it('#2131 — an embeddings-only outage keeps the Vector tier (no capability routing), like a region outage', () => {
    const pageNames: Record<string, string> = { '01M970Z7HQRJ1V1FHMPGX8AM0F': 'embeddings', '01K0Q28Y80F4SGGMEYYG7G9GWZ': 'aws-us-east-1' }
    const turbopuffer = (degraded: string) => ({
      id: 'turbopuffer', name: 'turbopuffer', category: 'api', status: 'degraded', aiwatchScore: 86,
      components: SERVICES.find((x) => x.id === 'turbopuffer')!.displayComponentIds!
        .map((id) => pageNames[id] ?? 'region')
        .map((name) => ({ name, status: name === degraded ? 'partial_outage' : 'operational' })),
    })
    const peers = [
      { id: 'pinecone', name: 'Pinecone', category: 'api', status: 'operational', aiwatchScore: 80 },
      { id: 'voyageai', name: 'Voyage AI', category: 'api', status: 'operational', aiwatchScore: 80 },
      { id: 'jina', name: 'Jina AI', category: 'api', status: 'operational', aiwatchScore: 80 },
    ]
    expect(routingTier(turbopuffer('embeddings'))).toBeNull()
    expect(routedCapability(turbopuffer('embeddings'))).toBeNull()
    expect(getFallbacks('turbopuffer', 'api', [turbopuffer('embeddings'), ...peers]).map((f) => f.name)).toEqual(['Pinecone'])
    expect(routingTier(turbopuffer('aws-us-east-1'))).toBeNull()
    expect(getFallbacks('turbopuffer', 'api', [turbopuffer('aws-us-east-1'), ...peers])[0].name).toBe('Pinecone')
  })
})
