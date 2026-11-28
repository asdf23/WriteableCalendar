import react from '@vitejs/plugin-react'
import { defineConfig, loadEnv } from 'vite'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { monthApi } from './server/api.ts'
import { caldavConfig, createCalDavClient } from './server/caldav.ts'
import { createPublisher, publicationPath } from './server/publication.ts'

// https://vite.dev/config/
export default defineConfig(({ mode }) => {
  const root = fileURLToPath(new URL('.', import.meta.url))
  const env = loadEnv(mode, root, 'STROKEBRIDGE_')
  const filePath = resolve(root, process.env.STROKEBRIDGE_ICS_PATH || env.STROKEBRIDGE_ICS_PATH || 'data/sample.ics')
  const storePath = resolve(root, process.env.STROKEBRIDGE_REVIEW_PATH || env.STROKEBRIDGE_REVIEW_PATH || '.data/review.json')
  const caldav = caldavConfig({ ...env, ...process.env })
  const client = caldav ? createCalDavClient(caldav) : undefined
  const publisher = client ? createPublisher(client, publicationPath(storePath, client.collection)) : undefined
  return {
    plugins: [react(), {
      name: 'strokebridge-local-reader',
      configureServer(server) { server.middlewares.use(monthApi(filePath, storePath, client?.read, publisher)) },
      configurePreviewServer(server) { server.middlewares.use(monthApi(filePath, storePath, client?.read, publisher)) },
    }],
    // The backend may read a configured external file, but Vite's file server
    // must never serve the raw source, including through /@fs/ URLs.
    server: { host: '127.0.0.1', fs: { deny: ['**/*.ics', '**/*.ICS', filePath, storePath, `${storePath}.*`, '**/.data/**', '**/.env*', '**/.git/**'] } },
    preview: { host: '127.0.0.1' },
  }
})
