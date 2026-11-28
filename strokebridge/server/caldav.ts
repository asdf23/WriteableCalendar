import { createHash } from 'node:crypto'
import { DOMParser, type Element } from '@xmldom/xmldom'
import type { MonthPage } from '../src/analysis/types.ts'
import { readPages } from './ics.ts'
import type { CalendarResource, CalendarSnapshot } from './workspace.ts'

export interface CalDavConfig { url: string; username: string; password: string }
export class CalDavError extends Error {
  status: number
  constructor(message: string, status = 502) { super(message); this.status = status }
}
const DAV = 'DAV:', CALDAV = 'urn:ietf:params:xml:ns:caldav'
const xmlType = 'application/xml; charset=utf-8'
const collectionQuery = '<d:propfind xmlns:d="DAV:"><d:prop><d:resourcetype/><d:getetag/></d:prop></d:propfind>'
const maxResponseBytes = 128 * 1024 * 1024

export function collectionUrl(input: string) {
  let url: URL
  try { url = new URL(input.trim()) } catch { throw new CalDavError('Set STROKEBRIDGE_CALDAV_URL to the calendar’s full Edit URL.') }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))) throw new CalDavError('Use HTTPS for CalDAV; HTTP is allowed only on loopback for local tests.')
  if (url.username || url.password || url.hash || url.search || url.pathname === '/') throw new CalDavError('Use the calendar’s full Edit URL, with credentials in separate server settings.')
  if (!url.pathname.endsWith('/')) url.pathname += '/'
  return url
}
export function caldavConfig(env: Record<string, string | undefined>): CalDavConfig | undefined {
  const url = env.STROKEBRIDGE_CALDAV_URL, username = env.STROKEBRIDGE_CALDAV_USERNAME, password = env.STROKEBRIDGE_CALDAV_PASSWORD
  if (!url && !username && !password) return undefined
  if (!url || !username || !password || username.includes(':')) throw new CalDavError('Set all three STROKEBRIDGE_CALDAV_URL, STROKEBRIDGE_CALDAV_USERNAME and STROKEBRIDGE_CALDAV_PASSWORD settings. The username cannot contain a colon.')
  return { url: collectionUrl(url).href, username, password }
}
function children(element: Element, namespace: string, name: string) {
  return Array.from(element.childNodes).filter((node): node is Element => node.nodeType === 1 && (node as Element).namespaceURI === namespace && (node as Element).localName === name)
}
function multistatus(xml: string) {
  // Reject declarations, and stop instead of repairing malformed XML. Parser
  // diagnostics can contain calendar content, so never log the original error.
  if (/<!DOCTYPE|<!ENTITY/i.test(xml)) throw new CalDavError('CalDAV returned unsupported XML declarations.')
  try {
    const root = new DOMParser({ onError: () => { throw new Error('Invalid XML') } }).parseFromString(xml, 'application/xml').documentElement
    if (!root || root.namespaceURI !== DAV || root.localName !== 'multistatus') throw new Error('Invalid response')
    return children(root, DAV, 'response')
  } catch { throw new CalDavError('CalDAV did not return a valid calendar response. Check the Edit URL.') }
}
function properties(item: Element) {
  if (children(item, DAV, 'status').some(status => !/^HTTP\/\S+ 200\b/.test(status.textContent?.trim() ?? ''))) throw new CalDavError('A calendar resource could not be read. Reload before continuing.')
  return children(item, DAV, 'propstat').flatMap(entry => /^HTTP\/\S+ 200\b/.test(children(entry, DAV, 'status')[0]?.textContent?.trim() ?? '') ? children(entry, DAV, 'prop') : [])
}
function resourceUrl(href: string, collection: URL) {
  let url: URL
  try { url = new URL(href, collection) } catch { throw new CalDavError('CalDAV returned an invalid resource address.') }
  if (url.origin !== collection.origin || !url.pathname.startsWith(collection.pathname) || url.username || url.password || url.search || url.hash || /%2f|%5c/i.test(url.pathname)) throw new CalDavError('CalDAV returned a resource outside the selected calendar.')
  return url
}
export function createCalDavReader(config: CalDavConfig, fetcher: typeof fetch = fetch, timeoutMs = 120_000) {
  const collection = collectionUrl(config.url)
  if (!config.username || config.username.includes(':') || !config.password) throw new CalDavError('Configure the CalDAV username and password on the server.')
  const auth = `Basic ${Buffer.from(`${config.username}:${config.password}`, 'utf8').toString('base64')}`
  // Keep one successful snapshot in memory. Every read still lists the server,
  // but unchanged strong ETags need neither a download nor handwriting parsing.
  let previous: CalendarSnapshot | undefined
  const parsedPages = new WeakMap<CalendarResource, MonthPage[]>()
  async function request(method: 'PROPFIND' | 'GET', url: string, etag?: string, changedOnly = false) {
    // These read-only requests may be retried after a cold start or temporary
    // failure. The timeout covers the body as well as the response headers.
    for (let attempt = 0; attempt < 2; attempt++) {
      const signal = AbortSignal.timeout(timeoutMs)
      try {
        const response = await fetcher(url, { method, headers: { Authorization: auth, ...(method === 'PROPFIND' ? { 'Content-Type': xmlType, Depth: '1' } : etag ? { [changedOnly ? 'If-None-Match' : 'If-Match']: etag } : {}) }, ...(method === 'PROPFIND' ? { body: collectionQuery } : {}), redirect: 'manual', signal })
        if (method === 'GET' && changedOnly && etag && response.status === 304) { await response.body?.cancel(); return { text: '', etag, notModified: true } }
        if ([401, 403].includes(response.status)) { await response.body?.cancel(); throw new CalDavError('CalDAV rejected the configured login or calendar permissions.') }
        if ([404, 412].includes(response.status) && method === 'GET') { await response.body?.cancel(); throw new CalDavError('The calendar changed while loading. Reload to read the latest resources.', 409) }
        if (response.status !== (method === 'PROPFIND' ? 207 : 200)) {
          await response.body?.cancel()
          if (attempt === 0 && [408, 429, 500, 502, 503, 504].includes(response.status)) continue
          throw new CalDavError(response.status >= 300 && response.status < 400 ? 'CalDAV redirected the request. Configure the final HTTPS calendar Edit URL.' : 'Cannot read the CalDAV calendar. Check the Edit URL and server availability.')
        }
        const chunks: Uint8Array[] = []
        let size = 0
        if (!response.body) throw new CalDavError('CalDAV returned an empty response.')
        for await (const chunk of response.body) {
          size += chunk.byteLength
          if (size > maxResponseBytes) throw new CalDavError('The calendar response exceeds the 128 MiB preview limit.')
          chunks.push(chunk)
        }
        return { text: Buffer.concat(chunks).toString('utf8'), etag: response.headers.get('etag') }
      } catch (error) {
        if (error instanceof CalDavError) throw error
        if (attempt === 1) throw new CalDavError(signal.aborted ? 'CalDAV took too long to respond. Reload to try again.' : 'Cannot reach CalDAV. Check the server address and connection.')
      }
    }
    throw new CalDavError('Cannot read CalDAV.')
  }
  function snapshotFrom(resources: CalendarResource[]): CalendarSnapshot {
    const totalBytes = resources.reduce((sum, resource) => sum + Buffer.byteLength(resource.data), 0)
    if (totalBytes > maxResponseBytes) throw new CalDavError('The calendar exceeds the 128 MiB preview limit.')
    resources.sort((a, b) => a.href.localeCompare(b.href))
    if (previous?.resources?.length === resources.length && resources.every((resource, index) => resource === previous!.resources![index])) return previous
    const pages: MonthPage[] = [], pageResources: Record<string, string[]> = {}
    for (const resource of resources) {
      let incoming: MonthPage[]
      try { incoming = parsedPages.get(resource) ?? readPages(resource.data) } catch { throw new CalDavError('A CalDAV resource contains invalid or ambiguous handwriting.') }
      for (const page of incoming) {
        // BOOX's per-resource writer omits the root calendar identity.
        const suffix = `-${page.month}@boox-calendar`
        const derived = page.uid?.endsWith(suffix) ? page.uid.slice(0, -suffix.length) : null
        const id = derived && /^[a-z0-9-]{1,80}$/i.test(derived) ? derived : null
        if (page.calendarId && id && page.calendarId !== id) throw new CalDavError('A handwriting page has conflicting calendar identities.')
        if (!page.calendarId && id) { page.calendarId = id; page.warnings = page.warnings.filter(warning => warning !== 'Calendar ID is missing.') }
        if (pages.some(existing => existing.month === page.month || page.uid && existing.uid === page.uid)) throw new CalDavError('CalDAV contains duplicate month pages or page identities. Resolve them before reviewing.')
        pages.push(page); pageResources[page.month] = [resource.href]
      }
      parsedPages.set(resource, incoming)
    }
    // BOOX preserves existing month UIDs and uses the current connection ID
    // for new months. A collection can therefore contain several document IDs.
    // Keep each page's identity; uniqueness/conflicts are checked above.
    previous = { pages, pageResources, text: resources.map(resource => resource.data).join('\r\n'), sha256: createHash('sha256').update(JSON.stringify(resources)).digest('hex'), resources }
    return previous
  }
  async function read(): Promise<CalendarSnapshot> {
    const listing = multistatus((await request('PROPFIND', collection.href)).text)
    const items: { href: string; etag: string }[] = []
    let isCalendar = false
    for (const item of listing) {
      const href = children(item, DAV, 'href')[0]?.textContent?.trim()
      if (!href) throw new CalDavError('CalDAV returned an incomplete resource listing.')
      const url = resourceUrl(href, collection), props = properties(item)
      const types = props.flatMap(prop => children(prop, DAV, 'resourcetype'))
      if (url.href === collection.href) {
        isCalendar = types.some(type => children(type, CALDAV, 'calendar').length > 0)
        continue
      }
      if (types.some(type => children(type, DAV, 'collection').length)) throw new CalDavError('The selected calendar unexpectedly contains a nested collection.')
      const etag = props.flatMap(prop => children(prop, DAV, 'getetag'))[0]?.textContent?.trim()
      if (!etag) throw new CalDavError('CalDAV returned an incomplete resource listing.')
      if (items.some(item => item.href === url.href)) throw new CalDavError('CalDAV returned a duplicate resource.')
      items.push({ href: url.href, etag })
    }
    if (!isCalendar) throw new CalDavError('This URL is a folder. Configure the calendar’s full Edit URL.')
    const cached = new Map(previous?.resources?.map(resource => [resource.href, resource]))
    const resources: CalendarResource[] = []
    const changed = items.filter(item => {
      const resource = cached.get(item.href)
      if (resource?.etag === item.etag && /^"[^"\r\n]+"$/.test(item.etag)) { resources.push(resource); return false }
      return true
    })
    let totalBytes = resources.reduce((sum, resource) => sum + Buffer.byteLength(resource.data), 0)
    // Direct ETag-checked reads avoid treating a server's empty REPORT result as
    // an empty calendar. Bound concurrency and hold source data only in memory.
    for (let i = 0; i < changed.length; i += 4) {
      const batch = changed.slice(i, i + 4)
      const results = await Promise.allSettled(batch.map(item => request('GET', item.href, item.etag)))
      for (const [index, result] of results.entries()) {
        if (result.status === 'rejected') throw result.reason
        if (result.value.etag !== batch[index].etag) throw new CalDavError('The calendar changed while loading. Reload to read the latest resources.', 409)
        totalBytes += Buffer.byteLength(result.value.text)
        if (totalBytes > maxResponseBytes) throw new CalDavError('The calendar exceeds the 128 MiB preview limit.')
        resources.push({ ...batch[index], data: result.value.text })
      }
    }
    return snapshotFrom(resources)
  }
  async function refresh(snapshot: CalendarSnapshot, hrefs: string[]) {
    if (!snapshot.resources) throw new CalDavError('Reload the calendar before verifying publication.', 409)
    const resources = new Map(snapshot.resources.map(resource => [resource.href, resource]))
    const selected = [...new Set(hrefs)].map(href => resourceUrl(href, collection).href)
    for (let i = 0; i < selected.length; i += 4) {
      const batch = selected.slice(i, i + 4)
      const results = await Promise.allSettled(batch.map(async href => {
        const cached = resources.get(href), etag = cached && /^"[^"\r\n]+"$/.test(cached.etag) ? cached.etag : undefined
        const response = await request('GET', href, etag, true)
        if (response.notModified && cached) return cached
        if (!response.etag) throw new CalDavError('CalDAV did not return a revision for the saved resource.', 409)
        return { href, etag: response.etag, data: response.text }
      }))
      for (const result of results) {
        if (result.status === 'rejected') throw result.reason
        resources.set(result.value.href, result.value)
      }
    }
    return snapshotFrom([...resources.values()])
  }
  return Object.assign(read, { refresh })
}

export interface CalDavClient {
  collection: string
  read: () => Promise<CalendarSnapshot>
  refresh?: (snapshot: CalendarSnapshot, hrefs: string[]) => Promise<CalendarSnapshot>
  put: (href: string, etag: string | null, data: string) => Promise<void>
}
export function createCalDavClient(config: CalDavConfig, fetcher: typeof fetch = fetch, timeoutMs = 120_000): CalDavClient {
  const collection = collectionUrl(config.url)
  const read = createCalDavReader(config, fetcher, timeoutMs)
  const auth = `Basic ${Buffer.from(`${config.username}:${config.password}`, 'utf8').toString('base64')}`
  return { collection: collection.href, read, refresh: read.refresh, async put(href, etag, data) {
    const url = resourceUrl(href, collection)
    if (url.pathname === collection.pathname || /^BEGIN:VJOURNAL\r?$/im.test(data) || !/^BEGIN:VEVENT\r?$/im.test(data)) throw new CalDavError('Only conventional event resources may be published.', 400)
    try {
      // Never automatically repeat a PUT. Its response can be lost after the
      // server has committed; the durable publication plan verifies on retry.
      const response = await fetcher(url.href, { method: 'PUT', redirect: 'manual', signal: AbortSignal.timeout(timeoutMs), headers: {
        Authorization: auth, 'Content-Type': 'text/calendar; charset=utf-8', ...(etag === null ? { 'If-None-Match': '*' } : { 'If-Match': etag }),
      }, body: data })
      await response.body?.cancel()
      if ([409, 412].includes(response.status)) throw new CalDavError('The event changed on CalDAV. Review the latest calendar before saving again.', 409)
      if ([401, 403].includes(response.status)) throw new CalDavError('CalDAV rejected event publication. Check the calendar’s write permissions.', 403)
      if (![200, 201, 204].includes(response.status)) throw new CalDavError('CalDAV did not confirm publication. Retry this save to check its outcome.')
    } catch (error) {
      if (error instanceof CalDavError) throw error
      throw new CalDavError('The publication response was interrupted. Retry this exact save to check whether it was published.')
    }
  } }
}
