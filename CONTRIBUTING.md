# Contributing

The two folders are independent npm projects. Install their dependencies separately
with `npm ci`. From `calendar/` run `npm test` and `npm run typecheck`; from
`strokebridge/` run `npm test`, `npm run lint`, `npm run build` and
`python3 tests/azure-deployment.test.py`.

Changes to the BOOX native module also need an Android build and physical-device
testing. Generated native projects and dependency folders are not source files.
Keep the sibling folder layout: some interoperability tests exercise both apps.

Preserve stable stroke IDs, page/document identities and deletion records. Never
make StrokeBridge rewrite source ink or infer event text without human review.
Keep publication retries idempotent and retain conditional-write conflict checks.
Do not copy private handwriting into test fixtures; add synthetic geometry instead.

When reporting an issue, include the relevant app, version, BOOX model/firmware
and reproduction steps. Share redacted diagnostics rather than passwords, full
calendar exports or credential-bearing cloud configuration. Use a disposable local
server for tests that write CalDAV resources.
