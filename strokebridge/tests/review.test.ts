import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { loadMonth, monthApi } from '../server/api.ts'
import { commitReview, exportCalendar, strokeHash } from '../server/review.ts'
import { eventBlocks, foldLine, readEvents, readProvenance, serializeEvent, utcTime } from '../server/events.ts'
import { readPages } from '../server/ics.ts'
import { editMembership, eventForGroup, groupFromSelection, membershipChanged, parseRanges, reconcileGroups, reconcileMembershipEdit, reconcileProposals, regroup, reviewGroups } from '../src/review/groups.ts'
import { analyzePage } from '../src/analysis/grouping.ts'
import type { EventForm, ReviewCommand, ReviewState } from '../src/review/types.ts'
import type { MonthResponse } from '../src/analysis/types.ts'

const ink = (id: string, time = 1000) => ({ id, tool: 'pen', samples: [.2, .2, 2000, time, .21, .22, 2100, time + 100] })
const event = 'BEGIN:VEVENT\r\nUID:existing\r\nDTSTAMP:20260101T000000Z\r\nDTSTART;VALUE=DATE:20261110\r\nDTEND;VALUE=DATE:20261111\r\nSUMMARY:Existing meeting\r\nX-EXTERNAL:keep me\r\nBEGIN:VALARM\r\nACTION:DISPLAY\r\nDESCRIPTION:Unchanged alarm\r\nEND:VALARM\r\nEND:VEVENT\r\n'
function calendar(strokes: unknown[] = [ink('one'), ink('two', 1200), ink('three', 1400)]) {
  const attachment = foldLine('ATTACH;FMTTYPE=application/json;ENCODING=BASE64;VALUE=BINARY:' + Buffer.from(JSON.stringify(strokes)).toString('base64'))
  return `BEGIN:VCALENDAR\r\nVERSION:2.0\r\nX-BOOX-CALENDAR-ID:test-calendar\r\n${event}BEGIN:VJOURNAL\r\nUID:test-page\r\nX-BOOX-LANDSCAPE-MONTH:2026-11\r\n${attachment}\r\nEND:VJOURNAL\r\nEND:VCALENDAR\r\n`
}
const form: EventForm = { title: 'Trip 日 🖊, with friends', allDay: true, start: '2026-11-24', end: '2026-12-01', timezone: 'America/New_York', description: 'Line one\nLine two; details\\ink' }
test('time tuning preserves manual groups, draft event links and published memberships without duplicate IDs', async () => {
  const f = await setup()
  try {
    await f.save(await f.load())
    let data = await f.load()
    const grouped = groupFromSelection(reviewGroups(data), [1], data, 'proposal-500-group-1')
    const manual = grouped.find(group => group.id === 'proposal-500-group-1')!, confirmed = grouped.find(group => group.eventUid)!
    const updated = { ...data, analysis: analyzePage(data.page, { temporalGapMs: 500 }) }
    const next = reconcileProposals(grouped, updated)
    assert.strictEqual(next.find(group => group.id === manual.id), manual)
    assert.strictEqual(next.find(group => group.id === confirmed.id), confirmed)
    assert.equal(new Set(next.map(group => group.id)).size, next.length)
    assert.deepEqual(next.flatMap(group => group.sourceIndices).sort(), [0, 1, 2])
    const eventUid = confirmed.eventUid!
    data = { ...data, review: { ...data.review, events: data.review.events.map(event => event.uid === eventUid ? { ...event, draft: true } : event) } }
    const staged = reviewGroups(data), draft = staged.find(group => group.eventUid === eventUid)!
    assert.equal(draft.status, 'draft')
    const regenerated = reconcileProposals(staged, { ...data, analysis: analyzePage(data.page, { temporalGapMs: 8000 }) })
    assert.strictEqual(regenerated.find(group => group.eventUid === eventUid), draft)
    assert.deepEqual(regenerated.flatMap(group => group.sourceIndices).sort(), [0, 1, 2])
  } finally { await f.cleanup() }
})
async function setup(source = calendar()) {
  const dir = await mkdtemp(join(tmpdir(), 'stroke-review-')), path = join(dir, 'source.ics'), store = join(dir, '.data', 'review.json')
  await writeFile(path, source)
  const load = async () => (await loadMonth(path, '2026-11', store))!
  const save = async (data: MonthResponse, values: Partial<ReviewCommand> = {}) => {
    const source = await readFile(path, 'utf8')
    const command: ReviewCommand = { requestId: randomUUID(), revision: data.review.revision, sourceSha256: data.sourceSha256, strokeIds: ['one'], action: 'create', event: form, ...values }
    return commitReview(store, path, source, (await load()).sourceSha256, data.page, readPages(source), command)
  }
  const exportIcs = async () => { const source = await readFile(path, 'utf8'); return exportCalendar(store, source, readPages(source)) }
  return { dir, path, store, load, save, exportIcs, cleanup: () => rm(dir, { recursive: true, force: true }) }
}

test('confirm, reload, add new strokes, append to existing event, partially reassign and detach', async () => {
  const f = await setup()
  try {
    const initial = await f.load()
    const initialBytes = await readFile(f.path)
    const first = await f.save(initial, { strokeIds: ['one', 'three'] })
    const uid = first.associations[0].eventUid
    let loaded = await f.load()
    assert.equal(loaded.review.events.filter(e => e.origin === 'local').length, 1)
    assert.deepEqual(loaded.review.associations.map(a => a.strokeId), ['one', 'three'])
    assert.ok(loaded.review.associations.every(a => a.status === 'present'))
    assert.deepEqual(reviewGroups(loaded).find(g => g.status === 'confirmed')?.suggestion.dates, ['2026-11-24', '2026-11-25', '2026-11-26', '2026-11-27', '2026-11-28', '2026-11-29', '2026-11-30', '2026-12-01'])
    // No stroke samples or source copies are persisted.
    const stored = await readFile(f.store, 'utf8')
    assert.doesNotMatch(stored, /"samples"|"points"|ATTACH|BEGIN:VCALENDAR/)
    assert.deepEqual(await readFile(f.path), initialBytes)

    // Reordering source indices doesn't change stable membership. A later note
    // remains proposed even if geometry would put it in the original group.
    await writeFile(f.path, calendar([ink('three', 1400), ink('one'), ink('two', 1200), ink('new-note', 90000)]))
    loaded = await f.load()
    const groups = reviewGroups(loaded)
    assert.deepEqual(groups.find(g => g.status === 'confirmed')?.sourceIndices, [0, 1])
    assert.ok(groups.some(g => g.status === 'proposed' && g.sourceIndices.includes(3)))
    assert.ok(loaded.review.associations.every(a => a.status === 'present'))
    await f.save(loaded, { action: 'attach', eventUid: uid, strokeIds: ['new-note'] })
    loaded = await f.load()
    assert.equal(loaded.review.associations.filter(a => a.eventUid === uid).length, 3)
    assert.equal(loaded.review.events.filter(e => e.origin === 'local').length, 1)
    await f.save(loaded, { action: 'attach', eventUid: 'existing', strokeIds: ['one', 'new-note'] })
    loaded = await f.load()
    assert.deepEqual(loaded.review.associations.filter(a => a.eventUid === uid).map(a => a.strokeId), ['three'])
    assert.deepEqual(loaded.review.associations.filter(a => a.eventUid === 'existing').map(a => a.strokeId), ['one', 'new-note'])
    await f.save(loaded, { action: 'detach', strokeIds: ['one'] })
    loaded = await f.load()
    assert.equal(loaded.review.associations.some(a => a.strokeId === 'one'), false)
    assert.equal(loaded.review.events.filter(e => e.uid === 'existing').length, 1)
    assert.ok(reviewGroups(loaded).some(g => g.status === 'proposed' && g.sourceIndices.includes(1)))
  } finally { await f.cleanup() }
})

test('idempotent lost-response retry and optimistic revisions prevent duplicate events and stale reassignment', async () => {
  const f = await setup()
  try {
    const initial = await f.load(), requestId = randomUUID()
    const first = await f.save(initial, { requestId })
    const retried = await f.save(initial, { requestId })
    assert.deepEqual(retried, first)
    assert.equal(retried.events.filter(e => e.origin === 'local').length, 1)
    await assert.rejects(f.save(initial, { action: 'attach', eventUid: 'existing' }), /another tab/)
    await assert.rejects(f.save(initial, { requestId, strokeIds: ['two'] }), /request ID/)
    await assert.rejects(f.save(await f.load()), /already belongs/)
    const fresh = await f.load()
    const attempts = await Promise.allSettled([f.save(fresh, { action: 'attach', eventUid: 'existing' }), f.save(fresh, { action: 'attach', eventUid: 'existing' })])
    assert.equal(attempts.filter(a => a.status === 'fulfilled').length, 1)
  } finally { await f.cleanup() }
})

test('source revisions, ambiguous IDs and missing identities cannot silently relink ink', async () => {
  const f = await setup()
  try {
    const initial = await f.load()
    await writeFile(f.path, calendar([ink('one'), ink('one'), ink('two')]))
    await assert.rejects(f.save(initial), /Source ICS changed/)
    await assert.rejects(f.save(await f.load()), /exist uniquely/)
    await writeFile(f.path, calendar([ink('one')]).replace('UID:test-page\r\n', ''))
    assert.equal((await f.load()).review.identityReady, false)
    await assert.rejects(f.save(await f.load()), /identities/)
    await writeFile(f.path, calendar([{ ...ink('one'), tool: 'eraser' }]))
    await assert.rejects(f.save(await f.load()), /exist uniquely/)
  } finally { await f.cleanup() }
})

test('missing, changed and duplicate source strokes retain confirmed links for human review', async () => {
  const f = await setup()
  try {
    await f.save(await f.load(), { strokeIds: ['one', 'two', 'three'] })
    const changed = ink('two'); changed.samples[0] = .8
    await writeFile(f.path, calendar([changed, ink('three'), ink('three')]))
    const loaded = await f.load()
    assert.deepEqual(loaded.review.associations.map(a => a.status), ['missing', 'changed', 'ambiguous'])
    assert.equal(loaded.review.events.filter(e => e.origin === 'local').length, 1)
    assert.equal(readProvenance(await f.exportIcs()).length, 0)
    await f.save(loaded, { action: 'detach', strokeIds: ['one', 'three'] })
    const remaining = await f.load()
    assert.equal(remaining.review.associations.length, 1)
    await f.save(remaining, { action: 'attach', eventUid: remaining.review.associations[0].eventUid, strokeIds: ['two'] })
    assert.equal((await f.load()).review.associations[0].status, 'present')
  } finally { await f.cleanup() }
})

test('export preserves folded handwriting bytes and existing event details, publishes UIDs once, restores provenance on reopen', async () => {
  const f = await setup()
  try {
    const original = await readFile(f.path, 'utf8')
    const journal = original.slice(original.indexOf('BEGIN:VJOURNAL'), original.indexOf('END:VJOURNAL') + 'END:VJOURNAL\r\n'.length)
    const first = await f.save(await f.load(), { strokeIds: ['one', 'three'] })
    await f.save(await f.load(), { action: 'attach', eventUid: 'existing', strokeIds: ['two'] })
    const exported = await f.exportIcs()
    assert.ok(exported.includes(journal))
    assert.deepEqual(await readFile(f.path, 'utf8'), original)
    assert.equal(readEvents(exported).length, 2)
    assert.equal(new Set(readEvents(exported).map(e => e.uid)).size, 2)
    assert.ok(exported.includes('SUMMARY:Trip 日 🖊\\, with friends'))
    assert.ok(exported.includes('DTEND;VALUE=DATE:20261202'))
    const patchedExisting = eventBlocks(exported)[0].raw.replace(/X-STROKEBRIDGE-SOURCE;VALUE=TEXT:[^]*?(?=END:VEVENT)/, '')
    assert.equal(patchedExisting, event)
    assert.deepEqual(readProvenance(exported).map(m => m.source.strokeIds), [['two'], ['one', 'three']])
    for (const line of exported.split('\r\n')) assert.ok(Buffer.byteLength(line) <= 75)
    assert.deepEqual(readPages(exported), readPages(original))
    // Exported source plus a fresh sidecar recovers associations from provenance.
    await writeFile(f.path, exported)
    const restored = await loadMonth(f.path, '2026-11', join(f.dir, 'fresh.json'))
    assert.equal(restored?.review.associations.length, 3)
    assert.equal(restored?.review.associations.find(a => a.strokeId === 'one')?.eventUid, first.associations[0].eventUid)
    assert.equal(readEvents(await f.exportIcs()).length, 2)
    // Detaching the final source links removes its marker, retains event/ink.
    await f.save(await f.load(), { action: 'detach', strokeIds: ['two'] })
    const detached = await f.exportIcs()
    assert.equal(readProvenance(detached).some(m => m.eventUid === 'existing'), false)
    assert.equal(readEvents(detached).length, 2)
    assert.ok(detached.includes(journal))
  } finally { await f.cleanup() }
})

test('timed events resolve IANA timezone, reject DST gaps/ambiguity and invalid dates; UTF-8 folding preserves text', () => {
  assert.equal(utcTime('2026-11-24T09:00', 'America/New_York'), '20261124T140000Z')
  assert.equal(utcTime('2026-07-24T09:00', 'America/New_York'), '20260724T130000Z')
  assert.throws(() => utcTime('2026-03-08T02:30', 'America/New_York'), /daylight saving/)
  assert.throws(() => utcTime('2026-11-01T01:30', 'America/New_York'), /daylight saving/)
  assert.throws(() => utcTime('2026-02-30T09:00', 'UTC'), /valid date/)
  const serialized = serializeEvent('uid', { ...form, allDay: false, start: '2026-11-24T09:00', end: '2026-11-24T10:00', title: '日🖊'.repeat(60) }, '20260101T000000Z')
  assert.ok(serialized.includes('DTSTART:20261124T140000Z'))
  assert.ok(serialized.includes('DTEND:20261124T150000Z'))
  assert.equal(readEvents('BEGIN:VCALENDAR\r\n' + serialized + 'END:VCALENDAR\r\n')[0].title, '日🖊'.repeat(60))
})

test('recurrence/duplicate event UIDs are unavailable for attachment and corrupt metadata is not overwritten', async () => {
  const source = calendar().replace('SUMMARY:Existing meeting', 'RRULE:FREQ=WEEKLY\r\nSUMMARY:Existing meeting')
  const f = await setup(source)
  try {
    const loaded = await f.load()
    assert.equal(loaded.review.events[0].attachable, false)
    await assert.rejects(f.save(loaded, { action: 'attach', eventUid: 'existing' }), /nonrecurring event/)
    await writeFile(f.path, calendar().replace('END:VCALENDAR', event + 'END:VCALENDAR'))
    assert.ok((await f.load()).review.events.every(e => !e.attachable))
    await writeFile(f.path, calendar())
    await f.save(await f.load())
    const validStore = JSON.parse(await readFile(f.store, 'utf8'))
    const damaged = JSON.stringify({ ...validStore, associations: [...validStore.associations, ...validStore.associations] })
    await writeFile(f.store, damaged)
    await assert.rejects(f.load(), /damaged review store/)
    const cleanPage = readPages(await readFile(f.path, 'utf8'))[0]
    const bytes = await readFile(f.path, 'utf8')
    await assert.rejects(commitReview(f.store, f.path, bytes, loaded.sourceSha256, cleanPage, [cleanPage], { requestId: randomUUID(), revision: 1, sourceSha256: loaded.sourceSha256, action: 'detach', strokeIds: ['one'] }), /damaged review store/)
    assert.equal(await readFile(f.store, 'utf8'), damaged)
  } finally { await f.cleanup() }
})

test('nonconsecutive split/merge is a draft partition; confirmation and detachment reconcile without duplicate groups', async () => {
  const f = await setup()
  try {
    const data = await f.load()
    let groups = reviewGroups(data)
    assert.deepEqual(parseRanges('1, 3', data.analysis.order), [0, 2])
    assert.throws(() => parseRanges('0-100', data.analysis.order))
    groups = regroup(groups, [0, 2], data, 'split')
    assert.deepEqual(groups.find(g => g.id === 'split')?.sourceIndices, [0, 2])
    assert.deepEqual(groups.find(g => g.id !== 'split')?.sourceIndices, [1])
    const merged = regroup(groups, [1], data, 'ignored', 'split')
    assert.deepEqual(merged[0].sourceIndices, [0, 1, 2])
    const review = await f.save(data, { strokeIds: ['one'] })
    const updated = { ...data, review }
    groups = reconcileGroups(groups, updated, ['one'])
    assert.equal(new Set(groups.flatMap(g => g.sourceIndices)).size, 3)
    assert.deepEqual(groups.find(g => g.id === 'split')?.sourceIndices, [2])
    assert.throws(() => regroup(groups, [0], updated, 'bad'), /Detach or reassign/)
    const detached = await f.save(await f.load(), { action: 'detach', strokeIds: ['one'] })
    groups = reconcileGroups(groups, { ...data, review: detached }, ['one'])
    assert.equal(new Set(groups.map(g => g.id)).size, groups.length)
    assert.deepEqual(groups.flatMap(g => g.sourceIndices).sort(), [0, 1, 2])
    assert.equal(groups.flatMap(g => g.sourceIndices).length, 3)
  } finally { await f.cleanup() }
})

test('local HTTP review endpoint commits, reloads and exports; rejects cross-origin writes and arbitrary paths', async () => {
  const f = await setup()
  const handler = monthApi(f.path, f.store)
  const server = createServer((req, res) => { void handler(req, res, () => { res.statusCode = 404; res.end() }) })
  try {
    server.listen(0, '127.0.0.1'); await once(server, 'listening')
    const address = server.address(); assert.ok(address && typeof address === 'object')
    const base = `http://127.0.0.1:${address.port}`
    const initial = await (await fetch(`${base}/api/month?d=2026-11`)).json() as MonthResponse
    const command: ReviewCommand = { requestId: randomUUID(), revision: initial.review.revision, sourceSha256: initial.sourceSha256, strokeIds: ['one', 'three'], action: 'create', event: form }
    const post = (body = command, headers: Record<string, string> = {}) => fetch(`${base}/api/review?d=2026-11`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) })
    assert.equal((await post(command, { Origin: 'https://elsewhere.invalid' })).status, 403)
    assert.equal((await post(command, { 'Content-Type': 'text/plain' })).status, 415)
    assert.equal((await post()).status, 200)
    assert.equal((await post()).status, 200)
    const saved = await (await fetch(`${base}/api/month?d=2026-11`)).json() as MonthResponse
    assert.equal(saved.review.associations.length, 2)
    assert.equal((await post({ ...command, requestId: randomUUID() })).status, 409)
    assert.equal((await fetch(`${base}/api/review?d=2026-11&path=/etc/passwd`, { method: 'POST' })).status, 400)
    const download = await fetch(`${base}/api/export`)
    assert.equal(download.headers.get('content-type'), 'text/calendar; charset=utf-8')
    assert.equal(readEvents(await download.text()).length, 2)
    assert.equal((await fetch(`${base}/api/export?path=/etc/passwd`)).status, 400)
    assert.equal((await fetch(`${base}/api/review?d=2026-11`)).status, 405)
    assert.equal(saved.review.associations[0].strokeHash, strokeHash(saved.page.strokes[0]))
    const body = await (await post({ ...command, requestId: randomUUID(), revision: saved.review.revision, action: 'attach', eventUid: 'existing' })).json() as ReviewState
    assert.equal(body.associations.filter(a => a.eventUid === 'existing').length, 2)
  } finally {
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
    await f.cleanup()
  }
})


test('visual Add/Remove edits one group, retains a partition, and can be undone without altering the source', async () => {
  const f = await setup()
  try {
    const data = await f.load(), before = JSON.stringify(data.page)
    const original = reviewGroups(data), active = original[0]
    const removed = editMembership(original, active.id, [0, 2], 'remove', data)
    assert.deepEqual(removed.find(g => g.id === active.id)?.sourceIndices, [1])
    const loose = removed.find(g => g.loose)!
    assert.deepEqual(loose.sourceIndices, [0, 2])
    const added = editMembership(removed, active.id, [2], 'add', data)
    assert.deepEqual(added.find(g => g.id === active.id)?.sourceIndices.sort(), [1, 2])
    assert.deepEqual(added.find(g => g.loose)?.sourceIndices, [0])
    assert.equal(added.flatMap(g => g.sourceIndices).length, 3)
    assert.equal(new Set(added.flatMap(g => g.sourceIndices)).size, 3)
    assert.deepEqual(original[0].sourceIndices, [0, 1, 2]) // Undo restores this immutable snapshot.
    assert.equal(editMembership(added, active.id, [2], 'add', data), added)
    assert.equal(JSON.stringify(data.page), before)
  } finally { await f.cleanup() }
})

test('confirmed membership replacement atomically adds/removes/reassigns and safely permits an empty group', async () => {
  const f = await setup()
  try {
    await f.save(await f.load(), { strokeIds: ['one', 'two'] })
    let data = await f.load()
    const uid = data.review.associations[0].eventUid
    await f.save(data, { action: 'attach', eventUid: 'existing', strokeIds: ['three'] })
    data = await f.load()
    let groups = reviewGroups(data), active = groups.find(g => g.eventUid === uid)!
    groups = editMembership(groups, active.id, [0], 'remove', data)
    groups = editMembership(groups, active.id, [2], 'add', data)
    active = groups.find(g => g.id === active.id)!
    assert.ok(membershipChanged(active, data))
    const requestId = randomUUID()
    const saved = await f.save(data, { action: 'replace', eventUid: uid, strokeIds: ['two', 'three'], requestId })
    assert.deepEqual(await f.save(data, { action: 'replace', eventUid: uid, strokeIds: ['two', 'three'], requestId }), saved)
    assert.deepEqual(saved.associations.map(a => a.strokeId).sort(), ['three', 'two'])
    assert.ok(saved.associations.every(a => a.eventUid === uid))
    const reconciled = reconcileMembershipEdit(groups, { ...data, review: saved }, ['one', 'two', 'three'])
    assert.equal(new Set(reconciled.flatMap(g => g.sourceIndices)).size, 3)
    assert.equal(reconciled.flatMap(g => g.sourceIndices).length, 3)
    assert.equal(membershipChanged(reconciled.find(g => g.eventUid === uid)!, { ...data, review: saved }), false)
    await f.save(await f.load(), { action: 'replace', eventUid: uid, strokeIds: [] })
    data = await f.load()
    assert.equal(data.review.associations.length, 0)
    assert.equal(data.review.events.filter(e => e.origin === 'local').length, 1)
    assert.equal(readProvenance(await f.exportIcs()).length, 0)
  } finally { await f.cleanup() }
})

test('visual saves preserve other draft edits and explicit moves into a new event remain idempotent', async () => {
  const f = await setup()
  try {
    await f.save(await f.load(), { strokeIds: ['one', 'two'] })
    const data = await f.load(), uid = data.review.associations[0].eventUid
    let groups = reviewGroups(data)
    const confirmed = groups.find(g => g.eventUid === uid)!
    groups = editMembership(groups, confirmed.id, [0], 'remove', data)
    await assert.rejects(f.save(data, { strokeIds: ['two'] }), /already belongs/)
    await assert.rejects(f.save(data, { strokeIds: ['two'], reassignFrom: [{ strokeId: 'two', eventUid: 'wrong-event' }] }), /already belongs/)
    const requestId = randomUUID(), command = { strokeIds: ['two'], requestId, reassignFrom: [{ strokeId: 'two', eventUid: uid }] }
    const saved = await f.save(data, command)
    assert.deepEqual(await f.save(data, command), saved)
    const next = reconcileMembershipEdit(groups, { ...data, review: saved }, ['two'])
    assert.equal(next.find(g => g.eventUid === uid)?.sourceIndices.length, 0)
    assert.ok(membershipChanged(next.find(g => g.eventUid === uid)!, { ...data, review: saved }))
    assert.equal(next.flatMap(g => g.sourceIndices).length, 3)
    assert.deepEqual(saved.associations.filter(a => a.eventUid === uid).map(a => a.strokeId), ['one'])
    assert.equal(saved.events.filter(e => e.origin === 'local').length, 2)
  } finally { await f.cleanup() }
})


test('saving a removal keeps detached handwriting in its other unconfirmed draft group', async () => {
  const f = await setup()
  try {
    await f.save(await f.load(), { strokeIds: ['one', 'two'] })
    const data = await f.load(), uid = data.review.associations[0].eventUid
    let groups = reviewGroups(data), active = groups.find(g => g.eventUid === uid)!
    groups = editMembership(groups, active.id, [0], 'remove', data)
    const loose = groups.find(g => g.loose)!
    const saved = await f.save(data, { action: 'replace', eventUid: uid, strokeIds: ['two'] })
    const next = reconcileMembershipEdit(groups, { ...data, review: saved }, ['one', 'two'])
    assert.deepEqual(next.find(g => g.id === loose.id)?.sourceIndices, [0])
    assert.equal(next.flatMap(g => g.sourceIndices).length, 3)
  } finally { await f.cleanup() }
})


test('toolbar groups the highlighted selection, preserving dates and source membership until confirmation', async () => {
  const f = await setup()
  try {
    const data = await f.load(), groups = reviewGroups(data), original = structuredClone(groups)
    const selected = groups[0]
    const next = groupFromSelection(groups, selected.sourceIndices, data, 'from-selection')
    assert.deepEqual(next.find(g => g.id === 'from-selection')?.sourceIndices, selected.sourceIndices)
    assert.deepEqual(next.find(g => g.id === 'from-selection')?.suggestion, selected.suggestion)
    assert.equal(next.some(g => !g.sourceIndices.length && g.status !== 'confirmed'), false)
    assert.deepEqual(groups, original)
    assert.equal((await f.load()).review.associations.length, 0)
    const saved = await f.save(data, { strokeIds: ['one', 'two'] })
    const confirmedData = { ...data, review: saved }
    const fresh = groupFromSelection(reviewGroups(confirmedData), [0], confirmedData, 'subset')
    assert.equal(eventForGroup(fresh.find(g => g.id === 'subset')!, confirmedData)?.uid, saved.associations[0].eventUid)
  } finally { await f.cleanup() }
})

test('editing a local event keeps its UID, updates details and dates, and saves membership idempotently', async () => {
  const f = await setup()
  try {
    await f.save(await f.load(), { strokeIds: ['one', 'two'] })
    const data = await f.load(), uid = data.review.associations[0].eventUid, requestId = randomUUID()
    const details = { ...form, title: 'Corrected trip', start: '2026-11-26', end: '2026-11-28' }
    const command = { action: 'update' as const, eventUid: uid, strokeIds: ['two', 'three'], event: details, requestId }
    const saved = await f.save(data, command)
    assert.deepEqual(await f.save(data, command), saved)
    assert.equal(saved.events.filter(e => e.origin === 'local').length, 1)
    assert.equal(saved.events.find(e => e.uid === uid)?.title, details.title)
    assert.deepEqual(saved.events.find(e => e.uid === uid)?.details, details)
    assert.deepEqual(saved.associations.map(a => a.strokeId).sort(), ['three', 'two'])
    const exported = readEvents(await f.exportIcs())
    assert.equal(exported.filter(e => e.uid === uid).length, 1)
    assert.equal(exported.find(e => e.uid === uid)?.end, '20261129')
    assert.equal((await f.load()).review.events.find(e => e.uid === uid)?.title, details.title)
  } finally { await f.cleanup() }
})

test('editing an attached source event preserves its UID, alarms, unknown fields and original handwriting', async () => {
  const f = await setup()
  try {
    const original = await readFile(f.path, 'utf8')
    await f.save(await f.load(), { action: 'attach', eventUid: 'existing', strokeIds: ['one', 'two'] })
    const data = await f.load()
    assert.equal(data.review.events.find(e => e.uid === 'existing')?.details?.start, '2026-11-10')
    const details = { ...form, title: 'Revised existing meeting', start: '2026-11-10', end: '2026-11-10', description: 'Event details, not the alarm' }
    await f.save(data, { action: 'update', eventUid: 'existing', strokeIds: ['one'], event: details })
    const exported = await f.exportIcs()
    assert.equal(readEvents(exported).length, 1)
    assert.equal(readEvents(exported)[0].uid, 'existing')
    assert.equal(readEvents(exported)[0].title, details.title)
    assert.ok(exported.includes('X-EXTERNAL:keep me'))
    assert.ok(exported.includes('DESCRIPTION:Unchanged alarm'))
    assert.ok(exported.includes('SEQUENCE:1'))
    assert.deepEqual(readPages(exported), readPages(original))
    assert.equal(await readFile(f.path, 'utf8'), original)
    assert.equal((await f.load()).review.events[0].title, details.title)
    await writeFile(f.path, exported)
    assert.equal(await f.exportIcs(), exported) // No sequence churn after reimport.
    assert.equal((await f.load()).review.events[0].title, details.title)
    await writeFile(f.path, exported.replace('SUMMARY:Revised existing meeting', 'SUMMARY:Changed externally'))
    assert.equal((await f.load()).review.events[0].editConflict, true)
    assert.equal((await f.load()).review.events[0].title, 'Changed externally')
    await assert.rejects(f.exportIcs(), /source event changed/)
  } finally { await f.cleanup() }
})

test('a selection already linked to an event edits that event and preserves its other handwriting', async () => {
  const f = await setup()
  try {
    await f.save(await f.load(), { strokeIds: ['one', 'two'] })
    const data = await f.load(), uid = data.review.associations[0].eventUid
    const groups = groupFromSelection(reviewGroups(data), [0], data, 'subset')
    assert.equal(eventForGroup(groups.find(g => g.id === 'subset')!, data)?.uid, uid)
    const saved = await f.save(data, { action: 'update', eventUid: uid, strokeIds: ['one', 'three'], preserveOtherStrokes: true, event: { ...form, title: 'Same event' } })
    assert.deepEqual(saved.associations.map(a => a.strokeId).sort(), ['one', 'three', 'two'])
    assert.equal(saved.events.filter(e => e.origin === 'local').length, 1)
  } finally { await f.cleanup() }
})


test('editing an imported timed event reads its IANA wall times and exports the same instants in UTC', async () => {
  const source = calendar().replace('DTSTART;VALUE=DATE:20261110', 'DTSTART;TZID=America/New_York:20261110T120000').replace('DTEND;VALUE=DATE:20261111', 'DTEND;TZID=America/New_York:20261110T130000')
  const f = await setup(source)
  try {
    await f.save(await f.load(), { action: 'attach', eventUid: 'existing', strokeIds: ['one'] })
    const data = await f.load(), details = data.review.events[0].details!
    assert.equal(details.start, '2026-11-10T12:00')
    assert.equal(details.end, '2026-11-10T13:00')
    assert.equal(details.timezone, 'America/New_York')
    await f.save(data, { action: 'update', eventUid: 'existing', strokeIds: ['one'], event: { ...details, title: 'Edited timed meeting' } })
    const exported = await f.exportIcs()
    assert.ok(exported.includes('DTSTART:20261110T170000Z'))
    assert.ok(exported.includes('DTEND:20261110T180000Z'))
    assert.ok(exported.includes('DESCRIPTION:Unchanged alarm'))
    assert.equal(readEvents(exported).length, 1)
    assert.equal(await readFile(f.path, 'utf8'), source)
  } finally { await f.cleanup() }
})
