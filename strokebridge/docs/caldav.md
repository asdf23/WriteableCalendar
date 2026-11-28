# Connect StrokeBridge to CalDAV

Create a calendar collection on your own Radicale server and use that collection's
full HTTPS Edit URL. Configure the BOOX app to use the same collection. The current
integration is exercised against Radicale; other servers may need compatibility work.

For local development, create an ignored `.env.local` in `strokebridge/`:

```dotenv
STROKEBRIDGE_CALDAV_URL=https://calendar.example/your-user/your-calendar/
STROKEBRIDGE_CALDAV_USERNAME=your-user
STROKEBRIDGE_CALDAV_PASSWORD=replace-with-your-own-password
STROKEBRIDGE_REVIEW_PATH=./.data/review.json
```

Set all three CalDAV settings and restart `npm run dev`. Never use a `VITE_`
prefix for credentials: Vite-prefixed values can enter browser assets. Credentials
belong in backend settings, not URLs or checked-in files. Removing all three
CalDAV settings returns development to local-file mode.

Opening/reloading reads the collection; **Done** keeps an event draft without
publishing. **Publish month** writes conventional event resources only. No combined
ICS file is uploaded, and no VJOURNAL handwriting is modified. File-mode export
is hidden in live CalDAV mode.

Drafts, stroke fingerprints and interrupted plans are stored in a collection-specific
JSON file beside `STROKEBRIDGE_REVIEW_PATH`. Back up these files. A new collection
gets separate publication metadata. Source bytes and handwriting samples are not
persisted there.

Publication uses conditional creates/updates with ETags. After an uncertain save,
use the exact pending retry in the UI. **Review current calendar** retires remaining
work and keeps events already written. Source changes and external event edits
can require another review; the app does not overwrite them automatically.

Read requests have bounded size/time and retry selected temporary failures once.
Writes are not blindly repeated. Cold starts can take longer than cached reads.
Authentication failures, redirects, invalid resources and partial listings fail
visibly instead of looking like an empty calendar.

## Disposable integration test

Start a separate local Radicale test server with a test user and deletion permission,
then run, for example:

```sh
STROKEBRIDGE_TEST_CALDAV_ORIGIN=http://127.0.0.1:5268   node --experimental-strip-types --test tests/radicale-roundtrip.test.ts
```

The test accepts loopback origins only, creates a uniquely named temporary calendar,
checks publication/recovery and removes only its own collection. It never uses the
configured live calendar. Ordinary `npm test` skips this test unless explicitly enabled.
