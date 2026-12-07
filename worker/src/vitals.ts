// Web Vitals aggregation — collects metrics from frontend, stores daily p75 in KV
// Each beacon request writes directly to KV (no in-memory buffer — isolates are ephemeral)
// 100% collection — every page load sends metrics (one KV write per visit)

export interface VitalsPayload {
  metrics: Partial<Record<VitalName, number>>
  ts: number
}

export type VitalName = 'LCP' | 'FCP' | 'TTFB' | 'CLS' | 'INP'
export const VITAL_NAMES: VitalName[] = ['LCP', 'FCP', 'TTFB', 'CLS', 'INP']

// Max samples per metric to cap KV value size (~50KB)
const MAX_SAMPLES = 2000

/**
 * Validate a vitals payload. Returns extracted metrics or null if invalid.
 */
export function parseVitals(payload: unknown): Partial<Record<VitalName, number>> | null {
  if (!payload || typeof payload !== 'object') return null
  const p = payload as Record<string, unknown>
  const metrics = p.metrics
  if (!metrics || typeof metrics !== 'object') return null

  const m = metrics as Record<string, unknown>
  const result: Partial<Record<VitalName, number>> = {}
  let hasAny = false
  for (const name of VITAL_NAMES) {
    const val = m[name]
    if (typeof val === 'number' && isFinite(val) && val >= 0) {
      result[name] = val
      hasAny = true
    }
  }
  return hasAny ? result : null
}

/** KV storage shape for daily vitals */
interface VitalsKVData {
  count: number
  allValues: Record<VitalName, number[]>
}

function emptyValues(): Record<VitalName, number[]> {
  return { LCP: [], FCP: [], TTFB: [], CLS: [], INP: [] }
}

/**
 * Write vitals directly to KV, merging with existing daily data.
 * Called per-request (not buffered). 100% collection — one write per page visit.
 *
 * KNOWN LIMITATION: KV read-modify-write is not atomic.
 * At current traffic levels, collision probability is negligible.
 * If write volume increases, consider Durable Objects or append-only keys.
 */
export async function writeVitalsToKV(kv: KVNamespace, metrics: Partial<Record<VitalName, number>>): Promise<void> {
  const today = new Date().toISOString().split('T')[0]
  const key = `vitals:${today}`

  // Read existing
  const raw = await kv.get(key)
  let existing: VitalsKVData | null = null
  if (raw) {
    try {
      existing = JSON.parse(raw)
    } catch (err) {
      console.error('[vitals] corrupt KV data, resetting:', key, err instanceof Error ? err.message : err)
    }
  }

  // Merge
  const allValues = existing?.allValues ?? emptyValues()
  for (const name of VITAL_NAMES) {
    const val = metrics[name]
    if (val !== undefined) {
      if (!allValues[name]) allValues[name] = []
      allValues[name].push(val)
      if (allValues[name].length > MAX_SAMPLES) {
        allValues[name] = allValues[name].slice(-MAX_SAMPLES)
      }
    }
  }

  await kv.put(key, JSON.stringify({
    count: (existing?.count ?? 0) + 1,
    allValues,
  }), { expirationTtl: 3 * 86400 })
}

export interface VitalsHistoryRow { count: number; p75: Partial<Record<VitalName, number>>; n?: Partial<Record<VitalName, number>> }

/** A `vitals:{date}` value → the row archived as `vitals:history:{date}`; `n` = samples per metric, and a
 *  metric with none has no `p75`. Throws on bad JSON. */
export function vitalsHistoryRow(raw: string): VitalsHistoryRow | null {
  const data = JSON.parse(raw) as VitalsKVData
  if (!data.count || !data.allValues) return null
  const p75: Partial<Record<VitalName, number>> = {}
  const n: Partial<Record<VitalName, number>> = {}
  for (const name of VITAL_NAMES) {
    const values = data.allValues[name] ?? []
    n[name] = values.length
    if (values.length > 0) p75[name] = computeP75(values)
  }
  return { count: data.count, p75, n }
}

/**
 * Archive yesterday's vitals as a `vitalsHistoryRow` (called every cron cycle; skips once archived).
 * Stores compact { count, p75, n } instead of raw arrays. TTL 90 days.
 * Read by the weekly briefing's Web Vitals line (#2126).
 */
export async function archiveVitals(kv: KVNamespace): Promise<boolean> {
  const yesterday = new Date(Date.now() - 86_400_000).toISOString().split('T')[0]
  const srcKey = `vitals:${yesterday}`
  const destKey = `vitals:history:${yesterday}`

  // Skip if already archived (let KV errors propagate to caller)
  const existing = await kv.get(destKey)
  if (existing) return false

  const raw = await kv.get(srcKey)
  if (!raw) return false

  try {
    const row = vitalsHistoryRow(raw)
    if (!row) return false

    await kv.put(destKey, JSON.stringify(row), {
      expirationTtl: 90 * 86400, // 90 days
    })
    return true
  } catch (err) {
    console.error('[vitals] archive failed:', err instanceof Error ? err.message : err)
    return false
  }
}

/** Compute p75 from an array of numbers */
export function computeP75(values: number[]): number {
  if (values.length === 0) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const idx = Math.ceil(sorted.length * 0.75) - 1
  return sorted[Math.max(0, idx)]
}

/** Rate grade based on Web Vitals thresholds (Good / Needs Improvement / Poor) */
export function vitalsGrade(name: VitalName, value: number): 'good' | 'needs-improvement' | 'poor' {
  // CLS is stored as value × 1000 (e.g., 0.1 → 100)
  switch (name) {
    case 'LCP':  return value <= 2500 ? 'good' : value <= 4000 ? 'needs-improvement' : 'poor'
    case 'FCP':  return value <= 1800 ? 'good' : value <= 3000 ? 'needs-improvement' : 'poor'
    case 'TTFB': return value <= 800 ? 'good' : value <= 1800 ? 'needs-improvement' : 'poor'
    case 'CLS':  return value <= 100 ? 'good' : value <= 250 ? 'needs-improvement' : 'poor'  // ×1000 scale
    case 'INP':  return value <= 200 ? 'good' : value <= 500 ? 'needs-improvement' : 'poor'
    default: { const _exhaustive: never = name; return _exhaustive }
  }
}

export function vitalsEmoji(grade: 'good' | 'needs-improvement' | 'poor'): string {
  return grade === 'good' ? '🟢' : grade === 'needs-improvement' ? '🟡' : '🔴'
}

/** CLS is stored ×1000; INP in ms; the rest in ms, shown in seconds. */
export function formatVitalValue(name: VitalName, val: number): string {
  return name === 'CLS' ? (val / 1000).toFixed(3) : name === 'INP' ? `${val}ms` : `${(val / 1000).toFixed(2)}s`
}

