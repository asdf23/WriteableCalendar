import type { EventForm, ReviewEvent } from '../src/review/types.ts'

export const provenanceProperty = 'X-STROKEBRIDGE-SOURCE'
export interface Provenance { v: 1; calendarId: string; pageUid: string; month: string; strokeIds: string[] }
interface ContentLine { raw: string; text: string; start: number; end: number }
export function contentLines(source: string): ContentLine[] {
  const lines: ContentLine[] = []
  for (const match of source.matchAll(/[^\r\n]*(?:\r\n|\n|$)/g)) {
    if (!match[0]) continue
    const raw = match[0], start = match.index!, text = raw.replace(/\r?\n$/, '')
    if (/^[ \t]/.test(text) && lines.length) {
      const last = lines.at(-1)!
      last.raw += raw; last.text += text.slice(1); last.end = start + raw.length
    } else lines.push({ raw, text, start, end: start + raw.length })
  }
  return lines
}
export const escapeText = (value: string) => value.replace(/\\/g, '\\\\').replace(/\r\n|\r|\n/g, '\\n').replace(/,/g, '\\,').replace(/;/g, '\\;')
export const unescapeText = (value: string) => value.replace(/\\([nN,;\\])/g, (_, c: string) => /n/i.test(c) ? '\n' : c)
export function foldLine(line: string) {
  let result = '', part = ''
  for (const char of line) {
    if (Buffer.byteLength(part + char) > 75) { result += part + '\r\n'; part = ' ' }
    part += char
  }
  return result + part
}
export function serializeProvenance(source: Provenance) {
  // Unknown X-properties otherwise default to an opaque type in ical.js;
  // declare TEXT so escaped JSON commas/semicolons are decoded by clients.
  return foldLine(`${provenanceProperty};VALUE=TEXT:${escapeText(JSON.stringify(source))}`) + '\r\n'
}
export function eventBlocks(source: string) {
  const stack: string[] = [], blocks: { start: number; end: number; raw: string; lines: ContentLine[] }[] = []
  let start: ContentLine | undefined, current: ContentLine[] = []
  for (const line of contentLines(source)) {
    const text = line.text.replace(/^\uFEFF/, '')
    if (text.toUpperCase() === 'BEGIN:VEVENT' && stack.join('/') === 'VCALENDAR') { start = line; current = [] }
    if (start && stack.length <= 2) current.push(line)
    if (/^BEGIN:/i.test(text)) stack.push(text.slice(6).toUpperCase())
    if (/^END:/i.test(text)) {
      if (text.toUpperCase() === 'END:VEVENT' && stack.join('/') === 'VCALENDAR/VEVENT' && start) {
        blocks.push({ start: start.start, end: line.end, raw: source.slice(start.start, line.end), lines: current }); start = undefined
      }
      stack.pop()
    }
  }
  return blocks
}
export function eventProperties(lines: ContentLine[]) {
  return lines.flatMap(l => {
    const at = l.text.indexOf(':')
    if (at < 0) return []
    return [{ name: l.text.slice(0, at).split(';')[0].toUpperCase(), header: l.text.slice(0, at), value: l.text.slice(at + 1) }]
  })
}
export function readEvents(source: string): ReviewEvent[] {
  const events = eventBlocks(source).map(b => {
    const props = eventProperties(b.lines)
    const get = (key: string) => props.find(p => p.name === key)?.value ?? ''
    const uid = unescapeText(get('UID'))
    let details: EventForm | undefined
    try {
      const start = get('DTSTART'), end = get('DTEND')
      const allDay = /^\d{8}$/.test(start)
      const iso = (v: string) => `${v.slice(0, 4)}-${v.slice(4, 6)}-${v.slice(6, 8)}` + (allDay ? '' : `T${v.slice(9, 11)}:${v.slice(11, 13)}`)
      const header = props.find(p => p.name === 'DTSTART')?.header ?? ''
      const zone = /(?:^|;)TZID=(?:"([^"]+)"|([^;]+))/i.exec(header)
      const endZone = /(?:^|;)TZID=(?:"([^"]+)"|([^;]+))/i.exec(props.find(p => p.name === 'DTEND')?.header ?? '')
      const sameZone = start.endsWith('Z') && end.endsWith('Z') || !start.endsWith('Z') && !end.endsWith('Z') && zone && (zone[1] || zone[2]) === (endZone?.[1] || endZone?.[2])
      if (!get('DURATION') && (allDay && /^\d{8}$/.test(end || start) || !allDay && /^\d{8}T\d{4}00Z?$/.test(start) && /^\d{8}T\d{4}00Z?$/.test(end) && sameZone)) {
        let last = iso(end || start)
        if (allDay && end) { const date = new Date(last + 'T00:00:00Z'); date.setUTCDate(date.getUTCDate() - 1); last = date.toISOString().slice(0, 10) }
        details = validateEvent({ title: unescapeText(get('SUMMARY')) || '(Untitled event)', allDay, start: iso(start), end: last, timezone: allDay || start.endsWith('Z') ? 'UTC' : zone![1] || zone![2], description: unescapeText(get('DESCRIPTION')) })
      }
    } catch { /* Unsupported event dates remain attachable, never guessed for editing. */ }
    return { uid, title: unescapeText(get('SUMMARY')) || '(Untitled event)', start: get('DTSTART'), end: get('DTEND'), origin: 'source' as const,
      details,
      attachable: Boolean(uid && get('DTSTART')) && !props.some(p => ['RRULE', 'RDATE', 'RECURRENCE-ID'].includes(p.name)) && get('STATUS').toUpperCase() !== 'CANCELLED' }
  })
  return events.map(e => ({ ...e, attachable: e.attachable && events.filter(other => other.uid === e.uid).length === 1 }))
}
// Only these top-level fields are edited. Alarms, unknown properties, UID,
// timezone components and all journal bytes remain intact.
const editableFields = new Set(['SUMMARY', 'DTSTART', 'DTEND', 'DURATION', 'DESCRIPTION'])
export function eventFieldLines(raw: string) {
  const block = eventBlocks(`BEGIN:VCALENDAR\r\n${raw}END:VCALENDAR\r\n`)[0]
  return block ? block.lines.filter(l => editableFields.has(l.text.split(/[;:]/)[0].toUpperCase())).map(l => l.text).sort() : []
}
export function patchEvent(raw: string, uid: string, form: EventForm, timestamp: string) {
  const block = eventBlocks(`BEGIN:VCALENDAR\r\n${raw}END:VCALENDAR\r\n`)[0]
  if (!block) throw new Error('Cannot edit this VEVENT.')
  const replaced = new Set([...editableFields, 'DTSTAMP', 'LAST-MODIFIED', 'SEQUENCE'])
  const offsets = new Set(block.lines.filter(l => replaced.has(l.text.split(/[;:]/)[0].toUpperCase())).map(l => l.start - block.start))
  const cleaned = contentLines(raw).filter(l => !offsets.has(l.start)).map(l => l.raw).join('')
  const lines = contentLines(serializeEvent(uid, form, timestamp)).filter(l => !/^(BEGIN|END|UID):/i.test(l.text)).map(l => l.raw).join('')
  const sequence = Number(eventProperties(block.lines).find(p => p.name === 'SEQUENCE')?.value ?? 0)
  return cleaned.replace(/^END:VEVENT/im, () => lines + `LAST-MODIFIED:${timestamp}\r\nSEQUENCE:${Number.isSafeInteger(sequence) ? sequence + 1 : 1}\r\nEND:VEVENT`)
}
export function readProvenance(source: string): { eventUid: string; source: Provenance }[] {
  return eventBlocks(source).flatMap(b => {
    const props = eventProperties(b.lines), uid = unescapeText(props.find(p => p.name === 'UID')?.value ?? '')
    return props.filter(p => p.name === provenanceProperty).flatMap(p => {
      try {
        const data = JSON.parse(unescapeText(p.value)) as Provenance
        if (data.v !== 1 || !data.calendarId || !data.pageUid || !/^\d{4}-\d{2}$/.test(data.month) || !Array.isArray(data.strokeIds) || !data.strokeIds.every(id => typeof id === 'string' && id)) return []
        return [{ eventUid: uid, source: data }]
      } catch { return [] }
    })
  })
}
function validDate(value: string) {
  return /^(?!0000)\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value
}
// Resolve IANA wall time without assuming the Node host timezone. Gaps and
// repeated DST times require the user to enter an unambiguous time (or UTC).
const resolvedTimes = new Map<string, string>()
export function utcTime(value: string, timezone: string) {
  if (!/^(?!0000)\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(value) || !validDate(value.slice(0, 10))) throw new Error('Use a valid date and time.')
  const target = Date.parse(value + ':00Z')
  if (!Number.isFinite(target) || new Date(target).toISOString().slice(0, 16) !== value) throw new Error('Invalid time.')
  const key = JSON.stringify([value, timezone]), cached = resolvedTimes.get(key)
  if (cached) return cached
  const formatter = new Intl.DateTimeFormat('sv-SE', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
  const matches: number[] = []
  for (let offset = -14 * 60; offset <= 14 * 60; offset += 15) {
    const date = target + offset * 60000
    if (formatter.format(date).replace(' ', 'T') === value) matches.push(date)
  }
  if (matches.length !== 1) throw new Error('This time is skipped or repeated by daylight saving. Choose another time, or enter it in UTC.')
  const result = new Date(matches[0]).toISOString().replace(/[-:]/g, '').replace('.000', '')
  if (resolvedTimes.size >= 512) resolvedTimes.delete(resolvedTimes.keys().next().value!)
  resolvedTimes.set(key, result)
  return result
}
export function validateEvent(input: EventForm): EventForm {
  if (!input || typeof input.title !== 'string' || !input.title.trim() || input.title.length > 500 || typeof input.description !== 'string' || input.description.length > 20000 || typeof input.allDay !== 'boolean' || typeof input.timezone !== 'string' || typeof input.start !== 'string' || typeof input.end !== 'string') throw new Error('Complete the event title, dates and details.')
  if ([...input.title + input.description].some(c => c.charCodeAt(0) === 127 || c.charCodeAt(0) < 32 && !['\n', '\r', '\t'].includes(c))) throw new Error('Unsupported control character in event text.')
  if (input.allDay) {
    if (!validDate(input.start) || !validDate(input.end) || input.end < input.start) throw new Error('End date must be on or after the start date.')
    if (input.end === '9999-12-31') throw new Error('Choose a last day before 9999-12-31 so the exclusive ICS end date can be represented.')
  } else {
    if (utcTime(input.end, input.timezone) <= utcTime(input.start, input.timezone)) throw new Error('End time must be after the start time.')
  }
  return { title: input.title.trim(), allDay: input.allDay, start: input.start, end: input.end, timezone: input.timezone, description: input.description }
}
export function serializeEvent(uid: string, form: EventForm, timestamp: string) {
  const lines = ['BEGIN:VEVENT', `UID:${escapeText(uid)}`, `DTSTAMP:${timestamp}`, `SUMMARY:${escapeText(form.title)}`]
  if (form.allDay) {
    const end = new Date(form.end + 'T00:00:00Z'); end.setUTCDate(end.getUTCDate() + 1)
    lines.push(`DTSTART;VALUE=DATE:${form.start.replaceAll('-', '')}`, `DTEND;VALUE=DATE:${end.toISOString().slice(0, 10).replaceAll('-', '')}`)
  } else lines.push(`DTSTART:${utcTime(form.start, form.timezone)}`, `DTEND:${utcTime(form.end, form.timezone)}`)
  if (form.description) lines.push(`DESCRIPTION:${escapeText(form.description)}`)
  lines.push('END:VEVENT')
  return lines.map(foldLine).join('\r\n') + '\r\n'
}
