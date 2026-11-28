import { useEffect, useMemo, useState } from 'react';
import { Pressable, StyleSheet, Switch, Text, View } from 'react-native';

import { BooxPenView, booxDevice, type InkHistory, type PenMode, type PenStatus } from './modules/boox-device';
import { dateKey, eventsInGrid } from './ical-calendar';
import { fullMonth, maximumZoom, type CalendarViewport } from './calendar-viewport';
import { RadicaleSettings } from './RadicaleSettings';
import { type useCalendarFile } from './use-calendar-file';

const weekdays = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const monthLabel = new Intl.DateTimeFormat(undefined, { month: 'long', year: 'numeric' });
const syncSteps = {
  preparing: { label: 'Preparing handwriting…', width: '10%' },
  waking: { label: 'Poking server…', width: '20%' },
  connecting: { label: 'Checking Radicale…', width: '40%' },
  downloading: { label: 'Downloading calendar…', width: '60%' },
  uploading: { label: 'Uploading handwriting…', width: '80%' },
  applying: { label: 'Updating this device…', width: '90%' },
} as const;

function getMonthKey(date: Date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`;
}

export function CalendarScreen({ calendarFile }: {
  calendarFile: ReturnType<typeof useCalendarFile>;
  onOpenPenTest: () => void;
}) {
  const { opened, open, newCalendar, saveCopy, busy, error, notice, saveStatus, syncProgress, syncFailed, connection, connect, sync } = calendarFile;
  const syncPhase = syncProgress?.phase;
  const syncStep = syncPhase ? syncSteps[syncPhase] : undefined;
  const [syncElapsed, setSyncElapsed] = useState(0);
  useEffect(() => {
    setSyncElapsed(0);
    if (!syncPhase) return;
    const started = Date.now();
    const timer = setInterval(() => setSyncElapsed(Math.floor((Date.now() - started) / 1000)), 5_000);
    return () => clearInterval(timer);
  }, [syncPhase, syncProgress?.current]);
  const elapsedLabel = syncElapsed < 60 ? `${syncElapsed}s`
    : `${Math.floor(syncElapsed / 60)}m ${String(syncElapsed % 60).padStart(2, '0')}s`;
  const syncLabel = syncStep && `${syncPhase === 'uploading' && syncProgress?.current
    ? `Uploading handwriting ${syncProgress.current} of ${syncProgress.total}…` : syncStep.label}${syncElapsed >= 10 ? ` · ${elapsedLabel}` : ''}`;
  const waitingForServer = syncPhase && ['waking', 'connecting', 'downloading', 'uploading'].includes(syncPhase);
  const [month, setMonth] = useState(() => opened?.month ?? new Date());
  const [showServer, setShowServer] = useState(false);
  const [showEvents, setShowEvents] = useState(false);
  const [viewport, setViewport] = useState<CalendarViewport>(fullMonth);
  const [eraseMode, setEraseMode] = useState(false);
  const [history, setHistory] = useState<InkHistory>();
  const [undoCount, setUndoCount] = useState(0);
  const [redoCount, setRedoCount] = useState(0);
  useEffect(() => { if (syncProgress) setEraseMode(false); }, [Boolean(syncProgress)]);
  const [zoom, panX, panY] = viewport;
  useEffect(() => { if (opened && !opened.stayOnMonth) setMonth(opened.month); }, [opened?.id, opened?.revision]);
  const [penStatus, setPenStatus] = useState<PenStatus>();
  const [mode] = useState<PenMode>(() => booxDevice?.getDeviceInfo().isBoox ? 'onyx-hardware' : 'android');
  const year = month.getFullYear();
  const index = month.getMonth();
  const key = getMonthKey(month);
  const pageKey = opened ? `${opened.id}/${key}` : undefined;
  const today = new Date();
  const firstWeekday = new Date(year, index, 1).getDay();
  const importedEvents = useMemo(() => showEvents && opened ? eventsInGrid(opened.calendar,
    new Date(year, index, 1 - firstWeekday), new Date(year, index, 43 - firstWeekday)) : undefined,
  [showEvents, opened?.calendar, year, index, firstWeekday]);
  const status = penStatus?.pageKey === pageKey ? penStatus : undefined;
  const statusMessage = BooxPenView ? status?.message ?? 'Loading ink…' : 'Pen available on Android';

  function moveMonth(offset: number) {
    setMonth((current) => new Date(current.getFullYear(), current.getMonth() + offset, 1));
  }

  return (
    <View style={styles.screen}>
      <View style={styles.toolbar}>
        <View style={styles.navigation}>
          <Button label="‹" accessibilityLabel="Previous month" onPress={() => moveMonth(-1)} />
          <Button label="›" accessibilityLabel="Next month" onPress={() => moveMonth(1)} />
          <Text accessibilityRole="header" style={styles.month}>{monthLabel.format(month)}</Text>
        </View>
        {BooxPenView && <View style={styles.navigation}>
          <View style={styles.navigation}>
            <Text style={[styles.toolLabel, !eraseMode && styles.selectedTool]}>Write</Text>
            <Switch accessibilityLabel="Erase whole strokes" value={eraseMode}
              disabled={!opened || Boolean(syncProgress)} onValueChange={setEraseMode}
              trackColor={{ false: '#777', true: '#222' }} thumbColor="#fff" />
            <Text style={[styles.toolLabel, eraseMode && styles.selectedTool]}>Erase strokes</Text>
          </View>
          <Button label="Undo" disabled={!opened || Boolean(syncProgress) || history?.pageKey !== pageKey || !history?.canUndo}
            onPress={() => setUndoCount(value => value + 1)} />
          <Button label="Redo" disabled={!opened || Boolean(syncProgress) || history?.pageKey !== pageKey || !history?.canRedo}
            onPress={() => setRedoCount(value => value + 1)} />
        </View>}
        <View style={styles.navigation}>
          <View style={styles.status}>
            <Text accessibilityLiveRegion="polite" style={styles.statusText} numberOfLines={2}>
              {syncLabel ?? saveStatus ?? error ?? notice ?? opened?.name ?? statusMessage}
            </Text>
            {opened && <Text numberOfLines={1} style={styles.statusText}>
              {syncProgress?.retrying ? 'Server is slow; trying again…'
                : waitingForServer && syncElapsed >= 15 ? 'Still waiting for the server…' : statusMessage}
            </Text>}
          </View>
          <Button label="New" accessibilityLabel="New calendar" onPress={newCalendar} disabled={busy} />
          <Button label="Open .ics" onPress={open} disabled={busy} />
          <Button label={saveStatus ? 'Saving…' : 'Save .ics'} onPress={saveCopy} disabled={busy || !opened} />
          {booxDevice && <Button label="Server" accessibilityLabel="Radicale settings" disabled={busy}
            onPress={() => setShowServer(true)} />}
          {booxDevice && (connection || syncStep) && (
            <Button label={syncStep ? 'Syncing…' : syncFailed ? 'Retry sync' : 'Sync now'}
              syncButton progress={syncStep?.width} onPress={sync} disabled={busy} />
          )}
          <Button label="Today" onPress={() => setMonth(new Date())} />
          <Button label={showEvents ? 'Hide events' : 'Show events'} onPress={() => setShowEvents(value => !value)} />
        </View>
      </View>
      {showServer && <RadicaleSettings saved={connection} onClose={() => setShowServer(false)}
        onConnect={(credentials, includeInk) => {
          setShowServer(false);
          connect(credentials, includeInk);
        }} />}

      <View style={styles.calendar}>
        <View style={styles.weekdays}>
          <View style={[styles.weekdayTrack, { width: `${zoom * 100}%`, left: `${-panX * 100}%` }]}>
            {weekdays.map((day) => <Text key={day} style={styles.weekday}>{day}</Text>)}
          </View>
        </View>
        <View style={styles.grid}>
          <View style={[styles.gridRows, { width: `${zoom * 100}%`, height: `${zoom * 100}%`,
            left: `${-panX * 100}%`, top: `${-panY * 100}%` }]} pointerEvents="none">
            {Array.from({ length: 6 }, (_, row) => (
              <View key={row} style={[styles.row, row > 0 && styles.rowRule]}>
                {Array.from({ length: 7 }, (_, column) => {
                  const date = new Date(year, index, row * 7 + column - firstWeekday + 1);
                  const inMonth = date.getMonth() === index;
                  const isToday = date.toDateString() === today.toDateString();
                  const titles = importedEvents?.get(dateKey(date))?.map((entry) => entry.title) ?? [];
                  return (
                    <View key={column} style={[styles.cell, column > 0 && styles.columnRule, !inMonth && styles.adjacent]}>
                      <Text style={[styles.date, { fontSize: 14 * Math.sqrt(zoom) }, !inMonth && styles.adjacentDate, isToday && styles.today]}>{date.getDate()}</Text>
                      {titles.slice(0, 3).map((title, itemIndex) => (
                        <Text key={itemIndex} numberOfLines={1} style={[styles.event, { fontSize: 12 * Math.sqrt(zoom) }]}>{title}</Text>
                      ))}
                      {titles.length > 3 && <Text style={styles.event}>+{titles.length - 3} more</Text>}
                    </View>
                  );
                })}
              </View>
            ))}
          </View>
          {BooxPenView && opened && (
            <BooxPenView key={opened.id} style={StyleSheet.absoluteFill} renderMode={mode} pageKey={pageKey} viewport={viewport}
              inkRevision={opened.revision} clearCount={0} pinchZoomLimit={maximumZoom}
              eraseMode={eraseMode} historyLocked={Boolean(syncProgress)} undoCount={undoCount} redoCount={redoCount}
              onHistoryChanged={({ nativeEvent }) => setHistory(nativeEvent)}
              onInkChanged={({ nativeEvent }) => calendarFile.updateStrokeIds(nativeEvent)}
              onViewportChange={({ nativeEvent }) => setViewport([nativeEvent.zoom, nativeEvent.panX, nativeEvent.panY])}
              onPenStatus={({ nativeEvent }) => setPenStatus(nativeEvent)} />
          )}
        </View>
      </View>
    </View>
  );
}

function Button({ label, accessibilityLabel = label, disabled, onPress, syncButton, progress }: {
  label: string;
  accessibilityLabel?: string;
  onPress: () => void;
  disabled?: boolean;
  syncButton?: boolean;
  progress?: (typeof syncSteps)[keyof typeof syncSteps]['width'];
}) {
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={accessibilityLabel} onPress={onPress}
      disabled={disabled} accessibilityState={{ disabled, busy: Boolean(progress) }}
      style={({ pressed }) => [styles.button, syncButton && styles.syncButton, pressed && styles.pressed,
        disabled && !progress && styles.disabled]}>
      <Text style={styles.buttonLabel}>{label}</Text>
      {progress && (
        <View pointerEvents="none" style={styles.progressTrack}>
          <View style={[styles.progressFill, { width: progress }]} />
        </View>
      )}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, paddingHorizontal: 12, paddingBottom: 8, backgroundColor: '#fff' },
  toolbar: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 12, paddingVertical: 6 },
  toolLabel: { color: '#555', fontSize: 14 },
  selectedTool: { color: '#111', fontWeight: '700' },
  navigation: { flexDirection: 'row', alignItems: 'center', gap: 8, flexShrink: 1 },
  month: { fontSize: 25, fontWeight: '700', color: '#151515', marginLeft: 6, flexShrink: 1 },
  status: { marginRight: 6, flexShrink: 1 },
  statusText: { fontSize: 12, lineHeight: 13, includeFontPadding: false, color: '#444' },
  button: { height: 42, minWidth: 44, paddingHorizontal: 10, alignItems: 'center', justifyContent: 'center', borderWidth: 1, borderRadius: 4, borderColor: '#777' },
  syncButton: { minWidth: 90 },
  progressTrack: { position: 'absolute', bottom: 3, left: 3, right: 3, height: 3, backgroundColor: '#bbb' },
  progressFill: { height: '100%', backgroundColor: '#292929' },
  buttonLabel: { fontSize: 15, fontWeight: '600', color: '#151515' },
  pressed: { backgroundColor: '#ddd' },
  disabled: { opacity: 0.5 },
  calendar: { flex: 1, borderWidth: 2, borderColor: '#292929' },
  weekdays: { height: 28, overflow: 'hidden', borderBottomWidth: 2, borderBottomColor: '#292929' },
  weekdayTrack: { position: 'absolute', top: 0, bottom: 0, flexDirection: 'row', alignItems: 'center' },
  weekday: { flex: 1, textAlign: 'center', color: '#333', fontSize: 13, fontWeight: '600' },
  grid: { flex: 1, overflow: 'hidden' },
  gridRows: { position: 'absolute' },
  row: { flex: 1, flexDirection: 'row' },
  rowRule: { borderTopWidth: 1.5, borderTopColor: '#3c3c3c' },
  columnRule: { borderLeftWidth: 1.5, borderLeftColor: '#3c3c3c' },
  cell: { flex: 1, paddingHorizontal: 6, paddingTop: 3, gap: 2 },
  adjacent: { backgroundColor: '#ccc' },
  date: { alignSelf: 'flex-start', minWidth: 22, paddingHorizontal: 3, textAlign: 'center', color: '#151515', fontSize: 14, fontWeight: '600' },
  adjacentDate: { opacity: 0.5 },
  today: { backgroundColor: '#181818', borderRadius: 3, color: '#fff' },
  event: { color: '#444', fontSize: 12, paddingLeft: 3 },
});
