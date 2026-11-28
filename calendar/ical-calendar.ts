import ICAL from 'ical.js';
import { strokeBridgeSources, suppressStrokeBridgeEvent } from './strokebridge-provenance';
import type { StrokeBridgeSource } from './strokebridge-provenance';

type IcalEvent = InstanceType<typeof ICAL.Event>;
type IcalTime = InstanceType<typeof ICAL.Time>;

export type OpenCalendar = {
  source: InstanceType<typeof ICAL.Component>;
  events: IcalEvent[];
  overrides: IcalEvent[];
};

export function parseCalendar(text: string): OpenCalendar {
  const calendar = new ICAL.Component(ICAL.parse(text.replace(/^\uFEFF/, '')));
  if (calendar.name !== 'vcalendar') throw new Error('Choose an iCalendar (.ics) file.');

  // Register the zones supplied by this document before reading any event times.
  for (const zone of calendar.getAllSubcomponents('vtimezone')) {
    ICAL.TimezoneService.register(zone);
  }
  const components = calendar.getAllSubcomponents('vevent');
  const events: IcalEvent[] = [];
  const overrides: IcalEvent[] = [];
  const exceptions = new Map<string, IcalEvent[]>();
  for (const component of components) {
    const event = new ICAL.Event(component, { exceptions: [] });
    if (event.isRecurrenceException()) {
      if (event.startDate) overrides.push(event);
      const related = exceptions.get(event.uid) ?? [];
      related.push(event);
      exceptions.set(event.uid, related);
    } else if (event.startDate) {
      events.push(event);
    }
  }
  for (const event of events) {
    for (const exception of exceptions.get(event.uid) ?? []) event.relateException(exception);
  }

  return {
    source: calendar,
    events,
    overrides,
  };
}

export function dateKey(date: Date) {
  return [date.getFullYear(), date.getMonth() + 1, date.getDate()]
    .map((value) => String(value).padStart(2, '0')).join('-');
}

function onDeviceDate(time: IcalTime) {
  return time.isDate ? new Date(time.year, time.month - 1, time.day) : time.toJSDate();
}

function cancelled(event: IcalEvent) {
  return event.component.getFirstPropertyValue('status') === 'CANCELLED';
}

export function eventsInGrid(calendar: OpenCalendar, gridStart: Date, gridEnd: Date, inkMonth?: string, nativeSources?: StrokeBridgeSource[]) {
  const byDay = new Map<string, { title: string; start: number }[]>();
  const seen = new Set<string>();
  const sources = nativeSources ? nativeSources.filter(source => source.month === inkMonth) : strokeBridgeSources(calendar.source, inkMonth);

  function add(event: IcalEvent, startTime: IcalTime, endTime: IcalTime, occurrence: IcalTime) {
    if (!startTime || !endTime || cancelled(event) || suppressStrokeBridgeEvent(event.component, sources)) return;
    const id = `${event.uid ?? ''}/${occurrence.toString()}`;
    if (event.uid && seen.has(id)) return;
    if (event.uid) seen.add(id);
    const start = onDeviceDate(startTime);
    const end = onDeviceDate(endTime);
    if (!(start < gridEnd) || (end <= gridStart && start < gridStart)) return;
    const day = start < gridStart ? new Date(gridStart) : new Date(start.getFullYear(), start.getMonth(), start.getDate());
    do {
      const key = dateKey(day);
      const entries = byDay.get(key) ?? [];
      entries.push({ title: event.summary || '(Untitled event)', start: start.getTime() });
      byDay.set(key, entries);
      day.setDate(day.getDate() + 1);
    } while (day < gridEnd && day < end);
  }

  // Detached exceptions may have been moved into the grid from a later month.
  for (const event of calendar.overrides) add(event, event.startDate, event.endDate, event.recurrenceId);
  for (const event of calendar.events) {
    if (cancelled(event)) continue;
    if (!event.isRecurring()) {
      add(event, event.startDate, event.endDate, event.startDate);
      continue;
    }
    const iterator = event.iterator();
    const cutoff = new Date(gridEnd);
    cutoff.setDate(cutoff.getDate() + 1);
    for (let occurrence = iterator.next(); occurrence && onDeviceDate(occurrence) < cutoff; occurrence = iterator.next()) {
      const details = event.getOccurrenceDetails(occurrence);
      add(details.item, details.startDate, details.endDate, occurrence);
    }
  }
  for (const entries of byDay.values()) entries.sort((a, b) => a.start - b.start);
  return byDay;
}

export function firstVisibleMonth(calendar: OpenCalendar, today: Date) {
  const current = new Date(today.getFullYear(), today.getMonth(), 1);
  const next = new Date(today.getFullYear(), today.getMonth() + 1, 1);
  if (eventsInGrid(calendar, current, next).size > 0) return current;
  const dates = [...calendar.events, ...calendar.overrides]
    .filter((event) => !cancelled(event)).map((event) => onDeviceDate(event.startDate))
    .filter((date) => Number.isFinite(date.getTime())).sort((a, b) => a.getTime() - b.getTime());
  return dates.find((date) => date >= current) ?? dates.at(-1) ?? current;
}
