import type { Cell } from './types.ts'

export function validMonth(month: string): boolean {
  return /^(?!0000)\d{4}-(0[1-9]|1[0-2])$/.test(month)
}

// This fixture is the BOOX landscape format, NOT the newer portrait app format.
// CalendarScreen.tsx uses Sunday-first, always six rows; normalized ink spans
// the grid itself, excluding its toolbar and weekday strip. Use UTC for labels.
export function calendarCells(month: string): Cell[] {
  if (!validMonth(month)) throw new Error('Month must be YYYY-MM.')
  const first = new Date(`${month}-01T00:00:00Z`)
  return Array.from({ length: 42 }, (_, index) => {
    const date = new Date(first)
    date.setUTCDate(1 - first.getUTCDay() + index)
    return {
      date: date.toISOString().slice(0, 10), inMonth: date.toISOString().startsWith(month),
      row: Math.floor(index / 7), column: index % 7,
      x: (index % 7) / 7, y: Math.floor(index / 7) / 6, width: 1 / 7, height: 1 / 6,
    }
  })
}
