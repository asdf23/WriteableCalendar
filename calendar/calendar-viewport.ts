export type CalendarViewport = readonly [zoom: number, panX: number, panY: number];

export const fullMonth: CalendarViewport = [1, 0, 0];
export const maximumZoom = 4;

function clampPan(pan: number, zoom: number) {
  return Math.max(0, Math.min(zoom - 1, pan));
}

export function zoomViewport([zoom, x, y]: CalendarViewport, steps: number): CalendarViewport {
  const next = Math.max(1, Math.min(maximumZoom, zoom + steps));
  return [next, clampPan((x + 0.5) * next / zoom - 0.5, next), clampPan((y + 0.5) * next / zoom - 0.5, next)];
}

export function panViewport([zoom, x, y]: CalendarViewport, dx: number, dy: number): CalendarViewport {
  return [zoom, clampPan(x + dx, zoom), clampPan(y + dy, zoom)];
}
