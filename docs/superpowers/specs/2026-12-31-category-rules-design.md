# Category rules and live category refresh

**Goal:** Moving mail into an Inbox category should update all matching mail immediately, be permanently undoable, and expose removable learned rules in Settings. Rules match the sender **and subject**, not the whole sender.

## Behavior

- Moving a message/conversation to a category records the message/thread override plus a sender+subject rule, except transactional mail moved back to Primary.
- The adapter refreshes its in-memory category overrides and emits `origami:category-overrides-changed`; the mailbox list and counters reload immediately.
- Undo restores the exact previous `category_overrides` rows in the core database, refreshes overrides, and emits the same event.
- Settings gains a **Category rules** section listing sender+subject rules with Remove, plus a Clear all category rules action. Removing a subject rule also removes direct message/thread overrides for matching mail so those messages return to their automatic categories.
- Migration v21 removes legacy sender-wide rules; sender scopes are no longer loaded or learned.
