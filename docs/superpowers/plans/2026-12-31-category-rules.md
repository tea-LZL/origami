# Category Rules Implementation Plan

> **For agentic workers:** Use the executing-plans workflow and track steps with checkboxes.

**Goal:** Subject-scoped category rules with live refresh, persistent undo, and Settings management.
**Architecture:** Core `category_overrides` replaces sender rules with sender+subject rules and adds snapshot restore/delete/clear commands. Adapter matches subject rules, persists undo through those commands, and emits a refresh event consumed by the mailbox sidebar. Settings renders and removes rules.
**Tech Stack:** Rust/SQLite store + sidecar JSON-lines, TypeScript/React Proton adapter and settings panel, Vitest, cargo test.

## Tasks

- [ ] **Task 1: Core subject rules and override management**
  - Add sender+subject matching, migration v21 deleting sender scopes, replace/delete/clear store methods and sidecar commands.
  - Tests: update `category_overrides_persist_move_and_learn_sender_rule`; add tests for different-subject isolation, restore, delete cascade, clear.
- [ ] **Task 2: Adapter live refresh and durable undo**
  - Match subject rules in `categoryForEnvelope`; snapshot previous override rows before category moves; restore through core on undo; refresh + emit event on move/undo.
  - Test: adapter category move matches same subject, ignores same-sender different subject, undo restores rules and emits change event.
- [ ] **Task 3: Settings category rules UI**
  - Add `OrigamiCategoryRulesSection` listing sender+subject rules with Remove and Clear all; wire into Settings.
  - Test: component lists rules, removes one, clears all; add to CI list.
- [ ] **Task 4: Verify and rebuild**
  - Run frontend tests, cargo tests, builds; restart app and verify live behavior.
