import { createHash, randomUUID, timingSafeEqual } from 'node:crypto'
import { mkdir, open, readFile, readdir, realpath, rename, unlink } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { dirname, extname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { monthApi } from './api.ts'
import { caldavConfig, createCalDavClient } from './caldav.ts'
import type { CalDavConfig } from './caldav.ts'
import { createPublisher, publicationPath } from './publication.ts'

export interface ProductionConfig {
  caldav: CalDavConfig
  origin: string
  host: string
  port: number
  distPath: string
  storePath: string
  requireMount: boolean
}

export function productionConfig(env: NodeJS.ProcessEnv = process.env): ProductionConfig {
  const caldav = caldavConfig(env)
  if (!caldav) throw new Error('Set all three STROKEBRIDGE_CALDAV_* settings before starting the production server.')
  let origin: URL
  try { origin = new URL(env.STROKEBRIDGE_PUBLIC_ORIGIN ?? '') } catch { throw new Error('Set STROKEBRIDGE_PUBLIC_ORIGIN to the public HTTPS site origin.') }
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(origin.hostname)
  if ((origin.protocol !== 'https:' && !(origin.protocol === 'http:' && loopback)) || origin.username || origin.password || origin.search || origin.hash || origin.pathname !== '/') throw new Error('Use an HTTPS origin without a path or credentials; HTTP is allowed only on loopback.')
  const port = Number(env.PORT ?? '8080')
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('PORT must be an integer between 1 and 65535.')
  if (env.STROKEBRIDGE_REQUIRE_MOUNT && !['true', 'false'].includes(env.STROKEBRIDGE_REQUIRE_MOUNT)) throw new Error('STROKEBRIDGE_REQUIRE_MOUNT must be true or false.')
  const root = fileURLToPath(new URL('../', import.meta.url))
  return {
    caldav, origin: origin.origin, port, host: env.HOST || '0.0.0.0',
    distPath: resolve(root, 'dist'),
    storePath: resolve(root, env.STROKEBRIDGE_REVIEW_PATH || '.data/review.json'),
    requireMount: env.STROKEBRIDGE_REQUIRE_MOUNT === 'true',
  }
}

// Exercise the same exclusive-create, flush and rename operations as publication
// before accepting traffic. Never touch an existing metadata or lock file.
async function checkStorage(config: ProductionConfig) {
  const directory = dirname(config.storePath)
  if (config.requireMount) {
    let mounts: string
    try { mounts = await readFile('/proc/self/mountinfo', 'utf8') } catch { throw new Error('Cannot verify the required data volume mount.') }
    const mounted = mounts.split('\n').some(line => {
      const path = line.split(' ')[4]?.replace(/\\([0-7]{3})/g, (_, octal: string) => String.fromCharCode(parseInt(octal, 8)))
      return path && path !== '/' && resolve(path) === directory
    })
    if (!mounted) throw new Error('Mount a durable volume at the review metadata directory before starting the container.')
  }
  await mkdir(directory, { recursive: true })
  const temporary = join(directory, `.storage-check-${randomUUID()}`), target = `${temporary}.renamed`
  try {
    const file = await open(temporary, 'wx', 0o600)
    try { await file.writeFile('StrokeBridge storage check\n'); await file.sync() } finally { await file.close() }
    await rename(temporary, target)
    if (await readFile(target, 'utf8') !== 'StrokeBridge storage check\n') throw new Error('Storage verification failed.')
  } catch { throw new Error('Review metadata storage must allow exclusive creation, flush, rename and read operations.') }
  finally { await Promise.all([unlink(temporary).catch(() => {}), unlink(target).catch(() => {})]) }
}

const contentTypes: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.gif': 'image/gif', '.webp': 'image/webp', '.avif': 'image/avif', '.ico': 'image/x-icon',
  '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf',
}

// Only the built entry page, favicon and known asset types are served. No source
// directory, data directory, arbitrary disk path, source map or dotfile route.
async function loadAssets(distPath: string) {
  const root = await realpath(distPath)
  const assets = new Map<string, { bytes: Buffer; type: string }>()
  async function add(path: string) {
    const actual = await realpath(join(root, path))
    if (!actual.startsWith(root + sep)) throw new Error('Built assets must stay inside dist/.')
    assets.set('/' + path.split(sep).join('/'), { bytes: await readFile(actual), type: contentTypes[extname(path)] })
  }
  await add('index.html')
  assets.set('/', assets.get('/index.html')!)
  try { await add('favicon.svg') } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
  async function visit(path: string) {
    for (const entry of await readdir(join(root, path), { withFileTypes: true })) {
      if (entry.name.startsWith('.') || entry.isSymbolicLink()) continue
      const child = join(path, entry.name)
      if (entry.isDirectory()) await visit(child)
      else if (entry.isFile() && contentTypes[extname(child)] && extname(child) !== '.html') await add(child)
    }
  }
  await visit('assets')
  return assets
}

export async function createProductionServer(config: ProductionConfig) {
  const assets = await loadAssets(config.distPath)
  await checkStorage(config)
  const client = createCalDavClient(config.caldav)
  const publisher = createPublisher(client, publicationPath(config.storePath, client.collection))
  // Validate durable metadata before advertising readiness; this reads no CalDAV
  // resources and never writes or discards a pending publication.
  await publisher.pending()
  const api = monthApi(join(dirname(config.storePath), 'unused-source.ics'), config.storePath, client.read, publisher, { origin: config.origin, requireOrigin: true })
  const expected = createHash('sha256').update(`${config.caldav.username}:${config.caldav.password}`).digest()
  function authenticated(req: IncomingMessage) {
    const match = /^Basic ([A-Za-z0-9+/]+={0,2})$/i.exec(req.headers.authorization ?? '')
    const supplied = createHash('sha256').update(match ? Buffer.from(match[1], 'base64') : Buffer.alloc(0)).digest()
    return Boolean(match) && timingSafeEqual(expected, supplied)
  }
  function text(res: ServerResponse, status: number, message: string) {
    res.statusCode = status; res.setHeader('Content-Type', 'text/plain; charset=utf-8'); res.end(message + '\n')
  }
  async function handle(req: IncomingMessage, res: ServerResponse) {
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('Referrer-Policy', 'no-referrer')
    res.setHeader('X-Frame-Options', 'DENY')
    res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; font-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'")
    if (config.origin.startsWith('https://')) res.setHeader('Strict-Transport-Security', 'max-age=31536000')
    const url = new URL(req.url ?? '/', config.origin)
    if (url.pathname === '/healthz') {
      if (req.method !== 'GET' && req.method !== 'HEAD') { res.setHeader('Allow', 'GET, HEAD'); return text(res, 405, 'Method not allowed.') }
      res.setHeader('Content-Type', 'application/json; charset=utf-8')
      res.end(req.method === 'HEAD' ? undefined : '{"status":"ok"}\n'); return
    }
    if (!authenticated(req)) {
      res.setHeader('WWW-Authenticate', 'Basic realm="StrokeBridge", charset="UTF-8"')
      return text(res, 401, 'Sign in with the configured Radicale username and password.')
    }
    const navigation = req.headers['sec-fetch-mode'] === 'navigate' && (req.method === 'GET' || req.method === 'HEAD')
    if (req.headers['sec-fetch-site'] === 'cross-site' && !navigation) return text(res, 403, 'Open StrokeBridge directly.')
    if (url.pathname.startsWith('/api/')) {
      await api(req, res, () => text(res, 404, 'Not found.')); return
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') { res.setHeader('Allow', 'GET, HEAD'); return text(res, 405, 'Method not allowed.') }
    const asset = assets.get(url.pathname)
    if (!asset) return text(res, 404, 'Not found.')
    res.setHeader('Content-Type', asset.type)
    res.setHeader('Content-Length', asset.bytes.byteLength)
    res.end(req.method === 'HEAD' ? undefined : asset.bytes)
  }
  return createServer({ requestTimeout: 30_000, headersTimeout: 15_000 }, (req, res) => {
    void handle(req, res).catch(() => {
      // Exceptions can contain private URLs, calendar text or filesystem paths.
      console.error('[StrokeBridge] Request failed.')
      if (res.headersSent) res.destroy()
      else text(res, 500, 'The request could not be completed. Reload or retry the existing publication.')
    })
  })
}
