---
title: Known drift
type: status
status: current
updated: 2026-12-11
sources:
  - MEMORY.md
  - docs/PLAN.md
  - crates/origami-core/Cargo.toml
  - ui/package.json
---

# Known drift

Places where plans and the code disagree, or where a claim needs re-verification before it is
trusted. Precedence is defined in [[SCHEMA]]: code wins for *current*, plans win for
*intended*, and the disagreement is recorded here.

| Topic | Plan / doc says | Code / reality | Handling |
|---|---|---|---|
| Architecture prose | `docs/PLAN.md` architecture sections mix implemented behavior with target-state language | Verify symbols against source before relying | Treat plan architecture text as **target state** unless a page in `architecture/` confirms it |
| UI stack | Plan UI tree mentions Tailwind and `components/routes/stores` | Custom CSS tokens in `ui/src/app.css`; flat `ui/src/lib` structure; no Tailwind dependency | [[ui-frontend]] is authoritative |
| Secret store | Plan names `oo7`/libsecret | Implemented with the `keyring` crate v3 (`sync-secret-service`) | [[accounts-and-secrets]] records the actual dependency |
| Rules schema version | `docs/superpowers/specs/2026-12-01-rules-design.md` assumes `user_version` 16 (calendar 14, snooze 15) | Neither calendar invites nor snooze is implemented; the live schema was 14, so rules took **15** (`store.rs`) | Keep 15; a future snooze/calendar migration must claim the next version. [[rules]] |
| Repo layout | Plan's layout block says `packaging/arch/PKGBUILD` is "not tracked yet" | `packaging/arch/PKGBUILD` **is** tracked | [[github-cicd-md]], [[hermes-arch-local-release]] |
| Remote CI | "Remote pipeline is not yet verified" | GitHub Actions pipeline verified green 2026-09-26 (run 36269969749); release `v0.1.0` published 2026-09-27 with all four assets (Arch pkg + sha256, unsigned NSIS installer + sha256) — tag publish path proven (run 36278995728) | [[release-readiness]], [[github-cicd-md]] |
| Release checkboxes | `docs/PLAN.md` and `docs/IMPROVEMENT_PLAN.md` checkboxes | Checkbox state is **not** release evidence | Only real build/provider/package/native-smoke evidence updates release status |
| File permissions | Audit found `0755` dirs and `0644` files | PR #1 landed the existing-data smoke: real app open paths tighten dirs/files (incl. WAL sidecars and blob shards) to `0700`/`0600` with contents unchanged; symlink-safe | [[store-and-search]], [[release-readiness]] |
| SMTP E2E | Send/receive E2E expected | GreenMail round-trip tolerates an `io-smtp` greeting bug via diagnostic skip | [[test-suite-md]], [[backend-seam]] |
| Version surfaces | Tag version must match four files | `Cargo.toml`, `tauri.conf.json`, `ui/package.json`, `PKGBUILD` all report `0.10.0` (verified 2026-12-11) | [[github-cicd-md]] |
| Gmail onboarding | Overview previously listed "Gmail/Microsoft OAuth"; `provider_hints` still maps Gmail to `Xoauth2`; config still has `oauth.google_client_id` | The add-account wizard uses a Gmail **app password** and does not offer Google OAuth. Microsoft OAuth remains the wizard's OAuth path. | [[accounts-and-secrets]], [[sidebar-folders-tags-onboarding]] |

## Open follow-ups

- RESOLVED (2026-12-05): `README.md` now points at `docs/wiki/index.md` for the verified
  project snapshot instead of the superseded `MEMORY.md` pointer.
- RESOLVED (2026-10-15): the "~17,700 lines across 66 files" figure in [[memory-md]] is a
  2026-08-24 snapshot. Re-counted 2026-10-15: ~28,900 lines, 111 files (33 test files),
  recorded in [[overview]].
- Verify the Sent-projection and tray behavior against current source before relying on
  [[hermes-sent-tray-background]] as a description of *current* behavior.
- RESOLVED (2026-09-27): first-open Seen now patches `selectedEnvelope` from the freshly
  patched page, and `mergeSelectedIntoUnreadPage` no longer lets a stale selection overwrite
  an extra already taken from `previous` (`keeps_the_patched_seen_row_when_selection_state_is_stale`
  in `ui/src/lib/unreadList.test.ts`). [[unread-only-list-filter]].

## Standing instruction

When code and a plan disagree, do not "fix" the code to match the plan silently. Record the
conflict here and in the affected page, then decide with the human which side is intended.

## Related

- [[SCHEMA]] · [[release-readiness]] · [[overview]]
