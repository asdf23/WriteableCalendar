import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import ts from 'typescript';
import ICAL from 'ical.js';

// Exercise the actual TS renderer and provenance helper without a React Native
// runtime or generated files. TypeScript is already a project dev dependency.
const esm = source => 'data:text/javascript;base64,' + Buffer.from(ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2023, module: ts.ModuleKind.ESNext } }).outputText).toString('base64');
const provenanceUrl = esm(await readFile(new URL('../strokebridge-provenance.ts', import.meta.url), 'utf8'));
const rendererSource = (await readFile(new URL('../ical-calendar.ts', import.meta.url), 'utf8'))
  .replace("from 'ical.js'", `from '${import.meta.resolve('ical.js')}'`)
  .replace("from './strokebridge-provenance'", `from '${provenanceUrl}'`);
const { parseCalendar, eventsInGrid } = await import(esm(rendererSource));
const { nativeStrokeBridgeSources, suppressStrokeBridgeEvent, strokeBridgeSources } = await import(provenanceUrl);
const inkWriterUrl = esm((await readFile(new URL('../boox-ink.ts', import.meta.url), 'utf8')).replace("from 'ical.js'", `from '${import.meta.resolve('ical.js')}'`));
const { readInk, writeCalendar } = await import(inkWriterUrl);
const exportUrl = esm(await readFile(new URL('../../strokebridge/server/events.ts', import.meta.url), 'utf8'));
const { serializeEvent, serializeProvenance } = await import(exportUrl);
const marker = { v: 1, calendarId: 'calendar-one', pageUid: 'page-one', month: '2026-11', strokeIds: ['one', 'three'] };

function fixture({ provenance = [marker], ids = ['one', 'two', 'three'], calendarId = 'calendar-one', pageUid = 'page-one' } = {}) {
  const calendar = new ICAL.Component('vcalendar');
  calendar.addPropertyWithValue('version', '2.0');
  calendar.addPropertyWithValue('x-boox-calendar-id', calendarId);
  const journal = new ICAL.Component('vjournal');
  journal.addPropertyWithValue('uid', pageUid);
  journal.addPropertyWithValue('x-boox-landscape-month', '2026-11');
  const binary = new ICAL.Binary('');
  binary.setEncodedValue(JSON.stringify(ids.map(id => ({ id, tool: 'pen', samples: [.2, .2, 2000, 1000] }))));
  const attachment = new ICAL.Property('attach');
  attachment.setParameter('fmttype', 'application/json'); attachment.setParameter('encoding', 'BASE64'); attachment.setValue(binary);
  journal.addProperty(attachment); calendar.addSubcomponent(journal);
  for (const [uid, title] of [['derived', 'From ink'], ['ordinary', 'Conventional event']]) {
    const event = new ICAL.Component('vevent');
    event.addPropertyWithValue('uid', uid);
    event.addPropertyWithValue('dtstart', ICAL.Time.fromDateString('2026-11-24'));
    event.addPropertyWithValue('dtend', ICAL.Time.fromDateString('2026-11-25'));
    event.addPropertyWithValue('summary', title);
    if (uid === 'derived') for (const value of provenance) event.addPropertyWithValue('x-strokebridge-source', typeof value === 'string' ? value : JSON.stringify(value));
    calendar.addSubcomponent(event);
  }
  return calendar;
}

test('matching source page suppresses only the stroke-derived label; other months and ordinary events remain visible', () => {
  const source = fixture(), before = source.toString();
  const opened = parseCalendar(before);
  const start = new Date(2026, 10, 1), end = new Date(2026, 11, 1);
  assert.deepEqual(eventsInGrid(opened, start, end, '2026-11').get('2026-11-24').map(e => e.title), ['Conventional event']);
  assert.equal(eventsInGrid(opened, start, end, '2026-12').get('2026-11-24').length, 2);
  assert.equal(eventsInGrid(opened, start, end).get('2026-11-24').length, 2);
  assert.equal(source.toString(), before);
  assert.deepEqual(opened.source.getFirstSubcomponent('vjournal').getFirstPropertyValue('attach').decodeValue(), source.getFirstSubcomponent('vjournal').getFirstPropertyValue('attach').decodeValue());
  // Conventional clients still receive a normal event and its unchanged title.
  assert.equal(opened.events.length, 2);
  assert.equal(opened.events.find(e => e.uid === 'derived').summary, 'From ink');
});

test('bad, absent, missing and ambiguous provenance fails open; new unrelated ink preserves matching links', () => {
  for (const options of [
    { provenance: [] }, { provenance: ['bad JSON'] },
    { provenance: [{ ...marker, v: 99 }] }, { provenance: [{ ...marker, strokeIds: [] }] },
    { provenance: [{ ...marker, calendarId: 'another-calendar' }] },
    { provenance: [{ ...marker, pageUid: 'another-page' }] },
    { provenance: [{ ...marker, month: '2026-12' }] },
    { ids: ['one', 'two'] }, { ids: ['one', 'three', 'three'] },
  ]) {
    const source = fixture(options);
    assert.equal(suppressStrokeBridgeEvent(source.getFirstSubcomponent('vevent'), strokeBridgeSources(source, '2026-11')), false);
  }
  const source = fixture({ ids: ['one', 'two', 'three', 'new-later-note'] });
  assert.equal(suppressStrokeBridgeEvent(source.getFirstSubcomponent('vevent'), strokeBridgeSources(source, '2026-11')), true);
});

test('reassignment and final detachment transfer/remove suppression without changing journal ink', () => {
  const source = fixture(), [oldEvent, destination] = source.getAllSubcomponents('vevent');
  const inkBefore = source.getFirstSubcomponent('vjournal').toString();
  oldEvent.removeAllProperties('x-strokebridge-source');
  destination.addPropertyWithValue('x-strokebridge-source', JSON.stringify(marker));
  const opened = parseCalendar(source.toString());
  const visible = () => eventsInGrid(opened, new Date(2026, 10, 1), new Date(2026, 11, 1), '2026-11').get('2026-11-24').map(e => e.title);
  assert.deepEqual(visible(), ['From ink']);
  opened.source.getAllSubcomponents('vevent')[1].removeAllProperties('x-strokebridge-source');
  assert.equal(visible().length, 2);
  assert.equal(opened.source.getFirstSubcomponent('vjournal').toString(), inkBefore);
});

test('StrokeBridge exporter escaping/folding interoperates with the real BOOX ICS parser', () => {
  const calendar = fixture({ provenance: [] });
  const event = serializeEvent('exported@strokebridge', { title: '予定 🖊, with friends', allDay: true, start: '2026-11-24', end: '2026-11-25', timezone: 'UTC', description: 'First\nSecond; \\line' }, '20260101T000000Z');
  const generated = event.replace('END:VEVENT', serializeProvenance(marker) + 'END:VEVENT');
  const opened = parseCalendar(calendar.toString().replace('END:VCALENDAR', generated + 'END:VCALENDAR'));
  const derived = opened.events.find(e => e.uid === 'exported@strokebridge');
  assert.equal(derived.summary, '予定 🖊, with friends');
  assert.equal(derived.description, 'First\nSecond; \\line');
  assert.equal(derived.endDate.toString(), '2026-11-26');
  assert.equal(suppressStrokeBridgeEvent(derived.component, strokeBridgeSources(opened.source, '2026-11')), true);
  assert.equal(eventsInGrid(opened, new Date(2026, 10, 1), new Date(2026, 11, 1), '2026-11').get('2026-11-24').some(e => e.title === derived.summary), false);
});

test('BOOX save/reopen preserves provenance; Android journal-free cache uses native stroke IDs without sample reads', () => {
  const canonicalUid = 'calendar-one-2026-11@boox-calendar';
  const source = fixture({ pageUid: canonicalUid, provenance: [{ ...marker, pageUid: canonicalUid }] });
  const roundtrip = parseCalendar(writeCalendar(source, 'calendar-one', readInk(source)));
  const start = new Date(2026, 10, 1), end = new Date(2026, 11, 1);
  assert.deepEqual(eventsInGrid(roundtrip, start, end, '2026-11').get('2026-11-24').map(e => e.title), ['Conventional event']);
  const cached = parseCalendar(writeCalendar(source, 'calendar-one', []));
  assert.equal(cached.source.getAllSubcomponents('vjournal').length, 0);
  const nativeSources = nativeStrokeBridgeSources('calendar-one', { '2026-11': ['one', 'two', 'three', 'later-note'] });
  assert.deepEqual(eventsInGrid(cached, start, end, '2026-11', nativeSources).get('2026-11-24').map(e => e.title), ['Conventional event']);
  assert.equal(eventsInGrid(cached, start, end, '2026-11', []).get('2026-11-24').length, 2);
  assert.equal(eventsInGrid(cached, start, end, '2026-11', nativeStrokeBridgeSources('calendar-one', { '2026-11': ['one'] })).get('2026-11-24').length, 2);
  assert.equal(eventsInGrid(cached, start, end, '2026-12', nativeSources).get('2026-11-24').length, 2);
});

test('deleted linked ink reveals the event label, and restoring the original stroke hides it again', () => {
  const source = fixture();
  const event = source.getFirstSubcomponent('vevent');
  const page = source.getFirstSubcomponent('vjournal');
  page.addPropertyWithValue('x-boox-deleted-stroke', 'one');
  assert.equal(suppressStrokeBridgeEvent(event, strokeBridgeSources(source, '2026-11')), false);
  assert.deepEqual(readInk(source)[0].strokes.map(stroke => stroke.id), ['two', 'three']);
  assert.deepEqual(readInk(source)[0].deletedStrokeIds, ['one']);
  page.removeAllProperties('x-boox-deleted-stroke');
  assert.equal(suppressStrokeBridgeEvent(event, strokeBridgeSources(source, '2026-11')), true);
});
