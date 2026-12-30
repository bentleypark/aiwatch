import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { renderMethodologyPage } from '../html-template'
import { PROBE_TARGETS, SPIKE_RTT_MULTIPLIER, SPIKE_MIN_CONSECUTIVE, DEGRADATION_DEDUP_TTL_SEC } from '../../../worker/src/probe' // #678 — lockstep source of truth
import { SERVICES } from '../../../worker/src/services'
import { BETTERSTACK_DEGRADE_THRESHOLD, BS_HISTORY_MIN_DOWNTIME_SEC, BS_HISTORY_WINDOW_DAYS } from '../../../worker/src/parsers/betterstack' // #1498 — reconstruction bounds lockstep

// #673 — the public /methodology page. Renders once (no per-request data), so these assertions
// guard: it renders without throwing, carries all 7 section anchors + the SEO head, is bilingual,
// keeps the migrated Score facts accurate, surfaces the "what we can't measure" transparency table,
// and stays CSP-clean (no inline event handlers — #482) so it doesn't join the Phase-2 refactor list.
const html = renderMethodologyPage()

describe('renderMethodologyPage', () => {
  // The i18n maps ship as inline-script text, not importable bindings, so three tests below read
  // them out of the rendered HTML. Extracted once (#1498), when a third test needed the same parser.
  const decl = html.slice(html.indexOf('const i18n = {'))
  const koStart = decl.indexOf('ko: {')
  const enStart = decl.indexOf('en: {')
  const enEnd = decl.indexOf('function setLang')
  const koBlock = decl.slice(koStart, enStart)
  const enBlock = decl.slice(enStart, enEnd)
  /** The value of one i18n key inside one language block. */
  const entry = (block: string, key: string) => {
    const m = block.match(new RegExp(`'${key.replaceAll('.', '\\.')}':\\s*'((?:\\\\'|[^'])*)'`))
    expect(m, `i18n entry '${key}' not found in its language block`).not.toBeNull()
    return m![1]
  }
  /** The inline (SSR default) copy for one data-i18n key. */
  const inline = (key: string, close: string) => {
    const m = html.match(new RegExp(`data-i18n="${key.replaceAll('.', '\\.')}"[^>]*>([\\s\\S]*?)</${close}>`))
    expect(m, `inline default for '${key}' not found`).not.toBeNull()
    return m![1]
  }

  it('renders a full HTML document with the methodology title', () => {
    expect(html).toContain('<!DOCTYPE html>')
    expect(html).toContain('How AIWatch Works')
    expect(html).toMatch(/<title>[^<]*Methodology[^<]*<\/title>/)
  })

  it('carries all 7 section anchors', () => {
    for (const id of ['sources', 'status', 'uptime', 'score', 'latency', 'incidents', 'independence']) {
      expect(html, `missing anchor #${id}`).toContain(`id="${id}"`)
    }
  })

  it('is indexable + canonical to /methodology', () => {
    expect(html).toContain('rel="canonical"')
    expect(html).toContain('https://ai-watch.dev/methodology')
    expect(html).not.toMatch(/noindex/i)
  })

  it('is CSP-clean — no inline event-handler attributes (#482)', () => {
    expect(html).not.toMatch(/\son(click|error|mouseover|load|change)=/i)
  })

  it('stamps the per-response nonce on every inline <script> when given one (#482)', () => {
    const withNonce = renderMethodologyPage('NONCE123')
    // every EXECUTABLE inline <script> (no src, not the JSON-LD data block) carries the nonce
    const tags = (withNonce.match(/<script(?![^>]*\bsrc=)(?![^>]*application\/ld\+json)[^>]*>/g) ?? [])
    expect(tags.length).toBeGreaterThanOrEqual(2) // consent init + the i18n/interactivity script (+ cookie banner)
    for (const tag of tags) expect(tag).toContain('nonce="NONCE123"')
    expect(withNonce).not.toMatch(/<script[^>]*\ssrc="https:\/\/www\.googletagmanager\.com/) // #2070
    expect(withNonce).toMatch(/<script type="application\/ld\+json">/) // unchanged, no nonce needed
    // no stray nonce when omitted
    expect(renderMethodologyPage()).not.toContain('nonce="')
  })

  it('every inline <script> is syntactically valid JS (guards i18n quote-escaping)', () => {
    // Regression for the pre-existing break where an i18n string used an unescaped apostrophe
    // (e.g. KO 'degraded') — inside the `return \`...\`` template literal a source `\'` collapses to
    // `'` in the rendered output, ending the JS string early ("Unexpected identifier") and killing
    // the WHOLE inline script (so setLang/the lang toggle silently never ran). new Function() compiles
    // the body without executing it, so undefined globals (document/navigator/gtag) don't matter — it
    // throws ONLY on a real syntax error.
    const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1].trim()).filter(Boolean)
    expect(scripts.length).toBeGreaterThan(0)
    for (const body of scripts) {
      expect(() => new Function(body), `inline script must parse: ${body.slice(0, 60)}…`).not.toThrow()
    }
  })

  it('the language toggle defaults to English (active = EN)', () => {
    // #601 follow-up — methodology is <html lang="en"> + English-indexed; default render is English.
    expect(html).toMatch(/class="lang-btn active" data-lang="en"/)
    expect(html).toMatch(/let currentLang = 'en'/)
  })

  it('is bilingual (KO + EN copy both present)', () => {
    // the transparency principle line in both languages (client-side toggle keeps both in the DOM)
    expect(html).toMatch(/can measure/i)        // EN
    expect(html).toMatch(/측정|투명|공개/)        // KO
    expect(html).toMatch(/lang/i)               // a lang toggle exists
  })

  it('keeps the migrated AIWatch Score facts accurate', () => {
    // the formula + the four component weights — assert the weight bound to its component
    // (a bare toContain('40') would pass on any '40' in the page, e.g. CSS or "0–40 days").
    expect(html).toContain('AIWatch Score = Uptime + Incidents + Recovery + Responsiveness')
    expect(html).toMatch(/Uptime Score \(0[~–-]40\)/)
    expect(html).toMatch(/Incident Score \(0[~–-]25\)/)
    expect(html).toMatch(/Recovery Score \(0[~–-]15\)/)
    expect(html).toMatch(/Responsiveness Score \(0[~–-]20\)/)
    // grade thresholds — bound to the grade name (excellent ≥90 … unstable <40)
    expect(html).toMatch(/90\+[\s\S]{0,80}Excellent/)
    expect(html).toMatch(/75\+[\s\S]{0,80}Good/)
    expect(html).toMatch(/55\+[\s\S]{0,80}Fair/)
    expect(html).toMatch(/40\+[\s\S]{0,80}Degrading/)
    expect(html).toMatch(/&lt;40[\s\S]{0,80}Unstable/)
  })

  it('surfaces the "what we cannot measure" transparency table (the moat)', () => {
    // the no-uptime-records services must be named with the honest "Not provided" treatment.
    // Mistral + Perplexity were removed once their Instatus pages were read (#1006); OpenRouter followed
    // once AIWatch computed its uptime from openrouter's own incident records (#1006).
    const limits = /<div class="limits">[\s\S]*?<\/table>/.exec(html)?.[0] ?? ''
    expect(limits.length).toBeGreaterThan(0)
    for (const svc of ['Bedrock', 'Azure', 'Gemini', 'AI Studio', 'SpaceXSI', 'Cursor', 'Grok Bot', 'Replicate']) {
      expect(limits, `limits table should name ${svc}`).toContain(svc)
    }
    expect(limits).not.toContain('Deepgram')
    expect(html).toMatch(/Not provided|not provided|미제공|제공.*않/)
    expect(html).toMatch(/Replicate.*(existing direct-probe|기존 직접 probe)/s)
  })

  it('no .formula div leaks untranslated Korean onto the English page (#974)', () => {
    // Defect 1 (#974): the noUptime Score formula div had no data-i18n, so setLang('en') never
    // rewrote it and its Korean rendered on the English page. The client toggle only rewrites
    // [data-i18n] elements, so a .formula div is leak-safe iff EITHER the div itself carries
    // data-i18n, OR the only Korean it contains sits inside a data-i18n child span (which IS
    // rewritten) — pure-math formula divs (language-neutral) are safe with neither.
    const formulaDivs = [...html.matchAll(/<div class="formula"([^>]*)>([\s\S]*?)<\/div>/g)]
    expect(formulaDivs.length).toBeGreaterThan(0)
    for (const [, attrs, inner] of formulaDivs) {
      if (/\bdata-i18n=/.test(attrs)) continue // whole div is translated on toggle
      // strip translated child spans; any Korean left is direct div text that never gets rewritten
      const bare = inner.replace(/<span[^>]*\bdata-i18n=[^>]*>[\s\S]*?<\/span>/g, '')
      expect(/[가-힣]/.test(bare), `.formula div leaks Korean on the EN page (needs data-i18n): ${inner.slice(0, 70)}`).toBe(false)
    }
    // the fix's keys BOTH exist in BOTH locale blocks (ko + en). The leak scan above strips every
    // data-i18n span unconditionally, so a key wired in only ONE locale would still pass it while
    // leaking the other locale's text — exactly #974's bug class. Assert both keys, both locales.
    expect((html.match(/'s4\.noUptime\.formula':/g) ?? []).length, 's4.noUptime.formula must exist in both locales').toBeGreaterThanOrEqual(2)
    expect((html.match(/'s4\.noUptime\.formulaSub':/g) ?? []).length, 's4.noUptime.formulaSub must exist in both locales').toBeGreaterThanOrEqual(2)
  })

  it('never lists an incident.io-uptime service as "no uptime source" (#974 anti-drift)', () => {
    // The §3 "coverage & limits" table hardcodes the no-official-uptime service names — prose that
    // cannot derive from data, so it silently drifted: stability/elevenlabs/replicate/turbopuffer
    // each gained an incidentIoComponentId (we now COMPUTE their uptime from incident.io
    // component_impacts → uptimeSource 'official') but kept sitting in the table.
    //
    // Sound static invariant: a service with an incidentIoComponentId produces official uptime unless
    // its page publishes no component_uptimes, so it must never appear in the limits table.
    // This is the one direction config can pin. LIMIT: the statusComponentId / Atlassian path (deepgram vs openrouter) depends on
    // whether the provider's HTML actually carries window.uptimeData — runtime-only, not statically
    // derivable here — so that direction is verified against live /api/status via the issue's
    // Tier-A verify-after assert, not this test.
    const uptimeSection = html.slice(html.indexOf('id="uptime"'), html.indexOf('id="latency"'))
    const limitsBlock = uptimeSection.slice(uptimeSection.indexOf('class="limits"'))
    // first-column cells hold the ·-separated display names ("Amazon Bedrock · Azure OpenAI", …)
    const namedNoUptime = new Set(
      [...limitsBlock.matchAll(/<tr>\s*<td>([^<]+)<\/td>/g)]
        .flatMap((m) => m[1].split('·').map((s) => s.trim()))
        .filter(Boolean),
    )
    expect(namedNoUptime.size, 'limits-table service names should parse').toBeGreaterThan(0)
    // Exact-name membership (NOT substring — "OpenAI" is an incident.io service whose name is a
    // substring of the table's "Azure OpenAI", so toContain would false-positive). This assumes the
    // table cell uses the service's config `.name` verbatim; a few no-uptime services are listed under
    // a shortened display name (config "Gemini API"→table "Gemini", "xAI (Grok)"→"xAI"), but none of
    // those carry an incidentIoComponentId, so the exact-name guard covers the whole incident.io set.
    const ioNames = SERVICES.filter((s) => s.incidentIoComponentId).map((s) => s.name)
    expect(ioNames.length).toBeGreaterThan(0)
    for (const name of ioNames) {
      expect(namedNoUptime.has(name), `${name} has an incidentIoComponentId (we compute its official uptime) — it must not be listed as "no uptime source"`).toBe(false)
    }
  })

  it('#2239 — lists every service whose uptime is a known absence', () => {
    const limits = /<div class="limits">[\s\S]*?<\/table>/.exec(html)?.[0] ?? ''
    const names = SERVICES.filter((s) => s.uptimeKnownAbsent).map((s) => s.name)
    expect(names.length).toBeGreaterThan(0)
    for (const name of names) expect(limits, name).toContain(name)
  })

  it('names every data-source platform (kept in sync with worker/src/parsers)', () => {
    // The §1 "Data sources" list must cover the real parser set — Google AI Studio (aistudio.ts,
    // #310) and Flashduty/DeepSeek (flashduty.ts, #618) were missing on first ship.
    for (const src of [
      'Atlassian Statuspage', 'incident.io', 'Cloudflare Status v3', 'Google Cloud Status', 'AI Studio',
      'Better Stack', 'Instatus', 'Rootly', 'Datadog Status Page', 'Flashduty', 'AWS Health Dashboard',
      'Azure Status', 'SpaceXSI', 'Direct RTT probes',
    ]) {
      expect(html, `data sources should name ${src}`).toContain(src)
    }
  })

  it('documents the security-issue monitoring track surfaced in the monthly report', () => {
    // Security findings are public via MonthlySecuritySummary (bySource: osv | hackernews) → /api/report.
    // The page names those public sources and scopes them OUT of the Score / incident counts.
    expect(html).toMatch(/Security-issue monitoring|보안 이슈 모니터링/)
    expect(html).toContain('OSV.dev')
    expect(html).toContain('Hacker News')
    expect(html).toMatch(/monthly report|월간 리포트/)
    // explicitly excluded from the reliability Score
    expect(html).toMatch(/does not feed the AIWatch Score|Score나 인시던트 집계에는 반영되지 않/)
  })

  it('uses the UI-facing status labels, not the raw internal names (#674 — badge ≠ impact axis)', () => {
    // §2 must match the dashboard service BADGE (availability axis): Operational / Partial / Degraded
    // / Down (status.* labels; Partial added #722), and the worst-of priority is stated in those terms.
    expect(html).toContain('Operational · Partial · Degraded · Down · Unknown')
    expect(html).toContain('Down > Degraded > Operational')
    // #674 — the badge axis must NOT carry the calendar's impact-scale words ("Partial Outage" /
    // "Major Outage" are the OLD colliding labels; the calendar impact axis is now Minor/Major/Critical).
    expect(html).not.toContain('Partial Outage')
    expect(html).not.toContain('Major Outage')
    // §2 note links out to the open-source status-determination reference
    expect(html).toContain('docs/reference/status-determination.md')
  })

  it('is a doc-style page — sticky sidebar "on this page" TOC, not a landing hero', () => {
    // #673 follow-up: section navigation lives in ONE place (the sidebar TOC), with scroll-spy.
    expect(html).toContain('class="toc-side"')
    expect(html).toContain('aria-label="On this page"')
    // the sidebar carries all 7 section anchors
    for (const id of ['sources', 'status', 'uptime', 'score', 'latency', 'incidents', 'independence']) {
      expect(html, `sidebar TOC should link #${id}`).toContain(`href="#${id}"`)
    }
    // scroll-spy active-section highlighting is wired (geometry-based scroll listener + active class)
    expect(html).toMatch(/addEventListener\(\s*'scroll'/)
    expect(html).toContain("classList.toggle('active'")
    // the old duplicate landing-style top-bar section anchors are gone — the top nav is site-level only
    expect(html).not.toContain('<div class="toc">')
    expect(html).not.toContain('class="hero-outer"')
  })

  // #1233 — the fetch-failure card states the gate that decides whether an unreadable source gets
  // judged at all, and it states it as a DERIVATION: "최근 3회 probe(5분 간격이므로 15분)". Three
  // numbers, none of them free — the cadence is the cron schedule, the window is `maxAgeMs`, and the
  // cycle count is the quotient. That is why the copy reads the way it does: 15 minutes was never
  // chosen as a duration, it is 3 probe cycles (the reason recorded at introduction, #187/#188).
  //
  // So this pins the ARITHMETIC, not the strings: change `crons` to `*/10` and 3 cycles becomes wrong
  // even though `maxAgeMs` never moved. Both inputs are read from their own source of truth.
  it('keeps the probe-judgement gate in LOCKSTEP with probe.ts + the cron schedule (#1233)', () => {
    const repoRoot = process.cwd()
    const probeSrc = readFileSync(join(repoRoot, 'worker', 'src', 'probe.ts'), 'utf8')
    const servicesSrc = readFileSync(join(repoRoot, 'worker', 'src', 'services.ts'), 'utf8')
    const wranglerSrc = readFileSync(join(repoRoot, 'worker', 'wrangler.toml'), 'utf8')

    const windowMs = Number(probeSrc.match(/maxAgeMs = (\d[\d_]*)/)?.[1].replace(/_/g, ''))
    expect(windowMs, 'maxAgeMs default not found in probe.ts').toBeGreaterThan(0)
    const cadenceMin = Number(wranglerSrc.match(/crons\s*=\s*\["\*\/(\d+) /)?.[1])
    expect(cadenceMin, 'cron cadence not found in wrangler.toml').toBeGreaterThan(0)

    const windowMin = windowMs / 60_000
    const cycles = windowMin / cadenceMin
    expect(Number.isInteger(cycles), 'the window is no longer a whole number of probe cycles').toBe(true)

    // The minimum-sample gate, read from BOTH predicates so a change to either is caught.
    const gates = probeSrc.match(/recent\.length < (\d+)/g) ?? []
    expect(gates.length, 'expected the min-sample gate in both predicates').toBe(2)
    expect(new Set(gates).size, 'the two predicates disagree on the minimum').toBe(1)
    const minSamples = Number(gates[0].match(/(\d+)/)![1])

    expect(html).toContain(`최근 ${cycles}회 probe(${cadenceMin}분 간격이므로 ${windowMin}분)`)
    expect(html).toContain(`${minSamples}회 이상일 때 그 기록으로 판정합니다`)
    expect(html).toContain(`기록이 ${minSamples}회 미만일 때도`)
    expect(html).toContain(`at least ${minSamples} of the last ${cycles} probes`)
    expect(html).toContain(`every ${cadenceMin} minutes, so a ${windowMin}-minute window`)

    // The published window is only true if the cross-validation uses the DEFAULT `maxAgeMs`; a call
    // site passing its own would silently make every number above wrong.
    const overrides = servicesSrc.match(/isProbe(?:Healthy|Failing)\([^)]*,[^)]*,[^)]*\)/g) ?? []
    expect(overrides, 'a call site overrides maxAgeMs — the published window is no longer accurate').toEqual([])
  })

  it('keeps the probe count + non-probed set in LOCKSTEP with PROBE_TARGETS (#678)', () => {
    // The methodology copy hardcodes the probe count + the non-probed list. Derive the expected
    // count from the source of truth (worker/src/probe.PROBE_TARGETS) so a change to probe.ts that
    // forgets to update this page fails HERE — otherwise the two layers drift independently (the
    // exact regression #678 guards against).
    const n = PROBE_TARGETS.length // derived, so no number here can go stale
    expect(html).toContain(`${n} AI service`)  // EN
    expect(html).toContain(`${n}개 AI 서비스`)   // KO
    // #1633 — the non-probed list is asserted inside the two paragraphs that carry it, in every copy:
    // a page-wide toContain was met by unrelated copy (s1.src.rss names "Azure OpenAI").
    const probed = new Set(PROBE_TARGETS.map((t) => t.id))
    const nonProbed = SERVICES.filter((s) => (s.category === 'api' || s.category === 'builder') && !probed.has(s.id)).map((s) => s.name)
    expect(nonProbed).toEqual(['Azure OpenAI', 'Modal', 'AI Studio'])
    for (const text of [inline('s4.resp.na1', 'p'), entry(enBlock, 's4.resp.na1')]) expect(text).toContain(`${nonProbed.length} other AI services`)
    expect(entry(koBlock, 's4.resp.na1')).toContain(`나머지 ${nonProbed.length}개 AI 서비스`)
    const lists = [
      ['s4.resp.na1 EN inline', inline('s4.resp.na1', 'p')], ['s4.resp.na1 KO', entry(koBlock, 's4.resp.na1')], ['s4.resp.na1 EN', entry(enBlock, 's4.resp.na1')],
      ['s5.limit.probe EN inline', inline('s5.limit.probe', 'p')], ['s5.limit.probe KO', entry(koBlock, 's5.limit.probe')], ['s5.limit.probe EN', entry(enBlock, 's5.limit.probe')],
    ] as const
    for (const [where, text] of lists) {
      for (const svc of nonProbed) expect(text, `${where} should name ${svc}`).toContain(svc)
      expect(text, `${where} — Bedrock is probed (#1633)`).not.toContain('Bedrock')
    }
    // Formerly unprobed services must NOT appear in the doc (Runway/Pinecone/LangSmith appear
    // nowhere else; Luma is also a Platform-uptime example so it's intentionally not asserted here).
    for (const svc of ['Runway', 'Pinecone', 'LangSmith']) {
      expect(html, `${svc} is now probed — must not be listed as non-probed`).not.toContain(svc)
    }
  })

  it('keeps the reconstruction bounds in LOCKSTEP with the betterstack parser (#1498)', () => {
    // The reconstruction paragraph publishes two bounds the parser owns. Derive both from the source
    // of truth so changing 600s or the 30-day window fails HERE instead of leaving the public page
    // asserting a rule the worker no longer applies. Assert inside the paragraph's
    // OWN text: a page-wide `toContain` is satisfied by unrelated copy \u2014 `s3.officialDesc` already says
    // `\ucd5c\uadfc 30\uc77c\uce58`, which survived deleting this paragraph's window sentence.
    const key = 's6.counting.reconstructed'
    const ko = entry(koBlock, key)
    const en = entry(enBlock, key)

    const minutes = BS_HISTORY_MIN_DOWNTIME_SEC / 60
    expect(Number.isInteger(minutes), 'floor is no longer a whole number of minutes \u2014 reword the copy').toBe(true)
    expect(ko, 'KO: downtime floor').toContain(`${minutes}\ubd84 \ubbf8\ub9cc`)          // "N분 미만"
    expect(ko, 'KO: fill window').toContain(`\ucd5c\uadfc ${BS_HISTORY_WINDOW_DAYS}\uc77c`) // "최근 N일"
    expect(en, 'EN: downtime floor').toContain(`${minutes} minutes`)
    expect(en, 'EN: fill window').toContain(`last ${BS_HISTORY_WINDOW_DAYS} days`)
  })

  it('states the impact-window rule and cites no merged-at-source provider as inflated (#1665)', () => {
    const key = 's6.counting.overlap'
    const ko = entry(koBlock, key)
    expect(ko, 'KO: overlap counted once').toContain('한 번만')
    expect(ko, 'KO: reconstructed entries are the exception').toContain('재구성 기록은 하루 합계라서 합치지 않고')
    expect(entry(enBlock, key), 'EN: overlap counted once').toContain('counted once')
    expect(entry(enBlock, key), 'EN: reconstructed entries are the exception').toContain('Reconstructed entries (below) are daily totals')
    for (const text of [inline('s6.counting.body', 'p'), entry(koBlock, 's6.counting.body'), entry(enBlock, 's6.counting.body')]) {
      expect(text, 'Grok is merged at the source (#1345), so its count is not inflated').not.toContain('Grok')
    }
  })

  it('keeps the honest detection framing — no measured detection time, RTT degradation as a signal, disclaiming "faster than official" (#464, aiwatch-reports#178)', () => {
    // #464: the page must NOT positively claim speed superiority over the official status page.
    // A sentence that explicitly DISCLAIMS the "faster than official" headline is the correct
    // treatment, so assert the disclaimer is present rather than naively banning the substring
    // (which would flag the disclaimer itself).
    expect(html).not.toMatch(/MTTD|mean time to detect/i)
    expect(html).toMatch(/does not measure how quickly it detects/i)
    expect(html).toMatch(/signal, not a confirmed outage/i)
    expect(html).toContain('<h3 id="detection"')
    expect(html).toMatch(/RTT degradation/i)
    expect(html).toMatch(/never claims?[^.]*faster than the official/i)
  })

  it('states the RTT degradation counting rule the worker applies (aiwatch-reports#178)', () => {
    const key = 's6.detection.body'
    const hours = DEGRADATION_DEDUP_TTL_SEC / 3600
    expect(hours).toBe(1)
    const ko = entry(koBlock, key)
    expect(ko, 'KO: run length').toContain(`${SPIKE_MIN_CONSECUTIVE}회 연속`)
    expect(ko, 'KO: slow threshold').toContain(`중앙값의 ${SPIKE_RTT_MULTIPLIER}배`)
    expect(ko, 'KO: hourly dedup').toContain(`${hours}시간에 최대 1건`)
    const en = entry(enBlock, key)
    expect(en, 'EN: run length').toContain(`${SPIKE_MIN_CONSECUTIVE} times in a row`)
    expect(en, 'EN: slow threshold').toContain(`more than ${SPIKE_RTT_MULTIPLIER}× their usual median`)
    expect(en, 'EN: hourly dedup').toContain('at most once per service per hour')
  })

  // i18n integrity (#673): setLang() only swaps an element when its key exists in i18n[lang]
  // (`if (... key in i18n[lang])`), so a key present in KO but missing from EN silently leaves
  // a stray Korean string on the EN page — invisible without a parity guard. The i18n object is
  // inline-script text (not an importable binding), so extract the KO/EN key sets from the
  // rendered HTML and assert they match, plus that every data-i18n key is translated in both.
  it('has matching KO/EN i18n key sets — no language drops a key (#673)', () => {
    expect(koStart).toBeGreaterThan(-1)
    expect(enStart).toBeGreaterThan(koStart)
    expect(enEnd).toBeGreaterThan(enStart)

    const keysOf = (block: string) =>
      new Set([...block.matchAll(/'([A-Za-z0-9_.]+)':/g)].map((m) => m[1]))

    const koKeys = keysOf(koBlock)
    const enKeys = keysOf(enBlock)
    expect(koKeys.size).toBeGreaterThan(50) // sanity: the block was actually parsed
    expect([...koKeys].filter((k) => !enKeys.has(k))).toEqual([]) // KO key missing in EN
    expect([...enKeys].filter((k) => !koKeys.has(k))).toEqual([]) // EN key missing in KO

    // Every element the page asks to translate must have a key in both languages.
    const usedKeys = new Set([...html.matchAll(/data-i18n="([^"]+)"/g)].map((m) => m[1]))
    expect([...usedKeys].filter((k) => !koKeys.has(k) || !enKeys.has(k))).toEqual([])
  })

  it('states Better Stack Partial only below the degradation threshold (#1552)', () => {
    const threshold = `${BETTERSTACK_DEGRADE_THRESHOLD * 100}%`
    const partials: Array<[string, string]> = [
      ['inline', inline('s2.partial', 'p')],
      ['ko', entry(koBlock, 's2.partial')],
      ['en', entry(enBlock, 's2.partial')],
    ]
    const rule = (gate: string, below: string, kept: string, atOrAbove: string) => new RegExp(
      `${gate}[\\s\\S]*${below}[^<]*${kept}[^<]*<strong>Partial</strong>[\\s\\S]*${atOrAbove}[^<]*<strong>Degraded</strong>[^<]*<strong>Down</strong>`,
    )
    const ko = rule('장애를 보고하면', `${threshold} 미만`, '정상으로 두고', `${threshold} 이상`)
    const en = rule('reports a problem', `Below ${threshold}`, 'stays operational', `${threshold} or more`)
    for (const [where, text] of partials) {
      expect(text, `${where}: Partial below the threshold, Degraded/Down at or above it`).toMatch(where === 'ko' ? ko : en)
    }
  })

  it('links s2.partial to a heading that exists in status-determination.md (#1552)', () => {
    const doc = readFileSync(join(process.cwd(), 'docs', 'reference', 'status-determination.md'), 'utf8')
    const slug = (h: string) => h.trim().toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, '').replace(/ /g, '-')
    const anchors = new Set([...doc.matchAll(/^#{1,6} (.+)$/gm)].map((m) => slug(m[1])))
    for (const [where, text] of [
      ['inline', inline('s2.partial', 'p')],
      ['ko', entry(koBlock, 's2.partial')],
      ['en', entry(enBlock, 's2.partial')],
    ] as const) {
      const anchor = text.match(/status-determination\.md#([^"]+)"/)?.[1]
      expect(anchor, `${where}: s2.partial must deep-link the reference section`).toBeDefined()
      expect(anchors.has(anchor!), `${where}: #${anchor} matches no heading in status-determination.md`).toBe(true)
    }
  })
})
