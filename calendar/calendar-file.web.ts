import * as DocumentPicker from 'expo-document-picker';

const storageKey = 'boox-landscape-calendar';

export async function pickCalendarFile() {
  const pick = await DocumentPicker.getDocumentAsync({ multiple: false, base64: false });
  if (pick.canceled) return null;
  const file = pick.assets[0]?.file;
  if (!file) throw new Error('Could not read the selected file.');
  if (file.size > 16 * 1024 * 1024) throw new Error('This calendar file is too large.');
  return { name: file.name, text: await file.text() };
}

export async function loadCalendarFile(): Promise<{ name: string; text: string } | null> {
  const snapshot = localStorage.getItem(storageKey);
  return snapshot ? JSON.parse(snapshot) : null;
}

export async function saveCalendarFile(calendar: { name: string; text: string }) {
  localStorage.setItem(storageKey, JSON.stringify(calendar));
}

export async function downloadCalendarCopy(name: string, text: string) {
  const url = URL.createObjectURL(new Blob([text], { type: 'text/calendar' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  return true;
}
