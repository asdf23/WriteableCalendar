import { requireNativeView, requireOptionalNativeModule } from 'expo';
import { Platform, type ViewProps } from 'react-native';

export type PenMode = 'android' | 'onyx-app' | 'onyx-hardware';

export type PenStroke = {
  mode: PenMode;
  tool: string;
  clearCount: number;
  samples: { x: number; y: number; pressure: number; time: number }[];
};

export type PenStatus = { mode: PenMode; message: string; isError: boolean; pageKey: string };
export type InkHistory = { pageKey: string; canUndo: boolean; canRedo: boolean };
export type InkChange = { pageKey: string; addedIds: string[]; removedIds: string[] };

type PenViewProps = ViewProps & {
  renderMode: PenMode;
  clearCount: number;
  pageKey?: string;
  inkRevision?: number;
  viewport?: readonly [zoom: number, panX: number, panY: number];
  pinchZoomLimit?: number;
  eraseMode?: boolean;
  historyLocked?: boolean;
  undoCount?: number;
  redoCount?: number;
  onHistoryChanged?: (event: { nativeEvent: InkHistory }) => void;
  onInkChanged?: (event: { nativeEvent: InkChange }) => void;
  onPenStatus: (event: { nativeEvent: PenStatus }) => void;
  onStroke?: (event: { nativeEvent: PenStroke }) => void;
  onViewportChange?: (event: { nativeEvent: { zoom: number; panX: number; panY: number } }) => void;
};

type BooxDeviceInfo = {
  manufacturer: string;
  brand: string;
  model: string;
  androidVersion: string;
  isBoox: boolean;
};

type BooxDeviceModule = {
  getDeviceInfo(): BooxDeviceInfo;
  getMaxTouchPressure(): Promise<number>;
  takeIncomingCalendar(): string | null;
  readIncomingCalendar(uri: string): Promise<{ name: string; text: string }>;
  newCalendarId(): string;
  setInkEditingLocked(locked: boolean): Promise<void>;
  readCalendarInk(id: string): Promise<string>;
  readCalendarStrokeIds?(id: string): Promise<Record<string, string[]>>;
  importCalendarInk(id: string, ink: string, reconcileOrder: boolean): Promise<void>;
  saveCalendarCopy(name: string, text: string): Promise<boolean>;
  addListener(event: 'onCalendarReceived' | 'onCalendarWriting', callback: () => void): { remove(): void };
};

export const booxDevice =
  Platform.OS === 'android' ? requireOptionalNativeModule<BooxDeviceModule>('BooxDevice') : null;

export const BooxPenView = booxDevice ? requireNativeView<PenViewProps>('BooxDevice') : null;
