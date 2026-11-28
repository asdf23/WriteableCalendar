import { readFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { readPages } from './ics.ts'
import { analyzePage } from '../src/analysis/grouping.ts'
import { validMonth } from '../src/analysis/calendar.ts'
import type { MonthResponse } from '../src/analysis/types.ts'
import { resolve } from 'node:path'
import { commitReview, exportCalendar, loadReview, ReviewError } from './review.ts'
import type { ReviewCommand } from '../src/review/types.ts'
import { CalDavError } from './caldav.ts'
import { fileSnapshot, loadWorkspace } from './workspace.ts'
import type { CalendarSnapshot } from './workspace.ts'
import type { Publisher } from './publication.ts'
import { validTemporalGap } from '../src/analysis/settings.ts'
import type { GroupingOptions } from '../src/analysis/settings.ts'

function queryGrouping(params: URLSearchParams): GroupingOptions {
  if (!params.has('gap')) return {}
  const value = params.get('gap')!, gap = Number(value)
  if (params.getAll('gap').length !== 1 || !/^\d+$/.test(value) || !validTemporalGap(gap)) throw new ReviewError(400, 'Choose a stroke pause between 0 and 120 seconds.')
  return { temporalGapMs: gap }
}

async function requestBody(req: IncomingMessage) {
  if (req.headers['content-type']?.split(';')[0] !== 'application/json') throw new ReviewError(415, 'Send application/json.')
  let raw = ''
  for await (const chunk of req) { raw += chunk; if (Buffer.byteLength(raw) > 512000) throw new ReviewError(413, 'Selection is too large.') }
  try { return JSON.parse(raw) } catch { throw new ReviewError(400, 'Invalid JSON.') }
}

export const defaultStorePath = (sourcePath: string) => resolve(sourcePath, '../../.data/review.json')

export async function loadMonth(filePath: string, month: string, storePath = defaultStorePath(filePath), grouping: GroupingOptions = {}): Promise<MonthResponse | null> {
  const bytes = await readFile(filePath)
  const pages = readPages(bytes.toString('utf8'))
  const page = pages.find(p => p.month === month)
  if (!page) return null
  return { page, analysis: analyzePage(page, grouping), months: pages.map(p => ({ month: p.month, strokeCount: p.strokes.length })).sort((a, b) => a.month.localeCompare(b.month)),
    sourceSha256: createHash('sha256').update(bytes).digest('hex'), review: await loadReview(storePath, bytes.toString('utf8'), page, pages) }
}

export function monthApi(filePath: string, storePath = defaultStorePath(filePath), remote?: () => Promise<CalendarSnapshot>, publisher?: Publisher, options: { origin?: string; requireOrigin?: boolean } = {}) {
  if (resolve(filePath) === resolve(storePath)) throw new Error('Review storage cannot be the source ICS.')
  return async (req: IncomingMessage, res: ServerResponse, next: () => void) => {
    const url = new URL(req.url ?? '/', 'http://localhost')
    if (!url.pathname.startsWith('/api/')) return next()
    res.setHeader('Content-Type', 'application/json; charset=utf-8')
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    const send = (status: number, body: unknown) => { res.statusCode = status; res.end(JSON.stringify(body)) }
    const draftRoute = ['/api/drafts', '/api/drafts/discard', '/api/month/publish'].includes(url.pathname)
    if (!['/api/month', '/api/workspace', '/api/grouping', '/api/review', '/api/publication/cancel', '/api/export'].includes(url.pathname) && !draftRoute) return send(404, { error: 'Unknown endpoint.' })
    if (draftRoute && !publisher) return send(403, { error: 'Month publication requires a writable CalDAV connection.' })
    if (remote && (url.pathname === '/api/export' || !publisher && ['/api/review', '/api/publication/cancel'].includes(url.pathname))) return send(403, { error: 'This operation is unavailable for the configured CalDAV connection.' })
    const method = draftRoute || ['/api/grouping', '/api/review', '/api/publication/cancel'].includes(url.pathname) ? 'POST' : 'GET'
    if (req.method !== method) { res.setHeader('Allow', method); return send(405, { error: `Use ${method}.` }) }
    if (method === 'POST') {
      const origin = req.headers.origin
      const allowed = options.origin ? origin === options.origin : origin === `http://${req.headers.host}` || origin === `https://${req.headers.host}`
      if (origin ? !allowed : options.requireOrigin) return send(403, { error: 'Save from the StrokeBridge review page.' })
    }
    if (url.pathname === '/api/publication/cancel') {
      if (!publisher) return send(404, { error: 'No CalDAV publication is configured.' })
      if (url.search) return send(400, { error: 'Publication review does not accept URL parameters.' })
      try {
        const body = await requestBody(req)
        if (!body || typeof body.requestId !== 'string' || Object.keys(body).length !== 1) return send(400, { error: 'Specify the pending publication request ID.' })
        await publisher.cancel(body.requestId)
        return send(200, { reviewed: true })
      } catch (error) {
        if (error instanceof ReviewError || error instanceof CalDavError) return send(error.status, { error: error.message })
        return send(500, { error: 'Cannot update the publication record. Reload before continuing.' })
      }
    }
    if (url.pathname === '/api/workspace') {
      const current = url.searchParams.get('current') ?? '', selected = url.searchParams.get('d')
      if ([...url.searchParams.keys()].some(key => !['current', 'd', 'gap'].includes(key)) || url.searchParams.getAll('current').length !== 1 || url.searchParams.getAll('d').length > 1 || !validMonth(current) || selected !== null && !validMonth(selected)) return send(400, { error: 'Use one current=YYYY-MM and optionally one d=YYYY-MM.' })
      try {
        const grouping = queryGrouping(url.searchParams)
        const result = publisher ? await publisher.workspace(current, selected, grouping) : await loadWorkspace(await (remote ? remote() : fileSnapshot(filePath)), current, selected, { kind: remote ? 'caldav' : 'file', readOnly: Boolean(remote) }, remote ? null : storePath, undefined, grouping)
        return selected && !result.month ? send(404, { error: `No handwriting page exists for ${selected}.` }) : send(200, result)
      } catch (error) {
        if (error instanceof ReviewError || error instanceof CalDavError) return send(error.status, { error: error.message })
        console.error('[StrokeBridge] Workspace could not be read.')
        return send(500, { error: 'Cannot read the configured calendar or review metadata. Check the server configuration.' })
      }
    }
    if (url.pathname === '/api/export') {
      if (url.search) return send(400, { error: 'Export does not accept parameters.' })
      try {
        const source = await readFile(filePath, 'utf8')
        const exported = await exportCalendar(storePath, source, readPages(source))
        res.setHeader('Content-Type', 'text/calendar; charset=utf-8')
        res.setHeader('Content-Disposition', 'attachment; filename="strokebridge-calendar.ics"')
        res.statusCode = 200; res.end(exported); return
      } catch (error) { if (error instanceof ReviewError) return send(error.status, { error: error.message }); console.error('[StrokeBridge] Export failed.'); return send(500, { error: 'Cannot export. Check the local server console.' }) }
    }
    // A single backend-configured path; URL parameters can never select a file.
    const acceptsGap = ['/api/month', '/api/review', '/api/month/publish'].includes(url.pathname)
    if ([...url.searchParams.keys()].some(k => k !== 'd' && !(acceptsGap && k === 'gap') && !(publisher && ['/api/review', '/api/month/publish'].includes(url.pathname) && k === 'current')) || url.searchParams.getAll('d').length !== 1 || url.searchParams.getAll('current').length > 1 || url.searchParams.has('current') && !validMonth(url.searchParams.get('current')!)) return send(400, { error: 'Use one d=YYYY-MM parameter and, when publishing, optionally one current=YYYY-MM.' })
    const month = url.searchParams.get('d') ?? ''
    if (!validMonth(month)) return send(400, { error: 'Month must be YYYY-MM.' })
    try {
      const grouping = queryGrouping(url.searchParams)
      if (url.pathname === '/api/grouping') {
        const body = await requestBody(req)
        if (!body || Object.keys(body).some(key => !['sourceSha256', 'temporalGapMs'].includes(key)) || typeof body.sourceSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(body.sourceSha256) || !validTemporalGap(body.temporalGapMs)) return send(400, { error: 'Specify the loaded source revision and a stroke pause between 0 and 120 seconds.' })
        const options = { temporalGapMs: body.temporalGapMs }
        if (publisher) return send(200, await publisher.regroup(month, body.sourceSha256, options))
        const snapshot = await (remote ? remote() : fileSnapshot(filePath))
        if (snapshot.sha256 !== body.sourceSha256) return send(409, { error: 'The source changed. Reload the calendar before adjusting grouping.' })
        const page = snapshot.pages.find(page => page.month === month)
        return page ? send(200, analyzePage(page, options)) : send(404, { error: 'No handwriting page exists for this month.' })
      }
      if (draftRoute && publisher) {
        const body = await requestBody(req)
        if (url.pathname === '/api/drafts') return send(200, await publisher.stage(month, body as ReviewCommand))
        if (!body || Object.keys(body).length !== 1 || typeof body.requestId !== 'string') return send(400, { error: 'Specify the month draft request ID.' })
        if (url.pathname === '/api/month/publish') return send(200, await publisher.publishMonth(month, body.requestId, url.searchParams.get('current') ?? month, grouping))
        await publisher.discard(month, body.requestId)
        return send(200, { discarded: true })
      }
      if (remote) {
        if (publisher) {
          if (url.pathname === '/api/review') return send(200, await publisher.publish(month, await requestBody(req) as ReviewCommand, url.searchParams.get('current') ?? month, grouping))
          const result = await publisher.workspace(month, month, grouping)
          return result.month ? send(200, result.month) : send(404, { error: `No handwriting page exists for ${month}.` })
        }
        const result = await loadWorkspace(await remote(), month, month, { kind: 'caldav', readOnly: true }, null, undefined, grouping)
        return result.month ? send(200, result.month) : send(404, { error: `No handwriting page exists for ${month}.` })
      }
      if (url.pathname === '/api/review') {
        const command = await requestBody(req) as ReviewCommand
        const bytes = await readFile(filePath), source = bytes.toString('utf8'), pages = readPages(source), page = pages.find(p => p.month === month)
        if (!page) return send(404, { error: 'Month page no longer exists. Reload.' })
        const review = await commitReview(storePath, filePath, source, createHash('sha256').update(bytes).digest('hex'), page, pages, command)
        return send(200, review)
      }
      const result = await loadMonth(filePath, month, storePath, grouping)
      return result ? send(200, result) : send(404, { error: `No handwriting page exists for ${month}.` })
    } catch (error) {
      if (error instanceof ReviewError || error instanceof CalDavError) return send(error.status, { error: error.message,
        ...(publisher && ['/api/review', '/api/month/publish'].includes(url.pathname) ? { pendingPublication: await publisher.pending().catch(() => undefined) } : {}) })
      // Hosted logs must not contain raw calendar data, credentials or local paths.
      if (publisher && ['/api/review', '/api/month/publish'].includes(url.pathname)) return send(500, { error: 'Cannot finish publication. Retry this exact save to check its outcome.', pendingPublication: await publisher.pending().catch(() => undefined) })
      console.error('[StrokeBridge] Source read/analysis failed.')
      return send(500, { error: 'Cannot read or analyze the configured ICS source. Check the local server console.' })
    }
  }
}
