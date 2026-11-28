import { test } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { DOMParser } from '@xmldom/xmldom'
import { caldavConfig, collectionUrl, createCalDavReader } from '../server/caldav.ts'
import { loadMonth, monthApi } from '../server/api.ts'
import { foldLine, serializeEvent, serializeProvenance } from '../server/events.ts'
import { commitReview } from '../server/review.ts'
import { fileSnapshot, loadWorkspace } from '../server/workspace.ts'
import type { WorkspaceResponse } from '../src/analysis/types.ts'
import type { EventForm } from '../src/review/types.ts'

const config = { url: 'https://calendar.example/caluser/ink/', username: 'caluser', password: 'test-password' }
const form: EventForm = { title: 'Confirmed event', allDay: true, start: '2026-11-24', end: '2026-11-24', timezone: 'UTC', description: '' }
const ink = (id: string, tool = 'pen') => ({ id, tool, samples: [.2, .2, 2000, 1000, .21, .22, 2100, 1100] })
const wrap = (body: string, id = '') => `BEGIN:VCALENDAR\r\nVERSION:2.0\r\n${id ? `X-BOOX-CALENDAR-ID:${id}\r\n` : ''}${body}END:VCALENDAR\r\n`
function journal(month: string, strokes = [ink('one')], uid = `test-calendar-${month}@boox-calendar`) {
  return `BEGIN:VJOURNAL\r\nUID:${uid}\r\nX-BOOX-LANDSCAPE-MONTH:${month}\r\n${foldLine('ATTACH;FMTTYPE=application/json;ENCODING=BASE64;VALUE=BINARY:' + Buffer.from(JSON.stringify(strokes)).toString('base64'))}\r\nEND:VJOURNAL\r\n`
}
const xmlText = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
const multistatus = (body: string) => `<d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">${body}</d:multistatus>`
const collectionResponse = '<d:response><d:href>/caluser/ink/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/><c:calendar/></d:resourcetype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>'
const metadata = multistatus(collectionResponse)
function resource(data: string, href = '/caluser/ink/november.ics', etag = '&quot;v1&quot;') {
  return `<d:response><d:href>${href}</d:href><d:propstat><d:prop><d:getetag>${etag}</d:getetag><c:calendar-data>${xmlText(data)}</c:calendar-data></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`
}
function reader(resources: string[]) {
  const requests: RequestInit[] = []
  const document = new DOMParser().parseFromString(multistatus(resources.join('')), 'application/xml')
  const items = Array.from(document.getElementsByTagNameNS('DAV:', 'response'))
  const remote = createCalDavReader(config, async (url, options) => {
    requests.push(options!)
    if (options?.method === 'PROPFIND') return new Response(multistatus(collectionResponse + resources.join('').replace(/<c:calendar-data>.*?<\/c:calendar-data>/gs, '')), { status: 207 })
    assert.equal(options?.method, 'GET', 'never depend on REPORT or write to the source')
    const item = items.find(item => new URL(item.getElementsByTagNameNS('DAV:', 'href')[0]?.textContent ?? '', config.url).href === String(url))
    const etag = item?.getElementsByTagNameNS('DAV:', 'getetag')[0]?.textContent ?? ''
    assert.equal(new Headers(options?.headers).get('if-match'), etag)
    return new Response(item?.getElementsByTagNameNS('urn:ietf:params:xml:ns:caldav', 'calendar-data')[0]?.textContent ?? '', { status: 200, headers: { ETag: etag } })
  })
  return { remote, requests }
}
async function serverFor(handler: ReturnType<typeof monthApi>) {
  const server = createServer((req, res) => { void handler(req, res, () => { res.statusCode = 404; res.end() }) })
  server.listen(0, '127.0.0.1'); await once(server, 'listening')
  const address = server.address(); assert.ok(address && typeof address === 'object')
  return { base: `http://127.0.0.1:${address.port}`, close: async () => { server.closeAllConnections(); await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())) } }
}

test('CalDAV settings require a full HTTPS collection and keep credentials separate', () => {
  assert.equal(caldavConfig({}), undefined)
  assert.equal(collectionUrl(config.url.slice(0, -1)).href, config.url)
  assert.equal(collectionUrl('http://127.0.0.1:1234/ink/').protocol, 'http:')
  for (const url of ['https://calendar.example/', 'http://calendar.example/ink/', 'https://user:secret@calendar.example/ink/', `${config.url}?path=other`, `${config.url}#other`, 'bad']) assert.throws(() => collectionUrl(url))
  assert.throws(() => caldavConfig({ STROKEBRIDGE_CALDAV_URL: config.url }), /all three/)
  assert.throws(() => createCalDavReader({ ...config, username: 'user:other' }), /username/)
})

test('reads separate CalDAV journals, derives canonical BOOX identity, and never writes', async () => {
  const f = reader([resource(wrap(journal('2026-11'))), resource(wrap(journal('2026-12')), '/caluser/ink/december.ics')])
  const snapshot = await f.remote()
  assert.deepEqual(snapshot.pages.map(page => page.calendarId), ['test-calendar', 'test-calendar'])
  assert.deepEqual(snapshot.pages[0].warnings, [])
  assert.deepEqual(f.requests.map(request => request.method), ['PROPFIND', 'GET', 'GET'])
  assert.ok(f.requests.every(request => request.redirect === 'manual'))
  assert.equal(new Headers(f.requests[0].headers).get('authorization'), 'Basic ' + Buffer.from('caluser:test-password').toString('base64'))
  const next = await f.remote()
  assert.equal(next.sha256, snapshot.sha256)
  assert.equal(f.requests.length, 4, 'each refresh checks the listing without downloading unchanged resources')
  assert.strictEqual(next, snapshot)
})

test('different month document IDs retain independent confirmations, including identical stroke IDs', async () => {
  const marker = (calendarId: string, month: string) => serializeProvenance({ v: 1, calendarId, pageUid: `${calendarId}-${month}@boox-calendar`, month, strokeIds: ['one'] })
  const event = serializeEvent('confirmed', form, '20260101T000000Z').replace('END:VEVENT', marker('test-calendar', '2026-11') + marker('new-calendar', '2027-01') + 'END:VEVENT')
  const f = reader([
    resource(wrap(journal('2026-11')), '/caluser/ink/nov.ics'),
    resource(wrap(journal('2027-01', [ink('one')], 'new-calendar-2027-01@boox-calendar')), '/caluser/ink/jan.ics'),
    resource(wrap(event), '/caluser/ink/event.ics'),
  ])
  const snapshot = await f.remote()
  for (const pages of [snapshot.pages, [...snapshot.pages].reverse()]) {
    const workspace = await loadWorkspace({ ...snapshot, pages }, '2026-11', null, { kind: 'caldav', readOnly: true }, null)
    assert.equal(workspace.month, null, 'both document identities are fully confirmed')
    assert.ok(workspace.months.every(month => month.pendingCount === 0))
    for (const [month, calendarId] of [['2026-11', 'test-calendar'], ['2027-01', 'new-calendar']]) {
      const selected = (await loadWorkspace({ ...snapshot, pages }, '2026-11', month, workspace.source, null)).month!
      assert.equal(selected.review.identityReady, true)
      assert.equal(selected.review.associations[0].calendarId, calendarId)
      assert.equal(selected.review.associations[0].status, 'present')
    }
  }
  assert.ok(f.requests.every(request => ['PROPFIND', 'GET'].includes(request.method!)))
})

test('a month with an unknown identity remains browsable without blocking identified months', async () => {
  const snapshot = await reader([
    resource(wrap(journal('2026-11'))),
    resource(wrap(journal('2027-01', [ink('one')], 'unknown-page')), '/caluser/ink/jan.ics'),
  ]).remote()
  const source = { kind: 'caldav' as const, readOnly: true }
  assert.equal((await loadWorkspace(snapshot, '2026-11', '2026-11', source, null)).month?.review.identityReady, true)
  const unknown = (await loadWorkspace(snapshot, '2026-11', '2027-01', source, null)).month!
  assert.equal(unknown.review.identityReady, false)
  assert.equal(unknown.page.calendarId, null, 'the reader never invents a shared identity')
})

test('refreshes only changed ETags, reuses parsed ink, and observes removals and source edits', async () => {
  const files = new Map([
    ['nov.ics', { etag: '"ink1"', data: wrap(journal('2026-11')) }],
    ['dec.ics', { etag: '"ink2"', data: wrap(journal('2026-12')) }],
    ['event.ics', { etag: '"event1"', data: wrap(serializeEvent('event', form, '20260101T000000Z')) }],
  ])
  const gets: string[] = []
  const remote = createCalDavReader(config, async (input, options) => {
    if (options?.method === 'PROPFIND') return new Response(multistatus(collectionResponse + [...files].map(([name, file]) => resource('', `/caluser/ink/${name}`, xmlText(file.etag))).join('')), { status: 207 })
    const name = new URL(String(input)).pathname.split('/').at(-1)!, file = files.get(name)!
    gets.push(name)
    assert.equal(new Headers(options?.headers).get('if-match'), file.etag)
    return new Response(file.data, { headers: { ETag: file.etag } })
  })
  const initial = await remote()
  assert.equal(gets.length, 3)
  assert.strictEqual(await remote(), initial)
  assert.equal(gets.length, 3)
  files.set('event.ics', { etag: '"event2"', data: wrap(serializeEvent('event', { ...form, title: 'Changed' }, '20260101T000000Z')) })
  const changedEvent = await remote()
  assert.deepEqual(gets.slice(3), ['event.ics'])
  assert.strictEqual(changedEvent.pages[0], initial.pages[0], 'event writes reuse handwriting parsing and grouping')
  assert.notEqual(changedEvent.sha256, initial.sha256)
  files.set('nov.ics', { etag: '"ink3"', data: wrap(journal('2026-11', [ink('one'), ink('new')])) })
  const changedInk = await remote()
  assert.deepEqual(gets.slice(4), ['nov.ics'])
  assert.equal(changedInk.pages.find(page => page.month === '2026-11')!.strokes.length, 2)
  assert.notStrictEqual(changedInk.pages.find(page => page.month === '2026-11'), initial.pages.find(page => page.month === '2026-11'))
  files.delete('dec.ics')
  assert.deepEqual((await remote()).pages.map(page => page.month), ['2026-11'])
  assert.equal(gets.length, 5)
})

test('weak ETags do not bypass resource reads', async () => {
  const f = reader([resource(wrap(journal('2026-11')), '/caluser/ink/nov.ics', 'W/&quot;v1&quot;')])
  await f.remote(); await f.remote()
  assert.deepEqual(f.requests.map(request => request.method), ['PROPFIND', 'GET', 'PROPFIND', 'GET'])
})

test('prioritizes current, all future ascending, then past descending; skips confirmed and eraser-only pages', async () => {
  const event = serializeEvent('confirmed', form, '20260101T000000Z').replace('END:VEVENT', serializeProvenance({ v: 1, calendarId: 'test-calendar', pageUid: 'test-calendar-2026-11@boox-calendar', month: '2026-11', strokeIds: ['one'] }) + 'END:VEVENT')
  const f = reader(['2026-08', '2027-01', '2026-10', '2026-12', '2026-11'].map(month => resource(wrap(journal(month)), `/caluser/ink/${month}.ics`)).concat(resource(wrap(event), '/caluser/ink/event.ics'), resource(wrap(journal('2026-09', [ink('eraser', 'eraser')])), '/caluser/ink/eraser.ics')))
  let snapshot = await f.remote()
  let workspace = await loadWorkspace(snapshot, '2026-11', null, { kind: 'caldav', readOnly: true }, null)
  assert.deepEqual(workspace.months.map(month => month.month), ['2026-11', '2026-12', '2027-01', '2026-10', '2026-09', '2026-08'])
  assert.equal(workspace.month?.page.month, '2026-12')
  assert.equal(workspace.months.find(month => month.month === '2026-11')?.pendingCount, 0)
  assert.equal(workspace.months.find(month => month.month === '2026-09')?.pendingCount, 0)
  workspace = await loadWorkspace(snapshot, '2026-11', '2026-11', { kind: 'caldav', readOnly: true }, null)
  assert.equal(workspace.month?.review.associations[0]?.strokeId, 'one')
  snapshot = await reader([resource(wrap(journal('2026-11', [ink('one'), ink('new')]))), resource(wrap(event), '/caluser/ink/event.ics')]).remote()
  workspace = await loadWorkspace(snapshot, '2026-11', null, { kind: 'caldav', readOnly: true }, null)
  assert.equal(workspace.month?.page.month, '2026-11')
  assert.equal(workspace.months[0].pendingCount, 1, 'new strokes reopen a previously confirmed month')
})

test('falls back to past months only after future work; no work produces a browsable empty state', async () => {
  const snapshot = await reader([resource(wrap(journal('2026-10')), '/caluser/ink/oct.ics'), resource(wrap(journal('2026-08')), '/caluser/ink/aug.ics')]).remote()
  assert.equal((await loadWorkspace(snapshot, '2026-11', null, { kind: 'caldav', readOnly: true }, null)).month?.page.month, '2026-10')
  const blank = await reader([resource(wrap(journal('2026-11', [])))]).remote()
  const empty = await loadWorkspace(blank, '2026-11', null, { kind: 'caldav', readOnly: true }, null)
  assert.equal(empty.month, null)
  assert.equal(empty.months.length, 1)
  assert.equal((await loadWorkspace(blank, '2026-11', '2026-11', empty.source, null)).month?.page.strokes.length, 0)
})

test('rejects missing properties, failed resources, off-collection URLs, unsafe XML, and ambiguous identities', async () => {
  const good = resource(wrap(journal('2026-11')))
  const badReports = [
    good.replace(/<d:getetag>.*?<\/d:getetag>/, ''),
    good.replace('HTTP/1.1 200 OK', 'HTTP/1.1 404 Not Found'),
    resource(wrap(journal('2026-11')), 'https://other.example/ink/page.ics'),
    resource(wrap(journal('2026-11')), '/caluser/ink/../outside.ics'),
    resource(wrap(journal('2026-11')), '/caluser/ink/%2foutside.ics'),
    resource(wrap(journal('2026-11')), '/caluser/ink/page.ics?other=1'),
    resource(wrap(journal('2026-11')), 'https://user:secret@calendar.example/caluser/ink/page.ics'),
    resource('not a calendar'),
    good + good,
    good + resource(wrap(journal('2026-11')), '/caluser/ink/duplicate.ics'),
    resource(wrap(journal('2026-11'), 'other-calendar')),
  ]
  for (const report of badReports) await assert.rejects(reader([report]).remote())
  for (const xml of ['<d:multistatus xmlns:d="DAV:"><broken></d:multistatus>', '<!DOCTYPE d:multistatus><d:multistatus xmlns:d="DAV:"/>', '<html/>']) {
    const remote = createCalDavReader(config, async () => new Response(xml, { status: 207 }))
    await assert.rejects(remote(), /CalDAV/)
  }
  const unknown = await reader([resource(wrap(journal('2026-11', [ink('one')], 'noncanonical-page')))]).remote()
  assert.equal(unknown.pages[0].calendarId, null, 'unknown identities are never invented')
})

test('authentication errors and redirects are not retried or leaked; temporary reads are retried', async () => {
  for (const status of [401, 403, 302]) {
    let calls = 0
    const remote = createCalDavReader(config, async () => { calls++; return new Response('secret server error', { status }) })
    await assert.rejects(remote(), error => error instanceof Error && !error.message.includes('secret') && !error.message.includes(config.password))
    assert.equal(calls, 1)
  }
  let calls = 0
  const remote = createCalDavReader(config, async (_url, options) => {
    calls++
    return calls === 1 ? new Response(null, { status: 503 }) : new Response(options?.method === 'PROPFIND' ? metadata : multistatus(''), { status: 207 })
  })
  assert.equal((await remote()).pages.length, 0)
  assert.equal(calls, 2)
})

test('CalDAV request timeout also covers a stalled response body', async () => {
  let calls = 0
  const server = createServer((_req, res) => { calls++; res.writeHead(207, { 'Content-Type': 'application/xml' }); res.write('<d:multistatus') })
  server.listen(0, '127.0.0.1'); await once(server, 'listening')
  const address = server.address(); assert.ok(address && typeof address === 'object')
  try {
    const remote = createCalDavReader({ ...config, url: `http://127.0.0.1:${address.port}/ink/` }, fetch, 100)
    await assert.rejects(remote(), /too long/)
    assert.equal(calls, 2)
  } finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())) }
})

test('a resource changed or removed after the listing fails visibly instead of hiding it', async () => {
  for (const status of [404, 412, 200]) {
    const remote = createCalDavReader(config, async (_url, options) => options?.method === 'PROPFIND'
      ? new Response(multistatus(collectionResponse + resource(wrap(journal('2026-11'))).replace(/<c:calendar-data>.*?<\/c:calendar-data>/gs, '')), { status: 207 })
      : new Response(status === 200 ? wrap(journal('2026-11')) : null, { status, headers: { ETag: '"changed"' } }))
    await assert.rejects(remote(), /changed while loading/)
  }
})

test('resource reads have bounded concurrency and preserve identity without relying on REPORT', async () => {
  const files = Array.from({ length: 9 }, (_, i) => ({ href: `${config.url}event-${i}.ics`, data: wrap(serializeEvent(`event-${i}`, form, '20260101T000000Z')) }))
  let active = 0, maximum = 0, gets = 0
  const remote = createCalDavReader(config, async (url, options) => {
    if (options?.method === 'PROPFIND') return new Response(multistatus(collectionResponse + files.map(file => resource(file.data, file.href).replace(/<c:calendar-data>.*?<\/c:calendar-data>/gs, '')).join('')), { status: 207 })
    assert.equal(options?.method, 'GET')
    active++; gets++; maximum = Math.max(maximum, active)
    await new Promise<void>(resolve => setImmediate(resolve))
    active--
    return new Response(files.find(file => file.href === String(url))!.data, { headers: { ETag: '"v1"' } })
  })
  const snapshot = await remote()
  assert.equal(gets, 9)
  assert.equal(maximum, 4)
  assert.equal(snapshot.pages.length, 0)
  assert.equal((snapshot.text.match(/BEGIN:VEVENT/g) ?? []).length, 9)
})

test('unavailable source-marker links remain actionable without a local sidecar', async () => {
  const event = serializeEvent('confirmed', form, '20260101T000000Z').replace('END:VEVENT', serializeProvenance({ v: 1, calendarId: 'test-calendar', pageUid: 'test-calendar-2026-11@boox-calendar', month: '2026-11', strokeIds: ['missing'] }) + 'END:VEVENT')
  const snapshot = await reader([resource(wrap(journal('2026-11', []))), resource(wrap(event), '/caluser/ink/event.ics')]).remote()
  const workspace = await loadWorkspace(snapshot, '2026-11', null, { kind: 'caldav', readOnly: true }, null)
  assert.equal(workspace.month?.page.month, '2026-11')
  assert.equal(workspace.month?.review.associations[0].status, 'missing')
  assert.equal(workspace.months[0].pendingCount, 0)
  assert.equal(workspace.months[0].issueCount, 1)
})

test('BOOX deletions filter stale attachment ink and keep empty linked months actionable', async () => {
  const event = serializeEvent('confirmed', form, '20260101T000000Z').replace('END:VEVENT', serializeProvenance({ v: 1, calendarId: 'test-calendar', pageUid: 'test-calendar-2026-11@boox-calendar', month: '2026-11', strokeIds: ['one'] }) + 'END:VEVENT')
  const erased = journal('2026-11', [ink('one')]).replace('END:VJOURNAL', 'X-BOOX-DELETED-STROKE:one\r\nEND:VJOURNAL')
  const snapshot = await reader([resource(wrap(erased)), resource(wrap(event), '/caluser/ink/event.ics')]).remote()
  const workspace = await loadWorkspace(snapshot, '2026-11', null, { kind: 'caldav', readOnly: true }, null)
  assert.equal(workspace.month?.page.strokes.length, 0)
  assert.equal(workspace.month?.review.events[0].uid, 'confirmed')
  assert.equal(workspace.month?.review.associations[0].status, 'missing')
  assert.equal(workspace.months[0].issueCount, 1)
  assert.ok(snapshot.text.includes('X-BOOX-DELETED-STROKE:one'), 'source metadata is preserved')
  const restored = await reader([resource(wrap(journal('2026-11'))), resource(wrap(event), '/caluser/ink/event.ics')]).remote()
  const afterUndo = await loadWorkspace(restored, '2026-11', '2026-11', { kind: 'caldav', readOnly: true }, null)
  assert.equal(afterUndo.month?.review.associations[0].status, 'present')
})

test('local workspace uses saved review decisions and retains changed-stroke issues', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'workspace-test-')), path = join(directory, 'source.ics'), store = join(directory, 'review.json')
  try {
    await writeFile(path, wrap(journal('2026-11'), 'test-calendar'))
    const initial = (await loadMonth(path, '2026-11', store))!
    const source = await readFile(path, 'utf8')
    await commitReview(store, path, source, initial.sourceSha256, initial.page, [initial.page], { requestId: randomUUID(), revision: 0, sourceSha256: initial.sourceSha256, strokeIds: ['one'], action: 'create', event: form })
    const originalStore = await readFile(store)
    assert.equal((await loadWorkspace(await fileSnapshot(path), '2026-11', null, { kind: 'file', readOnly: false }, store)).month, null)
    const changed = ink('one'); changed.samples[0] = .8
    await writeFile(path, wrap(journal('2026-11', [changed]), 'test-calendar'))
    const workspace = await loadWorkspace(await fileSnapshot(path), '2026-11', null, { kind: 'file', readOnly: false }, store)
    assert.equal(workspace.month?.review.associations[0].status, 'changed')
    assert.equal(workspace.months[0].issueCount, 1)
    assert.deepEqual(await readFile(store), originalStore, 'browsing never writes metadata')
  } finally { await rm(directory, { recursive: true, force: true }) }
})

test('workspace API validates requests, honors explicit month selection, and blocks all remote saves/exports', async () => {
  const f = reader([resource(wrap(journal('2026-12')))])
  const server = await serverFor(monthApi('/must-not-read-local-source', '/must-not-read-local-store', f.remote))
  try {
    const response = await fetch(`${server.base}/api/workspace?current=2026-11`)
    assert.equal(response.status, 200)
    const text = await response.text(), body = JSON.parse(text) as WorkspaceResponse
    assert.equal(body.month?.page.month, '2026-12')
    assert.deepEqual(body.source, { kind: 'caldav', readOnly: true })
    assert.equal(response.headers.get('cache-control'), 'no-store')
    assert.ok(!text.includes(config.password) && !text.includes(config.url) && !text.includes('Basic'))
    for (const query of ['', 'current=bad', 'current=2026-13', 'current=2026-11&current=2026-12', 'current=2026-11&d=2026-12&d=2026-11', 'current=2026-11&d=', 'current=2026-11&url=https://other.example']) assert.equal((await fetch(`${server.base}/api/workspace?${query}`)).status, 400)
    assert.equal((await fetch(`${server.base}/api/workspace?current=2026-11&d=2026-10`)).status, 404)
    assert.equal((await fetch(`${server.base}/api/workspace?current=2026-11`, { method: 'POST' })).status, 405)
    assert.equal((await fetch(`${server.base}/api/month?d=2026-12`)).status, 200)
    assert.equal((await fetch(`${server.base}/api/review?d=2026-12`, { method: 'POST', body: '{}' })).status, 403)
    assert.equal((await fetch(`${server.base}/api/export`)).status, 403)
    assert.ok(f.requests.every(request => ['PROPFIND', 'GET'].includes(request.method!)))
  } finally { await server.close() }
})

test('local workspace API shares automatic selection without changing the existing review API', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'workspace-api-')), path = join(directory, 'source.ics')
  await writeFile(path, wrap(journal('2026-10') + journal('2026-12'), 'test-calendar'))
  const server = await serverFor(monthApi(path, join(directory, 'review.json')))
  try {
    const body = await (await fetch(`${server.base}/api/workspace?current=2026-11`)).json() as WorkspaceResponse
    assert.equal(body.month?.page.month, '2026-12')
    assert.deepEqual(body.source, { kind: 'file', readOnly: false })
    const explicit = await (await fetch(`${server.base}/api/workspace?current=2026-11&d=2026-10`)).json() as WorkspaceResponse
    assert.equal(explicit.month?.page.month, '2026-10')
    assert.equal((await fetch(`${server.base}/api/export`)).status, 200)
  } finally { await server.close(); await rm(directory, { recursive: true, force: true }) }
})
