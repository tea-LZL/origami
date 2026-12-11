# Design

## Context

See `proposal.md` for motivation. The relevant current state:

- `Store::open` enables `PRAGMA foreign_keys = ON`. `folders` cascades from
  `accounts`, `messages` and `sync_state` cascade from `folders`, and
  `message_cache` cascades from `messages` (`crates/origami-core/src/store.rs`).
- `messages_fts` is an FTS5 table maintained by hand, not by triggers. Cascades
  therefore delete `messages` rows but leave FTS rows orphaned; existing code
  deletes FTS rows explicitly in `delete_folder_rows`, `clear_folder_messages`,
  and `delete_message_by_uid`.
- `outbox.account_id` stores the app-owned account UUID and has no foreign key.
- `drafts.account_id` stores the TOML config id and also has no foreign key.
- `remove_account` (crates/origami-app/src/commands.rs) stops the sync loop,
  clears the display LRU, cancels prefetch, deletes keyring secrets, and removes
  the config entry. It never touches the store.
- Per-account work is a spawned `run_account_loop`, plus an OAuth refresh task.
  Only cancellation tokens are tracked; the task handles are dropped, so a stop
  cannot wait for the task to finish.
- Blob bodies are content-addressed and shared across messages/accounts.

## Goals / Non-Goals

**Goals**

- Make account removal remove every row the account owns, in one transaction.
- Keep other accounts and shared blobs intact.
- Close the window where a stopping task recreates the account after cleanup.
- Keep the fix testable without a Tauri runtime.

**Non-Goals**

- Changing the schema or adding a migration.
- Reworking how account status, config, or keyring secrets are handled.
- Full blob-store garbage collection (only bodies orphaned by this removal).
- Deciding the UX for drafts whose account was removed.

## Decisions

### Purge through a store transaction, with explicit FTS/outbox/draft deletes

Add `Store::delete_account_data(config_id, account_id) -> Result<Vec<String>>`:

1. Open a transaction.
2. Collect distinct `blob_hash` values for the account's messages.
3. Delete FTS rows for the account's messages (`DELETE FROM messages_fts WHERE
   rowid IN (SELECT ... JOIN folders ...)`).
4. Delete `outbox` rows by account UUID.
5. Detach composer drafts by config id (`account_id`, `remote_mailbox`,
   `remote_uid`, `remote_hash`, `remote_uid_validity` set to NULL).
6. Delete the `accounts` row; cascades remove folders, messages,
   `message_cache`, and `sync_state`.
7. Commit, then return the collected hashes.

Rationale: one transaction keeps the purge atomic; deleting the account row
reuses the existing declarative cascade instead of duplicating it. FTS must be
handled before the cascade, and outbox/drafts must be handled because they have
no foreign keys.

Alternative considered: deleting folders/messages explicitly. Rejected — it
duplicates the schema's cascade and risks missing a future table.

Alternative considered: deleting drafts outright. Rejected — destroying unsent
text is user-visible data loss; detaching preserves the content while removing
the dangling remote link.

### Blob cleanup is a reference check, not a sweep

Add `BlobStore::remove(hash) -> Result<bool>` and
`Store::blob_referenced(hash) -> Result<bool>`. After the purge transaction, the
engine deletes each collected hash only if no `messages` row references it.

Rationale: content addressing means a body can be shared by another account; an
unconditional delete would break that account's cached open. A full GC sweep is
out of scope and would need its own safety story.

### Serialize the purge with account work and stop tasks deterministically

Two layers:

- `AppState` keeps each account's spawned `JoinHandle`s (sync loop and OAuth
  refresher) alongside the cancellation token. Removal cancels the token,
  aborts the handles, and awaits them (bounded) so no task can run after the
  purge starts. `stop_account_sync` keeps its synchronous "cancel and abort"
  behavior for tray quit; removal and update use a stop-and-wait variant.
- `SyncEngine::purge_account` acquires the per-account lock (and the
  prefetch-per-account lock) before deleting, so a pass that was already inside
  the engine cannot interleave writes with the purge.

Rationale: cancellation alone is cooperative; an in-flight full sync would
otherwise finish after the delete and re-create the account through
`upsert_account`. Waiting for abort is deterministic and cheap because the
handles are already available.

A lock alone cannot stop a prefetch task that is queued behind it and runs
after the purge has released the lock. The engine therefore records a removal
tombstone before it takes the locks. Every background entry point (full sync,
INBOX fast path, poll, recent/history prefetch, outbox replay) returns early
while the tombstone is set. `revive_account` clears it when the account is
started again, so remove-then-re-add works.

Alternative considered: locking every engine entry point, including the IDLE
fast path. Rejected — it would delay INBOX wakes behind long background sweeps.

### Purge failure does not roll back config removal

`remove_account` performs the config removal first (the user-visible contract),
then purges. A purge error is logged and the command still returns the remaining
accounts. The alternative — failing the command after the config is already
saved — leaves the UI reporting a failure for an account that is gone, and the
next startup has no way to retry.

## Risks / Trade-offs

- **A concurrent sync for another account can write the same hash between the
  reference check and blob deletion** → the reference check is done after the
  purge transaction, and writes are rare for identical bodies; if this becomes
  observable, add an mtime grace window or move GC to a maintenance pass.
- **Aborting the sync task drops an in-flight IMAP conversation** → acceptable
  for removal and account updates; no local transaction spans an await point,
  so no torn database state.
- **A queued background task could re-create the account after the locks are
  released** → the removal tombstone makes every background entry point a no-op
  for the removed config id until it is revived.
- **Detached drafts still carry an account id in the in-memory composer
  session** → the persisted row is detached; the composer already tolerates a
  missing account at send time. Choosing an account for such a draft is a
  separate UX change.
- **Blob shard directories remain after files are deleted** → harmless empty
  two-level directories; a later GC can prune them.

## Migration Plan

No schema migration. Behavior change only. Rollback is a code revert; already
purged accounts are not restorable from the local store (they resync on demand
if the account config is restored).

## Open Questions

None.
