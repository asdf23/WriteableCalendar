import { suggestDates } from '../analysis/dates.ts'
import type { DateSuggestion, MonthResponse } from '../analysis/types.ts'
import type { ReviewEvent } from './types.ts'

export interface ReviewGroup {
  id: string
  status: 'proposed' | 'draft' | 'confirmed'
  sourceIndices: number[]
  suggestion: DateSuggestion
  eventUid?: string
  issues: string[]
  loose?: boolean
}
export function sortReviewGroups(groups: ReviewGroup[], events: ReviewEvent[]): ReviewGroup[] {
  const rank = (g: ReviewGroup) => g.loose ? 3 : g.status === 'confirmed' ? 0 : g.eventUid ? 1 : 2
  // Source ICS uses compact dates; local forms use ISO dates. Compare the same
  // calendar date/time representation for both, leaving unknown starts last.
  const start = (g: ReviewGroup) => events.find(e => e.uid === g.eventUid)?.start.replace(/\D/g, '').slice(0, 14).padEnd(14, '0') || '\uffff'
  return groups.toSorted((a, b) => rank(a) - rank(b) || (a.eventUid && b.eventUid ? start(a).localeCompare(start(b)) : 0))
}
export function eventForGroup(group: ReviewGroup, data: MonthResponse) {
  const linked = data.review.associations.filter(a => group.sourceIndices.some(i => data.page.strokes[i].id === a.strokeId))
  const uids = new Set(linked.map(a => a.eventUid))
  const uid = group.eventUid ?? (uids.size === 1 ? [...uids][0] : undefined)
  return data.review.events.find(e => e.uid === uid)
}
export function groupFromSelection(groups: ReviewGroup[], selected: number[], data: MonthResponse, id: string): ReviewGroup[] {
  if (!selected.length) return groups
  const original = groups.find(g => g.sourceIndices.length === selected.length && selected.every(i => g.sourceIndices.includes(i)))
  const fresh: ReviewGroup = { id, status: 'draft', sourceIndices: [], suggestion: original?.suggestion ?? suggestDates(selected.map(i => data.page.strokes[i]), data.analysis.cells), issues: [] }
  const updated = editMembership([...groups, fresh], id, selected, 'add', data)
  return updated.map(g => g.id === id ? { ...g, suggestion: fresh.suggestion } : g)
}
export function membershipChanged(group: ReviewGroup, data: MonthResponse, savedGroups?: ReviewGroup[]) {
  if (!group.eventUid) return false
  const saved = (savedGroups ?? reviewGroups(data)).find(g => g.eventUid === group.eventUid)?.sourceIndices ?? []
  return saved.length !== group.sourceIndices.length || saved.some(i => !group.sourceIndices.includes(i))
}
export function editMembership(groups: ReviewGroup[], groupId: string, hits: number[], operation: 'add' | 'remove', data: MonthResponse): ReviewGroup[] {
  const active = groups.find(g => g.id === groupId)
  if (!active) return groups
  const penIndices = new Set(data.page.strokes.filter(s => s.tool !== 'eraser').map(s => s.sourceIndex))
  const touched = new Set(hits.filter(i => penIndices.has(i)))
  const removed = active.sourceIndices.filter(i => touched.has(i))
  if (operation === 'add' ? [...touched].every(i => active.sourceIndices.includes(i)) : !removed.length) return groups
  const withMembers = (g: ReviewGroup, members: number[]): ReviewGroup => members.length === g.sourceIndices.length && members.every(i => g.sourceIndices.includes(i)) ? g : ({ ...g, status: g.status === 'confirmed' ? 'confirmed' : 'draft', sourceIndices: members,
    suggestion: g.status === 'confirmed' ? g.suggestion : suggestDates(members.map(i => data.page.strokes[i]), data.analysis.cells) })
  let result = groups.map(g => {
    if (g.id === groupId) return withMembers(g, operation === 'add' ? [...new Set([...g.sourceIndices, ...touched])] : g.sourceIndices.filter(i => !touched.has(i)))
    if (operation === 'add') return withMembers(g, g.sourceIndices.filter(i => !touched.has(i)))
    return g
  }).filter(g => g.id === groupId || g.sourceIndices.length || g.status === 'confirmed')
  if (operation === 'remove') {
    const loose = result.find(g => g.loose && g.id !== groupId)
    if (loose) result = result.map(g => g === loose ? withMembers(g, [...g.sourceIndices, ...removed]) : g)
    else result.push(withMembers({ id: `loose-${groupId}`, status: 'draft', sourceIndices: [], suggestion: active.suggestion, issues: [], loose: true }, removed))
  }
  return result
}
// Keep other draft edits through a save, applying only the IDs whose durable
// ownership was resolved by this commit. Each visible stroke stays in one group.
export function reconcileMembershipEdit(groups: ReviewGroup[], data: MonthResponse, touchedIds: string[]): ReviewGroup[] {
  const touched = new Set(data.page.strokes.filter(s => s.id && touchedIds.includes(s.id)).map(s => s.sourceIndex))
  const refreshed = reviewGroups(data)
  const confirmed = new Set(refreshed.filter(g => g.eventUid).flatMap(g => g.sourceIndices))
  const result = groups.map(g => ({ ...g, sourceIndices: g.sourceIndices.filter(i => !touched.has(i) || g.status !== 'confirmed' && !confirmed.has(i)) }))
  const placed = new Set(result.flatMap(g => g.sourceIndices))
  for (const fresh of refreshed) {
    const added = fresh.sourceIndices.filter(i => touched.has(i) && !placed.has(i))
    if (!added.length) continue
    const existing = result.find(g => g.id === fresh.id)
    if (existing) existing.sourceIndices.push(...added)
    else result.push({ ...fresh, sourceIndices: added })
    for (const i of added) placed.add(i)
  }
  return result.filter(g => g.sourceIndices.length || g.eventUid && data.review.associations.some(a => a.eventUid === g.eventUid)).map(g => {
    const saved = g.eventUid ? refreshed.find(f => f.eventUid === g.eventUid) : undefined
    return { ...g, status: saved?.status ?? g.status, suggestion: saved?.suggestion ?? suggestDates(g.sourceIndices.map(i => data.page.strokes[i]), data.analysis.cells) }
  })
}
function confirmedDates(event: ReviewEvent | undefined, data: MonthResponse): DateSuggestion {
  const isoDate = (value: string) => /^\d{8}/.test(value) ? `${value.slice(0, 4)}-${value.slice(4, 6)}-${value.slice(6, 8)}` : value.slice(0, 10)
  if (!event) return { kind: 'unknown', dates: [], confidence: 'low', reasons: ['Linked event is unavailable.'], evidence: [] }
  const start = isoDate(event.start), end = isoDate(event.end || event.start)
  const last = new Date(end + 'T00:00:00Z')
  // Local all-day forms use an inclusive last day. Source VEVENT DTEND is
  // exclusive; midnight timed ends likewise do not include the following day.
  const exclusive = event.origin === 'source' && (/^\d{8}$/.test(event.end) || /T000000Z?$/.test(event.end)) || event.origin === 'local' && !event.details?.allDay && /T00:00$/.test(event.end)
  if (exclusive && end > start) last.setUTCDate(last.getUTCDate() - 1)
  if (!Number.isFinite(last.getTime()) || !/^\d{4}-\d{2}-\d{2}$/.test(start)) return { kind: 'unknown', dates: [], confidence: 'low', reasons: ['See the event dates in the event selector.'], evidence: [] }
  const final = last.toISOString().slice(0, 10)
  const dates = data.analysis.cells.filter(c => c.date >= start && c.date <= final).map(c => c.date)
  return { kind: start === final ? 'single' : 'range', dates, confidence: 'high', reasons: ['Confirmed event dates override geometric predictions.'], evidence: [] }
}
export function reviewGroups(data: MonthResponse): ReviewGroup[] {
  const linked = new Set(data.review.associations.map(a => a.strokeId))
  const confirmed = [...new Set(data.review.associations.map(a => a.eventUid))].map(eventUid => {
    const links = data.review.associations.filter(a => a.eventUid === eventUid)
    const indices = data.page.strokes.filter(s => links.some(a => a.strokeId === s.id) && s.tool !== 'eraser').map(s => s.sourceIndex)
    return { id: `confirmed-${eventUid}`, eventUid, status: data.review.events.find(event => event.uid === eventUid)?.draft ? 'draft' as const : 'confirmed' as const, sourceIndices: indices,
      suggestion: confirmedDates(data.review.events.find(e => e.uid === eventUid), data),
      issues: [...links.filter(a => a.status !== 'present').map(a => `${a.strokeId}: ${a.status}`), ...(!data.review.events.some(e => e.uid === eventUid) ? ['Linked event is missing from this source. Associations retained.'] : [])] }
  })
  const proposals = data.analysis.groups.flatMap(g => {
    const sourceIndices = g.indices.map(i => data.analysis.order[i - 1]).filter(i => !linked.has(data.page.strokes[i].id!))
    if (!sourceIndices.length) return []
    return [{ id: g.id, status: 'proposed' as const, sourceIndices,
      suggestion: sourceIndices.length === g.indices.length ? g.suggestion : suggestDates(sourceIndices.map(i => data.page.strokes[i]), data.analysis.cells), issues: [] }]
  })
  return [...confirmed, ...proposals]
}
// A tuning change replaces only untouched automatic proposals. Manual groups,
// loose ink and staged/published memberships retain their exact selections.
export function reconcileProposals(groups: ReviewGroup[], data: MonthResponse): ReviewGroup[] {
  const preserved = groups.filter(group => group.status !== 'proposed' || group.eventUid || group.loose)
  const protectedIndices = new Set(preserved.flatMap(group => group.sourceIndices))
  const ids = new Set(preserved.map(group => group.id))
  const proposals = reviewGroups(data).filter(group => !group.eventUid).flatMap(group => {
    const sourceIndices = group.sourceIndices.filter(index => !protectedIndices.has(index))
    if (!sourceIndices.length) return []
    const base = `proposal-${data.analysis.thresholds.temporalGapMs}-${group.id}`
    let id = base, suffix = 1
    while (ids.has(id)) id = `${base}-${++suffix}`
    ids.add(id)
    return [{ ...group, id, sourceIndices, suggestion: sourceIndices.length === group.sourceIndices.length ? group.suggestion : suggestDates(sourceIndices.map(index => data.page.strokes[index]), data.analysis.cells) }]
  })
  return [...preserved, ...proposals]
}
// Selection is an arbitrary set of source indices for this source read. Only
// unique stable IDs cross the persistence boundary; indices never do.
export function regroup(groups: ReviewGroup[], selected: number[], data: MonthResponse, id: string, targetId?: string): ReviewGroup[] {
  const protectedIndices = new Set(groups.filter(g => g.status === 'confirmed').flatMap(g => g.sourceIndices))
  if (!selected.length || selected.some(i => protectedIndices.has(i))) throw new Error('Detach or reassign confirmed strokes with the commit controls.')
  const target = targetId ? groups.find(g => g.id === targetId && g.status !== 'confirmed') : undefined
  if (targetId && !target) throw new Error('Choose an unconfirmed destination group.')
  const members = [...new Set([...(target?.sourceIndices ?? []), ...selected])].sort((a, b) => data.analysis.order.indexOf(a) - data.analysis.order.indexOf(b))
  const change = (g: ReviewGroup, indices: number[]): ReviewGroup => ({ ...g, status: 'draft', sourceIndices: indices, suggestion: suggestDates(indices.map(i => data.page.strokes[i]), data.analysis.cells) })
  const result = groups.flatMap(g => {
    if (g.status === 'confirmed') return [g]
    if (g.id === target?.id) return [change(g, members)]
    const rest = g.sourceIndices.filter(i => !selected.includes(i))
    return rest.length ? [rest.length === g.sourceIndices.length ? g : change(g, rest)] : []
  })
  if (!target) result.push({ id, status: 'draft', sourceIndices: members, suggestion: suggestDates(members.map(i => data.page.strokes[i]), data.analysis.cells), issues: [] })
  return result
}
export function reconcileGroups(groups: ReviewGroup[], data: MonthResponse, committedIds: string[]): ReviewGroup[] {
  const refreshed = reviewGroups(data)
  const confirmed = refreshed.filter(g => g.status === 'confirmed')
  const confirmedIndices = new Set(confirmed.flatMap(g => g.sourceIndices))
  const drafts = groups.filter(g => g.status !== 'confirmed').flatMap(g => {
    const sourceIndices = g.sourceIndices.filter(i => !confirmedIndices.has(i) && !committedIds.includes(data.page.strokes[i].id!))
    return sourceIndices.length ? [{ ...g, sourceIndices, suggestion: sourceIndices.length === g.sourceIndices.length ? g.suggestion : suggestDates(sourceIndices.map(i => data.page.strokes[i]), data.analysis.cells) }] : []
  })
  const covered = new Set(drafts.flatMap(g => g.sourceIndices))
  const restored = refreshed.filter(g => g.status !== 'confirmed').flatMap(g => {
    const sourceIndices = g.sourceIndices.filter(i => !covered.has(i))
    return sourceIndices.length ? [{ ...g, id: `restored-${g.id}-${data.review.revision}`, sourceIndices, suggestion: suggestDates(sourceIndices.map(i => data.page.strokes[i]), data.analysis.cells) }] : []
  })
  return [...confirmed, ...drafts, ...restored]
}
export function parseRanges(text: string, order: number[]) {
  const result = new Set<number>()
  for (const part of text.split(',')) {
    const match = /^\s*(\d+)(?:\s*[-–]\s*(\d+))?\s*$/.exec(part)
    if (!match) throw new Error('Use stroke numbers and ranges, such as 1-4, 7, 10-12.')
    const start = Number(match[1]), end = Number(match[2] ?? match[1])
    if (start < 1 || end < start || end > order.length) throw new Error(`Stroke ranges must be within 1–${order.length}.`)
    for (let i = start; i <= end; i++) result.add(order[i - 1])
  }
  return [...result]
}
