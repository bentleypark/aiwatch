// #2129 — the is-down Slack alert-button counter: ingest route → WAE point, and the daily read.
import { describe, it, expect, vi } from 'vitest'
import workerModule from '../index'
import {
  parseSlackCtaBody, querySlackCtaClicks, SLACK_CTA_BUTTONS, SLACK_CTA_INDEX,
} from '../slack-cta-click'
import { formatSlackCtaLine } from '../daily-summary'
import { AUDIENCE_UNKNOWN_SCREEN } from '../outage-audience'

const ORIGIN = 'https://ai-watch.dev'
const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext

function makeEnv() {
  const writeDataPoint = vi.fn()
  return { writeDataPoint, env: { ALLOWED_ORIGIN: ORIGIN, ANALYTICS: { writeDataPoint } as unknown as AnalyticsEngineDataset } as never }
}
const post = (body: unknown, origin = ORIGIN) => new Request('https://worker.example/api/slack-cta', {
  method: 'POST',
  headers: { Origin: origin, 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
})

describe('POST /api/slack-cta → WAE', () => {
  it('records [svc, phase, agent, surface] under the index of the button that was clicked', async () => {
    const { env, writeDataPoint } = makeEnv()
    expect((await workerModule.fetch(post({ svc: 'openai', active: true, surface: 'group', button: 'copy' }), env, ctx)).status).toBe(204)
    expect((await workerModule.fetch(post({ svc: 'claude', active: false, surface: 'service', button: 'install' }), env, ctx)).status).toBe(204)
    expect(writeDataPoint).toHaveBeenCalledTimes(2)
    expect(writeDataPoint.mock.calls[0][0]).toEqual({ blobs: ['openai', 'active', 'unflagged', 'group'], doubles: [1], indexes: ['isdown-slack-copy'] })
    expect(writeDataPoint.mock.calls[1][0]).toEqual({ blobs: ['claude', 'clear', 'unflagged', 'service'], doubles: [1], indexes: ['isdown-slack-install'] })
  })

  it('answers the CORS preflight without recording', async () => {
    const { env, writeDataPoint } = makeEnv()
    const res = await workerModule.fetch(new Request('https://worker.example/api/slack-cta', { method: 'OPTIONS', headers: { Origin: ORIGIN } }), env, ctx)
    expect(res.status).toBe(204)
    expect(writeDataPoint).not.toHaveBeenCalled()
  })

  it('rejects a non-allowlisted origin without recording', async () => {
    const { env, writeDataPoint } = makeEnv()
    const res = await workerModule.fetch(post({ svc: 'openai', active: false, button: 'copy' }, 'https://evil.example'), env, ctx)
    expect(res.status).toBe(403)
    expect(writeDataPoint).not.toHaveBeenCalled()
  })

  it('rejects a body with no service id or a button outside the fixed list', async () => {
    const { env, writeDataPoint } = makeEnv()
    expect((await workerModule.fetch(post({ active: true, button: 'copy' }), env, ctx)).status).toBe(400)
    expect((await workerModule.fetch(post({ svc: 'openai', active: true, button: 'made-up' }), env, ctx)).status).toBe(400)
    expect((await workerModule.fetch(post({ svc: 'openai', active: true }), env, ctx)).status).toBe(400)
    expect(writeDataPoint).not.toHaveBeenCalled()
  })
})

describe('parseSlackCtaBody', () => {
  const ids = new Set(['openai'])
  it('bounds an unknown id to the shared sentinel instead of minting a bucket', () => {
    expect(parseSlackCtaBody({ svc: 'made-up', active: true, surface: 'service', button: 'copy' }, ids))
      .toEqual({ svc: AUDIENCE_UNKNOWN_SCREEN, active: true, surface: 'service', button: 'copy' })
  })
  it('treats anything but literal true as a clear page, and an undeclared surface as unknown', () => {
    expect(parseSlackCtaBody({ svc: 'openai', active: 'true', surface: 'sidebar', button: 'install' }, ids))
      .toEqual({ svc: 'openai', active: false, surface: 'unknown', button: 'install' })
  })
  it('accepts every button the pages render and nothing else', () => {
    for (const button of SLACK_CTA_BUTTONS) expect(parseSlackCtaBody({ svc: 'openai', button }, ids)?.button).toBe(button)
    expect(parseSlackCtaBody({ svc: 'openai', button: 'Copy' }, ids)).toBeNull()
  })
})

describe('daily read', () => {
  const rows = (index: string, active: number, clear: number, views: [number, number]) => [
    { kind: index, phase: 'active', n: active }, { kind: index, phase: 'clear', n: clear },
    { kind: 'isdown-view', phase: 'active', n: views[0] }, { kind: 'isdown-view', phase: 'clear', n: views[1] },
  ]

  it('gives every button its own index', () => {
    expect(SLACK_CTA_BUTTONS.map((b) => SLACK_CTA_INDEX[b])).toEqual(['isdown-slack-copy', 'isdown-slack-install'])
  })

  it('sends one query per button, each against its own index, bots excluded', async () => {
    const fetchImpl = vi.fn().mockImplementation(async (_u: string, init: { body: string }) => {
      const copy = init.body.includes("index1 = 'isdown-slack-copy'")
      return new Response(JSON.stringify({ data: copy ? rows('isdown-slack-copy', 2, 6, [40, 260]) : rows('isdown-slack-install', 0, 1, [40, 260]) }))
    })
    const counts = await querySlackCtaClicks('acc', 'tok', fetchImpl as never)
    expect(fetchImpl).toHaveBeenCalledTimes(2)
    const sqls = fetchImpl.mock.calls.map((c) => String(c[1].body))
    expect(sqls.some((q) => q.includes("index1 = 'isdown-slack-copy' AND blob3 != 'bot'"))).toBe(true)
    expect(sqls.some((q) => q.includes("index1 = 'isdown-slack-install' AND blob3 != 'bot'"))).toBe(true)
    expect(counts).toEqual({
      copy: { active: { clicks: 2, views: 40 }, clear: { clicks: 6, views: 260 } },
      install: { active: { clicks: 0, views: 40 }, clear: { clicks: 1, views: 260 } },
    })
  })

  it('returns null without credentials and never calls the API', async () => {
    const fetchImpl = vi.fn()
    expect(await querySlackCtaClicks(undefined, 'tok', fetchImpl as never)).toBeNull()
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it("returns null when either button's read fails, so one button's count is never printed against the other's missing one", async () => {
    const fetchImpl = vi.fn().mockImplementation(async (_u: string, init: { body: string }) =>
      init.body.includes("'isdown-slack-install'") ? new Response('', { status: 500 }) : new Response(JSON.stringify({ data: [] })))
    expect(await querySlackCtaClicks('acc', 'tok', fetchImpl as never)).toBeNull()
  })
})

describe('formatSlackCtaLine', () => {
  const side = (clicks: number, views: number) => ({ active: { clicks, views }, clear: { clicks, views } })
  it('prints both buttons per phase over that phase\'s views', () => {
    expect(formatSlackCtaLine({
      copy: { active: { clicks: 1, views: 40 }, clear: { clicks: 4, views: 260 } },
      install: { active: { clicks: 0, views: 40 }, clear: { clicks: 2, views: 260 } },
    })).toBe('💬 **Slack Alert Buttons** (24h): during outages 1 /feed copy · 0 Add to Slack / 40 views · clear 4 /feed copy · 2 Add to Slack / 260 views')
  })
  it('renders a zero day, so every day of the measurement window leaves a line', () => {
    expect(formatSlackCtaLine({ copy: side(0, 12), install: side(0, 12) })).toContain('clear 0 /feed copy · 0 Add to Slack / 12 views')
  })
  it('renders nothing when the read was not made', () => {
    expect(formatSlackCtaLine(null)).toBe('')
    expect(formatSlackCtaLine(undefined)).toBe('')
  })
})
