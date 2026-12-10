---
title: Overview
type: overview
status: current
updated: 2026-12-11
sources:
  - README.md
  - docs/PLAN.md
  - docs/IMPROVEMENT_PLAN.md
  - crates/origami-core/src/lib.rs
  - docs/superpowers/specs/2026-09-26-hardening-caching-palette-design.md
---

# Origami — overview

Origami is a **provider-neutral, offline-first Linux desktop email client**. The product
target is Arch Linux and Wayland/Hyprland first, while the architecture stays portable.
Version `0.10.0`; workspace edition 2021, `rust-version` 1.89.

## Stack

| Concern | Choice |
|---|---|
| Core | Rust 2021 — `origami-core`, UI-agnostic |
| Desktop shell | Tauri 2 — `origami-app` |
| UI | Svelte 5 runes + TypeScript + Vite — `ui/` |
| Debug surface | Rust CLI — `origami-cli` |
| Persistence | SQLite/WAL + FTS5 + content-addressed blobs |
| Protocols | IMAP and SMTP behind Origami-owned traits |
| Packaging | Arch PKGBUILD via GitHub Actions; unsigned Windows NSIS installer on tags (not a supported Windows product; signed pacman repo deferred) |

Tracked Rust/Svelte/TypeScript/CSS source is ~28,900 lines (111 files, 33 of them test
files) as of 2026-10-15; recent work since the PR #1 hardening includes trap-focus dialogs,
the tag catalog, nested folders, the app-password wizard, the unread-only list filter, and
compose tabs.

## Architecture in one paragraph

The Svelte UI talks to `origami-app` over typed Tauri commands and events; `origami-app`
owns `AppState` (config + store + sync engine + cancellation) and `origami-core` owns the
SQLite store, the sync engine, and the protocol adapters. The UI reads normalized DTOs and
never blocks on IMAP: it reads only from SQLite while sync pushes deltas as events. There is
no daemon — sync, cache warming, outbox replay, notifications, and UI commands all run in the
existing process. See [[runtime-and-layers]].

## Messages have two identities

1. An **Origami-owned logical identity** (UUIDv7) used for deduplicated presentation.
2. Every **physical source** `(mailbox_id, server_uid)` for reads, flags, labels, moves,
   deletes, attachments, and sync.

Never treat an IMAP UID as globally unique, and never discard a retained physical source.
See [[logical-vs-physical-message]] and [[adr-0001-app-owned-keys]].

## What works today

The main daily-driver flows are implemented: multi-account onboarding with password and
app-password providers (Gmail, iCloud, Yahoo, Fastmail, Purelymail) plus Microsoft OAuth, and
keyring-backed secrets; nested sidebar folders with unread rollup and a tag catalog;
indexed envelope sync; SQLite/FTS search, saved searches, unified Inbox, tags,
conversations, and a sticky unread-only thread-list view; body-on-demand plus an in-memory
display LRU and priority hover/viewport prefetch that make cached opens near-instant
(header paints before the body — [[display-cache-and-prefetch]]); offline
flag/move/delete/send with replay, a poison-safe Outbox inspector, and per-row retry;
reply/reply-all/forward, attachments, drafts, duplicate-send protection; logical
cross-label deduplication with all physical sources retained; chronological ordering by
normalized server-received time; isolated HTML rendering with DOMPurify, restrictive CSP,
link interception, and remote images blocked by default; five themes (paper light,
midnight blue, **ember** warm dark, **cyberpunk** neon, **synthwave** sunset) with a
five-theme WCAG contrast gate and near-opaque frosted glass surfaces, density, motion
preferences, resizable layouts, tray lifecycle, notifications, and keyboard list
navigation.

Hardening landed in PR #1 (2026-09-27): `0700`/`0600` existing-data smoke, `cargo-audit` +
`cargo-deny` CI gates, secret redaction, hostile-MIME caps and corpus, blob-hash traversal
gate, sync retry policy with bounded network ops, transactional batch writes, and a
shutdown WAL checkpoint — see [[hardening-caching-palette-spec]].

Details: [[sync-engine]], [[store-and-search]], [[display-cache-and-prefetch]],
[[ui-state-and-rendering]], [[backend-seam]], [[accounts-and-secrets]].

## Where it stands

**Feature-rich beta / daily-driver candidate — not public-production ready.** Public release
readiness lags feature breadth because proof and distribution gates are missing
([[release-readiness]]). Known plan-vs-code disagreements are tracked in [[known-drift]].

## Related

- [[plan-md]] — the master plan and milestone history.
- [[improvement-plan-md]] — the P0–P7 backlog.
- [[build-and-verification]] — how to build and test.
