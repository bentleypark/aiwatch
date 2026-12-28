import { describe, it, expect } from 'vitest'
import { renderBadgesPage, badgeMarkdownFor, GROUP_ORDER } from '../html-template'
import { FOOTER_CATEGORY_ORDER } from '../../_is-down/html-template'
import { SLUG_TO_SERVICE } from '../../_is-down/slug-map'
import { COOKIE_BANNER_HTML } from '../../_shared/cookie-banner'

const COOKIE_BANNER_MARKUP = COOKIE_BANNER_HTML.split('\n<script>')[0]

describe('badgeMarkdownFor (#805) — links to the crawlable is-down page', () => {
  it('builds markdown with the worker service id image + is-down link (slug == id)', () => {
    expect(badgeMarkdownFor('gemini')).toBe(
      '[![Gemini API](https://api.ai-watch.dev/badge/gemini)](https://ai-watch.dev/is-gemini-down)',
    )
  })
  // #1164 — 'claude'/'openai' moved to '-api-down' slugs when those bare URLs became
  // provider-family group pages.
  it('builds markdown for the renamed Claude API / OpenAI API slugs', () => {
    expect(badgeMarkdownFor('claude-api')).toBe(
      '[![Claude API](https://api.ai-watch.dev/badge/claude)](https://ai-watch.dev/is-claude-api-down)',
    )
    expect(badgeMarkdownFor('openai-api')).toBe(
      '[![OpenAI API](https://api.ai-watch.dev/badge/openai)](https://ai-watch.dev/is-openai-api-down)',
    )
  })
  it('uses the worker id (not the slug) for the image when they differ', () => {
    // slug 'claude-ai' → worker id 'claudeai'; 'github-copilot' → 'copilot'
    expect(badgeMarkdownFor('claude-ai')).toContain('/badge/claudeai)')
    expect(badgeMarkdownFor('claude-ai')).toContain('](https://ai-watch.dev/is-claude-ai-down)')
    expect(badgeMarkdownFor('github-copilot')).toContain('/badge/copilot)')
    expect(badgeMarkdownFor('github-copilot')).toContain('](https://ai-watch.dev/is-github-copilot-down)')
  })
  it('NEVER emits a non-crawlable hash route', () => {
    for (const slug of Object.keys(SLUG_TO_SERVICE)) {
      expect(badgeMarkdownFor(slug)).not.toContain('ai-watch.dev/#')
      expect(badgeMarkdownFor(slug)).toContain(`](https://ai-watch.dev/is-${slug}-down)`)
    }
  })
})

describe('renderBadgesPage', () => {
  const html = renderBadgesPage()

  it('serves every preview image from the host its snippet copies (#439)', () => {
    const hosts = [...html.matchAll(/<img src="https:\/\/([^/"]+)\/badge\//g)].map((m) => m[1])
    expect(hosts.length).toBeGreaterThan(0)
    expect(new Set(hosts)).toEqual(new Set(['api.ai-watch.dev']))
  })

  it('renders SEO head (title, canonical /badges, indexable)', () => {
    expect(html).toContain('<title>AI Status Badges')
    expect(html).toContain('<link rel="canonical" href="https://ai-watch.dev/badges">')
    expect(html).toContain('index, follow')
  })

  it('renders a card for EVERY service in SLUG_TO_SERVICE (no service dropped by grouping)', () => {
    for (const slug of Object.keys(SLUG_TO_SERVICE)) {
      const id = SLUG_TO_SERVICE[slug].id
      expect(html).toContain(`/badge/${id}"`) // the live badge <img>
      expect(html).toContain(`/is-${slug}-down`) // its crawlable link
    }
  })

  it('GROUP_ORDER runs in the is-down footer order', () => {
    expect(GROUP_ORDER).toEqual(FOOTER_CATEGORY_ORDER)
  })

  it('every service group is covered by GROUP_ORDER (none silently omitted)', () => {
    const GROUPS = new Set(['llm', 'agents', 'voice', 'inference', 'search', 'observability', 'video', 'image', 'builders', 'apps'])
    for (const slug of Object.keys(SLUG_TO_SERVICE)) {
      expect(GROUPS.has(SLUG_TO_SERVICE[slug].group)).toBe(true)
    }
  })

  it('contains no non-crawlable hash-route badge links', () => {
    expect(html).toContain(COOKIE_BANNER_MARKUP)
    expect(html.replace(COOKIE_BANNER_MARKUP, '')).not.toContain('ai-watch.dev/#')
  })

  it('wires the copy_badge GA4 event from the badges page', () => {
    expect(html).toContain("location:'badges_page'")
    expect(html).toContain('function copyBadge(')
  })
})

// #482 — CSP Phase 2: no inline event handlers, all interactivity via delegated listeners,
// every inline <script> nonce-stamped so an enforcing CSP (no 'unsafe-inline') admits them.
describe('renderBadgesPage — CSP-clean (#482)', () => {
  const INLINE_HANDLER = /\son(click|change|input|submit|load|error|mouseover|mouseout|mousedown|mouseup|keydown|keyup|focus|blur)\s*=/i

  it('has ZERO inline event-handler attributes', () => {
    expect(INLINE_HANDLER.test(renderBadgesPage('n0'))).toBe(false)
    // the no-arg form (pre-#482 callers/tests) is clean too
    expect(INLINE_HANDLER.test(renderBadgesPage())).toBe(false)
  })

  it('wires the removed handlers as delegated listeners (select + copy)', () => {
    const html = renderBadgesPage('n0')
    expect(html).toMatch(/querySelectorAll\('\.badge-input'\)[\s\S]*addEventListener\('click'/)
    expect(html).toMatch(/querySelectorAll\('\.badge-copy'\)[\s\S]*addEventListener\('click'/)
  })

  it('stamps the nonce on EVERY inline <script> (consent + copyBadge + cookie banner)', () => {
    const html = renderBadgesPage('NONCE123')
    const scripts = html.match(/<script(?![^>]*\bsrc=)[^>]*>/g) ?? [] // inline (no src) script open-tags
    expect(scripts.length).toBeGreaterThanOrEqual(3) // consent init + copyBadge + cookie banner
    for (const tag of scripts) expect(tag).toContain('nonce="NONCE123"')
    expect(html).not.toMatch(/<script[^>]*\ssrc="https:\/\/www\.googletagmanager\.com/) // #2070
  })

  it('omits the nonce attribute entirely when no nonce is passed (no stray nonce="")', () => {
    expect(renderBadgesPage()).not.toContain('nonce="')
  })
})
