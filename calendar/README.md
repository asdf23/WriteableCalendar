# Writable Calendar for BOOX

A landscape month calendar with native BOOX pen input. Write anywhere on a page,
including across date boundaries and in the margins. Positions are stored
relative to the grid so ink can be replayed after rotation or reopening.

## Use the calendar

- Write with the pen. Pinch with two fingers to zoom up to 4× and pan with two fingers.
- **Erase strokes** removes whole strokes touched by the pen. One erase gesture
  is one undo action. **Undo / Redo** applies to recent edits in the current month.
- **New** opens a blank calendar. **Open .ics** imports events and compatible ink.
  **Save .ics** exports a portable copy and leaves the source file intact.
- Event labels start hidden when the app opens. **Show events** displays all
  event labels, including those created in StrokeBridge.

Undo history is temporary: up to 30 actions and 20,000 referenced samples, and it
expires after three minutes without a completed editing action. It clears when
changing months/calendars, importing, syncing or reloading. Permanent deletion
records are separate from undo history and prevent stale copies resurrecting ink.

## Build and run

Requirements: Node.js 24 LTS, npm, an Android development environment with JDK 17
and Android SDK 36, and a BOOX device with USB debugging enabled. Pen input needs
the native module compiled into the app; Expo Go and the browser preview do not
provide BOOX hardware ink. See [Expo's Android setup](https://docs.expo.dev/guides/local-app-development/).

From this folder:

```sh
npm ci
npm run android
```

Connect the tablet by USB and accept its debugging prompt. Select the device if
Expo asks. For later TypeScript-only development use `npm start`; rebuild after
changing Kotlin or an Expo config plugin. `npm run web` is a UI preview.

To build a standalone local test APK:

```sh
npx expo prebuild --platform android
cd android
./gradlew :app:assembleRelease -PreactNativeArchitectures=arm64-v8a
```

The output is `android/app/build/outputs/apk/release/app-release.apk` relative to
this folder. Expo's generated project uses its debug key for this local test;
configure your own release signing before distributing signed updates. Generated
Android/iOS projects, signing keys and APKs are excluded from Git.

## Connect to Radicale

Create a CalDAV collection on your own Radicale server. On the tablet, choose
**Server** and enter its full HTTPS calendar **Edit** URL plus your username and
password. **Connect and sync** opens that calendar. Enable **Include ink from the
open calendar** only when you intend to merge local handwriting into it. Login
credentials are stored through Android's secure store.

**Sync now** downloads server events/ink and uploads new local ink. You may keep
writing or turn pages while syncing; strokes completed after sync starts join
the next sync. Temporary read failures are retried; uncertain uploads require
**Retry sync**, which reads the current server state before uploading again.

Handwriting is stored in one `VJOURNAL` resource per month with normalized
landscape coordinates. Deletions use `X-BOOX-DELETED-STROKE` IDs; use an updated
build on every device editing the same ink. The tablet reads conventional events
from CalDAV; [StrokeBridge](../strokebridge/README.md) creates and edits events.

## Validate changes

```sh
npm test
npm run typecheck
```

The provenance tests import the companion's source, so retain the sibling
`strokebridge/` folder. After generating the Android project, native tests run with
`./gradlew :boox-device:testDebugUnitTest` from `android/`. Test hardware ink,
erase/undo/redo, zoom/pan, rotation, save/reopen and sync on a physical BOOX.

Installation applies `patches/ical.js+2.2.1.patch` automatically. The patch avoids
repeatedly copying large attachments during iCalendar line folding, while keeping
UTF-8 and the 75-byte folding limit intact. Keep `ical.js` pinned until its
replacement is checked on the device.

## Artwork and native integration

The launcher artwork is in `assets/`. Run `node scripts/prepare-app-icon.cjs`, then
`npx expo prebuild --platform android --no-install` to regenerate native assets.
The local module lives in `modules/boox-device/`; Expo config plugins add the BOOX
Maven repository, landscape behavior and calendar-file intents.

The app uses BOOX's `TouchHelper` for native pen input. Device/firmware behavior
may differ. See the [Onyx pen SDK examples](https://github.com/onyx-intl/OnyxAndroidDemo/blob/master/doc/Onyx-Pen-SDK.md)
and [third-party notes](../THIRD_PARTY.md).
