# Proposal

## Why

Removing an account only deletes its config entry, keyring secrets, and in-memory
caches; every cached envelope, body, and outbox row stays in the local SQLite store
and blob directory. Because Unified Inbox, global search, and the tray badge query
the store directly, a "removed" account keeps appearing there, keeps its mail on
disk, and can resurface if the same config id is reused. This is a correctness and
privacy defect (issue #15).

## What Changes

- `remove_account` purges the account's local store data in the same user action:
  account row, folders, envelopes, parsed-display cache rows, sync checkpoints,
  FTS rows, and queued outbox operations.
- Cached RFC 822 blobs are removed when no remaining message references them;
  blobs still referenced by another account are kept.
- Composer drafts linked to the removed account are detached from their server copy
  and kept locally instead of being silently destroyed.
- Removal becomes race-safe: the account's sync and OAuth refresh tasks are
  cancelled and joined/aborted before the purge, so an in-flight pass cannot
  recreate the account row after cleanup.
- A purge failure is logged and reported without rolling back the config removal.

## Capabilities

### New Capabilities

- `account-lifecycle`: account add/remove/update semantics, including what local
  state an account owns and what must be destroyed or preserved when it is removed.

### Modified Capabilities

<!-- No existing specs in this repository yet. -->

## Impact

- `crates/origami-app/src/commands.rs` — `remove_account` gains the purge step.
- `crates/origami-app/src/state.rs` — per-account task handles; a cancellable and
  joinable stop path.
- `crates/origami-core/src/sync.rs` — `SyncEngine::purge_account` serialized with
  account work.
- `crates/origami-core/src/store.rs` — `delete_account_data` and
  `blob_referenced`; manual FTS cleanup because cascades cannot reach it.
- `crates/origami-core/src/blob.rs` — `BlobStore::remove`.
- Tests: store-level cascade/FTS/outbox/blob assertions plus engine purge coverage.
- No schema migration: existing foreign keys already cascade folders, messages,
  `message_cache`, and `sync_state`; the fix adds the missing explicit deletes.
