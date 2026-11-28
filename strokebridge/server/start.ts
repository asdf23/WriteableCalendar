import { createProductionServer, productionConfig } from './production.ts'

try {
  const config = productionConfig()
  const server = await createProductionServer(config)
  server.on('error', () => { console.error('[StrokeBridge] HTTP listener failed.'); process.exitCode = 1 })
  server.listen(config.port, config.host, () => console.log(`[StrokeBridge] Listening on port ${config.port}.`))
  let stopping = false
  function stop() {
    if (stopping) return
    stopping = true
    console.log('[StrokeBridge] Stopping; allowing active requests to finish.')
    server.close()
    server.closeIdleConnections()
    // Do not exit in the close callback: an operation whose browser disconnected
    // can still be finishing its durable publication record.
    setTimeout(() => { console.error('[StrokeBridge] Shutdown deadline reached.'); process.exit(1) }, 570_000).unref()
  }
  process.on('SIGTERM', stop)
  process.on('SIGINT', stop)
} catch {
  console.error('[StrokeBridge] Startup failed. Check the CalDAV settings, public origin, built UI and writable metadata volume.')
  process.exitCode = 1
}
