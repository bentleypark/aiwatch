/** One incident row of a provider-family group page: the members it affects and its own fields. */
export interface FamilyIncidentRow {
  members: Array<{ name: string; slug: string }>
  status: string
  resolvedAt?: string | null
  crossEventKey?: string
  aiSummary?: string
  aiProgress?: string
  aiEstimatedRecovery?: string
}

const OPENNESS: Record<string, number> = { investigating: 2, identified: 2, monitoring: 1, resolved: 0 }

/** The same rule as `moreOpen` in src/utils/liveIncidentRows.js. */
function isMoreOpen(a: FamilyIncidentRow, b: FamilyIncidentRow): boolean {
  const d = (OPENNESS[a.status] ?? 0) - (OPENNESS[b.status] ?? 0)
  return d !== 0 ? d > 0 : (a.resolvedAt ?? '') > (b.resolvedAt ?? '')
}

/** Add one member's incident to `rows`, keyed by incident id. It joins the row holding the same id, or the
 *  same `crossEventKey` from another member (#2209), and that row is then found under either id. */
export function addFamilyIncident<T extends FamilyIncidentRow>(rows: Map<string, T>, id: string, row: T): void {
  const sameId = rows.get(id)
  if (sameId) {
    for (const m of row.members) if (!sameId.members.some((x) => x.slug === m.slug)) sameId.members.push(m)
    return
  }
  const event = row.crossEventKey
    ? [...rows.values()].find((r) => r.crossEventKey === row.crossEventKey && !r.members.some((m) => row.members.some((x) => x.slug === m.slug)))
    : undefined
  if (!event) {
    rows.set(id, row)
    return
  }
  const members = [...event.members, ...row.members]
  const [shown, other] = isMoreOpen(row, event) ? [row, { ...event }] : [event, row]
  const otherIsStale = other.status === 'resolved' && shown.status !== 'resolved'
  const { aiSummary, aiProgress, aiEstimatedRecovery } = shown.aiSummary || otherIsStale ? shown : other
  Object.assign(event, shown, { members, aiSummary, aiProgress, aiEstimatedRecovery })
  rows.set(id, event)
}

export function familyIncidentRows<T extends FamilyIncidentRow>(rows: Map<string, T>): T[] {
  return [...new Set(rows.values())]
}
