import test from 'node:test'
import assert from 'node:assert/strict'
import { penHits, prepareHitStrokes, rectangleHits } from '../src/review/hit-testing.ts'
import type { Stroke } from '../src/analysis/types.ts'

const stroke = (sourceIndex: number, coords: number[][], tool: Stroke['tool'] = 'pen'): Stroke => ({ sourceIndex, id: `stroke-${sourceIndex}`, tool,
  points: coords.map(([x, y]) => ({ x: x / 1400, y: y / 840, time: 1000, pressure: 2000 })) })

test('pen sweep hits crossed paths between pointer events and arbitrary nonconsecutive strokes', () => {
  const strokes = prepareHitStrokes([stroke(0, [[10, 0], [10, 100]]), stroke(1, [[200, 200], [210, 210]]), stroke(2, [[30, 0], [30, 100]])])
  assert.deepEqual(penHits(strokes, { x: 0, y: 50 }, { x: 40, y: 50 }, 3), [0, 2])
  assert.deepEqual(penHits(strokes, { x: 7, y: 50 }, { x: 7, y: 50 }, 4), [0])
  assert.deepEqual(penHits(strokes, { x: 4, y: 50 }, { x: 4, y: 50 }, 4), [])
})

test('rectangle hits actual crossing paths, handles reverse drags, and excludes mere envelope overlaps', () => {
  const strokes = prepareHitStrokes([stroke(0, [[0, 50], [100, 50]]), stroke(1, [[0, 0], [100, 0], [100, 100]]), stroke(2, [[45, 45], [48, 48]])])
  assert.deepEqual(rectangleHits(strokes, { x: 40, y: 40 }, { x: 60, y: 60 }), [0, 2])
  assert.deepEqual(rectangleHits(strokes, { x: 60, y: 60 }, { x: 40, y: 40 }), [0, 2])
})

test('stationary taps and dots are selectable; eraser paths are excluded and source samples stay unchanged', () => {
  const original = [stroke(0, [[20, 20]]), stroke(1, [[30, 30]], 'eraser')]
  const before = structuredClone(original), prepared = prepareHitStrokes(original)
  assert.deepEqual(penHits(prepared, { x: 20, y: 20 }, { x: 20, y: 20 }, 2), [0])
  assert.deepEqual(rectangleHits(prepared, { x: 20, y: 20 }, { x: 20, y: 20 }), [0])
  assert.deepEqual(penHits(prepared, { x: 30, y: 30 }, { x: 30, y: 30 }, 2), [])
  assert.deepEqual(original, before)
})
