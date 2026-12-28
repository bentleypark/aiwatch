import { describe, it, expect, vi } from 'vitest'
import {
  parseVitals,
  writeVitalsToKV,
  computeP75,
  archiveVitals,
  formatVitalValue,
  vitalsGrade,
} from '../vitals'

describe('parseVitals', () => {
  it('parses valid payload', () => {
    const result = parseVitals({ metrics: { LCP: 2500, FCP: 1200, TTFB: 800 }, ts: Date.now() })
    expect(result).toEqual({ LCP: 2500, FCP: 1200, TTFB: 800 })
  })

  it('accepts partial metrics', () => {
    const result = parseVitals({ metrics: { LCP: 1500 }, ts: Date.now() })
    expect(result).toEqual({ LCP: 1500 })
  })

  it('returns null for null/undefined/non-object', () => {
    expect(parseVitals(null)).toBeNull()
    expect(parseVitals(undefined)).toBeNull()
    expect(parseVitals('string')).toBeNull()
  })

  it('returns null without metrics object', () => {
    expect(parseVitals({ ts: 123 })).toBeNull()
    expect(parseVitals({ metrics: 'invalid' })).toBeNull()
  })

  it('rejects negative, NaN, or Infinity values', () => {
    expect(parseVitals({ metrics: { LCP: -100 }, ts: 0 })).toBeNull()
    expect(parseVitals({ metrics: { LCP: NaN }, ts: 0 })).toBeNull()
    expect(parseVitals({ metrics: { LCP: Infinity }, ts: 0 })).toBeNull()
  })

  it('ignores unknown metric names', () => {
    expect(parseVitals({ metrics: { UNKNOWN: 100 }, ts: 0 })).toBeNull()
  })

  it('extracts only valid metrics from mixed payload', () => {
    const result = parseVitals({ metrics: { LCP: 2000, UNKNOWN: 50, FCP: -1 }, ts: 0 })
    expect(result).toEqual({ LCP: 2000 })
  })
})

describe('computeP75', () => {
  it('returns 0 for empty array', () => {
    expect(computeP75([])).toBe(0)
  })

  it('returns single value for single-element array', () => {
    expect(computeP75([500])).toBe(500)
  })

  it('computes correct p75 for sorted data', () => {
    // [100, 200, 300, 400] → p75 index = ceil(4*0.75)-1 = 2 → 300
    expect(computeP75([100, 200, 300, 400])).toBe(300)
  })

  it('computes p75 for unsorted data', () => {
    expect(computeP75([400, 100, 300, 200])).toBe(300)
  })

  it('computes p75 for larger dataset', () => {
    const values = Array.from({ length: 100 }, (_, i) => (i + 1) * 10) // 10, 20, ..., 1000
    // p75 index = ceil(100*0.75)-1 = 74 → value = 750
    expect(computeP75(values)).toBe(750)
  })
})

describe('writeVitalsToKV', () => {
  it('creates new entry when no existing data', async () => {
    const stored: Record<string, string> = {}
    const kv = {
      get: vi.fn().mockResolvedValue(null),
      put: vi.fn().mockImplementation((key: string, value: string) => {
        stored[key] = value
        return Promise.resolve()
      }),
    }

    await writeVitalsToKV(kv as unknown as KVNamespace, { LCP: 2500, FCP: 1200 })

    expect(kv.put).toHaveBeenCalledTimes(1)
    const key = Object.keys(stored)[0]
    expect(key).toMatch(/^vitals:\d{4}-\d{2}-\d{2}$/)
    const data = JSON.parse(stored[key])
    expect(data.count).toBe(1)
    expect(data.allValues.LCP).toEqual([2500])
    expect(data.allValues.FCP).toEqual([1200])
    expect(data.allValues.TTFB).toEqual([])
  })

  it('merges with existing KV data', async () => {
    const existing = JSON.stringify({
      count: 5,
      allValues: { LCP: [1000, 2000], FCP: [800], TTFB: [], CLS: [], INP: [] },
    })
    const kv = {
      get: vi.fn().mockResolvedValue(existing),
      put: vi.fn().mockResolvedValue(undefined),
    }

    await writeVitalsToKV(kv as unknown as KVNamespace, { LCP: 3000 })

    const putCall = kv.put.mock.calls[0]
    const data = JSON.parse(putCall[1])
    expect(data.count).toBe(6) // 5 + 1
    expect(data.allValues.LCP).toEqual([1000, 2000, 3000])
  })

  it('caps samples at 2000 per metric', async () => {
    const bigArray = Array.from({ length: 2000 }, (_, i) => i)
    const existing = JSON.stringify({
      count: 2000,
      allValues: { LCP: bigArray, FCP: [], TTFB: [], CLS: [], INP: [] },
    })
    const kv = {
      get: vi.fn().mockResolvedValue(existing),
      put: vi.fn().mockResolvedValue(undefined),
    }

    await writeVitalsToKV(kv as unknown as KVNamespace, { LCP: 9999 })

    const data = JSON.parse(kv.put.mock.calls[0][1])
    expect(data.allValues.LCP).toHaveLength(2000)
    expect(data.allValues.LCP[data.allValues.LCP.length - 1]).toBe(9999)
  })

  it('handles corrupt existing data gracefully', async () => {
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const kv = {
      get: vi.fn().mockResolvedValue('not-json{{{'),
      put: vi.fn().mockResolvedValue(undefined),
    }

    await writeVitalsToKV(kv as unknown as KVNamespace, { LCP: 1000 })

    expect(consoleSpy).toHaveBeenCalledWith(expect.stringContaining('[vitals] corrupt KV data'), expect.any(String), expect.any(String))
    const data = JSON.parse(kv.put.mock.calls[0][1])
    expect(data.count).toBe(1)
    expect(data.allValues.LCP).toEqual([1000])
    consoleSpy.mockRestore()
  })
})

describe('archiveVitals', () => {
  it('archives yesterday p75 summary to history key', async () => {
    const yesterday = new Date(Date.now() - 86_400_000).toISOString().split('T')[0]
    const srcData = {
      count: 50,
      allValues: {
        LCP: [1000, 2000, 3000, 4000],
        FCP: [500, 1000, 1500],
        TTFB: [200, 400],
        CLS: [30, 60],
        INP: [100, 200],
      },
    }
    const stored: Record<string, string> = {}
    const kv = {
      get: vi.fn().mockImplementation((key: string) => {
        if (key === `vitals:history:${yesterday}`) return Promise.resolve(null) // not yet archived
        if (key === `vitals:${yesterday}`) return Promise.resolve(JSON.stringify(srcData))
        return Promise.resolve(null)
      }),
      put: vi.fn().mockImplementation((key: string, value: string) => {
        stored[key] = value
        return Promise.resolve()
      }),
    }

    const result = await archiveVitals(kv as unknown as KVNamespace)
    expect(result).toBe(true)
    expect(kv.put).toHaveBeenCalledTimes(1)

    const histKey = `vitals:history:${yesterday}`
    expect(stored[histKey]).toBeDefined()
    const archived = JSON.parse(stored[histKey])
    expect(archived.count).toBe(50)
    expect(archived.p75.LCP).toBe(3000) // p75 of [1000,2000,3000,4000]
    expect(archived.p75).not.toHaveProperty('allValues') // compact, no raw arrays
    expect(archived.n).toEqual({ LCP: 4, FCP: 3, TTFB: 2, CLS: 2, INP: 2 })
  })

  it('skips if already archived', async () => {
    const yesterday = new Date(Date.now() - 86_400_000).toISOString().split('T')[0]
    const kv = {
      get: vi.fn().mockImplementation((key: string) => {
        if (key === `vitals:history:${yesterday}`) return Promise.resolve('{"count":10}')
        return Promise.resolve(null)
      }),
      put: vi.fn(),
    }

    const result = await archiveVitals(kv as unknown as KVNamespace)
    expect(result).toBe(false)
    expect(kv.put).not.toHaveBeenCalled()
  })

  it('skips if no yesterday data', async () => {
    const kv = {
      get: vi.fn().mockResolvedValue(null),
      put: vi.fn(),
    }

    const result = await archiveVitals(kv as unknown as KVNamespace)
    expect(result).toBe(false)
    expect(kv.put).not.toHaveBeenCalled()
  })
})

describe('vitalsGrade', () => {
  it('rates LCP correctly', () => {
    expect(vitalsGrade('LCP', 2000)).toBe('good')
    expect(vitalsGrade('LCP', 2500)).toBe('good')
    expect(vitalsGrade('LCP', 3000)).toBe('needs-improvement')
    expect(vitalsGrade('LCP', 5000)).toBe('poor')
  })

  it('rates CLS correctly (×1000 scale)', () => {
    expect(vitalsGrade('CLS', 50)).toBe('good')
    expect(vitalsGrade('CLS', 100)).toBe('good')
    expect(vitalsGrade('CLS', 150)).toBe('needs-improvement')
    expect(vitalsGrade('CLS', 300)).toBe('poor')
  })

  it('rates INP correctly', () => {
    expect(vitalsGrade('INP', 150)).toBe('good')
    expect(vitalsGrade('INP', 200)).toBe('good')
    expect(vitalsGrade('INP', 300)).toBe('needs-improvement')
    expect(vitalsGrade('INP', 600)).toBe('poor')
  })
})

describe('formatVitalValue', () => {
  it('shows CLS as a decimal, INP in ms and the rest in seconds', () => {
    expect(formatVitalValue('CLS', 80)).toBe('0.080')
    expect(formatVitalValue('INP', 150)).toBe('150ms')
    expect(formatVitalValue('LCP', 2000)).toBe('2.00s')
  })
})
