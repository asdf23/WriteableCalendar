# Architecture

Writable Calendar and StrokeBridge communicate through an existing CalDAV
collection. The tablet writes month-page ink. StrokeBridge reads it on demand
and publishes conventional calendar events only after human confirmation. Other
calendar clients display those events normally.

## Components

- `src/analysis/`: deterministic temporal/spatial grouping and date suggestions.
- `src/review/`: visual selection, event dialogs and review-state reconciliation.
- `server/ics.ts`: parses BOOX landscape journals, stable IDs and deletion records.
- `server/caldav.ts`: authenticated collection listing, conditional reads and event writes.
- `server/publication.ts`: durable month drafts, event plans, receipts and retry recovery.
- `server/production.ts`: authenticated built assets/API, explicit origin checks and volume validation.

The React interface and API are served together. Development uses Vite middleware;
production uses Node's HTTP server. Proposals are generated on demand, with no
background polling, processing service or persistent handwriting mirror.

## Grouping and review

Temporal clusters are refined using spatial proximity, enclosure and week-wrap
geometry. Date association is separate and can be uncertain or span multiple days.
Humans supply all event text. The page is the drawing surface: strokes may occupy
margins, cross cells or refer to dates on an adjacent month. Unique stable IDs,
not array indices, identify confirmed handwriting.

On opening, review priority is the current month, future months ascending, then
past months descending. The browser supplies its local current month; the server's
timezone does not choose it. Explicit month links remain browsable. Confirmed
associations are preserved; new or changed ink can make a page actionable again.
Unassigned notes and decorations remain pending without forcing event creation.

## Publication and concurrency

Kept drafts are metadata-only and survive reloads. Publication preflights all
affected events and source stroke hashes, coalesces repeated edits, then writes
each final VEVENT conditionally. Stable UIDs and commit tokens identify writes
whose responses were lost. Durable receipts and plans support retry after restart.
Multiple resource writes are not one atomic transaction. Review/retry preserves
already-published events and never rewrites handwriting journals.

Parsed source snapshots and grouping results are disposable process-memory caches.
The collection is refreshed explicitly; unchanged strong ETags reuse cached data.
A failed read never becomes an empty calendar or silently erases review state.

The current metadata backend is an atomically replaced JSON file with an exclusive
operation lock. Deploy one writer instance and avoid overlapping revisions.
Scaling to multiple writers requires a coordination/storage change. Preserve
metadata during updates: published provenance cannot restore historical stroke
hashes, pending plans or unpublished drafts by itself.
