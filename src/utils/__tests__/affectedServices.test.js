// #1959 — the "Affected now" block's ordering and grouping.
//
// The fixtures run category order against start order, and include a pair that shares an incident id
// outside any family (deepseek + deepseekapp) and a family pair with different ids (openai + chatgpt).
import { describe, it, expect } from 'vitest'
import { buildAffectedEntries, buildOpenIncidentEntries, entryFallbackGroups, anchorIncidentOf, hasPopoverApi, isEntryExpandable, issueSort, otherOpenIncidentsOf } from '../affectedServices'

const H = 3_600_000
const NOW = Date.parse('2026-11-11T12:00:00Z')
const ago = (ms) => new Date(NOW - ms).toISOString()

const inc = (id, startedAt, status = 'investigating', title = `incident ${id}`) =>
  ({ id, title, status, impact: 'major', startedAt, resolvedAt: null, duration: null, timeline: [] })

const svc = (id, name, status, incidents = [], extra = {}) =>
  ({ id, name, provider: name, category: 'api', status, aiwatchScore: 80, incidents, ...extra })

const keysOf = (entries) => entries.map((e) => `${e.key} [${e.members.map((m) => m.id).join(',')}]`)

describe('buildAffectedEntries', () => {
  it('folds services that share one incident id into one entry, in every category', () => {
    const shared = inc('anthropic-1', ago(2 * H))
    const entries = buildAffectedEntries([
      svc('claude', 'Claude API', 'degraded', [shared]),
      svc('claudecode', 'Claude Code', 'down', [shared]),
      svc('claudeai', 'claude.ai', 'degraded', [shared]),
      svc('openai', 'OpenAI API', 'operational'),
    ])
    expect(keysOf(entries)).toEqual(['incident:anthropic-1 [claudecode,claude,claudeai]'])
    expect(entries[0].status).toBe('down')
  })

  it('orders entries by incident start, newest first, not by category or catalog order', () => {
    const entries = buildAffectedEntries([
      svc('claude', 'Claude API', 'degraded', [inc('a', ago(5 * H))]),
      svc('cursor', 'Cursor', 'degraded', [inc('b', ago(3 * H))]),
      svc('claudeai', 'claude.ai', 'degraded', [inc('c', ago(1 * H))]),
    ])
    expect(keysOf(entries)).toEqual(['incident:c [claudeai]', 'incident:b [cursor]', 'incident:a [claude]'])
  })

  it('groups by the shared id, not by family: openai and chatgpt with different ids stay apart', () => {
    const entries = buildAffectedEntries([
      svc('openai', 'OpenAI API', 'degraded', [inc('o-1', ago(4 * H))]),
      svc('chatgpt', 'ChatGPT', 'degraded', [inc('c-1', ago(2 * H))]),
    ])
    expect(keysOf(entries)).toEqual(['incident:c-1 [chatgpt]', 'incident:o-1 [openai]'])
  })

  it('groups two services outside any family when they share an id', () => {
    const shared = inc('ds-1', ago(1 * H), 'investigating', 'DeepSeek Web/API Degraded Performance')
    const entries = buildAffectedEntries([
      svc('deepseek', 'DeepSeek API', 'degraded', [shared]),
      svc('deepseekapp', 'DeepSeek App', 'degraded', [shared]),
    ])
    expect(keysOf(entries)).toEqual(['incident:ds-1 [deepseek,deepseekapp]'])
  })

  it('lists a service under its anchor incident (newest start at equal impact), so a service sits in one entry only', () => {
    const older = inc('shared-old', ago(6 * H))
    const newer = inc('claude-only-new', ago(1 * H))
    const entries = buildAffectedEntries([
      svc('claude', 'Claude API', 'degraded', [older, newer]),
      svc('claudeai', 'claude.ai', 'degraded', [older]),
      svc('claudecode', 'Claude Code', 'degraded', [older]),
    ])
    expect(keysOf(entries)).toEqual([
      'incident:claude-only-new [claude]',
      'incident:shared-old [claudeai,claudecode]',
    ])
    const ids = entries.flatMap((e) => e.members.map((m) => m.id))
    expect(new Set(ids).size).toBe(ids.length)
  })

  it('lists a service under its live incident even when a newer monitoring one is open', () => {
    const live = inc('live-A', ago(3 * H))
    const entries = buildAffectedEntries([
      svc('claude', 'Claude API', 'degraded', [live, inc('mon-B', ago(1 * H), 'monitoring')]),
      svc('claudeai', 'claude.ai', 'degraded', [live]),
    ])
    expect(keysOf(entries)).toEqual(['incident:live-A [claude,claudeai]'])
  })

  it('ignores a resolved incident, and counts a monitoring one as open', () => {
    const entries = buildAffectedEntries([
      svc('groq', 'GroqCloud', 'degraded', [inc('r', ago(1 * H), 'resolved')]),
      svc('fal', 'fal.ai', 'degraded', [inc('m', ago(2 * H), 'monitoring')]),
    ])
    expect(keysOf(entries)).toEqual(['incident:m [fal]', 'service:groq [groq]'])
  })

  it('puts an affected service with no usable incident after the dated entries, worst state first', () => {
    const entries = buildAffectedEntries([
      svc('modal', 'Modal', 'down', [], { aiwatchScore: 70 }),
      svc('replicate', 'Replicate', 'degraded', [inc('rep', ago(9 * H))]),
      svc('jina', 'Jina AI', 'degraded', [], { aiwatchScore: 60 }),
      svc('stability', 'Stability AI', 'degraded', [inc('bad', 'not-a-date')], { aiwatchScore: 50 }),
    ])
    expect(keysOf(entries)).toEqual([
      'incident:rep [replicate]',
      'service:modal [modal]',
      'service:stability [stability]',
      'service:jina [jina]',
    ])
  })

  it('does not order or date a service by its Better Stack today-row', () => {
    const todayRow = {
      id: 'bs-hist:r1:2026-11-11', title: 'Modal — down', status: 'investigating', impact: 'minor',
      startedAt: ago(10 * 60_000), resolvedAt: null, duration: null, timeline: [],
      derived: 'status_history', derivedDay: '2026-11-11', accruing: true,
    }
    const entries = buildAffectedEntries([
      svc('modal', 'Modal', 'down', [todayRow]),
      svc('replicate', 'Replicate', 'degraded', [inc('rep', ago(9 * H))]),
    ])
    expect(keysOf(entries)).toEqual(['incident:rep [replicate]', 'service:modal [modal]'])
    expect(entries[1].incident).toBeNull()
  })

  it('does not trust the incident list of a stale source', () => {
    const [entry] = buildAffectedEntries([
      svc('mistral', 'Mistral', 'degraded', [inc('m-1', ago(1 * H))], { incidentSourceStale: true }),
    ])
    expect(entry.key).toBe('service:mistral')
    expect(entry.incident).toBeNull()
  })

  it('lists only services that are affected for display', () => {
    const entries = buildAffectedEntries([
      svc('openrouter', 'OpenRouter', 'operational', [inc('x', ago(1 * H))]),
      svc('cohere', 'Cohere', 'operational', [], { partialCount: 2 }),
      svc('kimi', 'Kimi API', 'unknown'),
      svc('deepgram', 'Deepgram', 'degraded', [inc('d', ago(1 * H))], { sourceDead: true }),
      svc('assemblyai', 'AssemblyAI', 'degraded', [inc('a', ago(1 * H))]),
    ])
    expect(keysOf(entries)).toEqual(['incident:a [assemblyai]'])
  })

  it('breaks a tie on start by the worse state, then by name', () => {
    const t = ago(1 * H)
    const entries = buildAffectedEntries([
      svc('together', 'Together AI', 'degraded', [inc('t', t)]),
      svc('cerebras', 'Cerebras', 'degraded', [inc('c', t)]),
      svc('fireworks', 'Fireworks AI', 'down', [inc('f', t)]),
    ])
    expect(keysOf(entries)).toEqual(['incident:f [fireworks]', 'incident:c [cerebras]', 'incident:t [together]'])
  })

  it('returns nothing when no service is affected', () => {
    expect(buildAffectedEntries([])).toEqual([])
    expect(buildAffectedEntries([svc('claude', 'Claude API', 'operational', [inc('x', ago(1 * H))])])).toEqual([])
  })

  it('survives a malformed payload', () => {
    expect(buildAffectedEntries(undefined)).toEqual([])
    expect(buildAffectedEntries([svc('groq', 'GroqCloud', 'degraded', 'oops')]).map((e) => e.key)).toEqual(['service:groq'])
  })
})

describe('anchorIncidentOf', () => {
  it('at equal impact, picks the open incident that started last, and the larger id on a tie', () => {
    const t = ago(1 * H)
    expect(anchorIncidentOf(svc('x', 'X', 'degraded', [inc('a', ago(3 * H)), inc('b', t), inc('c', t)])).id).toBe('c')
  })

  it('picks a higher impact over a later start; a null impact ranks below minor', () => {
    const at = (id, h, impact) => ({ ...inc(id, ago(h * H)), impact })
    expect(anchorIncidentOf(svc('x', 'X', 'degraded', [at('outage', 30, 'major'), at('slow', 1, 'minor')])).id).toBe('outage')
    expect(anchorIncidentOf(svc('x', 'X', 'degraded', [at('crit', 30, 'critical'), at('maj', 1, 'major')])).id).toBe('crit')
    expect(anchorIncidentOf(svc('x', 'X', 'degraded', [at('minor', 30, 'minor'), at('none', 1, null)])).id).toBe('minor')
  })

  it('keeps a live incident over a higher-impact monitoring one', () => {
    const s = svc('x', 'X', 'degraded', [{ ...inc('mon', ago(1 * H), 'monitoring'), impact: 'critical' }, { ...inc('live', ago(4 * H)), impact: 'minor' }])
    expect(anchorIncidentOf(s).id).toBe('live')
  })
})

describe('issueSort', () => {
  it('is the Overview Issues-tab order: worse state first, then the lower Score', () => {
    const list = [
      svc('a', 'A', 'degraded', [], { aiwatchScore: 90 }),
      svc('b', 'B', 'down', [], { aiwatchScore: 95 }),
      svc('c', 'C', 'degraded', [], { aiwatchScore: 40 }),
    ]
    expect([...list].sort(issueSort).map((s) => s.id)).toEqual(['b', 'c', 'a'])
  })
})

describe('isEntryExpandable', () => {
  const step = { stage: 'investigating', text: 'Looking into it', at: ago(2 * H) }
  const entryOf = (incident) => buildAffectedEntries([svc('x', 'X', 'degraded', incident ? [incident] : [])])[0]

  it('opens only an entry whose incident has timeline steps', () => {
    expect(isEntryExpandable(entryOf({ ...inc('a', ago(1 * H)), timeline: [step] }))).toBe(true)
    expect(isEntryExpandable(entryOf(inc('a', ago(1 * H))))).toBe(false)
  })

  it('does not open an entry that has no incident header', () => {
    const entry = entryOf(null)
    expect(entry.incident).toBeNull()
    expect(isEntryExpandable(entry)).toBe(false)
  })

  it('does not open an entry whose incident has no timeline field', () => {
    const { timeline, ...noTimeline } = inc('a', ago(1 * H))
    expect(timeline).toEqual([])
    expect(isEntryExpandable(entryOf(noTimeline))).toBe(false)
  })
})

describe('otherOpenIncidentsOf (#1978)', () => {
  const idsOf = (list) => list.map((i) => i.id)

  it('returns every open incident but the anchor, newest start first', () => {
    const s = svc('replicate', 'Replicate', 'degraded', [
      inc('registry', ago(30 * H), 'identified'),
      inc('issue', ago(1 * H), 'investigating'),
      inc('mid', ago(5 * H), 'investigating'),
    ])
    expect(anchorIncidentOf(s).id).toBe('issue')
    expect(idsOf(otherOpenIncidentsOf(s))).toEqual(['mid', 'registry'])
  })

  it('keeps a newer monitoring incident when a live one is the anchor', () => {
    const s = svc('x', 'X', 'degraded', [inc('live', ago(4 * H)), inc('mon', ago(1 * H), 'monitoring')])
    expect(anchorIncidentOf(s).id).toBe('live')
    expect(idsOf(otherOpenIncidentsOf(s))).toEqual(['mon'])
  })

  it('applies the anchor filters: no resolved, no status_history row, no unparseable start', () => {
    const s = svc('x', 'X', 'degraded', [
      inc('anchor', ago(1 * H)),
      { ...inc('done', ago(2 * H)), status: 'resolved' },
      { ...inc('synth', ago(3 * H)), derived: 'status_history' },
      inc('nodate', 'not a date'),
      inc('kept', ago(4 * H)),
    ])
    expect(idsOf(otherOpenIncidentsOf(s))).toEqual(['kept'])
  })

  it('is empty for a single open incident, a stale source, or no incidents', () => {
    expect(otherOpenIncidentsOf(svc('a', 'A', 'degraded', [inc('only', ago(H))]))).toEqual([])
    expect(otherOpenIncidentsOf(svc('b', 'B', 'degraded', [inc('1', ago(H)), inc('2', ago(2 * H))], { incidentSourceStale: true }))).toEqual([])
    expect(otherOpenIncidentsOf(svc('c', 'C', 'degraded'))).toEqual([])
  })
})

describe('hasPopoverApi (#2013)', () => {
  const hide = () => {}
  it.each([
    ['a prototype with the popover property and hidePopover', { popover: null, hidePopover: hide }, true],
    ['the popover property with no hidePopover (happy-dom shape)', { popover: null }, false],
    ['hidePopover with no popover property', { hidePopover: hide }, false],
    ['popover only inherited, not own', Object.create({ popover: null, hidePopover: hide }), false],
    ['no prototype (server render)', undefined, false],
  ])('%s → %s', (_label, proto, expected) => {
    expect(hasPopoverApi(proto ?? null)).toBe(expected)
  })
})

// #2184 — each Affected-now card recommends alternatives for its own members only.
describe('#2209 — one incident is one entry', () => {
  const start = ago(H)
  const xaiInc = { ...inc('xai-evt:1', start, 'investigating', '[Grok API: Chat] Outage'), crossEventKey: 'xai:k' }
  const pageInc = { ...inc('ps_1', start, 'monitoring', 'Outage'), crossEventKey: 'xai:k' }

  it('joins cards that carry one event under different ids, showing the half still in progress', () => {
    for (const order of [['xai', 'cursor'], ['cursor', 'xai']]) {
      const byId = { xai: svc('xai', 'SpaceXSI API', 'degraded', [xaiInc]), cursor: svc('cursor', 'Grok Build', 'degraded', [pageInc]) }
      const entries = buildAffectedEntries(order.map((id) => byId[id]))
      expect(entries).toHaveLength(1)
      expect(entries[0].members.map((m) => m.id).sort()).toEqual(['cursor', 'xai'])
      expect(entries[0].incident).toBe(xaiInc)
    }
  })

  it.each([['under another id', pageInc], ['under the same id', xaiInc]])('an operational card carrying the incident %s joins the affected entry, not the still-open list', (_, own) => {
    const services = [svc('xai', 'SpaceXSI API', 'degraded', [xaiInc]), svc('cursor', 'Grok Build', 'operational', [own])]
    expect(keysOf(buildAffectedEntries(services))).toEqual(['incident:xai-evt:1 [xai,cursor]'])
    expect(buildAffectedEntries(services)[0].status).toBe('degraded')
    expect(buildOpenIncidentEntries(services)).toEqual([])
  })

  it('an operational card with a different open incident stays in the still-open list', () => {
    const services = [svc('xai', 'SpaceXSI API', 'degraded', [xaiInc]), svc('cursor', 'Grok Build', 'operational', [inc('other', start)])]
    expect(keysOf(buildAffectedEntries(services))).toEqual(['incident:xai-evt:1 [xai]'])
    expect(keysOf(buildOpenIncidentEntries(services))).toEqual(['incident:other [cursor]'])
  })

  it('a card whose status cannot be read does not join', () => {
    const services = [svc('xai', 'SpaceXSI API', 'degraded', [xaiInc]), svc('cursor', 'Grok Build', 'unknown', [pageInc])]
    expect(keysOf(buildAffectedEntries(services))).toEqual(['incident:xai-evt:1 [xai]'])
  })

  it('suggests no alternative for a joined operational card', () => {
    const services = [svc('deepgram', 'Deepgram', 'degraded', [xaiInc]), svc('openai', 'OpenAI API', 'operational', [pageInc]), svc('cohere', 'Cohere API', 'operational'), svc('fishaudio', 'Fish Audio', 'operational')]
    const [entry] = buildAffectedEntries(services)
    expect(entry.members).toHaveLength(2)
    expect(entryFallbackGroups(entry, services).flatMap((g) => g.items.map((f) => f.id))).toEqual(['fishaudio'])
  })
})

describe('entryFallbackGroups', () => {
  const pool = [
    svc('cohere', 'Cohere API', 'operational'),
    svc('fishaudio', 'Fish Audio', 'operational'),
    svc('turbopuffer', 'turbopuffer', 'operational'),
  ]
  const idsOf = (groups) => groups.flatMap((g) => g.items.map((f) => f.id))
  const entryOf = (...members) => ({ key: 'k', incident: null, status: 'degraded', members })

  it('answers each entry with its own members\' alternatives, not another entry\'s', () => {
    const openai = svc('openai', 'OpenAI API', 'degraded', [inc('o', ago(H))])
    const deepgram = svc('deepgram', 'Deepgram', 'degraded', [inc('d', ago(H))])
    const services = [openai, deepgram, ...pool]
    expect(idsOf(entryFallbackGroups(entryOf(openai), services))).toEqual(['cohere'])
    expect(idsOf(entryFallbackGroups(entryOf(deepgram), services))).toEqual(['fishaudio'])
  })

  it('covers every affected member of a shared-incident entry', () => {
    const openai = svc('openai', 'OpenAI API', 'degraded', [inc('shared', ago(H))])
    const deepgram = svc('deepgram', 'Deepgram', 'degraded', [inc('shared', ago(H))])
    const ids = idsOf(entryFallbackGroups(entryOf(openai, deepgram), [openai, deepgram, ...pool]))
    expect(ids).toContain('cohere')
    expect(ids).toContain('fishaudio')
  })

  it('leaves out a member that has a region switch', () => {
    const regional = svc('pinecone', 'Pinecone', 'degraded', [{ ...inc('p', ago(H), 'investigating', '[AWS][us-east-1] 5xx errors on read'), componentNames: ['AWS us-east-1'] }])
    const global = svc('pinecone', 'Pinecone', 'degraded', [inc('p', ago(H), 'investigating', 'Elevated errors')])
    expect(entryFallbackGroups(entryOf(regional), [regional, ...pool])).toEqual([])
    expect(idsOf(entryFallbackGroups(entryOf(global), [global, ...pool]))).toEqual(['turbopuffer'])
  })
})
