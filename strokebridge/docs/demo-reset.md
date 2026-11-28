# Reset a recording without erasing handwriting

Discard kept month drafts in the workspace menu and resolve any interrupted
publication first. Delete the demo's published events, then choose **Reload
calendar**. Automatic groups are reconstructed from the remaining unassociated
strokes. Sync the BOOX to update its event labels.

There is no localStorage/sessionStorage reset. Published memberships live on
CalDAV events; kept drafts and recovery records live on the server. Unkept group
edits are browser memory and disappear on reload. Do not delete the calendar
collection, its VJOURNAL resources, or StrokeBridge's recovery JSON for this reset.

Use a CalDAV client to delete events, or run the local helper from `strokebridge/`.
It reads your private `.data/azure/deploy.yaml` deployment configuration by default;
`--config` can select another compatible private deployment file. No redeployment
is needed. Set `DEMO_CALENDAR` to your own full demo collection Edit URL:

```sh
npm run demo:reset -- --calendar "$DEMO_CALENDAR"
```

This previews eligible event titles without changing the calendar. To back up
and delete StrokeBridge-created demo events:

```sh
npm run demo:reset -- --calendar "$DEMO_CALENDAR" --apply
```

The selected collection must match the private configuration. The helper reads
fresh state, selects single-event resources with a StrokeBridge-generated UID,
source marker and commit token, and preserves journals, mixed resources and ordinary
events. Before deletion it privately backs up the selected events and URL/ETag
manifest under `.data/demo-event-backups/`. Each DELETE uses `If-Match` and is
attempted once without following redirects. Conflicts or failures stop remaining
deletions; preview again to see actual server state. Earlier successful deletions
remain deleted, with their backups retained.

Avoid concurrent editing/publication during reset. Backups can include personal
event details and must remain private. The helper never clears Azure metadata
or targets handwriting. Tests use synthetic resources and never delete live data.
