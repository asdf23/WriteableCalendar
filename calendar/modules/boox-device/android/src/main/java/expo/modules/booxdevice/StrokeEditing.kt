package expo.modules.booxdevice

import kotlin.math.max
import kotlin.math.min

// Bounds both the number of actions and the samples retained by removed ink.
// Entries reference existing strokes; no page snapshots or sample copies.
internal class RecentInkHistory<T>(private val weight: (T) -> Int) {
  private val past = ArrayDeque<T>()
  private val future = ArrayDeque<T>()
  val canUndo get() = past.isNotEmpty()
  val canRedo get() = future.isNotEmpty()

  fun clear() { past.clear(); future.clear() }
  fun record(action: T) {
    future.clear()
    past.addLast(action)
    while (past.size > 30 || past.sumOf { weight(it).toLong() } > 20_000L) past.removeFirst()
  }
  fun undo(): T? = past.removeLastOrNull()?.also { future.addLast(it) }
  fun redo(): T? = future.removeLastOrNull()?.also { past.addLast(it) }
}

private fun pointDistanceSquared(px: Float, py: Float, ax: Float, ay: Float, bx: Float, by: Float): Float {
  val dx = bx - ax; val dy = by - ay
  val length = dx * dx + dy * dy
  val t = if (length == 0f) 0f else (((px - ax) * dx + (py - ay) * dy) / length).coerceIn(0f, 1f)
  val x = px - ax - t * dx; val y = py - ay - t * dy
  return x * x + y * y
}

// Swept contact catches crossings between input events, plus dots and endpoints.
internal fun segmentsTouch(ax: Float, ay: Float, bx: Float, by: Float,
  cx: Float, cy: Float, dx: Float, dy: Float, radius: Float): Boolean {
  if (max(ax, bx) + radius < min(cx, dx) || max(cx, dx) + radius < min(ax, bx)
    || max(ay, by) + radius < min(cy, dy) || max(cy, dy) + radius < min(ay, by)) return false
  val abC = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax)
  val abD = (bx - ax) * (dy - ay) - (by - ay) * (dx - ax)
  val cdA = (dx - cx) * (ay - cy) - (dy - cy) * (ax - cx)
  val cdB = (dx - cx) * (by - cy) - (dy - cy) * (bx - cx)
  if (abC * abD < 0f && cdA * cdB < 0f) return true
  val limit = radius * radius
  return pointDistanceSquared(ax, ay, cx, cy, dx, dy) <= limit
    || pointDistanceSquared(bx, by, cx, cy, dx, dy) <= limit
    || pointDistanceSquared(cx, cy, ax, ay, bx, by) <= limit
    || pointDistanceSquared(dx, dy, ax, ay, bx, by) <= limit
}
