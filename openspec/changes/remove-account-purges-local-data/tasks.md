# Tasks

## 1. Store purge primitive

- [x] 1.1 Add `Store::delete_account_data(config_id, account_id)` that, in one
  transaction, collects distinct `messages.blob_hash` values for the account,
  deletes its `messages_fts` rows, deletes `outbox` rows by account UUID,
  detaches `drafts` rows by config id (remote link columns set to NULL), and
  deletes the `accounts` row so the existing foreign-key cascades remove
  folders, messages, `message_cache`, and `sync_state`. Verify with a new
  `crates/origami-core/tests/store.rs` test that seeds two accounts and asserts
  the removed account's rows are gone, the other account's remain, FTS has no
  orphan rows (`assert_store_invariants`), and drafts are detached but retained.
- [x] 1.2 Add `Store::blob_referenced(hash)` and `BlobStore::remove(hash)` (validated
  hash, missing file is not an error). Verify with a store unit test that a hash
  referenced by a surviving message reports true and an unreferenced hash reports
  false, plus a blob unit test that remove deletes the file and is idempotent.

## 2. Engine purge path

- [x] 2.1 Add `SyncEngine::purge_account(config_id, account_db_id)` that acquires
  the prefetch-per-account lock and the account lock, calls
  `delete_account_data`, then deletes each returned hash only when
  `blob_referenced` is false. Verify with a `crates/origami-core/tests/` test
  that seeds an account with a blob-backed message and a second account, then
  asserts the exclusive blob file is gone while a shared blob file survives.

## 3. Stopping account tasks deterministically

- [x] 3.1 Track the spawned sync-loop and OAuth-refresh `JoinHandle`s per account
  in `AppState`; add an async stop-and-wait path that cancels the token, aborts
  the handles, and awaits them with a bound. Keep `stop_account_sync`
  synchronous (cancel + abort) for the tray-quit path. Add an engine removal
  tombstone checked by every background entry point, cleared by
  `revive_account` when an account is (re)started. Verify with the
  stop-and-wait test, the tombstone/revive test, and the purge test's queued
  prefetch assertion.

## 4. Wire removal

- [x] 4.1 In `remove_account`, resolve the account's local UUID, stop-and-wait for
  its tasks, remove the config entry, then call `SyncEngine::purge_account`; log
  and continue if the purge fails. Verify with a command-level test (or an
  extracted helper) that the returned account list excludes the removed account
  and that a second call for an unknown account is a no-op.

## 5. Documentation

- [x] 5.1 Update `docs/wiki/architecture/accounts-and-secrets.md` (and, if it
  mentions account removal, `docs/wiki/architecture/store-and-search.md`) to
  state that removal purges the account's store rows, FTS rows, outbox rows, and
  unreferenced blobs, and detaches drafts. Verify the pages are consistent with
  the implemented behavior and cite the changed source paths.

## 6. Integration verification

- [x] 6.1 Run `cargo test --workspace --all-targets`, `cargo clippy --workspace
  --all-targets -- -D warnings`, and `cargo fmt --all -- --check`; verify all
  pass.
