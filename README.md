# Writable Calendar

A pen-and-paper month calendar for BOOX e-ink tablets, with an optional companion
that turns selected handwriting into ordinary calendar events.

Write naturally on the tablet: appointments, phone numbers, reminders and notes
can share the page. StrokeBridge helps a person organize that ink into events
later. It groups strokes by timing and geometry; **it does not read handwriting**.

## Watch the workflow

- Part 1 — Writing on the BOOX calendar
  
https://github.com/user-attachments/assets/cbac89eb-d3e5-46c6-850e-7f9ea514c619
  
- Part 2 — Reviewing handwriting with StrokeBridge
  
https://github.com/user-attachments/assets/b7b6407e-b151-4ead-8f24-2c02b09a0db8

The MP4 demonstrations are included in this repository. Open the links to view
or download them.

## Two applications

| Application | Purpose | Start here |
| --- | --- | --- |
| **Writable Calendar** | Native pen input, month navigation, erase/undo/redo, ICS import/export and CalDAV sync on BOOX | [calendar/README.md](calendar/README.md) |
| **StrokeBridge** | Browser workspace for grouping ink, entering event details and publishing conventional events | [strokebridge/README.md](strokebridge/README.md) |

Both applications have their own npm dependencies and build commands. They are
ordinary sibling folders in one Git repository; there are no nested repositories
or submodules.

## How they work together

1. Write on the BOOX calendar and sync it to a CalDAV calendar, such as Radicale.
2. Open StrokeBridge, review suggested stroke groups and enter event details.
3. Keep drafts, then explicitly publish the month when ready.
4. Sync the BOOX again. **Show events** displays the resulting event labels.
   Other calendar clients can display the same conventional events.

The tablet creates and edits handwriting. StrokeBridge reads the ink and manages
event associations; it never rewrites the handwriting. Deleting ink preserves
published events and can leave source links that need review. Unassigned notes
and phone numbers are a normal part of a handwritten calendar.

## Try StrokeBridge without a server

Install Node.js 24 LTS and npm, then run:

```sh
cd strokebridge
npm ci
npm run dev
```

Open the loopback URL printed by Vite. The included [sample](strokebridge/data/sample.ics)
contains **synthetic geometry only**, with six example month pages and no personal
calendar data. To use your own calendar, follow the
[CalDAV setup instructions](strokebridge/docs/caldav.md).

The BOOX app requires an Android development build with its native module; its
pen input does not run in Expo Go. See the [build instructions](calendar/README.md#build-and-run).

## Project status

This is an early, working project tested on the author's BOOX device. The full
tablet → CalDAV → hosted StrokeBridge → CalDAV → tablet workflow has been used
successfully. Other models and firmware need testing. This source release does
not include a prebuilt APK or a public hosted calendar service.

See [architecture](strokebridge/docs/architecture.md),
[privacy and data](docs/privacy.md), and [contributing](CONTRIBUTING.md).

## License

This repository uses the [GNU GPL version 3](LICENSE). Dependencies retain their
own licenses; see [third-party notes](THIRD_PARTY.md), including the BOOX pen SDK.
This is an independent project, not an official BOOX application.
