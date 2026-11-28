import { createHash, randomUUID } from 'node:crypto'
import { mkdir, open, readFile, rename, unlink } from 'node:fs/promises'
import { dirname } from 'node:path'
import type { MonthPage } from '../src/analysis/types.ts'
import type { EventForm, ReviewCommand, ReviewState } from '../src/review/types.ts'
import type { CalDavClient } from './caldav.ts'
import type { CalendarResource, CalendarSnapshot } from './workspace.ts'
import { cachedAnalysis, loadWorkspace } from './workspace.ts'
import { loadReviews, ReviewError, strokeHash, uniqueStroke } from './review.ts'
import { contentLines, eventBlocks, eventFieldLines, eventProperties, foldLine, patchEvent, provenanceProperty, readEvents, readProvenance, serializeEvent, serializeProvenance, validateEvent } from './events.ts'
import type { Provenance } from './events.ts'
import type { GroupingOptions } from '../src/analysis/settings.ts'

const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const commitProperty = 'X-STROKEBRIDGE-COMMIT'
const wrap = (raw: string) => `BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//StrokeBridge//EN\r\n${raw}END:VCALENDAR\r\n`
const resourceEvents = new WeakMap<CalendarResource, string>()
function resourceEventSource(resource: CalendarResource) {
  let events = resourceEvents.get(resource)
  if (events === undefined) {
    events = eventBlocks(resource.data).map(block => wrap(block.raw)).join('\r\n')
    resourceEvents.set(resource, events)
  }
  return events
}
function eventSource(snapshot: CalendarSnapshot) {
  if (!snapshot.resources) return snapshot.text
  return snapshot.resources.map(resourceEventSource).join('\r\n')
}
type Fingerprint = { strokeHash: string; eventUid: string }
interface Operation {
  uid: string; href: string; etag: string | null; markers: Provenance[]
  details?: EventForm; fieldHash: string; applied: boolean
}
interface Intent {
  month: string; command: ReviewCommand; hash: string; timestamp: string
  integrity: string
  calendarId: string; pageUid: string
  strokes: Record<string, string>; hashes: Record<string, Fingerprint | null>
  operations: Operation[]
  commands?: ReviewCommand[]
}
const intentIntegrity = (intent: Intent) => hash({ ...intent, integrity: undefined, operations: intent.operations.map(operation => ({ ...operation, applied: undefined })) })
interface PublicationStore {
  schemaVersion: 1; collection: string; revision: number
  fingerprints: Record<string, Fingerprint>
  requests: Record<string, { hash: string; month: string; cancelled?: boolean; batch?: boolean }>
  pending?: Intent
  drafts?: Record<string, MonthDraft>
}
interface MonthDraft {
  requestId: string; commands: ReviewCommand[]; sourceSha256: string
  calendarId: string; pageUid: string; strokes: Record<string, string>
  targets: Record<string, string | null>; eventCount: number; integrity: string
}
const draftIntegrity = (draft: MonthDraft) => hash({ ...draft, integrity: undefined })
const payloadHashFor = (intent: Pick<Intent, 'month' | 'command' | 'commands'>) => hash({ month: intent.month, command: intent.command, ...(intent.commands ? { commands: intent.commands } : {}) })
const keyFor = (page: { calendarId: string | null; uid: string | null; month: string }, id: string) => JSON.stringify([page.calendarId, page.uid, page.month, id])
const samePage = (marker: Provenance, page: MonthPage) => marker.calendarId === page.calendarId && marker.pageUid === page.uid && marker.month === page.month
function canonicalMarkers(markers: Provenance[]) {
  const grouped = new Map<string, Provenance>()
  for (const marker of markers) {
    if (!marker.strokeIds.length) continue
    const key = JSON.stringify([marker.calendarId, marker.pageUid, marker.month])
    const previous = grouped.get(key)
    grouped.set(key, { v: 1, calendarId: marker.calendarId, pageUid: marker.pageUid, month: marker.month, strokeIds: [...new Set([...(previous?.strokeIds ?? []), ...marker.strokeIds])].sort() })
  }
  return [...grouped.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([, marker]) => marker)
}
function cleanEvent(raw: string) {
  const block = eventBlocks(wrap(raw))[0]
  if (!block) throw new ReviewError(409, 'Cannot safely edit this event resource.')
  const removed = new Set(block.lines.filter(line => [provenanceProperty, commitProperty].includes(line.text.split(/[;:]/)[0].toUpperCase())).map(line => line.start - block.start))
  return contentLines(raw).filter(line => !removed.has(line.start)).map(line => line.raw).join('')
}
function render(operation: Operation, resource: CalendarResource | undefined, intent: Pick<Intent, 'command' | 'hash' | 'timestamp'>) {
  const blocks = resource ? eventBlocks(resource.data) : []
  if (resource && (blocks.length !== 1 || /^BEGIN:(?:VJOURNAL|VTODO)\r?$/im.test(resource.data))) throw new ReviewError(409, 'The event shares a resource with other calendar data and cannot be edited safely.')
  let raw = resource ? blocks[0].raw : serializeEvent(operation.uid, operation.details!, intent.timestamp)
  if (resource && operation.details) raw = patchEvent(raw, operation.uid, operation.details, intent.timestamp)
  raw = cleanEvent(raw).replace(/^END:VEVENT/im, () => operation.markers.map(serializeProvenance).join('') + foldLine(`${commitProperty}:${intent.command.requestId}.${intent.hash}`) + '\r\nEND:VEVENT')
  return resource ? resource.data.slice(0, blocks[0].start) + raw + resource.data.slice(blocks[0].end) : wrap(raw)
}
function applied(snapshot: CalendarSnapshot, operation: Operation, intent: Intent) {
  const resource = snapshot.resources?.find(resource => resource.href === operation.href)
  if (!resource) return false
  const events = readEvents(resource.data), block = eventBlocks(resource.data)[0]
  if (events.length !== 1 || events[0].uid !== operation.uid || !block) return false
  const token = eventProperties(block.lines).find(property => property.name === commitProperty)?.value
  return token === `${intent.command.requestId}.${intent.hash}` && hash(eventFieldLines(block.raw)) === operation.fieldHash &&
    hash(canonicalMarkers(readProvenance(resource.data).map(marker => marker.source))) === hash(operation.markers)
}
function validateCommand(command: ReviewCommand) {
  const keys = ['requestId', 'revision', 'sourceSha256', 'strokeIds', 'action', 'eventUid', 'event', 'reassignFrom', 'preserveOtherStrokes']
  if (!command || Object.keys(command).some(key => !keys.includes(key)) || !/^[a-zA-Z0-9-]{16,100}$/.test(command.requestId) || !Number.isSafeInteger(command.revision) || command.revision < 0 || !/^[a-f0-9]{64}$/.test(command.sourceSha256) || !['create', 'attach', 'detach', 'replace', 'update'].includes(command.action) || !Array.isArray(command.strokeIds) || command.strokeIds.length > 10000 || !command.strokeIds.every(id => typeof id === 'string' && id.length > 0 && id.length <= 500) || new Set(command.strokeIds).size !== command.strokeIds.length || !command.strokeIds.length && !['replace', 'update'].includes(command.action) || command.eventUid !== undefined && (typeof command.eventUid !== 'string' || !command.eventUid || command.eventUid.length > 1000) || command.preserveOtherStrokes !== undefined && typeof command.preserveOtherStrokes !== 'boolean') throw new ReviewError(400, 'Invalid publication command or stroke selection.')
  if (command.reassignFrom !== undefined && (!Array.isArray(command.reassignFrom) || command.reassignFrom.length > 10000 || command.reassignFrom.some(link => !link || Object.keys(link).some(key => !['strokeId', 'eventUid'].includes(key)) || typeof link.strokeId !== 'string' || typeof link.eventUid !== 'string'))) throw new ReviewError(400, 'Invalid previous event associations.')
  if (['create', 'update'].includes(command.action)) {
    try { validateEvent(command.event!) } catch (error) { throw new ReviewError(400, (error as Error).message) }
  } else if (command.event !== undefined) throw new ReviewError(400, 'Event details are only accepted when creating or editing an event.')
}
function plan(snapshot: CalendarSnapshot, store: PublicationStore, month: string, command: ReviewCommand, collection: string): Intent {
  const page = snapshot.pages.find(page => page.month === month)
  if (!page?.calendarId || !page.uid || snapshot.pages.filter(other => other.uid === page.uid).length !== 1) throw new ReviewError(409, 'The source page needs unique calendar and page identities. Reload before saving.')
  if (command.sourceSha256 !== snapshot.sha256 || command.revision !== store.revision) throw new ReviewError(409, 'The calendar changed since this page was loaded. Reload and review before saving.')
  const source = eventSource(snapshot), events = readEvents(source), incoming = readProvenance(source)
  const previous = incoming.flatMap(marker => samePage(marker.source, page) ? marker.source.strokeIds.map(strokeId => ({ strokeId, eventUid: marker.eventUid })) : [])
  for (const id of command.strokeIds) if (!uniqueStroke(page, id) && !(command.action === 'detach' && previous.some(link => link.strokeId === id))) throw new ReviewError(400, 'Selected stroke IDs must exist uniquely on this page.')
  const payloadHash = hash({ month, command })
  const uid = command.action === 'create' ? `${hash([collection, command.requestId]).slice(0, 40)}@strokebridge` : command.eventUid
  if (command.action === 'create') {
    const reassigned = previous.filter(link => command.strokeIds.includes(link.strokeId))
    if (reassigned.length && (!command.reassignFrom || command.reassignFrom.length !== reassigned.length || reassigned.some(link => !command.reassignFrom!.some(old => old.strokeId === link.strokeId && old.eventUid === link.eventUid)))) throw new ReviewError(409, 'Some handwriting already belongs to an event. Explicitly confirm its previous event or link it to an existing event.')
    if (events.some(event => event.uid === uid)) throw new ReviewError(409, 'This publication UID is already present. Reload before saving.')
  } else if (command.action !== 'detach' && !events.some(event => event.uid === uid && event.attachable)) throw new ReviewError(400, 'Choose a unique, nonrecurring event.')
  if (command.action === 'update' && !events.find(event => event.uid === uid)?.details) throw new ReviewError(400, 'This event’s dates cannot be edited safely in this form.')
  const before = new Map<string, Provenance[]>()
  for (const marker of incoming) before.set(marker.eventUid, [...(before.get(marker.eventUid) ?? []), marker.source])
  const after = new Map<string, Provenance[]>()
  for (const [eventUid, markers] of before) after.set(eventUid, markers.map(marker => !samePage(marker, page) ? marker : { ...marker, strokeIds: marker.strokeIds.filter(id => !command.strokeIds.includes(id) && !(['replace', 'update'].includes(command.action) && !command.preserveOtherStrokes && eventUid === uid && uniqueStroke(page, id))) }))
  if (command.action !== 'detach') after.set(uid!, [...(after.get(uid!) ?? []), { v: 1, calendarId: page.calendarId, pageUid: page.uid, month, strokeIds: command.strokeIds }])
  const changedUids = new Set([...before.keys(), ...after.keys()].filter(uid => hash(canonicalMarkers(before.get(uid) ?? [])) !== hash(canonicalMarkers(after.get(uid) ?? []))))
  if (['create', 'update'].includes(command.action)) changedUids.add(uid!)
  const timestamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '')
  const intent: Intent = { month, command, hash: payloadHash, timestamp, integrity: '', calendarId: page.calendarId, pageUid: page.uid, strokes: Object.create(null) as Record<string, string>, hashes: {}, operations: [] }
  for (const id of new Set([...previous.filter(link => changedUids.has(link.eventUid)).map(link => link.strokeId), ...command.strokeIds])) {
    const stroke = uniqueStroke(page, id)
    if (stroke) intent.strokes[id] = strokeHash(stroke)
    const owners = [...after].filter(([, markers]) => markers.some(marker => samePage(marker, page) && marker.strokeIds.includes(id))).map(([uid]) => uid)
    if (command.strokeIds.includes(id) || !owners.length) intent.hashes[keyFor(page, id)] = stroke && owners.length === 1 ? { strokeHash: strokeHash(stroke), eventUid: owners[0] } : null
  }
  for (const eventUid of [...changedUids].sort((a, b) => a === uid ? -1 : b === uid ? 1 : a.localeCompare(b))) {
    const candidates = snapshot.resources?.filter(resource => readEvents(resourceEventSource(resource)).some(event => event.uid === eventUid)) ?? []
    const isNew = command.action === 'create' && eventUid === uid
    if (!isNew && (candidates.length !== 1 || !events.find(event => event.uid === eventUid)?.attachable)) throw new ReviewError(409, 'An affected event is missing, ambiguous or recurring. Reload before saving.')
    const resource = candidates[0]
    if (resource) {
      const block = eventBlocks(resource.data)[0]
      if (eventProperties(block.lines).filter(property => property.name === provenanceProperty).length !== readProvenance(resource.data).length) throw new ReviewError(409, 'An affected event has unsupported source metadata. Review it before saving.')
    }
    const operation: Operation = { uid: eventUid, href: resource?.href ?? new URL(`${encodeURIComponent(eventUid)}.ics`, collection).href, etag: resource?.etag ?? null,
      markers: canonicalMarkers(after.get(eventUid) ?? []), applied: false, fieldHash: '',
      ...(['create', 'update'].includes(command.action) && eventUid === uid ? { details: validateEvent(command.event!) } : {}) }
    operation.fieldHash = hash(eventFieldLines(eventBlocks(render(operation, resource, intent))[0].raw))
    intent.operations.push(operation)
  }
  intent.integrity = intentIntegrity(intent)
  return intent
}

function projectedSnapshot(snapshot: CalendarSnapshot, intent: Intent) {
  const resources = [...(snapshot.resources ?? [])]
  for (const operation of intent.operations) {
    const index = resources.findIndex(resource => resource.href === operation.href)
    const data = render(operation, index < 0 ? undefined : resources[index], intent)
    const resource = { href: operation.href, etag: `"draft-${hash(data)}"`, data }
    if (index < 0) resources.push(resource); else resources[index] = resource
  }
  resources.sort((a, b) => a.href.localeCompare(b.href))
  // Projected snapshots are internal event views; handwriting remains in the
  // original resource objects and pages, without copying its encoded payload.
  const projected = { ...snapshot, resources, text: '', sha256: hash([snapshot.sha256, resources.map(resource => [resource.href, resource.etag])]) }
  projected.text = eventSource(projected)
  return projected
}
interface CompiledMonth { projected: CalendarSnapshot; intent: Intent }
function compileMonth(snapshot: CalendarSnapshot, store: PublicationStore, month: string, draft: MonthDraft, collection: string, previous?: CompiledMonth): CompiledMonth {
  let projected = previous?.projected ?? snapshot
  const operations = new Map<string, Operation>(previous?.intent.operations.map(operation => [operation.uid, operation]))
  const strokes: Record<string, string> = Object.assign(Object.create(null), previous?.intent.strokes), hashes: Record<string, Fingerprint | null> = { ...previous?.intent.hashes }
  for (const command of draft.commands.slice(previous?.intent.commands?.length ?? 0)) {
    const intent = plan(projected, store, month, { ...command, revision: store.revision, sourceSha256: projected.sha256 }, collection)
    projected = projectedSnapshot(projected, intent)
    Object.assign(strokes, intent.strokes); Object.assign(hashes, intent.hashes)
    for (const operation of intent.operations) {
      const previous = operations.get(operation.uid)
      const original = snapshot.resources?.find(resource => resource.href === operation.href)
      operations.set(operation.uid, { ...operation, etag: original?.etag ?? null, ...(previous?.details && !operation.details ? { details: previous.details } : {}) })
    }
  }
  const command = { ...draft.commands[0], requestId: draft.requestId }
  const intent: Intent = { month, command, commands: [...draft.commands], hash: '', timestamp: new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, ''), integrity: '', calendarId: draft.calendarId, pageUid: draft.pageUid, strokes, hashes, operations: [...operations.values()].map(operation => ({ ...operation })) }
  intent.hash = payloadHashFor(intent)
  for (const operation of intent.operations) operation.fieldHash = hash(eventFieldLines(eventBlocks(render(operation, snapshot.resources?.find(resource => resource.href === operation.href), intent))[0].raw))
  intent.integrity = intentIntegrity(intent)
  return { projected, intent }
}
function checkDraft(snapshot: CalendarSnapshot, month: string, draft: MonthDraft) {
  const page = snapshot.pages.find(page => page.month === month && page.uid === draft.pageUid && page.calendarId === draft.calendarId)
  if (!page || Object.entries(draft.strokes).some(([id, expected]) => { const stroke = uniqueStroke(page, id); return !stroke || strokeHash(stroke) !== expected })) throw new ReviewError(409, 'Handwriting used by a month draft changed. Review the drafts against the latest calendar before publishing.')
  if (Object.entries(draft.targets).some(([href, etag]) => (snapshot.resources?.find(resource => resource.href === href)?.etag ?? null) !== etag)) throw new ReviewError(409, 'An event used by a month draft changed on CalDAV. Review the draft before publishing.')
}

export function publicationPath(basePath: string, collection: string) { return `${basePath}.caldav-${hash(collection).slice(0, 16)}.json` }
export function createPublisher(client: CalDavClient, path: string) {
  const empty = (): PublicationStore => ({ schemaVersion: 1, collection: client.collection, revision: 0, fingerprints: {}, requests: {} })
  let cache: { snapshot: CalendarSnapshot; time: number } | undefined
  const compiledMonths = new Map<string, { sourceSha256: string; compiled: CompiledMonth }>()
  function compiledDraft(snapshot: CalendarSnapshot, store: PublicationStore, month: string, draft: MonthDraft) {
    const cached = compiledMonths.get(month)
    const commands = cached?.compiled.intent.commands ?? []
    const reusable = cached?.sourceSha256 === snapshot.sha256 && cached.compiled.intent.calendarId === draft.calendarId && cached.compiled.intent.pageUid === draft.pageUid && commands.length <= draft.commands.length && hash(commands) === hash(draft.commands.slice(0, commands.length))
    if (reusable && commands.length === draft.commands.length && cached.compiled.intent.command.requestId === draft.requestId) return cached.compiled
    const compiled = compileMonth(snapshot, store, month, draft, client.collection, reusable ? cached.compiled : undefined)
    // Only keep drafts against the currently loaded calendar revision.
    for (const [key, value] of compiledMonths) if (value.sourceSha256 !== snapshot.sha256 || !store.drafts?.[key] && key !== month) compiledMonths.delete(key)
    compiledMonths.set(month, { sourceSha256: snapshot.sha256, compiled })
    return compiled
  }
  async function freshSnapshot() { const snapshot = await client.read(); cache = { snapshot, time: Date.now() }; return snapshot }
  async function stagingSnapshot(expected: string) {
    const snapshot = cache?.snapshot.sha256 === expected && Date.now() - cache.time < 15 * 60_000 ? cache.snapshot : await freshSnapshot()
    if (snapshot.sha256 !== expected) throw new ReviewError(409, 'The calendar changed. Reload it before continuing.')
    return snapshot
  }
  async function readStore(): Promise<PublicationStore> {
    try {
      const store = JSON.parse(await readFile(path, 'utf8')) as PublicationStore
      const invalid = () => new ReviewError(500, 'Publication metadata is damaged or belongs to another calendar. Restore it before publishing.')
      if (!store || store.schemaVersion !== 1 || store.collection !== client.collection || !Number.isSafeInteger(store.revision) || store.revision < 0 || !store.requests || typeof store.requests !== 'object' || Array.isArray(store.requests) || !store.fingerprints || typeof store.fingerprints !== 'object' || Array.isArray(store.fingerprints)) throw invalid()
      if (Object.values(store.requests).some(receipt => !receipt || !/^[a-f0-9]{64}$/.test(receipt.hash) || typeof receipt.month !== 'string') || Object.values(store.fingerprints).some(value => !value || !/^[a-f0-9]{64}$/.test(value.strokeHash) || typeof value.eventUid !== 'string')) throw invalid()
      if (store.pending) {
        try { validateCommand(store.pending.command) } catch { throw invalid() }
        if (store.pending.commands) { try { store.pending.commands.forEach(validateCommand) } catch { throw invalid() } }
        if (store.pending.hash !== payloadHashFor(store.pending) || !store.pending.pageUid || !store.pending.calendarId || !/^\d{8}T\d{6}Z$/.test(store.pending.timestamp) || !store.pending.strokes || !store.pending.hashes || !Array.isArray(store.pending.operations) || store.pending.operations.some(operation => !operation || typeof operation.href !== 'string' || typeof operation.uid !== 'string' || operation.etag !== null && typeof operation.etag !== 'string' || !/^[a-f0-9]{64}$/.test(operation.fieldHash) || !Array.isArray(operation.markers) || typeof operation.applied !== 'boolean') || store.pending.integrity !== intentIntegrity(store.pending)) throw invalid()
      }
      if (store.drafts !== undefined) {
        if (!store.drafts || typeof store.drafts !== 'object' || Array.isArray(store.drafts)) throw invalid()
        for (const [month, draft] of Object.entries(store.drafts)) {
          if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month) || !draft || !/^[a-zA-Z0-9-]{16,100}$/.test(draft.requestId) || !Array.isArray(draft.commands) || !draft.commands.length || draft.commands.length > 1000 || !draft.strokes || !draft.targets || !draft.pageUid || !draft.calendarId || !Number.isSafeInteger(draft.eventCount) || draft.integrity !== draftIntegrity(draft)) throw invalid()
          try { draft.commands.forEach(validateCommand) } catch { throw invalid() }
        }
      }
      return store
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return empty()
      if (error instanceof ReviewError) throw error
      throw new ReviewError(500, 'Cannot read publication metadata. It will not be replaced.')
    }
  }
  async function writeStore(store: PublicationStore) {
    const temporary = `${path}.${randomUUID()}.tmp`
    try {
      const file = await open(temporary, 'wx', 0o600)
      try { await file.writeFile(JSON.stringify(store, null, 2) + '\n'); await file.sync() } finally { await file.close() }
      await rename(temporary, path)
    } finally { await unlink(temporary).catch(() => {}) }
  }
  async function locked<T>(action: () => Promise<T>) {
    await mkdir(dirname(path), { recursive: true })
    let lock
    try { lock = await open(`${path}.lock`, 'wx', 0o600) } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new ReviewError(409, 'Another publication is in progress. Retry shortly.')
      throw error
    }
    try { return await action() } finally { await lock.close(); await unlink(`${path}.lock`) }
  }
  async function reviewStates(snapshot: CalendarSnapshot, store: PublicationStore, selected: string | null) {
    let projected = snapshot, staged = new Set<string>(), conflict: string | undefined
    const draft = selected ? store.drafts?.[selected] : undefined
    if (draft && !store.pending) {
      try { checkDraft(snapshot, selected!, draft) } catch (error) { conflict = (error as Error).message }
      try {
        const compiled = compiledDraft(snapshot, store, selected!, draft)
        projected = compiled.projected; staged = new Set(compiled.intent.operations.map(operation => operation.uid))
      } catch (error) { conflict = (error as Error).message }
    }
    const reviews: ReviewState[] = await loadReviews(null, eventSource(projected), snapshot.pages)
    for (const [index, review] of reviews.entries()) {
      review.revision = store.revision
      if (store.pending) review.pendingPublication = { month: store.pending.month, command: store.pending.command, ...(store.pending.commands ? { batch: true } : {}) }
      const month = snapshot.pages[index].month, monthDraft = store.drafts?.[month]
      if (monthDraft) review.monthDraft = { requestId: monthDraft.requestId, eventCount: monthDraft.eventCount, ...(month === selected && conflict ? { conflict } : {}) }
      if (month === selected) for (const event of review.events) if (staged.has(event.uid)) event.draft = true
      for (const link of review.associations) {
        const previous = store.fingerprints[keyFor(snapshot.pages[index], link.strokeId)]
        if (previous?.eventUid === link.eventUid && !staged.has(link.eventUid)) {
          link.strokeHash = previous.strokeHash
          const stroke = uniqueStroke(snapshot.pages[index], link.strokeId)
          if (stroke && strokeHash(stroke) !== previous.strokeHash) link.status = 'changed'
        }
      }
    }
    return reviews
  }
  async function workspace(snapshot: CalendarSnapshot, store: PublicationStore, current: string, selected: string | null, grouping: GroupingOptions = {}) {
    const result = await loadWorkspace(snapshot, current, selected ?? store.pending?.month ?? null, { kind: 'caldav', readOnly: false }, null, await reviewStates(snapshot, store, null), grouping)
    if (result.month && store.drafts?.[result.month.page.month]) {
      const reviews = await reviewStates(snapshot, store, result.month.page.month)
      result.month.review = reviews[snapshot.pages.findIndex(page => page.month === result.month!.page.month)]
    }
    return result
  }
  async function execute(snapshot: CalendarSnapshot, store: PublicationStore, intent: Intent, current: string, grouping: GroupingOptions = {}) {
    for (const operation of intent.operations) {
      if (applied(snapshot, operation, intent)) { operation.applied = true; await writeStore(store); continue }
      if (operation.applied) throw new ReviewError(409, 'A published event changed before this save finished. Review the current calendar.')
      const page = snapshot.pages.find(page => page.month === intent.month && page.uid === intent.pageUid && page.calendarId === intent.calendarId)
      if (!page || Object.entries(intent.strokes).some(([id, original]) => { const stroke = uniqueStroke(page, id); return !stroke || strokeHash(stroke) !== original })) throw new ReviewError(409, 'The source handwriting changed during publication. Review the current calendar before continuing.')
      const resource = snapshot.resources?.find(resource => resource.href === operation.href)
      if ((resource?.etag ?? null) !== operation.etag) throw new ReviewError(409, 'An affected event changed during publication. Review the current calendar before continuing.')
      const data = render(operation, resource, intent)
      if (hash(eventFieldLines(eventBlocks(data)[0].raw)) !== operation.fieldHash) throw new ReviewError(409, 'Publication details no longer match the prepared save. Review the current calendar.')
      await client.put(operation.href, operation.etag, data)
      // A fresh full listing was checked before the plan. Verify this write and
      // recheck its source directly, avoiding another collection-wide scan.
      const sources = snapshot.pageResources?.[intent.month]
      if (client.refresh && sources?.length) {
        snapshot = await client.refresh(snapshot, [operation.href, ...sources])
        cache = { snapshot, time: Date.now() }
      } else snapshot = await freshSnapshot()
      if (!applied(snapshot, operation, intent)) throw new ReviewError(502, 'CalDAV has not confirmed the saved event details. Retry this exact publication to check again.')
      operation.applied = true; await writeStore(store)
    }
    for (const [key, value] of Object.entries(intent.hashes)) { if (value) store.fingerprints[key] = value; else delete store.fingerprints[key] }
    store.requests[intent.command.requestId] = { hash: intent.hash, month: intent.month, ...(intent.commands ? { batch: true } : {}) }
    if (intent.commands && store.drafts?.[intent.month]?.requestId === intent.command.requestId) delete store.drafts[intent.month]
    delete store.pending; store.revision++
    await writeStore(store)
    const result = (await workspace(snapshot, store, current, intent.month, grouping)).month
    if (!result) throw new ReviewError(409, 'The event was published, but its source page is no longer available. Reload the calendar.')
    return result
  }
  return {
    async pending() {
      const store = await readStore()
      return store.pending ? { month: store.pending.month, command: store.pending.command, ...(store.pending.commands ? { batch: true } : {}) } : undefined
    },
    async workspace(current: string, selected: string | null, grouping: GroupingOptions = {}) {
      const [snapshot, store] = await Promise.all([freshSnapshot(), readStore()])
      return workspace(snapshot, store, current, selected, grouping)
    },
    async regroup(month: string, sourceSha256: string, grouping: GroupingOptions) {
      const snapshot = await stagingSnapshot(sourceSha256)
      const page = snapshot.pages.find(page => page.month === month)
      if (!page) throw new ReviewError(404, 'The month page is no longer available. Reload the calendar.')
      return cachedAnalysis(page, grouping)
    },
    async cancel(requestId: string) {
      return locked(async () => {
        const store = await readStore()
        if (!store.pending || store.pending.command.requestId !== requestId) throw new ReviewError(409, 'The pending publication changed. Reload the calendar.')
        store.requests[requestId] = { hash: store.pending.hash, month: store.pending.month, cancelled: true, ...(store.pending.commands ? { batch: true } : {}) }
        if (store.pending.commands && store.drafts) delete store.drafts[store.pending.month]
        delete store.pending; store.revision++
        await writeStore(store)
      })
    },
    async stage(month: string, command: ReviewCommand) {
      validateCommand(command)
      if (command.event) command = { ...command, event: validateEvent(command.event) }
      return locked(async () => {
        const store = await readStore()
        if (store.pending) throw new ReviewError(409, 'Finish the pending publication before editing month drafts.')
        const snapshot = await stagingSnapshot(command.sourceSha256), page = snapshot.pages.find(page => page.month === month)
        if (!page?.calendarId || !page.uid) throw new ReviewError(409, 'The source page needs unique calendar and page identities.')
        const existing = store.drafts?.[month]
        const repeated = existing?.commands.find(previous => previous.requestId === command.requestId)
        if (repeated) {
          if (hash(repeated) !== hash(command)) throw new ReviewError(409, 'This draft request ID was already used for different changes.')
          return (await reviewStates(snapshot, store, month))[snapshot.pages.indexOf(page)]
        }
        if (command.revision !== store.revision) throw new ReviewError(409, 'Month drafts changed in another tab. Reload before editing them.')
        if (Object.hasOwn(store.requests, command.requestId)) throw new ReviewError(409, 'This request ID belongs to an earlier publication.')
        const draft: MonthDraft = existing ?? { requestId: randomUUID(), commands: [], sourceSha256: snapshot.sha256, calendarId: page.calendarId, pageUid: page.uid, strokes: Object.create(null) as Record<string, string>, targets: {}, eventCount: 0, integrity: '' }
        if (draft.commands.length >= 1000) throw new ReviewError(400, 'Publish this month before making more draft changes.')
        const before = draft.commands.length ? compiledDraft(snapshot, store, month, draft).projected : snapshot
        const latest = plan(before, store, month, { ...command, sourceSha256: before.sha256 }, client.collection)
        if (!existing && !latest.operations.length) return (await reviewStates(snapshot, store, month))[snapshot.pages.indexOf(page)]
        draft.commands.push(command); draft.requestId = randomUUID(); draft.sourceSha256 = snapshot.sha256
        Object.assign(draft.strokes, latest.strokes)
        for (const operation of latest.operations) draft.targets[operation.href] = snapshot.resources?.find(resource => resource.href === operation.href)?.etag ?? null
        draft.eventCount = compiledDraft(snapshot, store, month, draft).intent.operations.length
        draft.integrity = draftIntegrity(draft)
        store.drafts ??= {}; store.drafts[month] = draft; store.revision++
        await writeStore(store)
        return (await reviewStates(snapshot, store, month))[snapshot.pages.indexOf(page)]
      })
    },
    async discard(month: string, requestId: string) {
      return locked(async () => {
        const store = await readStore()
        if (store.pending) throw new ReviewError(409, 'Resolve the pending publication before discarding month drafts.')
        if (store.drafts?.[month]?.requestId !== requestId) throw new ReviewError(409, 'Month drafts changed. Reload before discarding them.')
        delete store.drafts[month]; store.revision++; await writeStore(store)
      })
    },
    async publishMonth(month: string, requestId: string, current = month, grouping: GroupingOptions = {}) {
      return locked(async () => {
        const store = await readStore(), snapshot = await freshSnapshot()
        if (Object.hasOwn(store.requests, requestId)) {
          const receipt = store.requests[requestId]
          if (receipt.month !== month || !receipt.batch || receipt.cancelled) throw new ReviewError(409, 'This month publication is unavailable. Review the latest calendar.')
          const result = (await workspace(snapshot, store, current, month, grouping)).month
          if (!result) throw new ReviewError(409, 'The published source page is no longer available.')
          return result
        }
        if (store.pending && (store.pending.command.requestId !== requestId || !store.pending.commands || store.pending.month !== month)) throw new ReviewError(409, 'An earlier publication needs attention. Reload the calendar.')
        if (!store.pending) {
          const draft = store.drafts?.[month]
          if (!draft || draft.requestId !== requestId) throw new ReviewError(409, 'Month drafts changed. Reload before publishing.')
          checkDraft(snapshot, month, draft)
          store.pending = compiledDraft(snapshot, store, month, draft).intent
          await writeStore(store)
        }
        return execute(snapshot, store, store.pending, current, grouping)
      })
    },
    async publish(month: string, command: ReviewCommand, current = month, grouping: GroupingOptions = {}) {
      validateCommand(command)
      if (command.event) command = { ...command, event: validateEvent(command.event) }
      return locked(async () => {
        const store = await readStore(), payloadHash = hash({ month, command })
        const snapshot = await freshSnapshot()
        if (Object.hasOwn(store.requests, command.requestId)) {
          const receipt = store.requests[command.requestId]
          if (receipt.hash !== payloadHash) throw new ReviewError(409, 'This request ID was already used for different changes.')
          if (receipt.cancelled) throw new ReviewError(409, 'This publication was stopped for review. Make a new save from the latest calendar.')
          const result = (await workspace(snapshot, store, current, month, grouping)).month
          if (!result) throw new ReviewError(409, 'The event was published, but its source page is no longer available. Reload the calendar.')
          return result
        }
        if (store.pending && (store.pending.command.requestId !== command.requestId || store.pending.hash !== payloadHash)) throw new ReviewError(409, 'An earlier publication needs attention. Reload to retry it or review the current calendar.')
        if (!store.pending) {
          if (store.drafts?.[month]) throw new ReviewError(409, 'Publish or discard this month’s drafts before saving individual events.')
          store.pending = plan(snapshot, store, month, command, client.collection); await writeStore(store)
        }
        const intent = store.pending
        return execute(snapshot, store, intent, current, grouping)
      })
    },
  }
}
export type Publisher = ReturnType<typeof createPublisher>
