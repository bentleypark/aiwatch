import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { renderLandingPage } from '../_intro/html-template'
import { renderMethodologyPage } from '../_methodology/html-template'
import { renderPage, faqEntries } from '../_is-down/html-template'
import { getSEOContent } from '../_is-down/seo-content'
import { SLUG_TO_SERVICE } from '../_is-down/slug-map'

const HANGUL = /[가-힣]/

describe.each([['/intro', renderLandingPage()], ['/methodology', renderMethodologyPage()]])('%s serves English without JavaScript (#2220)', (_path, html) => {
  const at = html.indexOf('const i18n = {')
  const i18n = new Function(`${html.slice(at, html.indexOf('\n};', at) + 3)}; return i18n`)() as Record<'ko' | 'en', Record<string, string>>
  const template = document.createElement('template')
  template.innerHTML = html.slice(html.indexOf('<body'), at)
  const normalize = (markup: string) => { const el = document.createElement('div'); el.innerHTML = markup; return el.innerHTML }

  it('every data-i18n default equals its en entry', () => {
    const els = [...template.content.querySelectorAll('[data-i18n]')]
    expect(els.length).toBe([...html.slice(0, at).matchAll(/data-i18n="/g)].length)
    expect(els.length).toBeGreaterThan(50)
    const drifted = els.filter((el) => el.innerHTML !== normalize(i18n.en[el.getAttribute('data-i18n')!])).map((el) => el.getAttribute('data-i18n'))
    expect(drifted).toEqual([])
  })

  it('has no Korean before the i18n map, and marks EN as the active language', () => {
    expect(html.slice(0, at)).not.toMatch(HANGUL)
    expect([...template.content.querySelectorAll('.lang-btn.active')].map((b) => b.getAttribute('data-lang'))).toEqual(['en'])
    expect(i18n.ko['hero.title']).toMatch(HANGUL)
  })
})

describe('index.html <noscript> body (#2220)', () => {
  const html = readFileSync(join(process.cwd(), 'index.html'), 'utf8')
  const block = html.slice(html.indexOf('<body')).match(/<noscript>([\s\S]*?)<\/noscript>/)?.[1] ?? ''

  it('is English and names the site in a heading', () => {
    expect(block).toMatch(/<h1>AIWatch/)
    expect(block).not.toMatch(HANGUL)
  })

  it('links only to pages that exist', () => {
    const hrefs = [...block.matchAll(/href="([^"]+)"/g)].map((m) => m[1])
    expect(hrefs).toEqual(expect.arrayContaining(['/reports/', '/methodology', '/intro']))
    const { rewrites } = JSON.parse(readFileSync(join(process.cwd(), 'vercel.json'), 'utf8')) as { rewrites: Array<{ source: string; destination: string }> }
    const sources = rewrites.filter((r) => r.destination !== '/index.html').map((r) => r.source)
    for (const href of hrefs) expect(sources, href).toContain(href)
  })
})

describe('is-down "How often does X go down?" (#2220)', () => {
  const flagged = Object.keys(SLUG_TO_SERVICE).filter((slug) => getSEOContent(slug)?.outageFrequencyFaq)
  const ago = (h: number) => new Date(Date.now() - h * 3_600_000).toISOString()
  const service = (over = {}) => ({
    id: 'claude', name: 'Claude API', provider: 'Anthropic', category: 'api', status: 'operational',
    latency: null, uptime30d: 99.84, uptimeSource: 'official', lastChecked: new Date().toISOString(), aiwatchScore: 76, scoreGrade: 'good',
    incidents: [{ id: 'a', title: 'Elevated errors', status: 'resolved', impact: 'minor', startedAt: ago(48), resolvedAt: ago(47), duration: '1h 0m', timeline: [] }],
    ...over,
  }) as never

  it('is set on the three pages whose answer used to point elsewhere', () => {
    expect(flagged.sort()).toEqual(['chatgpt', 'claude-api', 'twelvelabs'])
  })

  it.each(flagged)('%s answers with the uptime and incident figures, in the page and its JSON-LD', (slug) => {
    const seo = getSEOContent(slug)!
    const html = renderPage(slug, service(), seo, [])
    const q = seo.outageFrequencyFaq!
    const answer = faqEntries(seo, service()).find((f) => f.q === q)?.a
    expect(answer).toContain('99.84%')
    expect(answer).toContain('1 incident with an average recovery time of 1h')
    expect(html).toContain(`<p class="faq-q">${q}</p>\n<p class="faq-a">${answer!.replace(/'/g, '&#39;')}</p>`)
    const ld = JSON.parse(html.match(/<script type="application\/ld\+json">(\{"@context":"https:\/\/schema.org","@type":"FAQPage".*?)<\/script>/)![1])
    expect(ld.mainEntity.at(-1)).toMatchObject({ name: q, acceptedAnswer: { text: answer } })
  })

  const clean = { incidents: [] }
  it.each([
    ['official', {}, 'Over the last 30 days, Claude had 99.84% uptime, as computed by AIWatch from official status records, and 1 incident with an average recovery time of 1h.'],
    ['official, no incidents', clean, 'Over the last 30 days, Claude had 99.84% uptime, as computed by AIWatch from official status records, and no incidents.'],
    ['official, short history', { uptimeWindowDays: 12 }, 'Claude had 99.84% uptime over the last 12 days of official status records, as computed by AIWatch. Over the last 30 days, it had 1 incident with an average recovery time of 1h.'],
    ['Better Stack average', { uptimeSource: 'platform_avg' }, "Claude's uptime is 99.84%, averaged across its status page's monitors. Over the last 30 days, it had 1 incident with an average recovery time of 1h."],
    ['no uptime', { uptime30d: null, uptimeSource: undefined }, 'Based on AIWatch data from the last 30 days, Claude experienced 1 incident with an average recovery time of 1h.'],
    ['no uptime, no incidents', { uptime30d: null, uptimeSource: undefined, ...clean }, 'Based on AIWatch data from the last 30 days, Claude has maintained a clean record with zero incidents.'],
  ])('states the window each uptime source supports: %s', (_label, over, sentence) => {
    expect(faqEntries(getSEOContent('claude-api')!, service(over)).at(-1)!.a).toBe(sentence)
  })

  it('is absent when the data cannot support it, leaving the static answers', () => {
    const seo = getSEOContent('claude-api')!
    for (const s of [null, service({ incidentSourceStale: true }), service({ status: 'unknown' })]) {
      expect(faqEntries(seo, s as never)).toEqual(seo.faqs)
    }
  })

  it('does not appear on a page that does not ask for it', () => {
    const seo = getSEOContent('groq')!
    expect(faqEntries(seo, service())).toEqual(seo.faqs)
  })
})

it('no static FAQ asks how often or how long, or answers only with "check the recent incidents section" (#2220)', () => {
  const offenders = Object.keys(SLUG_TO_SERVICE).flatMap((slug) => (getSEOContent(slug)?.faqs ?? [])
    .filter((f) => /^How (often|long)\b/.test(f.q) || /^Check the recent incidents section/i.test(f.a)).map((f) => `${slug}: ${f.q}`))
  expect(offenders).toEqual([])
})
