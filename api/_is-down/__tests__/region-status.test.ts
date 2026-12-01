import { describe, test, expect } from 'vitest'
import { regionStatusOf } from '../region-status'

// Behavioral pin for the TS mirror of regionStatusOf. The SPA copy
// (src/utils/regionStatus.js) is tested in src/utils/__tests__/regionStatus.test.js;
// this file pins the EDGE/Worker mirror's `ongoing`-filter semantics, which the data-only
// region-status-sync.test.ts does NOT cover. This mirror also backs the Worker Discord
// region hint (buildRegionHint → alerts.ts), so its filter must behave identically (#693).

describe('region-status.ts mirror — FedRAMP exclusion (#693)', () => {
  test('openai with ONLY a FedRAMP incident → null (no card, not all-regions-down)', () => {
    const result = regionStatusOf({
      id: 'openai',
      status: 'degraded',
      incidents: [
        {
          id: 'fr1',
          status: 'investigating',
          title: 'FedRAMP workspaces and API orgs have degraded performance',
        },
      ],
    })
    expect(result).toBeNull()
  })

  test('a separate real us-east-1 incident still marks only that region (FedRAMP ignored)', () => {
    const result = regionStatusOf({
      id: 'openai',
      status: 'degraded',
      incidents: [
        { id: 'fr1', status: 'investigating', title: 'FedRAMP workspaces and API orgs have degraded performance' },
        { id: 'r1', status: 'investigating', title: 'Elevated errors in us-east-1' },
      ],
    })
    expect(result).not.toBeNull()
    expect(result!.ongoingCount).toBe(1)
    expect(result!.allDown).toBe(false)
    expect(result!.regions.find((r) => r.key === 'us-east-1')!.status).toBe('incident')
    expect(result!.regions.find((r) => r.key === 'us-west-2')!.status).toBe('ok')
  })

  test('a FedRAMP incident that co-names a real region is NOT dropped', () => {
    const result = regionStatusOf({
      id: 'openai',
      status: 'degraded',
      incidents: [
        { id: 'fr2', status: 'investigating', title: 'Elevated errors in us-east-1 and FedRAMP workspaces' },
      ],
    })
    expect(result).not.toBeNull()
    expect(result!.ongoingCount).toBe(1)
    expect(result!.regions.find((r) => r.key === 'us-east-1')!.status).toBe('incident')
    expect(result!.regions.find((r) => r.key === 'us-west-2')!.status).toBe('ok')
  })
})

// This mirror also backs the Worker Discord region hint (buildRegionHint), so the switchability
// gate must hold here too — otherwise Discord keeps recommending a region the reader cannot pick.
describe('region-status.ts mirror — region-aware but not region-switchable (#973)', () => {
  test('openai: regions still resolve, recommendedRegion is null, no docs link', () => {
    const result = regionStatusOf({
      id: 'openai',
      status: 'degraded',
      incidents: [{ id: 'r1', status: 'investigating', title: 'Elevated errors in us-east-1' }],
    })
    expect(result).not.toBeNull()
    expect(result!.hasRegionSpecific).toBe(true)
    expect(result!.regions.find((r) => r.key === 'us-east-1')!.status).toBe('incident')
    expect(result!.okRegions.map((r) => r.key)).toEqual(['us-west-2', 'eu-central-1'])
    expect(result!.recommendedRegion).toBeNull()
    expect(result!.docsUrl).toBeUndefined()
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

describe('region-status.ts mirror — global-incident fallback gated by service status (#1149)', () => {
  test('operational service with region-less incident returns null (no fallback)', () => {
    const result = regionStatusOf({
      id: 'openai',
      status: 'operational',
      incidents: [{ id: 'o1', status: 'investigating', title: 'Elevated error rates' }],
    })
    expect(result).toBeNull()
  })

  test('degraded service with region-less incident triggers global fallback', () => {
    const result = regionStatusOf({
      id: 'openai',
      status: 'degraded',
      incidents: [{ id: 'o1', status: 'investigating', title: 'Elevated error rates' }],
    })
    expect(result).not.toBeNull()
    expect(result!.allDown).toBe(true)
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
    expect(run(title, comps).hasRegionSpecific).toBe(false)
  })
})
