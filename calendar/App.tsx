import { useCallback, useEffect, useState } from 'react';
import { Pressable, StatusBar, StyleSheet, Text, View } from 'react-native';
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';

import { BooxPenView, booxDevice, type PenMode, type PenStatus, type PenStroke } from './modules/boox-device';
import { CalendarScreen } from './CalendarScreen';
import { useCalendarFile } from './use-calendar-file';

const modes: { id: PenMode; label: string }[] = [
  { id: 'onyx-hardware', label: 'Onyx hardware ink' },
  { id: 'onyx-app', label: 'Onyx callbacks' },
  { id: 'android', label: 'Android input' },
];

export default function App() {
  const [showPenTest, setShowPenTest] = useState(false);
  const returnToCalendar = useCallback(() => setShowPenTest(false), []);
  const calendarFile = useCalendarFile(returnToCalendar);

  return (
    <SafeAreaProvider>
      <StatusBar barStyle="dark-content" />
      <SafeAreaView style={styles.screen}>
        {showPenTest
          ? <PenTest onBack={returnToCalendar} />
          : <CalendarScreen calendarFile={calendarFile} onOpenPenTest={() => setShowPenTest(true)} />}
      </SafeAreaView>
    </SafeAreaProvider>
  );
}

function PenTest({ onBack }: { onBack: () => void }) {
  const [device] = useState(() => booxDevice?.getDeviceInfo());
  const [mode, setMode] = useState<PenMode>(device?.isBoox ? 'onyx-hardware' : 'android');
  const [status, setStatus] = useState<PenStatus>();
  const [clearCount, setClearCount] = useState(0);
  const [reading, setReading] = useState<{ count: number; stroke: PenStroke }>();
  const [maxPressure, setMaxPressure] = useState<number>();

  useEffect(() => {
    if (device?.isBoox && booxDevice) {
      let mounted = true;
      booxDevice.getMaxTouchPressure().then((value) => {
        if (mounted && Number.isFinite(value) && value > 0) setMaxPressure(value);
      }).catch(() => {});
      return () => { mounted = false; };
    }
  }, [device]);

  function selectMode(nextMode: PenMode) {
    if (nextMode === mode) return;
    setMode(nextMode);
    setStatus(undefined);
    setReading(undefined);
  }

  function clearInk() {
    setClearCount((count) => count + 1);
    setReading(undefined);
  }

  const stroke = reading?.stroke;
  const lastSample = stroke?.samples.at(-1);
  const peakPressure = stroke?.samples.reduce((peak, sample) => Math.max(peak, sample.pressure), 0);

  return (
    <View style={styles.content}>
      <View style={styles.padHeader}>
        <View>
          <Text accessibilityRole="header" style={styles.title}>BOOX Pen Test</Text>
          <Text style={styles.body}>
            {device ? `${device.manufacturer} ${device.model} · Android ${device.androidVersion}` : 'Android build required for pen input.'}
          </Text>
        </View>
        <Control label="Calendar" onPress={onBack} />
      </View>

      <View style={styles.controls}>
        {modes.map(({ id, label }) => (
          <Control key={id} label={label} selected={id === mode} onPress={() => selectMode(id)}
            disabled={!BooxPenView || (id !== 'android' && !device?.isBoox)} />
        ))}
      </View>

      <View style={styles.padHeader}>
        <Text accessibilityRole="header" style={styles.heading}>Writing area</Text>
        <Control label="Clear" onPress={clearInk} disabled={!BooxPenView} />
      </View>

      <View style={styles.pad}>
        {BooxPenView ? (
          <BooxPenView style={styles.nativePad} renderMode={mode} clearCount={clearCount}
            onPenStatus={({ nativeEvent }) => setStatus(nativeEvent)}
            onStroke={({ nativeEvent }) => {
              if (nativeEvent.mode !== mode || nativeEvent.clearCount !== clearCount) return;
              setReading((previous) => ({ count: (previous?.count ?? 0) + 1, stroke: nativeEvent }));
            }} />
        ) : (
          <Text style={styles.preview}>Connect a BOOX and launch the Android debug build to try the pen.</Text>
        )}
      </View>

      <View style={styles.diagnostics}>
        <Text accessibilityLiveRegion="polite" style={styles.heading}>
          {BooxPenView ? (status?.mode === mode ? status.message : 'Opening input…') : 'Preview'}
        </Text>
        {!status?.isError && BooxPenView && (
          <Text style={styles.body}>
            {stroke && lastSample && peakPressure !== undefined
              ? `${reading.count} strokes · ${stroke.tool} · ${stroke.samples.length} samples · Peak pressure ${peakPressure.toFixed(3)}\nEnd point ${lastSample.x.toFixed(0)}, ${lastSample.y.toFixed(0)} px`
              : 'Write a stroke and lift the pen to see the samples.'}
          </Text>
        )}
        {mode !== 'android' && maxPressure !== undefined && (
          <Text style={styles.body}>SDK pressure limit {maxPressure}</Text>
        )}
      </View>
    </View>
  );
}

function Control({ label, selected, disabled, onPress }: {
  label: string;
  selected?: boolean;
  disabled?: boolean;
  onPress: () => void;
}) {
  return (
    <Pressable accessibilityRole="button" accessibilityState={{ selected, disabled }}
      disabled={disabled} onPress={onPress}
      style={({ pressed }) => [styles.button, selected && styles.selected, disabled && styles.disabled,
        pressed && styles.pressed]}>
      <Text style={[styles.buttonLabel, selected && !disabled && styles.selectedLabel]}>{label}</Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: '#f3f2ee' },
  content: { flex: 1, width: '100%', maxWidth: 860, alignSelf: 'center', padding: 20, gap: 14 },
  title: { color: '#141414', fontSize: 34, fontWeight: '700', marginBottom: 4 },
  body: { color: '#383838', fontSize: 15, lineHeight: 22 },
  heading: { color: '#141414', fontSize: 16, fontWeight: '700' },
  controls: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  padHeader: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  pad: { flex: 1, borderWidth: 1, borderColor: '#202020', backgroundColor: '#fff' },
  nativePad: { flex: 1 },
  preview: { alignSelf: 'center', margin: 24, color: '#383838', fontSize: 16, textAlign: 'center' },
  diagnostics: { height: 112, gap: 4 },
  button: {
    minHeight: 44, justifyContent: 'center', borderWidth: 1, borderColor: '#242424',
    borderRadius: 6, paddingHorizontal: 12, backgroundColor: '#fff',
  },
  buttonLabel: { color: '#141414', fontSize: 14, fontWeight: '600' },
  selected: { backgroundColor: '#141414' },
  selectedLabel: { color: '#fff' },
  disabled: { opacity: 0.45 },
  pressed: { opacity: 0.7 },
});
