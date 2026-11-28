import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { fetch as expoFetch } from 'expo/fetch';
import * as SecureStore from 'expo-secure-store';

import { downloadCalendarCopy, loadCalendarFile, pickCalendarFile, saveCalendarFile, type CalendarFile } from './calendar-file';
import { calendarId, readInk, writeCalendar, type PageInk } from './boox-ink';
import { firstVisibleMonth, parseCalendar, type OpenCalendar } from './ical-calendar';
import { booxDevice, type InkChange } from './modules/boox-device';
import { nativeStrokeBridgeSources, type StrokeBridgeSource } from './strokebridge-provenance';
import { collectionUrl, syncCalDav, type CalDavConnection, type CalDavCredentials, type CalDavProgress } from './caldav';

type OpenedCalendar = { name: string; id: string; calendar: OpenCalendar; month: Date; ink: PageInk[]; strokeSources?: StrokeBridgeSource[]; revision: number; stayOnMonth: boolean };
type SyncProgress = Omit<CalDavProgress, 'phase'> & { phase: CalDavProgress['phase'] | 'preparing' | 'applying' };
const connectionKey = 'radicale-calendar-connection';

const blankCalendar: CalendarFile = {
  name: 'BOOX Calendar.ics',
  text: 'BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//BOOX Calendar//EN\r\nEND:VCALENDAR\r\n',
};

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : 'Could not open this calendar.';
}

export function useCalendarFile(onImport: () => void) {
  const [opened, setOpened] = useState<OpenedCalendar>();
  const [error, setError] = useState<string>();
  const [notice, setNotice] = useState<string>();
  const [saveStatus, setSaveStatus] = useState<string>();
  const [syncProgress, setSyncProgress] = useState<SyncProgress>();
  const [syncFailed, setSyncFailed] = useState(false);
  const syncRunning = useRef(false);
  const [connection, setConnection] = useState<CalDavConnection>();
  const [busy, setBusy] = useState(true);
  const work = useRef<Promise<void>>(Promise.resolve());
  // Only linked ink can change event-label visibility. Ordinary pen strokes
  // must not copy the month's ID set or rerender the calendar after every mark.
  const linkedStrokeIds = useMemo(() => {
    const ids = new Set<string>();
    for (const event of opened?.calendar.source.getAllSubcomponents('vevent') ?? []) {
      for (const property of event.getAllProperties('x-strokebridge-source')) {
        try {
          const marker = JSON.parse(String(property.getFirstValue()));
          if (Array.isArray(marker.strokeIds)) for (const id of marker.strokeIds) if (typeof id === 'string') ids.add(id);
        } catch { /* Invalid provenance leaves the conventional event visible. */ }
      }
    }
    return ids;
  }, [opened?.calendar]);

  const enqueue = useCallback((operation: () => Promise<void>) => {
    setBusy(true);
    setError(undefined);
    setNotice(undefined);
    const next = work.current.then(operation).catch((cause: unknown) => setError(errorMessage(cause)));
    work.current = next;
    void next.then(() => { if (work.current === next) setBusy(false); });
  }, []);

  const load = useCallback(async (file: CalendarFile, remember: boolean, notify = remember, stayOnMonth = false) => {
    let calendar: OpenCalendar;
    try {
      calendar = parseCalendar(file.text);
    } catch {
      throw new Error('Could not read this as an iCalendar (.ics) file.');
    }
    const id = calendarId(calendar.source) ?? (booxDevice ? booxDevice.newCalendarId() : crypto.randomUUID());
    const ink = readInk(calendar.source);
    if (booxDevice && ink.length) await booxDevice.importCalendarInk(id, JSON.stringify(ink), false);
    // Optional on older native builds. Failure leaves conventional labels visible
    // rather than blocking calendar loading or fetching handwriting samples.
    let strokeSources: StrokeBridgeSource[] | undefined;
    if (booxDevice?.readCalendarStrokeIds) {
      strokeSources = await booxDevice.readCalendarStrokeIds(id).then(ids => nativeStrokeBridgeSources(id, ids)).catch(() => []);
    }
    if (remember) {
      const text = writeCalendar(calendar.source, id, booxDevice ? [] : ink);
      await saveCalendarFile({ name: file.name, text });
    }
    const month = firstVisibleMonth(calendar, new Date());
    const currentKey = `${month.getFullYear()}-${String(month.getMonth() + 1).padStart(2, '0')}`;
    if (!calendar.events.length && !calendar.overrides.length && ink.length && !ink.some((page) => page.month === currentKey)) {
      const [year, index] = ink[0].month.split('-').map(Number);
      month.setFullYear(year, index - 1, 1);
    }
    setOpened((previous) => ({ name: file.name, id, calendar, month, ink, strokeSources, stayOnMonth,
      revision: (previous?.revision ?? 0) + 1 }));
    setError(undefined);
    if (notify) onImport();
  }, [onImport]);

  useEffect(() => {
    enqueue(async () => {
      const previous = await loadCalendarFile();
      await load(previous ?? blankCalendar, !previous, false);
    });
    const device = booxDevice;
    if (!device) return;
    enqueue(async () => {
      const saved = await SecureStore.getItemAsync(connectionKey);
      if (saved) setConnection(JSON.parse(saved) as CalDavConnection);
    });

    function receive() {
      if (!device) return;
      for (let uri = device.takeIncomingCalendar(); uri; uri = device.takeIncomingCalendar()) {
        const source = uri;
        enqueue(async () => load(await device.readIncomingCalendar(source), true));
      }
    }
    const subscription = device.addListener('onCalendarReceived', receive);
    receive();
    return () => subscription.remove();
  }, [enqueue, load]);

  function open() {
    enqueue(async () => {
      const file = await pickCalendarFile();
      if (file) await load(file, true);
    });
  }

  function newCalendar() {
    enqueue(() => load(blankCalendar, true));
  }

  function saveCopy() {
    if (!opened) return;
    enqueue(async () => {
      setSaveStatus('Preparing calendar…');
      try {
        // Give the toolbar a frame before encoding the handwriting on the JS thread.
        await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
        const ink: PageInk[] = booxDevice ? JSON.parse(await booxDevice.readCalendarInk(opened.id)) : opened.ink;
        const name = `${opened.name.replace(/\.ics$/i, '').replace(/[\\/]/g, '-').slice(0, 100)}${opened.name.endsWith(' (BOOX).ics') ? '' : ' (BOOX)'}.ics`;
        const text = writeCalendar(opened.calendar.source, opened.id, ink);
        setSaveStatus(booxDevice ? 'Choose where to save…' : 'Downloading calendar…');
        const saved = await downloadCalendarCopy(name, text, () => setSaveStatus('Writing calendar file…'));
        setNotice(saved ? 'Calendar copy saved' : 'Save canceled');
      } finally {
        setSaveStatus(undefined);
      }
    });
  }

  async function synchronize(target: CalDavConnection) {
    const device = booxDevice;
    if (!device) return;
    const localInk: PageInk[] = JSON.parse(await device.readCalendarInk(target.id));
    const result = await syncCalDav(target, localInk, expoFetch, setSyncProgress);
    setSyncProgress({ phase: 'applying' });
    const calendar = parseCalendar(result.text);
    await device.importCalendarInk(target.id, JSON.stringify(result.ink), true);
    const name = `${result.name.replace(/\.ics$/i, '')}.ics`;
    const sameCalendar = opened?.id === target.id;
    await load({ name, text: writeCalendar(calendar.source, target.id, []) }, true, !sameCalendar, sameCalendar);
    const count = result.ink.reduce((sum, page) => sum + page.strokes.length, 0);
    setNotice(`Synced · ${result.eventCount} events · ${count} strokes`);
  }

  function startSync(operation: () => Promise<void>) {
    if (syncRunning.current) return;
    syncRunning.current = true;
    setSyncFailed(false);
    setSyncProgress({ phase: 'preparing' });
    enqueue(async () => {
      try {
        // Main-thread barrier: earlier edits reach SQLite before the snapshot;
        // Erase/Undo/Redo cannot cancel deletions already being uploaded.
        await booxDevice?.setInkEditingLocked(true);
        await operation();
      } catch (error) {
        setSyncFailed(true);
        throw error;
      } finally {
        try {
          await booxDevice?.setInkEditingLocked(false);
        } finally {
          syncRunning.current = false;
          setSyncProgress(undefined);
        }
      }
    });
  }

  function connect(credentials: CalDavCredentials, includeLocalInk: boolean) {
    const device = booxDevice;
    if (!device) return;
    startSync(async () => {
      const url = collectionUrl(credentials.url).href;
      const id = connection?.url === url ? connection.id : device.newCalendarId();
      const target = { ...credentials, url, username: credentials.username.trim(), id };
      if (includeLocalInk && opened && opened.id !== id) {
        await device.importCalendarInk(id, await device.readCalendarInk(opened.id), false);
      }
      await SecureStore.setItemAsync(connectionKey, JSON.stringify(target));
      setConnection(target);
      await synchronize(target);
    });
  }

  function sync() {
    if (connection) startSync(() => synchronize(connection));
  }

  function updateStrokeIds({ pageKey, addedIds, removedIds }: InkChange) {
    if (![...addedIds, ...removedIds].some(id => linkedStrokeIds.has(id))) return;
    const [id, month] = pageKey.split('/');
    setOpened(previous => {
      if (!previous || previous.id !== id) return previous;
      const sources = previous.strokeSources ?? [];
      const existing = sources.find(source => source.month === month);
      const uniqueIds = new Set(existing?.uniqueIds);
      for (const removed of removedIds) uniqueIds.delete(removed);
      for (const added of addedIds) uniqueIds.add(added);
      const source = { calendarId: id, pageUid: `${id}-${month}@boox-calendar`, month, uniqueIds };
      return { ...previous, strokeSources: [...sources.filter(item => item.month !== month), source] };
    });
  }

  return { opened, open, newCalendar, saveCopy, busy, error, notice, saveStatus, syncProgress, syncFailed, connection, connect, sync, updateStrokeIds };
}
