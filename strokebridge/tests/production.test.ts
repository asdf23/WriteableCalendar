import { test } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer, request } from 'node:http'
import type { Server } from 'node:http'
import { mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { createProductionServer, productionConfig } from '../server/production.ts'
import type { ProductionConfig } from '../server/production.ts'
import type { WorkspaceResponse } from '../src/analysis/types.ts'
import type { ReviewCommand } from '../src/review/types.ts'

const authorization = 'Basic ' + Buffer.from('demo:test-password:with-colon').toString('base64')
async function listen(server: Server) {
  server.listen(0, '127.0.0.1'); await once(server, 'listening')
  const address = server.address(); assert.ok(address && typeof address === 'object')
  return `http://127.0.0.1:${address.port}`
}
async function close(server: Server) {
  server.closeAllConnections()
  await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
}
async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), 'strokebridge-production-'))
  const distPath = join(directory, 'dist')
  await mkdir(join(distPath, 'assets'), { recursive: true })
  await writeFile(join(distPath, 'index.html'), '<!doctype html><title>StrokeBridge</title><script type="module" src="/assets/app.js"></script>')
  await writeFile(join(distPath, 'assets/app.js'), 'console.log("synthetic UI")')
  await writeFile(join(distPath, '.env'), 'PRIVATE_ENV')
  await writeFile(join(distPath, 'assets/app.js.map'), 'PRIVATE_MAP')
  await writeFile(join(directory, 'private.ics'), 'PRIVATE_CALENDAR')
  await symlink(join(directory, 'private.ics'), join(distPath, 'assets/private.js'))
  const config: ProductionConfig = {
    caldav: { url: 'http://127.0.0.1:1/demo/calendar/', username: 'demo', password: 'test-password:with-colon' },
    origin: 'https://review.example', host: '127.0.0.1', port: 8080,
    distPath, storePath: join(directory, 'metadata/review.json'), requireMount: false,
  }
  return { directory, config, cleanup: () => rm(directory, { recursive: true, force: true }) }
}

test('production configuration requires CalDAV, an exact public origin and a valid port', () => {
  const env = {
    STROKEBRIDGE_CALDAV_URL: 'https://calendar.example/demo/collection/',
    STROKEBRIDGE_CALDAV_USERNAME: 'demo', STROKEBRIDGE_CALDAV_PASSWORD: 'test',
    STROKEBRIDGE_PUBLIC_ORIGIN: 'https://review.example/',
  }
  assert.equal(productionConfig(env).origin, 'https://review.example')
  assert.equal(productionConfig({ ...env, STROKEBRIDGE_PUBLIC_ORIGIN: 'http://127.0.0.1:8080' }).port, 8080)
  for (const origin of ['', 'http://review.example', 'https://review.example/path', 'https://user:password@review.example', 'https://review.example/?query']) {
    assert.throws(() => productionConfig({ ...env, STROKEBRIDGE_PUBLIC_ORIGIN: origin }))
  }
  for (const port of ['0', '1.5', '65536', 'NaN']) assert.throws(() => productionConfig({ ...env, PORT: port }))
  assert.throws(() => productionConfig({ STROKEBRIDGE_PUBLIC_ORIGIN: 'https://review.example' }), /CALDAV/)
  assert.throws(() => productionConfig({ ...env, STROKEBRIDGE_REQUIRE_MOUNT: 'typo' }), /REQUIRE_MOUNT/)
})

test('production protects UI/assets/API with Radicale credentials and exposes only a minimal health check', async () => {
  const f = await fixture()
  const server = await createProductionServer(f.config), base = await listen(server)
  try {
    const health = await fetch(base + '/healthz')
    assert.equal(health.status, 200)
    assert.deepEqual(await health.json(), { status: 'ok' })
    assert.equal((await fetch(base + '/healthz', { method: 'POST' })).status, 405)
    for (const path of ['/', '/assets/app.js', '/api/workspace?current=2026-11', '/.env']) {
      const response = await fetch(base + path)
      assert.equal(response.status, 401)
      assert.match(response.headers.get('www-authenticate')!, /^Basic realm="StrokeBridge"/)
      assert.equal(response.headers.get('cache-control'), 'no-store')
      assert.equal((await fetch(base + path, { headers: { Authorization: 'Basic ' + Buffer.from('demo:wrong').toString('base64') } })).status, 401)
    }
    const response = await fetch(base, { headers: { Authorization: authorization } })
    assert.equal(response.status, 200)
    assert.match(await response.text(), /<title>StrokeBridge/)
    assert.match(response.headers.get('content-security-policy')!, /frame-ancestors 'none'/)
    assert.equal(response.headers.get('strict-transport-security'), 'max-age=31536000')
    const script = await fetch(base + '/assets/app.js', { headers: { Authorization: authorization } })
    assert.equal(script.status, 200)
    assert.match(script.headers.get('content-type')!, /javascript/)
    const head = await fetch(base, { method: 'HEAD', headers: { Authorization: authorization } })
    assert.equal(head.status, 200); assert.equal(await head.text(), '')
    for (const path of ['/.env', '/private.ics', '/assets/private.js', '/assets/app.js.map', '/server/start.ts', '/assets/%2e%2e/%2e%2e/private.ics', '/@fs/etc/passwd', '/missing']) {
      const denied = await fetch(base + path, { headers: { Authorization: authorization } })
      assert.equal(denied.status, 404, path)
      assert.doesNotMatch(await denied.text(), /PRIVATE_/)
    }
    assert.equal((await fetch(base, { headers: { Authorization: authorization, 'Sec-Fetch-Site': 'cross-site' } })).status, 403)
    // fetch() supplies its own Sec-Fetch-Mode; use HTTP directly to model a
    // browser following a link from another website.
    const navigation = await new Promise<number>((resolve, reject) => {
      const req = request(base, { headers: { Authorization: authorization, 'Sec-Fetch-Site': 'cross-site', 'Sec-Fetch-Mode': 'navigate' } }, res => {
        res.resume(); res.on('end', () => resolve(res.statusCode!))
      })
      req.on('error', reject); req.end()
    })
    assert.equal(navigation, 200)
    assert.deepEqual(await readdir(join(f.directory, 'metadata')), [], 'startup check leaves no metadata behind')
  } finally { await close(server); await f.cleanup() }
})

test('production POST requires the configured origin even behind a proxy and rejects missing/forged origins', async () => {
  const f = await fixture()
  const server = await createProductionServer(f.config), base = await listen(server)
  try {
    for (const origin of [undefined, 'https://other.example', 'null', 'http://127.0.0.1']) {
      const headers = { Authorization: authorization, 'Content-Type': 'application/json', ...(origin ? { Origin: origin } : {}) }
      const response = await fetch(base + '/api/drafts?d=2026-11', { method: 'POST', headers, body: '{}' })
      assert.equal(response.status, 403)
    }
    const response = await fetch(base + '/api/drafts?d=2026-11', { method: 'POST', headers: { Authorization: authorization, Origin: f.config.origin, 'Content-Type': 'application/json' }, body: '{}' })
    assert.equal(response.status, 400, 'valid origin reaches API validation without contacting CalDAV')
  } finally { await close(server); await f.cleanup() }
})

test('production fails closed for missing UI, required volume or damaged durable metadata', async () => {
  const f = await fixture()
  try {
    await assert.rejects(createProductionServer({ ...f.config, distPath: join(f.directory, 'missing') }))
    await assert.rejects(createProductionServer({ ...f.config, requireMount: true }), /mount|volume/i)
    await mkdir(join(f.directory, 'metadata'), { recursive: true })
    const { publicationPath } = await import('../server/publication.ts')
    await writeFile(publicationPath(f.config.storePath, f.config.caldav.url), '{damaged')
    await assert.rejects(createProductionServer(f.config), /metadata/i)
  } finally { await f.cleanup() }
})

test('hosted API keeps a draft across a server restart and publishes only an event without rewriting ink', async () => {
  const f = await fixture()
  const encoded = Buffer.from(JSON.stringify([{ id: 'ink-one', tool: 'pen', samples: [.2, .2, 2000, 1000, .21, .22, 2000, 1100] }])).toString('base64')
  const ink = `BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VJOURNAL\r\nUID:demo-2026-11@boox-calendar\r\nX-BOOX-LANDSCAPE-MONTH:2026-11\r\nATTACH;FMTTYPE=application/json;ENCODING=BASE64;VALUE=BINARY:${encoded}\r\nEND:VJOURNAL\r\nEND:VCALENDAR\r\n`
  const files = new Map([['/demo/calendar/ink.ics', { data: ink, etag: '"ink-1"' }]])
  const puts: string[] = []
  const dav = createServer(async (req, res) => {
    assert.equal(req.headers.authorization, authorization)
    const path = new URL(req.url!, 'http://localhost').pathname
    if (req.method === 'PROPFIND') {
      res.statusCode = 207; res.setHeader('Content-Type', 'application/xml')
      res.end(`<d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:response><d:href>/demo/calendar/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/><c:calendar/></d:resourcetype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>${[...files].map(([href, file]) => `<d:response><d:href>${href}</d:href><d:propstat><d:prop><d:resourcetype/><d:getetag>${file.etag}</d:getetag></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`).join('')}</d:multistatus>`); return
    }
    const file = files.get(path)
    if (req.method === 'GET') {
      if (!file) { res.statusCode = 404; res.end(); return }
      res.setHeader('ETag', file.etag)
      if (req.headers['if-none-match'] === file.etag) { res.statusCode = 304; res.end(); return }
      res.end(file.data); return
    }
    assert.equal(req.method, 'PUT')
    assert.notEqual(path, '/demo/calendar/ink.ics')
    assert.equal(req.headers['if-none-match'], '*')
    assert.equal(file, undefined)
    let body = ''; for await (const chunk of req) body += chunk
    assert.doesNotMatch(body, /VJOURNAL/)
    puts.push(body); files.set(path, { data: body, etag: '"event-1"' })
    res.statusCode = 201; res.end()
  })
  const davBase = await listen(dav)
  f.config.caldav.url = davBase + '/demo/calendar/'
  let server = await createProductionServer(f.config), base = await listen(server)
  const headers = { Authorization: authorization, Origin: f.config.origin, 'Content-Type': 'application/json' }
  const load = async () => {
    const response = await fetch(base + '/api/workspace?current=2026-11', { headers })
    assert.equal(response.status, 200); return await response.json() as WorkspaceResponse
  }
  try {
    const workspace = await load(), month = workspace.month!
    const command: ReviewCommand = {
      requestId: randomUUID(), revision: month.review.revision, sourceSha256: month.sourceSha256,
      strokeIds: ['ink-one'], action: 'create',
      event: { title: 'Demo appointment', allDay: true, start: '2026-11-25', end: '2026-11-25', timezone: 'America/New_York', description: '' },
    }
    const draft = await fetch(base + '/api/drafts?d=2026-11', { method: 'POST', headers, body: JSON.stringify(command) })
    assert.equal(draft.status, 200, await draft.text())
    assert.equal(puts.length, 0)
    await close(server)
    server = await createProductionServer(f.config); base = await listen(server)
    const recovered = await load()
    assert.equal(recovered.month!.review.monthDraft?.eventCount, 1)
    assert.equal(puts.length, 0)
    const published = await fetch(base + '/api/month/publish?d=2026-11&current=2026-11', { method: 'POST', headers, body: JSON.stringify({ requestId: recovered.month!.review.monthDraft!.requestId }) })
    assert.equal(published.status, 200, await published.text())
    assert.equal(puts.length, 1)
    assert.match(puts[0], /SUMMARY:Demo appointment/)
    assert.equal(files.get('/demo/calendar/ink.ics')!.data, ink)
    for (const name of await readdir(join(f.directory, 'metadata'))) {
      const metadata = await readFile(join(f.directory, 'metadata', name), 'utf8')
      assert.doesNotMatch(metadata, /test-password|"samples"|BEGIN:VCALENDAR/)
    }
  } finally { await close(server); await close(dav); await f.cleanup() }
})
