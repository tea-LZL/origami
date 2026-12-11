---
title: Release readiness
type: status
status: current
updated: 2026-12-11
sources:
  - docs/superpowers/specs/2026-09-26-hardening-caching-palette-design.md
  - MEMORY.md
  - docs/IMPROVEMENT_PLAN.md
  - docs/PLAN.md
---

# Release readiness

**Current classification: feature-rich beta / daily-driver candidate — not public-production
ready.**

`docs/IMPROVEMENT_PLAN.md` reports 67 of 81 items complete (83% checklist coverage), but that
measures **feature breadth, not release confidence**. Public readiness is lower because
several proof and distribution gates are absent.

## Blockers

### 1. Distribution and automation
- GitHub Actions CI verifies Rust/UI, builds an Arch package in an Arch container and an
  unsigned Windows NSIS installer on `windows-latest`, and publishes both with checksums as
  GitHub Release assets. `v0.1.0` released 2026-09-27 with all four assets (runs 36269969749,
  36276664146, 36278995728); `v0.2.0` released 2026-10-03 with all four assets (run
  37146060642). Windows installer is unsigned/experimental — SmartScreen warns
  ([[github-cicd-md]]). PR #1 (`harden-cache-palette`) ran the full matrix green
  (run 36308544416) including the new `cargo-audit` / `cargo-deny` steps. Release cadence
  since then, each tag publishing the same four assets (verified against the GitHub release
  API 2026-10-29): `v0.2.1` 2026-10-06 (attachment open/view fix), `v0.3.0` 2026-10-11T11:14Z
  (per-draft compose sessions), `v0.4.0` 2026-10-11T15:42Z (proper forward and background
  send), `v0.5.0` 2026-10-29T18:44Z (command palette and keyboard triage, persisted font
  scale, Playwright/axe gates, sync latency fixes), `v0.5.1` 2026-10-29T19:06Z (unread-page
  fix, undo send and shortcut sheet), `v0.6.0` 2026-10-29T22:23Z (neon themes, instant
  hover/scroll, independent pane collapse, checkbox-only bulk bar; run 40963935760),
  `v0.6.1` 2026-11-03T16:58Z (mail links open in the system browser; run 41677593878,
  assets 9.9 MB Arch package and 8.0 MB installer), `v0.6.2` 2026-11-03T18:47Z (mail link
  clicks intercepted in the email frame; run 41695322844), `v0.6.3` 2026-11-20T17:49Z
  (bulk flag writes batched into one IMAP store; run 44785086593, assets 9.5 MB Arch
  package and 7.7 MB installer), `v0.7.0` 2026-12-02T22:49Z (native drag-drop attachments,
  pooled IMAP sessions, batched display FETCH, immediate Sent refresh; run 46986928158,
  assets 9.6 MB Arch package and 7.7 MB installer), `v0.8.0` 2026-12-05T00:06Z (outbox
  point lookups and scoped retry, draft digest and attachment debounce, cached-body probe,
  read-only status poll, setup wizard polish; run 47450407743, assets 9.6 MB Arch package
  and 7.7 MB installer), `v0.8.1` 2026-12-05T10:17Z (tag runs now execute the rust/ui/u-e2e
  gates before publish; DOMPurify and rusqlite/SQLite security fixes; run 47507546333,
  assets 9.6 MB Arch package and 7.8 MB installer), `v0.9.0` 2026-12-05T11:54Z (indexed
  search and schema v14, opt-in offline history cache; run 47515826860, assets 9.6 MB Arch
  package and 7.8 MB installer), `v0.9.1` 2026-12-05T15:24Z (message row context menu, no
  schema change; run 47534838657, assets 9.6 MB Arch package and 7.8 MB installer),
  `v0.9.2` 2026-12-05T19:52Z (local auto-filing rules, stable tag/folder ordering, schema
  v15; run 47561188302, assets 9.7 MB Arch package and 7.9 MB installer), `v0.9.3`
  2026-12-06T12:41Z (create-rule-from-message and Rules panel polish, no schema change;
  run 47649527430, assets 9.7 MB Arch package and 7.9 MB installer).
  `v0.10.0` 2026-12-11T18:00Z (client polish: Bcc privacy, MOVE/UID EXPUNGE, triage
  flags/junk, Empty Trash, rules run-now and ManageSieve sync, replies/forwards, server
  draft adoption, schema v18; run 48840198256, assets 10.0 MB Arch package and 8.1 MB
  installer).
- `packaging/arch/PKGBUILD` is tracked and installs the native binary, desktop entry, and
  hicolor icons.
- The Tauri `deb` target remains, while Arch distribution uses the tracked PKGBUILD.
- Signed pacman repository support is deferred until the app matures.
- The manifest declares MIT/Apache-2.0; the license texts are present as `LICENSE-MIT` and
  `LICENSE-APACHE` (root `LICENSE` remains the MIT copy).
- **No v1 tag yet.**

### 2. Provider evidence
- The Gmail / Outlook / Fastmail / Posteo / Dovecot release matrix is not recorded.
- Current real-provider OAuth cannot be revalidated until the revoked/invalid grant is
  reauthorized ([[accounts-and-secrets]]).

### 3. End-to-end confidence
- The GreenMail SMTP round-trip tolerates a known `io-smtp` greeting-parser incompatibility
  ([[test-suite-md]]).
- Playwright covers ten spec files (31 checks) against the built UI with a stubbed Tauri
  bridge (`ui/e2e`, CI job `ui-e2e`): read-mail (cached body, full-app reader, short HTML),
  compose/send (send, undo send, wide-screen column), search, keyboard list navigation and
  dialog focus, command palette, tabbed preferences, sidebar folders, pane toggles,
  add-account wizard (provider detection, app-password autofocus, Enter-to-save, recorded
  `add_account` arguments), and axe scans (message list in light/dark/ember/cyberpunk/
  synthwave, threaded conversation, Preferences, Compose, palette, shortcuts, and both
  add-account wizard steps). There is still no automated native-WebKit workflow.
- **Budgets landed** (2026-09-28): cached-open (mean LRU hit < 50 ms,
  `open_latency.rs`, `--ignored`) and 10,000-row scale budgets
  (`crates/origami-core/tests/perf_budget.rs`: list/dedupe/search/count/thread/eviction).
  Sync runtime is network-bound and not budgeted.
- The Docker-harness end-to-end runs added/affected by the hardening track (folder failure
  isolation, poison outbox replay) have not been executed.

### 4. Security and accessibility gates
- **Resolved in PR #1**: existing-data permission smoke
  (`existing_data_perms_tightened`, including WAL sidecars, blob shards, and config, with
  symlink-safe tree tightening); `cargo-audit` + `cargo-deny` policy automated in CI;
  hostile-MIME corpus with depth/header/decode caps; blob-hash traversal gate and
  attachment scoping; link-scheme allowlist tests; secret redaction on errors and outbox
  rows ([[store-and-search]], [[content-addressed-store]],
  [[hardening-caching-palette-spec]]).
- Accessibility is automated: axe scans the message list in light, dark, and ember, plus
  Preferences and Compose in the light theme (`ui/e2e/a11y.spec.ts`, CI `ui-e2e`), and the
  palette gate also checks `--fg-subtle` / `--fg-placeholder`. Visual-regression baselines
  remain open because they need a container-pinned renderer. (The search-boundary fuzz gate
  and the FTS under-index invariant landed 2026-09-28, branch `daily-driver`.)

### 5. Daily-driver gaps — **delivered 2026-09-27** (branch `daily-driver`)

The full QoL order and daily-driver gap list are complete: recipient chips, signatures,
plain-text compose, inline image embedding, folder subscriptions (hierarchy landed
earlier), cross-folder thread query, per-folder view restoration at startup, message zoom,
configurable delayed mark-as-read, draft discard/keep, search context + result count,
grouped notification routing, and the tray unread badge. See `docs/wiki/log.md` for the
per-item records and `docs/superpowers/plans/` for the executed plans.

## Release rule
## Release rule

Do not declare 1.0 until the first four groups have explicit evidence. The fifth group can be
split into required-1.0 items and documented post-1.0 scope.

## Recommended QoL order

1. ~~Preserve folder/search selection and scroll state.~~ Delivered (branch
   `daily-driver`, 2026-09-27: per-folder view restoration at startup plus in-session
   envelope/selection/scroll snapshots).
2. ~~Add explicit Discard/Start-clean actions for recovered composer drafts.~~ Delivered
   (PR `composer-draft-discard`, 2026-09-27).
3. ~~Label global-search context correctly and show its result count.~~ Delivered
   (branch `search-context-count`, 2026-09-27).
4. ~~Add configurable delayed mark-as-read and message zoom.~~ Delivered (branch
   `markread-zoom`, 2026-09-27).
5. ~~Add recipient chips over the existing learned correspondent data.~~ Delivered (branch
   `recipient-chips`, 2026-09-27).
6. ~~Complete dialog focus entry/trapping/restoration and keyboard interaction tests.~~
   Delivered (branch `qol-batch`, 2026-09-27: Escape handling in `trapFocus`, all dialogs
   wired, Outbox integration test).
7. ~~Add folder hierarchy/subscription support.~~ Delivered (branch `qol-batch`,
   2026-09-27: hierarchy landed earlier; subscriptions now).
8. ~~Add signatures/plain-text compose mode before inline-image editing.~~ Delivered
   (branch `qol-batch`, 2026-09-27).
9. Consolidate repeated dialog/button/status patterns only as each flow is touched.

Avoid speculative provider abstractions, new background services, or broad component
rewrites.

## Related

- [[build-and-verification]] · [[known-drift]] · [[improvement-plan-md]] · [[plan-md]]
