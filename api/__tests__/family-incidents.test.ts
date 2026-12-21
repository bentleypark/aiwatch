// #2209 — the group page and the dashboard join one event's halves by the same rule.
import { describe, it, expect } from 'vitest'
import { addFamilyIncident, familyIncidentRows, type FamilyIncidentRow } from '../_is-down/family-incidents'
import { liveIncidentMap } from '../../src/utils/liveIncidentRows.js'

const STATUSES = ['investigating', 'identified', 'monitoring', 'resolved']
const EARLY = '2026-12-21T07:00:00.000Z'
const LATE = '2026-12-21T07:03:00.000Z'
const half = (id: string, status: string, end: string) => ({ id, status, resolvedAt: status === 'resolved' ? end : null, crossEventKey: 'xai:k' })

describe('addFamilyIncident', () => {
  it('shows the same half as liveIncidentMap for every pair of statuses, in either order', () => {
    const shown: string[] = []
    for (const a of STATUSES) for (const b of STATUSES) for (const [endA, endB] of [[EARLY, LATE], [LATE, EARLY]]) {
      const first = half('first', a, endA), second = half('second', b, endB)
      const rows = new Map<string, FamilyIncidentRow & { id: string }>()
      for (const h of [first, second]) addFamilyIncident(rows, h.id, { ...h, members: [{ name: h.id, slug: h.id }] })
      const page = familyIncidentRows(rows)
      const dashboard = [...new Set(liveIncidentMap([first, second].map((h) => ({ id: h.id, name: h.id, incidents: [h] })), (inc: object) => ({ ...inc })).values())] as Array<{ id: string }>
      expect(page.map((r) => r.id), `${a} / ${b}`).toEqual(dashboard.map((r) => r.id))
      expect(page[0].members).toHaveLength(2)
      shown.push(page[0].id)
    }
    expect(new Set(shown)).toEqual(new Set(['first', 'second']))
  })

  it('names a member once when it carries one id twice', () => {
    const rows = new Map<string, FamilyIncidentRow>()
    for (let i = 0; i < 2; i++) addFamilyIncident(rows, 'x', { status: 'resolved', members: [{ name: 'A', slug: 'a' }] })
    expect(familyIncidentRows(rows)[0].members).toEqual([{ name: 'A', slug: 'a' }])
  })
})
