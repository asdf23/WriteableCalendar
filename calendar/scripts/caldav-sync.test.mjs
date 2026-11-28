import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import ts from 'typescript';
import ICAL from 'ical.js';

const esm = source => 'data:text/javascript;base64,' + Buffer.from(ts.transpileModule(source, {
  compilerOptions: { target: ts.ScriptTarget.ES2023, module: ts.ModuleKind.ESNext },
}).outputText).toString('base64');
const requestUrl = esm(await readFile(new URL('../caldav-request.ts', import.meta.url), 'utf8'));
const inkUrl = esm((await readFile(new URL('../boox-ink.ts', import.meta.url), 'utf8'))
  .replace("from 'ical.js'", `from '${import.meta.resolve('ical.js')}'`));
const syncUrl = esm((await readFile(new URL('../caldav.ts', import.meta.url), 'utf8'))
  .replace("from '@xmldom/xmldom'", `from '${import.meta.resolve('@xmldom/xmldom')}'`)
  .replace("from 'ical.js'", `from '${import.meta.resolve('ical.js')}'`)
  .replace("from './boox-ink'", `from '${inkUrl}'`)
  .replace("from './caldav-request'", `from '${requestUrl}'`));
const { createCalDavRequest } = await import(requestUrl);
const { syncCalDav } = await import(syncUrl);
const { readInk, writeInkJournal, writeCalendar } = await import(inkUrl);
const url = 'https://calendar.example/user/calendar/';
const connection = { url, username: 'test-user', password: 'test-password', id: 'test-calendar' };
const flush = () => new Promise(resolve => setImmediate(resolve));
const xmlResponse = xml => new Response(xml, { status: 207 });

test('wake-up retries a temporary failure before continuing', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const calls = [], retries = [];
  const request = createCalDavRequest(async (target, init) => {
    calls.push(init);
    return new Response('', { status: calls.length === 1 ? 503 : 200 });
  }, 'Basic test', () => retries.push(true));
  const pending = request(url, 'OPTIONS');
  await flush();
  assert.equal(calls.length, 1);
  assert.equal(retries.length, 1);
  t.mock.timers.tick(2000);
  await pending;
  assert.equal(calls.length, 2);
  assert.equal(calls[0].body, undefined);
  assert.equal(calls[0].headers.Authorization, 'Basic test');
  assert.equal(calls[0].redirect, 'error');
});

test('wake-up stops after three timed attempts', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let calls = 0;
  const request = createCalDavRequest(async (_, init) => {
    calls++;
    return new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true }));
  }, 'Basic test');
  const pending = assert.rejects(request(url, 'OPTIONS'), /did not wake in time/);
  for (let attempt = 0; attempt < 3; attempt++) {
    t.mock.timers.tick(45_000);
    await flush();
    if (attempt < 2) { t.mock.timers.tick(2000); await flush(); }
  }
  await pending;
  assert.equal(calls, 3);
});

test('authentication and wrong-collection errors stop immediately; OPTIONS 405 still means awake', async () => {
  for (const [method, status, message] of [
    ['OPTIONS', 401, /denied access/], ['OPTIONS', 403, /denied access/],
    ['PROPFIND', 404, /Edit URL/], ['PROPFIND', 405, /Edit URL/], ['PUT', 412, /server changed/],
  ]) {
    let calls = 0;
    const request = createCalDavRequest(async () => { calls++; return new Response('', { status }); }, 'Basic test');
    await assert.rejects(request(url, method), message);
    assert.equal(calls, 1);
  }
  assert.equal(await createCalDavRequest(async () => new Response('', { status: 405 }), 'Basic test')(url, 'OPTIONS'), '');
});

test('a slow response body remains readable past the old 30-second limit', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let signal;
  const request = createCalDavRequest(async (_, init) => {
    signal = init.signal;
    return { ok: true, status: 207, text: () => new Promise(resolve => setTimeout(() => resolve('calendar XML'), 60_000)) };
  }, 'Basic test');
  const pending = request(url, 'REPORT');
  await flush();
  t.mock.timers.tick(60_000);
  assert.equal(await pending, 'calendar XML');
  assert.equal(signal.aborted, false);
  t.mock.timers.tick(300_000);
  assert.equal(signal.aborted, false, 'completed request must clear its deadline');
});

test('reads retry on network failure and stop after two full transfer deadlines', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let calls = 0;
  const request = createCalDavRequest(async (_, init) => {
    calls++;
    if (calls === 1) throw new TypeError('network unavailable');
    return new Response('ok');
  }, 'Basic test');
  const first = request(url, 'REPORT');
  await flush(); t.mock.timers.tick(2000);
  assert.equal(await first, 'ok');
  assert.equal(calls, 2);
  calls = 0;
  const stalled = createCalDavRequest(async (_, init) => {
    calls++;
    return new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true }));
  }, 'Basic test');
  const pending = assert.rejects(stalled(url, 'REPORT'), /Downloading.*too long/);
  t.mock.timers.tick(120_000); await flush();
  t.mock.timers.tick(2000); await flush();
  t.mock.timers.tick(120_000); await pending;
  assert.equal(calls, 2);
});

test('the observed 199-second upload can finish, and a five-minute upload timeout is never blindly retried', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let calls = 0, signal;
  const request = createCalDavRequest(async (_, init) => {
    calls++; signal = init.signal;
    return new Promise(resolve => setTimeout(() => resolve(new Response(null, { status: 204 })), 199_557));
  }, 'Basic test');
  const pending = request(url, 'PUT', {}, 'calendar');
  t.mock.timers.tick(199_557);
  await pending;
  assert.equal(signal.aborted, false);
  assert.equal(calls, 1);
  calls = 0;
  const stalled = createCalDavRequest(async (_, init) => {
    calls++;
    return new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true }));
  }, 'Basic test');
  const failed = assert.rejects(stalled(url, 'PUT', {}, 'calendar'), /Upload confirmation.*Retry sync/);
  t.mock.timers.tick(300_000); await failed;
  assert.equal(calls, 1);
});

const escapeXml = value => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
const stroke = id => ({ id, tool: 'pen', samples: [0.1, 0.2, 500, 1234] });
const november = { month: '2026-11', strokes: [stroke('existing')] };
const localInk = [
  { month: '2026-11', strokes: [stroke('existing'), stroke('new-november')] },
  { month: '2026-12', strokes: [stroke('new-december')] },
];
function server({ loseFirstConfirmation = false, conflicting = false } = {}) {
  const requests = [];
  const resource = page => {
    const calendar = new ICAL.Component('vcalendar');
    calendar.addPropertyWithValue('version', '2.0');
    calendar.addSubcomponent(writeInkJournal(page, `ink-${page.month}`));
    return calendar.toString();
  };
  const resources = new Map([[`${url}november.ics`, resource(november)]]);
  let lost = false;
  const event = 'BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:event\r\nDTSTART;VALUE=DATE:20261124\r\nSUMMARY:Test event\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n';
  const item = (href, data) => `<d:response><d:href>${escapeXml(href)}</d:href><d:propstat><d:prop><d:getetag>"version-1"</d:getetag><c:calendar-data>${escapeXml(data)}</c:calendar-data></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`;
  const fetch = async (target, init) => {
    requests.push({ target, ...init });
    switch (init.method) {
      case 'OPTIONS': return new Response(null, { status: 200 });
      case 'PROPFIND': return xmlResponse('<d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:response><d:propstat><d:prop><d:resourcetype><c:calendar/></d:resourcetype><d:displayname>Test calendar</d:displayname></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>');
      case 'REPORT': return xmlResponse(`<d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">${item(`${url}event.ics`, event)}${[...resources].map(([href, data]) => item(href, data)).join('')}</d:multistatus>`);
      case 'PUT':
        if (conflicting) return new Response('', { status: 412 });
        resources.set(target, init.body);
        if (loseFirstConfirmation && !lost) { lost = true; throw new TypeError('connection lost after commit'); }
        return new Response(null, { status: 204 });
      default: throw new Error(`Unexpected method ${init.method}`);
    }
  };
  return { fetch, requests, resources };
}

test('sync wakes first, preserves event and ink data, and reports each upload with conditional writes', async () => {
  const mock = server(), progress = [];
  const result = await syncCalDav(connection, localInk, mock.fetch, value => progress.push(value));
  assert.deepEqual(mock.requests.map(r => r.method), ['OPTIONS', 'PROPFIND', 'REPORT', 'PUT', 'PUT']);
  assert.deepEqual(progress, [{ phase: 'waking' }, { phase: 'connecting' }, { phase: 'downloading' },
    { phase: 'uploading', current: 1, total: 2 }, { phase: 'uploading', current: 2, total: 2 }]);
  assert.equal(result.eventCount, 1);
  assert.deepEqual(result.ink, localInk);
  assert.match(result.text, /SUMMARY:Test event/);
  const writes = mock.requests.filter(r => r.method === 'PUT');
  assert.equal(writes[0].headers['If-Match'], '"version-1"');
  assert.equal(writes[1].headers['If-None-Match'], '*');
  assert.deepEqual(writes.flatMap(r => readInk(new ICAL.Component(ICAL.parse(r.body)))), localInk);
});

test('Retry sync reconciles a committed upload after lost confirmation and only sends the remaining month', async () => {
  const mock = server({ loseFirstConfirmation: true });
  await assert.rejects(syncCalDav(connection, localInk, mock.fetch), /Could not confirm.*Retry sync/);
  const result = await syncCalDav(connection, localInk, mock.fetch);
  assert.deepEqual(result.ink, localInk);
  assert.equal(mock.requests.filter(r => r.method === 'PUT').length, 2);
  assert.equal(mock.requests.filter(r => r.method === 'OPTIONS').length, 2);
});

test('concurrent server changes still stop the upload without automatically overwriting them', async () => {
  const mock = server({ conflicting: true });
  await assert.rejects(syncCalDav(connection, localInk, mock.fetch), /server changed/);
  assert.equal(mock.requests.filter(r => r.method === 'PUT').length, 1);
  assert.deepEqual(readInk(new ICAL.Component(ICAL.parse([...mock.resources.values()][0]))), [november]);
});

test('erasing a middle stroke syncs deletions while preserving surrounding IDs, order and samples', async () => {
  const mock = server();
  const original = { month: '2026-11', strokes: [stroke('a'), stroke('b'), stroke('c')] };
  const calendar = new ICAL.Component('vcalendar');
  calendar.addSubcomponent(writeInkJournal(original, 'ink-2026-11'));
  mock.resources.set(`${url}november.ics`, calendar.toString());
  const local = [{ month: '2026-11', strokes: [stroke('a'), stroke('c')], deletedStrokeIds: ['b'] }];
  const result = await syncCalDav(connection, local, mock.fetch);
  assert.deepEqual(result.ink, local);
  assert.equal(mock.requests.filter(r => r.method === 'PUT').length, 1);
  assert.deepEqual(readInk(new ICAL.Component(ICAL.parse(mock.resources.get(`${url}november.ics`)))), local);
  const stale = await syncCalDav(connection, [original], mock.fetch);
  assert.deepEqual(stale.ink, local, 'an older copy cannot resurrect b');
  assert.equal(mock.requests.filter(r => r.method === 'PUT').length, 1, 'unchanged merge is not uploaded again');
});

test('deletion-only pages survive lost confirmation, retry, export, reopen and a stale device', async () => {
  const mock = server({ loseFirstConfirmation: true });
  const local = [{ month: '2026-11', strokes: [], deletedStrokeIds: ['existing'] }];
  await assert.rejects(syncCalDav(connection, local, mock.fetch), /Could not confirm.*Retry sync/);
  const result = await syncCalDav(connection, local, mock.fetch);
  assert.deepEqual(result.ink, local);
  assert.equal(mock.requests.filter(r => r.method === 'PUT').length, 1);
  const exported = writeCalendar(new ICAL.Component('vcalendar'), connection.id, result.ink);
  assert.deepEqual(readInk(new ICAL.Component(ICAL.parse(exported))), local);
  assert.deepEqual((await syncCalDav(connection, [november], mock.fetch)).ink, local);
  assert.equal(result.eventCount, 1, 'erasing all handwriting preserves conventional events');
});

test('local/server deletion sets merge and unrelated new handwriting is retained', async () => {
  const mock = server();
  await syncCalDav(connection, [{ month: '2026-11', strokes: [], deletedStrokeIds: ['existing'] }], mock.fetch);
  const result = await syncCalDav(connection, [{ month: '2026-11', strokes: [stroke('existing'), stroke('fresh')], deletedStrokeIds: ['other'] }], mock.fetch);
  assert.deepEqual(result.ink, [{ month: '2026-11', strokes: [stroke('fresh')], deletedStrokeIds: ['existing', 'other'] }]);
});

test('a newly created deletion-only month is uploaded and conditional conflicts still protect deletions', async () => {
  const mock = server();
  const local = [{ month: '2026-12', strokes: [], deletedStrokeIds: ['undone-local-stroke'] }];
  await syncCalDav(connection, local, mock.fetch);
  const write = mock.requests.find(r => r.method === 'PUT');
  assert.equal(write.headers['If-None-Match'], '*');
  assert.deepEqual(readInk(new ICAL.Component(ICAL.parse(write.body))), local);
  await assert.rejects(syncCalDav(connection, [{ month: '2026-11', strokes: [], deletedStrokeIds: ['existing'] }], server({ conflicting: true }).fetch), /server changed/);
});
