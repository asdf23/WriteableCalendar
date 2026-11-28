# Handwriting and event data

The shared container is iCalendar. Each landscape month page is a VJOURNAL with
a stable UID and `X-BOOX-LANDSCAPE-MONTH:YYYY-MM`. JSON handwriting is held in a
base64 ATTACH property. Packed samples contain normalized x/y, pressure and time.
The grid is Sunday-first with six rows; it includes visible adjacent-month dates.

`X-BOOX-CALENDAR-ID` identifies a document where present. Canonical tablet page
UIDs also carry that identity. Different month pages can retain different document
IDs; preserve each page's identity. Missing or colliding stroke IDs are flagged
rather than silently reassigned.

`X-BOOX-DELETED-STROKE:<id>` records deletion independently of temporary Undo.
Merge unions deletion IDs and excludes matching strokes. Empty month journals
can remain meaningful when they contain deletion records or linked-event issues.

Conventional events are VEVENTs. `X-STROKEBRIDGE-SOURCE;VALUE=TEXT` carries a JSON
object with version `v: 1`, `calendarId`, `pageUid`, `month` and `strokeIds`.
`X-STROKEBRIDGE-COMMIT` identifies a publication operation for verified retries.
These extensions preserve ordinary event behavior in other CalDAV clients.

StrokeBridge preserves unrelated event properties, alarms and timezone components
when it can edit a resource safely. Recurring, ambiguous or mixed-component
resources are refused rather than rewritten. Ink journals are never publication
targets. Removing a source link keeps the event. Missing source ink is a review
issue, not an instruction to delete the event.

The tablet's **Show events** switch controls all conventional event labels; ink
always remains visible. The public `data/sample.ics` file contains only generated
example geometry and is safe to redistribute.
