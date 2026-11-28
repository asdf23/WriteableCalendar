export const DEFAULT_TEMPORAL_GAP_MS = 4000
export const MAX_TEMPORAL_GAP_MS = 120000
export const TIME_GAP_STEPS_MS = [0, 100, 250, 500, 1000, 2000, 4000, 8000, 15000, 30000, 60000, 120000] as const
export interface GroupingOptions { temporalGapMs?: number }
export function validTemporalGap(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= MAX_TEMPORAL_GAP_MS
}
export function formatTemporalGap(value: number) {
  return value === 0 ? 'No pause' : value < 1000 ? `${value} ms` : value < 60000 ? `${value / 1000} second${value === 1000 ? '' : 's'}` : `${value / 60000} minute${value === 60000 ? '' : 's'}`
}
