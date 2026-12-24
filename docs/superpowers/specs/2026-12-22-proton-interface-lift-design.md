# Proton interface lift

## Intent

Stop iterating on animation techniques inside Origami's Svelte frontend and
lift Proton Mail's interface wholesale: vendor the Proton WebClients frontend
(React 19, pnpm monorepo, GPL-3.0), run the real `proton-mail` app inside
Origami's Tauri shell, replace its Proton-backend data layer with an adapter
over Origami's existing Rust commands, and apply Origami's themes/branding on
top of Proton's design tokens. The Rust core (sync, store, IMAP/SMTP) is
unchanged.

Directed by the user 2026-12-22 after multiple animation attempts in the
Svelte/WebKitGTK frontend failed to match Proton's feel (see harness evidence
in `/tmp/opencode/wkharness/`).

## Approaches considered

1. **Full interface lift (chosen).** Vendor Proton WebClients, build
   `proton-mail`, swap its API layer for a Tauri adapter. Gets Proton's exact
   composer windows, list, reader, and motion code. Cost: frontend rewrite,
   GPL-3.0 obligations for the vendored code, Proton's auth/crypto/settings
   surface must be bypassed or hidden.
2. **Continue porting Proton patterns into Svelte (rejected).** Already
   failed repeatedly in WebKitGTK: CSS size transitions (layout per frame),
   WAAPI FLIP scale (re-raster shimmer), translate FLIP (paint slicing on
   shrink), size animation (22fps at full-screen 150%), settle-only shrink
   (feels like no animation). The remaining difference is the engine, which
   process #1 at least isolates to Proton's own code paths.
3. **Composer-only lift (rejected).** Proton's composer is React inside a
   React/Redux app; lifting it alone drags in the component/design system
   anyway, without fixing list/reader feel.

## Architecture

### Frontend (vendored Proton)

- Pinned ProtonMail/WebClients commit vendored into the repo (subtree or
  submodule with intact LICENSE/NOTICE). `applications/mail` is the app;
  it depends on 58 `@proton/*` workspace packages (components, shared, mail,
  mail-composer, mail-renderer, styles, icons, redux stores, crypto, ...).
- Build with Proton's toolchain (pnpm workspaces + proton-pack/webpack) to a
  static dist; Tauri serves it via the existing custom-protocol path,
  replacing the Svelte `ui/` build output. Svelte frontend remains in-repo
  dormant until cutover is accepted, then is removed.
- Entry patches: skip Proton login/session establishment, inject a fixed
  local session/user, disable telemetry, offers, payments, account settings,
  calendar/drive/pass routes. Hide Proton branding (logo, name) in favor of
  Origami artwork/name.

### Data adapter (the replacement backend)

Proton's mail app talks to Proton servers through `@proton/mail` thunks over
`@proton/shared`'s API client, expecting PGP-encrypted payloads and Proton
conversation/message shapes. The adapter implements that surface over Tauri
invokes to Origami's existing commands:

| Proton surface | Origami command(s) |
|---|---|
| labels/folders list | `list_folders`, `account_statuses` |
| conversation list | `list_envelopes` / `list_unified_inbox` (map logical envelopes + sources to conversations) |
| message/conversation detail | `get_message_any` (plaintext HTML into the fields Proton's renderer expects post-decryption) |
| flags, read/unread, move, delete, star | existing flag/move/delete commands via outbox |
| send, drafts | `send_message`, composer draft commands |
| search | `search_page` / `search_count` |
| settings, correspondents, keywords | notification settings, `list_correspondents`, `list_keywords` (subset; hide the rest) |

Origami invariants stay in Rust: UI reads normalized DTOs only, provider
logic never enters the frontend, dual message identity handled adapter-side
by mapping logical id + retained physical sources.

### Crypto/auth bypass

No SRP, no OpenPGP key handling: adapter returns plaintext bodies in the
shapes Proton's renderer consumes after its decrypt step, with key-related
thunks stubbed. Message rendering keeps Proton's sanitizer/renderer, which
matches Origami's existing trust boundary (script-free, CSP, no remote
images by default - verify parity during Phase 1).

### Themes ("apply our restyle")

Map Origami's five themes (paper light, midnight, ember, cyberpunk,
synthwave - token values in `ui/src/app.css`, WCAG-gated) onto Proton
design-system CSS variables (`@proton/styles`: `--color-*`, backgrounds,
interaction states) per theme selection, keeping Origami's contrast gate as
the acceptance check. Proton's own theme system (`@proton/theme`) is the
injection point; Origami artwork replaces Proton empty-state art.

### Engine reality (documented gate)

The lifted app still runs in Tauri's WebKitGTK webview. Proton's animations
are copied verbatim, but if WebKitGTK still cannot present them smoothly,
the defect is proven to be the engine, not the interface code - at which
point the documented fallback is a Chromium shell (CEF/Electron) around the
same frontend + Rust core. The WK harness in `/tmp/opencode/wkharness`
loads any built frontend dist in real WebKitGTK and captures grim frames +
rAF traces; it is the verification tool for every phase.

## Phases

0. **Vendor + build stock.** Full sparse checkout of `applications/mail` +
   all `packages/`; `pnpm install`; build `proton-mail` standalone; load it
   in the WK harness to confirm it renders and measure its stock composer
   animation in WebKitGTK as the baseline.
1. **Adapter read paths.** Session bypass; folders, conversation list,
   message detail from Origami commands. Verify in harness (mock Rust via
   real Tauri app on the dev machine + grim captures).
2. **Actions.** Flags, move/delete, search, draft restore.
3. **Composer.** Proton composer windows end-to-end (send, drafts,
   attachments, expand/minimize) against Origami send pipeline.
4. **Restyle.** Origami themes mapped to Proton tokens, contrast gate,
   branding swap, 150% scale check.
5. **Cutover.** Tauri frontendDist switches to the Proton build; Svelte
   `ui/` removed; e2e suite repointed (Playwright against adapter mocks);
   release binary smoke by user.

## Constraints

- GPL-3.0: vendored Proton code keeps its license/notices; Origami
  distribution must satisfy GPL-3.0 source-offer for the combined work.
  Legal acceptance is the user's call before any public release.
- Rust core and its tests are untouched by the lift; adapter work is
  frontend + command-shape mapping only.
- No commits unless explicitly requested (repo rule).

## Non-goals

Proton accounts, PGP encryption, calendar/drive/pass surfaces, settings
parity beyond what daily mail use needs, upstream sync beyond the pinned
fork.

## Verification

Each phase: WK harness frame captures (all four window transitions,
150% scale, fullscreen) + rAF distinct-rect/delta stats, Playwright e2e
against the adapter, contrast gate after theming. Final acceptance is the
user's Tauri smoke test, as before.

## Pivot addendum (2026-12-22): Chromium shell

Phases 0–3 completed against the fixture backend in the WK harness
(read paths, composer, draft autosave, send, mark-unread; adapter
mutations for move/delete/star/search implemented). The engine gate
then measured, fullscreen in WebKitGTK:

- Composer minimize/restore/maximize transitions complete in ~150ms
  but in only 2–3 size steps; bare rAF timestamps median ~45ms
  (~21fps) in every phase including idle, unchanged by long-polling
  the adapter events endpoint. The defect is the engine (WebKitGTK
  presenting this page at 2536px), not the interface code.

Per the engine-reality fallback above, the user chose the Chromium
shell. The same frontend + Rust core now run as:

- `shell/` (Electron): main process serves the Proton standalone dist
  (`../proton-dist`, custom `origami://` protocol) and forwards
  invokes; preload exposes the adapter's expected
  `__TAURI_INTERNALS__.invoke` surface.
- `crates/origami-app/src/bin/origami-sidecar.rs`: the Rust core as a
  JSON-lines sidecar over stdio. Needed commands were split into
  `*_impl(&AppState)` functions with thin Tauri wrappers (the Tauri
  app is untouched behaviorally and stays in the tree, dormant).
- `shell/build-frontend.sh`: builds `proton-webclients/` (vendored at
  upstream `468d2801` + lift patches, private-registry packages
  stubbed for public npm) and stages `proton-dist/`.

Measured in Electron (system electron43, real account data): rAF
median ~9ms (111–118fps) idle and during all composer transitions;
fill → autosave → delete-draft verified against the real store.

Phase 4 (restyle) status: Snow light base theme forced via the
adapter, Origami bird logo + wordmark replaces ProtonLogo, mail
upsell banners disabled in source, shell CSS hides the subscription
Upgrade button and tints links/focus to Origami accents. Full
five-theme token mapping + contrast gate remain follow-up work.
