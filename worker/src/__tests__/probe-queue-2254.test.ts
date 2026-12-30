import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { PROBE_TARGETS, type ProbeSnapshot } from '../probe'

// https://developers.cloudflare.com/workers/platform/limits/ — a seventh connection waits for one of six to get its headers.
const CONNECTION_LIMIT = 6
const OTHER_CRON_REQUESTS = 3

const answerMs = (url: string) => 50 + (PROBE_TARGETS.findIndex((t) => t.url === url) % 5) * 20

function stubFetch(respond: (url: string, signal: AbortSignal) => Promise<Response>) {
  let open = OTHER_CRON_REQUESTS
  const waiting: (() => void)[] = []
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
    if (open >= CONNECTION_LIMIT) await new Promise<void>((r) => waiting.push(r))
    open++
    try {
      return await respond(url, init.signal as AbortSignal)
    } finally {
      open--
      waiting.shift()?.()
    }
  }))
}

const after = (ms: number) => new Promise((r) => setTimeout(r, ms))

async function writtenSnapshot(): Promise<ProbeSnapshot['data']> {
  vi.resetModules()
  const { writeProbeSnapshot } = await import('../index')
  const put = vi.fn(async (_key: string, _value: string, _opts?: unknown) => undefined)
  const done = writeProbeSnapshot({ get: async () => null, put } as unknown as KVNamespace, undefined)
  await vi.runAllTimersAsync()
  await done
  return JSON.parse(put.mock.calls[0][1]).snapshots[0].data
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
    const c = new AbortController()
    setTimeout(() => c.abort(new DOMException('timed out', 'TimeoutError')), ms)
    return c.signal
  })
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('#2254 a probe measures the service, not our connection queue', () => {
  it('records each target at its own response time, wherever it is in the list', async () => {
    stubFetch(async (url) => { await after(answerMs(url)); return new Response('ok', { status: 401 }) })
    expect(await writtenSnapshot()).toEqual(
      Object.fromEntries(PROBE_TARGETS.map((t) => [t.id, { status: 401, rtt: answerMs(t.url) }])),
    )
  })

  it('targets that hang fail alone and leave every other one measured', async () => {
    const hanging = new Set(PROBE_TARGETS.slice(0, 5).map((t) => t.url))
    stubFetch(async (url, signal) => {
      if (hanging.has(url)) await new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)))
      await after(answerMs(url))
      return new Response('ok', { status: 401 })
    })
    expect(await writtenSnapshot()).toEqual(Object.fromEntries(PROBE_TARGETS.map((t) => [
      t.id, hanging.has(t.url) ? { status: 0, rtt: -1 } : { status: 401, rtt: answerMs(t.url) },
    ])))
  })
})
