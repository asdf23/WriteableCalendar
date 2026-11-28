import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readPages } from '../server/ics.ts'
import { loadMonth, monthApi } from '../server/api.ts'
import type { Analysis, MonthResponse, WorkspaceResponse } from '../src/analysis/types.ts'

function journal(raw: unknown, month = '2026-11') {
  const encoded = Buffer.from(JSON.stringify(raw)).toString('base64')
  const folded = encoded.match(/.{1,60}/g)!.join('\r\n ')
  return `BEGIN:VJOURNAL\r\nUID:test-page\r\nX-BOOX-LANDSCAPE-MONTH:${month}\r\nATTACH;FMTTYPE=application/json;ENCODING=BASE64;VALUE=BINARY:${folded}\r\nEND:VJOURNAL\r\n`
}
const calendar = (body: string) => `BEGIN:VCALENDAR\r\nX-BOOX-CALENDAR-ID:test-calendar\r\n${body}END:VCALENDAR\r\n`
const stroke = { id: 'stroke-1', tool: 'pen', samples: [.2, .2, 2000, 1000, .21, .22, 2100, 1100] }

test('unfolds CRLF attachments; reads actual packed schema and identities', () => {
  const [p] = readPages(calendar(journal([stroke])))
  assert.equal(p.calendarId, 'test-calendar')
  assert.equal(p.uid, 'test-page')
  assert.deepEqual(p.strokes[0].points[1], { x: .21, y: .22, pressure: 2100, time: 1100 })
  assert.deepEqual(p.warnings, [])
})

test('unrelated journals and nested event properties do not become pages', () => {
  const body = 'BEGIN:VEVENT\r\nX-BOOX-LANDSCAPE-MONTH:2020-01\r\nEND:VEVENT\r\nBEGIN:VJOURNAL\r\nSUMMARY:An ordinary journal\r\nEND:VJOURNAL\r\n'
  assert.equal(readPages(calendar(body + journal([stroke]))).length, 1)
})

test('missing and duplicate stable IDs are preserved and explicitly flagged', () => {
  const [p] = readPages(calendar(journal([stroke, stroke, { ...stroke, id: undefined }])))
  assert.equal(p.strokes.length, 3)
  assert.equal(p.strokes[2].id, null)
  assert.ok(p.warnings.some(w => w.includes('Duplicate stroke ID')))
  assert.ok(p.warnings.some(w => w.includes('no ID')))
})

test('rejects ambiguous pages and invalid payloads rather than inventing fields', () => {
  assert.throws(() => readPages(calendar(journal([stroke]) + journal([stroke]))), /Multiple pages/)
  assert.throws(() => readPages(calendar(journal([{ ...stroke, samples: [1, 2, 3] }]))), /Invalid samples/)
  assert.throws(() => readPages(calendar(journal([stroke], '2026-99'))), /Invalid BOOX/)
  assert.throws(() => readPages('BEGIN:VCALENDAR\nBEGIN:VJOURNAL\nEND:VCALENDAR'), /Unbalanced/)
})

test('configured external source is reread instead of serving a cached proposal', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'strokebridge-test-'))
  const path = join(directory, 'synthetic-source.ics')
  try {
    await writeFile(path, calendar(journal([stroke])))
    const first = await loadMonth(path, '2026-11')
    assert.equal(first?.page.strokes.length, 1)
    await writeFile(path, calendar(journal([stroke, { ...stroke, id: 'stroke-2' }])))
    const second = await loadMonth(path, '2026-11')
    assert.equal(second?.page.strokes.length, 2)
    assert.notEqual(first?.sourceSha256, second?.sourceSha256)
  } finally { await rm(directory, { recursive: true, force: true }) }
})

test('read-only API validates months, refuses browser file paths, and rereads configured source', async () => {
  const handler = monthApi(new URL('../data/sample.ics', import.meta.url).pathname)
  const server = createServer((req, res) => { void handler(req, res, () => { res.statusCode = 404; res.end() }) })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  const base = `http://127.0.0.1:${address.port}`
  try {
    for (const month of ['07', '08', '09', '10', '12', '11']) {
      const response = await fetch(`${base}/api/month?d=2026-${month}`)
      assert.equal(response.status, 200)
      assert.equal(response.headers.get('cache-control'), 'no-store')
      const body = await response.json() as MonthResponse
      assert.equal(body.page.month, `2026-${month}`)
      assert.equal(body.months.length, 6)
      assert.match(body.sourceSha256, /^[a-f0-9]{64}$/)
    }
    for (const query of ['d=bad', 'd=2026-13', 'd=2026-11&path=/etc/passwd', 'd=2026-11&d=2026-12', '']) {
      assert.equal((await fetch(`${base}/api/month?${query}`)).status, 400)
    }
    assert.equal((await fetch(`${base}/api/month?d=2030-01`)).status, 404)
    assert.equal((await fetch(`${base}/api/month?d=2026-11`, { method: 'POST' })).status, 405)
    assert.equal((await fetch(`${base}/api/unknown`)).status, 404)
  } finally {
    server.closeAllConnections()
    await new Promise<void>((resolve, reject) => server.close(e => e ? reject(e) : resolve()))
  }
})

test('grouping API validates pause settings, preserves the source, and restores custom grouping on reload', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'grouping-api-')), path = join(directory, 'source.ics')
  const source = calendar(journal([{ ...stroke, samples: [.2, .2, 2000, 1000, .201, .201, 2000, 1010] }, { ...stroke, id: 'second', samples: [.23, .2, 2000, 2000, .231, .201, 2000, 2010] }]))
  await writeFile(path, source)
  const handler = monthApi(path, join(directory, 'review.json'))
  const server = createServer((req, res) => { void handler(req, res, () => { res.statusCode = 404; res.end() }) })
  server.listen(0, '127.0.0.1'); await once(server, 'listening')
  const address = server.address(); assert.ok(address && typeof address === 'object')
  const base = `http://127.0.0.1:${address.port}`
  try {
    const data = await loadMonth(path, '2026-11', join(directory, 'review.json'))
    const post = (body: unknown, headers = {}) => fetch(`${base}/api/grouping?d=2026-11`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) })
    const body = { sourceSha256: data!.sourceSha256, temporalGapMs: 500 }
    const response = await post(body)
    assert.equal(response.status, 200)
    const analysis = await response.json() as Analysis
    assert.equal(analysis.groups.length, 2)
    assert.equal(analysis.thresholds.temporalGapMs, 500)
    assert.equal((await post(body, { Origin: 'https://other.example' })).status, 403)
    assert.equal((await post(body, { 'Content-Type': 'text/plain' })).status, 415)
    for (const value of [-1, 120001, .5, null, '500']) assert.equal((await post({ ...body, temporalGapMs: value })).status, 400)
    assert.equal((await post({ ...body, path: '/etc/passwd' })).status, 400)
    assert.equal((await post({ ...body, sourceSha256: '0'.repeat(64) })).status, 409)
    assert.equal((await fetch(`${base}/api/grouping?d=2026-11`)).status, 405)
    const reloaded = await (await fetch(`${base}/api/workspace?current=2026-11&d=2026-11&gap=500`)).json() as WorkspaceResponse
    assert.equal(reloaded.month?.analysis.groups.length, 2)
    assert.equal(reloaded.month?.analysis.thresholds.temporalGapMs, 500)
    const reset = await (await fetch(`${base}/api/month?d=2026-11`)).json() as MonthResponse
    assert.equal(reset.analysis.groups.length, 1)
    assert.equal(reset.analysis.thresholds.temporalGapMs, 4000)
    for (const query of ['gap=bad', 'gap=-1', 'gap=', 'gap=120001', 'gap=500&gap=1000']) assert.equal((await fetch(`${base}/api/workspace?current=2026-11&${query}`)).status, 400)
    assert.equal(await readFile(path, 'utf8'), source)
  } finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); await rm(directory, { recursive: true, force: true }) }
})
