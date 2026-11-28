import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createCalDavClient } from '../server/caldav.ts'
import { createPublisher } from '../server/publication.ts'
import { foldLine, readEvents, readProvenance, serializeEvent } from '../server/events.ts'
import type { EventForm, ReviewCommand } from '../src/review/types.ts'
import type { MonthResponse } from '../src/analysis/types.ts'

// Opt-in interoperability test against a disposable local Radicale instance.
// Never accept a public origin: fixtures and collection deletion are test-only.
const origin = process.env.STROKEBRIDGE_TEST_CALDAV_ORIGIN
test('real Radicale round trip: create, edit, move, detach and recover a lost response without altering ink', { skip: !origin }, async () => {
  const base = new URL(origin!)
  assert.ok(base.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(base.hostname) && base.pathname === '/' && !base.username && !base.password && !base.search && !base.hash, 'only a disposable loopback Radicale origin is permitted')
  const url = new URL(`/caluser/strokebridge-verification-${randomUUID()}/`, base).href
  const headers = { Authorization: 'Basic ' + Buffer.from('caluser:test-password').toString('base64') }
  const directory = await mkdtemp(join(tmpdir(), 'radicale-roundtrip-'))
  const path = join(directory, 'publication.json')
  const wrap = (raw: string) => `BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//StrokeBridge verification//EN\r\n${raw}END:VCALENDAR\r\n`
  const form: EventForm = { title: 'Verification 日 🖊, with friends', allDay: true, start: '2026-11-24', end: '2026-12-01', timezone: 'America/New_York', description: 'One\nTwo; details\\ink' }
  let created = false
  try {
    const creation = await fetch(url, { method: 'MKCALENDAR', headers: { ...headers, 'Content-Type': 'application/xml' }, body: '<c:mkcalendar xmlns:c="urn:ietf:params:xml:ns:caldav" xmlns:d="DAV:"><d:set><d:prop><d:displayname>StrokeBridge disposable verification</d:displayname></d:prop></d:set></c:mkcalendar>' })
    assert.equal(creation.status, 201); created = true
    const strokes = ['one', 'two'].map(id => ({ id, tool: 'pen', samples: [.2, .2, 2000, 1000, .21, .22, 2100, 1100] }))
    const journal = wrap(`BEGIN:VJOURNAL\r\nUID:test-calendar-2026-11@boox-calendar\r\nDTSTAMP:20260101T000000Z\r\nDTSTART;VALUE=DATE:20261101\r\nX-BOOX-LANDSCAPE-MONTH:2026-11\r\n${foldLine('ATTACH;FMTTYPE=application/json;ENCODING=BASE64;VALUE=BINARY:' + Buffer.from(JSON.stringify(strokes)).toString('base64'))}\r\nEND:VJOURNAL\r\n`)
    const existing = wrap(serializeEvent('existing', { ...form, title: 'Existing verification' }, '20260101T000000Z').replace('END:VEVENT', 'X-EXTERNAL:keep me\r\nBEGIN:VALARM\r\nACTION:DISPLAY\r\nTRIGGER:-PT15M\r\nDESCRIPTION:Unchanged alarm\r\nEND:VALARM\r\nEND:VEVENT'))
    for (const [name, body] of [['ink.ics', journal], ['existing.ics', existing]]) {
      const response = await fetch(new URL(name, url), { method: 'PUT', headers: { ...headers, 'If-None-Match': '*', 'Content-Type': 'text/calendar' }, body })
      assert.equal(response.status, 201)
    }
    let loseResponse = false, eventPuts = 0
    const client = createCalDavClient({ url, username: 'caluser', password: 'test-password' }, async (input, options) => {
      const response = await fetch(input, options)
      if (options?.method === 'PUT') {
        eventPuts++
        if (loseResponse) { loseResponse = false; await response.body?.cancel(); throw new Error('Simulated lost response after real server commit') }
      }
      return response
    })
    const publisher = createPublisher(client, path)
    const originalInk = (await client.read()).resources!.find(resource => resource.href.endsWith('/ink.ics'))!.data
    const load = async () => (await publisher.workspace('2026-11', '2026-11')).month!
    const command = (data: MonthResponse, values: Partial<ReviewCommand> = {}): ReviewCommand => ({ requestId: randomUUID(), revision: data.review.revision, sourceSha256: data.sourceSha256, action: 'create', strokeIds: ['one'], event: form, ...values })
    const first = command(await load())
    let result = await publisher.publish('2026-11', first)
    const uid = result.review.associations[0].eventUid
    assert.equal(result.review.associations[0].status, 'present')
    assert.equal(eventPuts, 1)
    await publisher.publish('2026-11', first)
    assert.equal(eventPuts, 1)
    result = await publisher.publish('2026-11', command(result, { action: 'update', eventUid: uid, event: { ...form, title: 'Edited verification', allDay: false, start: '2026-11-24T09:00', end: '2026-11-24T10:00' } }))
    assert.equal(result.review.events.find(event => event.uid === uid)?.title, 'Edited verification')
    result = await publisher.publish('2026-11', command(result, { action: 'attach', eventUid: 'existing', event: undefined }))
    assert.equal(result.review.associations[0].eventUid, 'existing')
    let snapshot = await client.read()
    const existingResource = snapshot.resources!.find(resource => resource.href.endsWith('/existing.ics'))!
    assert.ok(existingResource.data.includes('X-EXTERNAL:keep me'))
    assert.ok(existingResource.data.includes('BEGIN:VALARM'))
    result = await publisher.publish('2026-11', command(result, { action: 'detach', event: undefined }))
    assert.equal(result.review.associations.length, 0)
    const retry = command(result, { strokeIds: ['two'] })
    loseResponse = true
    await assert.rejects(publisher.publish('2026-11', retry), /interrupted/)
    const putsBeforeRetry = eventPuts
    await createPublisher(client, path).publish('2026-11', retry)
    assert.equal(eventPuts, putsBeforeRetry)
    snapshot = await client.read()
    assert.equal(snapshot.resources!.find(resource => resource.href.endsWith('/ink.ics'))!.data, originalInk)
    assert.equal(readProvenance(snapshot.text).length, 1)
    assert.equal(readEvents(snapshot.text).length, 3)
    result = await load()
    const putsBeforeDrafts = eventPuts
    result = { ...result, review: await publisher.stage('2026-11', command(result, { event: { ...form, title: 'Month draft' } })) }
    const monthUid = result.review.associations.find(link => link.strokeId === 'one')!.eventUid
    result = { ...result, review: await publisher.stage('2026-11', command(result, { action: 'update', eventUid: monthUid, event: { ...form, title: 'Edited month draft' } })) }
    result = { ...result, review: await publisher.stage('2026-11', command(result, { action: 'update', eventUid: 'existing', strokeIds: [], event: { ...form, title: 'Month update to existing' } })) }
    assert.equal(eventPuts, putsBeforeDrafts)
    assert.equal(result.review.monthDraft?.eventCount, 2)
    const monthId = result.review.monthDraft!.requestId
    result = await createPublisher(client, path).publishMonth('2026-11', monthId)
    assert.equal(eventPuts, putsBeforeDrafts + 2)
    assert.equal(result.review.monthDraft, undefined)
    assert.equal(result.review.events.find(event => event.uid === monthUid)?.title, 'Edited month draft')
    await publisher.publishMonth('2026-11', monthId)
    assert.equal(eventPuts, putsBeforeDrafts + 2)
    snapshot = await client.read()
    assert.equal(snapshot.resources!.find(resource => resource.href.endsWith('/ink.ics'))!.data, originalInk)
  } finally {
    if (created) assert.equal((await fetch(url, { method: 'DELETE', headers })).status, 200)
    await rm(directory, { recursive: true, force: true })
  }
})
