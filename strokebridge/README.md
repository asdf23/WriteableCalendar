# StrokeBridge

An optional browser companion to [Writable Calendar](../calendar/README.md).
It groups existing handwritten strokes by timing and geometry, suggests dates,
and lets a person correct the groups and supply event details. **No OCR or
handwriting recognition is used. Original ink is read-only.**

## Run locally with the synthetic sample

Use Node.js 24 LTS and npm:

```sh
npm ci
npm run dev
```

Open the loopback URL printed by Vite. Without configuration, the app reads
`data/sample.ics`, a generated six-month example with no personal handwriting.
Use `?d=2026-11` to open a specific page. The sample is not uploaded anywhere.

To use another local ICS file, copy `.env.example` to `.env.local` and set
`STROKEBRIDGE_ICS_PATH` to your file. Keep user calendars outside `public/`,
`dist/` and Git. In file mode, confirming stores metadata locally and **Download
combined ICS** exports events while preserving original ink blocks. The source
file is never overwritten.

For live reads and event publication, follow [CalDAV setup](docs/caldav.md).

## Review workflow

1. Choose a suggested group. Its ink is highlighted on the original month page.
2. Use **Add / Remove** with **Pen / Select** to change membership. **New group
   from selection** handles exceptions to the automatic proposals.
3. Open the calendar/edit icon and enter event details or link an existing event.
4. In CalDAV mode, **Done** and **Next group** keep durable drafts. **Publish month**
   explicitly publishes the prepared changes together.

The menu provides month navigation, **Reload calendar**, **Discard month drafts**,
diagnostics and a **Pause between strokes** grouping slider. The default pause is
four seconds; manual groups and kept/confirmed event associations are protected
when automatic proposals are rebuilt. Unkept selection/group edits reset on reload.

Unassigned notes, phone numbers and decorations are valid handwriting. They stay
in the pending count; there is currently no separate saved note classification.
StrokeBridge does not require every stroke to become an event.

Confirmed associations use stable stroke IDs. New ink becomes pending, and changed
or missing linked ink is flagged for review. Erasing source strokes never
automatically deletes an event. Recurrence editing and handwriting recognition
are outside the current scope.

## Production hosting

`npm run build` creates the browser assets. `npm start` serves those assets and the
API through the production Node host. It requires the CalDAV connection settings,
`STROKEBRIDGE_PUBLIC_ORIGIN` and durable metadata storage. Unlike Vite development,
`npm start` reads process environment and does not automatically load `.env.local`.

The UI/API use a browser password prompt with the same configured credentials as
CalDAV. This is a separate login, not a shared session; update both configurations
when changing the server password. Only `/healthz` is anonymous.

See [Docker and Azure hosting](docs/hosting.md). Static `dist/` hosting alone does
not provide the API or storage. Azure is optional; any suitable Node host can be used.

## Tests

```sh
npm test
npm run lint
npm run build
python3 tests/azure-deployment.test.py
```

Tests use synthetic data. The real Radicale round-trip test is opt-in and accepts
only a disposable loopback test server; see [CalDAV setup](docs/caldav.md).

See [architecture](docs/architecture.md), [data format](docs/data-format.md), and
[resetting demo events](docs/demo-reset.md).
