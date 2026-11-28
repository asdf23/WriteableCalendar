import type ICAL from 'ical.js';

type Component = InstanceType<typeof ICAL.Component>;
export type StrokeBridgeSource = { calendarId: string; pageUid: string; month: string; uniqueIds: Set<string> };
function uniqueIds(ids: string[]) {
  const counts = new Map<string, number>();
  for (const id of ids) counts.set(id, (counts.get(id) ?? 0) + 1);
  return new Set([...counts].filter(([, count]) => count === 1).map(([id]) => id));
}

// Native BOOX caches the calendar without journals, keeping ink in SQLite.
// Its exported page UIDs are canonical; this snapshot reads IDs only on load.
export function nativeStrokeBridgeSources(calendarId: string, pages: Record<string, string[]>): StrokeBridgeSource[] {
  return Object.entries(pages).filter(([month, ids]) => /^\d{4}-(0[1-9]|1[0-2])$/.test(month) && Array.isArray(ids) && ids.every(id => typeof id === 'string')).map(([month, ids]) => ({ calendarId, pageUid: `${calendarId}-${month}@boox-calendar`, month, uniqueIds: uniqueIds(ids) }));
}

// Portable VEVENT contract shared with StrokeBridge's local ICS export.
// Fail open: malformed, missing or ambiguous sources leave the label visible.
// Source ink rendering is independent of this presentation-only decision.
export function strokeBridgeSources(calendar: Component, month?: string): StrokeBridgeSource[] {
  if (!month) return [];
  const calendarId = calendar.getFirstPropertyValue('x-boox-calendar-id');
  if (typeof calendarId !== 'string') return [];
  return calendar.getAllSubcomponents('vjournal').filter(page => page.getFirstPropertyValue('x-boox-landscape-month') === month).flatMap(page => {
    const uid = page.getFirstPropertyValue('uid');
    if (typeof uid !== 'string' || calendar.getAllSubcomponents('vjournal').filter(p => p.getFirstPropertyValue('uid') === uid).length !== 1) return [];
    try {
      const deleted = new Set(page.getAllProperties('x-boox-deleted-stroke').map(property => property.getFirstValue()));
      const attachment = page.getFirstPropertyValue('attach') as { decodeValue?: () => string } | null;
      const strokes: unknown = JSON.parse(attachment?.decodeValue?.() ?? 'null');
      if (!Array.isArray(strokes)) return [];
      const counts = new Map<string, number>();
      for (const s of strokes) if (s && typeof s.id === 'string' && s.tool !== 'eraser' && !deleted.has(s.id)) counts.set(s.id, (counts.get(s.id) ?? 0) + 1);
      return [{ calendarId, pageUid: uid, month, uniqueIds: new Set([...counts].filter(([, count]) => count === 1).map(([id]) => id)) }];
    } catch { return []; }
  });
}

export function suppressStrokeBridgeEvent(event: Component, sources: ReturnType<typeof strokeBridgeSources>) {
  return event.getAllProperties('x-strokebridge-source').some(property => {
    try {
      const value = property.getFirstValue();
      if (typeof value !== 'string') return false;
      const marker = JSON.parse(value);
      if (marker.v !== 1 || !Array.isArray(marker.strokeIds) || !marker.strokeIds.length || !marker.strokeIds.every((id: unknown) => typeof id === 'string')) return false;
      return sources.some(source => marker.calendarId === source.calendarId && marker.pageUid === source.pageUid && marker.month === source.month && marker.strokeIds.every((id: string) => source.uniqueIds.has(id)));
    } catch { return false; }
  });
}
