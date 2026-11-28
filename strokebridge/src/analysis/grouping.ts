import { calendarCells } from './calendar.ts'
import { dateThresholds, suggestDates } from './dates.ts'
import { bounds, boxDistance, distance, frameLike, intersection, nearest, resample, union } from './geometry.ts'
import type { Analysis, Box, Link, MonthPage, Proposal, Stroke } from './types.ts'
import { DEFAULT_TEMPORAL_GAP_MS, validTemporalGap } from './settings.ts'
import type { GroupingOptions } from './settings.ts'

export const ALGORITHM_VERSION = 'time-space-envelope-v1'
export const thresholds = {
  temporalGapMs: DEFAULT_TEMPORAL_GAP_MS,
  sameSessionDistanceCells: 0.28,
  laterSessionDistanceCells: 0.14,
  laterSessionCenterDistanceCells: 0.85,
  laterSessionOverlapFraction: 0.15,
  wrapGapMs: 120000,
  wrapRightColumn: 6.6,
  wrapLeftColumn: 0.4,
  ...dateThresholds,
}

function timing(s: Stroke) {
  const times = s.points.map(p => p.time)
  if (times.some((t, i) => t <= 0 || i > 0 && t < times[i - 1])) return null
  return { start: times[0], end: times.at(-1)! }
}
function ranges(indices: number[]): [number, number][] {
  const result: [number, number][] = []
  for (const index of indices) {
    const last = result.at(-1)
    if (last && index === last[1] + 1) last[1] = index
    else result.push([index, index])
  }
  return result
}

// Pure, deterministic and non-mutating. Source indices/IDs are preserved; the
// displayed 1..N indices and ranges refer to chronological order for this read.
export function analyzePage(page: MonthPage, options: GroupingOptions = {}): Analysis {
  const temporalGapMs = options.temporalGapMs ?? DEFAULT_TEMPORAL_GAP_MS
  if (!validTemporalGap(temporalGapMs)) throw new Error('Choose a stroke pause between 0 and 120 seconds.')
  const appliedThresholds = temporalGapMs === DEFAULT_TEMPORAL_GAP_MS ? thresholds : { ...thresholds, temporalGapMs }
  const cells = calendarCells(page.month)
  const warnings = [...page.warnings]
  const visible = page.strokes.filter(s => s.tool !== 'eraser')
  if (visible.length !== page.strokes.length) warnings.push('Eraser paths are composited for display but not proposed as events. Dates use original pen geometry; erased portions may affect proposals.')
  const timed = visible.map(s => ({ s, time: timing(s) }))
  const missingTimes = timed.some(s => !s.time)
  if (missingTimes) warnings.push('Some timing is unusable: source order is used for the whole page; timing gaps cannot be relied on.')
  timed.sort((a, b) => (missingTimes ? 0 : a.time!.start - b.time!.start) || a.s.sourceIndex - b.s.sourceIndex)
  const boxes = timed.map(({ s }) => bounds(s.points))
  const paths = timed.map(({ s }) => resample(s))
  const parents = timed.map((_, i) => i), sessions: number[] = []
  let session = 0
  timed.forEach((item, i) => {
    if (i && (!item.time || !timed[i - 1].time || item.time.start - timed[i - 1].time!.end > temporalGapMs)) session++
    sessions.push(session)
  })
  const root = (i: number): number => {
    while (parents[i] !== i) i = parents[i]
    return i
  }
  const links: Link[] = []
  function link(a: number, b: number, reason: string, distanceCells: number) {
    if (root(a) === root(b)) return
    parents[root(b)] = root(a)
    links.push({ from: a + 1, to: b + 1, reason, distanceCells,
      gapMs: timed[a].time && timed[b].time ? Math.max(0, timed[b].time!.start - timed[a].time!.end) : null })
  }
  function enclosing(a: Box, b: Box) {
    if (!frameLike(a)) return false
    // Enclosing a dot also counts. Require its center inside and most of its
    // extent within the frame, rather than merely touching a broad bounding box.
    const cx = b.x + b.width / 2, cy = b.y + b.height / 2
    return cx >= a.x && cx <= a.x + a.width && cy >= a.y && cy <= a.y + a.height &&
      (b.width * b.height === 0 || intersection(a, b) / (b.width * b.height) >= 0.8)
  }
  // First refine each temporal session spatially; then reconcile later additions
  // at a stricter distance. Connected components support nonconsecutive ranges.
  for (const sameSession of [true, false]) {
    for (let a = 0; a < timed.length; a++) for (let b = a + 1; b < timed.length; b++) {
      if ((sessions[a] === sessions[b]) !== sameSession || root(a) === root(b)) continue
      if (!sameSession) {
        const componentBox = (i: number) => union(boxes.filter((_, j) => root(j) === root(i)))
        const ca = componentBox(a), cb = componentBox(b)
        const centerDistance = distance({ x: ca.x + ca.width / 2, y: ca.y + ca.height / 2 }, { x: cb.x + cb.width / 2, y: cb.y + cb.height / 2 })
        const area = Math.min(ca.width * ca.height, cb.width * cb.height)
        const overlap = area > 0 ? intersection(ca, cb) / area : 0
        // Nearby corners of distinct large frames are not enough to reunite
        // temporally separated entries. This gate uses geometry, never dates.
        if (centerDistance > thresholds.laterSessionCenterDistanceCells && overlap < thresholds.laterSessionOverlapFraction) continue
      }
      const threshold = sameSession ? thresholds.sameSessionDistanceCells : thresholds.laterSessionDistanceCells
      if (boxDistance(boxes[a], boxes[b]) > threshold) continue
      const d = nearest(paths[a], paths[b])
      const enclosed = enclosing(boxes[a], boxes[b]) || enclosing(boxes[b], boxes[a])
      if (d <= threshold || enclosed) link(a, b, enclosed ? 'Outline encloses nearby ink' : sameSession ? 'Same temporal session + spatial proximity' : 'Later addition + close geometry', d)
    }
  }
  function components() {
    const groups = new Map<number, number[]>()
    timed.forEach((_, i) => { const key = root(i); groups.set(key, [...(groups.get(key) ?? []), i]) })
    return [...groups.values()]
  }
  // A continuous calendar span can wrap from the end of one week to the start
  // of the next. Require broad shapes at both week edges, consecutive rows and
  // recent drawing. Never merge merely because group-wide bounding boxes touch.
  const pieces = components()
  for (const a of pieces) for (const b of pieces) {
    if (root(a[0]) === root(b[0])) continue
    const ba = union(a.map(i => boxes[i])), bb = union(b.map(i => boxes[i]))
    const rowA = Math.floor((ba.y + ba.height / 2) * 6), rowB = Math.floor((bb.y + bb.height / 2) * 6)
    if (rowB !== rowA + 1 || ba.height * 6 > 1.3 || bb.height * 6 > 1.3 ||
      (ba.x + ba.width) * 7 < thresholds.wrapRightColumn || bb.x * 7 > thresholds.wrapLeftColumn ||
      ba.width * 7 < 1.5 || bb.width * 7 < 1.5 || !a.some(i => frameLike(boxes[i])) || !b.some(i => frameLike(boxes[i]))) continue
    let closest: [number, number] | null = null, gap = Infinity
    for (const i of a) for (const j of b) {
      const ti = timed[i].time, tj = timed[j].time
      if (!ti || !tj) continue
      const candidate = Math.max(0, Math.max(ti.start, tj.start) - Math.min(ti.end, tj.end))
      if (candidate < gap) { gap = candidate; closest = [Math.min(i, j), Math.max(i, j)] }
    }
    if (closest && gap <= thresholds.wrapGapMs) link(closest[0], closest[1], 'Week-wrap: consecutive rows meet calendar week edges', boxDistance(ba, bb))
  }
  const groups: Proposal[] = components().sort((a, b) => a[0] - b[0]).map((members, index) => {
    const indices = members.map(i => i + 1)
    const groupLinks = links.filter(l => indices.includes(l.from) && indices.includes(l.to))
    const groupStrokes = members.map(i => timed[i].s)
    const times = members.map(i => timed[i].time)
    const gaps = times.slice(1).flatMap((t, i) => t && times[i] ? [Math.max(0, t.start - times[i]!.end)] : [])
    const wraps = groupLinks.some(l => l.reason.startsWith('Week-wrap'))
    const suggestion = suggestDates(groupStrokes, cells, wraps)
    if (missingTimes || page.warnings.some(w => /ID|timestamp/.test(w))) {
      suggestion.confidence = 'low'
      suggestion.reasons.push('Source identity/timing warnings require review.')
    }
    return {
      id: `group-${index + 1}`, indices, strokeIds: groupStrokes.map(s => s.id), ranges: ranges(indices),
      spatialFragments: pieces.filter(piece => members.includes(piece[0])).map(piece => ranges(piece.map(i => i + 1))),
      bounds: union(members.map(i => boxes[i])),
      startTime: times.every(Boolean) ? Math.min(...times.map(t => t!.start)) : null,
      endTime: times.every(Boolean) ? Math.max(...times.map(t => t!.end)) : null,
      maxGapMs: gaps.length ? Math.max(...gaps) : null,
      sessions: new Set(members.map(i => sessions[i])).size,
      links: groupLinks,
      reasons: [...new Set(groupLinks.map(l => l.reason)), ...(ranges(indices).length > 1 ? ['Membership contains nonconsecutive chronological ranges.'] : [])],
      suggestion,
    }
  })
  return { version: ALGORITHM_VERSION, thresholds: appliedThresholds, cells, order: timed.map(t => t.s.sourceIndex), groups, warnings }
}
