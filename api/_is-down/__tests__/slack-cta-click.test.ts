// #2129 — the consent-free click beacon for the two Slack alert buttons, executed against the per-service page's script.
import { describe, it, expect, vi } from 'vitest'
import { renderDelegatedListeners } from '../html-template'

type Dataset = Record<string, string>

/** Runs the page's delegated-listener script and returns what a click on an element with `dataset` posts. */
function click(active: boolean, dataset: Dataset | null, fetchImpl?: (...a: unknown[]) => unknown) {
  const body = renderDelegatedListeners('openai', active).replace(/^<script>/, '').replace(/<\/script>\s*$/, '')
  const fetchMock = vi.fn(fetchImpl ?? (() => Promise.resolve()))
  const listeners: Array<(e: unknown) => void> = []
  const document = { referrer: '', addEventListener: (type: string, fn: (e: unknown) => void) => { if (type === 'click') listeners.push(fn) } }
  // eslint-disable-next-line @typescript-eslint/no-implied-eval
  new Function('document', 'fetch', 'location', 'gtag', body)(document, fetchMock, { search: '' }, undefined)
  fetchMock.mockClear()
  const target = { closest: (sel: string) => (sel === '[data-slack-cta]' && dataset ? { dataset } : null) }
  for (const fn of listeners) fn({ target })
  return fetchMock
}

const bodyOf = (m: ReturnType<typeof vi.fn>) => JSON.parse((m.mock.calls[0] as unknown as [string, { body: string }])[1].body)

describe('Slack alert-button beacon (#2129)', () => {
  it('posts the copy button click with its service, the button and the page outage flag', () => {
    const m = click(true, { slackCta: 'copy', svc: 'openai' })
    expect(m).toHaveBeenCalledTimes(1)
    const [url, init] = m.mock.calls[0] as unknown as [string, { keepalive: boolean; headers?: unknown }]
    expect(url).toMatch(/\/api\/slack-cta$/)
    expect(init.keepalive).toBe(true)
    expect(init.headers).toBeUndefined()
    expect(bodyOf(m)).toEqual({ svc: 'openai', button: 'copy', active: true, surface: 'service' })
  })

  it('reads the install link service from data-ga-svc, and carries active:false on a clear page', () => {
    expect(bodyOf(click(false, { slackCta: 'install', gaSvc: 'claude' }))).toEqual({ svc: 'claude', button: 'install', active: false, surface: 'service' })
  })

  it('sends nothing for a click outside the two buttons, or on one that carries no service', () => {
    expect(click(true, null)).not.toHaveBeenCalled()
    expect(click(true, { slackCta: 'copy' })).not.toHaveBeenCalled()
  })

  it('swallows a rejected or throwing beacon, so a click is never blocked', async () => {
    const rejected = click(true, { slackCta: 'copy', svc: 'openai' }, () => Promise.reject(new Error('offline')))
    expect(rejected).toHaveBeenCalledTimes(1)
    await new Promise((r) => setTimeout(r, 0))
    expect(() => click(true, { slackCta: 'copy', svc: 'openai' }, () => { throw new Error('blocked') })).not.toThrow()
  })
})
