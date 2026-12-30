import { describe, it, expect } from 'vitest'
import { latencyCardState, latencyCardSub, latencyTextClass, overviewLatencyCell, latestProbeData, showsLatencyTrend } from '../latencyCard'
import en from '../../locales/en'

const services = [
  { id: 'claude', name: 'Claude API' },
  { id: 'openai', name: 'OpenAI API' },
  { id: 'claudecode', name: 'Claude Code', probeInheritedFrom: 'claude' },
  { id: 'codex', name: 'Codex', probeInheritedFrom: 'openai' },
  { id: 'cursor', name: 'Cursor' },
  { id: 'chatgpt', name: 'ChatGPT' },
]
const byId = (id) => services.find((s) => s.id === id)

describe('latencyCardState (#883)', () => {
  it('directly-probed service → probe state with its own latency', () => {
    const svc = { ...byId('cursor'), latency: 1561 }
    const r = latencyCardState(svc, ['cursor', 'claude'], { cursor: { rtt: 1561 } }, services)
    expect(r).toEqual({ kind: 'probe', rtt: 1561, parentName: null, failure: null })
  })

  it('inherited service → inherited state showing the PARENT current RTT + parent name', () => {
    const svc = { ...byId('claudecode'), latency: null }
    const r = latencyCardState(svc, ['claude', 'openai'], { claude: { rtt: 2065 } }, services)
    expect(r).toEqual({ kind: 'inherited', rtt: 2065, parentName: 'Claude API', failure: null })
  })

  it('Codex inherits from openai', () => {
    const svc = { ...byId('codex'), latency: null }
    const r = latencyCardState(svc, ['openai'], { openai: { rtt: 2024 } }, services)
    expect(r).toEqual({ kind: 'inherited', rtt: 2024, parentName: 'OpenAI API', failure: null })
  })

  it('inherited but parent has NO probe snapshot yet → rtt null (card shows "collecting")', () => {
    const svc = { ...byId('claudecode'), latency: null }
    const r = latencyCardState(svc, [], {}, services)
    expect(r).toEqual({ kind: 'inherited', rtt: null, parentName: 'Claude API', failure: null })
  })

  it('inherited with a FAILED parent probe (rtt <= 0) → rtt null', () => {
    const svc = { ...byId('claudecode'), latency: null }
    const r = latencyCardState(svc, ['claude'], { claude: { rtt: -1 } }, services)
    expect(r.kind).toBe('inherited')
    expect(r.rtt).toBeNull()
  })

  it('non-probed, non-inheriting service → none, and a stray latency value is NOT shown (#1633)', () => {
    // 88 = a status-page fetch time an older Worker (or a pre-#1633 cache snapshot) still carries.
    const svc = { ...byId('chatgpt'), latency: 88 }
    const r = latencyCardState(svc, ['claude'], { claude: { rtt: 100 } }, services)
    expect(r).toEqual({ kind: 'none', rtt: null, parentName: null, failure: null })
  })

  it('direct probe wins over an inheritance flag (a service that is somehow both)', () => {
    const svc = { id: 'claudecode', name: 'Claude Code', probeInheritedFrom: 'claude', latency: 42 }
    const r = latencyCardState(svc, ['claudecode'], { claudecode: { rtt: 42 } }, services)
    expect(r.kind).toBe('probe')
  })

  it('parent name falls back to the id when the parent is not in the services list', () => {
    const svc = { id: 'claudecode', probeInheritedFrom: 'claude', latency: null }
    const r = latencyCardState(svc, [], {}, [])
    expect(r.parentName).toBe('claude')
  })

  it('tolerates missing probeServiceIds / services args', () => {
    const svc = { id: 'chatgpt', latency: 5 }
    expect(latencyCardState(svc, undefined, undefined, undefined)).toEqual({ kind: 'none', rtt: null, parentName: null, failure: null })
  })
})

describe('latencyCardState — a failed probe is named, not shown as "collecting" (#1644)', () => {
  it('#2250 a probe newer than the cached service.latency wins, failed or answered', () => {
    const state = (latency, probe) => latencyCardState({ ...byId('cursor'), latency }, ['cursor'], { cursor: probe }, services)
    expect(state(120, { status: 0, rtt: -1 })).toMatchObject({ rtt: null, failure: { status: 0 } })
    expect(state(null, { status: 401, rtt: 95 })).toMatchObject({ rtt: 95, failure: null })
  })

  it('a 5xx on the own probe → no rtt, failure carries the status', () => {
    const svc = { id: 'helicone', name: 'Helicone', latency: null }
    const r = latencyCardState(svc, ['helicone'], { helicone: { status: 502, rtt: 1436 } }, services)
    expect(r).toEqual({ kind: 'probe', rtt: null, parentName: null, failure: { status: 502 } })
  })

  it('a timeout → failure status 0', () => {
    const svc = { id: 'deepgram', name: 'Deepgram', latency: null }
    const r = latencyCardState(svc, ['deepgram'], { deepgram: { status: 0, rtt: -1 } }, services)
    expect(r.failure).toEqual({ status: 0 })
  })

  it("a 5xx on the PARENT's probe → the inherited card shows no rtt and the failure", () => {
    const r = latencyCardState({ ...byId('claudecode'), latency: null }, ['claude'], { claude: { status: 503, rtt: 380 } }, services)
    expect(r).toEqual({ kind: 'inherited', rtt: null, parentName: 'Claude API', failure: { status: 503 } })
  })

  it('a 401 or a 429 is a measured answer, not a failure', () => {
    const svc = { ...byId('cursor'), latency: 140 }
    expect(latencyCardState(svc, ['cursor'], { cursor: { status: 401, rtt: 140 } }, services).failure).toBeNull()
    expect(latencyCardState({ ...byId('codex'), latency: null }, ['openai'], { openai: { status: 429, rtt: 3 } }, services))
      .toEqual({ kind: 'inherited', rtt: 3, parentName: 'OpenAI API', failure: null })
  })
})

describe('latencyCardSub — the sub-line each card state renders (#1644)', () => {
  const t = (k) => en[k] ?? k
  const sub = (svc, ids, latest) => latencyCardSub(latencyCardState(svc, ids, latest, services), t)

  it('a 5xx names the code, a timeout says no response, and neither reads as collecting', () => {
    expect(sub({ id: 'helicone', latency: null }, ['helicone'], { helicone: { status: 502, rtt: 1436 } })).toBe('API returned HTTP 502')
    expect(sub({ id: 'deepgram', latency: null }, ['deepgram'], { deepgram: { status: 0, rtt: -1 } })).toBe('API did not respond to our last check')
    expect(sub({ ...byId('claudecode'), latency: null }, ['claude'], { claude: { status: 503, rtt: 380 } })).toBe('API returned HTTP 503')
  })

  it('a measured probe, a not-yet-probed parent and an unprobed service keep their existing lines', () => {
    expect(sub({ ...byId('cursor'), latency: 140 }, ['cursor'], { cursor: { status: 200, rtt: 140 } })).toBe(en['svc.latency.sub'])
    expect(sub({ ...byId('claudecode'), latency: null }, ['openai'], {})).toBe(en['uptime.collecting'])
    expect(sub({ ...byId('chatgpt'), latency: 99 }, ['claude'], {})).toBe(en['svc.latency.notMeasured'])
  })
})

describe('latestProbeData', () => {
  it('reads the newest snapshot, which probe24h holds last', () => {
    expect(latestProbeData([{ data: { claude: { rtt: 999 } } }, { data: { claude: { rtt: 69 } } }])).toEqual({ claude: { rtt: 69 } })
  })

  it('is empty with no snapshots or a snapshot without data', () => {
    expect(latestProbeData([])).toEqual({})
    expect(latestProbeData([{}])).toEqual({})
  })
})

describe('overviewLatencyCell (#1661)', () => {
  const t = (k) => en[k] ?? k
  const cell = (svc, probeIds, latest) => overviewLatencyCell(latencyCardState(svc, probeIds, latest, services), t)

  it('inherited service shows the parent RTT, teal, labeled with the parent', () => {
    expect(cell({ ...byId('claudecode'), latency: null }, ['claude'], { claude: { status: 200, rtt: 69 } }))
      .toEqual({ text: '69ms', colorClass: 'text-[var(--teal)]', label: 'via Claude API', failed: false })
  })

  it('directly probed service keeps its own RTT, threshold colour and the API label', () => {
    expect(cell({ ...byId('cursor'), latency: 140 }, ['cursor'], { cursor: { status: 200, rtt: 140 } }))
      .toEqual({ text: '140ms', colorClass: 'text-[var(--green)]', label: en['overview.card.latency.api'], failed: false })
    expect(cell({ ...byId('cursor'), latency: 650 }, ['cursor'], {}).colorClass).toBe('text-[var(--amber)]')
    expect(cell({ ...byId('cursor'), latency: 900 }, ['cursor'], {}).colorClass).toBe('text-[var(--red)]')
  })

  it('unprobed service and an inherited parent with no RTT render a muted dash', () => {
    expect(cell({ ...byId('chatgpt'), latency: 99 }, ['claude'], {}))
      .toEqual({ text: '—', colorClass: 'text-[var(--text2)]', label: en['overview.card.latency.api'], failed: false })
    expect(cell({ ...byId('codex'), latency: null }, ['openai'], {}))
      .toEqual({ text: '—', colorClass: 'text-[var(--text2)]', label: 'via OpenAI API', failed: false })
  })

  it('#2250 a failed latest probe says how it failed, on the own probe and on an inherited one', () => {
    expect(cell({ ...byId('cursor'), latency: null }, ['cursor'], { cursor: { status: 0, rtt: -1 } }))
      .toEqual({ text: 'No response', colorClass: 'text-[var(--red)]', label: en['overview.card.latency.api'], failed: true })
    expect(cell({ ...byId('codex'), latency: null }, ['openai'], { openai: { status: 503, rtt: 380 } }))
      .toEqual({ text: 'HTTP 503', colorClass: 'text-[var(--red)]', label: 'via OpenAI API', failed: true })
  })

  it.each([[500, 'green'], [501, 'amber'], [800, 'amber'], [801, 'red']])('#2250 %i ms is %s', (ms, tier) => {
    expect(latencyTextClass(ms)).toBe(`text-[var(--${tier})]`)
  })
})

describe('showsLatencyTrend (#2175)', () => {
  it('a probed API service or app builder gets the chart', () => {
    expect(showsLatencyTrend({ id: 'claude', category: 'api' }, ['claude'])).toBe(true)
    expect(showsLatencyTrend({ id: 'lovable', category: 'builder' }, ['lovable'])).toBe(true)
  })
  it('a probed coding agent gets it too', () => {
    expect(showsLatencyTrend({ id: 'cursor', category: 'agent' }, ['cursor'])).toBe(true)
  })
  it('an unprobed service (including an agent that inherits its parent\'s probe), or a probed app, does not', () => {
    expect(showsLatencyTrend({ id: 'lovable', category: 'builder' }, ['claude'])).toBe(false)
    expect(showsLatencyTrend({ id: 'claudecode', category: 'agent', probeInheritedFrom: 'claude' }, ['claude'])).toBe(false)
    expect(showsLatencyTrend({ id: 'chatgpt', category: 'app' }, ['chatgpt'])).toBe(false)
  })
})
