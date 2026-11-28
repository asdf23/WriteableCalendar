import { File, Paths } from 'expo-file-system';

import { booxDevice } from './modules/boox-device';

export type CalendarFile = { name: string; text: string };

export async function pickCalendarFile(): Promise<CalendarFile | null> {
  // The file provider may advertise .ics files as plain text or generic data.
  const pick = await File.pickFileAsync();
  if (pick.canceled) return null;
  const file = pick.result;
  if (file.size > 16 * 1024 * 1024) throw new Error('This calendar file is too large.');
  return { name: file.name || 'Calendar.ics', text: await file.text() };
}

export async function loadCalendarFile(): Promise<CalendarFile | null> {
  const file = new File(Paths.document, 'landscape-calendar.json');
  return file.exists ? JSON.parse(await file.text()) : null;
}

export async function saveCalendarFile(calendar: CalendarFile) {
  const next = new File(Paths.document, 'landscape-calendar.tmp');
  next.create({ overwrite: true });
  next.write(JSON.stringify(calendar));
  await next.move(new File(Paths.document, 'landscape-calendar.json'), { overwrite: true });
}

export async function downloadCalendarCopy(name: string, text: string, onWriting: () => void) {
  if (!booxDevice) throw new Error('Saving a calendar requires the Android build.');
  const subscription = booxDevice.addListener('onCalendarWriting', onWriting);
  try {
    return await booxDevice.saveCalendarCopy(name, text);
  } finally {
    subscription.remove();
  }
}
