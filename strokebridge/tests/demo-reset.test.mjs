import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { backupEvents, deleteEvents, resetPlan } from '../scripts/reset-demo-events.mjs'
import { serializeEvent, serializeProvenance } from '../server/events.ts'

const config = { url: 'https://calendar.example/demo/', username: 'demo', password: 'synthetic-only' }
const form = { title: 'Synthetic demo', allDay: true, start: '2026-11-26', end: '2026-11-26', timezone: 'America/New_York', description: '' }
const wrap = body => `BEGIN:VCALENDAR\r\nVERSION:2.0\r\n${body}END:VCALENDAR\r\n`
const uid = 'test@strokebridge'
const body = serializeEvent(uid, form, '20261126T000000Z').replace('END:VEVENT', serializeProvenance({ v: 1, calendarId: 'demo', pageUid: 'page', month: '2026-11', strokeIds: ['one'] }) + 'X-STROKEBRIDGE-COMMIT:synthetic\r\nEND:VEVENT')
const resource = { href: config.url + 'event.ics', etag: '"v1"', data: wrap(body) }
const journal = 'BEGIN:VJOURNAL\r\nUID:ink\r\nEND:VJOURNAL\r\n'

test('reset preview selects only StrokeBridge-created event-only resources', () => {
  const ordinary = wrap(serializeEvent('ordinary', form, '20261126T000000Z'))
  const resources = [resource,
    { ...resource, href: config.url + 'ink.ics', data: wrap(journal) },
    { ...resource, href: config.url + 'mixed.ics', data: wrap(body + journal) },
    { ...resource, href: config.url + 'ordinary.ics', data: ordinary },
    { ...resource, href: config.url + 'todo.ics', data: wrap(body + 'BEGIN:VTODO\r\nEND:VTODO\r\n') },
    { ...resource, href: config.url + 'multiple.ics', data: wrap(body + body) },
    { ...resource, href: config.url + 'unmarked.ics', data: wrap(serializeEvent(uid, form, '20261126T000000Z')) },
  ]
  const plan = resetPlan({ resources })
  assert.deepEqual(plan.events, [resource])
  assert.equal(plan.handwritingCount, 2)
  assert.equal(plan.otherEventCount, 5)
})

test('deletion prevalidates every target, uses If-Match and never follows redirects or retries failures', async () => {
  let calls = []
  const fetcher = async (url, options) => { calls.push({ url, options }); return new Response(null, { status: 204 }) }
  assert.equal(await deleteEvents(config, [resource], fetcher), 1)
  assert.equal(calls[0].options.method, 'DELETE')
  assert.equal(calls[0].options.headers['If-Match'], '"v1"')
  assert.equal(calls[0].options.redirect, 'manual')
  for (const invalid of [{ ...resource, href: 'https://other.example/event.ics' }, { ...resource, href: config.url },
    { ...resource, href: config.url + '../outside.ics' }, { ...resource, href: config.url + 'sub%2fevent.ics' },
    { ...resource, etag: 'W/"weak"' }, { ...resource, etag: null }, { ...resource, data: wrap(journal) }]) {
    calls = []
    await assert.rejects(deleteEvents(config, [resource, invalid], fetcher))
    assert.equal(calls.length, 0, 'validate the complete plan before deletion')
  }
  for (const status of [302, 401, 404, 412, 500]) {
    let attempts = 0
    await assert.rejects(deleteEvents(config, [resource, resource], async () => { attempts++; return new Response(null, { status }) }))
    assert.equal(attempts, 1)
  }
  let attempts = 0
  await assert.rejects(deleteEvents(config, [resource], async () => { attempts++; throw new Error('lost response') }))
  assert.equal(attempts, 1)
})

test('private backups contain the selected events and manifest, never the handwriting resource', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'strokebridge-reset-'))
  const path = join(directory, 'backup')
  try {
    await backupEvents(config, [resource], path)
    assert.deepEqual((await readdir(path)).sort(), ['1.ics', 'manifest.json'])
    assert.equal(await readFile(join(path, '1.ics'), 'utf8'), resource.data)
    assert.doesNotMatch(await readFile(join(path, 'manifest.json'), 'utf8'), /synthetic-only|VJOURNAL/)
    assert.equal((await stat(join(path, '1.ics'))).mode & 0o777, 0o600)
    await assert.rejects(backupEvents(config, [resource], path), /EEXIST/)
  } finally { await rm(directory, { recursive: true, force: true }) }
})
