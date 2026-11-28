import type { MonthPage, Stroke } from '../src/analysis/types.ts'
import { validMonth } from '../src/analysis/calendar.ts'

interface Property { name: string; params: Record<string, string>; value: string }

function property(line: string): Property {
  const split = line.indexOf(':')
  if (split < 0) throw new Error('Invalid ICS content line.')
  const [name, ...parameters] = line.slice(0, split).split(';')
  return { name: name.toUpperCase(), value: line.slice(split + 1), params: Object.fromEntries(parameters.map(p => {
    const index = p.indexOf('=')
    return [p.slice(0, index).toUpperCase(), p.slice(index + 1).replace(/^"|"$/g, '')]
  })) }
}

// Deliberately a narrow reader for BOOX journals, not a general VEVENT parser.
// Component depth prevents properties of unrelated/nested components leaking in.
export function readPages(source: string): MonthPage[] {
  const lines = source.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\n[ \t]/g, '').split('\n')
  const stack: string[] = [], journals: Property[][] = []
  let calendarId: string | null = null
  let current: Property[] | null = null
  for (const line of lines) {
    if (!line) continue
    const p = property(line)
    if (p.name === 'BEGIN') {
      stack.push(p.value.toUpperCase())
      if (stack.join('/') === 'VCALENDAR/VJOURNAL') current = []
    } else if (p.name === 'END') {
      if (stack.at(-1) !== p.value.toUpperCase()) throw new Error('Unbalanced ICS component.')
      if (stack.join('/') === 'VCALENDAR/VJOURNAL' && current) { journals.push(current); current = null }
      stack.pop()
    } else if (stack.join('/') === 'VCALENDAR') {
      if (p.name === 'X-BOOX-CALENDAR-ID') calendarId = p.value
    } else if (stack.join('/') === 'VCALENDAR/VJOURNAL') current?.push(p)
  }
  if (stack.length || !lines.some(l => l.toUpperCase() === 'BEGIN:VCALENDAR')) throw new Error('Invalid ICS calendar.')
  const pages = journals.filter(j => j.some(p => p.name === 'X-BOOX-LANDSCAPE-MONTH')).map(j => {
    const get = (name: string) => j.filter(p => p.name === name)
    const months = get('X-BOOX-LANDSCAPE-MONTH')
    const month = months[0].value
    if (months.length !== 1 || !validMonth(month)) throw new Error('Invalid BOOX month marker.')
    const attachments = get('ATTACH').filter(p => p.params.FMTTYPE?.toLowerCase() === 'application/json' && p.params.ENCODING?.toUpperCase() === 'BASE64')
    if (attachments.length !== 1) throw new Error(`Expected one JSON BASE64 attachment for ${month}.`)
    const encoded = attachments[0].value
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(encoded) || encoded.length % 4 !== 0) throw new Error(`Invalid base64 for ${month}.`)
    const raw: unknown = JSON.parse(Buffer.from(encoded, 'base64').toString('utf8'))
    if (!Array.isArray(raw)) throw new Error(`Expected a stroke array for ${month}.`)
    const deletedIds = get('X-BOOX-DELETED-STROKE').map(p => p.value)
    if (deletedIds.some(id => !/^[a-z0-9-]{1,80}$/i.test(id))) throw new Error(`Invalid BOOX deletion for ${month}.`)
    const deleted = new Set(deletedIds)
    const warnings: string[] = []
    const ids = new Set<string>()
    const strokes: Stroke[] = raw.filter(s => !s || typeof s !== 'object' || !deleted.has(s.id)).map((s: unknown, sourceIndex) => {
      if (!s || typeof s !== 'object') throw new Error(`Invalid stroke ${sourceIndex + 1}.`)
      const { id, tool, samples } = s as Record<string, unknown>
      if (!['pen', 'mouse', 'finger', 'eraser'].includes(String(tool)) || !Array.isArray(samples) || !samples.length || samples.length % 4 || !samples.every(v => typeof v === 'number' && Number.isFinite(v))) {
        throw new Error(`Invalid samples/tool in ${month}, stroke ${sourceIndex + 1}.`)
      }
      const stableId = typeof id === 'string' && id.length ? id : null
      if (!stableId) warnings.push(`Stroke ${sourceIndex + 1} has no ID; index is only valid for this read.`)
      else if (ids.has(stableId)) warnings.push(`Duplicate stroke ID ${stableId}; membership is ambiguous. Indices distinguish this read only.`)
      else ids.add(stableId)
      const points = Array.from({ length: samples.length / 4 }, (_, i) => ({ x: samples[i * 4], y: samples[i * 4 + 1], pressure: samples[i * 4 + 2], time: samples[i * 4 + 3] }))
      if (points.some(p => p.x < 0 || p.x > 1 || p.y < 0 || p.y > 1)) warnings.push(`Stroke ${sourceIndex + 1} extends beyond the page; coordinates were preserved.`)
      if (points.some((p, i) => p.time <= 0 || (i > 0 && p.time < points[i - 1].time))) warnings.push(`Stroke ${sourceIndex + 1} has missing or reversed timestamps; temporal inference is uncertain.`)
      return { id: stableId, tool: tool as Stroke['tool'], sourceIndex, points }
    })
    const uid = get('UID')[0]?.value ?? null
    if (!uid) warnings.push('Page UID is missing.')
    if (!calendarId) warnings.push('Calendar ID is missing.')
    return { month, uid, calendarId, strokes, warnings }
  })
  const months = new Set<string>()
  for (const page of pages) {
    if (months.has(page.month)) throw new Error(`Multiple pages for ${page.month}; page selection is ambiguous.`)
    months.add(page.month)
  }
  return pages
}
