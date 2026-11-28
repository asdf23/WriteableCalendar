# Production hosting

Serve the browser UI and API together with Node.js 24 LTS. Keep CalDAV credentials
and metadata on the backend. Hosting the static `dist/` folder by itself is insufficient.

```sh
npm ci
npm run build
```

Inject `STROKEBRIDGE_CALDAV_URL`, `STROKEBRIDGE_CALDAV_USERNAME`,
`STROKEBRIDGE_CALDAV_PASSWORD`, `STROKEBRIDGE_PUBLIC_ORIGIN` and
`STROKEBRIDGE_REVIEW_PATH`, then run `npm start`. This command reads process
environment; it does not automatically load the development `.env.local` file.
The public origin is the HTTPS scheme and hostname, without a path. HTTP is
accepted only for loopback development.

The built UI/API use HTTP Basic login with the configured CalDAV credentials.
The web login and Radicale login use the same configured values, not shared
sessions or automatic password synchronization. Use HTTPS and update both server
configurations when changing the password. `/healthz` is the only anonymous route;
it checks local startup readiness rather than live CalDAV availability.

## Docker

From `strokebridge/`:

```sh
docker build --platform linux/amd64 --tag strokebridge:local .
```

Provide backend settings at runtime using your deployment's secret mechanism.
For local testing you may use an ignored, private environment file:

```sh
docker run --rm -p 127.0.0.1:8080:8080   --env-file .env.production.local   --mount type=volume,source=strokebridge-data,destination=/data   strokebridge:local
```

The image defaults to `/data/review.json`, runs as UID/GID 1000 and requires
`/data` to be a volume mount. A missing mount or failed write/flush/rename check
stops startup. The build context excludes credentials, personal ICS files, notes,
Git history, generated output and metadata.

## Azure Container Apps

Use a separate Container App, HTTPS ingress on port 8080, a private image registry
with pull identity, and a dedicated Azure Files share mounted at `/data`. The
configuration helper uses SMB mount options for UID/GID 1000. Resource group,
environment, registry, identity and storage names are specific to your deployment;
this repository contains no shared hosted service or author infrastructure settings.

The included helper prepares a private, JSON-formatted YAML deployment file:

```sh
python3 scripts/prepare-azure.py   --environment-id "$AZURE_ENVIRONMENT_ID"   --identity-id "$AZURE_PULL_IDENTITY_ID"   --registry "$AZURE_REGISTRY_HOST"   --image "$AZURE_REGISTRY_HOST/strokebridge:your-version"   --origin "https://your-strokebridge-host.example"   --calendar "https://calendar.example/your-user/your-calendar/"   --location eastus   --storage-name your-strokebridge-storage
```

Create the Azure resources first, using your own names and region. The helper
does not contact Azure. It prompts for credentials, writes a mode-0600 file under
the ignored `.data/` directory and refuses to overwrite prior output. Inspect it
locally, then use Azure CLI's `az containerapp create --yaml` with your resource
group and app name. Keep credential-bearing YAML out of Git and shared diagnostics.
See [Azure storage mounts](https://learn.microsoft.com/en-us/azure/container-apps/storage-mounts)
and [managed-identity image pulls](https://learn.microsoft.com/en-us/azure/container-apps/managed-identity-image-pull).

## One writer, backups and recovery

Keep the replica limit at one. This limit is per revision: normal single-revision
Azure rollouts briefly overlap old and new instances. Use a stop-first maintenance
window for this file-based store: finish saves, switch to multiple revision mode,
deactivate the old revision(s), wait for all replicas to stop, back up metadata,
and deploy the replacement. Apply the same procedure for rollback. Multiple
writers require a separate storage/coordination change.

Back up the CalDAV calendar and StrokeBridge metadata independently. Test that
an unpublished draft survives an actual hosted restart, then publish it and verify
the result in another calendar client. Seeing ink again alone tests the CalDAV
read path, not draft persistence.

A crashed save may leave a `.lock` file. Stop every writer before removing only
a stale lock. Preserve publication JSON and use the existing retry/review workflow
after restarting. Never delete metadata merely to reset demo event groups.
