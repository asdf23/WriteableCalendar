import type { Cell, DateSuggestion, Stroke } from './types.ts'
import { bounds, distance, frameLike, intersection } from './geometry.ts'

export const dateThresholds = { enclosureCoverage: 0.45, singleInkFraction: 0.8, candidateInkFraction: 0.15, inkStepCells: 0.01 }

export function suggestDates(strokes: Stroke[], cells: Cell[], wraps = false): DateSuggestion {
  const ink = cells.map(() => 0), enclosure = cells.map(() => 0)
  let total = 0, outside = 0
  // Integrate line length, not sample counts (stationary pen pressure samples must
  // not dominate). Subdivide each actual segment so even sparse input can cross
  // several cells. Zero-length strokes contribute a tiny dot.
  function deposit(x: number, y: number, weight: number) {
    total += weight
    const index = cells.findIndex(c => x >= c.x && x < c.x + c.width && y >= c.y && y < c.y + c.height)
    if (index < 0) outside += weight
    else ink[index] += weight
  }
  for (const s of strokes) {
    let length = 0
    for (let i = 1; i < s.points.length; i++) {
      const a = s.points[i - 1], b = s.points[i], d = distance(a, b)
      length += d
      const parts = Math.ceil(d / dateThresholds.inkStepCells)
      for (let p = 0; p < parts; p++) {
        const t = (p + 0.5) / parts
        deposit(a.x + (b.x - a.x) * t, a.y + (b.y - a.y) * t, d / parts)
      }
    }
    if (length === 0) deposit(s.points[0].x, s.points[0].y, 0.01)
    const box = bounds(s.points)
    if (frameLike(box)) cells.forEach((c, i) => {
      enclosure[i] = Math.max(enclosure[i], intersection(box, c) / (c.width * c.height))
    })
  }
  const evidence = cells.map((c, i) => ({ date: c.date, inkFraction: total ? ink[i] / total : 0, enclosure: enclosure[i] }))
    .filter(e => e.inkFraction > 0 || e.enclosure > 0)
  const ranked = [...evidence].sort((a, b) => b.inkFraction - a.inkFraction)
  const framed = evidence.filter(e => e.enclosure >= dateThresholds.enclosureCoverage)
  const reasons: string[] = []
  let dates: string[] = [], kind: DateSuggestion['kind'] = 'unknown', confidence: DateSuggestion['confidence'] = 'low'
  if (framed.length) {
    dates = framed.map(e => e.date)
    reasons.push('Large two-dimensional stroke envelopes cover these cells; this includes interiors of decorative borders, not only ink on their edges.')
    confidence = 'medium'
    kind = dates.length === 1 ? 'single' : 'candidates'
    const indices = dates.map(d => cells.findIndex(c => c.date === d))
    const consecutive = indices.every((value, i) => i === 0 || value === indices[i - 1] + 1)
    if (dates.length > 1 && consecutive) {
      kind = 'range'
      reasons.push(`${dates.length} consecutive supported cells; range endpoints are inclusive.`)
    } else if (dates.length > 1) reasons.push('Supported cells are not consecutive; gaps have not been filled with invented dates.')
    const extra = ranked.filter(e => !dates.includes(e.date) && e.inkFraction >= dateThresholds.candidateInkFraction)
    if (extra.length) {
      kind = 'candidates'; confidence = 'low'; dates = [...new Set([...dates, ...extra.map(e => e.date)])].sort()
      reasons.push('Substantial ink also lies outside the envelope-backed dates; multiple interpretations remain.')
    }
  } else if (ranked[0]?.inkFraction >= dateThresholds.singleInkFraction) {
    dates = [ranked[0].date]; kind = 'single'; confidence = 'high'
    reasons.push(`${Math.round(ranked[0].inkFraction * 100)}% of ink length is in one cell.`)
  } else {
    dates = ranked.filter(e => e.inkFraction >= dateThresholds.candidateInkFraction).map(e => e.date).sort()
    kind = dates.length ? 'candidates' : 'unknown'
    reasons.push('Ink is divided between cells or lies in a margin; geometry does not justify one certain date.')
  }
  const spill = ranked.filter(e => !dates.includes(e.date) && e.inkFraction > 0)
  if (spill.length) reasons.push(`Spillover: ${spill.map(e => `${e.date} (${(100 * e.inkFraction).toFixed(1)}% ink)`).join(', ')}. Small spillover alone does not extend an event.`)
  if (outside) { confidence = 'low'; reasons.push(`${(100 * outside / total).toFixed(1)}% of ink is outside the page; date inference is uncertain.`) }
  if (wraps) {
    if (confidence === 'high') confidence = 'medium'
    reasons.push('A spatial week-wrap link joins these rows. It can also join separate nearby entries; human review is needed.')
  }
  if (!strokes.length) reasons.push('No visible strokes.')
  return { kind, dates, confidence, reasons, evidence }
}
