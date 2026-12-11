---
title: Accounts and secrets
type: architecture
status: current
updated: 2026-12-11
sources:
  - crates/origami-core/src/config.rs
  - crates/origami-core/src/oauth.rs
  - crates/origami-core/src/provider_hints.rs
  - crates/origami-core/src/sync.rs
  - crates/origami-core/src/store.rs
  - crates/origami-core/src/blob.rs
  - crates/origami-app/src/oauth_flow.rs
  - crates/origami-app/src/commands.rs
  - crates/origami-app/src/state.rs
  - crates/origami-core/Cargo.toml
  - ui/src/lib/AddAccount.svelte
  - docs/IMPROVEMENT_PLAN.md
---

# Accounts and secrets

## Configuration

Account configuration is TOML (`crates/origami-core/src/config.rs`). Secrets are never
written into the TOML: the config stores a **secret indirection** with a keyring-backed
variant (`Secret::Keyring { entry }`) and supports an external-command secret for
`pass`-style setups.

## Keyring

Implemented with the `keyring` crate v3 (`sync-secret-service`, plus the native macOS and
Windows backends), which talks to the Secret Service (GNOME Keyring / KWallet). Passwords and
OAuth refresh tokens live there.

> **Drift note:** `docs/PLAN.md` names `oo7`/libsecret as the intended secret store. The
> implemented dependency is the `keyring` crate. See [[known-drift]].

## Onboarding wizard

`AddAccount.svelte` is a three-step dialog (email → configure → done). Domain lookup goes
through `provider_hints` (`crates/origami-core/src/provider_hints.rs`): Gmail, Microsoft,
Yahoo, iCloud, Fastmail, Purelymail, and Proton Bridge defaults.

**Current wizard paths:**

- **Microsoft** — OAuth PKCE is the primary button; password is an alternate.
- **Gmail, iCloud, Yahoo, Fastmail** — app password (`auth: login`). Gmail does not offer
  "Sign in with Google". A rejected Gmail app password gets a dedicated command-layer
  explanation (`classify_login_error`).
- **Purelymail** — account password (`auth: login`, `imap.purelymail.com:993` /
  `smtp.purelymail.com:465`); the wizard shows a hint that an app password is required only
  when Two-Factor Authentication is enabled (regression test
  `provider_hints::tests::purelymail_hints_fill_imap_smtp_login`).
- Unknown domains — manual IMAP/SMTP fields.

On success the wizard selects that account's Inbox and leaves Inbox sync running.
Dialogs use `trapFocus`. Details: [[sidebar-folders-tags-onboarding]].

## OAuth2

`crates/origami-core/src/oauth.rs` plus `crates/origami-app/src/oauth_flow.rs` implement the
PKCE flow for **Google and Microsoft** in the shell:

- a dedicated local-host redirect listener captures the authorization code;
- token exchange uses `reqwest` (rustls) with JSON;
- a token manager refreshes **before sync and every 45 minutes**, rotating
  provider-issued refresh tokens in the keyring;
- when a refresh token is revoked, the account surfaces provider reauthentication.

The wizard currently **uses** Microsoft OAuth and **does not offer** Google OAuth, even
though `oauth.google_client_id` remains in config. See [[known-drift]].

Password auth (PLAIN/LOGIN/SCRAM) is equally supported; SASL uses XOAUTH2/OAUTHBEARER via
`io-imap` ([[backend-seam]]).

## Removing an account

`remove_account` (`crates/origami-app/src/commands.rs`) resolves the account's local UUID,
cancels and joins its sync and OAuth-refresh tasks (`stop_account_sync_and_wait` in
`crates/origami-app/src/state.rs`), deletes the keyring secrets and config entry, then purges
the local store through `SyncEngine::purge_account`
(`crates/origami-core/src/sync.rs`):

- `Store::delete_account_data` (`crates/origami-core/src/store.rs`) deletes the `accounts`
  row in one transaction; the existing foreign keys cascade folders, envelopes,
  `message_cache`, and `sync_state`. FTS rows are deleted first because the index is
  maintained by hand, and `outbox` rows (keyed by the app-owned UUID) and draft links
  (keyed by the config id) have no foreign key.
- Cached RFC 822 bodies are removed only when no surviving message references their content
  hash (`Store::blob_referenced` plus `BlobStore::remove`), so a body shared with another
  account survives.
- Composer drafts are detached from the dead server copy and kept locally; removing an
  account does not destroy unsent text.
- The engine records a removal tombstone before purging; background sync, poll, prefetch,
  and outbox-replay entry points are no-ops for that config id until `revive_account` runs
  on a (re)start, so a queued task cannot re-create the account.
- The purge runs after the config entry is saved, so a purge failure is logged instead of
  reporting a removal that already happened as failed.

Without this purge, Unified Inbox, global search, folder counts, and the tray unread badge
kept serving the removed account's rows (issue #15).

## Invariants

Never log, document, cache in UI state, or expose credentials or tokens. Loading account
settings for editing must not reveal secrets. TLS uses rustls with the platform verifier.

## Related

- [[origami-app]] · [[backend-seam]] · [[ui-state-and-rendering]] · [[sidebar-folders-tags-onboarding]] · [[known-drift]]
