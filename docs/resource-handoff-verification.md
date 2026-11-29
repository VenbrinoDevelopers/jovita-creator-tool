# Shared resource handoff — local verification

Date: 2026-11-12. No production deployment, paid provider submission, or running sandbox image change was performed for this implementation.

## Implemented path

An SDK file field resolves an existing attachment into a stable resource reference. Newly produced workspace files can be uploaded through the authenticated agent control socket. The private server derives ownership from runtime claims; the public broker verifies ownership and signs access or supplies bounded file bytes for the declared API transport. Successful provider responses are encrypted and saved before output import. Imported outputs return stable references usable by a subsequent operation.

The new server endpoints are `/runtime/resources/:attachmentId/access` and `/runtime/resources/uploads/:batchId/complete`. The existing inbound attachment endpoint remains unchanged. Resource completion verifies the object, releases the active upload slot transactionally, and retains storage quota for the seven-day resource lifetime. Repeated completion does not extend retention.

## Checks run

| Layer | Result | Evidence covered |
|---|---|---|
| Runtime | 11 tests passed | Attached-file path and checksum checks; existing receipt and reusable-state behavior |
| SDK | 17 tests passed | Real Unix control socket framing, upload → operation → acknowledgment → download; automatic manifest compatibility marker |
| CLI | 31 tests passed | Manifest, build and validation regressions |
| Public broker | 169 unit tests and 2 journal tests passed | Resource ownership, multipart/binary delivery, URL restrictions, output validation, retry and expiry tombstones; existing provider/hosting regressions |
| Agent resource controls | 6 tests passed; TypeScript build passed | Streaming, concurrent upload deduplication, fresh owner access, downloads, checksum changes and preservation of existing buyer files |
| Private server routes | 5 focused controller/auth tests passed; TypeScript check passed | Read/write scopes, ownership derived from claims, ignored caller ownership fields, legacy attachment route, HMAC replay protection |
| Isolated Mongo integration | 2 tests passed | Actual schemas and transactions; concurrent upload completion releases quota once; interrupted output storage recovers from the persisted receipt without a second provider submit; cross-owner denial; reused output input |

The isolated replica set used port 29556 and unique `resource_handoff_test_*` databases. The tests dropped only their own databases and the temporary Mongo process was stopped afterward. Object storage and upstream provider responses were controlled fixtures; these tests do not prove live R2 or paid-provider execution.

## Remaining rollout and integration checks

1. Build and publish compatible runtime/SDK/CLI packages as a coordinated release. New resource schemas require the new broker; existing signed tools retain legacy behavior.
2. Restart the development public broker with this build in a coordinated window, after the other active acceptance run finishes.
3. Commit and build the agent image through the existing GitHub Action, pull it with `msb`, and select it for an isolated development runtime through Admin. A local TypeScript build does not update an installed sandbox.
4. Run a controlled HTTPS provider canary using live development R2: attach → upload → resolve → provider → owned result → second call → download. Capture actual quota and billing evidence. Repeat with an interrupted import and the same call ID.
5. Adopt the typed file fields in affected miniapps and verify their installed releases through normal publication. Do not claim all existing apps have migrated automatically.

## Practical limits

Resources are private and time-limited, not permanently public. Library publication must make its separate permitted durable copy. Provider-specific file-ID APIs still need their declared upload route. An expired upstream result URL cannot be renewed without that provider's job/download or refresh API. Media bytes require the configured probe, and large inputs should use URL delivery rather than the bounded byte transports.
