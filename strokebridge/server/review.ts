import { createHash, randomUUID } from 'node:crypto'
import { mkdir, open, readFile, rename, unlink } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import type { MonthPage, Stroke } from '../src/analysis/types.ts'
import type { Association, EventForm, ReviewCommand, ReviewEvent, ReviewState } from '../src/review/types.ts'
import { contentLines, eventBlocks, eventFieldLines, eventProperties, patchEvent, provenanceProperty, readEvents, readProvenance, serializeEvent, serializeProvenance, unescapeText, validateEvent } from './events.ts'

interface LocalEvent { calendarId: string; uid: string; details: EventForm; timestamp: string; sourceEventHash?: string; editedEventHash?: string }
interface Store {
  schemaVersion: 1
  revision: number
  initializedCalendars: string[]
  events: LocalEvent[]
  associations: Association[]
  requests: Record<string, string>
}
export class ReviewError extends Error {
  status: number
  constructor(status: number, message: string) { super(message); this.status = status }
}
const fingerprint = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
export const strokeHash = (s: Stroke) => fingerprint({ tool: s.tool, points: s.points })
const samePage = (a: Association, p: MonthPage) => a.calendarId === p.calendarId && a.pageUid === p.uid && a.month === p.month
const nonempty = (value: unknown): value is string => typeof value === 'string' && value.length > 0
export function uniqueStroke(page: MonthPage, id: string) {
  const strokes = page.strokes.filter(s => s.id === id)
  return strokes.length === 1 && strokes[0].tool !== 'eraser' ? strokes[0] : null
}
function identityReady(page: MonthPage, pages: MonthPage[]) {
  return Boolean(page.calendarId && page.uid && pages.filter(p => p.uid === page.uid).length === 1)
}
async function readStore(path: string): Promise<Store> {
  try {
    const state = JSON.parse(await readFile(path, 'utf8')) as Store
    const invalid = () => new Error('Unsupported or damaged review store. Restore a valid sidecar; it will not be overwritten.')
    if (!state || state.schemaVersion !== 1 || !Number.isSafeInteger(state.revision) || state.revision < 0 || !Array.isArray(state.events) || !Array.isArray(state.associations) || !Array.isArray(state.initializedCalendars) || !state.initializedCalendars.every(nonempty) || !state.requests || typeof state.requests !== 'object' || Array.isArray(state.requests) || !Object.values(state.requests).every(h => typeof h === 'string' && /^[a-f0-9]{64}$/.test(h))) throw invalid()
    for (const event of state.events) {
      if (!event || !nonempty(event.calendarId) || !nonempty(event.uid) || !/^\d{8}T\d{6}Z$/.test(event.timestamp)) throw invalid()
      try { validateEvent(event.details) } catch { throw invalid() }
    }
    const identities = state.associations.map(a => {
      if (!a || ![a.calendarId, a.pageUid, a.month, a.strokeId, a.eventUid].every(nonempty) || !/^\d{4}-(0[1-9]|1[0-2])$/.test(a.month) || !/^[a-f0-9]{64}$/.test(a.strokeHash)) throw invalid()
      return JSON.stringify([a.calendarId, a.pageUid, a.month, a.strokeId])
    })
    if (new Set(identities).size !== identities.length || new Set(state.events.map(e => JSON.stringify([e.calendarId, e.uid]))).size !== state.events.length) throw invalid()
    return state
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    return { schemaVersion: 1, revision: 0, initializedCalendars: [], events: [], associations: [], requests: {} }
  }
}
function importMarkers(state: Store, source: string, pages: MonthPage[], retainUnavailable = false) {
  const ids = new Set(pages.flatMap(page => page.calendarId && !state.initializedCalendars.includes(page.calendarId) ? [page.calendarId] : []))
  if (!ids.size) return
  const events = readEvents(source)
  const incoming: Association[] = []
  for (const marker of readProvenance(source)) {
    if (!ids.has(marker.source.calendarId)) continue
    const p = pages.find(p => p.calendarId === marker.source.calendarId && p.uid === marker.source.pageUid && p.month === marker.source.month)
    if (!p || !events.some(e => e.uid === marker.eventUid && e.attachable)) continue
    for (const strokeId of new Set(marker.source.strokeIds)) {
      const stroke = uniqueStroke(p, strokeId)
      if (stroke || retainUnavailable) incoming.push({ calendarId: p.calendarId!, pageUid: p.uid!, month: p.month, strokeId, eventUid: marker.eventUid, strokeHash: stroke ? strokeHash(stroke) : '' })
    }
  }
  // Conflicting provenance is unresolved, never an implicit reassignment.
  state.associations.push(...incoming.filter(a => incoming.filter(b => b.calendarId === a.calendarId && b.pageUid === a.pageUid && b.month === a.month && b.strokeId === a.strokeId).length === 1))
  state.initializedCalendars.push(...ids)
}
function availableEvents(state: Store, source: string, calendarId: string | null): ReviewEvent[] {
  const originals = readEvents(source), blocks = eventBlocks(source)
  const events = originals.map((event, i) => {
    const saved = state.events.find(e => e.calendarId === calendarId && e.uid === event.uid && e.sourceEventHash)
    if (!saved) return event
    const current = fingerprint(eventFieldLines(blocks[i].raw))
    if (current !== saved.sourceEventHash && current !== saved.editedEventHash) return { ...event, editConflict: true }
    return { ...event, title: saved.details.title, start: saved.details.start, end: saved.details.end, origin: 'local' as const, details: saved.details }
  })
  return [...events, ...state.events.filter(e => e.calendarId === calendarId && !e.sourceEventHash && !events.some(s => s.uid === e.uid)).map(e => ({ uid: e.uid, title: e.details.title, start: e.details.start, end: e.details.end, origin: 'local' as const, attachable: true, details: e.details }))]
}
function view(state: Store, source: string, page: MonthPage, pages: MonthPage[], events = availableEvents(state, source, page.calendarId)): ReviewState {
  return { revision: state.revision, identityReady: identityReady(page, pages), events: events.map(event => ({ ...event })),
    associations: state.associations.filter(a => samePage(a, page)).map(a => {
      const matches = page.strokes.filter(s => s.id === a.strokeId)
      return { ...a, status: matches.length === 0 ? 'missing' : matches.length !== 1 || matches[0].tool === 'eraser' ? 'ambiguous' : strokeHash(matches[0]) !== a.strokeHash ? 'changed' : 'present' }
    }) }
}
export async function loadReview(path: string, source: string, page: MonthPage, pages: MonthPage[]) {
  const state = await readStore(path)
  importMarkers(state, source, pages)
  return view(state, source, page, pages)
}
// One metadata read per workspace. A null path deliberately uses only portable
// CalDAV provenance; a local sidecar must never override the server's decisions.
export async function loadReviews(path: string | null, source: string, pages: MonthPage[]) {
  const state: Store = path ? await readStore(path) : { schemaVersion: 1, revision: 0, initializedCalendars: [], events: [], associations: [], requests: {} }
  importMarkers(state, source, pages, path === null)
  const events = new Map<string | null, ReviewEvent[]>()
  return pages.map(page => {
    if (!events.has(page.calendarId)) events.set(page.calendarId, availableEvents(state, source, page.calendarId))
    return view(state, source, page, pages, events.get(page.calendarId)!)
  })
}
export async function commitReview(path: string, sourcePath: string, source: string, sha: string, page: MonthPage, pages: MonthPage[], command: ReviewCommand) {
  if (resolve(path) === resolve(sourcePath)) throw new Error('Review store must be separate from the source ICS.')
  if (!command || !/^[a-zA-Z0-9-]{16,100}$/.test(command.requestId) || !Number.isSafeInteger(command.revision) || !Array.isArray(command.strokeIds) || (!command.strokeIds.length && !['replace', 'update'].includes(command.action)) || command.strokeIds.length > 10000 || !command.strokeIds.every(id => typeof id === 'string' && id.length <= 500) || new Set(command.strokeIds).size !== command.strokeIds.length || !['create', 'attach', 'detach', 'replace', 'update'].includes(command.action)) throw new ReviewError(400, 'Invalid review command or stroke selection.')
  await mkdir(dirname(path), { recursive: true })
  let lock
  try { lock = await open(path + '.lock', 'wx', 0o600) } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new ReviewError(409, 'Another commit holds the review store lock. Retry shortly; after a crashed server, remove the sidecar .lock file.')
    throw error
  }
  try {
    const state = await readStore(path)
    importMarkers(state, source, pages)
    const payloadHash = fingerprint({ calendarId: page.calendarId, pageUid: page.uid, month: page.month, command })
    if (Object.hasOwn(state.requests, command.requestId)) {
      if (state.requests[command.requestId] !== payloadHash) throw new ReviewError(409, 'This request ID has already been used for different changes.')
      return view(state, source, page, pages)
    }
    if (state.revision !== command.revision) throw new ReviewError(409, 'Review changed in another tab. Reload before committing.')
    if (command.sourceSha256 !== sha || createHash('sha256').update(await readFile(sourcePath)).digest('hex') !== sha) throw new ReviewError(409, 'Source ICS changed. Reload and review the new strokes before committing.')
    if (!identityReady(page, pages)) throw new ReviewError(400, 'Unique calendar and page identities are required to confirm associations.')
    for (const id of command.strokeIds) {
      if (!uniqueStroke(page, id) && !(command.action === 'detach' && state.associations.some(a => samePage(a, page) && a.strokeId === id))) throw new ReviewError(400, 'Selected stroke IDs must exist uniquely on this page. Reload if the source changed.')
    }
    const events = availableEvents(state, source, page.calendarId)
    let eventUid = command.eventUid
    if (command.action === 'create') {
      // A lost response or stale tab must not turn confirmed ink into a second event.
      const reassigned = state.associations.filter(a => samePage(a, page) && command.strokeIds.includes(a.strokeId))
      if (reassigned.length && (!Array.isArray(command.reassignFrom) || command.reassignFrom.length !== reassigned.length || reassigned.some(a => !command.reassignFrom!.some(link => link && link.strokeId === a.strokeId && link.eventUid === a.eventUid)))) throw new ReviewError(409, 'Some selected ink already belongs to an event. Attach/reassign it, or explicitly confirm its previous event before creating another event.')
      let details: EventForm
      try { details = validateEvent(command.event!) } catch (error) { throw new ReviewError(400, (error as Error).message) }
      eventUid = `${randomUUID()}@strokebridge`
      state.events.push({ calendarId: page.calendarId!, uid: eventUid, details, timestamp: new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '') })
    } else if (['attach', 'replace', 'update'].includes(command.action) && !events.some(e => e.uid === eventUid && e.attachable)) throw new ReviewError(400, 'Choose an existing nonrecurring event with a unique UID.')
    if (command.action === 'update') {
      const target = events.find(e => e.uid === eventUid && e.attachable)
      if (!target?.details) throw new ReviewError(400, 'This event’s date format cannot be edited safely in this form.')
      let details: EventForm
      try { details = validateEvent(command.event!) } catch (error) { throw new ReviewError(400, (error as Error).message) }
      const timestamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '')
      const block = eventBlocks(source).find(b => unescapeText(eventProperties(b.lines).find(p => p.name === 'UID')?.value ?? '') === eventUid)
      state.events = state.events.filter(e => e.calendarId !== page.calendarId || e.uid !== eventUid)
      state.events.push({ calendarId: page.calendarId!, uid: eventUid!, details, timestamp,
        ...(block ? { sourceEventHash: fingerprint(eventFieldLines(block.raw)), editedEventHash: fingerprint(eventFieldLines(patchEvent(block.raw, eventUid!, details, timestamp))) } : {}) })
    }
    state.associations = state.associations.filter(a => !samePage(a, page) ||
      !command.strokeIds.includes(a.strokeId) && !((command.action === 'replace' || command.action === 'update' && !command.preserveOtherStrokes) && a.eventUid === eventUid && uniqueStroke(page, a.strokeId)))
    if (command.action !== 'detach') for (const strokeId of command.strokeIds) state.associations.push({ calendarId: page.calendarId!, pageUid: page.uid!, month: page.month, strokeId, eventUid: eventUid!, strokeHash: strokeHash(uniqueStroke(page, strokeId)!) })
    state.revision++
    state.requests[command.requestId] = payloadHash
    const temporary = path + '.' + randomUUID() + '.tmp'
    try {
      const file = await open(temporary, 'wx', 0o600)
      try { await file.writeFile(JSON.stringify(state, null, 2) + '\n'); await file.sync() } finally { await file.close() }
      await rename(temporary, path)
    } finally { await unlink(temporary).catch(() => {}) }
    return view(state, source, page, pages)
  } finally { await lock.close(); await unlink(path + '.lock') }
}
// Patch only VEVENT provenance and append local VEVENTs. Every other byte,
// especially folded VJOURNAL/ATTACH handwriting, is copied directly from source.
export async function exportCalendar(path: string, source: string, pages: MonthPage[]) {
  const state = await readStore(path)
  importMarkers(state, source, pages)
  const calendarId = pages[0]?.calendarId
  function markers(uid: string) {
    const links = state.associations.filter(a => a.calendarId === calendarId && a.eventUid === uid)
    const byPage = new Map<string, Association[]>()
    for (const a of links) {
      const p = pages.find(p => samePage(a, p))
      const stroke = p && uniqueStroke(p, a.strokeId)
      if (!stroke || strokeHash(stroke) !== a.strokeHash) continue
      const key = JSON.stringify([a.pageUid, a.month])
      byPage.set(key, [...(byPage.get(key) ?? []), a])
    }
    return [...byPage.values()].map(links => serializeProvenance({ v: 1, calendarId: calendarId!, pageUid: links[0].pageUid, month: links[0].month, strokeIds: links.map(a => a.strokeId) })).join('')
  }
  let result = '', cursor = 0
  const events = readEvents(source)
  for (const block of eventBlocks(source)) {
    const uid = unescapeText(eventProperties(block.lines).find(p => p.name === 'UID')?.value ?? '')
    result += source.slice(cursor, block.start)
    if (events.filter(e => e.uid === uid).length !== 1) result += block.raw
    else {
      const edited = state.events.find(e => e.calendarId === calendarId && e.uid === uid && e.sourceEventHash)
      let raw = block.raw
      if (edited) {
        const current = fingerprint(eventFieldLines(raw))
        if (current !== edited.sourceEventHash && current !== edited.editedEventHash) throw new ReviewError(409, 'A source event changed after your edit. Open Edit event to review and save it again before exporting.')
        if (current !== edited.editedEventHash) raw = patchEvent(raw, uid, edited.details, edited.timestamp)
      }
      const cleaned = contentLines(raw).filter(l => l.text.slice(0, l.text.indexOf(':')).split(';')[0].toUpperCase() !== provenanceProperty).map(l => l.raw).join('')
      result += cleaned.replace(/^END:VEVENT/im, () => markers(uid) + 'END:VEVENT')
    }
    cursor = block.end
  }
  result += source.slice(cursor)
  const additions = state.events.filter(e => e.calendarId === calendarId && !e.sourceEventHash && !events.some(s => s.uid === e.uid)).map(e => serializeEvent(e.uid, e.details, e.timestamp).replace('END:VEVENT', markers(e.uid) + 'END:VEVENT')).join('')
  const end = contentLines(result).findLast(l => l.text.toUpperCase() === 'END:VCALENDAR')
  if (!end) throw new Error('Invalid source calendar ending.')
  return result.slice(0, end.start) + additions + result.slice(end.start)
}
