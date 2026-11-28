import type { Box, Point, Stroke } from './types.ts'

export function bounds(points: Pick<Point, 'x' | 'y'>[]): Box {
  const xs = points.map(p => p.x), ys = points.map(p => p.y)
  const x = Math.min(...xs), y = Math.min(...ys)
  return { x, y, width: Math.max(...xs) - x, height: Math.max(...ys) - y }
}
export function union(boxes: Box[]): Box {
  return bounds(boxes.flatMap(b => [{ x: b.x, y: b.y }, { x: b.x + b.width, y: b.y + b.height }]))
}
export function boxDistance(a: Box, b: Box): number {
  return Math.hypot(Math.max(0, a.x - b.x - b.width, b.x - a.x - a.width) * 7,
    Math.max(0, a.y - b.y - b.height, b.y - a.y - a.height) * 6)
}
export function intersection(a: Box, b: Box): number {
  return Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x)) *
    Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y))
}
export const distance = (a: Pick<Point, 'x' | 'y'>, b: Pick<Point, 'x' | 'y'>) =>
  Math.hypot((a.x - b.x) * 7, (a.y - b.y) * 6)

// Equal arc-length samples, independent of hardware sample rate or pen dwell.
// Only derived geometry uses these samples; rendering keeps every original point.
export function resample(stroke: Stroke, step = 0.04): Pick<Point, 'x' | 'y'>[] {
  const result: Pick<Point, 'x' | 'y'>[] = [stroke.points[0]]
  let remaining = step
  for (let i = 1; i < stroke.points.length; i++) {
    let from = stroke.points[i - 1]
    const to = stroke.points[i]
    let length = distance(from, to)
    while (length >= remaining) {
      const t = remaining / length
      from = { ...to, x: from.x + (to.x - from.x) * t, y: from.y + (to.y - from.y) * t }
      result.push(from)
      length -= remaining
      remaining = step
    }
    remaining -= length
  }
  result.push(stroke.points.at(-1)!)
  return result
}

export function nearest(a: Pick<Point, 'x' | 'y'>[], b: Pick<Point, 'x' | 'y'>[]): number {
  let best = Infinity
  for (const p of a) for (const q of b) best = Math.min(best, distance(p, q))
  return best
}

// A sufficiently large two-dimensional outline can enclose ink without touching
// it. A flat underline cannot create enclosure evidence on its own.
export const frameLike = (b: Box) => b.width * 7 >= 0.7 && b.height * 6 >= 0.4 && b.height * 6 <= 1.35
