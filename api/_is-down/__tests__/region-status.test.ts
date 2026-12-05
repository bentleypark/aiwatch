import { describe, test, expect } from 'vitest'
import { regionStatusOf, SERVICE_REGIONS, REGION_SWITCHABLE } from '../region-status'

// Behavioral pin for the TS mirror of regionStatusOf. The SPA copy
// (src/utils/regionStatus.js) is tested in src/utils/__tests__/regionStatus.test.js;
// this file pins the EDGE/Worker mirror's logic, which the data-only
// region-status-sync.test.ts does NOT cover. This mirror also backs the Worker Discord
// region hint (buildRegionHint → alerts.ts).

describe('region-status.ts mirror — region recommendation', () => {
  test('a region-aware service outside REGION_SWITCHABLE gets no recommendation', () => {
    expect(REGION_SWITCHABLE.has('not-switchable')).toBe(false)
    SERVICE_REGIONS['not-switchable'] = [{ key: 'r1', label: 'R1' }, { key: 'r2', label: 'R2' }]
    try {
      const result = regionStatusOf({
        id: 'not-switchable',
        status: 'degraded',
        incidents: [{ id: 'r1', status: 'investigating', title: 'Elevated errors in r1' }],
      })
      expect(result!.incidentRegions.map((r) => r.key)).toEqual(['r1'])
      expect(result!.okRegions.map((r) => r.key)).toEqual(['r2'])
      expect(result!.recommendedRegion).toBeNull()
    } finally {
      delete SERVICE_REGIONS['not-switchable']
    }
  })


  test('pinecone (switchable) still recommends the next healthy region', () => {
    const result = regionStatusOf({
      id: 'pinecone',
      incidents: [{ id: 'p1', status: 'investigating', title: 'AWS us-east-1 degraded' }],
    })
    expect(result!.recommendedRegion!.key).toBe('AWS us-west-2')
    expect(result!.docsUrl).toBe('https://docs.pinecone.io/guides/index-data/create-an-index#cloud-regions')
  })
})

describe('region-status.ts mirror — an incident naming no tracked region marks no region (#2114)', () => {
  test.each([['degraded'], ['down'], ['operational'], [undefined]])(
    'service status %s, region-less incident → null',
    (status) => {
      const result = regionStatusOf({
        id: 'pinecone',
        status,
        incidents: [{ id: 'p1', status: 'investigating', title: 'API authentication broken' }],
      })
      expect(result).toBeNull()
    },
  )

  test('xAI incident in an untracked region (us-west-2) → null', () => {
    const result = regionStatusOf({
      id: 'xai',
      status: 'degraded',
      incidents: [{ id: 'x1', status: 'investigating', title: '[API (us-west-2.api.x.ai)] Enterprise Voice Degraded' }],
    })
    expect(result).toBeNull()
  })

  test('xAI us-west-2 incident plus an eu-west-1 incident → only eu-west-1 marked', () => {
    const result = regionStatusOf({
      id: 'xai',
      status: 'degraded',
      incidents: [
        { id: 'x1', status: 'investigating', title: '[API (us-west-2.api.x.ai)] Enterprise Voice Degraded' },
        { id: 'x2', status: 'investigating', title: '[API (eu-west-1.api.x.ai)] Elevated error rate' },
      ],
    })
    expect(result!.incidentRegions.map((r) => r.key)).toEqual(['eu-west-1'])
    expect(result!.okRegions.map((r) => r.key)).toEqual(['us-east-1'])
    expect(result!.allDown).toBe(false)
    expect(result!.hasGlobalIncident).toBe(true)
  })

  test('always-show bedrock with only an unmatched incident → null', () => {
    const result = regionStatusOf({
      id: 'bedrock',
      status: 'degraded',
      incidents: [{ id: 'b1', status: 'investigating', title: 'Model access issue', componentNames: ['ap-south-1'] }],
    })
    expect(result).toBeNull()
  })

  test('always-show bedrock with no incident → all-OK list', () => {
    const result = regionStatusOf({ id: 'bedrock', status: 'operational', incidents: [] })
    expect(result!.regions.every((r) => r.status === 'ok')).toBe(true)
    expect(result!.allDown).toBe(false)
  })

  test('openai has no region map', () => {
    expect(SERVICE_REGIONS.openai).toBeUndefined()
    expect(regionStatusOf({
      id: 'openai',
      status: 'degraded',
      incidents: [{ id: 'o1', status: 'investigating', title: 'Elevated error rates in the Agents API' }],
    })).toBeNull()
  })
})

describe('region-status.ts mirror — aistudio: filter', () => {
  test('skips aistudio:-prefixed incidents (Gemini direct API has no region breakdown)', () => {
    const result = regionStatusOf({
      id: 'gemini',
      status: 'degraded',
      incidents: [
        { id: 'v1', status: 'investigating', title: 'Vertex outage in us-central1' },
        { id: 'aistudio:a1', status: 'investigating', title: 'Gemini API issue' },
      ],
    })
    expect(result!.incidentRegions.map((r) => r.key)).toEqual(['us-central1'])
    expect(result!.hasGlobalIncident).toBe(false)
    expect(result!.ongoingCount).toBe(1)
  })
})

describe('Pinecone bracket-form title (#2085)', () => {
  const run = (title: string, componentNames?: string[]) =>
    regionStatusOf({ id: 'pinecone', status: 'degraded', incidents: [{ id: 'p1', status: 'investigating', title, componentNames }] })!
  const affectedKeys = (r: NonNullable<ReturnType<typeof regionStatusOf>>) => r.incidentRegions.map((x) => x.key)

  test.each([
    ['[SERVERLESS][GCP][us-central1] Newly created indexes failing to initialize', ['Index Management']],
    ['[Serverless][GCP][us-central1] Partial control plane unavailability for some users', undefined],
  ])('%s → only GCP us-central1, another region recommended', (title: string, comps: string[] | undefined) => {
    const r = run(title, comps)
    expect(r.hasRegionSpecific).toBe(true)
    expect(affectedKeys(r)).toEqual(['GCP us-central1'])
    expect(r.recommendedRegion!.key).toBe('AWS us-east-1')
  })

  test.each([
    ['[GCP][us-central1][europe-west4] Errors on some read operations', ['GCP us-central1', 'GCP europe-west4']],
    ['[AWS][us-east-1][us-west-2] 5xx errors', ['AWS us-east-1', 'AWS us-west-2']],
  ])('every region listed after the cloud is affected: %s', (title: string, keys: string[]) => {
    const r = run(title)
    expect(affectedKeys(r)).toEqual(keys)
    expect(keys).not.toContain(r.recommendedRegion!.key)
  })

  test.each([
    ['[Pods][AWS][us-east-1] Write failures and high latency', ['us-east-1-aws']],
  ])('Pod-index title %s matches no Serverless region', (title: string, comps: string[] | undefined) => {
    expect(run(title, comps)).toBeNull()
  })
})
