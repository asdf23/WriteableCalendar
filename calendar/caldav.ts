import { DOMParser, type Element } from '@xmldom/xmldom';
import ICAL from 'ical.js';

import { monthProperty, readInk, writeInkJournal, type PageInk } from './boox-ink';
import { createCalDavRequest, type CalDavFetch } from './caldav-request';

export type CalDavCredentials = { url: string; username: string; password: string };
export type CalDavConnection = CalDavCredentials & { id: string };
export type CalDavPhase = 'waking' | 'connecting' | 'downloading' | 'uploading';
export type CalDavProgress = { phase: CalDavPhase; retrying?: boolean; current?: number; total?: number };

type CalendarComponent = InstanceType<typeof ICAL.Component>;
type RemotePage = { url: string; etag: string; uid: string; page: PageInk };

const DAV = 'DAV:';
const CALDAV = 'urn:ietf:params:xml:ns:caldav';
const collectionQuery = `<d:propfind xmlns:d="DAV:"><d:prop><d:resourcetype/><d:displayname/></d:prop></d:propfind>`;
const query = `<?xml version="1.0" encoding="UTF-8"?>
<c:calendar-query xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">
  <d:prop><d:getetag/><c:calendar-data/></d:prop>
  <c:filter><c:comp-filter name="VCALENDAR"/></c:filter>
</c:calendar-query>`;

export function collectionUrl(input: string) {
  let url: URL;
  try { url = new URL(input.trim()); } catch { throw new Error('Enter the full Radicale calendar URL.'); }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(url.hostname))) {
    throw new Error('Use the HTTPS Radicale calendar URL.');
  }
  if (url.username || url.password || url.hash || url.search || url.pathname === '/') {
    throw new Error('Use the calendar’s Edit URL with login details in the separate fields.');
  }
  if (!url.pathname.endsWith('/')) url.pathname += '/';
  return url;
}

function authorization(user: string, password: string) {
  if (user.includes(':')) throw new Error('The Radicale username cannot contain a colon.');
  const bytes = new TextEncoder().encode(`${user}:${password}`);
  const binary = new ICAL.Binary('');
  binary.setEncodedValue(Array.from(bytes, (byte) => String.fromCharCode(byte)).join(''));
  return `Basic ${binary.value}`;
}

function children(element: Element, namespace: string, name: string) {
  return Array.from(element.childNodes).filter((child): child is Element => child.nodeType === 1
    && (child as Element).namespaceURI === namespace && (child as Element).localName === name);
}

function multistatus(xml: string) {
  const root = new DOMParser().parseFromString(xml, 'application/xml').documentElement;
  if (!root || root.namespaceURI !== DAV || root.localName !== 'multistatus') {
    throw new Error('Radicale did not return a CalDAV calendar. Check the Edit URL.');
  }
  return children(root, DAV, 'response');
}

function properties(item: Element) {
  return children(item, DAV, 'propstat').flatMap((entry) =>
    /^HTTP\/\S+ 200\b/.test(children(entry, DAV, 'status')[0]?.textContent?.trim() ?? '')
      ? children(entry, DAV, 'prop') : []);
}

function calendarWith(components: CalendarComponent[]) {
  const calendar = new ICAL.Component('vcalendar');
  calendar.addPropertyWithValue('version', '2.0');
  calendar.addPropertyWithValue('prodid', '-//BOOX Calendar//EN');
  for (const component of components) calendar.addSubcomponent(new ICAL.Component(component.toJSON()));
  return `${calendar.toString()}\r\n`;
}

function mergedPage(server: PageInk | undefined, local: PageInk): PageInk {
  // Deletions win over stale files/devices. Undo may cancel a local deletion
  // only before sync; history is cleared and editing is locked during sync.
  const deleted = new Set([...(server?.deletedStrokeIds ?? []), ...(local.deletedStrokeIds ?? [])]);
  const strokes = (server?.strokes ?? []).filter(stroke => !deleted.has(stroke.id));
  const byId = new Map(strokes.map((stroke) => [stroke.id, stroke]));
  for (const stroke of local.strokes) {
    if (deleted.has(stroke.id)) continue;
    const existing = byId.get(stroke.id);
    if (!existing) {
      byId.set(stroke.id, stroke);
      strokes.push(stroke);
    } else if (existing.tool !== stroke.tool || existing.samples.length !== stroke.samples.length
      || existing.samples.some((point, index) => point !== stroke.samples[index])) {
      throw new Error(`Two versions of a handwriting stroke exist for ${local.month}.`);
    }
  }
  return { month: local.month, strokes, ...(deleted.size ? { deletedStrokeIds: [...deleted] } : {}) };
}

function samePage(a: PageInk, b: PageInk) {
  return a.strokes.length === b.strokes.length && a.strokes.every((stroke, index) => stroke.id === b.strokes[index].id)
    && (a.deletedStrokeIds?.length ?? 0) === (b.deletedStrokeIds?.length ?? 0)
    && (a.deletedStrokeIds ?? []).every(id => b.deletedStrokeIds?.includes(id));
}

export async function syncCalDav(connection: CalDavConnection, localInk: PageInk[], fetch: CalDavFetch,
  onProgress?: (progress: CalDavProgress) => void) {
  const collection = collectionUrl(connection.url);
  const auth = authorization(connection.username, connection.password);

  let progress: CalDavProgress = { phase: 'waking' };
  function report(next: CalDavProgress) {
    progress = next;
    onProgress?.(next);
  }
  const request = createCalDavRequest(fetch, auth, () => report({ ...progress, retrying: true }));

  report({ phase: 'waking' });
  await request(collection.href, 'OPTIONS');

  const xmlType = 'application/xml; charset=utf-8';
  report({ phase: 'connecting' });
  const metadata = multistatus(await request(collection.href, 'PROPFIND', { Depth: '0', 'Content-Type': xmlType }, collectionQuery))
    .flatMap(properties);
  if (!metadata.flatMap((p) => children(p, DAV, 'resourcetype')).some((type) => children(type, CALDAV, 'calendar').length)) {
    throw new Error('This URL is a folder. Copy the Edit URL of the calendar itself.');
  }
  const name = metadata.flatMap((p) => children(p, DAV, 'displayname'))[0]?.textContent?.trim() || 'Radicale Calendar';
  report({ phase: 'downloading' });
  const xml = await request(collection.href, 'REPORT', { Depth: '1', 'Content-Type': xmlType }, query);
  const components: CalendarComponent[] = [];
  const zones = new Map<string, CalendarComponent>();
  const pages = new Map<string, RemotePage>();
  for (const item of multistatus(xml)) {
    const props = properties(item);
    const data = props.flatMap((p) => children(p, CALDAV, 'calendar-data'))[0]?.textContent;
    const href = children(item, DAV, 'href')[0]?.textContent?.trim();
    if (!href || !data) throw new Error('Radicale returned an unreadable calendar resource.');
    const itemUrl = new URL(href, collection);
    if (itemUrl.origin !== collection.origin || !itemUrl.pathname.startsWith(collection.pathname)
      || itemUrl.pathname === collection.pathname || itemUrl.search || itemUrl.hash || itemUrl.username || itemUrl.password) {
      throw new Error('Radicale returned a resource outside the selected collection.');
    }
    const calendar = new ICAL.Component(ICAL.parse(data));
    if (calendar.name !== 'vcalendar') throw new Error('Radicale returned an invalid calendar resource.');
    components.push(...calendar.getAllSubcomponents().filter((component) => component.name !== 'vtimezone'
      && !(component.name === 'vjournal' && component.hasProperty(monthProperty))));
    for (const zone of calendar.getAllSubcomponents('vtimezone')) {
      zones.set(String(zone.getFirstPropertyValue('tzid')), zone);
    }
    const ink = readInk(calendar);
    if (!ink.length) continue;
    const uid = calendar.getAllSubcomponents('vjournal').find((item) => item.hasProperty(monthProperty))?.getFirstPropertyValue('uid');
    const etag = props.flatMap((p) => children(p, DAV, 'getetag'))[0]?.textContent?.trim();
    if (ink.length !== 1 || typeof uid !== 'string' || !uid || !etag || pages.has(ink[0].month)) {
      throw new Error('Radicale returned conflicting or incomplete handwriting resources.');
    }
    pages.set(ink[0].month, { url: itemUrl.href, etag, uid, page: ink[0] });
  }

  const ink = new Map([...pages].map(([month, resource]) => [month, resource.page]));
  const uploads: { existing?: RemotePage; merged: PageInk }[] = [];
  for (const local of localInk) {
    const existing = pages.get(local.month);
    const merged = mergedPage(existing?.page, local);
    ink.set(local.month, merged);
    if (existing ? samePage(merged, existing.page) : !merged.strokes.length && !merged.deletedStrokeIds?.length) continue;
    uploads.push({ existing, merged });
  }
  for (const [index, { existing, merged }] of uploads.entries()) {
    report({ phase: 'uploading', current: index + 1, total: uploads.length });
    const uid = existing?.uid ?? `${connection.id}-${merged.month}@boox-calendar`;
    const url = existing?.url ?? new URL(`${encodeURIComponent(uid)}.ics`, collection).href;
    const condition: Record<string, string> = existing ? { 'If-Match': existing.etag } : { 'If-None-Match': '*' };
    await request(url, 'PUT', { 'Content-Type': 'text/calendar; charset=utf-8', ...condition },
      calendarWith([writeInkJournal(merged, uid)]));
  }
  return { name, text: calendarWith([...zones.values(), ...components]), ink: [...ink.values()],
    eventCount: components.filter((component) => component.name === 'vevent').length };
}
