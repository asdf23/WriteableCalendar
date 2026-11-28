import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { analyzePage, thresholds } from '../src/analysis/grouping.ts'
import { suggestDates } from '../src/analysis/dates.ts'
import { calendarCells } from '../src/analysis/calendar.ts'
import { readPages } from '../server/ics.ts'
import { loadMonth } from '../server/api.ts'
import type { MonthPage, Stroke } from '../src/analysis/types.ts'

const fixture = new URL('../data/sample.ics', import.meta.url)
const bytes = await readFile(fixture)
const pages = readPages(bytes.toString('utf8'))
const stroke = (sourceIndex: number, coords: number[][], start = 1000): Stroke => ({
  id: `stroke-${sourceIndex}`, tool: 'pen', sourceIndex,
  points: coords.map(([x, y], i) => ({ x, y, pressure: 2000, time: start + i * 10 })),
})
const page = (strokes: Stroke[]): MonthPage => ({ calendarId: 'test', uid: 'test-page', month: '2026-11', strokes, warnings: [] })
const outline = (i: number, x: number, y: number, w: number, h: number, t: number) =>
  stroke(i, [[x, y], [x + w, y], [x + w, y + h], [x, y + h], [x, y]], t)

// The public fixture is generated geometry, not a user's handwriting.
for (const source of pages) test(`${source.month}: synthetic strokes group on day ten`, () => {
  const result = analyzePage(source)
  assert.equal(result.groups.length, 1)
  assert.equal(result.groups[0].indices.length, 3)
  assert.deepEqual(result.groups[0].suggestion.dates, [`${source.month}-10`])
})

test('synthetic adjacent-year spillover favors the cell containing most ink', () => {
  const cell = calendarCells('2026-12').find(cell => cell.date === '2027-01-08')!
  const result = analyzePage({ ...page([stroke(0, [
    [cell.x - .003, cell.y + .07], [cell.x + .02, cell.y + .07], [cell.x + .04, cell.y + .08],
  ])]), month: '2026-12' })
  assert.deepEqual(result.groups[0].suggestion.dates, ['2027-01-08'])
})

test('analysis is deterministic, does not mutate samples, and leaves source bytes unchanged', async () => {
  const before = JSON.stringify(pages)
  for (const p of pages) {
    assert.deepEqual(analyzePage(p), analyzePage(p))
    const loaded = await loadMonth(fixture.pathname, p.month)
    assert.deepEqual(loaded?.analysis, analyzePage(p))
  }
  assert.equal(JSON.stringify(pages), before)
  assert.deepEqual(await readFile(fixture), bytes)
})

test('temporal neighbors far apart split; close additions reunite nonconsecutive ranges', () => {
  const p = page([
    stroke(0, [[.2, .2], [.22, .21]], 1000),
    stroke(1, [[.8, .8], [.82, .81]], 1300),
    stroke(2, [[.225, .2], [.24, .21]], 20000),
  ])
  const result = analyzePage(p)
  assert.deepEqual(result.groups.map(g => g.ranges), [[[1, 1], [3, 3]], [[2, 2]]])
  assert.equal(result.groups[0].sessions, 2)
  assert.ok(result.groups[0].links.some(l => l.reason.includes('Later addition')))
})

test('creation times order strokes; source order breaks timestamp ties deterministically', () => {
  const result = analyzePage(page([
    stroke(0, [[.2, .2]], 2000), stroke(1, [[.21, .2]], 1000), stroke(2, [[.22, .2]], 1000),
  ]))
  assert.deepEqual(result.order, [1, 2, 0])
})

test('missing/reversed timing falls back to source order and flags uncertainty', () => {
  const a = stroke(0, [[.2, .2], [.21, .21]], 1000)
  a.points[1].time = 0
  const result = analyzePage(page([a, stroke(1, [[.22, .21]], 500)]))
  assert.deepEqual(result.order, [0, 1])
  assert.ok(result.warnings.some(w => w.includes('timing')))
  assert.ok(result.groups.every(g => g.suggestion.confidence === 'low'))
})

test('enclosed ink rejoins an outline even without touching it', () => {
  const result = analyzePage(page([
    outline(0, .29, .17, .13, .15, 1000), stroke(1, [[.35, .24], [.355, .245]], 10000),
  ]))
  assert.equal(result.groups.length, 1)
  assert.ok(result.groups[0].links.some(l => l.reason.includes('encloses')))
})

test('separate neighboring decorated entries do not merge at close corners across sessions', () => {
  const result = analyzePage(page([
    outline(0, .29, .17, .13, .16, 1000), outline(1, .15, .335, .13, .16, 10000),
  ]))
  assert.equal(result.groups.length, 2)
})

test('envelope inference includes blank interiors in a multi-day border', () => {
  const result = suggestDates([outline(0, 2 / 7 + .01, 3 / 6 + .01, 5 / 7 - .02, 1 / 6 - .02, 1000)], calendarCells('2026-11'))
  assert.equal(result.kind, 'range')
  assert.deepEqual(result.dates, ['2026-11-24', '2026-11-25', '2026-11-26', '2026-11-27', '2026-11-28'])
})

test('equal evidence in disconnected cells stays ambiguous, without invented intervening dates', () => {
  const result = suggestDates([stroke(0, [[.04, .04], [.07, .07]]), stroke(1, [[.9, .9], [.93, .93]])], calendarCells('2026-11'))
  assert.equal(result.kind, 'candidates')
  assert.equal(result.confidence, 'low')
  assert.equal(result.dates.length, 2)
})

test('date evidence ignores sampling frequency and pen dwell', () => {
  const s = stroke(0, [[.73, .04], [.75, .07], [.79, .06]])
  const dense = structuredClone(s)
  dense.points.splice(1, 0, ...Array.from({ length: 500 }, () => ({ ...s.points[0] })))
  assert.deepEqual(suggestDates([s], calendarCells('2026-11')), suggestDates([dense], calendarCells('2026-11')))
})

test('week wrap generalizes to a different month and requires both week edges', () => {
  const p = { ...page([
    outline(0, .30, .51, .68, .14, 1000), outline(1, .02, .68, .38, .13, 3000),
  ]), month: '2027-03' }
  const result = analyzePage(p)
  assert.equal(result.groups.length, 1)
  assert.equal(result.groups[0].suggestion.kind, 'range')
  assert.equal(result.groups[0].suggestion.dates.length, 8)
  const notWrap = analyzePage(page([
    outline(0, .55, .51, .15, .14, 1000), outline(1, .02, .68, .38, .13, 3000),
  ]))
  assert.equal(notWrap.groups.length, 2)
})

test('abstract angular/vertical marks group by geometry without interpreting text', () => {
  const result = analyzePage(page([
    stroke(0, [[.31, .2], [.31, .23], [.34, .23]], 1000),
    stroke(1, [[.32, .19], [.32, .24]], 1200),
    stroke(2, [[.33, .2], [.34, .22], [.35, .2]], 1400),
  ]))
  assert.equal(result.groups.length, 1)
  assert.deepEqual(result.groups[0].suggestion.dates, ['2026-11-10'])
})

test('empty pages and out-of-page strokes do not fabricate a date', () => {
  assert.equal(analyzePage(page([])).groups.length, 0)
  const result = suggestDates([stroke(0, [[-.2, -.1], [-.1, -.1]])], calendarCells('2026-11'))
  assert.equal(result.kind, 'unknown')
  assert.equal(result.confidence, 'low')
})

test('erasers are not event proposals', () => {
  const eraser = { ...stroke(1, [[.2, .2]]), tool: 'eraser' as const }
  const result = analyzePage(page([stroke(0, [[.2, .2]]), eraser]))
  assert.deepEqual(result.order, [0])
  assert.ok(result.warnings.some(w => w.includes('Eraser')))
})

test('time tuning separates or joins sessions while the default and spatial rules remain unchanged', () => {
  const p = page([stroke(0, [[.2, .2], [.201, .201]], 1000), stroke(1, [[.23, .2], [.231, .201]], 2000)])
  const original = JSON.stringify(p), defaults = structuredClone(thresholds)
  const standard = analyzePage(p)
  assert.equal(standard.groups.length, 1)
  assert.equal(analyzePage(p, { temporalGapMs: 500 }).groups.length, 2)
  assert.deepEqual(analyzePage(p, { temporalGapMs: 4000 }), standard)
  const paused = page([p.strokes[0], stroke(1, [[.23, .2], [.231, .201]], 7000)])
  assert.equal(analyzePage(paused).groups.length, 2)
  assert.equal(analyzePage(paused, { temporalGapMs: 8000 }).groups.length, 1)
  const distant = page([p.strokes[0], stroke(1, [[.8, .8], [.81, .81]], 7000)])
  assert.equal(analyzePage(distant, { temporalGapMs: 120000 }).groups.length, 2)
  const close = page([p.strokes[0], stroke(1, [[.202, .2], [.203, .201]], 2000)])
  assert.equal(analyzePage(close, { temporalGapMs: 0 }).groups.length, 1, 'close geometry can still reunite separate sessions')
  assert.deepEqual(thresholds, defaults)
  assert.equal(JSON.stringify(p), original)
  for (const value of [-1, 120001, .5, NaN, Infinity]) assert.throws(() => analyzePage(p, { temporalGapMs: value }), /stroke pause/)
})

test('six-row Sunday-first source grid includes adjacent year and leap dates', () => {
  const december = calendarCells('2026-12')
  assert.equal(december.length, 42)
  assert.equal(december[40].date, '2027-01-08')
  assert.equal(december[40].inMonth, false)
  assert.ok(calendarCells('2028-02').some(c => c.date === '2028-02-29'))
  assert.throws(() => calendarCells('2026-13'))
})
