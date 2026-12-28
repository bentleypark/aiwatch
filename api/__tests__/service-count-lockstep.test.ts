// #1074 — the monitored-service COUNT and its 9-bucket category BREAKDOWN are hardcoded prose on
// public surfaces (two Edge SSR templates and the SPA's static index.html; the READMEs state no count). Nothing
// pinned them, so adding a service meant hand-editing ~29 occurrences off a checklist: miss one and a
// wrong number ships to an indexed page — including JSON-LD structured data — with CI green.
//
// Source of truth is GROUP_MEMBERS (worker/src/service-groups.ts): it carries BOTH the total and the
// per-bucket split that `s1.lead` states, and is itself pinned to the frontend SERVICE_CATEGORIES by
// service-groups-sync.test.ts, so it cannot drift from the dashboard. It has zero imports, so pulling
// it into this surface drags in nothing.
//
// WHY ANCHORED PATTERNS, NOT A BARE NUMBER SEARCH: `/methodology` states TWO different service counts
// — the monitored count and the probed count (PROBE_TARGETS, pinned separately by the #678 test). A generic
// /\d+개 AI 서비스/ matches both, so a test written that way would pass while pointing at the wrong
// sentence. Every assertion below anchors on text unique to its occurrence.
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'fs'
import { join } from 'path'
import { GROUP_MEMBERS } from '../../worker/src/service-groups'
import { SERVICES, servicesByStatusSource } from '../../worker/src/services'
import { PROBE_TARGETS } from '../../worker/src/probe'
import { OSV_PACKAGES } from '../../worker/src/security-monitor'
import { renderMethodologyPage } from '../_methodology/html-template'
import { renderLandingPage } from '../_intro/html-template'

const REPO = join(__dirname, '..', '..')
const read = (f: string) => readFileSync(join(REPO, f), 'utf-8')

const BUCKETS = Object.fromEntries(
  Object.entries(GROUP_MEMBERS).map(([g, ids]) => [g, ids.length]),
) as Record<keyof typeof GROUP_MEMBERS, number>
const TOTAL = Object.values(BUCKETS).reduce((a, b) => a + b, 0)

/**
 * Assert EVERY anchored occurrence carries the derived count. Each `anchor` is a regex with ONE
 * capture group around the number; every match in the surface must equal `expected`, and a match
 * count of zero fails — otherwise deleting the sentence would silently pass.
 *
 * `matchAll`, NOT `match`, and this is load-bearing rather than stylistic: both Edge templates carry
 * each EN string TWICE — once as the inline `data-i18n` default, once in the `en` map inside the
 * inline <script>. `String.match` with a non-global
 * regex returns only the FIRST, so the original version of this helper read the inline default and
 * never looked at the map copy — which is the string that actually renders after a language toggle.
 * Two review passes each caught 8 mutations that stayed green that way.
 *
 * matchAll alone is still not enough: with BOTH copies present, DELETING one leaves the other
 * matching with a correct value, so the anchor stays quiet. That is why a twinned string declares
 * `minOccurrences: 2` — the count is the only thing that distinguishes "both copies present" from
 * "the visible paragraph was deleted and only the dictionary entry survives". It is `>=`, not `===`,
 * so adding a legitimate third mention is allowed (its value gets checked like any other).
 */
type Anchor = [label: string, re: RegExp, minOccurrences?: number]

function expectCount(text: string, surface: string, expected: number, anchors: Anchor[]) {
  for (const [label, re, min = 1] of anchors) {
    const all = [...text.matchAll(new RegExp(re, re.flags.includes('g') ? re.flags : re.flags + 'g'))]
    expect(all.length, `${surface}: anchor "${label}" matched ${all.length}× but must appear at least ${min}× — a copy was deleted or reworded, so this guard is no longer watching it (pattern: ${re})`).toBeGreaterThanOrEqual(min)
    for (const m of all) {
      expect(Number(m[1]), `${surface}: "${label}" says ${m[1]} (occurrence ${all.indexOf(m) + 1} of ${all.length}), but GROUP_MEMBERS totals ${expected}`).toBe(expected)
    }
  }
}

describe('service-count lockstep across public surfaces (#1074)', () => {
  it('GROUP_MEMBERS is a sane source of truth', () => {
    // Guard the guard: if the source collapsed to empty, every `toBe(TOTAL)` below would still pass
    // against a bogus 0 and the whole suite would go quietly green.
    expect(TOTAL).toBeGreaterThan(30)
    expect(Object.keys(BUCKETS).length).toBe(10)
    for (const [g, n] of Object.entries(BUCKETS)) {
      expect(n, `bucket ${g} must be non-empty`).toBeGreaterThan(0)
    }
    // An id listed in TWO buckets inflates TOTAL, and every surface assertion above would then fail
    // pointing at 5 innocent files. service-groups-sync.test.ts does NOT catch it either — its
    // completeness (`serviceGroupOf(id) !== undefined`) and staleness (`ids ⊆ realIds`) checks are
    // both satisfied by a duplicate. Name the real cause here instead.
    const allIds = Object.values(GROUP_MEMBERS).flat()
    expect(new Set(allIds).size, 'a service id appears in more than one GROUP_MEMBERS bucket').toBe(TOTAL)
  })

  it('/methodology states the total in both locales + the meta description', () => {
    const html = renderMethodologyPage()
    expectCount(html, '/methodology', TOTAL, [
      ['meta description', /content="[^"]*?(\d+) services, polled every 5 min/],
      ['hero.meta KO', /(\d+)개 서비스 · 5분 간격 폴링/],
      ['hero.meta EN', /(\d+) services · polled every 5 min/, 2],
      ['s1.lead KO', /총 (\d+)개 AI 서비스를 최대 5분 간격으로/],
      ['s1.lead EN', /AIWatch polls (\d+) AI services/, 2],
    ])
  })

  it('/methodology §1 breakdown matches GROUP_MEMBERS bucket-for-bucket, in BOTH locales', () => {
    // The one place the 10-bucket split is spelled out. A KO-only edit (the likely half-fix) fails here.
    const html = renderMethodologyPage()
    const ko: [keyof typeof BUCKETS, RegExp][] = [
      ['llm', /LLM API (\d+)개/], ['agents', /코딩 에이전트 (\d+)개/], ['voice', /음성 (\d+)개/],
      ['inference', /추론·인프라 (\d+)개/], ['search', /검색 (\d+)개/], ['observability', /관측 (\d+)개/], ['video', /영상 (\d+)개/],
      ['image', /이미지 (\d+)개/], ['builders', /앱 빌더 (\d+)개/], ['apps', /AI 앱 (\d+)개/],
    ]
    const en: [keyof typeof BUCKETS, RegExp][] = [
      ['llm', /(\d+) LLM APIs/], ['agents', /(\d+) coding agents/], ['voice', /(\d+) voice\b/],
      ['inference', /(\d+) inference & infra/], ['search', /(\d+) search\b/], ['observability', /(\d+) observability/],
      ['video', /(\d+) video\b/], ['image', /(\d+) image\b/], ['builders', /(\d+) app builders/], ['apps', /(\d+) AI apps/],
    ]
    // Route through expectCount rather than re-implementing the matchAll idiom: a second copy drifts
    // (this loop had no minOccurrences, so stripping the breakdown prefix from the INLINE s1.lead —
    // deleting the only reader-facing statement of the 10-bucket split — passed silently, while the
    // `s1.lead KO` anchor kept matching the surviving tail in both copies).
    for (const [locale, anchors, min] of [['KO', ko, 1], ['EN', en, 2]] as const) {
      for (const [bucket, re] of anchors) {
        expectCount(html, `/methodology s1.lead ${locale} [${bucket}]`, BUCKETS[bucket], [[bucket, re, min]])
      }
    }
    // ...and the parts must sum to the whole, so a bucket rename that dodges every anchor above
    // (matching nothing, hence never checked) still can't leave the sentence quietly incomplete.
    expect(Object.values(BUCKETS).reduce((a, b) => a + b, 0)).toBe(TOTAL)
  })

  it('/intro states the total in every count-bearing string, both locales', () => {
    const html = renderLandingPage()
    expectCount(html, '/intro', TOTAL, [
      ['JSON-LD description', /Real-time status monitoring for (\d+) AI services/],
      ['hero.sub KO', /(\d+)개 AI 서비스 상태를 한 화면에서/],
      ['hero.sub EN', /Real-time status for (\d+) AI services in one view/, 2],
      ['stat-pill', /stat-pill-num">(\d+)<\/span> <span data-i18n="hero.pill1"/],
      ['compare.sub KO', /공식 페이지 데이터를 기반으로, (\d+)개를 한 화면에서/],
      ['compare.sub EN', /aggregated across (\d+) services in one place/, 2],
      ['compare.r2b KO', /(\d+)개를 한 곳에서 — Discord/],
      ['compare.r2b EN', /All (\d+) in one — Discord/, 2],
      ['report.sub KO', /매월 (\d+)개 서비스의 AIWatch Score/],
      ['report.sub EN', /provider recommendations — all in one monthly report for (\d+) services/, 2],
      ['dashboard-mock filter tab', /mock-filter-tab active">All (\d+)</],
    ])
  })

  it('index.html SEO meta + JSON-LD state the total', () => {
    // Static file — it CANNOT derive the count at render time, which is why this whole invariant is
    // guarded by a test rather than by SSR interpolation on the two Edge pages.
    const html = read('index.html')
    expectCount(html, 'index.html', TOTAL, [
      ['meta description', /name="description" content="Real-time status monitoring for (\d+) AI services/],
      ['og:title', /og:title" content="AIWatch — (\d+)개 AI 서비스/],
      ['og:description', /og:description" content="[^"]*?등 (\d+)개 AI 서비스/],
      ['twitter:title', /twitter:title" content="AIWatch — (\d+)개 AI 서비스/],
      ['twitter:description', /twitter:description" content="[^"]*?등 (\d+)개 AI 서비스/],
      ['JSON-LD', /"description": "Real-time status monitoring for (\d+) AI services/],
    ])
  })

  it('both READMEs list each category\'s services, and only those, under its heading', () => {
    const nameOf = new Map(SERVICES.map((svc) => [svc.id, svc.name]))
    const headings: Record<string, Record<keyof typeof GROUP_MEMBERS, string>> = {
      'README.md': { llm: 'LLM APIs', agents: 'Coding Agents', voice: 'Voice', inference: 'Inference & Infra', search: 'Search', observability: 'Observability', video: 'Video', image: 'Image', builders: 'App Builders', apps: 'AI Apps' },
      'README.ko.md': { llm: 'LLM API', agents: '코딩 에이전트', voice: '음성', inference: '추론 & 인프라', search: '검색', observability: '관측', video: '영상', image: '이미지', builders: '앱 빌더', apps: 'AI 앱' },
    }
    for (const [file, byBucket] of Object.entries(headings)) {
      const tables = new Map(read(file).split(/^### /m).slice(1).map((sec) => [sec.slice(0, sec.indexOf('\n')).trim(), sec.split(/^## /m)[0]]))
      for (const [bucket, ids] of Object.entries(GROUP_MEMBERS) as [keyof typeof GROUP_MEMBERS, readonly string[]][]) {
        const table = tables.get(byBucket[bucket])
        expect(table, `${file}: no "### ${byBucket[bucket]}" table`).toBeTruthy()
        const rows = [...table!.matchAll(/^\| ([^|]+?) \|/gm)].map((m) => m[1]).filter((n) => !['Service', '서비스'].includes(n))
        expect(rows.sort(), `${file} [${bucket}]`).toEqual(ids.map((id) => nameOf.get(id)).sort())
      }
      const idTable = [...tables.entries()].find(([h]) => h === 'Available Service IDs' || h === '사용 가능한 서비스 ID')
      expect(idTable, `${file}: no service-id table`).toBeTruthy()
      const listed = [...idTable![1].matchAll(/^\|.*$/gm)].flatMap((row) => [...row[0].matchAll(/`([a-z0-9]+)`/g)].map((m) => m[1]))
      expect(listed.sort(), `${file} service-id table`).toEqual(SERVICES.map((svc) => svc.id).sort())
    }
  })

  it('CLAUDE.md states the total + its COARSE 4-bucket split', () => {
    // Beyond #1074's five public surfaces, added because this file was found carrying live drift
    // during that work (it claimed 32 probe targets against PROBE_TARGETS' 33 — fixed in the same PR).
    // It states the COARSE taxonomy (api / agent / app / builder), which is what /api/v1/status `category`
    // exposes, so derive those from the same GROUP_MEMBERS: everything that is not an agent, an app
    // or a builder is an API service.
    const coarse = {
      api: TOTAL - BUCKETS.agents - BUCKETS.apps - BUCKETS.builders,
      apps: BUCKETS.apps,
      agents: BUCKETS.agents,
      builders: BUCKETS.builders,
    }
    const md = read('CLAUDE.md')
    expectCount(md, 'CLAUDE.md', TOTAL, [
      ['intro line', /monitors (\d+) AI services in real time/],
      // Phrased `N-service fetch`; this copy sat at 39 across five service additions.
      ['data-flow sentence', /parallel (\d+)-service fetch/],
    ])
    expectCount(md, 'CLAUDE.md', coarse.api, [['API services', /\*\*(\d+) API services\*\*/]])
    expectCount(md, 'CLAUDE.md', coarse.apps, [['AI apps', /\*\*(\d+) AI apps\*\*/]])
    expectCount(md, 'CLAUDE.md', coarse.agents, [['coding agents', /\*\*(\d+) coding agents\*\*/]])
    expectCount(md, 'CLAUDE.md', coarse.builders, [['app builders', /\*\*(\d+) AI app builders\*\*/]])
    expect(coarse.api + coarse.apps + coarse.agents + coarse.builders, 'the coarse split must still sum to the total').toBe(TOTAL)
  })

  it('every surface states the PROBE count, pinned to PROBE_TARGETS', () => {
    // A SECOND count, and the one that actually drifted: kimi (#1067) moved it 32→33 and CLAUDE.md,
    // directory-map.md and adding-a-service.md all went stale (fixed in this PR). #678 pins it on
    // /methodology only.
    const n = PROBE_TARGETS.length
    // CLAUDE.md carries it too — this is the copy that was actually found stale (it said 32).
    expectCount(read('CLAUDE.md'), 'CLAUDE.md', n, [['directory map', /Direct RTT probing \((\d+) targets\)/]])

    // /methodology is the MOST exposed surface (public, indexed) and was NOT meaningfully guarded: the
    // #678 test checks the probe count with two `toContain` EXISTENCE assertions, so nearly all of its
    // copies could read 99 while one KO and one EN stayed correct — and the suite passed. An earlier
    // revision of this file claimed that test pinned it; the claim was false. #678 keeps its own
    // coverage of the non-probed SERVICE LIST (Bedrock/Azure OpenAI/Modal), not duplicated here.
    //
    // NO occurrence COUNT is asserted in prose here, deliberately. Enumerating "N mentions" by grepping
    // the CURRENT value structurally cannot see a STALE copy — which is how the EN `33-service probe
    // set` below sat at 32 through two review rounds while a "all 11 mentions covered" comment claimed
    // otherwise. Enumerate by PHRASING, and let the anchors below be the count.
    expectCount(renderMethodologyPage(), '/methodology probe', n, [
      ['s1.src.probe KO', /(\d+)개 AI 서비스의 엔드포인트 직접 측정/],
      ['s1.src.probe EN', /direct measurement of (\d+) AI service endpoints/, 2],
      ['s5.lead KO', /(\d+)개 AI 서비스의 엔드포인트를/],
      ['s5.lead EN', /We measure the endpoints of (\d+) AI services/, 2],
      ['s4.resp.desc KO', /(\d+)개 AI 서비스\)/],
      ['s4.resp.desc EN', /health-check probes \((\d+) AI services\)/, 2],
      ['probe-set KO', /probe 세트\((\d+)개\)/],
      ['probe-set EN', /outside the (\d+)-service probe set/, 2],
    ])
    expect(n).not.toBe(TOTAL) // if these ever coincide the anchors still hold; this documents that they differ today
  })

  it('every LOCALE-SUFFIXED anchor has its sibling (partial guard — see the caveat)', () => {
    // Four review rounds surfaced the same defect: a KO string anchored, its EN twin left out, and the
    // unguarded EN copy live-stale. The anchor lists are hand-maintained prose pairs, so an unpaired
    // entry is invisible on inspection — assert the pairing instead of re-checking it.
    //
    // CAVEAT, because this guard reads broader than it is: it can only see labels that CARRY a `KO`/`EN`
    // suffix. unsuffixed anchors (`intro line`, `directory map`, …) are
    // invisible to it — which is exactly how a KO-only `statusline` anchor survived four rounds while its
    // EN twin read a stale 36. It covers the Edge templates' locale pairs.
    const labels = readFileSync(join(__dirname, 'service-count-lockstep.test.ts'), 'utf-8')
      .match(/\['[^']+ (KO|EN)'/g)!.map(l => l.slice(2, -1))
    const ko = labels.filter(l => l.endsWith(' KO')).map(l => l.slice(0, -3))
    const en = labels.filter(l => l.endsWith(' EN')).map(l => l.slice(0, -3))
    for (const name of ko) expect(en, `KO anchor "${name}" has no EN sibling — the EN copy is unguarded`).toContain(name)
    for (const name of en) expect(ko, `EN anchor "${name}" has no KO sibling — the KO copy is unguarded`).toContain(name)
  })

  it('the is-down page count is TOTAL minus the two no-official-uptime services', () => {
    // Derived, not independent: /is-*-down covers every monitored service except bedrock and
    // azureopenai. The copies this block pins are the ones that state a number; #1184 deleted two more
    // in docs/reference that had already gone stale at 42, rather than re-arming them.
    const isDown = TOTAL - 2
    expectCount(read('CLAUDE.md'), 'CLAUDE.md', isDown, [['directory map', /"Is X Down\?" SEO pages \((\d+) services/]])
  })

  it('the /intro dashboard mock is internally consistent with its own "All N" tab', () => {
    // The mock renders a few service cards under an `All <TOTAL>` filter tab and a "+ N more services"
    // link. N is not free: it is TOTAL minus the cards actually shown. It read 34 against 3 cards and
    // a 44 tab — visible arithmetic, wrong by 7, on an indexed page.
    const html = renderLandingPage()
    const cards = [...html.matchAll(/mock-card-name">/g)].length
    expect(cards, 'the mock must render at least one card for this to mean anything').toBeGreaterThan(0)
    expectCount(html, '/intro mock', TOTAL - cards, [
      ['demo.more KO', /\+ (\d+)개 서비스 더 보기/],
      ['demo.more EN', /\+ (\d+) more services/, 2],
    ])

    // The stat card and the filter tab state the SAME quantity and had drifted apart (34 vs
    // "Operational 35"), summing to 35 against their own "All 44". Operational = TOTAL − issues.
    const issues = Number(html.match(/mock-filter-tab">Issues (\d+)</)![1])
    expectCount(html, '/intro mock', TOTAL - issues, [
      ['operational stat card', /mock-stat-value" style="color:var\(--green\);">(\d+)</],
      ['operational filter tab', /mock-filter-tab">Operational (\d+)</],
    ])
  })

  it('/methodology states no count this suite cannot pin', () => {
    // The §3 "Official" bullet used to say "(30 services)". uptimeSource is assigned at RUNTIME from
    // whether a parse yielded uptime30d — there is no static constant to derive it from, and the value
    // is a FLOOR (a transient fetch failure moves a service out), so even a correct number is unstable.
    // It had already drifted (live: 31, after kimi #1067 landed with official uptime). A number this
    // suite structurally cannot guard does not belong in published copy.
    const html = renderMethodologyPage()
    expect(html).not.toMatch(/\(\d+개 서비스\)/)
    expect(html).not.toMatch(/status page \(\d+ services\)/)
  })

  it('both READMEs state the OSV package count, pinned to OSV_PACKAGES', () => {
    // A THIRD count on the same files (24 today, correct) and — unlike the multi-component and
    // official-uptime counts — genuinely pinnable: OSV_PACKAGES is a static array, so the number is a
    // config fact, not a parse outcome. That distinction is the rule this suite applies: pin what a
    // constant determines, remove what only a live fetch does.
    const n = OSV_PACKAGES.length
    expectCount(read('README.md'), 'README.md', n, [
      ['osv feature EN', /across (\d+) AI SDK packages/],
      ['osv directory EN', /OSV\.dev SDK vulnerabilities — (\d+) tracked packages/],
    ])
    expectCount(read('README.ko.md'), 'README.ko.md', n, [
      ['osv feature KO', /(\d+)개 AI SDK 패키지/],
      ['osv directory KO', /OSV\.dev SDK 취약점 — (\d+)개 추적 패키지/],
    ])
  })

  it('the Component-breakdown bullet states NO count — it is a parse outcome, not a constant', () => {
    // It read 24 while live was 31. The set is NOT config-determined: `resolveSvcComponents` is gated on
    // displayAllComponents / displayComponentIds / statusComponentIds, but
    // `parseBetterStackComponents` attaches components with no COMPONENT-LIST config gate (only a
    // denylist + a >= 2 self-gate; reaching it needs just `betterStackUrl`).
    //
    // Assert NO DIGIT in the bullet rather than banning the literal phrase: matching `N multi-component`
    // let a paraphrase ("24 services with multiple components") ship green, and rephrasing is the exact
    // drift vector this suite's own doctrine names. The bullet carries no legitimate number, so any
    // digit appearing in it is a reintroduced count. Requiring the bullet to EXIST also stops the
    // negative assertion from passing vacuously if someone deletes it.
    for (const [f, head] of [['README.md', 'Component status breakdown'], ['README.ko.md', '구성요소 상태 분해']] as const) {
      const bullet = read(f).split('\n').find(l => l.includes(`**${head}**`))
      expect(bullet, `${f}: the "${head}" bullet must exist for this guard to mean anything`).toBeTruthy()
      expect(bullet!, `${f}: the "${head}" bullet must state no service count — the set is a parse outcome`).not.toMatch(/\d/)
    }
  })

  it("docs/reference and public/llms.txt state the total where they state one", () => {
    // #1184 — data-flow.md carries the SAME `parallel fetch (N services)` sentence README.md once
    // carried. This one was not anchored: docs/reference was outside this suite's
    // surface list, so it sat at 44 while every guarded surface read 45. Being a reference doc rather
    // than an indexed page is not a reason to leave it unpinned — it is what the next change reads.
    expectCount(read('docs/reference/data-flow.md'), 'data-flow.md', TOTAL, [
      ['api diagram', /parallel fetch \((\d+) services\)/],
    ])
    // `public/llms.txt` is served by Vercel's filesystem at /llms.txt and exists so AI crawlers read
    // it — the "published off-site" harm class this suite was built for, and it was in NO list: not
    // the surfaces here, not adding-a-service's steps, not even its hand-checked note. It read 43
    // (the is-down subtotal) for the monitored total; the dashboard lists every service.
    expectCount(read('public/llms.txt'), 'llms.txt', TOTAL, [
      ['lead', /incidents of (\d+) AI services \(LLM APIs/],
      ['dashboard link', /live status of all (\d+) monitored services/],
    ])
  })

  it('does NOT confuse the monitored count with the probed count (#678 regression guard)', () => {
    // /methodology states both. This guard exists because the obvious implementation of this whole
    // test — search for /\d+개 AI 서비스/ — matches the PROBE sentence too, and would have passed
    // while watching the wrong number. If the two ever coincide numerically the distinction still
    // holds structurally, so assert the probe sentences are anchored separately rather than equal.
    const html = renderMethodologyPage()
    expect(html).toMatch(/(\d+)개 AI 서비스의 엔드포인트 직접 측정/)
    expect(html).toMatch(/direct measurement of (\d+) AI service endpoints/)
    // The probe count itself is asserted against PROBE_TARGETS in the test above; this one only
    // asserts the two counts stay TEXTUALLY distinguishable, which is what keeps the anchors honest.
  })
})

// ── per-SOURCE counts (#1384) ────────────────────────────────────────────────────────────────────
// `/methodology` §1 lists each status-page platform with the number of services it serves. Those
// numbers were hand-written, and two of them shipped wrong: Atlassian read 18 for 17, RSS read 2 for
// 3. The errors were +1 and −1, so the list still summed to 45 and the TOTAL assertions above stayed
// green — a count can be wrong in this list while every existing test passes.
//
// Derived from `servicesByStatusSource()` rather than restated here. That function is its OWN
// precedence order — round-4 review caught this comment claiming it mirrors `fetchServiceUntagged`'s
// dispatch order, which `statusSourceOf`'s own docblock (services.ts) already disclaims: the dispatch
// checks `apiUrl` before `incidentIoBaseUrl`, `statusSourceOf` checks the opposite, and that is
// correct FOR THIS PAGE — it answers "whose status page is this", not "which branch fetches it". The
// part a hand count gets wrong either way: `turbopuffer` carries an `incidentIoComponentId` but no
// `incidentIoBaseUrl` (Statuspage, not incident.io), and `grok` carries an `rssFeedUrl` with no uptime
// API (RSS, not Statuspage).
//
// NOTE this test imports `SERVICES` transitively, which the header above warns against for the
// TEMPLATE bundle. That warning is about what the Edge function ships; a test already pays for it
// (`service-groups-sync.test.ts` imports SERVICES directly) and nothing here reaches the bundle.
describe('#1384 /methodology per-source service counts are derived, not stated', () => {
  const BY_SOURCE = servicesByStatusSource()
  const html = renderMethodologyPage({ lang: 'ko' } as never)

  // i18n key -> the source name `statusSourceOf` returns. One row per key the page renders.
  const ROWS: Array<[key: string, source: string]> = [
    ['s1.src.atlassian', 'Atlassian Statuspage'],
    ['s1.src.incidentio', 'incident.io'],
    ['s1.src.betterstack', 'Better Stack'],
    ['s1.src.instatus', 'Instatus'],
    ['s1.src.rss', 'RSS incident feeds'],
    ['s1.src.flashduty', 'Flashduty'],
    ['s1.src.awshealth', 'AWS Health Dashboard'],
    ['s1.src.cloudflare', 'Cloudflare Status v3'],
    ['s1.src.gcloud', 'Google Cloud Status \u00b7 AI Studio Status'],
    ['s1.src.datadog', 'Datadog Status Page'],
    ['s1.src.rootly', 'Rootly'],
  ]

  // The RENDERED rows only — anchored on `<li>…<strong>Name</strong>` so an i18n map entry cannot
  // satisfy it. The first version of this matched the key anywhere in the page, which the inlined
  // i18n maps also contain: deleting a whole `<li>` from the list left the suite green, because the
  // map entry alone answered for it. The map values are checked separately below.
  const renderedRows = () => new Map(
    [...html.matchAll(/<li><strong>([^<]+)<\/strong> <span data-i18n="(s1\.src\.[a-z]+)">— (\d+) services?/g)]
      .map((m) => [m[2], { label: m[1], count: Number(m[3]) }]),
  )

  it('every row is internally consistent — label, count, and BOTH locale maps agree with the config', () => {
    // ONE check per row, not one assertion per field. The prior shape split a row across two tests —
    // one asserting only `row.count`, another asserting only the ko map against that same count — so
    // neither test ever compared `row.label` to the source name, and neither read the en map at all.
    // A swapped Instatus/Flashduty `<strong>` label passed (equal counts, unchecked label), and
    // reverting the en map's numbers to stale values (18/12/2) passed too (never read). Checking the
    // whole row — label, render, ko, en — against the one `expected` value in a single pass is what
    // makes a field impossible to add without also making it fail alongside its row.
    const rows = renderedRows()
    for (const [key, source] of ROWS) {
      const expected = (BY_SOURCE[source] ?? []).length
      expect(expected, `${source}: no service resolves to it — the row or the rule is stale`).toBeGreaterThan(0)

      const row = rows.get(key)
      expect(row, `${key}: no rendered <li> for it — the row was deleted, or its markup changed`).toBeDefined()
      expect(row!.label, `${key} renders label "${row!.label}", config source is "${source}"`).toBe(source)
      expect(row!.count, `${key} renders ${row!.count}, config assigns ${expected}`).toBe(expected)

      // Both locale maps carry the number, and a reader sees the map value replace the inline
      // default at runtime — so a fix applied to the render and one locale, but not the other,
      // visibly rewrites the sentence in whichever locale it missed.
      const koMatch = html.match(new RegExp(`'${key}': '— (\\d+)개 서비스`))
      expect(koMatch, `${key}: no ko map entry`).not.toBeNull()
      expect(Number(koMatch![1]), `${key}: ko map says ${koMatch![1]}, config assigns ${expected}`).toBe(expected)

      // English distinguishes singular "1 service" from plural "N services"; ko does not.
      const enMatch = html.match(new RegExp(`'${key}': '— (\\d+) services?\\b`))
      expect(enMatch, `${key}: no en map entry`).not.toBeNull()
      expect(Number(enMatch![1]), `${key}: en map says ${enMatch![1]}, config assigns ${expected}`).toBe(expected)
    }
    // And nothing is rendered that the config does not serve.
    expect([...rows.keys()].sort(), 'a rendered row names a source no service uses')
      .toEqual(ROWS.map(([k]) => k).sort())
  })

  it('the Instatus row names every service on it, in the render and both locale maps', () => {
    const copies = [
      html.match(/<span data-i18n="s1\.src\.instatus">([^<]+)</)?.[1],
      html.match(/'s1\.src\.instatus': '([^']*개 서비스[^']*)'/)?.[1],
      html.match(/'s1\.src\.instatus': '([^']*services[^']*)'/)?.[1],
    ]
    for (const copy of copies) {
      for (const id of BY_SOURCE['Instatus']) expect(copy).toContain(SERVICES.find((s) => s.id === id)!.name)
    }
  })

  it('the list is ordered by service count, which the page claims in its own lead', () => {
    // The lead says the sources are listed most-served first. Correcting RSS from 2 to 3 broke that
    // silently — it sat below Instatus's 2 — so the claim is pinned rather than trusted. Without
    // this the sentence is prose describing data, which is what drifted in the first place.
    const rendered = [...html.matchAll(/<li><strong>[^<]+<\/strong> <span data-i18n="s1\.src\.[a-z]+">— (\d+) services?/g)]
      .map((m) => Number(m[1]))
    expect(rendered.length, 'no counted source rows matched — the markup shape changed').toBeGreaterThan(5)
    expect(rendered).toEqual([...rendered].sort((a, b) => b - a))
  })

  it('the listed sources cover every monitored service exactly once', () => {
    // Catches the other direction: a new source added to the config with no row on the page, which
    // would otherwise be invisible — the per-row check above only sees rows that exist.
    const listed = ROWS.map(([, src]) => src)
    const configured = Object.keys(BY_SOURCE)
    expect([...configured].sort()).toEqual([...listed].sort())
    const total = listed.reduce((n, src) => n + (BY_SOURCE[src] ?? []).length, 0)
    expect(total, 'per-source counts must sum to the monitored total').toBe(TOTAL)
  })
})
