// Local maintenance only: never imported by the hosted API or copied into the
// production image. Preview is the default; --apply explicitly requests deletion.
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { resolve, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { CalDavError, caldavConfig, collectionUrl, createCalDavClient } from '../server/caldav.ts'
import { contentLines, eventBlocks, readEvents, readProvenance } from '../server/events.ts'

class ResetError extends Error {}

function eventOnly(data) {
  let depth = 0
  const children = []
  for (const { text } of contentLines(data)) {
    if (/^BEGIN:/i.test(text)) {
      const name = text.slice(6).toUpperCase()
      if (depth === 0 && name !== 'VCALENDAR') return false
      if (depth === 1) children.push(name)
      depth++
    } else if (/^END:/i.test(text)) depth--
    if (depth < 0) return false
  }
  return depth === 0 && children.filter(name => name === 'VEVENT').length === 1 && children.every(name => ['VEVENT', 'VTIMEZONE'].includes(name))
}

function resettable(resource) {
  if (/^BEGIN:(?:VJOURNAL|VTODO|VCARD|VFREEBUSY|VAVAILABILITY)\r?$/im.test(resource.data) || !eventOnly(resource.data) || eventBlocks(resource.data).length !== 1) return false
  const events = readEvents(resource.data)
  return events.length === 1 && events[0].uid.endsWith('@strokebridge') &&
    readProvenance(resource.data).some(marker => marker.eventUid === events[0].uid) &&
    contentLines(resource.data).some(line => /^X-STROKEBRIDGE-COMMIT[;:]/i.test(line.text))
}

export function resetPlan(snapshot) {
  const resources = snapshot.resources ?? []
  return {
    events: resources.filter(resettable),
    handwritingCount: resources.filter(resource => /^BEGIN:VJOURNAL\r?$/im.test(resource.data)).length,
    otherEventCount: resources.filter(resource => readEvents(resource.data).length && !resettable(resource)).length,
  }
}

function checkedTarget(config, event) {
  const collection = collectionUrl(config.url), url = new URL(event.href)
  if (url.origin !== collection.origin || !url.pathname.startsWith(collection.pathname) || url.pathname === collection.pathname ||
      url.username || url.password || url.search || url.hash || /%2f|%5c/i.test(url.pathname) || !resettable(event)) {
    throw new ResetError('Refusing to delete anything except a StrokeBridge-created event in the selected collection.')
  }
  if (!/^"[^"\r\n]+"$/.test(event.etag ?? '')) throw new ResetError('An event has no strong ETag; no deletion was attempted.')
  return url.href
}

export async function backupEvents(config, events, directory) {
  // Validate the whole plan before storing or deleting any part of it.
  for (const event of events) checkedTarget(config, event)
  await mkdir(directory, { recursive: true, mode: 0o700 })
  await writeFile(join(directory, 'manifest.json'), JSON.stringify({ collection: config.url, events: events.map((event, index) => ({ file: `${index + 1}.ics`, href: event.href, etag: event.etag })) }, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
  for (const [index, event] of events.entries()) await writeFile(join(directory, `${index + 1}.ics`), event.data, { flag: 'wx', mode: 0o600 })
}

export async function deleteEvents(config, events, fetcher = fetch) {
  const targets = events.map(event => checkedTarget(config, event))
  const auth = 'Basic ' + Buffer.from(`${config.username}:${config.password}`, 'utf8').toString('base64')
  let deleted = 0
  for (const [index, event] of events.entries()) {
    // Never retry DELETE after an uncertain response. If-Match protects edits
    // made after the preview/listing; a conflict stops remaining deletions.
    let response
    try {
      response = await fetcher(targets[index], { method: 'DELETE', headers: { Authorization: auth, 'If-Match': event.etag }, redirect: 'manual', signal: AbortSignal.timeout(120_000) })
    } catch { throw new ResetError(`Deletion outcome is uncertain after ${deleted} confirmed deletion(s). Run the preview again before proceeding.`) }
    await response.body?.cancel()
    if (![200, 204].includes(response.status)) throw new ResetError(`Deletion stopped at HTTP ${response.status} after ${deleted} confirmed deletion(s). Refresh the preview before proceeding.`)
    deleted++
  }
  return deleted
}

export async function main(args = process.argv.slice(2)) {
  const { values } = parseArgs({ args, options: { calendar: { type: 'string' }, config: { type: 'string', default: '.data/azure/deploy.yaml' }, apply: { type: 'boolean', default: false }, help: { type: 'boolean', default: false } } })
  if (values.help) {
    console.log('Usage: npm run demo:reset -- --calendar FULL_DEMO_EDIT_URL [--apply]\nPreview is read-only. --apply backs up and deletes only StrokeBridge-created events. Discard month drafts in the UI first. Run from the strokebridge directory.'); return
  }
  if (!values.calendar) throw new ResetError('Specify --calendar with the full demo calendar Edit URL. Preview is the default.')
  const doc = JSON.parse(await readFile(values.config, 'utf8'))
  const secrets = Object.fromEntries(doc.properties.configuration.secrets.map(item => [item.name, item.value]))
  const env = Object.fromEntries(doc.properties.template.containers[0].env.map(item => [item.name, item.value ?? secrets[item.secretRef]]))
  const config = caldavConfig(env)
  if (!config || collectionUrl(values.calendar).href !== config.url) throw new ResetError('The requested calendar must exactly match the private deployment configuration.')
  const client = createCalDavClient(config)
  const plan = resetPlan(await client.read())
  console.log(`Calendar: ${config.url}`)
  console.log(`Handwriting resources preserved: ${plan.handwritingCount}`)
  console.log(`Other event resources preserved: ${plan.otherEventCount}`)
  console.log(`StrokeBridge-created events ${values.apply ? 'to delete' : 'available to reset'}: ${plan.events.length}`)
  for (const [index, resource] of plan.events.entries()) console.log(`  ${index + 1}. ${JSON.stringify(readEvents(resource.data)[0].title)} — ${new URL(resource.href).pathname.split('/').at(-1)}`)
  if (!plan.events.length) return
  if (!values.apply) { console.log('Preview only: nothing changed. Repeat with --apply to back up and delete these demo events.'); return }
  const backup = resolve('.data/demo-event-backups', `${new Date().toISOString().replace(/[:.]/g, '-')}-${randomUUID()}`)
  await backupEvents(config, plan.events, backup)
  console.log(`Private event backup: ${backup}`)
  const count = await deleteEvents(config, plan.events)
  console.log(`Deleted ${count} event(s). Reload calendar in StrokeBridge, then sync BOOX. Handwriting and StrokeBridge recovery metadata were not deleted.`)
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main().catch(error => {
    // Do not print exceptions containing private config/URLs/credentials. A
    // request may have completed despite losing its response; rerun preview.
    if (error instanceof ResetError || error instanceof CalDavError) console.error(error.message)
    else console.error('Reset could not complete. Check the arguments, private configuration and calendar availability.')
    console.error('Run preview again before repeating deletion. Private backups, if created, remain in .data/demo-event-backups/.')
    process.exitCode = 1
  })
}
