import { describe, it, expect, vi } from 'vitest'
import { SERVICE_REGIONS, regionStatusOf } from '../regionStatus'
import { API_TIER, getFallbacks, getGroupedFallbacks, getGroupedFallbacksExcludingRegionSwitchable, hasRegionSwitch, shouldShowFallback, hasActiveIncident, SERVICE_CATEGORIES, ALL_SERVICE_IDS, categoryRankOf, sortByCategory, SERVICE_IDS_BY_CATEGORY, outboundReferralUrl, SERVICE_SITE_URL, EXCLUDE_FALLBACK, isSpecializedSubTier, CAPABILITY_TIER, COMPONENT_CAPABILITY, CAPABILITY_PROVIDERS } from '../constants'

// #646 — the Overview renders one section per SERVICE_CATEGORIES bucket (llm/agents/voice/inference/
// video/apps, #658). Its render has a defensive "other" catch-all for any service no bucket claims,
// but that path should stay empty: the six buckets must PARTITION ALL_SERVICE_IDS exactly. This pins
// the real failure mode (a new service added to ALL_SERVICE_IDS but forgotten in SERVICE_CATEGORIES →
// it falls into "other") at the source, so it surfaces in unit tests rather than as a stray "Services"
// section in the UI.
describe('outboundReferralUrl (#842 SPA wedge)', () => {
  it('appends a disclosed ref param to a curated URL', () => {
    expect(outboundReferralUrl('gemini')).toBe('https://ai.google.dev?ref=ai-watch.dev')
    expect(outboundReferralUrl('elevenlabs')).toBe('https://elevenlabs.io?ref=ai-watch.dev')
  })
  it('returns null for an uncurated / unknown id (graceful)', () => {
    expect(outboundReferralUrl('bedrock')).toBeNull() // EXCLUDE_FALLBACK, intentionally absent
    expect(outboundReferralUrl('zzz')).toBeNull()
  })
  it('every curated URL is https + no EXCLUDE_FALLBACK service has one', () => {
    for (const u of Object.values(SERVICE_SITE_URL)) expect(u.startsWith('https://')).toBe(true)
    for (const id of EXCLUDE_FALLBACK) expect(SERVICE_SITE_URL[id]).toBeUndefined()
  })
})

describe('SERVICE_CATEGORIES partitions ALL_SERVICE_IDS (#646 Overview sections)', () => {
  const SECTION_KEYS = ['llm', 'agents', 'voice', 'inference', 'search', 'observability', 'video', 'image', 'builders', 'apps'] // #658/#601/#756 — + voice + observability + video + image, dev-audience order
  const sectionIds = SECTION_KEYS.flatMap((k) => SERVICE_CATEGORIES[k].ids)

  it("'all' is the meta-bucket with no id list", () => {
    expect(SERVICE_CATEGORIES.all.ids).toBeNull()
  })

  it('the section buckets are disjoint (no service in two categories)', () => {
    expect(sectionIds.length).toBe(new Set(sectionIds).size)
  })

  it('the section buckets cover every service in ALL_SERVICE_IDS (no leftover, no extra)', () => {
    expect([...sectionIds].sort()).toEqual([...ALL_SERVICE_IDS].sort())
  })
})

describe('SERVICE_IDS_BY_CATEGORY (Settings lists follow the category order)', () => {
  it('is the category buckets flattened in section order', () => {
    const expected = ['llm', 'agents', 'voice', 'inference', 'search', 'observability', 'video', 'image', 'builders', 'apps']
      .flatMap((key) => SERVICE_CATEGORIES[key].ids)
    expect(SERVICE_IDS_BY_CATEGORY).toEqual(expected)
  })
})

// #676 — the sidebar service list sorts by categoryRankOf so it mirrors the filter chips + Overview
// sections (LLM → Agents → Voice → Inference → Video → Apps; Agents before Apps, Apps last).
describe('categoryRankOf (#676 sidebar/list category order)', () => {
  const SECTION_KEYS = ['llm', 'agents', 'voice', 'inference', 'search', 'observability', 'video', 'image', 'builders', 'apps']

  it('ranks each bucket by its #658/#601/#756 canonical position (llm=0 … apps=9)', () => {
    SECTION_KEYS.forEach((key, rank) => {
      for (const id of SERVICE_CATEGORIES[key].ids) {
        expect(categoryRankOf(id), `${id} (${key})`).toBe(rank)
      }
    })
  })

  it('orders Agents before Apps, and Apps last (the #676 fix)', () => {
    expect(categoryRankOf('claudecode')).toBeLessThan(categoryRankOf('claudeai')) // agent < app
    const appRank = categoryRankOf('chatgpt')
    for (const id of ALL_SERVICE_IDS) {
      if (!SERVICE_CATEGORIES.apps.ids.includes(id)) {
        expect(categoryRankOf(id), `${id} must rank before apps`).toBeLessThan(appRank)
      }
    }
  })

  it('sorting ALL_SERVICE_IDS by rank yields a stable LLM→Agents→Voice→Inference→Video→Apps grouping', () => {
    const sorted = [...ALL_SERVICE_IDS].sort((a, b) => categoryRankOf(a) - categoryRankOf(b))
    const ranks = sorted.map(categoryRankOf)
    expect(ranks).toEqual([...ranks].sort((a, b) => a - b)) // non-decreasing → buckets contiguous + ordered
  })

  it('returns Infinity for an unknown id (sorts last, never throws)', () => {
    expect(categoryRankOf('not-a-service')).toBe(Infinity)
  })
})

describe('sortByCategory (Incidents service filter follows the category order)', () => {
  const svc = (id) => ({ id, name: id })

  it('puts a worker-order list (api → app → agent → builder) into category order', () => {
    const workerOrder = ['claude', 'chatgpt', 'claudecode', 'lovable', 'elevenlabs', 'stability'].map(svc)
    expect(sortByCategory(workerOrder).map((s) => s.id)).toEqual(['claude', 'claudecode', 'elevenlabs', 'stability', 'lovable', 'chatgpt'])
  })

  it('keeps the input order inside a category, and leaves the input untouched', () => {
    const input = ['openai', 'claude', 'gemini'].map(svc)
    expect(sortByCategory(input).map((s) => s.id)).toEqual(['openai', 'claude', 'gemini'])
    expect(input.map((s) => s.id)).toEqual(['openai', 'claude', 'gemini'])
  })

  it('sends unknown ids to the end without disturbing the rest', () => {
    const out = sortByCategory(['mystery', 'chatgpt', 'claude', 'other'].map(svc)).map((s) => s.id)
    expect(out).toEqual(['claude', 'chatgpt', 'mystery', 'other'])
  })
})

describe('getGroupedFallbacks (#445 multi-category incident alternatives)', () => {
  // Real service IDs so tierFor/tierLabelFor resolve without warnings.
  const op = (id, category, provider, aiwatchScore) => ({ id, category, provider, aiwatchScore, status: 'operational' })
  // Affected: an Anthropic incident spanning LLM API + coding agent + AI app, all one provider.
  const affected = [
    { ...op('claude', 'api', 'Anthropic', 80), status: 'down' },
    { ...op('claudecode', 'agent', 'Anthropic', 80), status: 'down' },
    { ...op('claudeai', 'app', 'Anthropic', 80), status: 'down' },
  ]
  const candidates = [
    op('groq', 'api', 'Groq', 90),
    op('fireworks', 'api', 'Fireworks', 88),
    op('codex', 'agent', 'OpenAI', 86),
    op('chatgpt', 'app', 'OpenAI', 84),
  ]
  const all = [...affected, ...candidates]

  it('returns one group per affected category — not just the first service category', () => {
    const groups = getGroupedFallbacks(affected, all)
    const cats = groups.map(g => g.category).sort()
    expect(cats).toEqual(['agent', 'api', 'app'])
    // Each group recommends candidates from its own category only.
    const byCat = Object.fromEntries(groups.map(g => [g.category, g.items.map(i => i.id)]))
    expect(byCat.api).toEqual(['groq'])        // tier-2 host, top score in category
    expect(byCat.agent).toEqual(['codex'])
    expect(byCat.app).toEqual(['chatgpt'])
  })

  it('caps each group to 1 item when multiple categories are affected, 2 when single', () => {
    const multi = getGroupedFallbacks(affected, all)
    expect(multi.every(g => g.items.length === 1)).toBe(true)

    const single = getGroupedFallbacks([affected[0]], all)  // only Claude API affected
    expect(single).toHaveLength(1)
    expect(single[0].items.map(i => i.id)).toEqual(['groq', 'fireworks'])  // up to 2
  })

  it('#554 — KEEPS an operational same-provider candidate (parity with worker; no blanket provider exclusion)', () => {
    // OpenAI runs both an affected service (chatgpt down) and an operational candidate (codex).
    // The former dashboard-only rule dropped codex for sharing the OpenAI provider; #554 keeps it —
    // codex is itself operational + incident-free, and the worker/is-down surfaces never excluded it.
    const affectedOpenAI = [{ ...op('chatgpt', 'app', 'OpenAI', 80), status: 'down' }, affected[1]]
    const groups = getGroupedFallbacks(affectedOpenAI, all)
    const agentGroup = groups.find(g => g.category === 'agent')
    expect(agentGroup?.items.map(i => i.id) ?? []).toContain('codex')
  })

  it('#554 — ChatGPT gets claude.ai as an app fallback even when Claude Code (Anthropic) is degraded', () => {
    // The reported empty-fallback hole: claude.ai is operational (only Claude Code, a different
    // Anthropic surface, is degraded), but the old blanket provider rule dropped it because Anthropic
    // counted as "affected" → ChatGPT's app group collapsed to zero. #554 recommends it.
    const affected2 = [
      { ...op('chatgpt', 'app', 'OpenAI', 80), status: 'down' },
      { ...op('codex', 'agent', 'OpenAI', 80), status: 'down' },
      { ...op('claudecode', 'agent', 'Anthropic', 80), status: 'degraded' },
    ]
    const pool = [...affected2, op('claudeai', 'app', 'Anthropic', 84)]  // claudeai operational
    const appGroup = getGroupedFallbacks(affected2, pool).find(g => g.category === 'app')
    expect(appGroup?.items.map(i => i.id) ?? []).toContain('claudeai')
  })

  it('does not recommend a non-operational candidate', () => {
    // End-to-end contract: a down candidate (groq) must not surface. (Enforced by
    // getFallbacks' operational filter; the helper's nonOperationalIds set is a
    // redundant guard — this asserts the observable behavior either way.)
    const downGroq = all.map(s => s.id === 'groq' ? { ...s, status: 'down' } : s)
    const groups = getGroupedFallbacks(affected, downGroq)
    const apiGroup = groups.find(g => g.category === 'api')
    expect(apiGroup?.items.map(i => i.id) ?? []).toEqual(['fireworks'])  // groq dropped, next best
  })

  it('subdivides same-category affected services by tier label into separate groups', () => {
    // groq (tier-2 → 'LLM Hosting') and deepgram (tier-4 → 'Voice') are both category 'api'
    // but map to different tier labels, so they must yield TWO groups, not one —
    // exercising the `${category}:${tierLabel}` subdivision + numGroups=2 → perGroup=1.
    const affApi = [
      { ...op('groq', 'api', 'Groq', 70), status: 'down' },
      { ...op('deepgram', 'api', 'Deepgram', 70), status: 'down' },
    ]
    const pool = [...affApi, op('fireworks', 'api', 'Fireworks', 88), op('assemblyai', 'api', 'AssemblyAI', 82)]
    const groups = getGroupedFallbacks(affApi, pool)
    expect(groups.map(g => g.label).sort()).toEqual(['LLM Hosting', 'Voice'])
    expect(groups.every(g => g.items.length === 1)).toBe(true)  // perGroup=1 when numGroups>1
  })

  it('#1186 — perGroup=1: a genuine high-vs-medium tie resolves to high, even when medium scores higher', () => {
    // claude and gemini are BOTH tier 1 (same tier distance from the openai anchor, also tier 1) — a
    // genuine same-tier-distance tie, isolating the confidence tiebreak from tier distance (a candidate
    // on a DIFFERENT tier would already win/lose by distance alone, regardless of confidence).
    const affMulti = [
      { ...op('openai', 'api', 'OpenAI', 80), status: 'degraded', scoreConfidence: 'high' },
      { ...op('claudeai', 'app', 'Anthropic', 60), status: 'down', scoreConfidence: 'high' },
    ]
    const poolMulti = [
      ...affMulti,
      { ...op('claude', 'api', 'Anthropic', 70), scoreConfidence: 'high' },
      { ...op('gemini', 'api', 'Google', 95), scoreConfidence: 'medium' }, // higher raw score
      { ...op('chatgpt', 'app', 'OpenAI', 85), scoreConfidence: 'high' },
    ]
    // Multi-category (api + app) → perGroup collapses to 1.
    const groups = getGroupedFallbacks(affMulti, poolMulti)
    const byCat = Object.fromEntries(groups.map(g => [g.category, g.items.map(i => i.id)]))
    // gemini (medium, 95) would win on raw Score alone — the tiebreak must still pick claude (high, 70).
    expect(byCat.api).toEqual(['claude'])
    expect(byCat.app).toEqual(['chatgpt'])
  })

  it('an excluded service with a substitute list is answered from it, on every SPA gate', () => {
    const lyceum = { ...op('lyceum', 'api', 'Lyceum', 90), status: 'down' }
    const services = [lyceum, op('groq', 'api', 'Groq', 95), op('together', 'api', 'Together AI', 80), op('fireworks', 'api', 'Fireworks AI', 70)]
    expect(getFallbacks(lyceum, services).map(f => f.id)).toEqual(['together', 'fireworks'])
    expect(getGroupedFallbacks([lyceum], services).map(g => g.items.map(i => i.id))).toEqual([['together', 'fireworks']])
    expect(shouldShowFallback([lyceum], false)).toBe(true)
  })

  it('returns [] when every affected service is in EXCLUDE_FALLBACK', () => {
    const excluded = [
      { ...op('bedrock', 'api', 'AWS', 90), status: 'down' },
      { ...op('grokbot', 'app', 'SpaceXSI', 90), status: 'down' },
    ]
    expect(getGroupedFallbacks(excluded, all)).toEqual([])
  })

  it('returns [] for an empty affected list', () => {
    expect(getGroupedFallbacks([], all)).toEqual([])
  })

  it('preserves affected-service order in the returned groups', () => {
    // affected = [claude (api), claudecode (agent), claudeai (app)] — groups emit in that order.
    const groups = getGroupedFallbacks(affected, all)
    expect(groups.map(g => g.category)).toEqual(['api', 'agent', 'app'])
  })

  it('attaches a non-empty label to each group', () => {
    const groups = getGroupedFallbacks(affected, all)
    expect(groups.every(g => typeof g.label === 'string' && g.label.length > 0)).toBe(true)
  })

  it('returns [] for invalid inputs', () => {
    expect(getGroupedFallbacks(null, all)).toEqual([])
    expect(getGroupedFallbacks(affected, null)).toEqual([])
  })
})

describe('#1725 — frontend: a source that requires a capability admits only that capability\'s providers', () => {
  const svc = (id, name, status = 'operational', aiwatchScore = 90, extra = {}) =>
    ({ id, name, category: 'api', status, aiwatchScore, incidents: [], ...extra })
  const board = [
    svc('perplexity', 'Perplexity', 'down', 80),
    svc('cohere', 'Cohere API', 'operational', 89),
    svc('groq', 'GroqCloud', 'operational', 84),
    svc('claude', 'Claude API', 'operational', 70),
    svc('openai', 'OpenAI API', 'operational', 80),
  ]

  it('Perplexity down → search providers only, never a higher-scoring general LLM peer', () => {
    expect(getFallbacks(board[0], board).map((f) => f.name)).toEqual(['OpenAI API', 'Claude API'])
  })

  it('no operational search provider → no recommendation', () => {
    const services = board.map((s) => (s.id === 'claude' || s.id === 'openai' ? { ...s, status: 'down' } : s))
    expect(getFallbacks(services[0], services)).toEqual([])
  })

  it('a ROUTED Perplexity outage draws from the routed tier, not the search list', () => {
    const perplexity = svc('perplexity', 'Perplexity', 'degraded', 80, {
      components: [{ name: 'Chat Completions', status: 'operational' }, { name: 'Embeddings API', status: 'degraded' }],
    })
    const services = [perplexity, svc('voyageai', 'Voyage AI', 'operational', 88), svc('claude', 'Claude API')]
    expect(getFallbacks(perplexity, services).map((f) => f.name)).toEqual(['Voyage AI'])
    expect(getGroupedFallbacks([perplexity], services).map((g) => g.label)).toEqual(['Embeddings'])
  })

  it('grouped: Perplexity and Cohere down together show OpenAI API once, under both labels, whichever is listed first (#1987)', () => {
    // Cohere's substitute list and the search providers are the same five ids, so both groups show the same item.
    const services = board.map((s) => (s.id === 'cohere' ? { ...s, status: 'down' } : s))
    const [perplexity, cohere] = [services[0], services[1]]
    const byLabel = (groups) => Object.fromEntries(groups.map((g) => [g.label, g.items.map((f) => f.name)]))
    const forward = byLabel(getGroupedFallbacks([perplexity, cohere], services))
    expect(forward).toEqual({ 'LLM + LLM (web search)': ['OpenAI API'] })
    expect(byLabel(getGroupedFallbacks([cohere, perplexity], services))).toEqual(forward)
  })
})

describe('#1062 facet A — frontend getFallbacks Voice STT/TTS capability gate', () => {
  // Pins the frontend WIRING (constants.js getFallbacks calls sharesCapability), not just the pure fn —
  // deleting the `&& sharesCapability(...)` filter clause
  // must fail here (feedback_mutation_test_both_directions: 순수fn 초록 ≠ 배선 초록).
  const v = (id, name, status, aiwatchScore) => ({ id, category: 'api', name, status, aiwatchScore, incidents: [] })

  it('ElevenLabs (TTS) recommends only Deepgram (STT+TTS), NOT AssemblyAI (STT)', () => {
    const services = [
      v('elevenlabs', 'ElevenLabs', 'degraded', 80),
      v('assemblyai', 'AssemblyAI', 'operational', 90), // higher Score, but STT-only → filtered
      v('deepgram', 'Deepgram', 'operational', 85),
    ]
    // Without the gate this returns [assemblyai(90), deepgram(85)] (top-2 by Score); with it, only deepgram.
    expect(getFallbacks(services[0], services).map(f => f.id)).toEqual(['deepgram'])
  })

  it('AssemblyAI (STT) recommends only Deepgram, NOT ElevenLabs (TTS)', () => {
    const services = [
      v('assemblyai', 'AssemblyAI', 'degraded', 90),
      v('elevenlabs', 'ElevenLabs', 'operational', 80),
      v('deepgram', 'Deepgram', 'operational', 85),
    ]
    expect(getFallbacks(services[0], services).map(f => f.id)).toEqual(['deepgram'])
  })

  it('suppresses (empty) when the only capability-sharing sibling is itself down', () => {
    // ElevenLabs (TTS) down + Deepgram (the only TTS sibling) down → AssemblyAI (STT) must NOT be offered.
    // Without the gate this would surface AssemblyAI — the exact wrong-capability recommendation #1062 kills.
    const services = [
      v('elevenlabs', 'ElevenLabs', 'down', 80),
      v('deepgram', 'Deepgram', 'down', 85),
      v('assemblyai', 'AssemblyAI', 'operational', 90),
    ]
    expect(getFallbacks(services[0], services)).toEqual([])
  })

  it('Speechmatics (STT, #1973) recommends the STT siblings, not ElevenLabs (TTS)', () => {
    const services = [
      v('speechmatics', 'Speechmatics', 'down', 60),
      v('elevenlabs', 'ElevenLabs', 'operational', 99),
      v('assemblyai', 'AssemblyAI', 'operational', 90),
      v('deepgram', 'Deepgram', 'operational', 85),
    ]
    expect(getFallbacks(services[0], services).map(f => f.id).sort()).toEqual(['assemblyai', 'deepgram'])
  })
})

// #1186 — the frontend getFallbacks through worker/src/fallback.ts's proportional-interleave fix: a
// medium score (no official uptime, #713 rescale) is not on the same scale as a high one, but
// "confidence always wins" would structurally exclude medium whenever 2+ high peers exist, a plain "0
// on mismatch" comparator breaks Array.sort's transitivity requirement with 3+ candidates, and a naive
// 1-per-tier-per-round merge over-corrects (gives a size-1 medium tier the same guaranteed slot as a
// size-9 high tier, and gives 'low'/withheld-score its own slot too — see the low-confidence test below).
describe('#1186 — frontend getFallbacks does not rank across confidence tiers by raw Score', () => {
  const v = (id, name, aiwatchScore, scoreConfidence) =>
    ({ id, category: 'api', name, status: 'operational', aiwatchScore, scoreConfidence, incidents: [] })

  it('does not let a higher medium-confidence score outrank a lower high-confidence one (order preserved)', () => {
    const services = [
      v('claude', 'Claude API', 85, 'high'),
      v('gemini', 'Gemini API', 92, 'medium'),
    ]
    expect(getFallbacks({ id: 'openai', category: 'api' }, services).map(f => f.name)).toEqual(['Claude API', 'Gemini API'])
  })

  it('still sorts by Score within the SAME confidence tier', () => {
    const services = [
      v('claude', 'Claude API', 70, 'high'),
      v('gemini', 'Gemini API', 92, 'high'),
    ]
    expect(getFallbacks({ id: 'openai', category: 'api' }, services).map(f => f.name)).toEqual(['Gemini API', 'Claude API'])
  })

  it('a lone medium candidate gets a fair shot alongside 1-2 high peers (comparable pool sizes)', () => {
    const services = [
      v('openai', 'OpenAI API', 95, 'high'),
      v('gemini', 'Gemini API', 90, 'high'),
      v('mistral', 'Mistral API', 60, 'medium'),
    ]
    expect(getFallbacks({ id: 'claude', category: 'api' }, services).map(f => f.name)).toEqual(['OpenAI API', 'Mistral API'])
  })

  it('a lone medium candidate is NOT guaranteed a slot once high outnumbers it 3-to-1 or more', () => {
    const services = [
      v('openai', 'OpenAI API', 95, 'high'),
      v('gemini', 'Gemini API', 90, 'high'),
      v('xai', 'SpaceXSI API', 85, 'high'),
      v('mistral', 'Mistral API', 60, 'medium'),
    ]
    expect(getFallbacks({ id: 'claude', category: 'api' }, services).map(f => f.name)).toEqual(['OpenAI API', 'Gemini API'])
  })

  it('#402/#1027 guard restored: a low-confidence (score-withheld) candidate never displaces a real-scored peer', () => {
    const services = [
      v('openai', 'OpenAI API', 95, 'high'),
      v('gemini', 'Gemini API', 90, 'high'),
      v('xai', 'SpaceXSI API', null, 'low'),
    ]
    expect(getFallbacks({ id: 'claude', category: 'api' }, services).map(f => f.name)).toEqual(['OpenAI API', 'Gemini API'])
  })

  it('a candidate with an unrecognized scoreConfidence value sinks below high/medium, never vanishes', () => {
    // A regression in the proportional-interleave rewrite: only ['low', '__none__'] were appended after
    // the interleave, so any OTHER scoreConfidence value (a legacy/future value) was bucketed but never
    // pushed to the result — silently dropped instead of sunk.
    const services = [
      v('openai', 'OpenAI API', 95, 'high'),
      v('gemini', 'Gemini API', 90, 'high'),
      v('xai', 'SpaceXSI API', 99, 'insufficient'), // would win #1 on raw Score alone
    ]
    expect(getFallbacks({ id: 'claude', category: 'api' }, services).map(f => f.name)).toEqual(['OpenAI API', 'Gemini API'])
  })

  it('an unrecognized-confidence candidate DOES surface when nothing better exists (sink, not exclusion)', () => {
    const services = [v('xai', 'SpaceXSI API', 99, 'insufficient')]
    expect(getFallbacks({ id: 'claude', category: 'api' }, services).map(f => f.name)).toEqual(['SpaceXSI API'])
  })
})

// #1682 — shapes read from live /api/status/cached on 2026-10-12 (see the worker mirror's tests).
describe('#1748 — frontend: open-model hosts are split from the model-vendor APIs', () => {
  const svc = (id, name, aiwatchScore) => ({ id, category: 'api', name, status: 'operational', aiwatchScore, scoreConfidence: 'high' })

  it('a host outage recommends other hosts even when vendors score higher', () => {
    const services = [svc('cohere', 'Cohere API', 95), svc('kimi', 'Kimi API', 95), svc('fireworks', 'Fireworks AI', 80), svc('cerebras', 'Cerebras Inference', 84)]
    expect(getFallbacks({ id: 'together', category: 'api' }, services).map(f => f.name)).toEqual(['Cerebras Inference', 'Fireworks AI'])
  })

  it('vendors sit between tier 1 and the hosts: a tier-1 source with no tier-1 peer gets a vendor before a higher-scored host', () => {
    expect(getFallbacks({ id: 'claude', category: 'api' }, [svc('groq', 'GroqCloud', 99), svc('deepseek', 'DeepSeek API', 50)]).map(f => f.name)).toEqual(['DeepSeek API', 'GroqCloud'])
  })

  it('a non-specialized source never draws a specialized sub-tier candidate', () => {
    const services = [svc('fishaudio', 'Fish Audio', 99), svc('fireworks', 'Fireworks AI', 50)]
    expect(getFallbacks({ id: 'groq', category: 'api' }, services).map(f => f.name)).toEqual(['Fireworks AI'])
    expect(getFallbacks({ id: 'groq', category: 'api' }, [svc('fishaudio', 'Fish Audio', 99)])).toEqual([])
  })
})

describe('#1682 — frontend: a Score backed by no incident and no probe does not take a fallback slot over candidates with evidence', () => {
  const evidence = (incidents30d, responsivenessStatus) => ({ scoreMetrics: { incidents30d }, scoreBreakdown: { responsivenessStatus } })
  const agent = (id, name, aiwatchScore, over = {}) =>
    ({ id, category: 'agent', name, status: 'operational', aiwatchScore, scoreConfidence: 'high', incidents: [], ...evidence(4, 'unsupported'), ...over })
  const source = { id: 'claudecode', category: 'agent' }
  const peers = [agent('copilot', 'GitHub Copilot', 85), agent('junie', 'Junie', 96, evidence(1, 'unsupported'))]
  const silent = () => agent('windsurf', 'Windsurf (Devin Desktop)', 100, evidence(0, 'unsupported'))

  it('Claude Code affected → [Junie 96, GitHub Copilot 85], not Windsurf 100', () => {
    expect(getFallbacks(source, [silent(), ...peers]).map(f => f.name)).toEqual(['Junie', 'GitHub Copilot'])
  })

  it('is still recommended when it is the only candidate', () => {
    expect(getFallbacks(source, [silent()]).map(f => f.name)).toEqual(['Windsurf (Devin Desktop)'])
  })

  it('zero incidents WITH a probe behind the Score keeps its Score rank', () => {
    const probed = agent('windsurf', 'Windsurf (Devin Desktop)', 100, evidence(0, 'available'))
    expect(getFallbacks(source, [probed, ...peers]).map(f => f.name)).toEqual(['Windsurf (Devin Desktop)', 'Junie'])
  })

  it('Codex on a quiet feed keeps its rank: the Score counts incidents the feed no longer lists', () => {
    const quiet = agent('codex', 'Codex', 90, { incidents: [], latency: null, ...evidence(3, 'available') })
    expect(getFallbacks(source, [quiet, ...peers]).map(f => f.name)).toEqual(['Junie', 'Codex'])
  })

  it('absent score evidence means unknown, never uncorroborated', () => {
    const bare = { id: 'windsurf', category: 'agent', name: 'Windsurf (Devin Desktop)', status: 'operational', aiwatchScore: 100, scoreConfidence: 'high' }
    expect(getFallbacks(source, [bare, ...peers]).map(f => f.name)).toEqual(['Windsurf (Devin Desktop)', 'Junie'])
  })
})

describe('#1062 facet B — frontend capability routing on a secondary-component outage', () => {
  // Pins the frontend WIRING: getFallbacks/getGroupedFallbacks must call routingTier/effectiveTierFor.
  const op2 = (id, name, score) => ({ id, category: 'api', name, status: 'operational', aiwatchScore: score, incidents: [] })
  const openai = (comps) => ({ id: 'openai', category: 'api', name: 'OpenAI API', status: 'down', aiwatchScore: 72, incidents: [], components: comps })
  const pool = [
    op2('claude', 'Claude API', 95), op2('gemini', 'Gemini API', 90),
    op2('stability', 'Stability AI', 70), op2('bfl', 'Black Forest Labs (FLUX)', 65),
    op2('runway', 'Runway', 60), op2('luma', 'Luma (Dream Machine)', 55),
  ]

  it('OpenAI Images-only outage → Image tier (Stability/FLUX), NOT LLM peers', () => {
    const src = openai([{ name: 'Chat Completions', status: 'operational' }, { name: 'Images', status: 'down' }])
    const ids = getFallbacks(src, [src, ...pool]).map(f => f.id)
    expect(ids).toEqual(['stability', 'bfl'])
    expect(ids).not.toContain('claude')
  })

  it('OpenAI Realtime-only outage → suppressed (empty), not an LLM peer', () => {
    const src = openai([{ name: 'Chat Completions', status: 'operational' }, { name: 'Realtime', status: 'down' }])
    expect(getFallbacks(src, [src, ...pool])).toEqual([])
  })

  it('OpenAI whole-API outage (primary degraded) → LLM peers (default, unchanged)', () => {
    const src = openai([{ name: 'Chat Completions', status: 'down' }, { name: 'Images', status: 'down' }])
    expect(getFallbacks(src, [src, ...pool]).map(f => f.id)).toEqual(['claude', 'gemini'])
  })

  it('≥2 distinct secondary caps degraded → default LLM peers (ambiguous, no reroute)', () => {
    const src = openai([{ name: 'Images', status: 'down' }, { name: 'Audio', status: 'down' }])
    expect(getFallbacks(src, [src, ...pool]).map(f => f.id)).toEqual(['claude', 'gemini'])
  })

  it('no components[] → default LLM peers (Mistral-style, unaffected)', () => {
    const src = { id: 'openai', category: 'api', name: 'OpenAI API', status: 'down', aiwatchScore: 72, incidents: [] }
    expect(getFallbacks(src, [src, ...pool]).map(f => f.id)).toEqual(['claude', 'gemini'])
  })

  it('getGroupedFallbacks labels a routed OpenAI-Images outage by CAPABILITY ("Image generation") + tags capability', () => {
    const src = openai([{ name: 'Chat Completions', status: 'operational' }, { name: 'Images', status: 'down' }])
    const groups = getGroupedFallbacks([src], [src, ...pool])
    expect(groups).toHaveLength(1)
    expect(groups[0].label).toBe('Image generation') // #1062 facet B — self-describing, not bare "Image"
    expect(groups[0].capability).toBe('image')
    expect(groups[0].items.map(i => i.id)).toEqual(['stability', 'bfl'])
  })

  it('a suppressed anchor does not steal a later LLM sibling\'s group (both orderings)', () => {
    // openai Realtime-only → suppressed; effectiveTierFor falls back to its LLM tier (key api:LLM). It
    // must NOT reserve that key — mistral (LLM, down) must still get its group either way.
    const suppressed = openai([{ name: 'Chat Completions', status: 'operational' }, { name: 'Realtime', status: 'down' }])
    const mistral = { id: 'mistral', category: 'api', name: 'Mistral API', status: 'down', aiwatchScore: 76, incidents: [] }
    for (const order of [[suppressed, mistral], [mistral, suppressed]]) {
      const groups = getGroupedFallbacks(order, [...order, ...pool])
      expect(groups).toHaveLength(1)
      expect(groups[0].label).toBe('LLM')
      expect(groups[0].items.map(i => i.id)).toContain('claude')
    }
  })

  it('routed Image outage + LLM outage → two groups (perGroup=1)', () => {
    const images = openai([{ name: 'Chat Completions', status: 'operational' }, { name: 'Images', status: 'down' }])
    const mistral = { id: 'mistral', category: 'api', name: 'Mistral API', status: 'down', aiwatchScore: 76, incidents: [] }
    const groups = getGroupedFallbacks([images, mistral], [images, mistral, ...pool])
    expect(groups.map(g => g.label).sort()).toEqual(['Image generation', 'LLM'])
    expect(groups.every(g => g.items.length === 1)).toBe(true)
  })

  it('#1129 — a tagged + untagged routed Voice anchor split into two groups, order-independent', () => {
    // Frontend mirror of worker fallback.test.ts #1129: the group key encodes the anchor's own
    // capabilityTagsOf tag, so a TAGGED ElevenLabs (tts) anchor and an UNTAGGED OpenAI-'Audio' anchor
    // render two honest groups instead of one whose contents array order decided — the tagged anchor can
    // no longer be answered with AssemblyAI (stt).
    const oa = { id: 'openai', category: 'api', name: 'OpenAI API', status: 'degraded', aiwatchScore: 99, incidents: [], components: [{ name: 'Chat Completions', status: 'operational' }, { name: 'Audio', status: 'degraded' }] }
    const el = { id: 'elevenlabs', category: 'api', name: 'ElevenLabs', status: 'degraded', aiwatchScore: 80, incidents: [], components: [{ name: 'Text to Speech', status: 'degraded' }, { name: 'ElevenCreative', status: 'operational' }] }
    const services = [oa, el, op2('assemblyai', 'AssemblyAI', 80), op2('deepgram', 'Deepgram', 75)]
    for (const order of [[oa, el], [el, oa]]) {
      const groups = getGroupedFallbacks(order, services)
      expect(groups).toHaveLength(2)
      // Keyed by label (order-independent): the untagged OpenAI group keeps the general 'Audio / speech'
      // label, the tagged ElevenLabs group is labelled by its sub-tag 'Text to speech' (#1129) so the two
      // split groups don't render as duplicate labels — and ElevenLabs is answered only with Deepgram.
      const byLabel = Object.fromEntries(groups.map(g => [g.label, g.items.map(i => i.id)]))
      expect(byLabel['Audio / speech']).toEqual(['assemblyai'])
      expect(byLabel['Text to speech']).toEqual(['deepgram'])
    }
  })
})

describe('#1062 facet C — frontend: a dedicated capability service also recommends the multimodal provider', () => {
  const v = (id, name, status, score) => ({ id, category: 'api', name, status, aiwatchScore: score, incidents: [] })

  it('Stability (image) down → FLUX sibling first, then OpenAI (DALL·E); not Claude', () => {
    const services = [
      v('stability', 'Stability AI', 'down', 88),
      v('bfl', 'Black Forest Labs (FLUX)', 'operational', 84),
      v('openai', 'OpenAI API', 'operational', 99),
      v('claude', 'Claude API', 'operational', 95),
    ]
    expect(getFallbacks(services[0], services).map(f => f.id)).toEqual(['bfl', 'openai'])
  })

  it('Stability AND FLUX both down → OpenAI is offered (mutation: dropping the facet-C clause would return [])', () => {
    const services = [
      v('stability', 'Stability AI', 'down', 88),
      v('bfl', 'Black Forest Labs (FLUX)', 'down', 84),
      v('openai', 'OpenAI API', 'operational', 99),
    ]
    expect(getFallbacks(services[0], services).map(f => f.id)).toEqual(['openai'])
  })

  it('a degraded OpenAI is NOT offered (overall status reflects its down component)', () => {
    const services = [
      v('stability', 'Stability AI', 'down', 88),
      v('bfl', 'Black Forest Labs (FLUX)', 'operational', 84),
      v('openai', 'OpenAI API', 'degraded', 99),
    ]
    expect(getFallbacks(services[0], services).map(f => f.id)).toEqual(['bfl'])
  })
})

describe('hasActiveIncident / getFallbacks active-incident exclusion (#550)', () => {
  const op = (id, category, aiwatchScore, extra = {}) => ({ id, category, aiwatchScore, status: 'operational', incidents: [], ...extra })
  const inc = (status) => ({ id: `${status}-inc`, status })

  it('hasActiveIncident is true for any unresolved incident, false otherwise', () => {
    expect(hasActiveIncident({ incidents: [inc('investigating')] })).toBe(true)
    expect(hasActiveIncident({ incidents: [inc('identified')] })).toBe(true)
    expect(hasActiveIncident({ incidents: [inc('monitoring')] })).toBe(true)
    expect(hasActiveIncident({ incidents: [inc('resolved')] })).toBe(false)
    expect(hasActiveIncident({ incidents: [] })).toBe(false)
    expect(hasActiveIncident({})).toBe(false)
  })

  it('#1384 — an unresolved retainedBridge incident does not exclude an operational candidate (#1191)', () => {
    const source = { id: 'claudecode', category: 'agent', status: 'degraded', incidents: [inc('investigating')] }
    const bridged = op('windsurf', 'agent', 92, { incidents: [{ ...inc('investigating'), retainedBridge: true }] })
    expect(hasActiveIncident(bridged)).toBe(false)
    expect(getFallbacks(source, [source, bridged]).map(f => f.id)).toEqual(['windsurf'])
  })

  it('excludes an operational candidate that has an unresolved incident', () => {
    // The screenshot case: Claude Code degraded; Codex is operational but "investigating" an incident.
    const source = { id: 'claudecode', category: 'agent', status: 'degraded', incidents: [inc('investigating')] }
    const codexInvestigating = op('codex', 'agent', 89, { incidents: [inc('investigating')] })
    const windsurf = op('windsurf', 'agent', 92)
    const ids = getFallbacks(source, [source, codexInvestigating, windsurf]).map(f => f.id)
    expect(ids).not.toContain('codex')   // active incident → not a healthy fallback
    expect(ids).toContain('windsurf')
  })

  it('#811 — a non-reliability advisory (Claude model-access suspension) does NOT exclude an operational candidate', () => {
    // The live 2026-06-27 case: Claude Code carries the Anthropic "suspended access to Mythos 5/Fable 5"
    // advisory (operational badge). When another agent (Cursor) is down, Claude Code must stay recommendable.
    const source = { id: 'cursor', category: 'agent', status: 'degraded', incidents: [inc('investigating')] }
    const ADVISORY = "We've suspended access to Claude Mythos 5 and Claude Fable 5"
    const claudecode = op('claudecode', 'agent', 95, { incidents: [{ id: 'adv', status: 'monitoring', title: ADVISORY }] })
    expect(getFallbacks(source, [source, claudecode]).map(f => f.id)).toContain('claudecode') // advisory ignored
    // An OUTAGE-signal title still disqualifies (#550 preserved).
    const claudecodeOutage = op('claudecode', 'agent', 95, { incidents: [{ id: 'o', status: 'monitoring', title: 'Elevated error rates on Claude Code' }] })
    expect(getFallbacks(source, [source, claudecodeOutage]).map(f => f.id)).not.toContain('claudecode')
  })

  it('still recommends a candidate whose only incident is resolved', () => {
    const source = { id: 'claudecode', category: 'agent', status: 'degraded', incidents: [inc('investigating')] }
    const codexResolved = op('codex', 'agent', 89, { incidents: [inc('resolved')] })
    const ids = getFallbacks(source, [source, codexResolved]).map(f => f.id)
    expect(ids).toContain('codex')
  })

  it('#616 — excludes a stale-source candidate (incidentSourceStale, #591) even when operational with a high Score', () => {
    // deepseek is excluded from Score ranking because its incident feed is stale (#591). Operational
    // with an inflated Score and not in EXCLUDE_FALLBACK, so without the guard it would win the slot.
    const source = { id: 'mistral', category: 'api', status: 'degraded', incidents: [] }
    const deepseekStale = op('deepseek', 'api', 95, { incidentSourceStale: true })
    const together = op('together', 'api', 89)
    const ids = getFallbacks(source, [source, deepseekStale, together]).map(f => f.id)
    expect(ids).not.toContain('deepseek') // stale source → not a trusted fallback
    expect(ids).toContain('together')
  })

  it('getGroupedFallbacks drops an operational-but-active-incident candidate', () => {
    const affected = [{ id: 'claudecode', category: 'agent', provider: 'Anthropic', status: 'degraded', incidents: [inc('investigating')] }]
    const pool = [
      ...affected,
      op('codex', 'agent', 89, { provider: 'OpenAI', incidents: [inc('investigating')] }),
      op('windsurf', 'agent', 92, { provider: 'Windsurf' }),
    ]
    const groups = getGroupedFallbacks(affected, pool)
    const agentItems = (groups.find(g => g.category === 'agent')?.items ?? []).map(i => i.id)
    expect(agentItems).not.toContain('codex')
    expect(agentItems).toContain('windsurf')
  })
})

describe('shouldShowFallback (#454 status-based modal gate)', () => {
  it('shows for a degraded service (the needsFallback:false bug case)', () => {
    // Overview shows fallbacks for degraded; the modal must too, regardless of
    // how the AI classified needsFallback.
    expect(shouldShowFallback([{ id: 'cursor', status: 'degraded' }], false)).toBe(true)
  })

  it('shows for a down service', () => {
    expect(shouldShowFallback([{ id: 'chatgpt', status: 'down' }], false)).toBe(true)
  })

  it('shows when at least one service in the group is non-operational', () => {
    expect(shouldShowFallback([
      { id: 'claudeai', status: 'operational' },
      { id: 'chatgpt', status: 'degraded' },
    ], false)).toBe(true)
  })

  it('hides when every service is operational (isolated model issue)', () => {
    expect(shouldShowFallback([{ id: 'elevenlabs', status: 'operational' }], false)).toBe(false)
  })

  it('hides when all analyses are recovered', () => {
    expect(shouldShowFallback([{ id: 'chatgpt', status: 'down' }], true)).toBe(false)
  })

  it('hides when every affected service is excluded from fallback', () => {
    // grokbot is in EXCLUDE_FALLBACK — no meaningful alternative to recommend.
    expect(shouldShowFallback([{ id: 'grokbot', status: 'down' }], false)).toBe(false)
  })

  it('shows when a non-excluded service is affected alongside an excluded one', () => {
    expect(shouldShowFallback([
      { id: 'grokbot', status: 'down' },
      { id: 'chatgpt', status: 'down' },
    ], false)).toBe(true)
  })

  it('returns false for empty or invalid input', () => {
    expect(shouldShowFallback([], false)).toBe(false)
    expect(shouldShowFallback(null, false)).toBe(false)
  })
})

describe('region-switch fallback suppression (#641)', () => {
  // #973 — Pinecone is genuinely switchable, so it carries the positive cases.
  const regionInc = { id: 'pc-r', title: 'errors', status: 'investigating', componentNames: ['AWS us-east-1'] }

  describe('hasRegionSwitch', () => {
    it('is true for a region-specific outage on a region-switchable service', () => {
      expect(hasRegionSwitch({ id: 'pinecone', incidents: [regionInc] })).toBe(true)
    })
    it('is false for a non-region-aware service (no SERVICE_REGIONS entry)', () => {
      expect(hasRegionSwitch({ id: 'mistral', incidents: [{ id: 'm', title: 'errors', status: 'investigating' }] })).toBe(false)
    })
    it('is false for a region-aware service outside REGION_SWITCHABLE (#973)', () => {
      SERVICE_REGIONS['not-switchable'] = [{ key: 'r1', label: 'R1' }, { key: 'r2', label: 'R2' }]
      try {
        const inc = { id: 'ns-r', title: 'errors in r1', status: 'investigating' }
        expect(regionStatusOf({ id: 'not-switchable', incidents: [inc] }).incidentRegions.map((r) => r.key)).toEqual(['r1'])
        expect(hasRegionSwitch({ id: 'not-switchable', incidents: [inc] })).toBe(false)
      } finally {
        delete SERVICE_REGIONS['not-switchable']
      }
    })
    it('is false when there is no ongoing incident (pinecone is not always-show)', () => {
      expect(hasRegionSwitch({ id: 'pinecone', incidents: [] })).toBe(false)
    })
    it('stays true when a global incident coexists (web predicate intentionally omits hasGlobalIncident)', () => {
      // Documents the intentional asymmetry vs the Worker's buildRegionHint (which additionally
      // guards hasGlobalIncident). The web surfaces render the region link + suppress the fallback
      // here; the Worker keeps the fallback. Pinning so the decision doesn't silently drift.
      const globalInc = { id: 'pc-g', title: 'Major outage', status: 'investigating' }
      expect(hasRegionSwitch({ id: 'pinecone', incidents: [regionInc, globalInc] })).toBe(true)
    })
  })

  describe('getGroupedFallbacksExcludingRegionSwitchable', () => {
    const op = (id, category, provider, aiwatchScore) => ({ id, category, provider, aiwatchScore, status: 'operational', incidents: [] })

    it('excludes a region-switchable service but KEEPS a non-region service\'s fallback (per-service)', () => {
      const pinecone = { id: 'pinecone', category: 'api', provider: 'Pinecone', status: 'degraded', incidents: [regionInc] }
      const cursor = { id: 'cursor', category: 'agent', provider: 'Cursor', status: 'degraded', incidents: [] }
      // turbopuffer is pinecone's Tier-8 sibling (#857) — without it pinecone has no api fallback
      // at all, and the contrast assertion below could not tell suppression from absence.
      const services = [pinecone, cursor, op('turbopuffer', 'api', 'turbopuffer', 92), op('claude', 'api', 'Anthropic', 95), op('codex', 'agent', 'OpenAI', 88), op('windsurf', 'agent', 'Windsurf', 85)]

      const cats = getGroupedFallbacksExcludingRegionSwitchable([pinecone, cursor], services).map(g => g.category)
      expect(cats).toContain('agent')     // cursor (no region map) keeps its fallback
      expect(cats).not.toContain('api')   // pinecone (region-switchable) excluded → no api group
      // Contrast: without the exclusion the api group WOULD appear (proves it's the suppression, not absence)
      expect(getGroupedFallbacks([pinecone, cursor], services).map(g => g.category)).toContain('api')
    })

    it('returns [] for a non-array input', () => {
      expect(getGroupedFallbacksExcludingRegionSwitchable(null, [])).toEqual([])
    })
  })
})

describe('#859 specialized sub-tier same-tier cap (SPA getFallbacks)', () => {
  const svc = (id, name, status = 'operational', aiwatchScore = 90) =>
    ({ id, name, category: 'api', status, aiwatchScore })

  it('image (Stability) down → only its image sibling, not an observability service', () => {
    const services = [
      svc('stability', 'Stability AI', 'down'),
      svc('bfl', 'Black Forest Labs (FLUX)', 'operational', 84),
      svc('langfuse', 'Langfuse', 'operational', 99),
    ]
    const result = getFallbacks(services[0], services)
    expect(result.map(r => r.name)).toEqual(['Black Forest Labs (FLUX)'])
  })

  it('LLM (T2) still gets cross-tier fill (unchanged)', () => {
    const services = [
      svc('together', 'Together AI', 'down'),
      svc('claude', 'Claude API', 'operational', 95),
      svc('openrouter', 'OpenRouter', 'operational', 80),
    ]
    const result = getFallbacks(services[0], services)
    expect(result.map(r => r.name)).toEqual(['Claude API', 'OpenRouter'])
  })
})


describe('#1119 — frontend mirror: a ROUTED outage crosses the category boundary, a non-routed one never does', () => {
  // Dashboard parity for the worker rule (worker/src/__tests__/fallback.test.ts). The live case:
  // ChatGPT (app) degraded ONLY on "Image Generation" → the image tier lives in `api`, so the
  // unconditional category filter emptied the pool and the Analyze modal / ActionBanner showed nothing.
  const op = (id, category, name, score) => ({ id, category, name, status: 'operational', aiwatchScore: score, incidents: [] })
  const pool = [
    op('claudeai', 'app', 'claude.ai', 69),
    op('stability', 'api', 'Stability AI', 70),
    op('bfl', 'api', 'Black Forest Labs (FLUX)', 65),
    op('claude', 'api', 'Claude API', 95),
    op('gemini', 'api', 'Gemini API', 90),
    op('cursor', 'agent', 'Cursor', 88),
  ]
  // ChatGPT's component names as its status page published them on 2026-07-22 — deliberately a SUBSET
  // of the ids services.ts configures, because that is what the page served that day. These cases
  // exercise capability routing over whatever names arrive, so the subset never needs to be resynced.
  const CHATGPT_COMPONENTS = ['Conversations', 'Connectors/Apps', 'Search', 'GPTs', 'Image Generation', 'Login', 'Agent', 'Codex in ChatGPT Desktop']
  const chatgpt = (degradedNames) => ({
    id: 'chatgpt', category: 'app', name: 'ChatGPT', status: 'degraded', aiwatchScore: 57, incidents: [],
    components: CHATGPT_COMPONENTS.map(name => ({ name, status: degradedNames.includes(name) ? 'degraded' : 'operational' })),
  })

  it('Image-Generation-only outage reaches the api Image tier, and only that tier', () => {
    const src = chatgpt(['Image Generation'])
    const ids = getFallbacks(src, [src, ...pool]).map(f => f.id)
    expect(ids).toEqual(['stability', 'bfl'])
    expect(ids).not.toContain('claude')   // higher Score, wrong capability
    expect(ids).not.toContain('cursor')
    expect(ids).not.toContain('claudeai')
  })

  it('the routed pool does NOT admit the capability PROVIDER (no "ChatGPT image is down → try OpenAI API")', () => {
    const src = chatgpt(['Image Generation'])
    const withOpenai = [src, ...pool.filter(s => s.id !== 'bfl'), op('openai', 'api', 'OpenAI API', 99)]
    expect(getFallbacks(src, withOpenai).map(f => f.id)).toEqual(['stability'])
  })

  it('facet C still widens for a DEDICATED image source (Stability down → FLUX, then OpenAI)', () => {
    const src = { id: 'stability', category: 'api', name: 'Stability AI', status: 'down', aiwatchScore: 70, incidents: [] }
    const services = [src, op('bfl', 'api', 'Black Forest Labs (FLUX)', 65), op('openai', 'api', 'OpenAI API', 99)]
    expect(getFallbacks(src, services).map(f => f.id)).toEqual(['bfl', 'openai'])
  })

  it('the routed group is labelled by capability (modal + ActionBanner render this)', () => {
    const src = chatgpt(['Image Generation'])
    const groups = getGroupedFallbacks([src], [src, ...pool])
    expect(groups).toHaveLength(1)
    expect(groups[0].label).toBe('Image generation')
    expect(groups[0].capability).toBe('image')
    expect(groups[0].items.map(i => i.id)).toEqual(['stability', 'bfl'])
    // The group still carries the SOURCE's category — it is only a React key component, never displayed.
    expect(groups[0].category).toBe('app')
  })

  it('two sources in DIFFERENT categories routing to the same capability yield ONE group, not two', () => {
    // openai (api) and chatgpt (app) share a status page and route together on one image incident.
    // Keying by `category:tierLabel` produced two groups of identical content — rendered twice in the
    // banner and the modal, and perGroup collapsed 2→1 so FLUX silently disappeared.
    const cg = chatgpt(['Image Generation'])
    const oa = {
      id: 'openai', category: 'api', name: 'OpenAI API', status: 'degraded', aiwatchScore: 99, incidents: [],
      components: [{ name: 'Chat Completions', status: 'operational' }, { name: 'Images', status: 'degraded' }],
    }
    const groups = getGroupedFallbacks([oa, cg], [cg, oa, ...pool])
    expect(groups).toHaveLength(1)
    expect(groups[0].label).toBe('Image generation')
    expect(groups[0].items.map(i => i.id)).toEqual(['stability', 'bfl'])
  })

  it('a routed anchor and a PLAIN outage of the same tier keep SEPARATE pools', () => {
    // Merging them by capability or by specialized tier looks tidier and saves a perGroup slot, but the pools
    // are not the same — facet C admits `openai` for a plain Stability outage while the routed branch
    // excludes it — so a merged group would answer the routed anchor with OpenAI, decided by array
    // order. Both orders asserted so a future "let's merge these" edit fails loudly.
    const cg = chatgpt(['Image Generation'])
    const stabilityDown = { id: 'stability', category: 'api', name: 'Stability AI', status: 'down', aiwatchScore: 70, incidents: [] }
    const services = [cg, stabilityDown, op('bfl', 'api', 'Black Forest Labs (FLUX)', 65), op('openai', 'api', 'OpenAI API', 99), ...pool.filter(s => s.id !== 'stability' && s.id !== 'bfl')]
    for (const order of [[cg, stabilityDown], [stabilityDown, cg]]) {
      const groups = getGroupedFallbacks(order, services)
      // #1987 — both pools put FLUX first, so the cut shows the same item twice: one line, both labels.
      expect(groups).toEqual([expect.objectContaining({ label: 'Image + Image generation', capability: 'image' })])
      expect(groups[0].items.map(i => i.id)).toEqual(['bfl'])
    }
    expect(getFallbacks(stabilityDown, services).map(f => f.id)).toContain('openai')
    expect(getFallbacks(cg, services).map(f => f.id)).not.toContain('openai')
  })

  it('#1987 — the 2026-11-12 banner: routed OpenAI Images + plain Image outages show Stability AI once, not under two labels', () => {
    const oa = {
      id: 'openai', category: 'api', name: 'OpenAI API', status: 'degraded', aiwatchScore: 75, incidents: [],
      components: [{ name: 'Chat Completions', status: 'operational' }, { name: 'Images', status: 'degraded' }],
    }
    const replicate = { id: 'replicate', category: 'api', name: 'Replicate', status: 'degraded', aiwatchScore: 60, incidents: [] }
    const bflDown = { id: 'bfl', category: 'api', name: 'Black Forest Labs (FLUX)', status: 'degraded', aiwatchScore: 65, incidents: [] }
    const services = [oa, replicate, bflDown, ...pool.filter(s => s.id !== 'bfl')]
    const groups = getGroupedFallbacks([oa, replicate, bflDown], services)
    const shown = groups.flatMap(g => g.items.map(i => i.id))
    expect(shown.filter(id => id === 'stability')).toHaveLength(1)
    expect(new Set(shown).size).toBe(shown.length)
    expect(groups.find(g => g.items.some(i => i.id === 'stability')).label).toBe('Image + Image generation')
  })

  it('#1987 — groups whose shown items DIFFER are both kept', () => {
    const cg = chatgpt(['Image Generation'])
    const llmDown = { id: 'claude', category: 'api', name: 'Claude API', status: 'down', aiwatchScore: 95, incidents: [] }
    const groups = getGroupedFallbacks([cg, llmDown], [cg, llmDown, ...pool.filter(s => s.id !== 'claude')])
    expect(groups).toHaveLength(2)
    expect(groups.every(g => g.items.length === 1)).toBe(true)
  })

  it('an AGENT-category source routes too — documented as intended, not an oversight', () => {
    // Mirror of the worker test: unreachable today (no agent publishes a non-llm component name), but
    // the rule permits it and the code comment says so — pin the stated intent.
    const cursor = {
      id: 'cursor', category: 'agent', name: 'Cursor', status: 'degraded', aiwatchScore: 88, incidents: [],
      components: [{ name: 'Cursor IDE', status: 'operational' }, { name: 'Audio', status: 'degraded' }],
    }
    const voice = [op('elevenlabs', 'api', 'ElevenLabs', 80), op('deepgram', 'api', 'Deepgram', 75)]
    expect(getFallbacks(cursor, [cursor, ...voice, ...pool]).map(f => f.id)).toEqual(['elevenlabs', 'deepgram'])
  })

  it('an EXCLUDE_FALLBACK service is never a candidate, and a routed pool does not fire tierFor\'s warn for one', () => {
    // Two things in one shape, both tied to the guard ORDERING: the id-only guards must run before any
    // tier lookup. EXCLUDE_FALLBACK members are deliberately absent from API_TIER, so a tier lookup
    // that sees them turns `tierFor`'s warn-once — the #402/#403 "someone forgot a tier entry"
    // breadcrumb — into standing false alarms. The membership half is behavioural; the warn half is
    // log-only, so only a spy can pin it.
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const src = chatgpt(['Image Generation'])
      const untiered = ['replicate', 'huggingface', 'fal', 'modal', 'twelvelabs']
        .map((id, i) => op(id, 'api', `Untiered ${id}`, 90 + i))
      const ids = getFallbacks(src, [src, ...untiered, ...pool]).map(f => f.id)
      for (const id of untiered) expect(ids).not.toContain(id)
      expect(warn.mock.calls.filter(c => String(c[0]).includes('no API_TIER'))).toEqual([])
    } finally {
      warn.mockRestore()
    }
  })

  it('a PRIMARY-surface outage stays in-category (claude.ai), no api leakage', () => {
    const src = chatgpt(['Conversations'])
    expect(getFallbacks(src, [src, ...pool]).map(f => f.id)).toEqual(['claudeai'])
  })

  it('a non-routed LLM source keeps CROSS-TIER fill (separates "relax when routed" from "relax always")', () => {
    // API_TIER maps category↔tier ~1:1 today, so a non-routed APP source can't tell the tier pin apart
    // from the category filter. This case can: groq is tier 2, its peers are tier 1.
    const src = { id: 'groq', category: 'api', name: 'GroqCloud', status: 'degraded', aiwatchScore: 76, incidents: [] }
    expect(getFallbacks(src, [src, ...pool]).map(f => f.id)).toEqual(['claude', 'gemini'])
  })

  it('a SUPPRESSED route emits nothing', () => {
    // NB unlike the worker mirror, this file cannot pin WHICH mechanism suppresses: the SPA copy has no
    // routed-empty warn, so `routed > 0` vs `routed !== null` is behaviourally indistinguishable here.
    // That spelling is pinned worker-side (its suppress test asserts no warn fires); keep the two
    // spellings in lockstep by hand.
    const src = {
      ...chatgpt([]),
      components: [{ name: 'Conversations', status: 'operational' }, { name: 'Realtime', status: 'degraded' }],
    }
    expect(getFallbacks(src, [src, ...pool])).toEqual([])
  })

  it('DEFENSE — even with the invariant VIOLATED, the routed branch still pins candidates to one tier', () => {
    // Mirror of the worker DEFENSE test: the SPA getFallbacks is a full independent copy feeding the
    // ActionBanner and the Analyze modal, so it needs its own coverage here. This is the only test that
    // exercises the pin with a CAPABILITY_TIER value outside [4,10] — the shape where `sameTierOnly` is
    // false and the branch pin is the only thing left. Restore relies on a SYNCHRONOUS body.
    const src = {
      id: 'chatgpt', category: 'app', name: 'ChatGPT', status: 'degraded', aiwatchScore: 57, incidents: [],
      components: [{ name: 'Conversations', status: 'operational' }, { name: 'Widget', status: 'degraded' }],
    }
    const capCount = COMPONENT_CAPABILITY.length
    COMPONENT_CAPABILITY.push([/widget/i, 'widget'])
    CAPABILITY_TIER.widget = API_TIER.cursor // 11 — agent tier, outside the specialized range
    try {
      expect(getFallbacks(src, [src, ...pool]).map(f => f.id)).toEqual(['cursor'])
    } finally {
      delete CAPABILITY_TIER.widget
      COMPONENT_CAPABILITY.splice(capCount)
    }
  })

  it('INVARIANT — no app/agent service can be a routing destination, by all three legs', () => {
    for (const [cap, tier] of Object.entries(CAPABILITY_TIER)) {
      expect(isSpecializedSubTier(tier), `CAPABILITY_TIER.${cap} = ${tier} is outside the specialized sub-tier range`).toBe(true)
    }
    const routable = new Set(Object.values(CAPABILITY_TIER))
    // Leg 2 identifies app/agent services by their sidebar BUCKET, not by `tier === 11 || 21` — the
    // tier-proxy form can only fail when leg 1 already has, so it could never catch the thing it names.
    const appAgentIds = [...SERVICE_CATEGORIES.apps.ids, ...SERVICE_CATEGORIES.agents.ids]
    for (const id of appAgentIds) {
      expect(routable.has(API_TIER[id]), `${id} is an app/agent service in routable tier ${API_TIER[id]}`).toBe(false)
    }
    // Leg 3 by identity too: an id missing from API_TIER yields undefined and would slip a tier check.
    const appAgentSet = new Set(appAgentIds)
    for (const [cap, ids] of Object.entries(CAPABILITY_PROVIDERS)) {
      for (const id of ids) {
        expect(appAgentSet.has(id), `CAPABILITY_PROVIDERS.${cap} lists app/agent service "${id}"`).toBe(false)
      }
    }
  })
})

// #880 — `fallbackSuppressed` is the worker's verdict that the outage is outside the service's fallback
// scope; the dashboard must honour it rather than re-derive it.
describe('getFallbacks — fallbackSuppressed (#880)', () => {
  const jina = (extra = {}) => ({ id: 'jina', category: 'api', name: 'Jina AI', status: 'down', aiwatchScore: 70, incidents: [], ...extra })
  const voyage = { id: 'voyageai', category: 'api', name: 'Voyage AI', status: 'operational', aiwatchScore: 80, incidents: [] }
  it('recommends the embeddings sibling for an in-scope outage', () => {
    expect(getFallbacks(jina(), [jina(), voyage]).map(f => f.id)).toEqual(['voyageai'])
    expect(getGroupedFallbacks([jina()], [jina(), voyage]).map(g => g.items.map(f => f.id))).toEqual([['voyageai']])
  })
  it('recommends nothing when the worker marked the outage out of scope', () => {
    const src = jina({ fallbackSuppressed: true })
    expect(getFallbacks(src, [src, voyage])).toEqual([])
    expect(getGroupedFallbacks([src], [src, voyage])).toEqual([])
  })
})

describe('#1698 — an OpenRouter TTS-only or STT-only outage recommends that half of the Voice tier', () => {
  const names = ['Chat (/api/v1/chat/completions)', 'TTS (/api/v1/audio/speech)', 'STT (/api/v1/audio/transcriptions)']
  const openrouter = (down) => ({
    id: 'openrouter', category: 'api', status: 'degraded', aiwatchScore: 83, incidents: [],
    components: names.map((name) => ({ name, status: name.startsWith(down) ? 'degraded' : 'operational' })),
  })
  const voice = [
    { id: 'elevenlabs', category: 'api', status: 'operational', aiwatchScore: 99, incidents: [] },
    { id: 'assemblyai', category: 'api', status: 'operational', aiwatchScore: 98, incidents: [] },
  ]
  it('TTS down → no speech-to-text service', () => {
    const svc = openrouter('TTS')
    expect(getFallbacks(svc, [svc, ...voice]).map((f) => f.id)).toEqual(['elevenlabs'])
  })
  it('STT down → no text-to-speech service', () => {
    const svc = openrouter('STT')
    expect(getFallbacks(svc, [svc, ...voice]).map((f) => f.id)).toEqual(['assemblyai'])
  })
  it('a concurrent general-audio outage (OpenAI Audio) gets its own group', () => {
    const audio = { id: 'openai', category: 'api', status: 'degraded', aiwatchScore: 90, incidents: [],
      components: [{ name: 'Chat Completions', status: 'operational' }, { name: 'Audio', status: 'degraded' }] }
    const tts = openrouter('TTS')
    // AssemblyAI tops the general-audio pool, so the two groups show different items.
    const ranked = voice.map((v) => (v.id === 'assemblyai' ? { ...v, aiwatchScore: 100 } : v))
    const groups = getGroupedFallbacks([audio, tts], [audio, tts, ...ranked])
    expect(groups.map((g) => g.label)).toEqual(['Audio / speech', 'Text to speech'])
    expect(groups.map((g) => g.items.map((f) => f.id))).toEqual([['assemblyai'], ['elevenlabs']])
  })
  it('#1987 — when both audio groups show the same service, the line carries both labels intact', () => {
    const audio = { id: 'openai', category: 'api', status: 'degraded', aiwatchScore: 90, incidents: [],
      components: [{ name: 'Chat Completions', status: 'operational' }, { name: 'Audio', status: 'degraded' }] }
    const tts = openrouter('TTS')
    const groups = getGroupedFallbacks([audio, tts], [audio, tts, ...voice])
    expect(groups.map((g) => [g.label, g.items.map((f) => f.id)])).toEqual([['Audio / speech + Text to speech', ['elevenlabs']]])
  })
})

describe('#1753 — frontend: listed services recommend their substitute lists', () => {
  const svc = (id, name, aiwatchScore, extra = {}) => ({ id, category: 'api', name, status: 'operational', aiwatchScore, scoreConfidence: 'high', ...extra })
  const down = (id, name, extra = {}) => svc(id, name, 50, { status: 'down', ...extra })
  const board = [
    svc('groq', 'GroqCloud', 99), svc('cerebras', 'Cerebras Inference', 98), svc('together', 'Together AI', 60), svc('fireworks', 'Fireworks AI', 70),
    svc('claude', 'Claude API', 90), svc('openai', 'OpenAI API', 85), svc('kimi', 'Kimi API', 97), svc('voyageai', 'Voyage AI', 80), svc('jina', 'Jina AI', 75),
  ]

  it('DeepSeek recommends a host serving its models and a general LLM API, not the higher-scored hosts or vendors', () => {
    const deepseek = down('deepseek', 'DeepSeek API')
    expect(getFallbacks(deepseek, [deepseek, ...board]).map(f => f.name)).toEqual(['Fireworks AI', 'Claude API'])
  })

  it('#1987 — DeepSeek and Kimi down together keep both host labels on one line, whichever is listed first', () => {
    const deepseek = down('deepseek', 'DeepSeek API')
    const kimi = down('kimi', 'Kimi API')
    const services = [deepseek, kimi, ...board.filter(s => s.id !== 'kimi')]
    const byLabel = (groups) => Object.fromEntries(groups.map((g) => [g.label, g.items.map((f) => f.name)]))
    const forward = byLabel(getGroupedFallbacks([deepseek, kimi], services))
    expect(forward['DeepSeek models + Kimi models']).toEqual(['Fireworks AI'])
    expect(byLabel(getGroupedFallbacks([kimi, deepseek], services))).toEqual(forward)
  })

  it('a listed candidate with an active incident or a stale source is never recommended', () => {
    const deepseek = down('deepseek', 'DeepSeek API')
    const incident = { id: 'i', title: 'Elevated errors', status: 'investigating', impact: 'major', startedAt: '2026-10-22T00:00:00Z' }
    const pool = board.filter(s => !['together', 'fireworks'].includes(s.id))
      .map(s => s.id === 'claude' ? { ...s, incidents: [incident] } : s.id === 'openai' ? { ...s, incidentSourceStale: true } : s)
    expect(getFallbacks(deepseek, [deepseek, ...pool])).toEqual([])
  })

  it('a Cohere rerank-only outage is answered from its list, embeddings and reranking included', () => {
    const cohere = down('cohere', 'Cohere API', { components: [{ name: 'rerank-v4.0-pro', status: 'major_outage' }, { name: 'command-a-03-2025', status: 'operational' }] })
    expect(getGroupedFallbacks([cohere], [cohere, ...board]).map(g => [g.label, g.items.map(f => f.name)])).toEqual([['LLM', ['Claude API']], ['Embeddings', ['Voyage AI']]])
  })

  it('#1741 a BFL Flux.3-only outage recommends an image and a video service', () => {
    const bfl = down('bfl', 'Black Forest Labs (FLUX)', { components: [{ name: 'API (api.bfl.ai)', status: 'operational' }, { name: 'Flux.3', status: 'down' }] })
    const peers = [svc('stability', 'Stability AI', 80), svc('runway', 'Runway', 79), svc('luma', 'Luma (Dream Machine)', 78)]
    expect(getGroupedFallbacks([bfl], [bfl, ...board, ...peers]).map(g => [g.label, g.items.map(f => f.name)])).toEqual([['Image', ['Stability AI']], ['Video', ['Runway']]])
  })

  it('a shared LLM key is answered by the unlisted anchor, whichever comes first', () => {
    const ids = [['deepseek', 'DeepSeek API'], ['claude', 'Claude API'], ['gemini', 'Gemini API'], ['xai', 'SpaceXSI API'], ['mistral', 'Mistral API'], ['together', 'Together AI'], ['fireworks', 'Fireworks AI']]
    const downs = ids.map(([id, name]) => down(id, name))
    const all = [...downs, svc('openai', 'OpenAI API', 85), svc('kimi', 'Kimi API', 97)]
    const llm = (order) => getGroupedFallbacks(order, all).find(g => g.label === 'LLM')?.items.map(f => f.name)
    expect(llm([downs[1], downs[0]])).toEqual(['OpenAI API', 'Kimi API'])
    expect(llm([downs[0], downs[1]])).toEqual(['OpenAI API', 'Kimi API'])
  })

  it('a Cohere and an OpenAI embeddings outage together render one Embeddings group', () => {
    const embedDown = (id, name, component) => down(id, name, { components: [{ name: component, status: 'major_outage' }, { name: 'Chat', status: 'operational' }] })
    const cohere = embedDown('cohere', 'Cohere API', 'embed-v4.0')
    const openai = embedDown('openai', 'OpenAI API', 'Embeddings')
    const all = [cohere, openai, ...board.filter(s => s.id !== 'openai')]
    for (const order of [[openai, cohere], [cohere, openai]]) {
      expect(getGroupedFallbacks(order, all).map(g => [g.label, g.items.map(f => f.name)])).toEqual([['Embeddings', ['Voyage AI', 'Jina AI']]])
    }
  })

  it('a whole outage and a routed embeddings outage with the same candidates render one Embeddings group', () => {
    const openai = down('openai', 'OpenAI API', { components: [{ name: 'Embeddings', status: 'major_outage' }, { name: 'Chat', status: 'operational' }] })
    const rest = board.filter(s => s.id !== 'openai')
    const cohere = down('cohere', 'Cohere API')
    for (const order of [[cohere, openai], [openai, cohere]]) {
      expect(getGroupedFallbacks(order, [cohere, openai, ...rest]).map(g => [g.label, g.items.map(f => f.name)])).toEqual([['Embeddings', ['Voyage AI']], ['LLM', ['Claude API']]])
    }
    const voyage = down('voyageai', 'Voyage AI')
    expect(getGroupedFallbacks([voyage, openai], [voyage, openai, ...rest.filter(s => s.id !== 'voyageai')]).map(g => [g.label, g.items.map(f => f.name)])).toEqual([['Embeddings', ['Jina AI']]])
    const noLlm = [cohere, openai, ...rest.map(s => (s.id === 'claude' ? { ...s, status: 'down' } : s))]
    expect(getGroupedFallbacks([cohere, openai], noLlm).map(g => [g.label, g.items.map(f => f.name)])).toEqual([['Embeddings', ['Voyage AI', 'Jina AI']]])
  })

  it('a listed service whose outage routes to a suppressed capability recommends nothing', () => {
    const cohere = down('cohere', 'Cohere API', { components: [{ name: 'Realtime API', status: 'major_outage' }, { name: 'command-a-03-2025', status: 'operational' }] })
    expect(getFallbacks(cohere, [cohere, ...board])).toEqual([])
    expect(getGroupedFallbacks([cohere], [cohere, ...board])).toEqual([])
  })

  it('Claude and Cohere down together render one LLM group, whichever comes first', () => {
    const cohere = down('cohere', 'Cohere API')
    const claude = down('claude', 'Claude API')
    const all = [cohere, claude, ...board.filter(s => s.id !== 'claude')]
    const forward = getGroupedFallbacks([claude, cohere], all)
    const reverse = getGroupedFallbacks([cohere, claude], all)
    expect(forward.map(g => g.label)).toEqual(['LLM', 'Embeddings'])
    expect(forward.find(g => g.label === 'LLM').items.map(f => f.name)).toEqual(['OpenAI API'])
    expect(reverse).toHaveLength(forward.length)
    expect(reverse).toEqual(expect.arrayContaining(forward))
  })
})
