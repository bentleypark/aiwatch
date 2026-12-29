import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createElement, act, useEffect } from 'react'
import { createRoot } from 'react-dom/client'
import { PollingProvider, usePolling } from '../usePolling'
import { _resetApiTiming } from '../../utils/apiTiming'

// #2247 — a status request that stops partway must end in the error screen, not an endless skeleton.

const BODY = { services: [{ id: 'claude', name: 'Claude API', category: 'api', status: 'operational', incidents: [] }] }

let root
let container
let latest
let respond
let rumSamples

function Probe() {
  const value = usePolling()
  useEffect(() => { latest = value })
  return null
}

const untilAborted = (signal) => new Promise((_, reject) => {
  const abort = () => reject(new DOMException('aborted', 'AbortError'))
  if (signal.aborted) abort()
  else signal.addEventListener('abort', abort)
})
const after = (ms, signal, value) => Promise.race([new Promise((r) => setTimeout(() => r(value), ms)), untilAborted(signal)])
const response = (json) => ({ ok: true, status: 200, headers: new Headers({ 'Server-Timing': 'worker;dur=257' }), json })

const healthy = async () => response(async () => BODY)
const stallsBeforeHeaders = (signal) => untilAborted(signal)
const stallsAfterHeaders = async (signal) => response(() => untilAborted(signal))

const advance = (ms) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })
const screen = () => (latest.services.length > 0 ? 'data' : latest.loading ? 'skeleton' : latest.error ? 'error' : 'blank')

async function mount(first) {
  respond = first
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  await act(async () => { root.render(createElement(PollingProvider, null, createElement(Probe))) })
  await advance(1_000)
}

beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  _resetApiTiming()
  rumSamples = []
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
  vi.spyOn(document, 'hidden', 'get').mockReturnValue(false)
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'requestAnimationFrame', 'cancelAnimationFrame', 'performance'] })
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    if (String(input).endsWith('/api/rum')) {
      rumSamples.push(...JSON.parse(init.body).samples)
      return new Response(null, { status: 204 })
    }
    return respond(init.signal)
  })
})

afterEach(async () => {
  if (root) await act(async () => root.unmount())
  container?.remove()
  root = undefined
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('#2247 a stalled status request', () => {
  it('shows the error screen when the first load stalls after its headers', async () => {
    await mount(stallsAfterHeaders)
    expect(screen()).toBe('skeleton')
    await advance(20_000)
    expect(screen()).toBe('error')
  })

  it('shows the error screen when the first load gets no headers', async () => {
    await mount(stallsBeforeHeaders)
    await advance(15_000)
    expect(screen()).toBe('error')
  })

  it.each([[500, 19_000], [14_000, 5_500]])('still loads a 19.5s poll: headers at %i ms, body %i ms later', async (headersMs, bodyMs) => {
    await mount(async (signal) => {
      await after(headersMs, signal)
      return response(() => after(bodyMs, signal, BODY))
    })
    await advance(19_500)
    expect(screen()).toBe('data')
  })

  it('ends 20s after the request started, however late the headers came', async () => {
    await mount(async (signal) => {
      await after(14_000, signal)
      return stallsAfterHeaders(signal)
    })
    await advance(20_000)
    expect(screen()).toBe('error')
  })

  describe('in a tab opened in the background, which runs no animation frames', () => {
    let frames
    const show = () => act(async () => {
      vi.spyOn(document, 'hidden', 'get').mockReturnValue(false)
      document.dispatchEvent(new Event('visibilitychange'))
      while (frames.length > 0) { frames.shift()(); await Promise.resolve() }
    })
    beforeEach(() => {
      frames = []
      vi.spyOn(globalThis, 'requestAnimationFrame').mockImplementation((cb) => frames.push(cb))
      vi.spyOn(document, 'hidden', 'get').mockReturnValue(true)
    })

    it('does not show the error screen when the tab is first looked at', async () => {
      await mount((signal) => after(500, signal).then(healthy))
      await advance(20_000)
      await show()
      expect(screen()).toBe('skeleton')
      await advance(1_000)
      expect(screen()).toBe('data')
    })

    it('keeps the data a background poll loaded', async () => {
      await mount(healthy)
      await advance(61_000)
      expect(screen()).toBe('data')
      respond = stallsAfterHeaders
      await show()
      await advance(50_000)
      expect(screen()).toBe('data')
    })

    it('loads after a Retry whose tab was hidden before the next frame', async () => {
      await mount(stallsAfterHeaders)
      await advance(61_000)
      await advance(21_000)
      expect(screen()).toBe('error')
      respond = (signal) => after(500, signal).then(healthy)
      await act(async () => { latest.refresh() })
      await advance(50_000)
      await show()
      expect(screen()).toBe('skeleton')
      await advance(1_000)
      expect(screen()).toBe('data')
    })
  })

  it('a failed first load does not overwrite the data a newer poll brought', async () => {
    respond = async () => ({ ok: false, status: 503, headers: new Headers() })
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    await act(async () => { root.render(createElement(PollingProvider, null, createElement(Probe))) })
    await advance(200)
    respond = healthy
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
    await advance(100)
    expect(screen()).toBe('data')
    await advance(2_000)
    expect(screen()).toBe('data')
  })

  it('shows the error screen when the poll that replaced the first load stalls', async () => {
    await mount(stallsAfterHeaders)
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
    await advance(21_000)
    expect(screen()).toBe('error')
  })

  it('keeps the data on screen when a background poll stalls', async () => {
    await mount(healthy)
    respond = stallsAfterHeaders
    await advance(100_000)
    expect(screen()).toBe('data')
    expect(latest.error).toBeNull()
  })

  it('Retry returns to the error screen on another stall, and loads once the connection works', async () => {
    await mount(stallsAfterHeaders)
    await advance(20_000)
    await act(async () => { latest.refresh() })
    expect(screen()).toBe('skeleton')
    await advance(21_000)
    expect(screen()).toBe('error')
    respond = healthy
    await act(async () => { latest.refresh() })
    await advance(1_000)
    expect(screen()).toBe('data')
    expect(latest.error).toBeNull()
  })

  it('restores the data when a manual refresh stalls', async () => {
    await mount(healthy)
    respond = stallsAfterHeaders
    await act(async () => { latest.refresh() })
    await advance(21_000)
    expect(screen()).toBe('data')
    expect(latest.refreshing).toBe(false)
  })

  it('records a stalled body as a timeout with its worker time', async () => {
    await mount(stallsAfterHeaders)
    await advance(20_000)
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
    document.dispatchEvent(new Event('visibilitychange'))
    expect(rumSamples[0]).toMatchObject({ outcome: 'timeout', serverMs: 257 })
  })
})
