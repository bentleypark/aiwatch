import { afterEach, describe, expect, it, vi } from 'vitest'
import { compareDurationRow, DURATION_AUDIT_KEY, runDurationAudit } from '../duration-audit'
import { applyOverridesToIncidents, OVERRIDES_KEY } from '../overrides'
import { buildPartialIncidentArchive, filterSuppressedFromMonthly, MAX_INCIDENTS_PER_SERVICE_IN_ARCHIVE } from '../monthly-archive'

const approval = { id: 'agents', durationMin: 103.7 }
const row = { id: 'agents', startedAt: '2026-12-04T22:46:18Z', resolvedAt: '2026-12-05T00:30:00Z', durationMin: 103.7 }
const now = new Date('2026-12-12T09:00:00Z')

function fixture() {
  const store = new Map([[OVERRIDES_KEY, JSON.stringify([approval])]])
  const put = vi.fn(async (key: string, value: string) => { store.set(key, value) })
  const list = vi.fn(async () => ({ keys: [], list_complete: true }))
  const kv = { get: vi.fn(async (key: string) => store.get(key) ?? null), put, list } as unknown as KVNamespace
  let served: unknown = { period: '2026-12', partial: true, services: { openai: { incidentList: [row] } } }
  let live: unknown = { services: [{ id: 'openai', incidents: [] }] }
  const request = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    expect(init?.method).toBe('GET')
    expect(String(input)).not.toContain('/admin/')
    return Response.json(String(input).includes('/api/report') ? served : live)
  })
  const send = vi.fn<(embed: { title: string; description: string; color: number }) => Promise<boolean>>(async () => true)
  return { store, put, list, kv, request, send, report: (value: unknown) => { served = value }, live: (value: unknown) => { live = value } }
}

afterEach(() => vi.restoreAllMocks())

describe('approved duration comparison', () => {
  it('accepts fractional minutes and equivalent timestamp zones', () => {
    expect(compareDurationRow(approval, row).kind).toBe('healthy')
    expect(compareDurationRow(approval, { ...row, resolvedAt: '2026-12-04T16:30:00-08:00' }).kind).toBe('healthy')
  })
  it.each([0.33333, 0.3333333333333333, 103.7])('accepts the actual applied recovery at millisecond precision for %s minutes', durationMin => {
    const approved = { ...approval, durationMin }
    const [served] = applyOverridesToIncidents([{ ...row, title: 'Agents', status: 'resolved', impact: 'minor', duration: '1h', timeline: [] }], [approved])
    expect(compareDurationRow(approved, { ...served }, true).kind).toBe('healthy')
    expect(compareDurationRow(approved, { ...row, durationMin, resolvedAt: served.resolvedAt }).kind).toBe('healthy')
    const wrongEnd = new Date(Date.parse(served.resolvedAt!) + 1).toISOString()
    expect(compareDurationRow(approved, { ...served, resolvedAt: wrongEnd }, true).kind).toBe('mismatch')
  })
  it('detects uncorrected duration and paperwork recovery', () => {
    expect(compareDurationRow(approval, { ...row, durationMin: 1234.1, resolvedAt: '2026-12-05T19:20:24Z' }).details).toHaveLength(2)
  })
  it.each([{ derived: 'status_history' }, { retainedBridge: true }])('audits operator-pinned served values without a provider freshness claim: %j', flags => {
    expect(compareDurationRow(approval, { ...row, ...flags }).kind).toBe('healthy')
    expect(compareDurationRow(approval, { ...row, ...flags, durationMin: 999 }).kind).toBe('mismatch')
  })
  it('checks live formatted duration and pin marker', () => {
    expect(compareDurationRow(approval, { ...row, duration: '1h 44m', durationPinned: true }, true).kind).toBe('healthy')
    expect(compareDurationRow(approval, { ...row, duration: '20h 35m' }, true).kind).toBe('mismatch')
  })
  it.each([{ startedAt: '' }, { startedAt: 'bad' }, { resolvedAt: null }, { resolvedAt: 'bad' }, { startUnknown: true }])('does not clear warnings on unknown timestamps: %j', change => {
    expect(compareDurationRow(approval, { ...row, ...change }).kind).toBe('unknown')
  })
  it('requires a same-month optional start and retains the stored start across months', () => {
    const changed = { ...approval, startedAt: '2026-12-04T23:00:00.000Z' }
    expect(compareDurationRow(changed, row).kind).toBe('mismatch')
    expect(compareDurationRow(changed, { ...row, startedAt: changed.startedAt, resolvedAt: '2026-12-05T00:43:42Z', startUnknown: true }).kind).toBe('healthy')
    expect(compareDurationRow({ ...approval, startedAt: '2026-11-04T23:00:00Z' }, row).kind).toBe('healthy')
  })
})

describe('daily read-only audit', () => {
  it('shows the service, approved/current archive values and recovery on the correct Korean dates', async () => {
    const f = fixture()
    f.report({ period: '2026-12', services: { openai: { incidentList: [{ ...row, durationMin: 1235, resolvedAt: '2026-12-05T19:20:24Z' }] } } })
    await runDurationAudit(f.kv, f.send, now, f.request)
    const embed = f.send.mock.calls[0][0]
    expect(embed.title).toBe('🧾 OpenAI API — 보정 기록 불일치')
    expect(embed.description).toContain('OpenAI API · 2026-12 월별 기록')
    expect(embed.description).toContain('• 승인: 103.7분\n• 현재: 1,235분')
    expect(embed.description).toContain('• 승인: 2026-12-05 09:30:00 KST\n• 현재: 2026-12-06 04:20:24 KST')
    expect(embed.description).not.toContain('!=')
    expect(embed.description).not.toContain('T19:20:24Z')
  })
  it('sends only redirect modes the Workers runtime accepts and does not treat a redirect as a reading', async () => {
    const f = fixture()
    const request = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.redirect !== 'manual') throw new TypeError(`Invalid redirect value: ${init?.redirect}`)
      return new Response('{}', { status: 302, headers: { Location: 'https://elsewhere.example/' } })
    })
    const state = await runDurationAudit(f.kv, f.send, now, request)
    expect(state?.results.agents.kind).toBe('unknown')
    expect(state?.results.agents.details.join('\n')).toContain('HTTP 302')
    expect(f.send).not.toHaveBeenCalled()
  })
  it('labels the live surface and compares its rounded display without treating it as exact minutes', async () => {
    const f = fixture()
    f.live({ services: [{ id: 'openai', incidents: [{ ...row, duration: '20h 35m', durationPinned: false }] }] })
    await runDurationAudit(f.kv, f.send, now, f.request)
    const embed = f.send.mock.calls[0][0]
    expect(embed.description).toContain('OpenAI API · 현재 상태 목록')
    expect(embed.description).toContain('승인: 103.7분 (화면 표시: 1시간 44분)')
    expect(embed.description).toContain('현재: 20시간 35분')
    expect(embed.description).toContain('보정 적용 표시: 승인 — 적용됨 / 현재 — 미적용')
    expect(embed.description).not.toContain('월별 기록')
  })
  it('uses the public service name for an unknown service id and retains timestamp milliseconds', async () => {
    const f = fixture()
    f.live({ services: [{ id: 'future-provider', name: 'Future Provider', incidents: [{ ...row, resolvedAt: '2026-12-05T00:30:00.125Z', duration: '1h 44m', durationPinned: true }] }] })
    await runDurationAudit(f.kv, f.send, now, f.request)
    const embed = f.send.mock.calls[0][0]
    expect(embed.title).toContain('Future Provider')
    expect(embed.description).toContain('현재: 2026-12-05 09:30:00.125 KST')
  })
  it('does not invent a service or a recovery time for a wholly missing incident', async () => {
    const f = fixture()
    f.report({ period: '2026-12', services: {} })
    await runDurationAudit(f.kv, f.send, now, f.request)
    const embed = f.send.mock.calls[0][0]
    expect(embed.title).toBe('🧾 서비스 확인 불가 — 보정 기록 불일치')
    expect(embed.description).toContain('사건 ID: `agents`')
    expect(embed.description).toContain('승인된 장애 시간: 103.7분')
    expect(embed.description).toContain('확인한 모든 월별 기록에 사건 없음')
    expect(embed.description).not.toContain('복구 시각')
  })
  it('reads public responses, accepts absent historical live rows, and writes only diagnostic TTL state', async () => {
    const f = fixture()
    const result = await runDurationAudit(f.kv, f.send, now, f.request)
    expect(result?.results.agents.kind).toBe('healthy')
    expect(f.send).not.toHaveBeenCalled()
    expect(f.request).toHaveBeenCalledTimes(2)
    expect(f.put.mock.calls.every(([key]) => key === DURATION_AUDIT_KEY)).toBe(true)
    expect(f.put).toHaveBeenCalledWith(DURATION_AUDIT_KEY, expect.any(String), { expirationTtl: 90 * 86400 })
    await runDurationAudit(f.kv, f.send, now, f.request)
    expect(f.request).toHaveBeenCalledTimes(2)
  })
  it('warns once, stays quiet across unknown and changing observed errors, rearms after verified recovery', async () => {
    const f = fixture()
    f.report({ period: '2026-12', services: { openai: { incidentList: [{ ...row, durationMin: 999 }] } } })
    await runDurationAudit(f.kv, f.send, now, f.request)
    await runDurationAudit(f.kv, f.send, new Date('2026-12-13T09:00Z'), f.request)
    f.report({ error: 'unavailable' })
    await runDurationAudit(f.kv, f.send, new Date('2026-12-14T09:00Z'), f.request)
    expect(f.send).toHaveBeenCalledTimes(1)
    f.report({ period: '2026-12', services: { openai: { incidentList: [row] } } })
    await runDurationAudit(f.kv, f.send, new Date('2026-12-15T09:00Z'), f.request)
    f.report({ period: '2026-12', services: {} })
    await runDurationAudit(f.kv, f.send, new Date('2026-12-16T09:00Z'), f.request)
    expect(f.send).toHaveBeenCalledTimes(2)
  })
  it('retries failed delivery in the catch-up window and changed approvals rearm', async () => {
    const f = fixture()
    f.report({ period: '2026-12', services: {} })
    f.send.mockResolvedValueOnce(false)
    expect((await runDurationAudit(f.kv, f.send, now, f.request))?.day).toBe('')
    await runDurationAudit(f.kv, f.send, new Date('2026-12-12T10:00Z'), f.request)
    expect(f.send).toHaveBeenCalledTimes(2)
    f.store.set(OVERRIDES_KEY, JSON.stringify([{ ...approval, durationMin: 18 }]))
    await runDurationAudit(f.kv, f.send, new Date('2026-12-13T09:00Z'), f.request)
    expect(f.send).toHaveBeenCalledTimes(3)
    f.store.set(OVERRIDES_KEY, '[]')
    expect((await runDurationAudit(f.kv, f.send, new Date('2026-12-14T09:00Z'), f.request))?.warned).toEqual({})
  })
  it('does not label a truncated archive or failed scan as healthy or missing', async () => {
    const f = fixture()
    f.report({ period: '2026-12', services: { openai: { incidents: 20, incidentList: [] } } })
    expect((await runDurationAudit(f.kv, f.send, now, f.request))?.results.agents.kind).toBe('unknown')
    f.list.mockResolvedValue({ keys: [], list_complete: false })
    expect((await runDurationAudit(f.kv, f.send, new Date('2026-12-13T09:00Z'), f.request))?.results.agents.kind).toBe('unknown')
    expect(f.send).not.toHaveBeenCalled()
  })
  it('a capped current-month partial cannot declare an older approved row missing or clear its warning', async () => {
    const f = fixture()
    f.report({ period: '2026-12', services: {} })
    await runDurationAudit(f.kv, f.send, now, f.request)
    const retained = Array.from({ length: MAX_INCIDENTS_PER_SERVICE_IN_ARCHIVE }, (_, i) => ({ ...row, id: `kept-${i}`, title: 'Retained', finalStatus: 'resolved' as const }))
    const partial = buildPartialIncidentArchive('2026-12', {
      lastUpdated: now.toISOString(),
      services: { openai: { count: retained.length + 1, totalMinutes: 0, longestMinutes: 0, dates: [], incidentIds: [approval.id, ...retained.map(r => r.id)], durations: { [approval.id]: approval.durationMin }, incidents: retained } },
    })
    f.report(partial)
    const result = await runDurationAudit(f.kv, f.send, new Date('2026-12-13T09:00Z'), f.request)
    expect(result?.results.agents.kind).toBe('unknown')
    expect(result?.warned.agents).toBe(JSON.stringify([approval.durationMin, null]))
    expect(f.send).toHaveBeenCalledTimes(1)
    f.store.delete(DURATION_AUDIT_KEY)
    f.send.mockClear()
    expect((await runDurationAudit(f.kv, f.send, now, f.request))?.results.agents.kind).toBe('unknown')
    expect(f.send).not.toHaveBeenCalled()
  })
  it.each([1, 200])('a truncated partial remains unverifiable after hiding %s retained incidents', async hiddenCount => {
    const f = fixture()
    f.report({ period: '2026-12', services: {} })
    await runDurationAudit(f.kv, f.send, now, f.request)
    const retained = Array.from({ length: 200 }, (_, i) => ({ ...row, id: `kept-${i}`, title: 'Retained', finalStatus: 'resolved' as const }))
    const ids = [approval.id, ...retained.map(r => r.id)]
    const filtered = filterSuppressedFromMonthly({
      lastUpdated: now.toISOString(),
      services: { openai: { count: 201, totalMinutes: 0, longestMinutes: 0, dates: [], incidentIds: ids, durations: Object.fromEntries(ids.map(id => [id, approval.durationMin])), incidents: retained } },
    }, retained.slice(0, hiddenCount).map(r => ({ scope: 'incident', incId: r.id })))
    const partial = buildPartialIncidentArchive('2026-12', filtered)
    expect(filtered.services.openai.incidentIds).toContain(approval.id)
    expect(filtered.services.openai.count).toBe(201 - hiddenCount)
    expect(partial.incidentListComplete).toBe(false)
    expect(partial.services.openai?.incidentList ?? []).toHaveLength(200 - hiddenCount)
    f.report(partial)
    const result = await runDurationAudit(f.kv, f.send, new Date('2026-12-13T09:00Z'), f.request)
    expect(result?.results.agents.kind).toBe('unknown')
    expect(result?.warned.agents).toBe(JSON.stringify([approval.durationMin, null]))
    expect(f.send).toHaveBeenCalledTimes(1)
    f.store.delete(DURATION_AUDIT_KEY)
    f.send.mockClear()
    await runDurationAudit(f.kv, f.send, now, f.request)
    expect(f.send).not.toHaveBeenCalled()
  })
  it('a legacy partial without a total cannot establish that an approval is missing', async () => {
    const f = fixture()
    f.report({ period: '2026-12', partial: true, services: { openai: { incidentList: [] } } })
    expect((await runDurationAudit(f.kv, f.send, now, f.request))?.results.agents.kind).toBe('unknown')
    expect(f.send).not.toHaveBeenCalled()
  })
  it.each([199, 200])('a complete partial with %s detail rows can still detect a missing approval', async count => {
    const f = fixture()
    f.report({ period: '2026-12', partial: true, incidentListComplete: true, services: { openai: { incidents: count, incidentList: Array.from({ length: count }, (_, i) => ({ ...row, id: `kept-${i}` })) } } })
    expect((await runDurationAudit(f.kv, f.send, now, f.request))?.results.agents.kind).toBe('mismatch')
    expect(f.send).toHaveBeenCalledTimes(1)
  })
  it.each([approval.durationMin, 999])('checks a retained approval in a capped partial with duration %s', async durationMin => {
    const f = fixture()
    f.report({ period: '2026-12', partial: true, services: { openai: { incidentList: [{ ...row, durationMin }, ...Array.from({ length: MAX_INCIDENTS_PER_SERVICE_IN_ARCHIVE - 1 }, (_, i) => ({ ...row, id: `kept-${i}` }))] } } })
    const result = await runDurationAudit(f.kv, f.send, now, f.request)
    expect(result?.results.agents.kind).toBe(durationMin === approval.durationMin ? 'healthy' : 'mismatch')
  })
  it('a first unknown observation cannot suppress the first later real mismatch warning', async () => {
    const f = fixture()
    f.report({ error: 'unavailable' })
    await runDurationAudit(f.kv, f.send, now, f.request)
    expect(f.send).not.toHaveBeenCalled()
    f.report({ period: '2026-12', services: {} })
    await runDurationAudit(f.kv, f.send, new Date('2026-12-13T09:00Z'), f.request)
    expect(f.send).toHaveBeenCalledTimes(1)
    expect(f.send.mock.calls[0]).toEqual([expect.objectContaining({ title: expect.stringContaining('보정 기록 불일치') })])
  })
  it('an unverifiable result names the leg that failed and the error it threw', async () => {
    const f = fixture()
    f.request.mockImplementation(async input => {
      if (String(input).includes('/api/report')) throw new TypeError('fetch failed')
      return new Response('upstream', { status: 522 })
    })
    const result = await runDurationAudit(f.kv, f.send, now, f.request)
    expect(result?.results.agents).toEqual({ kind: 'unknown', details: ['live: Error: HTTP 522: /api/status/cached?series=0', 'report 2026-12: TypeError: fetch failed'] })
    expect(JSON.parse(f.store.get(DURATION_AUDIT_KEY)!).results.agents.details).toEqual(result?.results.agents.details)
  })
  it('an archive listing failure and an incomplete incident list each name themselves', async () => {
    const f = fixture()
    f.list.mockRejectedValueOnce(new Error('KV list 500'))
    expect((await runDurationAudit(f.kv, f.send, now, f.request))?.results.agents.details).toEqual(['archive listing: Error: KV list 500'])
    f.report({ period: '2026-12', services: { openai: { incidents: 20, incidentList: [] } } })
    expect((await runDurationAudit(f.kv, f.send, new Date('2026-12-13T09:00Z'), f.request))?.results.agents.details).toEqual(['monthly report incident list incomplete'])
  })
  it('lists at most five monthly report failures and counts the rest', async () => {
    const f = fixture()
    f.list.mockResolvedValue({ keys: ['2026-06', '2026-07', '2026-08', '2026-09', '2026-10', '2026-11'].map(p => ({ name: `archive:monthly:${p}` })), list_complete: true } as never)
    f.request.mockImplementation(async input => {
      if (String(input).includes('/api/report')) throw new TypeError('fetch failed')
      return Response.json({ services: [{ id: 'openai', incidents: [] }] })
    })
    const details = (await runDurationAudit(f.kv, f.send, now, f.request))?.results.agents.details ?? []
    expect(details).toHaveLength(6)
    expect(details.slice(0, 5).every(d => d.endsWith(': TypeError: fetch failed'))).toBe(true)
    expect(details[5]).toBe('2 more report failures')
  })
  it('a failed live read is named even when five or more monthly reports also failed', async () => {
    const f = fixture()
    f.list.mockResolvedValue({ keys: ['2026-07', '2026-08', '2026-09', '2026-10', '2026-11'].map(p => ({ name: `archive:monthly:${p}` })), list_complete: true } as never)
    f.request.mockImplementation(async input => {
      if (String(input).includes('/api/report')) throw new TypeError('fetch failed')
      return new Response('upstream', { status: 522 })
    })
    expect((await runDurationAudit(f.kv, f.send, now, f.request))?.results.agents.details).toContain('live: Error: HTTP 522: /api/status/cached?series=0')
  })
  it('an unknown incident timestamp is reported with the surface it came from', async () => {
    const f = fixture()
    f.report({ period: '2026-12', partial: true, services: { openai: { incidentList: [{ ...row, resolvedAt: null }] } } })
    expect((await runDurationAudit(f.kv, f.send, now, f.request))?.results.agents.details).toEqual(['2026-12 월별 기록: missing or invalid recovery timestamp'])
  })
  it('paginates archive discovery including an empty intermediate page', async () => {
    const f = fixture()
    f.list.mockResolvedValueOnce({ keys: [], list_complete: false, cursor: 'next' } as never)
      .mockResolvedValueOnce({ keys: [{ name: 'archive:monthly:2026-11' }], list_complete: true } as never)
    f.request.mockImplementation(async input => Response.json(String(input).includes('2026-11')
      ? { period: '2026-11', services: {} }
      : String(input).includes('/api/report') ? { period: '2026-12', services: { openai: { incidentList: [row] } } } : { services: [{ incidents: [] }] }))
    expect((await runDurationAudit(f.kv, f.send, now, f.request))?.results.agents.kind).toBe('healthy')
    expect(f.list).toHaveBeenCalledTimes(2)
    expect(f.request.mock.calls.some(([input]) => String(input).includes('2026-11'))).toBe(true)
  })
  it('checks the pending previous month before the first-day archive build', async () => {
    const f = fixture()
    await runDurationAudit(f.kv, f.send, new Date('2026-12-01T09:00Z'), f.request)
    expect(f.request.mock.calls.some(([input]) => String(input).includes('month=2026-11&partial=1'))).toBe(true)
  })
  it('marks a cross-month scan over its limit unverifiable without fetching a truncated subset', async () => {
    const f = fixture()
    f.list.mockResolvedValue({ keys: Array.from({ length: 61 }, (_, i) => ({ name: `archive:monthly:${new Date(Date.UTC(2020, i, 1)).toISOString().slice(0, 7)}` })), list_complete: true } as never)
    expect((await runDurationAudit(f.kv, f.send, now, f.request))?.results.agents.kind).toBe('unknown')
    expect(f.request.mock.calls.every(([input]) => !String(input).includes('/api/report'))).toBe(true)
  })
  it('reads the live list without the probe series, which is most of the full response', async () => {
    const f = fixture()
    await runDurationAudit(f.kv, f.send, now, f.request)
    expect(f.request.mock.calls.map(([input]) => String(input))).toContain('https://aiwatch-worker.p2c2kbf.workers.dev/api/status/cached?series=0')
  })
  it('rejects oversized responses and corrupt diagnostic state without clearing warnings', async () => {
    const f = fixture()
    f.request.mockImplementation(async () => new Response(' '.repeat(4 * 1024 * 1024 + 1)))
    expect((await runDurationAudit(f.kv, f.send, now, f.request))?.results.agents.kind).toBe('unknown')
    f.store.set(DURATION_AUDIT_KEY, '{}')
    f.put.mockClear()
    expect(await runDurationAudit(f.kv, f.send, new Date('2026-12-13T09:00Z'), f.request)).toBeNull()
    expect(f.put).not.toHaveBeenCalled()
  })
  it.each(['not json', '[{"id":"agents","durationMin":"103.7"}]'])('refuses corrupt approvals without writing: %s', async raw => {
    const f = fixture()
    f.store.set(OVERRIDES_KEY, raw)
    expect(await runDurationAudit(f.kv, f.send, now, f.request)).toBeNull()
    expect(f.put).not.toHaveBeenCalled()
    expect(f.send).not.toHaveBeenCalled()
  })
  it('preserves state when dedup cannot be read and tolerates write failure', async () => {
    const f = fixture()
    vi.mocked(f.kv.get).mockRejectedValueOnce(new Error('KV read failed'))
    expect(await runDurationAudit(f.kv, f.send, now, f.request)).toBeNull()
    expect(f.put).not.toHaveBeenCalled()
    f.put.mockRejectedValueOnce(new Error('KV write failed'))
    expect(await runDurationAudit(f.kv, f.send, now, f.request)).toBeNull()
  })
  it('treats HTTP, JSON and body failures as unknown', async () => {
    for (const response of [new Response('bad', { status: 502 }), new Response('bad'), Response.json({})]) {
      const f = fixture()
      f.request.mockResolvedValue(response)
      expect((await runDurationAudit(f.kv, f.send, now, f.request))?.results.agents.kind).toBe('unknown')
    }
  })
})
