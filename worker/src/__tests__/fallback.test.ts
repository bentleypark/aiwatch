import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { SERVICES } from '../services'
import { COMPONENT_CAPABILITY, getFallbacks, buildFallbackText, buildGroupedFallbackText, fallbackEmbedSection, getGroupedFallbacks, orderForFallback, EXCLUDE_FALLBACK, tierFor, tierLabelFor, API_TIER, isSpecializedSubTier, routingTier, capabilityOfComponent, effectiveTierFor, CAPABILITY_TIER, isCapabilityProvider, CAPABILITY_PROVIDERS } from '../fallback'
import { REQUIRED_CAPABILITY, REQUIRED_CAPABILITY_PROVIDERS, meetsRequiredCapability } from '../fallback'
import { TIER_LABEL, SERVICE_CAPABILITY, sharesCapability, CAPABILITY_LABEL, CAPABILITY_TAG_LABEL, routedCapability, REQUIRED_CAPABILITY_LABEL, GROUP_LABEL_JOIN } from '../fallback'
import { SUBSTITUTES, COMPONENT_SUBSTITUTES } from '../../../api/_shared/substitutes'

const mockServices = [
  { id: 'claude', category: 'api', name: 'Claude API', status: 'operational', aiwatchScore: 85 },
  { id: 'openai', category: 'api', name: 'OpenAI API', status: 'degraded', aiwatchScore: 72 },
  { id: 'groq', category: 'api', name: 'GroqCloud', status: 'operational', aiwatchScore: 93 },
  { id: 'together', category: 'api', name: 'Together AI', status: 'operational', aiwatchScore: 89 },
  { id: 'gemini', category: 'api', name: 'Gemini API', status: 'operational', aiwatchScore: 78 },
  { id: 'mistral', category: 'api', name: 'Mistral API', status: 'operational', aiwatchScore: 76 },
  { id: 'elevenlabs', category: 'api', name: 'ElevenLabs', status: 'operational', aiwatchScore: 80 },
  { id: 'assemblyai', category: 'api', name: 'AssemblyAI', status: 'operational', aiwatchScore: 90 },
  { id: 'deepgram', category: 'api', name: 'Deepgram', status: 'operational', aiwatchScore: 85 },
  { id: 'claudeai', category: 'app', name: 'claude.ai', status: 'operational', aiwatchScore: 60 },
  { id: 'chatgpt', category: 'app', name: 'ChatGPT', status: 'down', aiwatchScore: 55 },
  { id: 'cursor', category: 'agent', name: 'Cursor', status: 'operational', aiwatchScore: 70 },
]

describe('getFallbacks', () => {
  it('returns top 2 by tier proximity then score (openai T1 → claude/gemini T1)', () => {
    const result = getFallbacks('openai', 'api', mockServices)
    expect(result).toEqual([
      { name: 'Claude API', score: 85 },
      { name: 'Gemini API', score: 78 },
    ])
  })

  it('excludes the affected service itself', () => {
    const result = getFallbacks('claude', 'api', mockServices)
    expect(result.find(f => f.name === 'Claude API')).toBeUndefined()
  })

  it('excludes non-operational services', () => {
    const result = getFallbacks('claude', 'api', mockServices)
    expect(result.find(f => f.name === 'OpenAI API')).toBeUndefined()
  })

  it('#550 — excludes an operational candidate with ANY unresolved incident phase', () => {
    // Each top-score T2 peer is operational but carries an active incident in a different phase
    // (investigating/identified/monitoring) — all three phases must disqualify (the rule is "any
    // status !== 'resolved'"). together's only incident is resolved, so it stays eligible.
    const services = [
      { id: 'mistral', category: 'api', name: 'Mistral API', status: 'operational', aiwatchScore: 76 },
      { id: 'groq', category: 'api', name: 'GroqCloud', status: 'operational', aiwatchScore: 93, incidents: [{ status: 'investigating' }] },
      { id: 'cohere', category: 'api', name: 'Cohere API', status: 'operational', aiwatchScore: 92, incidents: [{ status: 'identified' }] },
      { id: 'fireworks', category: 'api', name: 'Fireworks AI', status: 'operational', aiwatchScore: 91, incidents: [{ status: 'monitoring' }] },
      { id: 'together', category: 'api', name: 'Together AI', status: 'operational', aiwatchScore: 89, incidents: [{ status: 'resolved' }] },
    ]
    const result = getFallbacks('mistral', 'api', services)
    expect(result.find(f => f.name === 'GroqCloud')).toBeUndefined()    // investigating → dropped
    expect(result.find(f => f.name === 'Cohere API')).toBeUndefined()    // identified → dropped
    expect(result.find(f => f.name === 'Fireworks AI')).toBeUndefined()  // monitoring → dropped
    expect(result.find(f => f.name === 'Together AI')).toBeDefined()     // only a resolved incident → eligible
  })

  it('#1384 — a retainedBridge ghost does not disqualify an otherwise-healthy candidate', () => {
    // A `retainedBridge` entry (services.ts `mergeRetainedIncidentHistory`) unresolved at migration
    // time never resolves for the life of the finite migration bridge — without excluding it here, a
    // service could be permanently unable to serve as a fallback candidate over a stale ghost from a
    // retiring source, even though its real, current status source shows it healthy.
    const services = [
      { id: 'mistral', category: 'api', name: 'Mistral API', status: 'operational', aiwatchScore: 76 },
      { id: 'groq', category: 'api', name: 'GroqCloud', status: 'operational', aiwatchScore: 93, incidents: [{ status: 'investigating', retainedBridge: true }] },
    ]
    const result = getFallbacks('mistral', 'api', services)
    expect(result.find(f => f.name === 'GroqCloud')).toBeDefined()
  })

  it('#811 — a non-reliability ADVISORY (Claude model-access suspension) does NOT disqualify an operational candidate', () => {
    // The live 2026-06-27 case: Claude carries "We've suspended access to Claude Mythos 5 and Claude
    // Fable 5" (status monitoring, badge operational — an access advisory, not an outage). Pre-#811 the
    // bare status!==resolved rule dropped it; now it stays eligible. An outage-signal title still drops it.
    const ADVISORY = "We've suspended access to Claude Mythos 5 and Claude Fable 5"
    const services = [
      { id: 'openai', category: 'api', name: 'OpenAI API', status: 'degraded', aiwatchScore: 70 },
      { id: 'claude', category: 'api', name: 'Claude API', status: 'operational', aiwatchScore: 95, incidents: [{ status: 'monitoring', title: ADVISORY }] },
      { id: 'mistral', category: 'api', name: 'Mistral API', status: 'operational', aiwatchScore: 60 },
    ]
    expect(getFallbacks('openai', 'api', services).find(f => f.name === 'Claude API')).toBeDefined() // advisory ignored → eligible

    // Same incident phase, but an OUTAGE-signal title → still disqualified (#550 preserved).
    const outage = [
      { id: 'openai', category: 'api', name: 'OpenAI API', status: 'degraded', aiwatchScore: 70 },
      { id: 'claude', category: 'api', name: 'Claude API', status: 'operational', aiwatchScore: 95, incidents: [{ status: 'monitoring', title: 'Elevated error rates on the Messages API' }] },
      { id: 'mistral', category: 'api', name: 'Mistral API', status: 'operational', aiwatchScore: 60 },
    ]
    expect(getFallbacks('openai', 'api', outage).find(f => f.name === 'Claude API')).toBeUndefined() // outage signal → dropped

    // A title-less unresolved incident (legacy data) still disqualifies — no regression to #550.
    const legacy = [
      { id: 'openai', category: 'api', name: 'OpenAI API', status: 'degraded', aiwatchScore: 70 },
      { id: 'claude', category: 'api', name: 'Claude API', status: 'operational', aiwatchScore: 95, incidents: [{ status: 'investigating' }] },
      { id: 'mistral', category: 'api', name: 'Mistral API', status: 'operational', aiwatchScore: 60 },
    ]
    expect(getFallbacks('openai', 'api', legacy).find(f => f.name === 'Claude API')).toBeUndefined() // no title → still counts
  })

  it('#616 — excludes a stale-source candidate (incidentSourceStale, #591) even when operational with a high Score', () => {
    // deepseek is excluded from Score ranking because its incident feed is stale (#591). It is
    // operational with an inflated Score and not in EXCLUDE_FALLBACK, so without the guard it would
    // win the tier-1.5 slot. Ranking-excluded → must not be recommended as a trusted fallback either.
    const services = [
      { id: 'mistral', category: 'api', name: 'Mistral API', status: 'degraded', aiwatchScore: 76 },
      { id: 'deepseek', category: 'api', name: 'DeepSeek API', status: 'operational', aiwatchScore: 95, incidentSourceStale: true },
      { id: 'together', category: 'api', name: 'Together AI', status: 'operational', aiwatchScore: 89 },
    ]
    const result = getFallbacks('mistral', 'api', services)
    expect(result.find(f => f.name === 'DeepSeek API')).toBeUndefined() // stale source → dropped
    expect(result.find(f => f.name === 'Together AI')).toBeDefined()    // healthy → eligible
  })

  it('#602/#601 step B — degraded Runway recommends its video sibling Luma OVER a higher-scored tier-3 infra service', () => {
    // openrouter (tier 3 Infra) has a higher Score than luma, so pre-step-B it won the Infra-tier slot
    // and Runway got recommended an LLM router. With the Video tier (5), luma (distance 0) outranks it.
    const services = [
      { id: 'runway', category: 'api', name: 'Runway', status: 'degraded', aiwatchScore: 70 },
      { id: 'luma', category: 'api', name: 'Luma (Dream Machine)', status: 'operational', aiwatchScore: 75 },
      { id: 'openrouter', category: 'api', name: 'OpenRouter', status: 'operational', aiwatchScore: 95 },
    ]
    const result = getFallbacks('runway', 'api', services)
    expect(result[0]?.name).toBe('Luma (Dream Machine)')
  })

  it('#602 — degraded Luma recommends Runway first (reverse video pairing) over higher-scored infra', () => {
    const services = [
      { id: 'luma', category: 'api', name: 'Luma (Dream Machine)', status: 'degraded', aiwatchScore: 70 },
      { id: 'runway', category: 'api', name: 'Runway', status: 'operational', aiwatchScore: 75 },
      { id: 'openrouter', category: 'api', name: 'OpenRouter', status: 'operational', aiwatchScore: 95 },
    ]
    const result = getFallbacks('luma', 'api', services)
    expect(result[0]?.name).toBe('Runway')
  })

  it('returns empty for EXCLUDE_FALLBACK services', () => {
    expect(getFallbacks('replicate', 'api', mockServices)).toEqual([])
    expect(getFallbacks('huggingface', 'api', mockServices)).toEqual([])
  })

  it('#1062 — ElevenLabs (TTS) recommends only capability-sharing Voice peers (Deepgram), NOT AssemblyAI (STT)', () => {
    // Pre-#1062 this returned [AssemblyAI(STT), Deepgram] — AssemblyAI is transcription-only and cannot
    // substitute a text-to-speech caller. Now only Deepgram (STT+TTS) qualifies; AssemblyAI is filtered.
    const result = getFallbacks('elevenlabs', 'api', mockServices)
    expect(result).toEqual([{ name: 'Deepgram', score: 85 }])
    expect(result.find(f => f.name === 'AssemblyAI')).toBeUndefined()
  })

  it('excludes EXCLUDE_FALLBACK services from candidates', () => {
    const services = [
      { id: 'openai', category: 'api', name: 'OpenAI API', status: 'down', aiwatchScore: 86 },
      { id: 'huggingface', category: 'api', name: 'Hugging Face', status: 'operational', aiwatchScore: 100 },
      { id: 'cohere', category: 'api', name: 'Cohere API', status: 'operational', aiwatchScore: 100 },
      { id: 'deepseek', category: 'api', name: 'DeepSeek API', status: 'operational', aiwatchScore: 100 },
    ]
    const result = getFallbacks('openai', 'api', services)
    expect(result).toHaveLength(2)
    expect(result.every(f => f.name !== 'Hugging Face')).toBe(true)
    expect(result[0].name).toBe('Cohere API')
    expect(result[1].name).toBe('DeepSeek API')
  })

  it('#1726 — a SpaceXSI API outage recommends tier-1 peers over higher-scored tier-2 ones', () => {
    expect(getFallbacks('xai', 'api', mockServices).map(f => f.name)).toEqual(['Claude API', 'Gemini API'])
  })

  it('Fireworks AI appears as T2 fallback when higher-score T2 peers are down', () => {
    const services = [
      { id: 'together', category: 'api', name: 'Together AI', status: 'degraded', aiwatchScore: 89 },
      { id: 'groq', category: 'api', name: 'GroqCloud', status: 'degraded', aiwatchScore: 93 },
      { id: 'fireworks', category: 'api', name: 'Fireworks AI', status: 'operational', aiwatchScore: 85 },
      { id: 'cohere', category: 'api', name: 'Cohere API', status: 'operational', aiwatchScore: 76 },
      { id: 'claude', category: 'api', name: 'Claude API', status: 'operational', aiwatchScore: 90 },
      { id: 'deepseek', category: 'api', name: 'DeepSeek API', status: 'operational', aiwatchScore: 80 },
    ]
    const result = getFallbacks('together', 'api', services)
    // together is a host (T2) → the operational host first: fireworks(85); then the vendors (T1.5): deepseek(80) > cohere(76)
    expect(result[0].name).toBe('Fireworks AI')
    expect(result[1].name).toBe('DeepSeek API')
  })

  it('Fireworks AI is not excluded from fallback candidates', () => {
    expect(EXCLUDE_FALLBACK).not.toContain('fireworks')
  })

  it('only returns services from the same category', () => {
    const result = getFallbacks('chatgpt', 'app', mockServices)
    expect(result).toEqual([{ name: 'claude.ai', score: 60 }])
  })

  it('handles null aiwatchScore', () => {
    const services = [
      { id: 'a', category: 'api', name: 'A', status: 'operational', aiwatchScore: null },
      { id: 'b', category: 'api', name: 'B', status: 'degraded', aiwatchScore: 50 },
    ]
    const result = getFallbacks('b', 'api', services)
    expect(result).toEqual([{ name: 'A', score: null }])
  })

  it('returns empty when all same-category services are down', () => {
    const services = [
      { id: 'a', category: 'app', name: 'A', status: 'down', aiwatchScore: 50 },
      { id: 'b', category: 'app', name: 'B', status: 'degraded', aiwatchScore: 40 },
    ]
    expect(getFallbacks('a', 'app', services)).toEqual([])
  })
})

// #1186 — a 'medium' score (no official uptime, #713 rescale) is not on the same scale as a 'high' one
// (score.ts's #1186 correction), so getFallbacks must not use raw aiwatchScore to rank a high candidate
// against a medium one within the same tier distance.
describe('#1186 — getFallbacks does not rank across confidence tiers by raw Score', () => {
  it('does not let a higher medium-confidence score outrank a lower high-confidence one (order preserved)', () => {
    // Both tier 1 alongside 'openai'. gemini's raw score (92) is HIGHER than claude's (85), but gemini
    // is medium-confidence — must not out-rank claude on that score alone.
    const services = [
      { id: 'claude', category: 'api', name: 'Claude API', status: 'operational', aiwatchScore: 85, scoreConfidence: 'high' as const },
      { id: 'gemini', category: 'api', name: 'Gemini API', status: 'operational', aiwatchScore: 92, scoreConfidence: 'medium' as const },
    ]
    const result = getFallbacks('openai', 'api', services)
    expect(result.map(f => f.name)).toEqual(['Claude API', 'Gemini API'])
  })

  it('still sorts by Score within the SAME confidence tier', () => {
    const services = [
      { id: 'claude', category: 'api', name: 'Claude API', status: 'operational', aiwatchScore: 70, scoreConfidence: 'high' as const },
      { id: 'gemini', category: 'api', name: 'Gemini API', status: 'operational', aiwatchScore: 92, scoreConfidence: 'high' as const },
    ]
    const result = getFallbacks('openai', 'api', services)
    expect(result.map(f => f.name)).toEqual(['Gemini API', 'Claude API'])
  })

  it('falls back to raw-score ordering when NEITHER candidate carries scoreConfidence (e.g. rss.ts services:latest, which has no aiwatchScore either — unaffected either way)', () => {
    const services = [
      { id: 'claude', category: 'api', name: 'Claude API', status: 'operational', aiwatchScore: 70 },
      { id: 'gemini', category: 'api', name: 'Gemini API', status: 'operational', aiwatchScore: 92 },
    ]
    const result = getFallbacks('openai', 'api', services)
    expect(result.map(f => f.name)).toEqual(['Gemini API', 'Claude API'])
  })

  it('a lone medium candidate gets a fair (proportional) shot alongside 1-2 high peers', () => {
    // 2 high + 1 medium: virtual positions high=[0.25,0.75], medium=[0.5] → merged [high0(.25),
    // medium(.5), high1(.75)] → top-2 = [high0, medium]. Comparable pool sizes → medium is competitive.
    const services = [
      { id: 'openai', category: 'api', name: 'OpenAI API', status: 'operational', aiwatchScore: 95, scoreConfidence: 'high' as const },
      { id: 'gemini', category: 'api', name: 'Gemini API', status: 'operational', aiwatchScore: 90, scoreConfidence: 'high' as const },
      { id: 'mistral', category: 'api', name: 'Mistral API', status: 'operational', aiwatchScore: 60, scoreConfidence: 'medium' as const },
    ]
    const result = getFallbacks('claude', 'api', services)
    expect(result.map(f => f.name)).toEqual(['OpenAI API', 'Mistral API'])
  })

  it('a lone medium candidate is NOT guaranteed a slot once high outnumbers it 3-to-1 or more', () => {
    // 3 high + 1 medium: virtual positions high=[0.167,0.5,0.833], medium=[0.5] → tie with high's
    // MIDDLE member at 0.5, high wins the tie → merged [high0(.167), high1(.5), medium(.5), high2(.833)]
    // → top-2 = [high0, high1]. This is the over-correction attempt-3 (1-per-tier-per-round) got wrong:
    // it gave the medium candidate the #2 slot here unconditionally, ahead of a 90-scoring high peer.
    const services = [
      { id: 'openai', category: 'api', name: 'OpenAI API', status: 'operational', aiwatchScore: 95, scoreConfidence: 'high' as const },
      { id: 'gemini', category: 'api', name: 'Gemini API', status: 'operational', aiwatchScore: 90, scoreConfidence: 'high' as const },
      { id: 'xai', category: 'api', name: 'SpaceXSI API', status: 'operational', aiwatchScore: 85, scoreConfidence: 'high' as const },
      { id: 'mistral', category: 'api', name: 'Mistral API', status: 'operational', aiwatchScore: 60, scoreConfidence: 'medium' as const },
    ]
    const result = getFallbacks('claude', 'api', services)
    expect(result.map(f => f.name)).toEqual(['OpenAI API', 'Gemini API'])
  })

  it('a 3-candidate mix that broke the old "0 on confidence mismatch" comparator\'s transitivity now resolves deterministically', () => {
    // A(high,90) ~ B(medium,95) ~ C(high,70) under the old comparator (0 on every cross-confidence
    // pair) — not transitive (A clearly outranks C, both high). Proportional interleave sidesteps the
    // comparator entirely: high bucket sorted [A(90), C(70)] at positions [0.25, 0.75], medium bucket
    // [B(95)] at position 0.5 → merged [A, B, C].
    const services = [
      { id: 'openai', category: 'api', name: 'OpenAI API', status: 'operational', aiwatchScore: 90, scoreConfidence: 'high' as const }, // A
      { id: 'mistral', category: 'api', name: 'Mistral API', status: 'operational', aiwatchScore: 95, scoreConfidence: 'medium' as const },       // B
      { id: 'gemini', category: 'api', name: 'Gemini API', status: 'operational', aiwatchScore: 70, scoreConfidence: 'high' as const },   // C
    ]
    const result = getFallbacks('claude', 'api', services)
    expect(result.map(f => f.name)).toEqual(['OpenAI API', 'Mistral API'])
  })

  it('#402/#1027 guard restored: a low-confidence (score-withheld) candidate never displaces a real-scored peer', () => {
    // A regression in the FIRST round-robin attempt gave 'low' its own round-0 slot, letting a
    // null-score candidate outrank a real 90-scoring high peer. xai's score is withheld (null) —
    // it must sink below BOTH high candidates, not claim slot 2 just because it's a distinct
    // confidence tier from them.
    const services = [
      { id: 'openai', category: 'api', name: 'OpenAI API', status: 'operational', aiwatchScore: 95, scoreConfidence: 'high' as const },
      { id: 'gemini', category: 'api', name: 'Gemini API', status: 'operational', aiwatchScore: 90, scoreConfidence: 'high' as const },
      { id: 'xai', category: 'api', name: 'SpaceXSI API', status: 'operational', aiwatchScore: null, scoreConfidence: 'low' as const },
    ]
    const result = getFallbacks('claude', 'api', services)
    expect(result.map(f => f.name)).toEqual(['OpenAI API', 'Gemini API'])
  })

  it('a low-confidence candidate still surfaces when nothing better exists (sink, not exclusion)', () => {
    const services = [
      { id: 'xai', category: 'api', name: 'SpaceXSI API', status: 'operational', aiwatchScore: null, scoreConfidence: 'low' as const },
    ]
    const result = getFallbacks('claude', 'api', services)
    expect(result.map(f => f.name)).toEqual(['SpaceXSI API'])
  })

  it('a candidate with an unrecognized scoreConfidence value sinks below high/medium, never vanishes', () => {
    // A regression in the proportional-interleave rewrite: only ['low', '__none__'] were appended after
    // the interleave, so a candidate whose scoreConfidence was neither 'high'/'medium' NOR literally
    // 'low'/undefined (a legacy KV record predating a future confidence value, e.g. a hypothetical
    // 'insufficient') was bucketed but never pushed to the result — silently dropped instead of sunk.
    const services = [
      { id: 'openai', category: 'api', name: 'OpenAI API', status: 'operational', aiwatchScore: 95, scoreConfidence: 'high' as const },
      { id: 'gemini', category: 'api', name: 'Gemini API', status: 'operational', aiwatchScore: 90, scoreConfidence: 'high' as const },
      { id: 'xai', category: 'api', name: 'SpaceXSI API', status: 'operational', aiwatchScore: 99, scoreConfidence: 'insufficient' as unknown as 'low' },
    ]
    const result = getFallbacks('claude', 'api', services)
    // xai's score (99) would win #1 on raw Score alone — it must still sink below both real high
    // candidates rather than displace either, but it must APPEAR (not vanish) if there's room.
    expect(result.map(f => f.name)).toEqual(['OpenAI API', 'Gemini API'])
  })

  it('an unrecognized-confidence candidate DOES surface when nothing better exists (sink, not exclusion)', () => {
    const services = [
      { id: 'xai', category: 'api', name: 'SpaceXSI API', status: 'operational', aiwatchScore: 99, scoreConfidence: 'insufficient' as unknown as 'low' },
    ]
    const result = getFallbacks('claude', 'api', services)
    expect(result.map(f => f.name)).toEqual(['SpaceXSI API'])
  })
})

describe('#1748 — open-model hosts are split from the model-vendor APIs', () => {
  const svc = (id: string, name: string, aiwatchScore: number) =>
    ({ id, category: 'api', name, status: 'operational', aiwatchScore, scoreConfidence: 'high' as const })

  it('a host outage recommends other hosts even when vendors score higher', () => {
    const services = [svc('cohere', 'Cohere API', 95), svc('kimi', 'Kimi API', 95), svc('fireworks', 'Fireworks AI', 80), svc('cerebras', 'Cerebras Inference', 84)]
    expect(getFallbacks('together', 'api', services).map(f => f.name)).toEqual(['Cerebras Inference', 'Fireworks AI'])
  })

  it('a frontier LLM outage still recommends frontier LLMs before higher-scoring vendors', () => {
    const services = [svc('deepseek', 'DeepSeek API', 99), svc('kimi', 'Kimi API', 99), svc('openai', 'OpenAI API', 70), svc('gemini', 'Gemini API', 60)]
    expect(getFallbacks('claude', 'api', services).map(f => f.name)).toEqual(['OpenAI API', 'Gemini API'])
  })

  it('vendors sit between tier 1 and the hosts: a tier-1 source with no tier-1 peer gets a vendor before a higher-scored host', () => {
    expect(getFallbacks('claude', 'api', [svc('groq', 'GroqCloud', 99), svc('deepseek', 'DeepSeek API', 50)]).map(f => f.name)).toEqual(['DeepSeek API', 'GroqCloud'])
  })

  it('a non-specialized source never draws a specialized sub-tier candidate', () => {
    const services = [svc('fishaudio', 'Fish Audio', 99), svc('fireworks', 'Fireworks AI', 50)]
    expect(getFallbacks('groq', 'api', services).map(f => f.name)).toEqual(['Fireworks AI'])
    expect(getFallbacks('groq', 'api', [svc('fishaudio', 'Fish Audio', 99)])).toEqual([])
  })
})

describe('#1062 facet A — Voice tier STT/TTS capability gating', () => {
  const voice = [
    { id: 'elevenlabs', category: 'api', name: 'ElevenLabs', status: 'operational', aiwatchScore: 80 },
    { id: 'assemblyai', category: 'api', name: 'AssemblyAI', status: 'operational', aiwatchScore: 90 },
    { id: 'deepgram', category: 'api', name: 'Deepgram', status: 'operational', aiwatchScore: 85 },
  ]

  it('AssemblyAI (STT) recommends only Deepgram (STT), NOT ElevenLabs (TTS)', () => {
    const result = getFallbacks('assemblyai', 'api', voice.map(s => s.id === 'assemblyai' ? { ...s, status: 'degraded' } : s))
    expect(result).toEqual([{ name: 'Deepgram', score: 85 }])
  })

  it('Deepgram (STT+TTS) bridges both — recommends ElevenLabs AND AssemblyAI, Score-ordered', () => {
    const result = getFallbacks('deepgram', 'api', voice.map(s => s.id === 'deepgram' ? { ...s, status: 'degraded' } : s))
    // Both share a capability with Deepgram (AssemblyAI=STT, ElevenLabs=TTS). Same tier (distance 0) so
    // ordering is Score-descending: AssemblyAI(90) before ElevenLabs(80). Assert the real order (no .sort()).
    expect(result).toEqual([{ name: 'AssemblyAI', score: 90 }, { name: 'ElevenLabs', score: 80 }])
  })

  it('suppresses (empty) when the only capability-sharing sibling is itself down', () => {
    // ElevenLabs (TTS) is down and Deepgram (the only TTS sibling) is also down → AssemblyAI (STT) must
    // NOT be offered as a wrong-capability substitute. Route-else-suppress: no recommendation is correct.
    const services = [
      { id: 'elevenlabs', category: 'api', name: 'ElevenLabs', status: 'down', aiwatchScore: 80 },
      { id: 'deepgram', category: 'api', name: 'Deepgram', status: 'down', aiwatchScore: 85 },
      { id: 'assemblyai', category: 'api', name: 'AssemblyAI', status: 'operational', aiwatchScore: 90 },
    ]
    expect(getFallbacks('elevenlabs', 'api', services)).toEqual([])
  })

  it('Fish Audio (TTS, #1549) recommends the TTS siblings, never AssemblyAI (STT)', () => {
    const services = [
      ...voice,
      { id: 'fishaudio', category: 'api', name: 'Fish Audio', status: 'down', aiwatchScore: 70 },
    ]
    expect(getFallbacks('fishaudio', 'api', services)).toEqual([{ name: 'Deepgram', score: 85 }, { name: 'ElevenLabs', score: 80 }])
  })

  describe('Speechmatics (STT, #1973)', () => {
    const board = [
      ...voice,
      { id: 'fishaudio', category: 'api', name: 'Fish Audio', status: 'operational', aiwatchScore: 99 },
      { id: 'speechmatics', category: 'api', name: 'Speechmatics', status: 'operational', aiwatchScore: 60 },
      { id: 'openai', category: 'api', name: 'OpenAI API', status: 'operational', aiwatchScore: 95 },
    ]
    const namesFor = (id: string) => getFallbacks(id, 'api', board.map(s => s.id === id ? { ...s, status: 'down' } : s)).map(f => f.name).sort()

    it('recommends the STT siblings, never a TTS-only service', () => {
      expect(namesFor('speechmatics')).toEqual(['AssemblyAI', 'Deepgram'])
    })

    it('fills AssemblyAI\'s two slots with the dedicated STT services, so the multimodal OpenAI drops out', () => {
      expect(namesFor('assemblyai')).toEqual(['Deepgram', 'Speechmatics'])
      expect(getFallbacks('assemblyai', 'api', board.filter(s => s.id !== 'speechmatics').map(s => s.id === 'assemblyai' ? { ...s, status: 'down' } : s)).map(f => f.name).sort())
        .toEqual(['Deepgram', 'OpenAI API'])
    })

    it('is not offered for a TTS-only outage', () => {
      expect(namesFor('elevenlabs')).not.toContain('Speechmatics')
      expect(namesFor('fishaudio')).not.toContain('Speechmatics')
    })
  })
})

describe('buildFallbackText', () => {
  it('formats fallback list with scores', () => {
    const text = buildFallbackText([
      { name: 'GroqCloud', score: 93 },
      { name: 'Together AI', score: 89 },
    ])
    expect(text).toBe('👉 Suggested fallback: GroqCloud (Score 93) · Together AI (Score 89)')
  })

  it('formats fallback without score', () => {
    const text = buildFallbackText([{ name: 'Claude API', score: null }])
    expect(text).toBe('👉 Suggested fallback: Claude API')
  })

  it('returns an empty string when there are no fallbacks (#641 — no subjective "no fallback" claim)', () => {
    expect(buildFallbackText([])).toBe('')
  })
})

describe('fallbackEmbedSection (#1674)', () => {
  const DIV = '┈┈'

  it('renders the grouped text under ONE heading, one bullet per group', () => {
    const text = '👉 Suggested fallback:\nLLM: OpenAI API (Score 86)\nAI Apps: ChatGPT (Score 67)'
    expect(fallbackEmbedSection(text, DIV)).toBe(`${DIV}\n👉 **SUGGESTED FALLBACK**\n• LLM: OpenAI API (Score 86)\n• AI Apps: ChatGPT (Score 67)`)
  })

  it('never repeats the header of what buildGroupedFallbackText really returns', () => {
    const services = [
      { id: 'claude', category: 'api', name: 'Claude API', status: 'down', aiwatchScore: 85 },
      { id: 'openai', category: 'api', name: 'OpenAI API', status: 'operational', aiwatchScore: 86 },
    ]
    const section = fallbackEmbedSection(buildGroupedFallbackText(['claude'], services), DIV)
    expect(section).not.toContain('Suggested fallback')
    expect(section).toContain('• LLM: OpenAI API (Score 86)')
  })
})

describe('buildGroupedFallbackText', () => {
  const services = [
    { id: 'claude', category: 'api', name: 'Claude API', status: 'down', aiwatchScore: 85 },
    { id: 'claudeai', category: 'app', name: 'claude.ai', status: 'down', aiwatchScore: 60 },
    { id: 'claude-code', category: 'agent', name: 'Claude Code', status: 'down', aiwatchScore: 70 },
    { id: 'openai', category: 'api', name: 'OpenAI API', status: 'operational', aiwatchScore: 86 },
    { id: 'gemini', category: 'api', name: 'Gemini API', status: 'operational', aiwatchScore: 76 },
    { id: 'chatgpt', category: 'app', name: 'ChatGPT', status: 'operational', aiwatchScore: 67 },
    { id: 'grokbot', category: 'app', name: 'Grok Bot', status: 'operational', aiwatchScore: 79 },
    { id: 'cursor', category: 'agent', name: 'Cursor', status: 'operational', aiwatchScore: 75 },
    { id: 'github-copilot', category: 'agent', name: 'GitHub Copilot', status: 'operational', aiwatchScore: 80 },
  ]

  it('returns multi-category fallback for grouped incident', () => {
    const text = buildGroupedFallbackText(['claude', 'claudeai', 'claude-code'], services)
    expect(text).toContain('LLM:')
    expect(text).toContain('OpenAI API (Score 86)')
    expect(text).toContain('AI Apps:')
    expect(text).toContain('ChatGPT')
    expect(text).toContain('Coding Agent:')
    expect(text).toContain('GitHub Copilot')
  })

  it('deduplicates tier groups', () => {
    const text = buildGroupedFallbackText(['claude', 'claudeai'], services)
    const llmMatches = text.match(/LLM:/g)
    expect(llmMatches).toHaveLength(1)
  })

  it('skips excluded services', () => {
    const text = buildGroupedFallbackText(['grokbot', 'claudeai'], services)
    // grokbot is in EXCLUDE_FALLBACK: never recommended, even though it is operational
    expect(text).toContain('AI Apps: ChatGPT (Score 67)')
    expect(text).not.toContain('Grok Bot')
  })

  it('returns an empty string when all services are excluded (#641 — no "no fallback" claim)', () => {
    expect(buildGroupedFallbackText(['replicate', 'huggingface'], services)).toBe('')
  })

  it('returns single tier group when only one affected', () => {
    const text = buildGroupedFallbackText(['claude'], services)
    expect(text).toContain('LLM:')
    expect(text).not.toContain('AI Apps:')
    expect(text).not.toContain('Coding Agent:')
  })

  it('#554 — keeps a candidate whose provider matches an affected service (parity guard vs dashboard)', () => {
    // Faithful mirror of the dashboard `#554` headline test: ChatGPT (OpenAI) down + Claude Code
    // (Anthropic) degraded; claude.ai (Anthropic) is operational. claude.ai's provider (Anthropic)
    // matches an affected service (Claude Code), so the dashboard's former blanket rule dropped it →
    // empty fallback. The worker has no such rule, so claude.ai IS recommended. The `provider` fields
    // are populated so that if a future change re-adds a provider exclusion reading them, claude.ai
    // would drop and this test breaks — catching the cross-surface drift.
    const svcs = [
      { id: 'chatgpt', category: 'app', name: 'ChatGPT', provider: 'OpenAI', status: 'down', aiwatchScore: 67 },
      { id: 'claude-code', category: 'agent', name: 'Claude Code', provider: 'Anthropic', status: 'degraded', aiwatchScore: 70 },
      { id: 'claudeai', category: 'app', name: 'claude.ai', provider: 'Anthropic', status: 'operational', aiwatchScore: 84 },
      { id: 'characterai', category: 'app', name: 'Character.AI', provider: 'Character AI', status: 'operational', aiwatchScore: 79 },
    ]
    const text = buildGroupedFallbackText(['chatgpt', 'claude-code'], svcs)
    expect(text).toContain('claude.ai')  // recommended despite sharing Anthropic with the degraded Claude Code
  })

  it('uses tier label (Voice) instead of category label (API) for voice services', () => {
    const voiceServices = [
      { id: 'elevenlabs', category: 'api', name: 'ElevenLabs', status: 'degraded', aiwatchScore: 54 },
      { id: 'assemblyai', category: 'api', name: 'AssemblyAI', status: 'operational', aiwatchScore: 84 },
      { id: 'deepgram', category: 'api', name: 'Deepgram', status: 'operational', aiwatchScore: 70 },
    ]
    const text = buildGroupedFallbackText(['elevenlabs'], voiceServices)
    expect(text).toContain('Voice:')
    expect(text).not.toContain('API:')
  })
})

// #1027 — coding agents share ONE tier (11). The CLI/IDE/Plugin sub-tiers (11/12/13, added in #402)
// encoded a delivery-FORM axis that collapsed once every agent shipped both a CLI and an IDE surface,
// so a single-form label was inaccurate. With all six at tier 11, tier-distance is always 0 and
// ordering reduces to Score within the agent category (top-2). These tests pin that contract.
//
// The #402 "Junie-as-#1 from an inflated Score" failure is now guarded at the SCORE layer (coverage
// gate #802 + low-confidence withholding #713) rather than by form sub-tiers — a shallow-history
// agent can't carry a *trusted* Score to the top slot. getFallbacks itself filters on status/incident,
// not Score/confidence, so these fixtures pass raw Scores and assert the pure Score ordering.
describe('getFallbacks — coding agents share one tier, Score-ordered (#1027)', () => {
  const agentServices = [
    { id: 'claudecode', category: 'agent', name: 'Claude Code', status: 'operational', aiwatchScore: 70 },
    { id: 'codex',      category: 'agent', name: 'Codex',       status: 'operational', aiwatchScore: 75 },
    { id: 'cursor',     category: 'agent', name: 'Cursor',      status: 'operational', aiwatchScore: 99 },
    { id: 'windsurf',   category: 'agent', name: 'Windsurf',    status: 'operational', aiwatchScore: 65 },
    { id: 'copilot',    category: 'agent', name: 'GitHub Copilot', status: 'operational', aiwatchScore: 78 },
    { id: 'junie',      category: 'agent', name: 'Junie',       status: 'operational', aiwatchScore: 95 },
  ]

  it('Claude Code affected → top-2 by Score across all agents = [Cursor 99, Junie 95]', () => {
    // No more same-form preference: the two highest-Score operational peers win regardless of form.
    const result = getFallbacks('claudecode', 'agent', agentServices)
    expect(result[0].name).toBe('Cursor') // Score 99
    expect(result[1].name).toBe('Junie')  // Score 95
  })

  it('Codex affected → same top-2 by Score = [Cursor 99, Junie 95]', () => {
    // The live #402 trigger was a Codex outage; post-#1027 it recommends the best-scored operational
    // agents, not a same-form peer.
    const result = getFallbacks('codex', 'agent', agentServices)
    expect(result[0].name).toBe('Cursor')
    expect(result[1].name).toBe('Junie')
  })

  it('affected service is excluded even when it is the highest Score (Cursor affected → [Junie 95, Copilot 78])', () => {
    const result = getFallbacks('cursor', 'agent', agentServices)
    expect(result.find(f => f.name === 'Cursor')).toBeUndefined()
    expect(result[0].name).toBe('Junie')          // 95
    expect(result[1].name).toBe('GitHub Copilot') // 78
  })

  it('down peers AND operational-but-incident-carrying peers are both dropped before Score ordering', () => {
    // junie is down; cursor (the highest Score, 99) stays 'operational' but carries an UNRESOLVED
    // incident — hasActiveIncident must drop it too, exercising the operational-with-incident path for
    // an agent (not just a 'down' status). Copilot is the affected source. Remaining eligible:
    // claudecode 70, codex 75, windsurf 65 → top-2 = [Codex 75, Claude Code 70].
    const services = agentServices.map(s => {
      if (s.id === 'junie') return { ...s, status: 'down' }
      if (s.id === 'cursor') return { ...s, incidents: [{ status: 'investigating', title: 'Editor outage' }] }
      return s
    })
    const result = getFallbacks('copilot', 'agent', services)
    expect(result.find(f => f.name === 'Junie')).toBeUndefined()          // down
    expect(result.find(f => f.name === 'Cursor')).toBeUndefined()         // operational + active incident
    expect(result.find(f => f.name === 'GitHub Copilot')).toBeUndefined() // affected source
    expect(result[0].name).toBe('Codex')       // 75
    expect(result[1].name).toBe('Claude Code') // 70 (windsurf 65 lower)
  })

  it('agent-category-wide outage → no recommendation (empty result, empty fallback text)', () => {
    // The boundary the old tier-walk suite gestured at: when every peer agent is down/affected there is
    // nothing left to recommend. With the tiers collapsed there is no walk to a neighbouring tier, so
    // getFallbacks must return [] and buildFallbackText must emit '' (never a misleading "no fallback").
    const services = agentServices.map(s =>
      s.id === 'cursor' ? s : { ...s, status: 'down' }, // cursor is the affected source; all others down
    )
    const result = getFallbacks('cursor', 'agent', services)
    expect(result).toEqual([])
    expect(buildFallbackText(result)).toBe('')
  })

  it('a null-Score agent sinks to the bottom via `?? 0` (the only structural backstop after #1027)', () => {
    // #1027 removed the form sub-tiers, so the sole thing keeping a dataless agent out of the top slot is
    // the `aiwatchScore ?? 0` coalesce in the sort. A withheld/null Score must order LAST, below every
    // real Score. (Note: this does NOT protect against a shallow-history agent with an *inflated* non-null
    // Score — that #402 risk is procedural-only post-#1027; see the comment in fallback.ts.)
    const services = agentServices.map(s =>
      s.id === 'junie' ? { ...s, aiwatchScore: null } : s, // junie was 95 → now null
    )
    const result = getFallbacks('claudecode', 'agent', services)
    expect(result[0].name).toBe('Cursor') // 99
    expect(result[1].name).toBe('GitHub Copilot') // 78 — junie(null) no longer in the top-2
    expect(result.find(f => f.name === 'Junie')).toBeUndefined()
  })

  it('Score ties keep both peers eligible (order is stable but the tie is not dropped)', () => {
    // The one ambiguity the collapse introduces: two agents at an equal Score. V8 sort is stable so the
    // input order is preserved, but the contract that matters is that BOTH tied peers remain candidates
    // (a tie must not silently drop one). copilot & junie both 88 here.
    const services = agentServices.map(s =>
      s.id === 'copilot' || s.id === 'junie' ? { ...s, aiwatchScore: 88 } : s,
    )
    const result = getFallbacks('claudecode', 'agent', services)
    expect(result[0].name).toBe('Cursor') // 99 still first
    expect(['GitHub Copilot', 'Junie']).toContain(result[1].name) // one of the tied 88s takes slot 2
  })

  it('every agent resolves to tier 11 (no residual 12/13 sub-tiers)', () => {
    for (const id of ['claudecode', 'codex', 'cursor', 'windsurf', 'copilot', 'junie']) {
      expect(tierFor(id)).toBe(11)
    }
  })
})

// #1682 — Score evidence read from live /api/status/cached on 2026-10-12: Windsurf scored 100 / high on
// incidents30d 0 and no probe (responsivenessStatus 'unsupported'), ahead of every peer.
describe('#1682 — a Score backed by no incident and no probe does not take a fallback slot over candidates with evidence', () => {
  const evidence = (incidents30d: number, responsivenessStatus: string) =>
    ({ scoreMetrics: { incidents30d }, scoreBreakdown: { responsivenessStatus } })
  const agent = (id: string, name: string, aiwatchScore: number, over: Record<string, unknown> = {}) =>
    ({ id, category: 'agent', name, status: 'operational', aiwatchScore, scoreConfidence: 'high' as const, incidents: [], ...evidence(4, 'unsupported'), ...over })
  const windsurf = agent('windsurf', 'Windsurf (Devin Desktop)', 100, evidence(0, 'unsupported'))
  const peers = [
    agent('codex', 'Codex', 76, evidence(7, 'available')),
    agent('copilot', 'GitHub Copilot', 85, evidence(4, 'unsupported')),
    agent('junie', 'Junie', 96, evidence(1, 'unsupported')),
  ]

  it('Claude Code affected → [Junie 96, GitHub Copilot 85], not Windsurf 100', () => {
    const source = agent('claudecode', 'Claude Code', 74, { status: 'down' })
    expect(getFallbacks('claudecode', 'agent', [source, windsurf, ...peers]).map(f => f.name)).toEqual(['Junie', 'GitHub Copilot'])
  })

  it('is still recommended when it is the only candidate left', () => {
    const source = agent('claudecode', 'Claude Code', 74, { status: 'down' })
    expect(getFallbacks('claudecode', 'agent', [source, windsurf]).map(f => f.name)).toEqual(['Windsurf (Devin Desktop)'])
  })

  it('sorts after candidates with evidence but ahead of a score-withheld one', () => {
    const withheld = agent('cursor', 'Cursor', 0, { aiwatchScore: null, scoreConfidence: 'low' as const })
    expect(orderForFallback([withheld, windsurf, peers[0]], 11).map(c => c.id)).toEqual(['codex', 'windsurf', 'cursor'])
  })

  it('zero incidents WITH a probe behind the Score keeps its Score rank', () => {
    const probed = agent('windsurf', 'Windsurf (Devin Desktop)', 100, evidence(0, 'available'))
    expect(orderForFallback([peers[2], probed], 11).map(c => c.id)).toEqual(['windsurf', 'junie'])
  })

  it('a probe with too little data, or an unreadable probe window, is not "no probe"', () => {
    for (const status of ['insufficient', 'unavailable']) {
      const probed = agent('windsurf', 'Windsurf (Devin Desktop)', 100, evidence(0, status))
      expect(orderForFallback([peers[2], probed], 11).map(c => c.id)).toEqual(['windsurf', 'junie'])
    }
  })

  it('Codex on a quiet feed keeps its rank: the Score counts incidents the feed no longer lists, and an inherited probe', () => {
    // Live shape: Codex's own feed array is empty after a quiet stretch, `latency` is null (it inherits
    // OpenAI's probe), yet its Score rests on 3 recorded incidents and a probe.
    const quiet = agent('codex', 'Codex', 90, { incidents: [], latency: null, ...evidence(3, 'available') })
    expect(orderForFallback([peers[2], quiet], 11).map(c => c.id)).toEqual(['junie', 'codex'])
    expect(orderForFallback([peers[1], quiet], 11).map(c => c.id)).toEqual(['codex', 'copilot'])
  })

  it('a candidate with an incident in the window but no probe keeps its Score rank', () => {
    expect(orderForFallback([peers[1], peers[2]], 11).map(c => c.id)).toEqual(['junie', 'copilot'])
  })

  it('absent score evidence means unknown, never uncorroborated', () => {
    const bare = { id: 'windsurf', aiwatchScore: 100, scoreConfidence: 'high' }
    expect(orderForFallback([peers[2], bare], 11).map(c => c.id)).toEqual(['windsurf', 'junie'])
  })

  it('a candidate whose number the coverage gate withholds sinks and leaves the others\' order as it was (#2061)', () => {
    const [a, b, m] = [agent('junie', 'Junie', 96), agent('copilot', 'GitHub Copilot', 85), agent('cursor', 'Cursor', 80, { scoreConfidence: 'medium' as const })]
    const gated = agent('windsurf', 'Windsurf (Devin Desktop)', 0, { aiwatchScore: null })
    const without = orderForFallback([a, b, m], 11).map(c => c.id)
    expect(orderForFallback([gated, a, b, m], 11).map(c => c.id)).toEqual([...without, 'windsurf'])
    expect(orderForFallback([gated], 11).map(c => c.id)).toEqual(['windsurf'])
  })

  it('a score-withheld candidate with the same evidence is not moved ahead of other score-withheld ones', () => {
    const withheld = (id: string, over: Record<string, unknown>) => agent(id, id, 0, { aiwatchScore: null, scoreConfidence: 'low' as const, ...over })
    const [first, second] = [withheld('cursor', evidence(4, 'unsupported')), withheld('copilot', evidence(0, 'unsupported'))]
    expect(orderForFallback([first, second], 11).map(c => c.id)).toEqual(['cursor', 'copilot'])
  })
})

describe('EXCLUDE_FALLBACK', () => {
  it('contains inference/infra services but not voice or embeddings services', () => {
    expect(EXCLUDE_FALLBACK).toContain('replicate')
    expect(EXCLUDE_FALLBACK).toContain('huggingface')
    expect(EXCLUDE_FALLBACK).not.toContain('voyageai')
    expect(EXCLUDE_FALLBACK).toContain('modal')
    expect(EXCLUDE_FALLBACK).not.toContain('elevenlabs')
    expect(EXCLUDE_FALLBACK).not.toContain('assemblyai')
    expect(EXCLUDE_FALLBACK).not.toContain('deepgram')
  })

  it('does not exclude coding agent services', () => {
    expect(EXCLUDE_FALLBACK).not.toContain('copilot')
    expect(EXCLUDE_FALLBACK).not.toContain('cursor')
    expect(EXCLUDE_FALLBACK).not.toContain('claudecode')
    expect(EXCLUDE_FALLBACK).not.toContain('windsurf')
  })

  it('#756 — does not exclude the image-generation siblings (Stability + FLUX)', () => {
    expect(EXCLUDE_FALLBACK).not.toContain('stability')
    expect(EXCLUDE_FALLBACK).not.toContain('bfl')
  })
})

describe('#756 image fallback sub-tier (Stability ↔ FLUX)', () => {
  const svc = (id: string, name: string, status = 'operational', aiwatchScore = 90) =>
    ({ id, name, category: 'api', status, aiwatchScore })

  it('a degraded image service recommends its image sibling over an LLM/voice service', () => {
    const services = [
      svc('bfl', 'Black Forest Labs (FLUX)', 'down'),
      svc('stability', 'Stability AI', 'operational', 88),
      svc('claude', 'Claude API', 'operational', 95),
      svc('elevenlabs', 'ElevenLabs', 'operational', 92),
    ]
    const result = getFallbacks('bfl', 'api', services)
    expect(result[0].name).toBe('Stability AI') // Tier 7 dist 0 beats any LLM/voice tier
  })

  it('is symmetric — Stability recommends FLUX', () => {
    const services = [
      svc('stability', 'Stability AI', 'down'),
      svc('bfl', 'Black Forest Labs (FLUX)', 'operational', 84),
      svc('claude', 'Claude API', 'operational', 95),
    ]
    const result = getFallbacks('stability', 'api', services)
    expect(result[0].name).toBe('Black Forest Labs (FLUX)')
  })
})

describe('#857 vector fallback sub-tier (Pinecone ↔ turbopuffer)', () => {
  const svc = (id: string, name: string, status = 'operational', aiwatchScore: number | null = 90) =>
    ({ id, name, category: 'api', status, aiwatchScore })

  it('#857 — pinecone is no longer in EXCLUDE_FALLBACK (vector sibling added)', () => {
    expect(EXCLUDE_FALLBACK).not.toContain('pinecone')
    expect(EXCLUDE_FALLBACK).not.toContain('turbopuffer')
    expect(API_TIER.pinecone).toBe(8)
    expect(API_TIER.turbopuffer).toBe(8)
    expect(tierLabelFor(8)).toBe('Vector')
  })

  it('a down vector DB recommends its vector sibling over an LLM/voice service', () => {
    const services = [
      svc('pinecone', 'Pinecone', 'down'),
      svc('turbopuffer', 'turbopuffer', 'operational', null), // score may be null; still recommended
      svc('claude', 'Claude API', 'operational', 95),
      svc('elevenlabs', 'ElevenLabs', 'operational', 92),
    ]
    const result = getFallbacks('pinecone', 'api', services)
    expect(result[0].name).toBe('turbopuffer') // Tier 8 dist 0 beats any LLM/voice tier, even with a null score
  })

  it('is symmetric — a down turbopuffer recommends Pinecone', () => {
    const services = [
      svc('turbopuffer', 'turbopuffer', 'down', null),
      svc('pinecone', 'Pinecone', 'operational', 80),
      svc('claude', 'Claude API', 'operational', 95),
    ]
    const result = getFallbacks('turbopuffer', 'api', services)
    expect(result[0].name).toBe('Pinecone')
  })
})

describe('#859 specialized sub-tier does not bleed cross-tier for its 2nd recommendation', () => {
  const svc = (id: string, name: string, tierNote: string, status = 'operational', aiwatchScore = 90) =>
    ({ id, name, category: 'api', status, aiwatchScore, tierNote })

  it('isSpecializedSubTier: LLM tiers 1-3 false, sub-tiers 4-8 true, agents/apps false', () => {
    expect([1, 2, 3].every(t => !isSpecializedSubTier(t))).toBe(true)
    expect([4, 5, 6, 7, 8].every(t => isSpecializedSubTier(t))).toBe(true)
    expect(isSpecializedSubTier(11)).toBe(false) // CLI agent
    expect(isSpecializedSubTier(21)).toBe(false) // app
    expect(isSpecializedSubTier(99)).toBe(false) // unknown fallthrough
  })

  it('image (Stability, T7) down → only its image sibling, NOT an observability service', () => {
    // Before #859: getFallbacks filled the 2nd slot with Langfuse (T6, distance 1) — an observability
    // tool recommended as an image-gen alternative. Now the sub-tier is capped to same-tier.
    const services = [
      svc('stability', 'Stability AI', 'image', 'down'),
      svc('bfl', 'Black Forest Labs (FLUX)', 'image', 'operational', 84),
      svc('langfuse', 'Langfuse', 'observability', 'operational', 99), // highest score, adjacent tier
      svc('helicone', 'Helicone', 'observability', 'operational', 97),
    ]
    const result = getFallbacks('stability', 'api', services)
    expect(result.map(r => r.name)).toEqual(['Black Forest Labs (FLUX)']) // ONLY the image sibling
  })

  it('video (Runway, T5) down → only Luma, NOT a cross-tier service', () => {
    const services = [
      svc('runway', 'Runway', 'video', 'down'),
      svc('luma', 'Luma (Dream Machine)', 'video', 'operational', 70),
      svc('langfuse', 'Langfuse', 'observability', 'operational', 99),
      svc('claude', 'Claude API', 'llm', 'operational', 95),
    ]
    const result = getFallbacks('runway', 'api', services)
    expect(result.map(r => r.name)).toEqual(['Luma (Dream Machine)'])
  })

  it('observability (LangSmith, T6) down → its observability siblings only', () => {
    const services = [
      svc('langsmith', 'LangChain (LangSmith)', 'observability', 'down'),
      svc('helicone', 'Helicone', 'observability', 'operational', 88),
      svc('langfuse', 'Langfuse', 'observability', 'operational', 86),
      svc('claude', 'Claude API', 'llm', 'operational', 99),
    ]
    const result = getFallbacks('langsmith', 'api', services)
    expect(result.map(r => r.name).sort()).toEqual(['Helicone', 'Langfuse'])
  })

  it('REGRESSION: an LLM (T2) still gets cross-tier fill (behavior unchanged for tiers 1-3)', () => {
    // together (T2) with no other T2 present still recommends across LLM tiers (claude T1, openrouter T3).
    const services = [
      svc('together', 'Together AI', 'llm', 'down'),
      svc('claude', 'Claude API', 'llm', 'operational', 95),
      svc('openrouter', 'OpenRouter', 'llm', 'operational', 80),
    ]
    const result = getFallbacks('together', 'api', services)
    expect(result.map(r => r.name)).toEqual(['Claude API', 'OpenRouter']) // cross-tier fill intact
  })
})

// #403 — pin the warn-once behavior for the silent-fallback hardening helpers.
// These tests use unique synthetic ids per test (not real service ids) so the module-scope
// warned-set never collides between tests, even if vitest runs them in shared module scope.
describe('tierFor (#403 warn-once helper)', () => {
  let warnSpy: ReturnType<typeof vi.spyOn>
  beforeEach(() => { warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {}) })
  afterEach(() => { warnSpy.mockRestore() })

  it('returns the mapped tier for a known service id (no warning)', () => {
    expect(tierFor('claude')).toBe(API_TIER.claude)
    expect(warnSpy).not.toHaveBeenCalled()
  })

  it('returns 99 and warns once for an unknown service id', () => {
    const fakeId = '__test_warn_once_unknown_a__'
    expect(tierFor(fakeId)).toBe(99)
    expect(warnSpy).toHaveBeenCalledTimes(1)
    expect(warnSpy.mock.calls[0][0]).toContain(fakeId)
  })

  it('repeated calls for the same unknown id do not re-warn', () => {
    const fakeId = '__test_warn_once_unknown_b__'
    tierFor(fakeId)
    tierFor(fakeId)
    tierFor(fakeId)
    expect(warnSpy).toHaveBeenCalledTimes(1)
  })

  it('warns separately for each distinct unknown id (not silenced globally)', () => {
    tierFor('__test_warn_once_unknown_c1__')
    tierFor('__test_warn_once_unknown_c2__')
    expect(warnSpy).toHaveBeenCalledTimes(2)
  })
})

describe('tierLabelFor (#403)', () => {
  let warnSpy: ReturnType<typeof vi.spyOn>
  beforeEach(() => { warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {}) })
  afterEach(() => { warnSpy.mockRestore() })

  it('returns the mapped label for a known tier (no warning)', () => {
    expect(tierLabelFor(1)).toBe('LLM')
    expect(tierLabelFor(11)).toBe('Coding Agent') // #1027 — single agent tier
    expect(warnSpy).not.toHaveBeenCalled()
  })

  it('returns undefined and warns once for an unknown tier', () => {
    // Using 9999 instead of 99 — 99 is the API_TIER fallback sentinel and a future change might
    // legitimately add a TIER_LABEL[99] = "Unknown". A clearly-unmapped tier number stays unmapped.
    expect(tierLabelFor(9999)).toBeUndefined()
    expect(warnSpy).toHaveBeenCalledTimes(1)
    expect(warnSpy.mock.calls[0][0]).toContain('9999')
  })

  it('repeated calls for the same unknown tier do not re-warn', () => {
    tierLabelFor(8888)
    tierLabelFor(8888)
    expect(warnSpy).toHaveBeenCalledTimes(1)
  })
})

describe('getGroupedFallbacks (#781) — per-category structure + perGroup parity', () => {
  const svcs = [
    { id: 'claude', category: 'api', name: 'Claude API', status: 'degraded', aiwatchScore: 80 },
    { id: 'claudeai', category: 'app', name: 'claude.ai', status: 'down', aiwatchScore: 60 },
    { id: 'claudecode', category: 'agent', name: 'Claude Code', status: 'degraded', aiwatchScore: 70 },
    { id: 'openai', category: 'api', name: 'OpenAI API', status: 'operational', aiwatchScore: 90 },
    { id: 'gemini', category: 'api', name: 'Gemini API', status: 'operational', aiwatchScore: 63 },
    { id: 'chatgpt', category: 'app', name: 'ChatGPT', status: 'operational', aiwatchScore: 85 },
    { id: 'codex', category: 'agent', name: 'Codex', status: 'operational', aiwatchScore: 75 },
  ]

  it('single-category incident → ONE group with the top-2 alternatives (flat parity)', () => {
    const groups = getGroupedFallbacks(['claude'], svcs)
    expect(groups).toHaveLength(1)
    expect(groups[0].fallbacks.map(f => f.name)).toEqual(['OpenAI API', 'Gemini API'])
  })

  it('multi-category incident → one group per category, ONE alternative each (dashboard parity)', () => {
    const groups = getGroupedFallbacks(['claude', 'claudeai', 'claudecode'], svcs)
    const byLabel = Object.fromEntries(groups.map(g => [g.label, g.fallbacks.map(f => f.name)]))
    expect(byLabel['LLM']).toEqual(['OpenAI API'])
    expect(byLabel['AI Apps']).toEqual(['ChatGPT'])
    expect(byLabel['Coding Agent']).toEqual(['Codex']) // #1027 — claudecode/codex share tier 11 → 'Coding Agent'
  })

  it('excludes operational / EXCLUDE_FALLBACK affected services from anchoring a group', () => {
    const groups = getGroupedFallbacks(['claude', 'openai'], svcs)
    expect(groups).toHaveLength(1)
    expect(groups[0].label).toBe('LLM')
  })

  it('buildGroupedFallbackText renders the groups (multi-category → labeled lines)', () => {
    const text = buildGroupedFallbackText(['claude', 'claudecode'], svcs)
    expect(text).toContain('👉 Suggested fallback:')
    expect(text).toContain('LLM: OpenAI API')
    expect(text).toContain('Coding Agent: Codex') // #1027 — claudecode/codex tier 11 → 'Coding Agent'
  })

  // #1186 — perGroup=1 (a multi-category incident) is the ONLY place the high/medium tiebreak actually
  // decides WHICH single service gets recommended — everywhere else (perGroup=2) both survive
  // regardless of order. A 1-high/1-medium pool always ties at virtual position 0.5 (see
  // orderForFallback's doc comment), so this is the direct, load-bearing test of that tiebreak against
  // the SHIPPED implementation, not just the underlying orderForFallback unit.
  it('#1186 — perGroup=1: a genuine high-vs-medium tie resolves to high, even when medium scores higher', () => {
    // claude and gemini are BOTH tier 1 (same tier distance from the openai anchor, also tier 1) — a
    // genuine same-tier-distance tie. An earlier version of this test used xai (tier 2) as the medium
    // candidate against gemini (tier 1): tier DISTANCE alone (0 vs 1) already decided that case
    // regardless of confidence, so it passed for the wrong reason — it would have passed even with the
    // pre-#1186 raw-Score sort. This version isolates the confidence tiebreak from tier distance.
    const tieSvcs = [
      { id: 'openai', category: 'api', name: 'OpenAI API', status: 'degraded', aiwatchScore: 80, scoreConfidence: 'high' as const },
      { id: 'claude', category: 'api', name: 'Claude API', status: 'operational', aiwatchScore: 70, scoreConfidence: 'high' as const },
      { id: 'gemini', category: 'api', name: 'Gemini API', status: 'operational', aiwatchScore: 95, scoreConfidence: 'medium' as const },
      { id: 'claudeai', category: 'app', name: 'claude.ai', status: 'down', aiwatchScore: 60, scoreConfidence: 'high' as const },
      { id: 'chatgpt', category: 'app', name: 'ChatGPT', status: 'operational', aiwatchScore: 85, scoreConfidence: 'high' as const },
    ]
    // Multi-category (openai=LLM, claudeai=App) → perGroup collapses to 1.
    const groups = getGroupedFallbacks(['openai', 'claudeai'], tieSvcs)
    const byLabel = Object.fromEntries(groups.map(g => [g.label, g.fallbacks.map(f => f.name)]))
    // gemini (medium, 95) would win on raw Score alone — the tiebreak must still pick claude (high, 70).
    expect(byLabel['LLM']).toEqual(['Claude API'])
    expect(byLabel['AI Apps']).toEqual(['ChatGPT'])
  })
})

describe('#1062 facet B — capability routing on a secondary-component outage', () => {
  // A multi-capability service whose per-component snapshot shows ONLY a secondary surface degraded.
  const openai = (comps: Array<{ name: string; status: string }> | undefined) => ({ id: 'openai', category: 'api', name: 'OpenAI API', status: 'down', aiwatchScore: 72, components: comps })
  const pool = [
    { id: 'claude', category: 'api', name: 'Claude API', status: 'operational', aiwatchScore: 95 },
    { id: 'gemini', category: 'api', name: 'Gemini API', status: 'operational', aiwatchScore: 90 },
    { id: 'stability', category: 'api', name: 'Stability AI', status: 'operational', aiwatchScore: 70 },
    { id: 'bfl', category: 'api', name: 'Black Forest Labs (FLUX)', status: 'operational', aiwatchScore: 65 },
    { id: 'runway', category: 'api', name: 'Runway', status: 'operational', aiwatchScore: 60 },
    { id: 'luma', category: 'api', name: 'Luma (Dream Machine)', status: 'operational', aiwatchScore: 55 },
    { id: 'elevenlabs', category: 'api', name: 'ElevenLabs', status: 'operational', aiwatchScore: 80 },
    { id: 'deepgram', category: 'api', name: 'Deepgram', status: 'operational', aiwatchScore: 85 },
    { id: 'assemblyai', category: 'api', name: 'AssemblyAI', status: 'operational', aiwatchScore: 90 },
  ]

  // #1698 — OpenRouter publishes TTS and STT as separate components, with its REAL names.
  describe('openrouter (#1698) — a TTS-only or STT-only outage recommends that half of the Voice tier', () => {
    const names = ['Chat (/api/v1/chat/completions)', 'Video (/api/v1/videos)', 'Image (/api/v1/image)', 'TTS (/api/v1/audio/speech)', 'STT (/api/v1/audio/transcriptions)', 'Embeddings (/api/v1/embeddings)']
    const openrouter = (down: string[]) => ({
      id: 'openrouter', category: 'api', name: 'OpenRouter', status: 'degraded', aiwatchScore: 83,
      components: names.map((name) => ({ name, status: down.some((d) => name.startsWith(d)) ? 'degraded' : 'operational' })),
    })
    const recommended = (down: string[], candidates = pool) => getFallbacks('openrouter', 'api', [openrouter(down), ...candidates]).map((f) => f.name)

    it('TTS down → text-to-speech services only', () => {
      expect(recommended(['TTS'])).not.toContain('AssemblyAI')
      expect(recommended(['TTS'])).toContain('ElevenLabs')
    })
    it('STT down → speech-to-text services only', () => {
      const ttsFirst = pool.map((p) => (p.id === 'elevenlabs' ? { ...p, aiwatchScore: 99 } : p))
      expect(recommended(['STT'], ttsFirst)).not.toContain('ElevenLabs')
      expect(recommended(['STT'], ttsFirst)).toContain('AssemblyAI')
    })
    it('both down → the whole Voice tier', () => {
      expect(recommended(['TTS', 'STT'])).toEqual(['AssemblyAI', 'Deepgram'])
    })
    it('a concurrent general-audio outage (OpenAI Audio) gets its own group', () => {
      const audio = openai([{ name: 'Chat Completions', status: 'operational' }, { name: 'Audio', status: 'degraded' }])
      const groups = getGroupedFallbacks(['openai', 'openrouter'], [audio, openrouter(['TTS']), ...pool])
      expect(groups.map((g) => g.label)).toEqual(['Audio / speech', 'Text to speech'])
    })
    it('both halves down shares one group with a concurrent general-audio outage', () => {
      const audio = openai([{ name: 'Chat Completions', status: 'operational' }, { name: 'Audio', status: 'degraded' }])
      const groups = getGroupedFallbacks(['openai', 'openrouter'], [audio, openrouter(['TTS', 'STT']), ...pool])
      expect(groups.map((g) => [g.label, g.fallbacks.length])).toEqual([['Audio / speech', 2]])
    })
    it('the routed group is labelled by the half that is down', () => {
      const groups = getGroupedFallbacks(['openrouter'], [openrouter(['TTS']), ...pool])
      expect(groups.map((g) => g.label)).toEqual(['Text to speech'])
    })
  })

  // #761 — Mistral joins this path (its Nuxt page now yields components[]). Pinned with Mistral's REAL
  // component names, so a rename upstream fails here rather than silently reverting to LLM peers.
  describe('mistral (#761) — the Nuxt-derived snapshot drives the same routing', () => {
    const mistralPool = [
      { id: 'cohere', category: 'api', name: 'Cohere API', status: 'operational', aiwatchScore: 95 },
      { id: 'cerebras', category: 'api', name: 'Cerebras Inference', status: 'operational', aiwatchScore: 95 },
      ...pool.filter((p) => ['assemblyai', 'elevenlabs', 'deepgram'].includes(p.id)),
    ]
    const mistral = (comps: Array<{ name: string; status: string }>) => ({
      id: 'mistral', category: 'api', name: 'Mistral API', status: 'degraded', aiwatchScore: 88, components: comps,
    })
    const allOperational = [
      'Chat Completions API', 'Embeddings API', 'OCR API', 'Agents API', 'Conversations API', 'Audio API',
      'Integrations API', 'Files API', 'Batch API', 'Workflows API', 'AI Registry Prompts API', 'AI Registry Skills API',
    ].map((name) => ({ name, status: 'operational' }))
    const only = (name: string) => allOperational.map((c) => (c.name === name ? { ...c, status: 'degraded' } : c))

    it('routes an Audio-API-only outage to the Voice tier (the case #1062 reported)', () => {
      const svc = mistral(only('Audio API'))
      expect(routingTier(svc)).toBe(CAPABILITY_TIER.audio)
      const groups = getGroupedFallbacks(['mistral'], [svc, ...mistralPool])
      expect(groups).toHaveLength(1)
      expect(groups[0].label).toBe('Audio / speech')
      expect(groups[0].fallbacks.map((f) => f.name)).not.toContain('Cohere API') // never an LLM peer
    })

    it('routes an Embeddings-API-only outage to the Embeddings tier (#880), never an LLM peer', () => {
      const svc = mistral(only('Embeddings API'))
      expect(routingTier(svc)).toBe(CAPABILITY_TIER.embeddings)
      const embeddingsPool = [
        { id: 'voyageai', category: 'api', name: 'Voyage AI', status: 'operational', aiwatchScore: 80 },
        { id: 'jina', category: 'api', name: 'Jina AI', status: 'operational', aiwatchScore: 70 },
      ]
      const groups = getGroupedFallbacks(['mistral'], [svc, ...mistralPool, ...embeddingsPool])
      expect(groups).toHaveLength(1)
      expect(groups[0].label).toBe('Embeddings')
      expect(groups[0].fallbacks.map((f) => f.name)).toEqual(['Voyage AI', 'Jina AI'])
    })

    it('falls back to normal LLM peers when the primary surface is degraded', () => {
      const svc = mistral(only('Chat Completions API'))
      expect(routingTier(svc)).toBeNull()
      const groups = getGroupedFallbacks(['mistral'], [svc, ...mistralPool])
      expect(groups[0].label).toBe('LLM')
      expect(groups[0].fallbacks.map((f) => f.name)).toContain('Cohere API')
    })

    it('does NOT route when two distinct secondary capabilities are degraded (ambiguous)', () => {
      const svc = mistral(allOperational.map((c) =>
        c.name === 'Audio API' || c.name === 'Embeddings API' ? { ...c, status: 'degraded' } : c))
      expect(routingTier(svc)).toBeNull()
      expect(getGroupedFallbacks(['mistral'], [svc, ...mistralPool])[0].label).toBe('LLM')
    })
  })

  describe('capabilityOfComponent — component name → capability', () => {
    it('maps modality component names to their capability; anything else is the primary llm', () => {
      expect(capabilityOfComponent('Images')).toBe('image')
      expect(capabilityOfComponent('Sora')).toBe('video')
      expect(capabilityOfComponent('Audio')).toBe('audio')
      expect(capabilityOfComponent('Realtime')).toBe('realtime')
      expect(capabilityOfComponent('Embeddings')).toBe('embeddings')
      expect(capabilityOfComponent('Chat Completions')).toBe('llm')
      expect(capabilityOfComponent('Responses')).toBe('llm')
      expect(capabilityOfComponent('Login')).toBe('llm')
    })
  })

  describe('routingTier — when to route / suppress / default', () => {
    const svc = (comps: Array<{ name: string; status: string }> | undefined) => ({ id: 'openai', category: 'api', name: 'OpenAI API', status: 'down', components: comps })
    it('routes a single secondary-capability outage to that capability tier', () => {
      expect(routingTier(svc([{ name: 'Chat Completions', status: 'operational' }, { name: 'Images', status: 'down' }]))).toBe(7)
      expect(routingTier(svc([{ name: 'Chat Completions', status: 'operational' }, { name: 'Sora', status: 'down' }]))).toBe(5)
      expect(routingTier(svc([{ name: 'Chat Completions', status: 'operational' }, { name: 'Audio', status: 'degraded' }]))).toBe(4)
    })
    it('suppresses (-1) a secondary capability with no peer tier (realtime)', () => {
      expect(routingTier(svc([{ name: 'Chat Completions', status: 'operational' }, { name: 'Realtime', status: 'down' }]))).toBe(-1)
    })
    it('routes an embeddings-only outage to the Embeddings tier (#880)', () => {
      expect(routingTier(svc([{ name: 'Chat Completions', status: 'operational' }, { name: 'Embeddings', status: 'down' }]))).toBe(9)
    })
    it('defaults (null) when the primary llm surface is degraded, or ambiguous/absent signal', () => {
      // primary among the degraded → LLM peers, not a modality reroute
      expect(routingTier(svc([{ name: 'Chat Completions', status: 'down' }, { name: 'Images', status: 'down' }]))).toBeNull()
      // ≥2 distinct secondary capabilities → ambiguous, don't guess
      expect(routingTier(svc([{ name: 'Images', status: 'down' }, { name: 'Audio', status: 'down' }]))).toBeNull()
      // no per-component signal
      expect(routingTier(svc(undefined))).toBeNull()
      expect(routingTier(svc([]))).toBeNull()
      expect(routingTier(undefined)).toBeNull()
    })
  })

  it('OpenAI Images-only outage → recommends the Image tier (Stability/FLUX), NOT LLM peers', () => {
    const services = [openai([{ name: 'Chat Completions', status: 'operational' }, { name: 'Images', status: 'down' }]), ...pool]
    const result = getFallbacks('openai', 'api', services)
    expect(result).toEqual([{ name: 'Stability AI', score: 70 }, { name: 'Black Forest Labs (FLUX)', score: 65 }])
    expect(result.find(f => f.name === 'Claude API')).toBeUndefined()
  })

  it('OpenAI Sora-only outage → recommends the Video tier (Runway/Luma)', () => {
    const services = [openai([{ name: 'Chat Completions', status: 'operational' }, { name: 'Sora', status: 'down' }]), ...pool]
    expect(getFallbacks('openai', 'api', services)).toEqual([{ name: 'Runway', score: 60 }, { name: 'Luma (Dream Machine)', score: 55 }])
  })

  it('OpenAI Audio-only outage → recommends the Voice tier (top-2 by Score; NOT STT/TTS-gated)', () => {
    // OpenAI's 'Audio' names neither half, so capabilityTagsOf leaves it untagged: all 3 Voice
    // services are eligible and it reduces to top-2 by Score. AssemblyAI(90) > Deepgram(85) > ElevenLabs(80).
    // Exact assertion (not `.every`, which passes vacuously on []) so an audio-route regression to empty fails.
    const services = [openai([{ name: 'Chat Completions', status: 'operational' }, { name: 'Audio', status: 'down' }]), ...pool]
    expect(getFallbacks('openai', 'api', services)).toEqual([{ name: 'AssemblyAI', score: 90 }, { name: 'Deepgram', score: 85 }])
  })

  it('OpenAI Realtime-only outage → SUPPRESSED (no peer tier), not an LLM peer', () => {
    const services = [openai([{ name: 'Chat Completions', status: 'operational' }, { name: 'Realtime', status: 'down' }]), ...pool]
    expect(getFallbacks('openai', 'api', services)).toEqual([])
  })

  it('Cohere embeddings-only outage → recommends the Embeddings tier (Voyage/Jina), not LLM peers (#880)', () => {
    const cohere = { id: 'cohere', category: 'api', name: 'Cohere API', status: 'down', aiwatchScore: 76,
      components: [{ name: 'Coral', status: 'operational' }, { name: 'embeddings', status: 'down' }] }
    const embeddings = [
      { id: 'voyageai', category: 'api', name: 'Voyage AI', status: 'operational', aiwatchScore: 80 },
      { id: 'jina', category: 'api', name: 'Jina AI', status: 'operational', aiwatchScore: 70 },
    ]
    expect(getFallbacks('cohere', 'api', [cohere, ...pool, ...embeddings])).toEqual([{ name: 'Voyage AI', score: 80 }, { name: 'Jina AI', score: 70 }])
  })

  it('OpenAI whole-API outage (primary degraded) → falls back to LLM peers (default, unchanged)', () => {
    const services = [openai([{ name: 'Chat Completions', status: 'down' }, { name: 'Images', status: 'down' }]), ...pool]
    expect(getFallbacks('openai', 'api', services)).toEqual([{ name: 'Claude API', score: 95 }, { name: 'Gemini API', score: 90 }])
  })

  it('a service without components[] is unaffected (Mistral-style, #761) — default LLM peers', () => {
    const mistral = { id: 'mistral', category: 'api', name: 'Mistral API', status: 'down', aiwatchScore: 76 }
    const result = getFallbacks('mistral', 'api', [mistral, ...pool])
    // mistral is tier 1 → same-tier LLM peers; routing is a no-op with no components
    expect(result.map(f => f.name)).toEqual(['Claude API', 'Gemini API'])
  })

  describe('getGroupedFallbacks — routed group is LABELLED by the capability tier', () => {
    it('labels a routed OpenAI-Images outage by CAPABILITY ("Image generation"), not the LLM tier, + tags capability', () => {
      const services = [openai([{ name: 'Chat Completions', status: 'operational' }, { name: 'Images', status: 'down' }]), ...pool]
      const groups = getGroupedFallbacks(['openai'], services)
      expect(groups).toHaveLength(1)
      expect(groups[0].label).toBe('Image generation') // #1062 facet B — self-describing (not bare "Image")
      expect(groups[0].capability).toBe('image')
      expect(groups[0].fallbacks.map(f => f.name)).toEqual(['Stability AI', 'Black Forest Labs (FLUX)'])
    })
    it('effectiveTierFor returns the routed tier for a secondary outage, else the service tier', () => {
      expect(effectiveTierFor(openai([{ name: 'Chat Completions', status: 'operational' }, { name: 'Images', status: 'down' }]))).toBe(7)
      expect(effectiveTierFor(openai([{ name: 'Chat Completions', status: 'down' }]))).toBe(1) // primary → own tier
      expect(CAPABILITY_TIER).toEqual({ image: 7, video: 5, audio: 4, embeddings: 9 })
    })

    // A SUPPRESSED anchor (Realtime-only OpenAI) has effectiveTierFor = its own LLM tier, so its group
    // key is `api:LLM`. It must NOT reserve that key: a genuinely-LLM-down sibling (mistral) sharing the
    // key must still get its LLM group, regardless of order. (Pre-fix, `seen.add` before the empty check
    // dropped the sibling's group when the suppressed anchor came first.)
    const suppressedOpenai = { id: 'openai', category: 'api', name: 'OpenAI API', status: 'down', aiwatchScore: 72,
      components: [{ name: 'Chat Completions', status: 'operational' }, { name: 'Realtime', status: 'down' }] }
    const mistralDown = { id: 'mistral', category: 'api', name: 'Mistral API', status: 'down', aiwatchScore: 76 }

    it('a suppressed anchor does not steal a later LLM sibling\'s group (suppressed ordered FIRST)', () => {
      const services = [suppressedOpenai, mistralDown, ...pool]
      const groups = getGroupedFallbacks(['openai', 'mistral'], services)
      // openai realtime → suppressed (no group). mistral (LLM) → its LLM group survives.
      expect(groups).toHaveLength(1)
      expect(groups[0].label).toBe('LLM')
      expect(groups[0].fallbacks.map(f => f.name)).toContain('Claude API')
    })

    it('a suppressed anchor does not steal a later LLM sibling\'s group (suppressed ordered LAST)', () => {
      const groups = getGroupedFallbacks(['mistral', 'openai'], [mistralDown, suppressedOpenai, ...pool])
      expect(groups).toHaveLength(1)
      expect(groups[0].label).toBe('LLM')
    })

    it('a routed Image outage + an LLM outage yield TWO groups (perGroup=1 each), suppressed one not counted', () => {
      const imagesOpenai = openai([{ name: 'Chat Completions', status: 'operational' }, { name: 'Images', status: 'down' }])
      const groups = getGroupedFallbacks(['openai', 'mistral'], [imagesOpenai, mistralDown, ...pool])
      expect(groups.map(g => g.label).sort()).toEqual(['Image generation', 'LLM'])
      expect(groups.every(g => g.fallbacks.length === 1)).toBe(true) // perGroup=1 with 2 rendered groups
    })

    it('buildGroupedFallbackText (Discord render layer) emits the routed "Image generation:" label end-to-end', () => {
      // Proves the components signal is actually threaded through the render path callers use, not only
      // the pure getGroupedFallbacks — the objects passed here carry components[] like the real ScoredService.
      const imagesOpenai = openai([{ name: 'Chat Completions', status: 'operational' }, { name: 'Images', status: 'down' }])
      const text = buildGroupedFallbackText(['openai'], [imagesOpenai, ...pool])
      expect(text).toContain('Image generation: Stability AI')
      expect(text).not.toContain('LLM:')
    })
  })
})

describe('#1062 facet C — reverse: a dedicated capability service also recommends the multimodal provider', () => {
  const svc = (id: string, name: string, status = 'operational', aiwatchScore = 90) => ({ id, name, category: 'api', status, aiwatchScore })

  describe('isCapabilityProvider', () => {
    it('OpenAI provides image/video/audio (their tiers); not observability/vector/LLM tiers', () => {
      expect(isCapabilityProvider('openai', 7)).toBe(true)  // image
      expect(isCapabilityProvider('openai', 5)).toBe(true)  // video
      expect(isCapabilityProvider('openai', 4)).toBe(true)  // audio (Voice tier)
      expect(isCapabilityProvider('openai', 6)).toBe(false) // observability — no capability
      expect(isCapabilityProvider('openai', 8)).toBe(false) // vector — no capability
      expect(isCapabilityProvider('openai', 1)).toBe(false) // LLM tier itself
      expect(isCapabilityProvider('claude', 7)).toBe(false) // Claude has no image API
      expect(CAPABILITY_PROVIDERS).toEqual({ image: ['openai'], video: ['openai'], audio: ['openai'] })
    })
  })

  it('Stability (image) down → FLUX sibling FIRST, then OpenAI (DALL·E) — not Claude/other LLMs', () => {
    const services = [
      svc('stability', 'Stability AI', 'down'),
      svc('bfl', 'Black Forest Labs (FLUX)', 'operational', 84),
      svc('openai', 'OpenAI API', 'operational', 99),
      svc('claude', 'Claude API', 'operational', 95),
      svc('gemini', 'Gemini API', 'operational', 92),
    ]
    // FLUX (tier 7, dist 0) beats OpenAI (tier 1, dist 6) despite OpenAI's higher Score; Claude/Gemini excluded.
    expect(getFallbacks('stability', 'api', services)).toEqual([
      { name: 'Black Forest Labs (FLUX)', score: 84 },
      { name: 'OpenAI API', score: 99 },
    ])
  })

  it('Stability AND FLUX both down → OpenAI (the multimodal image provider) is offered', () => {
    const services = [
      svc('stability', 'Stability AI', 'down'),
      svc('bfl', 'Black Forest Labs (FLUX)', 'down'),
      svc('openai', 'OpenAI API', 'operational', 99),
      svc('claude', 'Claude API', 'operational', 95),
    ]
    expect(getFallbacks('stability', 'api', services)).toEqual([{ name: 'OpenAI API', score: 99 }])
  })

  it('Runway (video) down → Luma sibling first, then OpenAI (Sora)', () => {
    const services = [
      svc('runway', 'Runway', 'down'),
      svc('luma', 'Luma (Dream Machine)', 'operational', 80),
      svc('openai', 'OpenAI API', 'operational', 99),
    ]
    expect(getFallbacks('runway', 'api', services)).toEqual([
      { name: 'Luma (Dream Machine)', score: 80 },
      { name: 'OpenAI API', score: 99 },
    ])
  })

  it('ElevenLabs (voice) down → Deepgram sibling, then OpenAI (Audio); AssemblyAI still STT-excluded (facet A)', () => {
    const services = [
      svc('elevenlabs', 'ElevenLabs', 'down'),
      svc('deepgram', 'Deepgram', 'operational', 85),
      svc('assemblyai', 'AssemblyAI', 'operational', 90),
      svc('openai', 'OpenAI API', 'operational', 99),
    ]
    const names = getFallbacks('elevenlabs', 'api', services).map(f => f.name)
    expect(names).toContain('Deepgram')      // shares tts
    expect(names).toContain('OpenAI API')    // audio provider
    expect(names).not.toContain('AssemblyAI') // STT-only, no shared capability with TTS ElevenLabs
  })

  it('a DEGRADED OpenAI is NOT offered as an image alternative (its worst-of status already reflects a down component)', () => {
    const services = [
      svc('stability', 'Stability AI', 'down'),
      svc('bfl', 'Black Forest Labs (FLUX)', 'operational', 84),
      svc('openai', 'OpenAI API', 'degraded', 99), // e.g. its own Images is down → overall degraded → excluded
    ]
    expect(getFallbacks('stability', 'api', services)).toEqual([{ name: 'Black Forest Labs (FLUX)', score: 84 }])
  })

  it('does NOT widen non-capability specialized tiers (observability/vector) — LangSmith down offers only its siblings', () => {
    const services = [
      svc('langsmith', 'LangChain (LangSmith)', 'down'),
      svc('helicone', 'Helicone', 'operational', 80),
      svc('openai', 'OpenAI API', 'operational', 99),
    ]
    // tier 6 has no capability → OpenAI must NOT be pulled in.
    expect(getFallbacks('langsmith', 'api', services).map(f => f.name)).toEqual(['Helicone'])
  })
})


describe('#1119 — a ROUTED outage crosses the category boundary; a non-routed one never does', () => {
  // The live case: ChatGPT (category 'app') degraded ONLY on its "Image Generation" component. #1062
  // routed it to the Image tier correctly, but that tier lives in `api`, so the unconditional category
  // filter emptied the pool and the card rendered NO recommendation at all — while DeepSeek App, which
  // publishes no components[] and therefore never routes, still got claude.ai. Precision in our data
  // was reducing the recommendation to zero.
  const op = (id: string, category: string, name: string, score: number) =>
    ({ id, category, name, status: 'operational', aiwatchScore: score })
  const pool = [
    op('claudeai', 'app', 'claude.ai', 69),
    op('stability', 'api', 'Stability AI', 70),
    op('bfl', 'api', 'Black Forest Labs (FLUX)', 65),
    op('claude', 'api', 'Claude API', 95),
    op('gemini', 'api', 'Gemini API', 90),
    op('cursor', 'agent', 'Cursor', 88),
    // The Voice tier in full (all three members) — a partial tier would make the routed assertion below
    // an artifact of who was left out rather than what production would answer.
    op('elevenlabs', 'api', 'ElevenLabs', 72),
    op('deepgram', 'api', 'Deepgram', 68),
    op('assemblyai', 'api', 'AssemblyAI', 75),
  ]
  // ChatGPT's component names, for the ids services.ts configures.
  // Provenance note, not a guarantee: nothing in the repo binds these names to
  // those ids, so a provider rename is invisible to the suite. (#1175 gave chatgpt a componentsUrl;
  // before it, `components[]` carried only the subset summary.json's rotating window served that cycle.)
  const CHATGPT_COMPONENTS = [
    'Conversations', 'Connectors/Apps', 'Search', 'GPTs', 'Image Generation', 'Login', 'Agent',
    'Codex in ChatGPT Desktop', 'Voice mode', 'Deep Research', 'File uploads',
    'Sites', 'ChatGPT Work', // #1010 second pass — routing consequence pinned below
  ]
  const chatgpt = (degradedNames: string[]) => ({
    id: 'chatgpt', category: 'app', name: 'ChatGPT', status: 'degraded', aiwatchScore: 57,
    components: CHATGPT_COMPONENTS.map((name) => ({ name, status: degradedNames.includes(name) ? 'degraded' : 'operational' })),
  })

  it('ChatGPT Image-Generation-only outage reaches the api Image tier (was: no recommendation at all)', () => {
    const src = chatgpt(['Image Generation'])
    expect(routingTier(src)).toBe(CAPABILITY_TIER.image)
    expect(getFallbacks('chatgpt', 'app', [src, ...pool]).map(f => f.name))
      .toEqual(['Stability AI', 'Black Forest Labs (FLUX)'])
  })

  it('a component matching no capability regex co-degrading with a routed one suppresses the reroute (#1010)', () => {
    // The cost every adoption carries: `Sites` matches no COMPONENT_CAPABILITY regex, so it classifies
    // `llm`, widening `degraded` to {image, llm} — and routingTier only fires on a single capability.
    // Fail-safe (a missed reroute, never a wrong one), but real, so it is pinned rather than described.
    // The control on the same fixture is what makes this about `Sites` and not about the outage.
    expect(routingTier(chatgpt(['Image Generation', 'Sites']))).toBeNull()
    expect(routingTier(chatgpt(['Image Generation']))).toBe(CAPABILITY_TIER.image)
  })

  it('ChatGPT Voice-mode-only outage reaches the api Voice tier, crossing the app→api filter (#1175)', () => {
    // Recorded as a decision, not a side effect: a consumer-app reader whose ChatGPT voice chat is down
    // is offered developer voice APIs. Same mechanism as the Image case above — 'Voice mode' is the
    // second routable component in chatgpt's badge scope. Score-ranked, capped at 2, so the tier's
    // third member (Deepgram, 68) is cut — not absent from the pool.
    const src = chatgpt(['Voice mode'])
    expect(routingTier(src)).toBe(CAPABILITY_TIER.audio)
    expect(getFallbacks('chatgpt', 'app', [src, ...pool]).map(f => f.name))
      .toEqual(['AssemblyAI', 'ElevenLabs'])
  })

  it('the routed group is labelled by capability and holds the api services (Discord/RSS shape)', () => {
    const src = chatgpt(['Image Generation'])
    const groups = getGroupedFallbacks(['chatgpt'], [src, ...pool])
    expect(groups).toHaveLength(1)
    expect(groups[0].label).toBe('Image generation')
    expect(groups[0].capability).toBe('image')
    expect(groups[0].fallbacks.map(f => f.name)).toEqual(['Stability AI', 'Black Forest Labs (FLUX)'])
  })

  it('the routed pool does NOT admit the capability PROVIDER (no "ChatGPT image is down → try OpenAI API")', () => {
    // `CAPABILITY_PROVIDERS.image = ['openai']`, and before #1119 the category filter kept openai out
    // of an app source's pool entirely. The routed branch therefore uses the NON-widened tier pin:
    // facet C exists so a DEDICATED image service can offer OpenAI, not so a consumer app outage can
    // send a panicking user to a developer console run by the same provider, off the same status page.
    const src = chatgpt(['Image Generation'])
    const withOpenai = [src, ...pool.filter(s => s.id !== 'bfl'), op('openai', 'api', 'OpenAI API', 99)]
    expect(getFallbacks('chatgpt', 'app', withOpenai).map(f => f.name)).toEqual(['Stability AI'])
  })

  it('facet C still widens for a DEDICATED image source (Stability down → FLUX, then OpenAI)', () => {
    // The counterpart to the test above: the widening must survive where it was designed to apply.
    const services = [
      { id: 'stability', category: 'api', name: 'Stability AI', status: 'down', aiwatchScore: 70 },
      op('bfl', 'api', 'Black Forest Labs (FLUX)', 65),
      op('openai', 'api', 'OpenAI API', 99),
    ]
    expect(getFallbacks('stability', 'api', services).map(f => f.name))
      .toEqual(['Black Forest Labs (FLUX)', 'OpenAI API'])
  })

  it('two sources in DIFFERENT categories routing to the same capability yield ONE group, not two', () => {
    // openai (api) and chatgpt (app) read the SAME status page and share incident ids, so one image
    // incident routes both — alerts.ts and rss.ts pass both ids together. Keying the group by
    // `category:tierLabel` gave them two keys with identical contents: the recommendation rendered
    // twice AND `resolved.length` hit 2, collapsing perGroup 2→1 so FLUX silently disappeared.
    const cg = chatgpt(['Image Generation'])
    const oa = {
      id: 'openai', category: 'api', name: 'OpenAI API', status: 'degraded', aiwatchScore: 99,
      components: [{ name: 'Chat Completions', status: 'operational' }, { name: 'Images', status: 'degraded' }],
    }
    const groups = getGroupedFallbacks(['openai', 'chatgpt'], [cg, oa, ...pool])
    expect(groups).toHaveLength(1)
    expect(groups[0].label).toBe('Image generation')
    expect(groups[0].fallbacks.map(f => f.name)).toEqual(['Stability AI', 'Black Forest Labs (FLUX)'])
    expect(buildGroupedFallbackText(['openai', 'chatgpt'], [cg, oa, ...pool]))
      .toBe('👉 Suggested fallback:\nImage generation: Stability AI (Score 70) · Black Forest Labs (FLUX) (Score 65)')
  })

  it('a routed anchor and a PLAIN outage of the same tier keep SEPARATE pools', () => {
    // Deliberate, and it cost three review rounds to get right. Merging them (by capability, or by
    // specialized tier) looks tidier and saves a perGroup slot, but the two pools are NOT the same:
    // facet C admits `openai` for a plain Stability outage while the routed branch excludes it. A
    // merged group would therefore answer the routed ChatGPT anchor with "OpenAI API" — exactly what
    // `inSourceTier` prevents one level down — and which anchor won would be decided by array order.
    // Assert BOTH pools, in BOTH orders, so a future "let's merge these" edit fails loudly.
    const cg = chatgpt(['Image Generation'])
    const stabilityDown = { id: 'stability', category: 'api', name: 'Stability AI', status: 'down', aiwatchScore: 70 }
    const services = [cg, stabilityDown, op('bfl', 'api', 'Black Forest Labs (FLUX)', 65), op('openai', 'api', 'OpenAI API', 99), ...pool.filter(s => s.id !== 'stability' && s.id !== 'bfl')]
    for (const order of [['chatgpt', 'stability'], ['stability', 'chatgpt']]) {
      const groups = getGroupedFallbacks(order, services)
      // #1987 — both pools put FLUX first, so the cut shows the same item twice: one line, both labels.
      expect(groups).toEqual([expect.objectContaining({ label: 'Image + Image generation', capability: 'image' })])
      expect(groups[0].fallbacks.map(f => f.name)).toEqual(['Black Forest Labs (FLUX)'])
      // The plain group is the one facet C widens; the routed one must never reach OpenAI.
      expect(getFallbacks('stability', 'api', services).map(f => f.name)).toContain('OpenAI API')
      expect(getFallbacks('chatgpt', 'app', services).map(f => f.name)).not.toContain('OpenAI API')
    }
  })

  it('#1987 — the 2026-11-12 alert: routed OpenAI Images + plain Image outages show Stability AI once, not under two labels', () => {
    const oa = {
      id: 'openai', category: 'api', name: 'OpenAI API', status: 'degraded', aiwatchScore: 75,
      components: [{ name: 'Chat Completions', status: 'operational' }, { name: 'Images', status: 'degraded' }],
    }
    const replicate = { id: 'replicate', category: 'api', name: 'Replicate', status: 'degraded', aiwatchScore: 60 }
    const bflDown = { id: 'bfl', category: 'api', name: 'Black Forest Labs (FLUX)', status: 'degraded', aiwatchScore: 65 }
    const services = [oa, replicate, bflDown, ...pool.filter(s => s.id !== 'bfl')]
    const groups = getGroupedFallbacks(['openai', 'replicate', 'bfl'], services)
    const shown = groups.flatMap(g => g.fallbacks.map(f => f.name))
    expect(shown.filter(n => n === 'Stability AI')).toHaveLength(1)
    expect(new Set(shown).size).toBe(shown.length)
    expect(groups.find(g => g.fallbacks.some(f => f.name === 'Stability AI'))!.label).toBe('Image + Image generation')
  })

  it('#1129 — a tagged and an untagged routed Voice anchor split into two groups, answer is order-independent', () => {
    // The routed pool depends on the anchor's own capabilityTagsOf tag (facet A), so the group key
    // encodes it (`routed:4:tts` vs `routed:4:`). A TAGGED ElevenLabs (tts) anchor and an UNTAGGED
    // OpenAI-'Audio' anchor therefore render two honest groups instead of one whose contents array order
    // decided — and the tagged anchor can no longer be answered with AssemblyAI (stt), the pairing #1062
    // facet A exists to prevent. Assert BOTH orderings, which now agree.
    const oa = {
      id: 'openai', category: 'api', name: 'OpenAI API', status: 'degraded', aiwatchScore: 99,
      components: [{ name: 'Chat Completions', status: 'operational' }, { name: 'Audio', status: 'degraded' }],
    }
    const el = {
      id: 'elevenlabs', category: 'api', name: 'ElevenLabs', status: 'degraded', aiwatchScore: 80,
      components: [{ name: 'Text to Speech', status: 'degraded' }, { name: 'ElevenCreative', status: 'operational' }],
    }
    const services = [oa, el, op('assemblyai', 'api', 'AssemblyAI', 80), op('deepgram', 'api', 'Deepgram', 75)]
    // Per-anchor, the facet-A gate works: ElevenLabs alone never sees AssemblyAI.
    expect(getFallbacks('elevenlabs', 'api', services).map(f => f.name)).toEqual(['Deepgram'])
    // Grouped: two separate groups (perGroup=1), keyed by label so the assertion is order-independent.
    // The untagged OpenAI anchor keeps AssemblyAI (its whole Voice pool) under the general 'Audio / speech'
    // label; the tagged ElevenLabs anchor is answered only with Deepgram — never AssemblyAI — and is
    // labelled by its sub-tag 'Text to speech' (#1129) so the two groups don't render as duplicate labels.
    for (const order of [['openai', 'elevenlabs'], ['elevenlabs', 'openai']]) {
      const groups = getGroupedFallbacks(order, services)
      expect(groups).toHaveLength(2)
      const byLabel = Object.fromEntries(groups.map(g => [g.label, g.fallbacks.map(f => f.name)]))
      expect(byLabel['Audio / speech']).toEqual(['AssemblyAI'])
      expect(byLabel['Text to speech']).toEqual(['Deepgram'])
    }
  })

  it('two routed anchors at the VOICE tier also share one group (the rule is not Image-specific)', () => {
    // Tier 4 coverage: the group key is stated for every routable tier, and audio is a live one.
    const cg = { ...chatgpt([]), components: [{ name: 'Conversations', status: 'operational' }, { name: 'Voice Mode', status: 'degraded' }] }
    const cursor = {
      id: 'cursor', category: 'agent', name: 'Cursor', status: 'degraded', aiwatchScore: 88,
      components: [{ name: 'Cursor IDE', status: 'operational' }, { name: 'Audio', status: 'degraded' }],
    }
    const voice = [op('elevenlabs', 'api', 'ElevenLabs', 80), op('deepgram', 'api', 'Deepgram', 75)]
    const groups = getGroupedFallbacks(['chatgpt', 'cursor'], [cg, cursor, ...voice])
    expect(groups).toHaveLength(1)
    expect(groups[0].label).toBe('Audio / speech')
    expect(groups[0].fallbacks.map(f => f.name)).toEqual(['ElevenLabs', 'Deepgram'])
  })

  it('an AGENT-category source routes too — documented as intended, not an oversight', () => {
    // Unreachable today: no agent's currently-published component NAMES match COMPONENT_CAPABILITY.
    // (Names are live status-page data — services.ts configures component ids — so a provider rename
    // can make this reachable with no signal here.) The rule permits it and the comment in fallback.ts
    // says so; pin the stated intent rather than leaving it as prose to be re-derived.
    const cursor = {
      id: 'cursor', category: 'agent', name: 'Cursor', status: 'degraded', aiwatchScore: 88,
      components: [{ name: 'Cursor IDE', status: 'operational' }, { name: 'Audio', status: 'degraded' }],
    }
    const voice = [
      op('elevenlabs', 'api', 'ElevenLabs', 80),
      op('deepgram', 'api', 'Deepgram', 75),
    ]
    expect(routingTier(cursor)).toBe(CAPABILITY_TIER.audio)
    expect(getFallbacks('cursor', 'agent', [cursor, ...voice, ...pool]).map(f => f.name))
      .toEqual(['ElevenLabs', 'Deepgram'])
  })

  // ── the other direction: everything that does NOT route keeps the category filter ──────────────
  it('a PRIMARY-surface ChatGPT outage stays in-category (claude.ai), no api leakage', () => {
    // Single degraded component, and it maps to `llm` — so this exercises the `degraded.has('llm')`
    // guard specifically, not the `size > 1` one.
    const src = chatgpt(['Conversations'])
    expect(routingTier(src)).toBeNull()
    expect(getFallbacks('chatgpt', 'app', [src, ...pool]).map(f => f.name)).toEqual(['claude.ai'])
  })

  it('a non-routed LLM source keeps CROSS-TIER fill (the assertion that separates "relax when routed" from "relax always")', () => {
    // NOTE on the app-category tests around this one: `API_TIER` maps category and tier ~1:1 today
    // (app=21, agent=11, api=1-8), so for a NON-routed app source the tier pin and the category filter
    // select the same set — they document behaviour but cannot tell the two rules apart. THIS case can:
    // groq is tier 2 and its peers are tier 1, so it only survives while the non-routed path keeps
    // cross-tier fill. Make the relaxation unconditional and the pool collapses to tier 2 → this fails.
    const src = { id: 'groq', category: 'api', name: 'GroqCloud', status: 'degraded', aiwatchScore: 76 }
    expect(routingTier(src)).toBeNull()
    expect(getFallbacks('groq', 'api', [src, ...pool]).map(f => f.name)).toEqual(['Claude API', 'Gemini API'])
  })

  it('≥2 distinct secondary caps degraded → ambiguous → no routing → in-category', () => {
    const src = {
      ...chatgpt([]),
      components: [
        { name: 'Conversations', status: 'operational' },
        { name: 'Image Generation', status: 'degraded' },
        { name: 'Voice Mode', status: 'degraded' },
      ],
    }
    expect(routingTier(src)).toBeNull()
    expect(getFallbacks('chatgpt', 'app', [src, ...pool]).map(f => f.name)).toEqual(['claude.ai'])
  })

  it('a SUPPRESSED route emits nothing, and it is the EARLY RETURN that suppresses it', () => {
    // Realtime has no peer tier. `routedCross` requires a POSITIVE tier precisely so this stays the
    // early return's job: with `routed !== null` alone, ROUTE_SUPPRESS (-1) fell into the routed branch
    // and produced [] only because tier -1 matches nothing — correct by accident, and it silently cost
    // the ROUTE_SUPPRESS guard its mutation coverage.
    const src = {
      ...chatgpt([]),
      components: [{ name: 'Conversations', status: 'operational' }, { name: 'Realtime', status: 'degraded' }],
    }
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      expect(routingTier(src)).toBe(-1) // ROUTE_SUPPRESS
      expect(getFallbacks('chatgpt', 'app', [src, ...pool])).toEqual([])
      // ...and it must not look like a routed-but-empty pool either. This assertion is what makes the
      // `routed > 0` spelling load-bearing ON ITS OWN: with `routed !== null`, a suppressed route falls
      // into the routed branch and emits the "routed to tier -1" breadcrumb.
      expect(warn).not.toHaveBeenCalled()
    } finally {
      warn.mockRestore()
    }
  })

  it('a routed pool does not fire tierFor\'s warn for the deliberately-untiered EXCLUDE_FALLBACK ids', () => {
    // Ordering guard: `!EXCLUDE_FALLBACK.includes(s.id)` must be evaluated BEFORE any tier lookup.
    // EXCLUDE_FALLBACK members are intentionally absent from API_TIER, so letting a tier lookup see
    // them turns `tierFor`'s warn-once — the #402/#403 "someone forgot a tier entry" breadcrumb — into
    // standing false alarms. Behaviour-neutral, so only a log assertion can pin it.
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const src = chatgpt(['Image Generation'])
      const untiered = ['replicate', 'huggingface', 'fal', 'modal', 'twelvelabs']
        .map((id, i) => op(id, 'api', `Untiered ${id}`, 50 + i))
      getFallbacks('chatgpt', 'app', [src, ...untiered, ...pool])
      expect(warn.mock.calls.filter(c => String(c[0]).includes('no API_TIER'))).toEqual([])
      // Positive control: without it, deleting tierFor's warn entirely would leave the line above green.
      getFallbacks('chatgpt', 'app', [src, op('brand-new-untiered-svc', 'api', 'Brand New', 99), ...pool])
      expect(warn.mock.calls.filter(c => String(c[0]).includes('brand-new-untiered-svc')).length).toBe(1)
    } finally {
      warn.mockRestore()
    }
  })

  it('warns once when a routed outage finds NO candidate (the silence that hid this bug)', () => {
    // A routed-but-empty result is indistinguishable on every surface from "did not route": both
    // render nothing. Every routable tier has only 2-3 members, so one sibling incident empties it.
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      // Synthetic source id: `warnedEmptyRoutes` is module-scoped and never reset, so a real id could
      // be poisoned by an earlier test — the same convention the tierFor warn tests follow.
      const src = { ...chatgpt(['Image Generation']), id: 'chatgpt-1119-warn' }
      const allImageDown = [
        src,
        { id: 'stability', category: 'api', name: 'Stability AI', status: 'down', aiwatchScore: 70 },
        { id: 'bfl', category: 'api', name: 'Black Forest Labs (FLUX)', status: 'down', aiwatchScore: 65 },
        ...pool.filter(s => s.id !== 'stability' && s.id !== 'bfl'),
      ]
      expect(getFallbacks('chatgpt-1119-warn', 'app', allImageDown)).toEqual([])
      expect(warn).toHaveBeenCalledTimes(1)
      expect(warn.mock.calls[0][0]).toContain('routed to tier 7')
      // Throttled per (source, tier) — a 5-minute cron must not reprint it every run.
      getFallbacks('chatgpt-1119-warn', 'app', allImageDown)
      expect(warn).toHaveBeenCalledTimes(1)
    } finally {
      warn.mockRestore()
    }
  })

  it('does NOT warn for a non-routed empty result (that path was always allowed to be empty)', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const src = { id: 'deepseekapp', category: 'app', name: 'DeepSeek App', status: 'degraded', aiwatchScore: 88 }
      expect(getFallbacks('deepseekapp', 'app', [src])).toEqual([])
      expect(warn).not.toHaveBeenCalled()
    } finally {
      warn.mockRestore()
    }
  })

  it('DEFENSE — even with the invariant VIOLATED, the routed branch still pins candidates to one tier', () => {
    // The INVARIANT test below forbids an out-of-range CAPABILITY_TIER value at build time. This one
    // asserts what the CODE does if that rule is ever broken anyway, because the two guards fail
    // differently: delete the invariant test and nothing breaks until the next out-of-range entry
    // ships. Here the routed branch's own `inSourceTier` pin is what holds — without it, `sameTierOnly`
    // is false for a tier outside [4,10], the category filter is already relaxed, and the pool opens to
    // EVERY operational service in EVERY category on every surface, silently.
    // The module-state mutation below is restored in `finally`; it is safe only because this test body
    // is SYNCHRONOUS and this file is not `test.concurrent`. Keep it that way.
    const src = {
      id: 'chatgpt', category: 'app', name: 'ChatGPT', status: 'degraded', aiwatchScore: 57,
      components: [{ name: 'Conversations', status: 'operational' }, { name: 'Widget', status: 'degraded' }],
    }
    const capCount = COMPONENT_CAPABILITY.length
    COMPONENT_CAPABILITY.push([/widget/i, 'widget'])
    CAPABILITY_TIER.widget = API_TIER.cursor // 11 — the agent tier, outside the specialized range
    try {
      expect(routingTier(src)).toBe(API_TIER.cursor)
      // Only the agent tier may answer — never Claude/Gemini/Stability/claude.ai.
      expect(getFallbacks('chatgpt', 'app', [src, ...pool]).map(f => f.name)).toEqual(['Cursor'])
    } finally {
      delete CAPABILITY_TIER.widget
      COMPONENT_CAPABILITY.splice(capCount) // positional pop() would take the wrong entry if one is added above
    }
  })

  it('INVARIANT — no app/agent service can be a routing destination, by all three legs', () => {
    // Load-bearing for #1119, not decorative — the comment in getFallbacks cites it. "api → app/agent
    // is impossible" needs all three of these, and each can be broken independently by a one-line edit.
    for (const [cap, tier] of Object.entries(CAPABILITY_TIER)) {
      // 1. no capability routes to a tier outside the specialized api range (app=21, agent=11)
      expect(isSpecializedSubTier(tier), `CAPABILITY_TIER.${cap} = ${tier} is outside the specialized sub-tier range`).toBe(true)
    }
    const routable = new Set(Object.values(CAPABILITY_TIER))
    // 2. no app/agent SERVICE sits in a routable tier (which would make it a CANDIDATE). Identify them
    //    by their real category in SERVICES — NOT by `tier === 11 || tier === 21`, which is the tier
    //    leg 1 already forbids and so can never fail independently. Planting `chatgpt: 7` in API_TIER
    //    — exactly the failure this names — left the tier-proxy form green.
    for (const svc of SERVICES.filter(s => s.category === 'app' || s.category === 'agent')) {
      expect(routable.has(API_TIER[svc.id]), `${svc.id} (${svc.category}) sits in routable tier ${API_TIER[svc.id]}`).toBe(false)
    }
    // 3. no app/agent id is a capability PROVIDER — `isCapabilityProvider` admits by id, ignoring both
    //    tier and category, so an entry here bypasses legs 1 and 2 entirely. Identify by real category
    //    again, not by tier: an id missing from API_TIER yields undefined and would slip a tier check.
    const appAgentIds = new Set(SERVICES.filter(s => s.category === 'app' || s.category === 'agent').map(s => s.id))
    for (const [cap, ids] of Object.entries(CAPABILITY_PROVIDERS)) {
      for (const id of ids) {
        expect(appAgentIds.has(id), `CAPABILITY_PROVIDERS.${cap} lists app/agent service "${id}"`).toBe(false)
      }
    }
  })
})

describe('#1725 — a source that requires a capability admits only that capability\'s providers', () => {
  const svc = (id: string, name: string, status = 'operational', aiwatchScore = 90, extra: Record<string, unknown> = {}) =>
    ({ id, name, category: 'api', status, aiwatchScore, ...extra })
  const board = [
    svc('perplexity', 'Perplexity', 'down', 80),
    svc('cohere', 'Cohere API', 'operational', 89),
    svc('groq', 'GroqCloud', 'operational', 84),
    svc('deepseek', 'DeepSeek API', 'operational', 95),
    svc('claude', 'Claude API', 'operational', 70),
    svc('openai', 'OpenAI API', 'operational', 80),
    svc('gemini', 'Gemini API', 'operational', 60),
  ]

  it('Perplexity down → search providers only, never a higher-scoring general LLM peer', () => {
    const names = getFallbacks('perplexity', 'api', board).map((f) => f.name)
    expect(names).toEqual(['OpenAI API', 'Claude API'])
  })

  it('every listed provider exists as an api service, and so does the source', () => {
    const api = new Set(SERVICES.filter((s) => s.category === 'api').map((s) => s.id))
    for (const id of Object.keys(REQUIRED_CAPABILITY)) expect(api.has(id), `source "${id}"`).toBe(true)
    for (const [cap, ids] of Object.entries(REQUIRED_CAPABILITY_PROVIDERS)) {
      for (const id of ids) expect(api.has(id), `${cap} provider "${id}"`).toBe(true)
    }
    for (const cap of Object.values(REQUIRED_CAPABILITY)) expect(cap in REQUIRED_CAPABILITY_PROVIDERS, cap).toBe(true)
  })

  it('a search provider that is down or carries an incident is not offered', () => {
    const services = board.map((s) =>
      s.id === 'openai' ? { ...s, status: 'degraded' }
        : s.id === 'claude' ? { ...s, incidents: [{ id: 'i1', title: 'Elevated errors', status: 'investigating' }] }
          : s)
    expect(getFallbacks('perplexity', 'api', services).map((f) => f.name)).toEqual(['Gemini API'])
  })

  it('no operational search provider → no recommendation, not a fall-through to Cohere/Groq', () => {
    const services = board.map((s) => (['claude', 'openai', 'gemini'].includes(s.id) ? { ...s, status: 'down' } : s))
    expect(getFallbacks('perplexity', 'api', services)).toEqual([])
  })

  it('other LLM sources are unchanged: Groq down still recommends general peers', () => {
    const services = board.map((s) => (s.id === 'groq' ? { ...s, status: 'down' } : s.id === 'perplexity' ? { ...s, status: 'operational' } : s))
    const names = getFallbacks('groq', 'api', services).map((f) => f.name)
    expect(names).toEqual(['DeepSeek API', 'Cohere API'])
    expect(meetsRequiredCapability('groq', 'cohere')).toBe(true)
    expect(meetsRequiredCapability('perplexity', 'cohere')).toBe(false)
  })

  it('a ROUTED Perplexity outage draws from the routed tier, not the search list', () => {
    const services = [
      svc('perplexity', 'Perplexity', 'degraded', 80, {
        components: [{ name: 'Chat Completions', status: 'operational' }, { name: 'Embeddings API', status: 'degraded' }],
      }),
      svc('voyageai', 'Voyage AI', 'operational', 88),
      svc('claude', 'Claude API', 'operational', 90),
    ]
    expect(getFallbacks('perplexity', 'api', services).map((f) => f.name)).toEqual(['Voyage AI'])
    expect(getGroupedFallbacks(['perplexity'], services).map((g) => g.label)).toEqual(['Embeddings'])
  })

  it('grouped: Perplexity and Cohere down together show OpenAI API once, under both labels, whichever is listed first (#1987)', () => {
    // Cohere's substitute list and the search providers are the same five ids, so both groups show the same item.
    const services = board.map((s) => (s.id === 'cohere' ? { ...s, status: 'down' } : s))
    const forward = getGroupedFallbacks(['perplexity', 'cohere'], services)
    const reverse = getGroupedFallbacks(['cohere', 'perplexity'], services)
    const byLabel = (groups: typeof forward) => Object.fromEntries(groups.map((g) => [g.label, g.fallbacks.map((f) => f.name)]))
    expect(byLabel(forward)).toEqual({ 'LLM + LLM (web search)': ['OpenAI API'] })
    expect(byLabel(reverse)).toEqual(byLabel(forward))
  })
})

describe('#1753 — listed services recommend their substitute lists', () => {
  const svc = (id: string, name: string, aiwatchScore: number, extra: Record<string, unknown> = {}) =>
    ({ id, category: 'api', name, status: 'operational', aiwatchScore, scoreConfidence: 'high' as const, ...extra })
  const down = (id: string, name: string, extra: Record<string, unknown> = {}) => svc(id, name, 50, { status: 'down', ...extra })
  const board = [
    svc('groq', 'GroqCloud', 99), svc('cerebras', 'Cerebras Inference', 98), svc('together', 'Together AI', 60), svc('fireworks', 'Fireworks AI', 70),
    svc('claude', 'Claude API', 90), svc('openai', 'OpenAI API', 85), svc('kimi', 'Kimi API', 97), svc('perplexity', 'Perplexity', 96),
    svc('voyageai', 'Voyage AI', 80), svc('jina', 'Jina AI', 75), svc('fishaudio', 'Fish Audio', 100),
  ]
  const routers = { openrouter: svc('openrouter', 'OpenRouter', 66), kilogateway: svc('kilogateway', 'Kilo AI Gateway', 65) }
  const withDown = (...ids: string[]) => board.map((s) => (ids.includes(s.id) ? { ...s, status: 'down' } : s))

  it('DeepSeek recommends a host serving its models and a general LLM API, not the higher-scored hosts or vendors', () => {
    expect(getFallbacks('deepseek', 'api', [down('deepseek', 'DeepSeek API'), ...board]).map((f) => f.name)).toEqual(['Fireworks AI', 'Claude API'])
  })

  it('#1987 — DeepSeek and Kimi down together keep both host labels on one line, whichever is listed first', () => {
    const services = [down('deepseek', 'DeepSeek API'), ...withDown('kimi')]
    const byLabel = (groups: ReturnType<typeof getGroupedFallbacks>) => Object.fromEntries(groups.map((g) => [g.label, g.fallbacks.map((f) => f.name)]))
    const forward = byLabel(getGroupedFallbacks(['deepseek', 'kimi'], services))
    expect(forward['DeepSeek models + Kimi models']).toEqual(['Fireworks AI'])
    expect(byLabel(getGroupedFallbacks(['kimi', 'deepseek'], services))).toEqual(forward)
  })

  it('OpenRouter\'s flat list keeps one candidate from each use', () => {
    expect(getFallbacks('openrouter', 'api', [down('openrouter', 'OpenRouter'), routers.kilogateway, ...board]).map((f) => f.name)).toEqual(['Kilo AI Gateway', 'Claude API', 'GroqCloud'])
  })

  it('a listed candidate with an active incident or a stale source is never recommended', () => {
    const incident = { id: 'i', title: 'Elevated errors', status: 'investigating', impact: 'major', startedAt: '2026-10-22T00:00:00Z' }
    const services = [down('deepseek', 'DeepSeek API'), ...withDown('together', 'fireworks').map((s) => s.id === 'claude' ? { ...s, incidents: [incident] } : s.id === 'openai' ? { ...s, incidentSourceStale: true } : s)]
    expect(getFallbacks('deepseek', 'api', services)).toEqual([])
  })

  it('DeepSeek falls through to another LLM API when both of those hosts are down', () => {
    expect(getFallbacks('deepseek', 'api', [down('deepseek', 'DeepSeek API'), ...withDown('together', 'fireworks')]).map((f) => f.name)).toEqual(['Claude API', 'OpenAI API'])
  })

  it('#1741 a BFL Flux.3-only outage recommends image and video services; any other BFL outage recommends no video', () => {
    const peers = [svc('stability', 'Stability AI', 80), svc('runway', 'Runway', 79), svc('luma', 'Luma (Dream Machine)', 78)]
    const bfl = (degraded: string) => down('bfl', 'Black Forest Labs (FLUX)', { components: ['API (api.bfl.ai)', 'FLUX.2', 'Finetuning', 'Flux.3']
      .map((name) => ({ name, status: name === degraded ? 'down' : 'operational' })) })
    const named = (groups: ReturnType<typeof getGroupedFallbacks>) => groups.map((g) => [g.label, g.fallbacks.map((f) => f.name)])
    expect(named(getGroupedFallbacks(['bfl'], [bfl('Flux.3'), ...board, ...peers]))).toEqual([['Image', ['Stability AI']], ['Video', ['Runway']]])
    for (const imageOnly of ['FLUX.2', 'Finetuning']) {
      const names = named(getGroupedFallbacks(['bfl'], [bfl(imageOnly), ...board, ...peers])).flatMap(([, n]) => n)
      expect(names, imageOnly).not.toContain('Runway')
      expect(names, imageOnly).toContain('Stability AI')
    }
  })

  it('Cohere recommends a general LLM API for chat and an embeddings service, never a vendor peer', () => {
    const groups = getGroupedFallbacks(['cohere'], [down('cohere', 'Cohere API'), ...board])
    expect(groups.map((g) => [g.label, g.fallbacks.map((f) => f.name)])).toEqual([['LLM', ['Claude API']], ['Embeddings', ['Voyage AI']]])
  })

  it('a Cohere embeddings-only outage keeps the routed embeddings recommendation', () => {
    const cohere = down('cohere', 'Cohere API', { components: [{ name: 'embed-v4.0', status: 'major_outage' }, { name: 'command-a-03-2025', status: 'operational' }] })
    expect(getGroupedFallbacks(['cohere'], [cohere, ...board]).map((g) => [g.label, g.fallbacks.map((f) => f.name)])).toEqual([['Embeddings', ['Voyage AI', 'Jina AI']]])
  })

  it('a Cohere rerank-only outage is answered from its list, embeddings and reranking included', () => {
    const cohere = down('cohere', 'Cohere API', { components: [{ name: 'rerank-v4.0-pro', status: 'major_outage' }, { name: 'command-a-03-2025', status: 'operational' }] })
    expect(getGroupedFallbacks(['cohere'], [cohere, ...board]).map((g) => [g.label, g.fallbacks.map((f) => f.name)])).toEqual([['LLM', ['Claude API']], ['Embeddings', ['Voyage AI']]])
  })

  it('Claude and Cohere down together render one LLM group, whichever comes first', () => {
    const services = [down('cohere', 'Cohere API'), ...withDown('claude')]
    const forward = getGroupedFallbacks(['claude', 'cohere'], services)
    const reverse = getGroupedFallbacks(['cohere', 'claude'], services)
    expect(forward.map((g) => g.label)).toEqual(['LLM', 'Embeddings'])
    expect(forward.find((g) => g.label === 'LLM')?.fallbacks.map((f) => f.name)).toEqual(['OpenAI API'])
    expect(reverse.map((g) => [g.label, g.fallbacks])).toEqual(expect.arrayContaining(forward.map((g) => [g.label, g.fallbacks])))
    expect(reverse).toHaveLength(forward.length)
  })

  it('a shared LLM key is answered by the unlisted anchor, whichever comes first', () => {
    const services = [down('deepseek', 'DeepSeek API'), down('claude', 'Claude API'), down('gemini', 'Gemini API'), down('xai', 'SpaceXSI API'), down('mistral', 'Mistral API'),
      down('together', 'Together AI'), down('fireworks', 'Fireworks AI'), svc('openai', 'OpenAI API', 85), svc('kimi', 'Kimi API', 97)]
    const llm = (order: string[]) => getGroupedFallbacks(order, services).find((g) => g.label === 'LLM')?.fallbacks.map((f) => f.name)
    expect(llm(['claude', 'deepseek'])).toEqual(['OpenAI API', 'Kimi API'])
    expect(llm(['deepseek', 'claude'])).toEqual(['OpenAI API', 'Kimi API'])
  })

  it('two unlisted anchors sharing a key still recommend the first one\'s candidates', () => {
    const services = [down('assemblyai', 'AssemblyAI'), down('deepgram', 'Deepgram'), svc('openai', 'OpenAI API', 85), svc('elevenlabs', 'ElevenLabs', 70), svc('fishaudio', 'Fish Audio', 80)]
    expect(getGroupedFallbacks(['assemblyai', 'deepgram'], services).map((g) => g.label)).toEqual(['Voice'])
  })

  it('a Cohere and an OpenAI embeddings outage together render one Embeddings group', () => {
    const embedDown = (id: string, name: string, component: string) => down(id, name, { components: [{ name: component, status: 'major_outage' }, { name: 'Chat', status: 'operational' }] })
    const services = [embedDown('cohere', 'Cohere API', 'embed-v4.0'), embedDown('openai', 'OpenAI API', 'Embeddings'), ...board.filter((s) => s.id !== 'openai')]
    for (const order of [['openai', 'cohere'], ['cohere', 'openai']]) {
      expect(getGroupedFallbacks(order, services).map((g) => [g.label, g.fallbacks.map((f) => f.name)]), order.join(',')).toEqual([['Embeddings', ['Voyage AI', 'Jina AI']]])
    }
  })

  it('a whole outage and a routed embeddings outage with the same candidates render one Embeddings group', () => {
    const openaiEmbed = down('openai', 'OpenAI API', { components: [{ name: 'Embeddings', status: 'major_outage' }, { name: 'Chat', status: 'operational' }] })
    const rest = board.filter((s) => s.id !== 'openai')
    const cohereCase = [down('cohere', 'Cohere API'), openaiEmbed, ...rest]
    const voyageCase = [down('voyageai', 'Voyage AI'), openaiEmbed, ...rest.filter((s) => s.id !== 'voyageai')]
    for (const order of [['cohere', 'openai'], ['openai', 'cohere']]) {
      expect(getGroupedFallbacks(order, cohereCase).map((g) => [g.label, g.fallbacks.map((f) => f.name)]), order.join(',')).toEqual([['Embeddings', ['Voyage AI']], ['LLM', ['Claude API']]])
    }
    expect(getGroupedFallbacks(['voyageai', 'openai'], voyageCase).map((g) => [g.label, g.fallbacks.map((f) => f.name)])).toEqual([['Embeddings', ['Jina AI']]])
    const noLlm = cohereCase.map((s) => (s.id === 'claude' ? { ...s, status: 'down' } : s))
    expect(getGroupedFallbacks(['cohere', 'openai'], noLlm).map((g) => [g.label, g.fallbacks.map((f) => f.name)])).toEqual([['Embeddings', ['Voyage AI', 'Jina AI']]])
  })

  it('a listed service whose outage routes to a suppressed capability recommends nothing', () => {
    const cohere = down('cohere', 'Cohere API', { components: [{ name: 'Realtime API', status: 'major_outage' }, { name: 'command-a-03-2025', status: 'operational' }] })
    expect(getFallbacks('cohere', 'api', [cohere, ...board])).toEqual([])
    expect(getGroupedFallbacks(['cohere'], [cohere, ...board])).toEqual([])
  })

  it('OpenRouter recommends another router, closed models at their provider and open models at a host, never a specialized tier', () => {
    const groups = getGroupedFallbacks(['openrouter'], [down('openrouter', 'OpenRouter'), routers.kilogateway, ...board])
    expect(groups.map((g) => [g.label, g.fallbacks.map((f) => f.name)])).toEqual([['LLM Router', ['Kilo AI Gateway']], ['LLM', ['Claude API']], ['LLM Hosting', ['GroqCloud']]])
  })

  it('#2197 Kilo AI Gateway recommends OpenRouter, closed models at their provider and open models at a host', () => {
    const groups = getGroupedFallbacks(['kilogateway'], [down('kilogateway', 'Kilo AI Gateway'), routers.openrouter, ...board])
    expect(groups.map((g) => [g.label, g.fallbacks.map((f) => f.name)])).toEqual([['LLM Router', ['OpenRouter']], ['LLM', ['Claude API']], ['LLM Hosting', ['GroqCloud']]])
  })

  it('#2197 with both routers down, neither is recommended for the other', () => {
    const services = [down('openrouter', 'OpenRouter'), down('kilogateway', 'Kilo AI Gateway'), ...board]
    const names = getGroupedFallbacks(['openrouter', 'kilogateway'], services).flatMap((g) => g.fallbacks.map((f) => f.name))
    expect(names).not.toContain('OpenRouter')
    expect(names).not.toContain('Kilo AI Gateway')
  })

  it('Together and OpenRouter down together share one LLM Hosting group, whichever comes first', () => {
    const services = [down('openrouter', 'OpenRouter'), ...withDown('together')]
    const hosting = (order: string[]) => getGroupedFallbacks(order, services).filter((g) => g.label === 'LLM Hosting')
    expect(hosting(['together', 'openrouter'])).toEqual(hosting(['openrouter', 'together']))
    expect(hosting(['together', 'openrouter'])).toHaveLength(1)
  })
})

describe('fallback config invariants (#403 / #859 / #1062 / #1129 / #1725)', () => {
  it('every API_TIER value has a matching TIER_LABEL entry', () => {
    // Without this guarantee, `tierLabelFor` returns undefined for known tiers and the grouped
    // fallback display silently degrades to bare category labels — exactly the scenario #403
    // is meant to surface. Catching the gap at test time avoids relying on runtime warnings.
    const tierValues = new Set(Object.values(API_TIER))
    for (const tier of tierValues) {
      expect(TIER_LABEL[tier], `tier ${tier} appears in API_TIER but has no TIER_LABEL entry`).toBeDefined()
    }
  })

  it('isSpecializedSubTier boundaries', () => {
    // Explicit boundary pins so the intent (specialized API sub-tiers 4-10 only) is documented.
    expect([3, 11, 21, 99].some(isSpecializedSubTier)).toBe(false) // LLM-router / agents / apps / unknown
    expect([4, 5, 6, 7, 8, 9, 10].every(isSpecializedSubTier)).toBe(true) // Voice..Vector (+ headroom)
  })

  it('the STT/TTS intent holds: TTS↔STT do NOT share, Deepgram bridges both', () => {
    // ElevenLabs (TTS) and AssemblyAI (STT) are not mutually substitutable; Deepgram (both) is.
    expect(sharesCapability('elevenlabs', 'assemblyai')).toBe(false)
    expect(sharesCapability('elevenlabs', 'deepgram')).toBe(true)
    expect(sharesCapability('assemblyai', 'deepgram')).toBe(true)
    // An untagged service pair (LLM tier) is never capability-gated — governed by tier logic alone.
    expect(sharesCapability('openai', 'claude')).toBe(true)
    expect(sharesCapability('elevenlabs', 'openai')).toBe(true) // one side untagged → not gated
  })

  it('the routing intent holds: modality names map to their capability, else llm', () => {
    expect(capabilityOfComponent('Images')).toBe('image')
    expect(capabilityOfComponent('Sora')).toBe('video')
    expect(capabilityOfComponent('Audio')).toBe('audio')
    expect(capabilityOfComponent('Realtime')).toBe('realtime')
    expect(capabilityOfComponent('Embeddings')).toBe('embeddings')
    expect(capabilityOfComponent('Chat Completions')).toBe('llm')
    // image/video/audio/embeddings route to a tier; realtime deliberately absent (→ suppress).
    expect(CAPABILITY_TIER).toEqual({ image: 7, video: 5, audio: 4, embeddings: 9 })
  })

  it('only routable caps have a CAPABILITY_LABEL', () => {
    // Every label key must be a routable capability (has a CAPABILITY_TIER entry) — a label for a
    // suppressed cap (realtime) would never render, signalling a mistake.
    for (const cap of Object.keys(CAPABILITY_LABEL)) {
      expect(cap in CAPABILITY_TIER, `CAPABILITY_LABEL has '${cap}' but it has no CAPABILITY_TIER entry`).toBe(true)
    }
  })

  it('#1129 — every CAPABILITY_TAG_LABEL key is a real SERVICE_CAPABILITY sub-tag', () => {
    // A label for a sub-tag no service carries would never render — guard against a dead entry.
    const realTags = new Set(Object.values(SERVICE_CAPABILITY).flat())
    for (const tag of Object.keys(CAPABILITY_TAG_LABEL)) {
      expect(realTags.has(tag), `CAPABILITY_TAG_LABEL has '${tag}' but no SERVICE_CAPABILITY entry uses it`).toBe(true)
    }
  })

  it('routedCapability is non-null ⟺ routingTier is a positive tier', () => {
    const comps = (arr: Array<[string, string]>) => arr.map(([name, status]) => ({ name, status }))
    const fixtures = [
      { components: comps([['Chat Completions', 'operational'], ['Images', 'down']]) },        // route image
      { components: comps([['Chat Completions', 'operational'], ['Sora', 'down']]) },           // route video
      { components: comps([['Chat Completions', 'operational'], ['Audio', 'degraded']]) },      // route audio
      { components: comps([['Chat Completions', 'operational'], ['Realtime', 'down']]) },       // suppress
      { components: comps([['Chat Completions', 'operational'], ['Embeddings', 'down']]) },     // route embeddings
      { components: comps([['Chat Completions', 'down'], ['Images', 'down']]) },                // default (llm)
      { components: comps([['Images', 'down'], ['Audio', 'down']]) },                           // default (≥2)
      { components: [] },                                                                        // default (none)
      { id: 'x' },                                                                               // default (no comps)
    ]
    for (const f of fixtures) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const svc = { id: 'openai', category: 'api', status: 'down', ...f } as any
      const wCap = routedCapability(svc)
      const tier = routingTier(svc)
      const isPositiveTier = typeof tier === 'number' && tier > 0
      expect(wCap !== null, `routedCapability non-null must match routingTier positive-tier for ${JSON.stringify(f)}`).toBe(isPositiveTier)
    }
  })

  it('every CAPABILITY_PROVIDERS capability has a tier, and OpenAI provides only the capability tiers (#1062 facet C)', () => {
    // Every provider capability must have a CAPABILITY_TIER entry (else isCapabilityProvider never fires).
    for (const cap of Object.keys(CAPABILITY_PROVIDERS)) {
      expect(cap in CAPABILITY_TIER, `CAPABILITY_PROVIDERS has '${cap}' but no CAPABILITY_TIER entry`).toBe(true)
    }
    // Intent: OpenAI provides the 3 capability tiers, not the LLM/observability/vector tiers.
    expect([4, 5, 7].every(t => isCapabilityProvider('openai', t))).toBe(true)
    expect([1, 6, 8].some(t => isCapabilityProvider('openai', t))).toBe(false)
  })

  it('every REQUIRED_CAPABILITY has providers and a label (#1725)', () => {
    for (const cap of Object.values(REQUIRED_CAPABILITY)) {
      expect(cap in REQUIRED_CAPABILITY_PROVIDERS, `REQUIRED_CAPABILITY needs '${cap}' in REQUIRED_CAPABILITY_PROVIDERS`).toBe(true)
      expect(cap in REQUIRED_CAPABILITY_LABEL, `REQUIRED_CAPABILITY needs '${cap}' in REQUIRED_CAPABILITY_LABEL`).toBe(true)
    }
  })
})

describe('#1987 — merged group labels stay readable', () => {
  it('no group label contains the join, so a merged label splits back into its parts', () => {
    const labels = [
      ...Object.values(TIER_LABEL), ...Object.values(CAPABILITY_LABEL), ...Object.values(CAPABILITY_TAG_LABEL),
      ...Object.values(REQUIRED_CAPABILITY_LABEL), 'API', 'AI Apps', 'Coding Agent', 'Coding',
      ...Object.values(SUBSTITUTES).flat().map(g => g.label),
      ...Object.values(COMPONENT_SUBSTITUTES).flatMap(c => c.groups.map(g => g.label)),
    ]
    expect(labels.length).toBeGreaterThan(20)
    expect(labels.filter(l => l.includes(GROUP_LABEL_JOIN.trim()))).toEqual([])
  })
})

describe('#392 / #2143 — Search tier (Tavily, Firecrawl)', () => {
  const svc = (id: string, name: string, aiwatchScore: number, status = 'operational') =>
    ({ id, category: 'api', name, status, aiwatchScore, scoreConfidence: 'high' as const })
  const board = [
    svc('tavily', 'Tavily', 90), svc('firecrawl', 'Firecrawl', 85),
    svc('claude', 'Claude API', 99), svc('perplexity', 'Perplexity', 98), svc('jina', 'Jina AI', 97),
  ]
  const withDown = (...ids: string[]) => board.map((s) => (ids.includes(s.id) ? { ...s, status: 'down' } : s))

  it('each recommends the other, never a higher-scored LLM or embeddings service', () => {
    expect(getFallbacks('tavily', 'api', withDown('tavily')).map((f) => f.name)).toEqual(['Firecrawl'])
    expect(getFallbacks('firecrawl', 'api', withDown('firecrawl')).map((f) => f.name)).toEqual(['Tavily'])
  })

  it('both down → no recommendation', () => {
    expect(getFallbacks('tavily', 'api', withDown('tavily', 'firecrawl'))).toEqual([])
  })

  it('an LLM outage never draws a search service', () => {
    const names = getFallbacks('claude', 'api', withDown('claude')).map((f) => f.name)
    expect(names).not.toContain('Tavily')
    expect(names).not.toContain('Firecrawl')
  })

  it('groups under the Search label', () => {
    expect(getGroupedFallbacks(['tavily'], withDown('tavily')).map((g) => [g.label, g.fallbacks.map((f) => f.name)])).toEqual([['Search', ['Firecrawl']]])
  })
})

describe('#2175 / #2179 — AI app builders', () => {
  const pool = [
    ...mockServices,
    { id: 'lovable', category: 'builder', name: 'Lovable', status: 'operational', aiwatchScore: 70 },
    { id: 'v0', category: 'builder', name: 'v0', status: 'operational', aiwatchScore: 80 },
    { id: 'aistudio', category: 'builder', name: 'AI Studio', status: 'operational', aiwatchScore: 90 },
  ]

  it('recommend each other, best score first, and nothing else', () => {
    expect(getFallbacks('lovable', 'builder', pool)).toEqual([{ name: 'AI Studio', score: 90 }, { name: 'v0', score: 80 }])
    expect(getFallbacks('v0', 'builder', pool)).toEqual([{ name: 'AI Studio', score: 90 }, { name: 'Lovable', score: 70 }])
    expect(getFallbacks('aistudio', 'builder', pool)).toEqual([{ name: 'v0', score: 80 }, { name: 'Lovable', score: 70 }])
  })

  it('are never offered for another category', () => {
    for (const [id, category] of [['claude', 'api'], ['cursor', 'agent'], ['chatgpt', 'app']]) {
      const names = getFallbacks(id, category, pool).map((f) => f.name)
      expect(names).not.toContain('v0')
      expect(names).not.toContain('Lovable')
      expect(names).not.toContain('AI Studio')
    }
  })
})
