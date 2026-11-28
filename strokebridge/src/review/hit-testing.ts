import type { Stroke } from '../analysis/types.ts'

export interface InkPoint { x: number; y: number }
export interface InkBox { left: number; top: number; right: number; bottom: number }
export interface HitStroke { sourceIndex: number; points: InkPoint[]; box: InkBox }
export const selectionBox = (a: InkPoint, b: InkPoint): InkBox => ({ left: Math.min(a.x, b.x), top: Math.min(a.y, b.y), right: Math.max(a.x, b.x), bottom: Math.max(a.y, b.y) })
const overlaps = (a: InkBox, b: InkBox) => a.left <= b.right && a.right >= b.left && a.top <= b.bottom && a.bottom >= b.top
export function prepareHitStrokes(strokes: Stroke[]): HitStroke[] {
  return strokes.filter(s => s.tool !== 'eraser').map(s => {
    const points = s.points.map(p => ({ x: p.x * 1400, y: p.y * 840 }))
    const box = points.reduce((b, p) => ({ left: Math.min(b.left, p.x), top: Math.min(b.top, p.y), right: Math.max(b.right, p.x), bottom: Math.max(b.bottom, p.y) }), { left: Infinity, top: Infinity, right: -Infinity, bottom: -Infinity })
    return { sourceIndex: s.sourceIndex, points, box }
  })
}
function pointDistance(p: InkPoint, a: InkPoint, b: InkPoint) {
  const dx = b.x - a.x, dy = b.y - a.y
  const t = dx || dy ? Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / (dx * dx + dy * dy))) : 0
  return Math.hypot(p.x - a.x - t * dx, p.y - a.y - t * dy)
}
function crosses(a: InkPoint, b: InkPoint, c: InkPoint, d: InkPoint) {
  if (!overlaps(selectionBox(a, b), selectionBox(c, d))) return false
  const cross = (p: InkPoint, q: InkPoint, r: InkPoint) => (q.x - p.x) * (r.y - p.y) - (q.y - p.y) * (r.x - p.x)
  return cross(a, b, c) * cross(a, b, d) <= 0 && cross(c, d, a) * cross(c, d, b) <= 0
}
function segmentDistance(a: InkPoint, b: InkPoint, c: InkPoint, d: InkPoint) {
  return crosses(a, b, c, d) ? 0 : Math.min(pointDistance(a, c, d), pointDistance(b, c, d), pointDistance(c, a, b), pointDistance(d, a, b))
}
function segments(stroke: HitStroke, predicate: (a: InkPoint, b: InkPoint) => boolean) {
  return stroke.points.some((p, i) => predicate(stroke.points[Math.max(0, i - 1)], p))
}
// Swept segments catch ink crossed between pointer events, including dots.
// Rectangles select actual intersecting paths, not just overlapping envelopes.
export function penHits(strokes: HitStroke[], from: InkPoint, to: InkPoint, radius: number): number[] {
  const b = selectionBox(from, to)
  const area = { left: b.left - radius, right: b.right + radius, top: b.top - radius, bottom: b.bottom + radius }
  return strokes.filter(s => overlaps(s.box, area) && segments(s, (a, b) => segmentDistance(a, b, from, to) <= radius)).map(s => s.sourceIndex)
}
export function rectangleHits(strokes: HitStroke[], from: InkPoint, to: InkPoint): number[] {
  const box = selectionBox(from, to)
  const inside = (p: InkPoint) => p.x >= box.left && p.x <= box.right && p.y >= box.top && p.y <= box.bottom
  const corners = [{ x: box.left, y: box.top }, { x: box.right, y: box.top }, { x: box.right, y: box.bottom }, { x: box.left, y: box.bottom }]
  return strokes.filter(s => overlaps(s.box, box) && segments(s, (a, b) => inside(a) || inside(b) || corners.some((c, i) => crosses(a, b, c, corners[(i + 1) % 4])))).map(s => s.sourceIndex)
}
