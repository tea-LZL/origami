# Spec Delta

## Purpose

Defines the lifecycle of a configured mail account, including which local state an
account owns and what must be destroyed or preserved when the user removes it.

## ADDED Requirements

### Requirement: Removing an account deletes its local mail data

When an account is removed, the system SHALL delete that account's local store
data: the account record, its folders, envelopes, cached parsed messages, sync
checkpoints, search-index rows, and queued outbox operations. Data that belongs to
other accounts SHALL be unaffected.

#### Scenario: Cached mail and checkpoints are removed

- **GIVEN** an account with cached folders, envelopes, parsed message rows, and sync checkpoints
- **WHEN** the user removes that account
- **THEN** no store rows for that account's folders, envelopes, parsed messages, or checkpoints remain
- **AND** rows belonging to other accounts remain unchanged

#### Scenario: Queued operations are removed

- **GIVEN** an account with pending outbox operations
- **WHEN** the user removes that account
- **THEN** no outbox rows for that account remain

#### Scenario: Search index has no orphan rows

- **GIVEN** an account whose messages were indexed for search
- **WHEN** the user removes that account
- **THEN** the search index contains no rows for the deleted messages
- **AND** store integrity checks report no orphaned index rows

### Requirement: Global mail views exclude a removed account

The system SHALL answer every cross-account view from live store data, so a removed
account's mail does not appear in Unified Inbox, global search results, folder
counts, or the unread badge.

#### Scenario: Unified Inbox after removal

- **GIVEN** two accounts with unread inbox mail, viewed as Unified Inbox
- **WHEN** the user removes one account
- **THEN** Unified Inbox shows only the remaining account's messages

#### Scenario: Search and unread count after removal

- **GIVEN** a message from an account that is later removed
- **WHEN** the user searches for that message
- **THEN** no result from the removed account is returned
- **AND** the tray unread count excludes the removed account's mail

### Requirement: Account removal deletes only unreferenced cached bodies

The system SHALL remove a cached message body when no remaining message references
it, and SHALL retain a body that another account still references.

#### Scenario: Exclusive body is deleted

- **GIVEN** a cached message body referenced only by the account being removed
- **WHEN** the user removes that account
- **THEN** the cached body file is deleted

#### Scenario: Shared body is retained

- **GIVEN** a cached message body also referenced by a message in another account
- **WHEN** the user removes the first account
- **THEN** the cached body file is retained
- **AND** the other account's message still opens from cache

### Requirement: Account removal is safe against in-flight account work

The system SHALL stop the account's background sync and token-refresh work before
purging, and SHALL NOT allow a stopping task to recreate the account's local data
after the purge.

#### Scenario: Removal during a running sync

- **GIVEN** an account whose sync task is currently running
- **WHEN** the user removes that account
- **THEN** the sync task is stopped before the purge completes
- **AND** no account, folder, or envelope row for that account exists after removal

### Requirement: Account removal preserves unsent local drafts

The system SHALL keep the user's unsent composer drafts when their account is
removed, detaching them from the removed account's server copy instead of deleting
the draft content.

#### Scenario: Draft survives account removal

- **GIVEN** a saved composer draft linked to an account
- **WHEN** the user removes that account
- **THEN** the draft content is still stored locally
- **AND** it no longer references a remote mailbox, UID, or account
