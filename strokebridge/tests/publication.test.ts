import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { createCalDavClient } from '../server/caldav.ts'
import { createPublisher } from '../server/publication.ts'
import { monthApi } from '../server/api.ts'
import { foldLine, readEvents, readProvenance, serializeEvent, serializeProvenance } from '../server/events.ts'
import type { MonthResponse, WorkspaceResponse } from '../src/analysis/types.ts'
import type { EventForm, ReviewCommand } from '../src/review/types.ts'
import { reconcileMembershipEdit, reviewGroups } from '../src/review/groups.ts'

const config = { url: 'https://calendar.example/caluser/ink/', username: 'caluser', password: 'test-password' }
const form: EventForm = { title: 'Trip 日 🖊, with friends', allDay: true, start: '2026-11-24', end: '2026-12-01', timezone: 'America/New_York', description: 'One\nTwo; details\\ink' }
const ink = (id: string) => ({ id, tool: 'pen', samples: [.2, .2, 2000, 1000, .21, .22, 2100, 1100] })
const wrap = (body: string) => `BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Test//EN\r\n${body}END:VCALENDAR\r\n`
function journal(strokes = [ink('one'), ink('two'), ink('three')], month = '2026-11') {
  return wrap(`BEGIN:VJOURNAL\r\nUID:test-calendar-${month}@boox-calendar\r\nDTSTAMP:20260101T000000Z\r\nDTSTART;VALUE=DATE:${month.replace('-', '')}01\r\nX-BOOX-LANDSCAPE-MONTH:${month}\r\n${foldLine('ATTACH;FMTTYPE=application/json;ENCODING=BASE64;VALUE=BINARY:' + Buffer.from(JSON.stringify(strokes)).toString('base64'))}\r\nEND:VJOURNAL\r\n`)
}
const event = serializeEvent('existing', { ...form, title: 'Existing', start: '2026-11-10', end: '2026-11-10' }, '20260101T000000Z').replace('END:VEVENT', 'X-EXTERNAL:keep me\r\nBEGIN:VALARM\r\nACTION:DISPLAY\r\nDESCRIPTION:Unchanged alarm\r\nEND:VALARM\r\nEND:VEVENT')
function marked(raw: string, ids: string[], month = '2026-11') {
  return raw.replace('END:VEVENT', serializeProvenance({ v: 1, calendarId: 'test-calendar', pageUid: `test-calendar-${month}@boox-calendar`, month, strokeIds: ids }) + 'END:VEVENT')
}
const xml = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
function memoryCalendar() {
  let version = 0
  const files = new Map<string, { data: string; etag: string }>()
  const puts: { href: string; body: string; headers: Headers }[] = []
  const methods: string[] = []
  const downloads: string[] = []
  const set = (name: string, data: string) => { const href = new URL(name, config.url).href; files.set(href, { data, etag: `"v${++version}"` }); return href }
  const pageUrl = set('november.ics', journal()), eventUrl = set('existing.ics', wrap(event))
  const hooks: { beforePut?: (href: string, body: string) => void; afterPut?: (href: string, body: string) => void } = {}
  const fetcher: typeof fetch = async (input, options) => {
    const href = String(input), method = options?.method ?? 'GET', headers = new Headers(options?.headers)
    methods.push(method)
    assert.equal(headers.get('authorization'), 'Basic ' + Buffer.from('caluser:test-password').toString('base64'))
    assert.equal(options?.redirect, 'manual')
    if (method === 'PROPFIND') {
      const root = `<d:response><d:href>${config.url}</d:href><d:propstat><d:prop><d:resourcetype><d:collection/><c:calendar/></d:resourcetype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`
      const children = [...files].map(([href, file]) => `<d:response><d:href>${xml(href)}</d:href><d:propstat><d:prop><d:resourcetype/><d:getetag>${xml(file.etag)}</d:getetag></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`).join('')
      return new Response(`<d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">${root}${children}</d:multistatus>`, { status: 207 })
    }
    if (method === 'GET') {
      const file = files.get(href)
      if (!file) return new Response(null, { status: 404 })
      if (headers.get('if-none-match') === file.etag) return new Response(null, { status: 304, headers: { ETag: file.etag } })
      if (headers.has('if-match') && headers.get('if-match') !== file.etag) return new Response(null, { status: 412 })
      downloads.push(href)
      return new Response(file.data, { headers: { ETag: file.etag } })
    }
    assert.equal(method, 'PUT', 'only read methods and event PUT are allowed')
    const body = String(options?.body)
    assert.ok(!body.includes('BEGIN:VJOURNAL'), 'never upload a handwriting journal')
    assert.equal(readEvents(body).length, 1)
    puts.push({ href, body, headers })
    hooks.beforePut?.(href, body)
    const file = files.get(href)
    if (file ? headers.get('if-match') !== file.etag : headers.get('if-none-match') !== '*') return new Response(null, { status: 412 })
    if (file && headers.has('if-none-match')) return new Response(null, { status: 412 })
    set(href, body)
    hooks.afterPut?.(href, body)
    return new Response(null, { status: file ? 204 : 201 })
  }
  return { files, puts, methods, downloads, set, hooks, pageUrl, eventUrl, client: createCalDavClient(config, fetcher) }
}
async function setup() {
  const directory = await mkdtemp(join(tmpdir(), 'publication-test-')), path = join(directory, 'publication.json')
  const remote = memoryCalendar(), publisher = createPublisher(remote.client, path)
  const load = async () => (await publisher.workspace('2026-11', '2026-11')).month!
  const command = (data: MonthResponse, changes: Partial<ReviewCommand> = {}): ReviewCommand => ({ requestId: randomUUID(), revision: data.review.revision, sourceSha256: data.sourceSha256, strokeIds: ['one'], action: 'create', event: form, ...changes })
  return { ...remote, directory, path, publisher, load, command, cleanup: () => rm(directory, { recursive: true, force: true }) }
}

test('confirmation publishes one VEVENT with provenance, stable UID and inclusive dates; ink stays byte-identical', async () => {
  const f = await setup()
  try {
    const originalInk = f.files.get(f.pageUrl)!.data, originalEvent = f.files.get(f.eventUrl)!.data
    const data = await f.load(), command = f.command(data)
    assert.equal(data.source?.readOnly, false)
    const published = await f.publisher.publish('2026-11', command)
    assert.equal(f.puts.length, 1)
    assert.equal(f.puts[0].headers.get('if-none-match'), '*')
    assert.ok(f.puts[0].body.includes('DTEND;VALUE=DATE:20261202'))
    assert.deepEqual(readProvenance(f.puts[0].body)[0].source.strokeIds, ['one'])
    assert.equal(published.review.associations[0].status, 'present')
    assert.equal(published.months[0].pendingCount, 2)
    assert.equal(f.files.get(f.pageUrl)!.data, originalInk)
    assert.equal(f.files.get(f.eventUrl)!.data, originalEvent)
    const restarted = createPublisher(f.client, f.path)
    const repeated = await restarted.publish('2026-11', command)
    assert.equal(f.puts.length, 1)
    assert.equal(repeated.review.associations[0].eventUid, published.review.associations[0].eventUid)
    const stored = await readFile(f.path, 'utf8')
    assert.doesNotMatch(stored, /"samples"|"points"|ATTACH|BEGIN:VCALENDAR|BEGIN:VEVENT/)
    await assert.rejects(f.publisher.publish('2026-11', { ...command, strokeIds: ['two'] }), /request ID/)
    await assert.rejects(f.publisher.publish('2026-11', f.command(await f.load())), /already belongs/)
  } finally { await f.cleanup() }
})

test('mixed document IDs support month drafts, restart, publication and shared events without relinking ink', async () => {
  const f = await setup()
  try {
    const januaryInk = journal(undefined, '2027-01').replaceAll('test-calendar', 'new-calendar')
    const januaryUrl = f.set('january.ics', januaryInk), novemberInk = f.files.get(f.pageUrl)!.data
    const januaryMarker = serializeProvenance({ v: 1, calendarId: 'new-calendar', pageUid: 'new-calendar-2027-01@boox-calendar', month: '2027-01', strokeIds: ['two'] })
    f.set(f.eventUrl, wrap(marked(event, ['one']).replace('END:VEVENT', januaryMarker + 'END:VEVENT')))
    let november = await f.load()
    let january = (await f.publisher.workspace('2026-11', '2027-01')).month!
    assert.equal(november.review.associations[0].calendarId, 'test-calendar')
    assert.equal(january.review.associations[0].calendarId, 'new-calendar')
    assert.equal(november.months.find(month => month.month === '2026-11')?.pendingCount, 2)
    assert.equal(january.months.find(month => month.month === '2027-01')?.pendingCount, 2)

    const draft = await f.publisher.stage('2027-01', f.command(january, { event: { ...form, start: '2027-01-08', end: '2027-01-08' } }))
    assert.equal(f.puts.length, 0, 'staging writes no CalDAV resources')
    const restarted = createPublisher(f.client, f.path)
    january = (await restarted.workspace('2026-11', '2027-01')).month!
    assert.equal(january.review.associations.length, 2, 'draft and existing links survive restart')
    january = await restarted.publishMonth('2027-01', draft.monthDraft!.requestId)
    const januaryEvent = january.review.associations.find(link => link.strokeId === 'one')!.eventUid
    assert.ok(january.review.associations.every(link => link.calendarId === 'new-calendar' && link.status === 'present'))

    november = (await restarted.workspace('2026-11', '2026-11')).month!
    assert.deepEqual(november.review.associations.map(link => link.strokeId), ['one'], 'January does not confirm November strokes with the same ID')
    const novemberDraft = await restarted.stage('2026-11', f.command(november, { action: 'attach', event: undefined, eventUid: januaryEvent, strokeIds: ['two'] }))
    await restarted.publishMonth('2026-11', novemberDraft.monthDraft!.requestId)
    const eventResource = () => [...f.files.values()].find(file => readEvents(file.data).some(event => event.uid === januaryEvent))!
    assert.deepEqual(readProvenance(eventResource().data).map(marker => [marker.source.calendarId, marker.source.month, marker.source.strokeIds]), [
      ['new-calendar', '2027-01', ['one']], ['test-calendar', '2026-11', ['two']],
    ])

    january = (await restarted.workspace('2026-11', '2027-01')).month!
    const detached = await restarted.stage('2027-01', f.command(january, { action: 'detach', event: undefined, strokeIds: ['one'] }))
    await restarted.publishMonth('2027-01', detached.monthDraft!.requestId)
    assert.deepEqual(readProvenance(eventResource().data).map(marker => marker.source.calendarId), ['test-calendar'], 'detaching January preserves November’s event link')
    november = (await createPublisher(f.client, f.path).workspace('2026-11', '2026-11')).month!
    assert.equal(november.review.associations.length, 2)
    assert.ok(november.review.associations.every(link => link.calendarId === 'test-calendar' && link.status === 'present'))
    assert.equal(f.files.get(f.pageUrl)!.data, novemberInk)
    assert.equal(f.files.get(januaryUrl)!.data, januaryInk)
  } finally { await f.cleanup() }
})

test('lost PUT response is recoverable after restart without creating or overwriting a duplicate', async () => {
  const f = await setup()
  try {
    const command = f.command(await f.load())
    f.hooks.afterPut = () => { throw new Error('lost response') }
    await assert.rejects(f.publisher.publish('2026-11', command), /interrupted/)
    assert.equal(f.puts.length, 1)
    const restarted = createPublisher(f.client, f.path)
    const pending = (await restarted.workspace('2026-11', null)).month!.review.pendingPublication
    assert.deepEqual(pending?.command, command)
    const published = await restarted.publish('2026-11', pending!.command)
    assert.equal(published.review.pendingPublication, undefined)
    assert.equal(f.puts.length, 1)
    assert.equal(readEvents([...f.files.values()].map(file => file.data).join('\r\n')).length, 2)
  } finally { await f.cleanup() }
})

test('edit, attach, remove and detach preserve source-event alarms, unknown properties and other-page links', async () => {
  const f = await setup()
  try {
    f.set(f.eventUrl, wrap(marked(marked(event, ['one']), ['other-page-ink'], '2026-12')))
    const originalInk = f.files.get(f.pageUrl)!.data
    let data = await f.load()
    const updated = { ...form, title: 'Edited trip', allDay: false, start: '2026-11-24T09:00', end: '2026-11-24T10:00' }
    await f.publisher.publish('2026-11', f.command(data, { action: 'update', eventUid: 'existing', strokeIds: ['one', 'two'], event: updated }))
    let raw = f.files.get(f.eventUrl)!.data
    assert.ok(raw.includes('X-EXTERNAL:keep me'))
    assert.ok(raw.includes('BEGIN:VALARM\r\nACTION:DISPLAY\r\nDESCRIPTION:Unchanged alarm'))
    assert.ok(raw.includes('DTSTART:20261124T140000Z'))
    assert.ok(raw.includes('UID:existing'))
    assert.deepEqual(readProvenance(raw).find(marker => marker.source.month === '2026-12')?.source.strokeIds, ['other-page-ink'])
    data = await f.load()
    await f.publisher.publish('2026-11', f.command(data, { action: 'replace', eventUid: 'existing', strokeIds: ['two'], event: undefined }))
    data = await f.load()
    assert.deepEqual(data.review.associations.map(link => link.strokeId), ['two'])
    await f.publisher.publish('2026-11', f.command(data, { action: 'attach', eventUid: 'existing', strokeIds: ['three'], event: undefined }))
    data = await f.load()
    await f.publisher.publish('2026-11', f.command(data, { action: 'detach', strokeIds: ['two', 'three'], event: undefined }))
    raw = f.files.get(f.eventUrl)!.data
    assert.equal(readProvenance(raw).filter(marker => marker.source.month === '2026-11').length, 0)
    assert.equal(readEvents(raw).length, 1)
    assert.equal(f.files.get(f.pageUrl)!.data, originalInk)
  } finally { await f.cleanup() }
})

test('moving handwriting updates both events, and partial publication resumes only remaining writes', async () => {
  const f = await setup()
  try {
    f.set(f.eventUrl, wrap(marked(event, ['one'])))
    const secondUrl = f.set('second.ics', wrap(serializeEvent('second', { ...form, title: 'Second' }, '20260101T000000Z')))
    const command = f.command(await f.load(), { action: 'attach', eventUid: 'second', event: undefined })
    let interrupted = false
    f.hooks.beforePut = href => { if (href === f.eventUrl && !interrupted) { interrupted = true; throw new Error('temporary failure') } }
    await assert.rejects(f.publisher.publish('2026-11', command), /interrupted/)
    assert.deepEqual(readProvenance(f.files.get(secondUrl)!.data)[0].source.strokeIds, ['one'])
    assert.deepEqual(readProvenance(f.files.get(f.eventUrl)!.data)[0].source.strokeIds, ['one'])
    await assert.rejects(f.publisher.publish('2026-11', f.command(await f.load(), { strokeIds: ['two'] })), /earlier publication/)
    const restarted = createPublisher(f.client, f.path)
    const result = await restarted.publish('2026-11', command)
    assert.equal(result.review.associations[0].eventUid, 'second')
    assert.equal(readProvenance(f.files.get(f.eventUrl)!.data).length, 0)
    assert.equal(f.puts.filter(put => put.href === secondUrl).length, 1)
    assert.equal(f.puts.filter(put => put.href === f.eventUrl).length, 2)
  } finally { await f.cleanup() }
})

test('explicit creation from previously confirmed ink keeps the old event and removes its source marker', async () => {
  const f = await setup()
  try {
    f.set(f.eventUrl, wrap(marked(event, ['one'])))
    const result = await f.publisher.publish('2026-11', f.command(await f.load(), { reassignFrom: [{ strokeId: 'one', eventUid: 'existing' }] }))
    assert.notEqual(result.review.associations[0].eventUid, 'existing')
    assert.equal(readEvents(f.files.get(f.eventUrl)!.data)[0].title, 'Existing')
    assert.equal(readProvenance(f.files.get(f.eventUrl)!.data).length, 0)
    assert.equal(f.puts.length, 2)
  } finally { await f.cleanup() }
})

test('stale source and event revisions refuse publication; conditional conflicts preserve external edits', async () => {
  const f = await setup()
  try {
    let data = await f.load()
    f.set(f.pageUrl, journal([ink('one'), ink('two'), ink('three'), ink('new')]))
    await assert.rejects(f.publisher.publish('2026-11', f.command(data)), /changed since/)
    assert.equal(f.puts.length, 0)
    data = await f.load()
    f.hooks.beforePut = href => { if (href === f.eventUrl) f.set(f.eventUrl, wrap(event.replace('SUMMARY:Existing', 'SUMMARY:External edit'))) }
    await assert.rejects(f.publisher.publish('2026-11', f.command(data, { action: 'attach', eventUid: 'existing', event: undefined })), /event changed/)
    assert.equal(readEvents(f.files.get(f.eventUrl)!.data)[0].title, 'External edit')
    const pending = (await f.load()).review.pendingPublication!
    await f.publisher.cancel(pending.command.requestId)
    assert.equal((await f.load()).review.pendingPublication, undefined)
    await assert.rejects(f.publisher.publish('2026-11', pending.command), /stopped for review/)
  } finally { await f.cleanup() }
})

test('a stroke modified during publication is flagged against its durable confirmed fingerprint', async () => {
  const f = await setup()
  try {
    const changed = ink('one'); changed.samples[0] = .8
    f.hooks.afterPut = () => { f.set(f.pageUrl, journal([changed, ink('two'), ink('three')])) }
    const result = await f.publisher.publish('2026-11', f.command(await f.load()))
    assert.equal(result.review.associations[0].status, 'changed')
    assert.equal((await f.load()).review.associations[0].status, 'changed')
    assert.equal(result.months[0].pendingCount, 3)
  } finally { await f.cleanup() }
})

test('reviewing a partial publication keeps published events and allows explicit reconciliation', async () => {
  const f = await setup()
  try {
    f.set(f.eventUrl, wrap(marked(event, ['one'])))
    const command = f.command(await f.load(), { reassignFrom: [{ strokeId: 'one', eventUid: 'existing' }] })
    f.hooks.beforePut = href => { if (href === f.eventUrl) throw new Error('unavailable') }
    await assert.rejects(f.publisher.publish('2026-11', command), /interrupted/)
    const count = f.files.size
    await f.publisher.cancel(command.requestId)
    assert.equal(f.files.size, count)
    f.hooks.beforePut = undefined
    const created = [...f.files].find(([, file]) => readEvents(file.data).some(event => event.uid.endsWith('@strokebridge')))!
    const uid = readEvents(created[1].data)[0].uid
    const result = await f.publisher.publish('2026-11', f.command(await f.load(), { action: 'attach', eventUid: uid, event: undefined }))
    assert.equal(result.review.associations[0].eventUid, uid)
    assert.equal(readProvenance(f.files.get(f.eventUrl)!.data).length, 0)
  } finally { await f.cleanup() }
})

test('completed replay preserves later external edits; corrupt metadata fails closed; concurrent saves serialize', async () => {
  const f = await setup()
  try {
    const command = f.command(await f.load())
    const attempts = await Promise.allSettled([f.publisher.publish('2026-11', command), f.publisher.publish('2026-11', command)])
    assert.equal(attempts.filter(result => result.status === 'fulfilled').length, 1)
    assert.equal(f.puts.length, 1)
    const href = f.puts[0].href
    f.set(href, f.files.get(href)!.data.replace('SUMMARY:Trip', 'SUMMARY:Externally changed trip'))
    const replay = await f.publisher.publish('2026-11', command)
    assert.ok(replay.review.events.some(event => event.title.startsWith('Externally changed trip')))
    assert.equal(f.puts.length, 1)
    await writeFile(f.path, '{broken')
    await assert.rejects(f.load(), /metadata/)
    assert.equal(await readFile(f.path, 'utf8'), '{broken')
  } finally { await f.cleanup() }
})

test('damage to a durable save plan is detected before any retry writes', async () => {
  const f = await setup()
  try {
    const command = f.command(await f.load())
    f.hooks.beforePut = () => { throw new Error('interrupted before commit') }
    await assert.rejects(f.publisher.publish('2026-11', command), /interrupted/)
    const record = JSON.parse(await readFile(f.path, 'utf8'))
    record.pending.operations[0].markers[0].strokeIds = ['two']
    await writeFile(f.path, JSON.stringify(record))
    f.hooks.beforePut = undefined
    const attempted = f.puts.length
    await assert.rejects(createPublisher(f.client, f.path).publish('2026-11', command), /damaged/)
    assert.equal(f.puts.length, attempted)
    assert.equal(readProvenance([...f.files.values()].map(file => file.data).join('\r\n')).length, 0)
  } finally { await f.cleanup() }
})

test('invalid identities, duplicate/recurring events, unsafe selections and injected fields cannot publish', async () => {
  const f = await setup()
  try {
    const data = await f.load()
    for (const changes of [{ strokeIds: ['missing'] }, { strokeIds: ['one', 'one'] }, { action: 'attach' as const, eventUid: 'not-an-event', event: undefined }, { event: { ...form, title: '' } }, { unexpected: 'ATTACH:secret' }]) await assert.rejects(f.publisher.publish('2026-11', f.command(data, changes)))
    f.set(f.eventUrl, wrap(event.replace('SUMMARY:Existing', 'RRULE:FREQ=WEEKLY\r\nSUMMARY:Existing')))
    await assert.rejects(f.publisher.publish('2026-11', f.command(await f.load(), { action: 'attach', eventUid: 'existing', event: undefined })), /nonrecurring/)
    f.set(f.pageUrl, journal().replace('UID:test-calendar-2026-11@boox-calendar', 'UID:unknown-page'))
    await assert.rejects(f.publisher.publish('2026-11', f.command(await f.load())), /identities/)
    assert.equal(f.puts.length, 0)
  } finally { await f.cleanup() }
})

test('HTTP confirmation publishes, reloads and edits; validates origins, query paths and JSON bodies', async () => {
  const f = await setup(), handler = monthApi('/unused-local-source', '/unused-local-store', f.client.read, f.publisher)
  const server = createServer((req, res) => { void handler(req, res, () => { res.statusCode = 404; res.end() }) })
  server.listen(0, '127.0.0.1'); await once(server, 'listening')
  const address = server.address(); assert.ok(address && typeof address === 'object')
  const base = `http://127.0.0.1:${address.port}`
  try {
    const workspace = await (await fetch(`${base}/api/workspace?current=2026-11`)).json() as WorkspaceResponse
    const command = f.command(workspace.month!)
    const post = (body: unknown, headers = {}) => fetch(`${base}/api/review?d=2026-11&current=2026-11`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) })
    assert.equal((await post(command, { Origin: 'https://evil.example' })).status, 403)
    assert.equal((await post(command, { 'Content-Type': 'text/plain' })).status, 415)
    assert.equal((await fetch(`${base}/api/review?d=2026-11&path=/tmp/source`, { method: 'POST' })).status, 400)
    const response = await post(command)
    assert.equal(response.status, 200)
    const published = await response.json() as MonthResponse
    assert.equal(published.review.associations[0].status, 'present')
    assert.equal(published.source?.readOnly, false)
    assert.equal((await post(command)).status, 200)
    assert.equal(f.puts.length, 1)
    const edited = await post(f.command(published, { action: 'update', eventUid: published.review.associations[0].eventUid, event: { ...form, title: 'Edited through HTTP' } }))
    assert.equal(edited.status, 200)
    assert.ok((await edited.text()).includes('Edited through HTTP'))
    assert.equal((await fetch(`${base}/api/export`)).status, 403)
    assert.ok(f.methods.every(method => ['PROPFIND', 'GET', 'PUT'].includes(method)))
  } finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); await f.cleanup() }
})

test('CalDAV client never repeats a PUT blindly or writes outside the configured collection', async () => {
  let calls = 0
  const client = createCalDavClient(config, async () => { calls++; throw new Error('network failure') })
  const data = wrap(event)
  await assert.rejects(client.put('https://other.example/event.ics', null, data), /outside/)
  await assert.rejects(client.put(config.url, null, data), /Only conventional/)
  await assert.rejects(client.put(`${config.url}ink.ics`, null, journal()), /Only conventional/)
  assert.equal(calls, 0)
  await assert.rejects(client.put(`${config.url}event.ics`, null, data), /interrupted/)
  assert.equal(calls, 1)
})

test('HTTP interrupted publication exposes exact recovery and supports explicit review without deleting events', async () => {
  const f = await setup(), handler = monthApi('/unused-local-source', '/unused-local-store', f.client.read, f.publisher)
  const server = createServer((req, res) => { void handler(req, res, () => { res.statusCode = 404; res.end() }) })
  server.listen(0, '127.0.0.1'); await once(server, 'listening')
  const address = server.address(); assert.ok(address && typeof address === 'object')
  const base = `http://127.0.0.1:${address.port}`
  try {
    const command = f.command(await f.load())
    f.hooks.afterPut = () => { throw new Error('response lost') }
    const failed = await fetch(`${base}/api/review?d=2026-11`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(command) })
    assert.equal(failed.status, 502)
    const failure = await failed.json() as { pendingPublication: { command: ReviewCommand } }
    assert.deepEqual(failure.pendingPublication.command, command)
    const reloaded = await (await fetch(`${base}/api/workspace?current=2026-11`)).json() as WorkspaceResponse
    assert.deepEqual(reloaded.month?.review.pendingPublication?.command, command)
    const postCancel = (headers = {}) => fetch(`${base}/api/publication/cancel`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify({ requestId: command.requestId }) })
    assert.equal((await postCancel({ Origin: 'https://evil.example' })).status, 403)
    assert.equal((await postCancel()).status, 200)
    assert.equal(f.files.size, 3, 'published event stays on the server')
    const refreshed = await (await fetch(`${base}/api/month?d=2026-11`)).json() as MonthResponse
    assert.equal(refreshed.review.pendingPublication, undefined)
    assert.equal(refreshed.review.associations.length, 1)
  } finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); await f.cleanup() }
})

test('month drafts persist without CalDAV writes or repeat reads; one publish coalesces event edits', async () => {
  const f = await setup()
  try {
    let data = await f.load()
    const originalInk = f.files.get(f.pageUrl)!.data, reads = f.methods.length
    const first = f.command(data)
    let review = await f.publisher.stage('2026-11', first)
    assert.equal(f.methods.length, reads, 'keeping an event reuses the on-demand snapshot instead of reading CalDAV again')
    assert.equal(f.puts.length, 0)
    assert.equal(review.monthDraft?.eventCount, 1)
    const uid = review.associations[0].eventUid
    assert.equal(review.events.find(event => event.uid === uid)?.draft, true)
    let groups = reconcileMembershipEdit(reviewGroups(data), { ...data, review }, ['one'])
    assert.equal(groups.find(group => group.eventUid === uid)?.status, 'draft')
    assert.equal(groups.flatMap(group => group.sourceIndices).filter(index => index === 0).length, 1)
    data = { ...data, review }
    review = await f.publisher.stage('2026-11', f.command(data, { strokeIds: ['two'], event: { ...form, title: 'Second month draft' } }))
    data = { ...data, review }
    review = await f.publisher.stage('2026-11', f.command(data, { action: 'update', eventUid: uid, event: { ...form, title: 'Edited first draft' } }))
    assert.equal(review.monthDraft?.eventCount, 2)
    assert.equal(f.methods.length, reads)
    assert.equal(f.puts.length, 0)
    const restarted = createPublisher(f.client, f.path)
    const reloaded = (await restarted.workspace('2026-11', '2026-11')).month!
    assert.equal(reloaded.review.monthDraft?.eventCount, 2)
    assert.equal(reloaded.review.events.find(event => event.uid === uid)?.title, 'Edited first draft')
    assert.equal(reloaded.review.events.find(event => event.uid === uid)?.draft, true)
    const batchId = reloaded.review.monthDraft!.requestId
    const published = await restarted.publishMonth('2026-11', batchId)
    assert.equal(f.puts.length, 2, 'three draft edits become two final event writes')
    assert.equal(published.review.monthDraft, undefined)
    assert.equal(published.review.events.some(event => event.draft), false)
    assert.equal(published.review.events.find(event => event.uid === uid)?.title, 'Edited first draft')
    assert.equal(published.review.associations.length, 2)
    groups = reconcileMembershipEdit(groups, published, ['one', 'two'])
    assert.equal(groups.find(group => group.eventUid === uid)?.status, 'confirmed')
    await restarted.publishMonth('2026-11', batchId)
    assert.equal(f.puts.length, 2, 'a lost final response cannot duplicate the month')
    assert.equal(f.files.get(f.pageUrl)!.data, originalInk)
    assert.doesNotMatch(await readFile(f.path, 'utf8'), /"samples"|"points"|ATTACH|BEGIN:VCALENDAR|BEGIN:VEVENT/)
  } finally { await f.cleanup() }
})

test('sequential timed drafts match a cold rebuild; publication downloads only written resources and reuses grouping', async () => {
  const f = await setup()
  try {
    let data = await f.load()
    const original = data, beforeReads = f.methods.length
    for (const [index, id] of ['one', 'two', 'three'].entries()) {
      const review = await f.publisher.stage('2026-11', f.command(data, { strokeIds: [id], event: { ...form, title: `Timed draft ${index}`, allDay: false, start: `2026-11-24T${10 + index}:00`, end: `2026-11-24T${11 + index}:00` } }))
      data = { ...data, review }
    }
    assert.equal(f.methods.length, beforeReads, 'draft saves stay local')
    const cold = (await createPublisher(f.client, f.path).workspace('2026-11', '2026-11')).month!
    const events = (value: MonthResponse) => value.review.events.map(({ uid, details, draft }) => ({ uid, details, draft }))
    assert.deepEqual(events(cold), events(data))
    assert.deepEqual(cold.review.associations, data.review.associations)
    const beforePublish = f.methods.length, beforeDownloads = f.downloads.length
    const result = await f.publisher.publishMonth('2026-11', data.review.monthDraft!.requestId)
    const requests = f.methods.slice(beforePublish)
    assert.equal(requests.filter(method => method === 'PROPFIND').length, 1, 'list the collection once per month publication')
    assert.equal(requests.filter(method => method === 'GET').length, 6, 'verify each event and conditionally recheck its source')
    assert.deepEqual(f.downloads.slice(beforeDownloads).sort(), f.puts.map(put => put.href).sort(), 'download only the written events; source rechecks return 304')
    assert.equal(requests.filter(method => method === 'PUT').length, 3)
    assert.strictEqual(result.page, original.page)
    assert.strictEqual(result.analysis, original.analysis, 'event publication does not repeat spatial grouping')
    assert.deepEqual(result.review.events.filter(event => event.origin === 'source').map(event => event.details), data.review.events.map(event => event.details))
  } finally { await f.cleanup() }
})

test('direct verification notices source changes before the next event is written', async () => {
  const f = await setup()
  try {
    let data = await f.load()
    for (const id of ['one', 'two']) data = { ...data, review: await f.publisher.stage('2026-11', f.command(data, { strokeIds: [id] })) }
    const changed = ink('one'); changed.samples[0] = .8
    f.hooks.afterPut = () => { f.set(f.pageUrl, journal([changed, ink('two'), ink('three')])) }
    await assert.rejects(f.publisher.publishMonth('2026-11', data.review.monthDraft!.requestId), /source handwriting changed/)
    assert.equal(f.puts.length, 1, 'stop remaining writes after the source changes')
    assert.ok(await f.publisher.pending())
  } finally { await f.cleanup() }
})

test('direct verification rejects externally changed saved content without overwriting it on retry', async () => {
  const f = await setup()
  try {
    const data = await f.load(), command = f.command(data)
    f.hooks.afterPut = (href, body) => { f.set(href, body.replace('SUMMARY:Trip', 'SUMMARY:External change')) }
    await assert.rejects(f.publisher.publish('2026-11', command), /not confirmed/)
    const href = f.puts[0].href, external = f.files.get(href)!.data
    assert.ok(await f.publisher.pending())
    await assert.rejects(f.publisher.publish('2026-11', command), /event changed/)
    assert.equal(f.puts.length, 1)
    assert.equal(f.files.get(href)!.data, external)
  } finally { await f.cleanup() }
})

test('month draft retries are idempotent and stale tabs cannot replace newer drafts', async () => {
  const f = await setup()
  try {
    const data = await f.load(), command = f.command(data)
    const saved = await f.publisher.stage('2026-11', command)
    const repeated = await f.publisher.stage('2026-11', command)
    assert.equal(repeated.revision, saved.revision)
    assert.deepEqual(repeated.monthDraft, saved.monthDraft)
    await assert.rejects(f.publisher.stage('2026-11', { ...command, strokeIds: ['two'] }), /request ID/)
    await assert.rejects(f.publisher.stage('2026-11', f.command(data, { strokeIds: ['two'] })), /another tab/)
    await assert.rejects(f.publisher.publish('2026-11', f.command({ ...data, review: saved }, { strokeIds: ['two'] })), /month’s drafts/)
    assert.equal(f.puts.length, 0)
    await f.publisher.discard('2026-11', saved.monthDraft!.requestId)
    assert.equal((await f.load()).review.monthDraft, undefined)
    assert.equal(f.puts.length, 0)
  } finally { await f.cleanup() }
})

test('all prepared events are checked before writing, and conflicting drafts survive for review', async () => {
  const f = await setup()
  try {
    let data = await f.load()
    let review = await f.publisher.stage('2026-11', f.command(data))
    data = { ...data, review }
    review = await f.publisher.stage('2026-11', f.command(data, { action: 'update', eventUid: 'existing', strokeIds: ['two'], event: { ...form, title: 'Draft edit' } }))
    f.set(f.eventUrl, wrap(event.replace('SUMMARY:Existing', 'SUMMARY:External change')))
    await assert.rejects(f.publisher.publishMonth('2026-11', review.monthDraft!.requestId), /changed on CalDAV/)
    assert.equal(f.puts.length, 0, 'a conflict in the second event does not publish the first one')
    data = await f.load()
    assert.equal(data.review.monthDraft?.eventCount, 2)
    assert.ok(data.review.monthDraft?.conflict)
    assert.equal(data.review.events.find(event => event.uid === 'existing')?.title, 'Draft edit')
    review = await f.publisher.stage('2026-11', f.command(data, { action: 'update', eventUid: 'existing', strokeIds: ['two'], event: { ...form, title: 'Reviewed draft edit' } }))
    assert.equal(review.monthDraft?.conflict, undefined)
    const published = await f.publisher.publishMonth('2026-11', review.monthDraft!.requestId)
    assert.equal(published.review.events.find(event => event.uid === 'existing')?.title, 'Reviewed draft edit')
    assert.equal(f.puts.length, 2)
  } finally { await f.cleanup() }
})

test('month publication resumes partial or lost responses after restart without repeating completed events', async () => {
  const f = await setup()
  try {
    let data = await f.load()
    data = { ...data, review: await f.publisher.stage('2026-11', f.command(data)) }
    data = { ...data, review: await f.publisher.stage('2026-11', f.command(data, { strokeIds: ['two'], event: { ...form, title: 'Second' } })) }
    const batchId = data.review.monthDraft!.requestId
    let fail = true
    f.hooks.afterPut = () => { if (fail) { fail = false; throw new Error('lost response') } }
    await assert.rejects(f.publisher.publishMonth('2026-11', batchId), /interrupted/)
    assert.equal(f.puts.length, 1)
    const restarted = createPublisher(f.client, f.path)
    const reloaded = (await restarted.workspace('2026-11', null)).month!
    assert.equal(reloaded.review.pendingPublication?.batch, true)
    assert.equal(reloaded.review.pendingPublication?.command.requestId, batchId)
    assert.equal(reloaded.review.monthDraft?.eventCount, 2)
    const published = await restarted.publishMonth('2026-11', batchId)
    assert.equal(published.review.pendingPublication, undefined)
    assert.equal(published.review.monthDraft, undefined)
    assert.equal(f.puts.length, 2)
    assert.equal(readEvents([...f.files.values()].map(file => file.data).join('\r\n')).length, 3)
  } finally { await f.cleanup() }
})

test('reviewing an interrupted month retires its drafts and keeps the events already published', async () => {
  const f = await setup()
  try {
    let data = await f.load()
    data = { ...data, review: await f.publisher.stage('2026-11', f.command(data)) }
    data = { ...data, review: await f.publisher.stage('2026-11', f.command(data, { strokeIds: ['two'] })) }
    const id = data.review.monthDraft!.requestId
    f.hooks.afterPut = () => { throw new Error('lost response') }
    await assert.rejects(f.publisher.publishMonth('2026-11', id), /interrupted/)
    await f.publisher.cancel(id)
    data = await f.load()
    assert.equal(data.review.monthDraft, undefined)
    assert.equal(data.review.pendingPublication, undefined)
    assert.equal(data.review.associations.length, 1)
    assert.equal(f.files.size, 3)
    await assert.rejects(f.publisher.publishMonth('2026-11', id), /unavailable/)
  } finally { await f.cleanup() }
})

test('month drafts keep reviewed pages actionable and allow unrelated source additions at publication', async () => {
  const f = await setup()
  try {
    f.set(f.eventUrl, wrap(marked(event, ['one', 'two', 'three'])))
    let data = await f.load()
    const review = await f.publisher.stage('2026-11', f.command(data, { action: 'update', eventUid: 'existing', strokeIds: ['one', 'two', 'three'], event: { ...form, title: 'Prepared update' } }))
    const automatic = await f.publisher.workspace('2026-11', null)
    assert.equal(automatic.month?.page.month, '2026-11')
    assert.equal(automatic.months[0].pendingCount, 0)
    assert.equal(automatic.months[0].draftCount, 1)
    f.set(f.pageUrl, journal([ink('one'), ink('two'), ink('three'), ink('new')]))
    data = await f.publisher.publishMonth('2026-11', review.monthDraft!.requestId)
    assert.equal(data.review.events.find(event => event.uid === 'existing')?.title, 'Prepared update')
    assert.equal(data.months[0].pendingCount, 1)
  } finally { await f.cleanup() }
})

test('HTTP draft staging never publishes; the month endpoint publishes and validates the batch identity', async () => {
  const f = await setup(), handler = monthApi('/unused-local-source', '/unused-local-store', f.client.read, f.publisher)
  const server = createServer((req, res) => { void handler(req, res, () => { res.statusCode = 404; res.end() }) })
  server.listen(0, '127.0.0.1'); await once(server, 'listening')
  const address = server.address(); assert.ok(address && typeof address === 'object')
  const base = `http://127.0.0.1:${address.port}`
  const post = (path: string, body: unknown, headers = {}) => fetch(`${base}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) })
  try {
    const data = await f.load(), command = f.command(data)
    assert.equal((await post('/api/drafts?d=2026-11', command, { Origin: 'https://evil.example' })).status, 403)
    const staged = await post('/api/drafts?d=2026-11', command)
    assert.equal(staged.status, 200)
    const review = await staged.json() as MonthResponse['review']
    assert.equal(review.monthDraft?.eventCount, 1)
    assert.equal(f.puts.length, 0)
    assert.equal((await post('/api/month/publish?d=2026-11&current=2026-11', { requestId: 'wrong' })).status, 409)
    assert.equal((await post('/api/month/publish?d=2026-11', { requestId: review.monthDraft!.requestId, commands: [] })).status, 400)
    const published = await post('/api/month/publish?d=2026-11&current=2026-11', { requestId: review.monthDraft!.requestId })
    assert.equal(published.status, 200)
    assert.equal(f.puts.length, 1)
    assert.equal((await published.json() as MonthResponse).review.monthDraft, undefined)
  } finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); await f.cleanup() }
})

test('server regrouping is read only, preserves draft metadata and keeps the selected setting after publication', async () => {
  const f = await setup()
  try {
    let data = await f.load()
    const review = await f.publisher.stage('2026-11', f.command(data))
    const metadata = await readFile(f.path, 'utf8'), calls = f.methods.length
    const analysis = await f.publisher.regroup('2026-11', data.sourceSha256, { temporalGapMs: 500 })
    assert.equal(analysis.thresholds.temporalGapMs, 500)
    assert.equal(f.methods.length, calls)
    assert.equal(f.puts.length, 0)
    assert.equal(await readFile(f.path, 'utf8'), metadata)
    data = (await f.publisher.workspace('2026-11', '2026-11', { temporalGapMs: 500 })).month!
    assert.equal(data.analysis.thresholds.temporalGapMs, 500)
    assert.equal(data.review.monthDraft?.requestId, review.monthDraft?.requestId)
    data = await f.publisher.publishMonth('2026-11', review.monthDraft!.requestId, '2026-11', { temporalGapMs: 500 })
    assert.equal(data.analysis.thresholds.temporalGapMs, 500)
    assert.equal(data.review.associations[0].status, 'present')
  } finally { await f.cleanup() }
})
