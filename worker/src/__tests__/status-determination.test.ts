import { describe, it, expect, vi } from 'vitest'
import { normalizeStatus } from '../parsers/statuspage'
import { filterIncidents, SERVICES, worstStatus, resolveSvcStatus, resolveSvcComponents, pickBreakdownComponents, classifyStatusPageFailure, coverageDaysFrom, MIN_COVERAGE_DAYS, existedInMonth, TRACKED_COMPONENT_IDS } from '../services'
import type { Incident, ServiceConfig } from '../types'
import { type KVLike, type TrackingStateBlob } from '../utils'

describe('classifyStatusPageFailure (#689)', () => {
  it('treats a 4xx as a dead source (page deactivated/gone — NOT a service degradation)', () => {
    for (const s of [400, 401, 403, 404, 410, 451]) {
      expect(classifyStatusPageFailure(s), `HTTP ${s}`).toBe('dead-source')
    }
  })
  it('treats a 5xx / network-error (0) as transient → keeps the degrade path', () => {
    for (const s of [500, 502, 503, 504, 0]) {
      expect(classifyStatusPageFailure(s), `HTTP ${s}`).toBe('transient')
    }
  })
})

/**
 * Tests for the svcStatus determination logic in services.ts.
 * Extracted as pure functions to validate the status fallback behavior
 * when statusComponent/statusComponentId is missing or not found.
 */

interface StatusConfig {
  statusComponent?: string
  statusComponentId?: string
  statusComponentIds?: string[]
  displayComponentIds?: string[]
  displayAllComponents?: boolean
  componentDenylist?: string[]
  componentSurfaces?: string[]
  componentGroups?: Record<string, string>
}

interface SummaryData {
  status: { indicator: string }
  components?: Array<{ id: string; name: string; status: string }>
}

interface FilteredIncident {
  status: string
}

// Tests call the production resolver directly (no test mirror) so a future change
// to status-resolution logic cannot pass the tests by drifting from runtime.
const determineSvcStatus = (config: StatusConfig, summary: SummaryData, filtered: FilteredIncident[]): string =>
  resolveSvcStatus(config, summary, filtered)

describe('svcStatus determination', () => {
  describe('no component configured (e.g., OpenAI API after migration)', () => {
    const config: StatusConfig = {} // no statusComponent or statusComponentId

    it('BUG REPRO: old logic returned degraded for ChatGPT-only incident', () => {
      // Before fix: no component → return overall directly → degraded (cross-contamination)
      const summary: SummaryData = { status: { indicator: 'minor' } }
      const filtered: FilteredIncident[] = [] // ChatGPT incident excluded by incidentExclude

      // Old logic: `if (!config.statusComponent && !config.statusComponentId) return overall`
      // → normalizeStatus('minor') = 'degraded' ← BUG: OpenAI API incorrectly degraded
      const oldLogicResult = normalizeStatus(summary.status.indicator)
      expect(oldLogicResult).toBe('degraded') // confirms the bug existed

      // New logic: no matching incidents → operational
      expect(determineSvcStatus(config, summary, filtered)).toBe('operational') // fix works
    })

    it('returns operational when overall is minor but no matching incidents', () => {
      // ChatGPT-only incident makes overall "minor", but OpenAI API has no matching incidents after filtering
      const summary: SummaryData = { status: { indicator: 'minor' } }
      const filtered: FilteredIncident[] = [] // all incidents excluded by incidentExclude

      expect(determineSvcStatus(config, summary, filtered)).toBe('operational')
    })

    it('returns degraded when overall is minor and has matching unresolved incidents', () => {
      const summary: SummaryData = { status: { indicator: 'minor' } }
      const filtered: FilteredIncident[] = [{ status: 'investigating' }]

      expect(determineSvcStatus(config, summary, filtered)).toBe('degraded')
    })

    it('returns down when overall is major and has matching unresolved incidents', () => {
      const summary: SummaryData = { status: { indicator: 'major' } }
      const filtered: FilteredIncident[] = [{ status: 'identified' }]

      expect(determineSvcStatus(config, summary, filtered)).toBe('down')
    })

    it('returns operational when overall is operational', () => {
      const summary: SummaryData = { status: { indicator: 'none' } }
      const filtered: FilteredIncident[] = []

      expect(determineSvcStatus(config, summary, filtered)).toBe('operational')
    })

    it('returns operational when overall is major but all incidents are resolved', () => {
      // Edge case: overall still shows major (stale) but all incidents are resolved
      const summary: SummaryData = { status: { indicator: 'major' } }
      const filtered: FilteredIncident[] = [{ status: 'resolved' }]

      expect(determineSvcStatus(config, summary, filtered)).toBe('operational')
    })
  })

  describe('with statusComponentId configured', () => {
    const config: StatusConfig = { statusComponentId: 'comp-api-123' }

    it('uses component status when component exists', () => {
      const summary: SummaryData = {
        status: { indicator: 'minor' }, // overall degraded
        components: [{ id: 'comp-api-123', name: 'API', status: 'operational' }],
      }
      expect(determineSvcStatus(config, summary, [])).toBe('operational')
    })

    it('falls back to overall when component not found', () => {
      const summary: SummaryData = {
        status: { indicator: 'minor' },
        components: [{ id: 'other-comp', name: 'Other', status: 'operational' }],
      }
      // Component not found → falls back to overall (minor → degraded)
      expect(determineSvcStatus(config, summary, [])).toBe('degraded')
    })

    it('uses component degraded status even when overall is operational', () => {
      const summary: SummaryData = {
        status: { indicator: 'none' },
        components: [{ id: 'comp-api-123', name: 'API', status: 'degraded_performance' }],
      }
      expect(determineSvcStatus(config, summary, [])).toBe('degraded')
    })
  })

  describe('with statusComponent (name-based) configured', () => {
    const config: StatusConfig = { statusComponent: 'Claude API' }

    it('matches component by name prefix', () => {
      const summary: SummaryData = {
        status: { indicator: 'minor' },
        components: [{ id: 'x', name: 'Claude API (Production)', status: 'operational' }],
      }
      expect(determineSvcStatus(config, summary, [])).toBe('operational')
    })

    it('falls back to overall when no component name matches', () => {
      const summary: SummaryData = {
        status: { indicator: 'minor' },
        components: [{ id: 'x', name: 'Other Service', status: 'operational' }],
      }
      expect(determineSvcStatus(config, summary, [])).toBe('degraded')
    })
  })

  describe('with statusComponentIds (multi-component, worst-of) — #379', () => {
    // Models the cursor case: IDE primary + Cloud Agents + Automations
    const config: StatusConfig = {
      statusComponentId: 'ide',
      statusComponentIds: ['ide', 'cloud-agents', 'automations'],
    }

    it('returns operational when all tracked components are operational', () => {
      const summary: SummaryData = {
        status: { indicator: 'none' },
        components: [
          { id: 'ide', name: 'IDE', status: 'operational' },
          { id: 'cloud-agents', name: 'Cloud Agents', status: 'operational' },
          { id: 'automations', name: 'Automations', status: 'operational' },
          { id: 'marketplace', name: 'Marketplace', status: 'operational' },
        ],
      }
      expect(determineSvcStatus(config, summary, [])).toBe('operational')
    })

    it('flips to degraded when a non-primary component is partial_outage (the bug)', () => {
      // Live cursor case 2026-05-04 23:32 UTC — IDE OK but Cloud Agents/Automations down.
      // Pre-#379 single-statusComponentId logic returned operational; now must be degraded.
      const summary: SummaryData = {
        status: { indicator: 'minor' },
        components: [
          { id: 'ide', name: 'IDE', status: 'operational' },
          { id: 'cloud-agents', name: 'Cloud Agents', status: 'partial_outage' },
          { id: 'automations', name: 'Automations', status: 'partial_outage' },
        ],
      }
      expect(determineSvcStatus(config, summary, [])).toBe('degraded')
    })

    it('returns down when any tracked component is major_outage (worst wins)', () => {
      const summary: SummaryData = {
        status: { indicator: 'minor' },
        components: [
          { id: 'ide', name: 'IDE', status: 'partial_outage' },
          { id: 'cloud-agents', name: 'Cloud Agents', status: 'major_outage' },
          { id: 'automations', name: 'Automations', status: 'operational' },
        ],
      }
      expect(determineSvcStatus(config, summary, [])).toBe('down')
    })

    it('ignores untracked components (e.g. Marketplace status does not affect badge)', () => {
      const summary: SummaryData = {
        status: { indicator: 'minor' },
        components: [
          { id: 'ide', name: 'IDE', status: 'operational' },
          { id: 'cloud-agents', name: 'Cloud Agents', status: 'operational' },
          { id: 'automations', name: 'Automations', status: 'operational' },
          { id: 'marketplace', name: 'Marketplace', status: 'major_outage' }, // not tracked
        ],
      }
      expect(determineSvcStatus(config, summary, [])).toBe('operational')
    })

    it('falls back to overall indicator when none of the tracked ids resolve', () => {
      // Configured ids drifted (page restructured) — nothing matches; fall back to overall.
      // Component-miss alert path picks this up separately so operators can reconcile.
      const summary: SummaryData = {
        status: { indicator: 'minor' },
        components: [{ id: 'unknown-1', name: 'Renamed', status: 'operational' }],
      }
      expect(determineSvcStatus(config, summary, [])).toBe('degraded')
    })

    it('partial id resolution still computes worst-of across the resolved subset', () => {
      // Two of three ids found — worst-of those two is the result.
      const summary: SummaryData = {
        status: { indicator: 'minor' },
        components: [
          { id: 'ide', name: 'IDE', status: 'operational' },
          { id: 'cloud-agents', name: 'Cloud Agents', status: 'partial_outage' },
          // 'automations' missing — drifted away
        ],
      }
      expect(determineSvcStatus(config, summary, [])).toBe('degraded')
    })

    it('ignores empty statusComponentIds and falls back to single statusComponentId', () => {
      const cfg: StatusConfig = { statusComponentId: 'ide', statusComponentIds: [] }
      const summary: SummaryData = {
        status: { indicator: 'minor' },
        components: [{ id: 'ide', name: 'IDE', status: 'operational' }],
      }
      expect(determineSvcStatus(cfg, summary, [])).toBe('operational')
    })
  })

  describe('chatgpt badge with a full_outage component from components.json (#1970)', () => {
    const chatgpt = SERVICES.find((s) => s.id === 'chatgpt')!
    const AGENT = '01JSG1XMJ9RVJJQ0E85NVSJ2AZ'
    const summary: SummaryData = {
      status: { indicator: 'critical' },
      components: chatgpt.statusComponentIds!.map((id) => ({ id, name: id === AGENT ? 'Agent' : id, status: id === AGENT ? 'full_outage' : 'operational' })),
    }

    it('resolves the badge to down', () => {
      expect(chatgpt.statusComponentIds).toContain(AGENT)
      expect(determineSvcStatus(chatgpt, summary, [{ status: 'investigating' }])).toBe('down')
    })

    it('shows the Agent component as down in the breakdown', () => {
      expect(resolveSvcComponents(chatgpt, summary).find((c) => c.id === AGENT)?.status).toBe('down')
    })
  })

  describe('"Codex in ChatGPT Desktop" is a ChatGPT component, not a Codex one (#1008)', () => {
    // 01KMKFAMWKQ81YWSE1Z18R6VHR "Codex in ChatGPT Desktop" is officially in the ChatGPT group
    // (Codex surfaced inside the ChatGPT desktop app). It was mis-attributed to codex, so a
    // ChatGPT-only incident flipped it to partial_outage and dragged the Codex badge to degraded.
    const CODEX_IN_CHATGPT_DESKTOP = '01KMKFAMWKQ81YWSE1Z18R6VHR'
    const codex = SERVICES.find((s) => s.id === 'codex')!
    const chatgpt = SERVICES.find((s) => s.id === 'chatgpt')!

    it('is absent from BOTH of codex\'s component arrays', () => {
      expect(codex.statusComponentIds).not.toContain(CODEX_IN_CHATGPT_DESKTOP)
      expect(codex.displayComponentIds).not.toContain(CODEX_IN_CHATGPT_DESKTOP)
      // Only the four real Codex-product surfaces remain, badge scope == displayed group.
      expect(codex.statusComponentIds).toEqual([
        '01KMP3KP5MGE23B80K1EK4S8PV', // Codex API
        '01KMKFAMWKNQ84Z1766MV08ZDE', // CLI
        '01KMP3KP5M8X0EBTVW6KN327EE', // VS Code extension
        '01JVCV8YSWZFRSM1G5CVP253SK', // Codex Web
      ])
      expect(new Set(codex.displayComponentIds)).toEqual(new Set(codex.statusComponentIds))
    })

    it('is present in BOTH of chatgpt\'s component arrays (correct attribution)', () => {
      expect(chatgpt.statusComponentIds).toContain(CODEX_IN_CHATGPT_DESKTOP)
      expect(chatgpt.displayComponentIds).toContain(CODEX_IN_CHATGPT_DESKTOP)
    })

    it('codex stays operational when only "Codex in ChatGPT Desktop" is partial (its ids are unaffected)', () => {
      // Live 2026-07-15 shape: "Elevated errors affecting ChatGPT" partial-outages the ChatGPT-side
      // components incl. Codex-in-ChatGPT-Desktop, while the Codex product surfaces are operational.
      // indicator:'none' is deliberate — so chatgpt's degraded can ONLY come from the moved
      // component matching in its worst-of, not the overall-indicator fallback (step 4). If the id
      // were still (wrongly) absent from chatgpt, its worst-of would match nothing here and fall
      // back to the 'none' indicator → operational, failing the assertion.
      const summary: SummaryData = {
        status: { indicator: 'none' },
        components: [
          { id: '01KMP3KP5MGE23B80K1EK4S8PV', name: 'Codex API', status: 'operational' },
          { id: '01KMKFAMWKNQ84Z1766MV08ZDE', name: 'CLI', status: 'operational' },
          { id: '01KMP3KP5M8X0EBTVW6KN327EE', name: 'VS Code extension', status: 'operational' },
          { id: '01JVCV8YSWZFRSM1G5CVP253SK', name: 'Codex Web', status: 'operational' },
          { id: CODEX_IN_CHATGPT_DESKTOP, name: 'Codex in ChatGPT Desktop', status: 'partial_outage' },
        ],
      }
      expect(determineSvcStatus(codex as unknown as StatusConfig, summary, [])).toBe('operational')
      // ChatGPT, which now owns the component, correctly reflects the same partial as degraded.
      expect(determineSvcStatus(chatgpt as unknown as StatusConfig, summary, [])).toBe('degraded')
    })

    it('codex still degrades when a genuine Codex-product surface is impaired', () => {
      const summary: SummaryData = {
        status: { indicator: 'minor' },
        components: [
          { id: '01KMP3KP5MGE23B80K1EK4S8PV', name: 'Codex API', status: 'partial_outage' },
          { id: '01KMKFAMWKNQ84Z1766MV08ZDE', name: 'CLI', status: 'operational' },
          { id: '01KMP3KP5M8X0EBTVW6KN327EE', name: 'VS Code extension', status: 'operational' },
          { id: '01JVCV8YSWZFRSM1G5CVP253SK', name: 'Codex Web', status: 'operational' },
        ],
      }
      expect(determineSvcStatus(codex as unknown as StatusConfig, summary, [])).toBe('degraded')
    })
  })

  describe('with displayAllComponents dynamic worst-of (#992) — Cerebras shape', () => {
    // Cerebras: displayAllComponents + statusComponentId, NO statusComponentIds.
    const config: StatusConfig = { displayAllComponents: true, statusComponentId: 'dev' }

    it('worst-ofs EVERY shown component, so a brand-new/untracked model degrades the badge', () => {
      const summary: SummaryData = {
        status: { indicator: 'none' },
        components: [
          { id: 'dev', name: 'Developer Console', status: 'operational' },
          { id: 'm1', name: 'GPT-OSS-120B', status: 'operational' },
          { id: 'newmodel', name: 'Gemma4-31B-Multimodal', status: 'partial_outage' }, // in no allowlist
        ],
      }
      expect(determineSvcStatus(config, summary, [])).toBe('degraded')
    })

    it('down wins across components', () => {
      const summary: SummaryData = {
        status: { indicator: 'none' },
        components: [
          { id: 'dev', name: 'Developer Console', status: 'operational' },
          { id: 'm1', name: 'GPT-OSS-120B', status: 'major_outage' },
        ],
      }
      expect(determineSvcStatus(config, summary, [])).toBe('down')
    })

    it('all operational → operational', () => {
      const summary: SummaryData = {
        status: { indicator: 'none' },
        components: [
          { id: 'dev', name: 'Developer Console', status: 'operational' },
          { id: 'm1', name: 'GPT-OSS-120B', status: 'operational' },
        ],
      }
      expect(determineSvcStatus(config, summary, [])).toBe('operational')
    })

    it('does NOT pin the badge to the single statusComponentId component (the branch-3 hazard)', () => {
      // Developer Console (the primary) is operational, but a model is down. If the single-
      // component branch ran, the badge would read operational — the exact regression #992 avoids.
      const summary: SummaryData = {
        status: { indicator: 'none' },
        components: [
          { id: 'dev', name: 'Developer Console', status: 'operational' },
          { id: 'm1', name: 'GPT-OSS-120B', status: 'major_outage' },
        ],
      }
      expect(determineSvcStatus(config, summary, [])).toBe('down')
    })

    it('componentDenylist components cannot degrade the badge', () => {
      const cfg: StatusConfig = { displayAllComponents: true, componentDenylist: ['Docs'] }
      const summary: SummaryData = {
        status: { indicator: 'none' },
        components: [
          { id: 'a', name: 'API', status: 'operational' },
          { id: 'docs', name: 'Docs', status: 'major_outage' },
        ],
      }
      expect(determineSvcStatus(cfg, summary, [])).toBe('operational')
    })

    it('BFL keeps its curated statusComponentIds worst-of even WITH displayAllComponents (branch order: #379 before #992)', () => {
      // BFL has both flags: the badge must stay scoped to statusComponentIds, so an untracked
      // component (e.g. Image Generation Services) cannot flip it — the dynamic branch must NOT win.
      const cfg: StatusConfig = { displayAllComponents: true, statusComponentIds: ['a'], componentDenylist: [] }
      const summary: SummaryData = {
        status: { indicator: 'none' },
        components: [
          { id: 'a', name: 'API', status: 'operational' },
          { id: 'b', name: 'Untracked', status: 'major_outage' },
        ],
      }
      expect(determineSvcStatus(cfg, summary, [])).toBe('operational')
    })

    it('a no-id displayAllComponents service (cohere/groq) stays on the OVERALL indicator, not the dynamic worst-of (branch-1 precedence — a Playground blip must not flip the API badge)', () => {
      const cfg: StatusConfig = { displayAllComponents: true, componentDenylist: ['Docs', 'Website'] }
      const summary: SummaryData = {
        status: { indicator: 'none' },
        components: [
          { id: 'a', name: 'API', status: 'operational' },
          { id: 'b', name: 'Playground', status: 'major_outage' }, // would degrade IF worst-of applied
        ],
      }
      expect(determineSvcStatus(cfg, summary, [])).toBe('operational') // overall 'none' wins
    })
  })
})

describe('worstStatus helper (#379)', () => {
  it('returns operational for empty input (no components matched)', () => {
    expect(worstStatus([])).toBe('operational')
  })
  it('returns operational when all are operational', () => {
    expect(worstStatus(['operational', 'operational'])).toBe('operational')
  })
  it('promotes to degraded when any is degraded', () => {
    expect(worstStatus(['operational', 'degraded', 'operational'])).toBe('degraded')
  })
  it('promotes to down when any is down (overrides degraded)', () => {
    expect(worstStatus(['operational', 'degraded', 'down'])).toBe('down')
  })
  it('handles single-element list', () => {
    expect(worstStatus(['degraded'])).toBe('degraded')
  })
})

describe('resolveSvcComponents — per-component snapshot (#604)', () => {
  const config: StatusConfig = {
    statusComponentId: 'ide',
    statusComponentIds: ['ide', 'cloud-agents', 'automations'],
  }

  it('returns the matched subset in configured order, normalized', () => {
    const summary: SummaryData = {
      status: { indicator: 'minor' },
      components: [
        { id: 'cloud-agents', name: 'Cloud Agents', status: 'partial_outage' }, // page order differs
        { id: 'ide', name: 'IDE', status: 'operational' },
        { id: 'automations', name: 'Automations', status: 'major_outage' },
        { id: 'marketplace', name: 'Marketplace', status: 'operational' }, // untracked — excluded
      ],
    }
    expect(resolveSvcComponents(config, summary)).toEqual([
      { id: 'ide', name: 'IDE', status: 'operational' },
      { id: 'cloud-agents', name: 'Cloud Agents', status: 'degraded' },
      { id: 'automations', name: 'Automations', status: 'down' },
    ])
  })

  it('omits ids that drifted out of the page but keeps the rest (still ≥2)', () => {
    const summary: SummaryData = {
      status: { indicator: 'minor' },
      components: [
        { id: 'ide', name: 'IDE', status: 'operational' },
        { id: 'cloud-agents', name: 'Cloud Agents', status: 'partial_outage' },
        // 'automations' missing
      ],
    }
    expect(resolveSvcComponents(config, summary)).toEqual([
      { id: 'ide', name: 'IDE', status: 'operational' },
      { id: 'cloud-agents', name: 'Cloud Agents', status: 'degraded' },
    ])
  })

  it('self-gates to [] when drift leaves only ONE matched id (a 1-row breakdown is redundant with the badge)', () => {
    // 3 ids configured, but only 'ide' survives on the page → the ≥2 display gate suppresses the field.
    const summary: SummaryData = {
      status: { indicator: 'minor' },
      components: [{ id: 'ide', name: 'IDE', status: 'operational' }],
    }
    expect(resolveSvcComponents(config, summary)).toEqual([])
  })

  it('returns [] for single-component services (no statusComponentIds) — redundant with the badge', () => {
    const single: StatusConfig = { statusComponentId: 'api' }
    const summary: SummaryData = {
      status: { indicator: 'none' },
      components: [{ id: 'api', name: 'API', status: 'operational' }],
    }
    expect(resolveSvcComponents(single, summary)).toEqual([])
  })

  it('returns [] when statusComponentIds is empty', () => {
    const summary: SummaryData = {
      status: { indicator: 'none' },
      components: [{ id: 'ide', name: 'IDE', status: 'operational' }],
    }
    expect(resolveSvcComponents({ statusComponentIds: [] }, summary)).toEqual([])
  })

  it('returns [] when the page exposes no components array', () => {
    expect(resolveSvcComponents(config, { status: { indicator: 'none' } })).toEqual([])
  })

  it('returns [] when none of the configured ids resolve (full drift)', () => {
    const summary: SummaryData = {
      status: { indicator: 'minor' },
      components: [{ id: 'renamed-1', name: 'Renamed', status: 'operational' }],
    }
    expect(resolveSvcComponents(config, summary)).toEqual([])
  })

  // #606 — display-only list, decoupled from the badge (no statusComponentIds)
  it('drives the breakdown from displayComponentIds when statusComponentIds is absent', () => {
    const displayOnly: StatusConfig = { displayComponentIds: ['tts', 'stt'] }
    const summary: SummaryData = {
      status: { indicator: 'none' },
      components: [
        { id: 'tts', name: 'Text to Speech', status: 'operational' },
        { id: 'stt', name: 'Speech to Text', status: 'partial_outage' },
        { id: 'ui', name: 'UI', status: 'major_outage' }, // not in the curated list — excluded
      ],
    }
    expect(resolveSvcComponents(displayOnly, summary)).toEqual([
      { id: 'tts', name: 'Text to Speech', status: 'operational' },
      { id: 'stt', name: 'Speech to Text', status: 'degraded' },
    ])
  })

  it('self-gates the displayComponentIds path to [] when only ONE resolves (≥2 gate is source-agnostic)', () => {
    const displayOnly: StatusConfig = { displayComponentIds: ['tts', 'stt'] }
    const summary: SummaryData = {
      status: { indicator: 'none' },
      components: [{ id: 'tts', name: 'Text to Speech', status: 'operational' }], // 'stt' drifted out
    }
    expect(resolveSvcComponents(displayOnly, summary)).toEqual([])
  })

  // #606 Category A — dynamic "all except denylist" mode (cohere/groq)
  it('displayAllComponents drops the denylist and tags non-surface components with group:Models', () => {
    const dyn: StatusConfig = { displayAllComponents: true, componentDenylist: ['Docs', 'Website'], componentSurfaces: ['API'] }
    const summary: SummaryData = {
      status: { indicator: 'none' },
      components: [
        { id: 'd', name: 'Docs', status: 'operational' },          // denied
        { id: 'w', name: 'website', status: 'operational' },        // denied (case-insensitive)
        { id: 'm1', name: 'llama-3.3-70b', status: 'major_outage' }, // normalizes → down
        { id: 'm2', name: 'whisper-large-v3', status: 'partial_outage' }, // → degraded
        { id: 'api', name: 'API', status: 'operational' },          // surface → ungrouped
      ],
    }
    expect(resolveSvcComponents(dyn, summary)).toEqual([
      { id: 'm1', name: 'llama-3.3-70b', status: 'down', group: 'Models', placementSource: 'models-fallback' },
      { id: 'm2', name: 'whisper-large-v3', status: 'degraded', group: 'Models', placementSource: 'models-fallback' },
      { id: 'api', name: 'API', status: 'operational', placementSource: 'configured' }, // no group — individual surface row
    ])
  })

  it('groups every surviving component when componentSurfaces is absent', () => {
    const dyn: StatusConfig = { displayAllComponents: true, componentDenylist: [] }
    const summary: SummaryData = {
      status: { indicator: 'none' },
      components: [
        { id: 'm1', name: 'model-a', status: 'operational' },
        { id: 'm2', name: 'model-b', status: 'operational' },
      ],
    }
    expect(resolveSvcComponents(dyn, summary).every((c) => c.group === 'Models')).toBe(true)
  })

  it('displayAllComponents preserves an explicit provider group ahead of the Models fallback', () => {
    const dyn: StatusConfig = {
      displayAllComponents: true,
      componentGroups: { all: 'Endpoints', embeddings: 'Endpoints' },
      componentSurfaces: ['Infrastructure'],
    }
    const summary: SummaryData = {
      status: { indicator: 'none' },
      components: [
        { id: 'all', name: 'All Endpoints', status: 'operational' },
        { id: 'embeddings', name: 'embeddings', status: 'operational' },
        { id: 'model', name: 'command-a', status: 'operational' },
        { id: 'infra', name: 'Infrastructure', status: 'operational' },
      ],
    }
    expect(resolveSvcComponents(dyn, summary).map((c) => [c.name, c.group, c.placementSource])).toEqual([
      ['All Endpoints', 'Endpoints', 'configured'],
      ['embeddings', 'Endpoints', 'configured'],
      ['command-a', 'Models', 'models-fallback'],
      ['Infrastructure', undefined, 'configured'],
    ])
  })

  it('displayAllComponents takes precedence over displayComponentIds / statusComponentIds', () => {
    const dyn: StatusConfig = { displayAllComponents: true, componentDenylist: [], statusComponentIds: ['a'], displayComponentIds: ['b'] }
    const summary: SummaryData = {
      status: { indicator: 'none' },
      components: [
        { id: 'a', name: 'A', status: 'operational' },
        { id: 'b', name: 'B', status: 'operational' },
      ],
    }
    // Dynamic mode wins → both components returned (not just the allowlisted one).
    expect(resolveSvcComponents(dyn, summary).map((c) => c.id)).toEqual(['a', 'b'])
  })

  it('displayAllComponents still self-gates to [] when <2 survive the denylist', () => {
    const dyn: StatusConfig = { displayAllComponents: true, componentDenylist: ['Docs', 'Website'] }
    const summary: SummaryData = {
      status: { indicator: 'none' },
      components: [
        { id: 'd', name: 'Docs', status: 'operational' },
        { id: 'api', name: 'API', status: 'operational' }, // only 1 survives → []
      ],
    }
    expect(resolveSvcComponents(dyn, summary)).toEqual([])
  })

  it('prefers displayComponentIds over statusComponentIds when both are set', () => {
    const both: StatusConfig = { statusComponentIds: ['a', 'b'], displayComponentIds: ['c', 'd'] }
    const summary: SummaryData = {
      status: { indicator: 'none' },
      components: [
        { id: 'a', name: 'A', status: 'operational' },
        { id: 'b', name: 'B', status: 'operational' },
        { id: 'c', name: 'C', status: 'operational' },
        { id: 'd', name: 'D', status: 'operational' },
      ],
    }
    expect(resolveSvcComponents(both, summary).map((c) => c.id)).toEqual(['c', 'd'])
  })

  it('tags displayComponentIds with componentGroups labels; unmapped ids stay ungrouped', () => {
    const cfg: StatusConfig = {
      displayComponentIds: ['http', 'stream', 'h100', 'registry'],
      componentGroups: { http: 'API', stream: 'API', h100: 'Inference and Training' },
    }
    const summary: SummaryData = {
      status: { indicator: 'minor' },
      components: [
        { id: 'http', name: 'HTTP API', status: 'operational' },
        { id: 'stream', name: 'Streaming API', status: 'operational' },
        { id: 'h100', name: 'H100 Hardware', status: 'degraded_performance' },
        { id: 'registry', name: 'Registry', status: 'operational' },
      ],
    }
    const out = resolveSvcComponents(cfg, summary)
    expect(out.map((c) => [c.id, c.group])).toEqual([
      ['http', 'API'],
      ['stream', 'API'],
      ['h100', 'Inference and Training'],
      ['registry', undefined], // unmapped → top-level surface row
    ])
    expect(out.find((c) => c.id === 'h100')?.status).toBe('degraded')
  })
})

describe('displayComponentIds config sanity (#606)', () => {
  // Exact curated counts — guards against a careless edit truncating the list
  const EXPECTED_COUNT: Record<string, number> = { elevenlabs: 8 }

  it('elevenlabs computes uptime over the same components its card shows (#1434)', () => {
    for (const [id, count] of Object.entries(EXPECTED_COUNT)) {
      const svc = SERVICES.find((s) => s.id === id)!
      // ONE list, so the card and the uptime scope cannot diverge: `resolveSvcComponents` falls through
      // to `statusComponentIds` and the incident.io uptime arm reads the same field.
      expect(svc.displayComponentIds, id).toBeUndefined()
      expect(svc.statusComponentIds!.length, id).toBe(count)
      expect(new Set(svc.statusComponentIds).size, id).toBe(count)
    }
  })

  it('every static componentGroups key is a member of that service\'s displayComponentIds (no typo\'d/orphan ULID)', () => {
    // A componentGroups key not present in displayComponentIds is dead config: it would silently fail
    // to tag any rendered component (the component stays an ungrouped surface row), so a mistyped ULID
    // would never group + never error. This pins the map to the curated id list.
    for (const svc of SERVICES) {
      if (!svc.componentGroups) continue
      if (svc.displayAllComponents) continue
      const ids = new Set(svc.displayComponentIds ?? svc.statusComponentIds ?? [])
      for (const key of Object.keys(svc.componentGroups)) {
        expect(ids.has(key), `${svc.id}: componentGroups key ${key} not in displayComponentIds`).toBe(true)
      }
    }
  })

  it('#1384 — Replicate uses the Cloudflare v3 component, not its retired Statuspage roster', () => {
    const replicate = SERVICES.find((s) => s.id === 'replicate')!
    expect(replicate.cloudflareStatusComponentIds).toEqual(['fvgfcmy66tdr'])
    expect(replicate.apiUrl).toBeNull()
    expect(JSON.stringify(replicate)).not.toContain('replicatestatus.com')
  })

  it('#685 — surfaces a degraded ElevenCreative in the elevenlabs breakdown (no more all-green-while-badge-degraded)', () => {
    const elevenlabs = SERVICES.find((s) => s.id === 'elevenlabs')!
    const CREATIVE = '01M52EJT2ZR0TCK0EARKESJ8NW'
    expect(elevenlabs.statusComponentIds, 'ElevenCreative must be curated in (the #685 fix)').toContain(CREATIVE)
    // Summary where every curated component is operational EXCEPT ElevenCreative (degraded) — the exact
    // shape that previously rendered all-green while the badge (overall indicator) read degraded.
    const summary = {
      status: { indicator: 'minor' },
      components: elevenlabs.statusComponentIds!.map((id) => ({
        id,
        name: id === CREATIVE ? 'ElevenCreative' : `Surface ${id.slice(-4)}`,
        status: id === CREATIVE ? 'degraded_performance' : 'operational',
      })),
    }
    const out = resolveSvcComponents(elevenlabs, summary)
    expect(out).toHaveLength(elevenlabs.statusComponentIds!.length)
    const creative = out.find((c) => c.id === CREATIVE)
    expect(creative, 'ElevenCreative now appears in the breakdown').toBeDefined()
    expect(creative!.name).toBe('ElevenCreative')
    expect(creative!.status).toBe('degraded') // degraded_performance normalized → 'degraded'
  })

  it('cohere + groq use dynamic displayAllComponents with the Docs/Website denylist, surface lists, and NO badge ids', () => {
    const EXPECTED_SURFACES: Record<string, string[]> = {
      groq: ['API'],
      cohere: ['Coral', 'Infrastructure', 'Playground'],
    }
    for (const id of ['cohere', 'groq']) {
      const svc = SERVICES.find((s) => s.id === id)!
      expect(svc.displayAllComponents, id).toBe(true)
      expect(svc.componentDenylist, id).toEqual(['Docs', 'Website'])
      expect(svc.componentSurfaces, id).toEqual(EXPECTED_SURFACES[id])
      if (id === 'cohere') {
        expect(svc.componentGroups).toEqual({
          '01M1ETCNNYXYNTJY9J6RMJYKWB': 'Endpoints',
          '01HQ6CA39NZ5X3PRFPN71Q89TE': 'Endpoints',
        })
        expect(svc.componentGroupsInline).toBe(true)
      }
      // Dynamic mode is display-only and must not configure id-list breakdowns or feed the badge.
      expect(svc.displayComponentIds, id).toBeUndefined()
      expect(svc.statusComponentIds, id).toBeUndefined()
    }
  })

  // #606 Category B — shared status.openai.com page split across 3 services by the official groups.
  // #1008: "Codex in ChatGPT Desktop" moved from codex (5→4) to its official ChatGPT group (11→12).
  // #1010: `Compliance API` joined chatgpt's badge scope (12→13), then `Sites` + `ChatGPT Work` once
  // their `data_available_since` cleared 30 days (13→15). One retired component later left the scope (15→14).
  // #1821: `Compliance API` left chatgpt's scope (16→15).
  const SHARED_PAGE_COUNT: Record<string, number> = { openai: 14, chatgpt: 14, codex: 4 }

  // #693 follow-up — openai/chatgpt/codex now SCOPE the badge to their official-group components
  // via a worst-of statusComponentIds (was: no statusComponentIds → overall page indicator). This
  // stops a non-API component from flipping the OpenAI API badge. The curated group == displayComponentIds.
  const SHARED_PAGE_PRIMARY: Record<string, string> = {
    openai: '01JMXBRMFE6N2NNT7DG6XZQ6PW',   // Chat Completions
    chatgpt: '01JMXBNJXGV1T5GT2M9XA83XNG',  // Conversations
    codex: '01KMP3KP5MGE23B80K1EK4S8PV',    // Codex API
  }
  it('openai/chatgpt/codex scope the badge to their official-group worst-of statusComponentIds (#693 follow-up)', () => {
    for (const [id, count] of Object.entries(SHARED_PAGE_COUNT)) {
      const svc = SERVICES.find((s) => s.id === id)!
      expect(svc.displayComponentIds!.length, id).toBe(count)
      expect(new Set(svc.displayComponentIds).size, id).toBe(count)
      // Badge now follows the curated group (worst-of), not the overall indicator.
      expect(svc.statusComponentIds, id).toBeDefined()
      expect(svc.statusComponentIds!.length, id).toBe(count)
      expect(new Set(svc.statusComponentIds).size, id).toBe(count)
      // Same id set as the breakdown (badge scope == displayed group).
      expect(new Set(svc.statusComponentIds), id).toEqual(new Set(svc.displayComponentIds))
      // primary statusComponentId = incidentIoComponentId, listed first in statusComponentIds
      // (#379 convention).
      expect(svc.statusComponentId, id).toBe(SHARED_PAGE_PRIMARY[id])
      expect(svc.statusComponentIds![0], id).toBe(SHARED_PAGE_PRIMARY[id])
    }
  })

  it.each([
    ['#1544', '01K8C008QVXHA6JX98PAS42VPD'],
    ['#2160 GPTs', '01JSFK5QX36ZRW0TW0ZV0ZYFXQ'],
  ])('does not retain the retired ChatGPT component in either fixed scope (%s)', (_label, retired) => {
    const chatgpt = SERVICES.find((s) => s.id === 'chatgpt')!
    expect(chatgpt.statusComponentIds).not.toContain(retired)
    expect(chatgpt.displayComponentIds).not.toContain(retired)
  })

  // `componentsUrl` per service is asserted in component-mismatch.test.ts (#783/#1175), beside the
  // miss-check it protects.

  describe('coverageDaysFrom (#802)', () => {
    const NOW = '2026-06-26T00:00:00.000Z'
    it('returns null for an absent addedAt (established service → full coverage)', () => {
      expect(coverageDaysFrom(undefined, NOW)).toBe(null)
    })
    it('returns floored whole days since addedAt', () => {
      expect(coverageDaysFrom('2026-06-24', NOW)).toBe(2)
      expect(coverageDaysFrom('2026-05-27', NOW)).toBe(30) // exactly at the boundary
    })
    it('never negative (a future addedAt clamps to 0)', () => {
      expect(coverageDaysFrom('2026-07-01', NOW)).toBe(0)
    })
    it('returns null on an unparseable date (fail-open — no coverage gate)', () => {
      expect(coverageDaysFrom('not-a-date', NOW)).toBe(null)
    })
    it('MIN_COVERAGE_DAYS is 30', () => {
      expect(MIN_COVERAGE_DAYS).toBe(30)
    })
  })

  describe('existedInMonth (#909 — post-month roster leak)', () => {
    const JUNE_END = '2026-06-30'
    it('keeps an established service (no addedAt)', () => {
      expect(existedInMonth(undefined, JUNE_END)).toBe(true)
    })
    it('drops a service added AFTER the month (turbopuffer / Twelve Labs case)', () => {
      expect(existedInMonth('2026-07-01', JUNE_END)).toBe(false)
      expect(existedInMonth('2026-07-02', JUNE_END)).toBe(false)
    })
    it('keeps a genuine mid-month add (partial coverage — ranking gate handles it)', () => {
      expect(existedInMonth('2026-06-15', JUNE_END)).toBe(true)
    })
    it('keeps a service added on the month-end day (boundary inclusive)', () => {
      expect(existedInMonth('2026-06-30', JUNE_END)).toBe(true)
    })
    it('tolerates an ISO datetime addedAt (compares the date prefix)', () => {
      expect(existedInMonth('2026-07-01T12:00:00.000Z', JUNE_END)).toBe(false)
      expect(existedInMonth('2026-06-30T23:59:00.000Z', JUNE_END)).toBe(true)
    })
    it('fails OPEN on a malformed addedAt (keeps — never silently drops a real service)', () => {
      expect(existedInMonth('garbage', JUNE_END)).toBe(true)
      expect(existedInMonth('2026-6-1', JUNE_END)).toBe(true) // non-zero-padded → not ISO shape → kept
    })
  })

  it('#802 — every service carrying addedAt uses an ISO YYYY-MM-DD date (drives coverageDays)', () => {
    // addedAt is stamped on recently-added services; absent on established ones. Any present value must
    // be a valid ISO date so coverageDaysFrom doesn't fail-open and silently drop the ranking gate.
    const ISO = /^\d{4}-\d{2}-\d{2}$/
    for (const s of SERVICES) {
      if (s.addedAt != null) {
        expect(ISO.test(s.addedAt), `${s.id} addedAt`).toBe(true)
        expect(Number.isNaN(Date.parse(s.addedAt)), `${s.id} addedAt parseable`).toBe(false)
      }
    }
  })

  it('LEAK GUARD: the 3 shared-page services have DISJOINT component ids (no sibling-service leak)', () => {
    const lists = ['openai', 'chatgpt', 'codex'].map((id) => SERVICES.find((s) => s.id === id)!.displayComponentIds!)
    const all = lists.flat()
    // Every id assigned to exactly one service → flat length === unique count.
    expect(new Set(all).size).toBe(all.length)
    expect(all.length).toBe(14 + 14 + 4)
  })

  // #606 — single-owner statuspages: a curated displayComponentIds breakdown + the existing
  // single statusComponentId badge (so the badge is unchanged; statusComponentIds plural absent).
  const SINGLE_OWNER_COUNT: Record<string, number> = { assemblyai: 6 }

  it('single-owner services carry the curated displayComponentIds count, keep their badge statusComponentId, and have no worst-of statusComponentIds', () => {
    for (const [id, count] of Object.entries(SINGLE_OWNER_COUNT)) {
      const svc = SERVICES.find((s) => s.id === id)!
      expect(svc.displayComponentIds, id).toBeDefined()
      expect(svc.displayComponentIds!.length, id).toBe(count)
      expect(new Set(svc.displayComponentIds).size, id).toBe(count)
      // Badge unchanged: still a single statusComponentId, never the worst-of statusComponentIds.
      expect(svc.statusComponentId, id).toBeDefined()
      expect(svc.statusComponentIds, id).toBeUndefined()
    }
  })

  it.each([
    ['assemblyai', ['rfh9swc12f9h', '12wrfd55ml3r', '74m51w396x54']],
    ['deepgram', ['cvbdk3fslx9v', 't80v4qz2jdsf']],
    ['twelvelabs', ['29c68cnyd14l', '20930d4nz774']],
    ['voyageai', ['p4zzcfjd8p5q']],
  ])('#1821 — %s keeps its consoles, playgrounds, dashboards and billing as Reference', (id, ref) => {
    expect(SERVICES.find((s) => s.id === id)!.referenceComponentIds).toEqual(ref)
  })

  it.each([
    ['assemblyai', ['kygwc83t1rfg', '20vm7q71wjcn', 'psxcg5mfhznq', 'wf7qfdqlvv62', '6kk0sgv9xwt0', 'lw1c968zgtg6']],
    ['deepgram', ['m49xkwqkc4kh', 's6v5z4lsl658', '6854s60zwxgw', 'n25c7zcftj6w', 'r2z04fcdhhzb', '7n3stjcbj4bx', 'vsnk4gb1bb47', 'vm1x1v101qtn']],
  ])('#1821 — %s shows only the counted API surfaces as breakdown rows', (id, rows) => {
    expect(SERVICES.find((s) => s.id === id)!.displayComponentIds).toEqual(rows)
  })

  it('#1821 — deepgram badges its Public API group and Management APIs', () => {
    expect(SERVICES.find((s) => s.id === 'deepgram')!.statusComponentIds).toEqual(['cv8l6gg3cb9d', 'vm1x1v101qtn'])
  })

  it('#1821 — pinecone and twelvelabs badge over every top-level row they show', () => {
    const pinecone = SERVICES.find((s) => s.id === 'pinecone')!
    expect(pinecone.statusComponentIds).toEqual(['r7tngp2p3sjd', 'g7400gqyfhh9', 'hrgtfbcqygpc', '34h37xk5ltv1', 'pxr1b208pdh1'])
    expect([...pinecone.displayComponentIds!].sort()).toEqual([...pinecone.statusComponentIds!].sort())
    expect(pinecone.referenceComponentIds).toEqual(['jhky1rj0ps27'])
    const twelvelabs = SERVICES.find((s) => s.id === 'twelvelabs')!
    expect(twelvelabs.statusComponentIds).toEqual(['mvv53x91b74m', '28vf3d4r3tjg'])
    expect(twelvelabs.displayComponentIds).toHaveLength(20)
    expect(SERVICES.find((s) => s.id === 'voyageai')!.displayComponentIds).toBeUndefined()
  })

  it('every BetterStack service excludes the Website section from their breakdown (#606 Cat C1)', () => {
    // parseBetterStackComponents reads componentDenylist; without it the marketing "Website" row leaks.
    // #1198 follow-up: this used to be a hand-maintained id list, and helicone had silently been missing
    // from it since #802 (same config shape as the rest — betterStackUrl + componentDenylist:['Website']
    // — just never added here) despite the list otherwise being kept in sync (fireworks was removed from
    // it in #1198). A hardcoded roster is exactly how that omission happened, so derive it from the real
    // config instead — the length pin below is what forces this test to notice the NEXT roster change.
    const betterStackIds = SERVICES.filter((s) => s.betterStackUrl).map((s) => s.id)
    expect(betterStackIds.length, 'BetterStack roster changed — update this comment/count if intentional').toBe(7)
    // #1829 — beyond Website, the #1821 Reference verdicts (consoles) this path can only express by denial.
    expect(Object.fromEntries(betterStackIds.map((id) => [id, SERVICES.find((s) => s.id === id)!.componentDenylist]))).toEqual({
      together: ['Website'],
      fishaudio: ['Website'],
      huggingface: ['Website', 'Inference Endpoints UI'],
      modal: ['Website', 'Dashboard'],
      helicone: ['Website'],
      luma: ['Website'],
      firecrawl: ['firecrawl.dev'],
    })
  })

  it('#1198 — fireworks migrated off BetterStack to the incident.io compat API (overall-indicator badge, dynamic breakdown, worst-of uptime over every page component)', () => {
    const svc = SERVICES.find((s) => s.id === 'fireworks')!
    expect(svc.betterStackUrl).toBeUndefined()
    expect(svc.rssFeedUrl).toBeUndefined()
    expect(svc.apiUrl).toBe('https://status.fireworks.ai/api/v2/summary.json')
    expect(svc.incidentIoBaseUrl).toBe('https://status.fireworks.ai/incidents')
    // No statusComponent*, so resolveSvcStatus returns at its first branch (overall page indicator) —
    // same bucket as cohere/groq/together. displayAllComponents drives only the BREAKDOWN (no
    // canonical single component to single out or deny there).
    expect(svc.statusComponent).toBeUndefined()
    expect(svc.statusComponentId).toBeUndefined()
    expect(svc.statusComponentIds).toBeUndefined()
    expect(svc.displayAllComponents).toBe(true)
    expect(svc.componentDenylist).toBeUndefined()
    // #1709 — uptime is the worst-of every component the page lists, with a single anchor id.
    expect(svc.incidentIoComponentId).toBe('01KTM9PHXTQ0YX1ZM3TRVACTK8')
    expect(svc.uptimeOverPageComponents).toBe(true)
    // holdShortIncidents, NOT flapSuppression: incident.io titles carry no "— down/recovered" suffix,
    // so flapSuppression's isFlapNotice title regex would never match — see alerts.test.ts for the
    // behavioral coverage (a real per-model blip must still be held, using the real SERVICES config).
    expect(svc.flapSuppression).toBeUndefined()
    expect(svc.holdShortIncidents).toBe(true)
  })

  it('#1821 — langsmith counts every component it shows; Billing is Reference and roster-audit excluded', () => {
    const svc = SERVICES.find((s) => s.id === 'langsmith')!
    const billing = '01KX6FV0RR5Q12SE5Q6SH2RF8E'
    // Application, API, Run Ingestion, Deployments Control/Data Plane, PromptHub, Fleet, Sandboxes,
    // Bulk Exports, LLM Gateway — the official page's order, 2026-09-28, without Billing.
    expect(svc.displayComponentIds).toEqual([
      '01KX6FV0RRKA56PXCRWEHJTMXM', '01KX6FV0RRSSTKC5V2GPAMCEQR', '01KX6FV0RR5XXJ0SM3NXZRKMBY', '01KX6FV0RR46HM5EVSKG4BVY01',
      '01KX6FV0RRY9DS9G7ZGB46MQQ2', '01KX6FV0RRSDVTKHP03BBR1799', '01KX6FV0RRHHPK0Y474ESRYV0X',
      '01KX6FV0RR6F81Q8VM6KMACNXQ', '01KX6FV0RR0E7AJPG60HR2ZTT9', '01M26K8BYHD6NJP0PMEPB8S0RV',
    ])
    expect([...svc.statusComponentIds!].sort()).toEqual([...svc.displayComponentIds!].sort())
    expect(svc.referenceComponentIds).toEqual([billing])
    expect(svc.rosterAuditExclude).toEqual([billing])
  })

  it('#2226 — lovable counts every component on its page except Credits and billing, which is Reference', () => {
    // status.lovable.dev/api/v2/components.json, 2026-12-24, in page order.
    const page: [string, string][] = [
      ['01JQBEWCXMKCZ3CN39AHT6CCMB', 'Chat'],
      ['01JQBFBXXERB2YG7A1XT5XC4NA', 'Preview'],
      ['01MAJ40QYRMZR6MBR64HYRKT5W', 'Publishing'],
      ['01JQBEWCXMKPX59YG9EHYW13QW', 'Hosting'],
      ['01K2KVNKRDJZ1G7TPHRQ8YX01E', 'Built-in backend'],
      ['01MAJ40QYRV5D20EAWY0PEEDVF', 'Backend management'],
      ['01MAJ40QYRESVBX72QD6PAJZ41', 'AI Gateway'],
      ['01K4A0QXD8ABAV9VK0KE23N18T', 'Login'],
      ['01JQBEWCXM1Y6NFC4WWRX24Y9E', 'Projects and workspaces'],
      ['01MAJ40QYR919TATWK3AB005HA', 'Custom domains'],
      ['01MAJ40QYR4PMYJ049MXNS28HS', 'Emails'],
      ['01MAJ40QYRJ6RQ1VDES6W1A2C8', 'Connectors'],
      ['01MAJ40QYR9YF3Q9NV5K83YWAR', 'Credits and billing'],
      ['01M2866WD7ASFDP7E7ERPXZMM6', 'Desktop app'],
      ['01M2866WD7FJSMBYD7A8TGXQQW', 'Mobile app'],
      ['01KXZXYVW1VK32Q6WWXNC4HF5R', 'API'],
      ['01KWMEZQXNYSW3MR0PERJRZF4K', 'MCP server'],
    ]
    const billing = page.find(([, name]) => name === 'Credits and billing')![0]
    const counted = page.map(([id]) => id).filter((id) => id !== billing)
    const svc = SERVICES.find((s) => s.id === 'lovable')!
    expect(svc.displayComponentIds).toEqual(counted)
    expect(svc.statusComponentIds).toEqual(counted)
    expect(svc.referenceComponentIds).toEqual([billing])
    expect(svc.rosterAuditExclude).toEqual([billing])
    expect(svc.uptimeKnownAbsent).toBeUndefined()
  })

  it('pins the non-obvious official-group assignments (the ones the comments justify)', () => {
    const has = (id: string, compId: string) => SERVICES.find((s) => s.id === id)!.displayComponentIds!.includes(compId)
    // Agent is ChatGPT (not API) per the official grouping.
    expect(has('chatgpt', '01JSG1XMJ9RVJJQ0E85NVSJ2AZ'), 'Agent → chatgpt').toBe(true)
    // The API Login is OpenAI API.
    expect(has('openai', '01JSM5RTJWHRWDTS6Q604VEW3B'), 'API Login → openai').toBe(true)
    // #693 follow-up — FedRAMP / Ads Manager / Ads API are adopted by no monitored service (orphaned
    // by design, so they never flip openai/chatgpt). Asserted through TRACKED_COMPONENT_IDS, which
    // spans every service's id lists; `has` reads only one service's `displayComponentIds`, so it
    // cannot carry a "no service" claim.
    expect(TRACKED_COMPONENT_IDS.has('01KKAD7C71MCCH3FTREMJH4AAS'), 'FedRAMP tracked by no service').toBe(false)
    expect(TRACKED_COMPONENT_IDS.has('01KTQBYVARFJ5KMCSECM06VKCF'), 'Ads Manager tracked by no service').toBe(false)
    expect(TRACKED_COMPONENT_IDS.has('01KVR95C58GGWHV7RYBT32NP11'), 'Ads API tracked by no service').toBe(false)
    // #1821 — `Compliance API` is not counted; #1828 — it is a reference component on chatgpt and openai.
    const chatgptCfg = SERVICES.find((s) => s.id === 'chatgpt')!
    expect(chatgptCfg.statusComponentIds, 'Compliance API not in the badge scope').not.toContain('01JNKS9D9S72PMP1938PVFFQN4')
    expect(has('chatgpt', '01JNKS9D9S72PMP1938PVFFQN4'), 'Compliance API not in the breakdown').toBe(false)
    expect(chatgptCfg.referenceComponentIds).toEqual(['01JNKS9D9S72PMP1938PVFFQN4'])
    expect(SERVICES.find((s) => s.id === 'openai')!.referenceComponentIds).toEqual(['01JNKS9D9S72PMP1938PVFFQN4'])
    expect(chatgptCfg.rosterAuditExclude).toEqual(['01JNKS9D9S72PMP1938PVFFQN4'])
    // #1010 — `Sites` and `ChatGPT Work` are ChatGPT-group members that were held out on first pass
    // while their `data_available_since` was under 30 days, and adopted once it cleared. Asserted on BOTH id lists rather than through `has`, which reads
    // only `displayComponentIds`: the invariant here is `statusComponentIds` ≡ `displayComponentIds`,
    // so a one-sided edit has to fail with a message that names which side went missing.
    for (const [name, id] of [['Sites', '01KX45G1SHQQ9DTAX9S4W7FV8G'], ['ChatGPT Work', '01KX45G1SH21AX5DT93D4HMF0P']] as const) {
      const chatgpt = SERVICES.find((s) => s.id === 'chatgpt')!
      expect(chatgpt.statusComponentIds, `${name} in the badge scope`).toContain(id)
      expect(chatgpt.displayComponentIds, `${name} in the breakdown`).toContain(id)
    }
    // #1008 — "Codex in ChatGPT Desktop" is a ChatGPT-group surface (Codex inside the ChatGPT
    // desktop app), NOT a Codex-product component. It was mis-attributed to codex; now under chatgpt.
    expect(has('chatgpt', '01KMKFAMWKQ81YWSE1Z18R6VHR'), 'Codex in ChatGPT Desktop → chatgpt').toBe(true)
    expect(has('codex', '01KMKFAMWKQ81YWSE1Z18R6VHR'), 'Codex in ChatGPT Desktop NOT in codex').toBe(false)
    // The two Logins are distinct ids (ChatGPT login vs API login) — both present, no collision.
    expect(has('chatgpt', '01JMXBNJXG1S2D9V65P1ZZTD94'), 'ChatGPT Login → chatgpt').toBe(true)
    // #1601 — `Agents`/`Decisions` sit in the APIs group (beside the ChatGPT-group `Agent` above),
    // `dots`/`Space` in the ChatGPT group.
    for (const [svcId, name, id] of [
      ['openai', 'Agents', '01M3Q6W0264T1RJS1YEM47CAQJ'], ['openai', 'Decisions', '01M3Q6W0262E8VW5DE1MJMMN0T'],
      ['openai', 'Live', '01M534EG9N1SYV22NNJPRGYESP'],
      ['chatgpt', 'dots', '01M3Q6NERHVE2WPPAQRHBAC6XB'], ['chatgpt', 'Space', '01M3Q6NERHS4BG0HQ85VAR1SRH'],
    ] as const) {
      expect(has(svcId, id), `${name} → ${svcId}`).toBe(true)
    }
  })
})

describe('pickBreakdownComponents (#606 Cat B)', () => {
  const summary = [{ id: 'a', name: 'A', status: 'operational' }]
  const fetched = [{ id: 'a', name: 'A', status: 'operational' }, { id: 'b', name: 'B', status: 'operational' }]

  it('uses the fetched components.json list when it is a non-empty array (superset wins)', () => {
    expect(pickBreakdownComponents(summary, fetched)).toBe(fetched)
  })

  it('falls back to summary.json components when the fetch yields no array', () => {
    expect(pickBreakdownComponents(summary, undefined)).toBe(summary)
    expect(pickBreakdownComponents(summary, null)).toBe(summary)
    expect(pickBreakdownComponents(summary, { components: 'oops' })).toBe(summary)
  })

  it('falls back to summary.json when the fetched array is empty (avoids blanking the breakdown)', () => {
    expect(pickBreakdownComponents(summary, [])).toBe(summary)
  })
})

describe('SERVICES multi-component config sanity (#379)', () => {
  it('cursor tracks IDE primary + Cloud Agents + Automations + CLI + Cursor IDE (iOS) + Review Agents + Origin + Third-party models', () => {
    const cursor = SERVICES.find((s) => s.id === 'cursor')!
    expect(cursor.statusComponentId).toBe('rflc60xp5jp2') // IDE
    expect(cursor.statusComponentIds).toEqual([
      'rflc60xp5jp2', // IDE
      'mwv1g9sc7kdh', // Cloud Agents
      'k0trcq273dr6', // Automations
      'vsny1qv7v86c', // CLI
      'cursor-ios', // Cursor IDE (iOS) (#1814)
      '2x2chyqwmkzl', // Review Agents
      'xwjpvdf81qh9', // Origin (#1814)
      'third-party-models', // Third-party models (#1916)
    ])
    expect(cursor.referenceComponentIds).toEqual(['jh0714rgjgt4', 'enterprise-dashboard']) // cursor.com, Enterprise Dashboard (#1814)
    expect(cursor.scopeIncidentsToComponent).toBe(true) // #1814 — Grok Bot-only incidents leave the card
  })

  it('claudecode intentionally stays single-component (dependency tracking would clash with incidentKeywords filter)', () => {
    // Pre-merge review caught that adding Claude API as a second tracked component
    // would flip the badge to degraded for API-only incidents that don't match
    // claudecode's `incidentKeywords` (['claude code', 'across surfaces']) — leaving
    // a degraded card with no visible incident. Claude API outages remain visible
    // on the separate `claude` (Claude API) card. See #379 review.
    const cc = SERVICES.find((s) => s.id === 'claudecode')!
    expect(cc.statusComponentId).toBe('yyzkbfz2thpt') // Claude Code (only)
    expect(cc.statusComponentIds).toBeUndefined()
  })

  it('copilot tracks Copilot + Copilot AI Model Providers', () => {
    const cp = SERVICES.find((s) => s.id === 'copilot')!
    expect(cp.statusComponentId).toBe('pjmpxvq2cmr2')
    expect(cp.statusComponentIds).toEqual(['pjmpxvq2cmr2', 'cnnb39dkkk82'])
  })

  it('windsurf tracks Desktop Agent + Desktop Tab on the Devin status page (#1430)', () => {
    const ws = SERVICES.find((s) => s.id === 'windsurf')!
    expect(ws.name).toBe('Windsurf (Devin Desktop)')
    expect(ws.apiUrl).toBe('https://www.devinstatus.com/api/v2/summary.json')
    expect(ws.statusComponentId).toBe('h6z52njyz22z')
    expect(ws.statusComponentIds).toEqual(['h6z52njyz22z', '170m7l75sh6m'])
    expect(ws.incidentComponents).toEqual(['Desktop Agent', 'Desktop Tab'])
    expect(ws.retainIncidentHistoryUntil).toBe('2026-10-23T00:00:00.000Z')
  })

  it('cerebras runs DYNAMIC (displayAllComponents), not a stale allowlist — churny per-model page (#992)', () => {
    // Was a 5-id statusComponentIds allowlist (#391/#379); the lineup churned (2 ids went dead + a new
    // Gemma4-31B-Multimodal appeared untracked), so it's now displayAllComponents like cohere/groq: the
    // breakdown lists every live component and the #992 dynamic worst-of drives the badge, so a model
    // added/retired needs no config edit.
    const cb = SERVICES.find((s) => s.id === 'cerebras')!
    expect(cb.statusComponentId).toBe('83h1cchw4vs4') // Developer Console
    expect(cb.displayAllComponents).toBe(true)
    expect(cb.statusComponentIds).toBeUndefined() // allowlist dropped
  })

  it('primary statusComponentId always appears as the first entry of statusComponentIds', () => {
    // Convention: primary first. Derive the list from
    // SERVICES so every present and future multi-component service is covered without
    // a hand-maintained literal — accidental reordering during config edits is caught.
    const multiComponent = SERVICES.filter((s) => s.statusComponentIds && s.statusComponentId)
    expect(multiComponent.length).toBeGreaterThan(0)
    for (const svc of multiComponent) {
      expect(svc.statusComponentIds![0]).toBe(svc.statusComponentId)
    }
  })
})

/**
 * Tests for the component miss tracking logic in services.ts (#135).
 * Mirrors the tracking block at lines 236-246.
 */
function mockKV(store: Record<string, string> = {}): KVLike {
  return {
    get: vi.fn(async (key: string) => store[key] ?? null),
    put: vi.fn(async (key: string, value: string) => { store[key] = value }),
    delete: vi.fn(async (key: string) => { delete store[key] }),
  }
}

interface ComponentTrackingConfig {
  id: string
  statusComponentId?: string
}

/**
 * Mirrors the component miss tracking logic from services.ts. #1224 — takes the consolidated
 * tracking blob (TrackingStateBlob) directly, matching the real call sites in fetchServiceUntagged.
 */
async function trackComponentMissLogic(
  config: ComponentTrackingConfig,
  components: Array<{ id: string; name: string }> | undefined,
  store: TrackingStateBlob,
): Promise<'tracked' | 'reset' | 'skipped'> {
  if (!config.statusComponentId || !components) return 'skipped'
  const { trackComponentMiss, resetComponentMiss } = await import('../utils')
  const compFound = components.some((c) => c.id === config.statusComponentId)
  if (!compFound) {
    trackComponentMiss(store, config.id)
    return 'tracked'
  } else {
    resetComponentMiss(store, config.id)
    return 'reset'
  }
}

/**
 * Regression tests for #292: ChatGPT has no umbrella component on
 * status.openai.com, so its config omits statusComponentId / incidentIoComponentId
 * and status is resolved from the overall page indicator + incidentKeywords filter
 * alone. Covers both directions (keyword match → degraded/down, unmatched overall
 * → operational via cross-contamination guard) so a future status-page change that
 * silently breaks this path is caught.
 */
describe('ChatGPT without statusComponentId (#292)', () => {
  function mockIncident(overrides: Partial<Incident> = {}): Incident {
    return {
      id: 'inc-1',
      title: 'Test incident',
      status: 'investigating',
      impact: 'major',
      startedAt: '2026-04-20T10:00:00Z',
      resolvedAt: null,
      duration: null,
      timeline: [],
      ...overrides,
    }
  }

  const chatgptConfig = SERVICES.find((s) => s.id === 'chatgpt') as ServiceConfig

  it('config scopes the badge to its consumer components via statusComponentIds; incidentKeywords stays the sole incident filter (#292 → #693 follow-up)', () => {
    // #693 follow-up: chatgpt now scopes its BADGE to its own consumer components (Conversations,
    // Search, Voice mode, …) via a worst-of statusComponentIds. This REPLACES the old #292
    // cross-contamination protection (no statusComponentId → overall-indicator path + the "no relevant
    // incident → operational" guard) with a STRONGER one: the badge follows chatgpt's OWN components,
    // so an OpenAI-API page-level state (e.g. FedRAMP degraded) can't flip it — the API components
    // aren't in chatgpt's set. incidentKeywords is the positive filter; incidentExclude carries ONLY
    // the #990 environment-scope veto ('fedramp'), which runs before the keyword match.
    expect(chatgptConfig).toBeDefined()
    expect(chatgptConfig.statusComponentId).toBe('01JMXBNJXGV1T5GT2M9XA83XNG') // Conversations (primary)
    expect(chatgptConfig.statusComponentIds).toBeDefined()
    expect(chatgptConfig.statusComponent).toBeUndefined()
    expect(chatgptConfig.incidentExclude).toEqual(['fedramp']) // #990 environment-scope veto only
    expect(chatgptConfig.incidentKeywords).toContain('chatgpt')
    expect(chatgptConfig.incidentKeywords).toContain('conversation')
  })

  it('config pins incidentIoComponentId to the Conversations component', () => {
    expect(chatgptConfig.incidentIoComponentId).toBe('01JMXBNJXGV1T5GT2M9XA83XNG')  // Conversations
  })

  it('keyword-matched ChatGPT incident → degraded', () => {
    const incidents = [
      mockIncident({ id: 'chat-1', title: 'Elevated conversation errors' }),
    ]
    const filtered = filterIncidents(incidents, chatgptConfig)
    expect(filtered).toHaveLength(1)

    const summary: SummaryData = { status: { indicator: 'minor' } }
    expect(determineSvcStatus({}, summary, filtered)).toBe('degraded')
  })

  it('OpenAI API-only incident with overall=minor → operational (cross-contamination guard)', () => {
    // Overall page shows "minor" because an OpenAI API incident is active, but
    // the incident title has no ChatGPT keyword → keyword filter drops it →
    // the "no component + no matching incidents → operational" guard kicks in.
    const incidents = [
      mockIncident({ id: 'api-1', title: 'Elevated latency on /v1/responses' }),
    ]
    const filtered = filterIncidents(incidents, chatgptConfig)
    expect(filtered).toHaveLength(0) // keyword filter drops non-ChatGPT incident

    const summary: SummaryData = { status: { indicator: 'minor' } }
    expect(determineSvcStatus({}, summary, filtered)).toBe('operational')
  })

  it('major overall + ChatGPT-matched unresolved incident → down', () => {
    const incidents = [
      mockIncident({ id: 'chat-2', title: 'ChatGPT login failures', status: 'identified' }),
    ]
    const filtered = filterIncidents(incidents, chatgptConfig)
    expect(filtered).toHaveLength(1)

    const summary: SummaryData = { status: { indicator: 'major' } }
    expect(determineSvcStatus({}, summary, filtered)).toBe('down')
  })

  it('stale "minor" overall + all ChatGPT incidents resolved → operational', () => {
    const incidents = [
      mockIncident({ id: 'chat-old', title: 'ChatGPT conversation errors', status: 'resolved' }),
    ]
    const filtered = filterIncidents(incidents, chatgptConfig)
    expect(filtered).toHaveLength(1)

    const summary: SummaryData = { status: { indicator: 'minor' } }
    // Overall stale but no unresolved keyword-matched incident → operational
    expect(determineSvcStatus({}, summary, filtered)).toBe('operational')
  })

  it('overall operational → operational regardless of filter output', () => {
    const summary: SummaryData = { status: { indicator: 'none' } }
    expect(determineSvcStatus({}, summary, [])).toBe('operational')
  })
})

/**
 * Regression tests for #294: OpenAI Codex is a coding agent monitored via
 * status.openai.com with the same no-umbrella-component structure as ChatGPT.
 * Keywords cover all 4 surface components (Codex Web/API, CLI, VS Code ext)
 * via title OR componentNames match. Cross-contamination from OpenAI API /
 * ChatGPT incidents is blocked by the guard in fetchService.
 */
describe('OpenAI Codex without statusComponentId (#294)', () => {
  function mockIncident(overrides: Partial<Incident> = {}): Incident {
    return {
      id: 'cdx-1',
      title: 'Test incident',
      status: 'investigating',
      impact: 'major',
      startedAt: '2026-04-20T10:00:00Z',
      resolvedAt: null,
      duration: null,
      timeline: [],
      ...overrides,
    }
  }

  const codexConfig = SERVICES.find((s) => s.id === 'codex') as ServiceConfig

  it('config: agent category, badge scoped to its own surfaces, keyword coverage for all 4 surfaces', () => {
    expect(codexConfig).toBeDefined()
    expect(codexConfig.category).toBe('agent')
    expect(codexConfig.provider).toBe('OpenAI')
    // #693 follow-up: codex now scopes its badge to its own surfaces (Codex API/CLI/VS Code/Web/App)
    // via a worst-of statusComponentIds, replacing the old overall-indicator + cross-contamination
    // guard (#294) with direct component-scoping. incidentKeywords is the positive filter;
    // incidentExclude carries ONLY the #990 environment-scope veto ('fedramp').
    expect(codexConfig.statusComponentId).toBe('01KMP3KP5MGE23B80K1EK4S8PV') // Codex API (primary)
    expect(codexConfig.statusComponentIds).toBeDefined()
    expect(codexConfig.statusComponent).toBeUndefined()
    expect(codexConfig.incidentExclude).toEqual(['fedramp']) // #990 environment-scope veto only
    expect(codexConfig.incidentIoComponentId).toBe('01KMP3KP5MGE23B80K1EK4S8PV')
    expect(codexConfig.incidentKeywords).toContain('codex')
    expect(codexConfig.incidentKeywords).toContain('cli')
    expect(codexConfig.incidentKeywords).toContain('vs code')
  })

  it('Codex-titled incident → degraded', () => {
    const incidents = [
      mockIncident({ id: 'cdx-load', title: 'Users unable to load ChatGPT and Codex' }),
    ]
    const filtered = filterIncidents(incidents, codexConfig)
    expect(filtered).toHaveLength(1)

    const summary: SummaryData = { status: { indicator: 'minor' } }
    expect(determineSvcStatus({}, summary, filtered)).toBe('degraded')
  })

  it('CLI-only component incident with no keyword in title → matched via componentNames', () => {
    const incidents = [
      mockIncident({ id: 'cli-inc', title: 'Authentication failing', componentNames: ['CLI'] }),
    ]
    const filtered = filterIncidents(incidents, codexConfig)
    expect(filtered).toHaveLength(1) // matched via componentNames

    const summary: SummaryData = { status: { indicator: 'minor' } }
    expect(determineSvcStatus({}, summary, filtered)).toBe('degraded')
  })

  it('VS Code extension-only incident → matched', () => {
    const incidents = [
      mockIncident({ id: 'vsc-inc', title: 'Extension not loading', componentNames: ['VS Code extension'] }),
    ]
    expect(filterIncidents(incidents, codexConfig)).toHaveLength(1)
  })

  it('OpenAI API-only incident with overall=minor → operational (cross-contamination guard)', () => {
    const incidents = [
      mockIncident({ id: 'api-inc', title: 'Elevated latency on /v1/responses', componentNames: ['Responses'] }),
    ]
    const filtered = filterIncidents(incidents, codexConfig)
    expect(filtered).toHaveLength(0)

    const summary: SummaryData = { status: { indicator: 'minor' } }
    expect(determineSvcStatus({}, summary, filtered)).toBe('operational')
  })

  it('ChatGPT-only incident with overall=minor → operational (not leaked into Codex)', () => {
    const incidents = [
      mockIncident({ id: 'chat-inc', title: 'ChatGPT conversation errors', componentNames: ['Feed'] }),
    ]
    const filtered = filterIncidents(incidents, codexConfig)
    // 'codex' keyword doesn't match 'chatgpt', no overlap with 'cli'/'vs code'
    expect(filtered).toHaveLength(0)

    const summary: SummaryData = { status: { indicator: 'minor' } }
    expect(determineSvcStatus({}, summary, filtered)).toBe('operational')
  })

  it('major overall + Codex-matched unresolved incident → down', () => {
    const incidents = [
      mockIncident({ id: 'cdx-major', title: 'Codex Web completely down', status: 'identified' }),
    ]
    const filtered = filterIncidents(incidents, codexConfig)
    const summary: SummaryData = { status: { indicator: 'major' } }
    expect(determineSvcStatus({}, summary, filtered)).toBe('down')
  })
})

describe('component miss tracking (#135)', () => {
  it('tracks miss when statusComponentId is configured but not found', async () => {
    const store: TrackingStateBlob = {}
    const result = await trackComponentMissLogic(
      { id: 'openai', statusComponentId: 'comp-api-123' },
      [{ id: 'other-comp', name: 'Other' }],
      store,
    )
    expect(result).toBe('tracked')
    expect(store.openai?.componentMissCount).toBe(1)
  })

  it('resets miss counter when component is found', async () => {
    const store: TrackingStateBlob = { openai: { componentMissCount: 2 } }
    const result = await trackComponentMissLogic(
      { id: 'openai', statusComponentId: 'comp-api-123' },
      [{ id: 'comp-api-123', name: 'API' }],
      store,
    )
    expect(result).toBe('reset')
    expect(store.openai).toBeUndefined()
  })

  it('skips tracking when no statusComponentId configured', async () => {
    const store: TrackingStateBlob = {}
    const result = await trackComponentMissLogic(
      { id: 'openai' },
      [{ id: 'comp-api-123', name: 'API' }],
      store,
    )
    expect(result).toBe('skipped')
    expect(store.openai).toBeUndefined()
  })

  it('skips tracking when components array is undefined', async () => {
    const store: TrackingStateBlob = {}
    const result = await trackComponentMissLogic(
      { id: 'openai', statusComponentId: 'comp-api-123' },
      undefined,
      store,
    )
    expect(result).toBe('skipped')
  })
})

// #693 follow-up — the badge-scoping fix: a non-API component must NOT flip the
// OpenAI API badge, while a real API component still does. This is the behavior the original bug
// violated (FedRAMP "degraded performance" drove openai to degraded via the overall indicator).
describe('OpenAI API badge scoping (#693 follow-up) — non-API components do not flip the badge', () => {
  const openai = SERVICES.find((s) => s.id === 'openai')!
  const FEDRAMP = '01KKAD7C71MCCH3FTREMJH4AAS'
  const CHAT_COMPLETIONS = '01JMXBRMFE6N2NNT7DG6XZQ6PW'

  // Overall page indicator is intentionally BAD (e.g. driven by the FedRAMP incident); the worst-of
  // statusComponentIds path must ignore it and the FedRAMP component (neither is in the curated group).
  const summaryWith = (overrides: Record<string, string>): SummaryData => ({
    status: { indicator: 'major' },
    components: [
      ...openai.statusComponentIds!.map((id) => ({ id, name: id, status: overrides[id] ?? 'operational' })),
      { id: FEDRAMP, name: 'FedRAMP', status: overrides[FEDRAMP] ?? 'operational' },
    ],
  })

  it('FedRAMP down + overall indicator "major" → openai stays operational (FedRAMP not in statusComponentIds)', () => {
    expect(determineSvcStatus(openai, summaryWith({ [FEDRAMP]: 'major_outage' }), [])).toBe('operational')
  })

  it('a real API component (Chat Completions) down → openai is down (worst-of the curated group)', () => {
    expect(determineSvcStatus(openai, summaryWith({ [CHAT_COMPLETIONS]: 'major_outage' }), [])).toBe('down')
  })

  it('a real API component degraded → openai degraded', () => {
    expect(determineSvcStatus(openai, summaryWith({ [CHAT_COMPLETIONS]: 'degraded_performance' }), [])).toBe('degraded')
  })
})
