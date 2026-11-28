import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { analyzePage } from '../src/analysis/grouping.ts'
import type { Analysis, MonthPage, SourceInfo, WorkspaceResponse } from '../src/analysis/types.ts'
import { readPages } from './ics.ts'
import { loadReviews } from './review.ts'
import type { ReviewState } from '../src/review/types.ts'
import type { GroupingOptions } from '../src/analysis/settings.ts'
import { DEFAULT_TEMPORAL_GAP_MS } from '../src/analysis/settings.ts'

const analyses = new WeakMap<MonthPage, Map<number, Analysis>>()
// Pages are immutable snapshot objects. Event-only changes reuse their grouping
// work; replacing a handwriting resource produces new pages and invalidates it.
export function cachedAnalysis(page: MonthPage, grouping: GroupingOptions = {}) {
  const gap = grouping.temporalGapMs ?? DEFAULT_TEMPORAL_GAP_MS
  const cached = analyses.get(page) ?? new Map<number, Analysis>()
  const existing = cached.get(gap)
  if (existing) return existing
  const analysis = analyzePage(page, grouping)
  if (cached.size >= 4) cached.delete(cached.keys().next().value!)
  cached.set(gap, analysis); analyses.set(page, cached)
  return analysis
}

export interface CalendarResource { href: string; etag: string; data: string }
export interface CalendarSnapshot { text: string; pages: MonthPage[]; sha256: string; resources?: CalendarResource[]; pageResources?: Record<string, string[]> }
export async function fileSnapshot(path: string): Promise<CalendarSnapshot> {
  const bytes = await readFile(path), text = bytes.toString('utf8')
  return { text, pages: readPages(text), sha256: createHash('sha256').update(bytes).digest('hex') }
}
export function compareMonths(current: string, a: string, b: string) {
  const rank = (month: string) => month === current ? 0 : month > current ? 1 : 2
  return rank(a) - rank(b) || (a < current && b < current ? b.localeCompare(a) : a.localeCompare(b))
}
export async function loadWorkspace(snapshot: CalendarSnapshot, current: string, selected: string | null, source: SourceInfo, storePath: string | null, reviewStates?: ReviewState[], grouping: GroupingOptions = {}): Promise<WorkspaceResponse> {
  const reviews = reviewStates ?? await loadReviews(storePath, snapshot.text, snapshot.pages)
  const months = snapshot.pages.map((page, i) => {
    const confirmed = new Set(reviews[i].associations.filter(link => link.status === 'present').map(link => link.strokeId))
    return { month: page.month, strokeCount: page.strokes.length,
      pendingCount: page.strokes.filter(stroke => stroke.tool !== 'eraser' && (!stroke.id || !confirmed.has(stroke.id))).length,
      issueCount: reviews[i].associations.filter(link => link.status !== 'present').length, draftCount: reviews[i].monthDraft?.eventCount ?? 0 }
  }).sort((a, b) => compareMonths(current, a.month, b.month))
  const chosen = selected ?? months.find(month => month.pendingCount || month.issueCount || month.draftCount)?.month
  const index = snapshot.pages.findIndex(page => page.month === chosen)
  return { source, months, month: index < 0 ? null : { page: snapshot.pages[index], review: reviews[index], analysis: cachedAnalysis(snapshot.pages[index], grouping), months, sourceSha256: snapshot.sha256, source } }
}
