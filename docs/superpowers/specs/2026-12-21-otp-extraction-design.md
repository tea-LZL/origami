# OTP extraction and copy

## Intent

Gmail detects verification codes in mail and offers a one-click "Copy code". Origami should do the same for the displayed message, tuned for the codes people actually receive (sign-in, password reset, 2FA), without ever sending message content anywhere.

## Goals

- Detect the most likely one-time code in a message and expose it as structured data on the message DTO.
- Render a small banner above the body: the code in a monospace, selectable block plus a Copy action with an announced confirmation.
- Handle the common shapes: "Your Verification Code is 181083", "Code: 092112", "OTP 123456", "security code 4821", 4-8 digit codes, and alphanumeric codes when clearly labelled.
- Avoid false positives: years, prices, phone numbers, order numbers, UIDs, dates, and long digit runs.
- Respect themes, reduced motion, keyboard access, and the existing contrast gate.

## Non-goals

- Auto-filling codes into other apps or the browser.
- Reading codes from attachments.
- Any network call, telemetry, or logging of the code.
- Changing how message bodies are sanitized.

## Anti-goals

- A banner that guesses wrong often enough to be noise; when confidence is low, show nothing.
- Duplicating the heuristic in both Rust and TypeScript.
- Storing the code in the outbox, drafts, or any persisted database column.

## Constraints

- Detection lives in `origami-core` (provider-neutral, unit-testable), exposed through `origami-app`'s message DTO; the UI only renders and copies. This follows the repo invariant to prefer root-cause Rust/store changes over Svelte-side reconstruction.
- Svelte 5 runes, TypeScript, custom CSS tokens.
- No Rust changes to protocol or sync paths.
- No commits unless the user asks; manual checks are batched after all workstreams.

## Approach

Rust extractor: a pure function over the message's text and HTML-derived text that scores keyword-adjacent 4-8 character code candidates and returns the best one or none. The DTO carries `verificationCode: { code: string; source: "text" | "html" } | null`. The UI renders a banner when present and copies via the existing clipboard path.

## Verification

Rust unit tests for positives and false positives; a DTO mapping test; a UI test for render + copy; an e2e fixture message with a code; full gates plus the batched manual pass.

From `ui/` and the repo root on 2026-12-21 (`otp-extraction` branch, Tasks 1-4 in the working tree):

- `bun run check` - svelte-check: 0 errors, 0 warnings.
- `bun run test` - 42 test files, 350 unit tests passed (including the banner render/copy, clipboard-fallback, stale-confirmation and copy-failure cases in `MessageView.test.ts`).
- `bun run test:e2e` - 61 Playwright tests passed (the OTP case in `read-mail.spec.ts`: HTML fixture with a labelled code, banner shown, keyboard copy, exactly the shown code on the stubbed clipboard).
- `bun run check:contrast` - contrast gate ok (5 themes).
- `cargo test -p origami-core` - 293 tests passed, 0 failed, 2 ignored (perf budget), including the extractor's positives and false positives.

### Batched manual pass (one pass, on the user's machine)

1. Open a real OTP mail (sign-in or password reset): the banner shows the code, and Copy puts exactly that code on the clipboard with a "Copied" confirmation.
2. Copy works in WebKitGTK (the real webview), both through the async clipboard API and through the legacy fallback when it is unavailable.
3. Open a newsletter full of numbers (prices, years, phone numbers, order ids): no banner.
4. All five themes (light, dark, ember, cyberpunk, synthwave): the banner stays legible and passes the contrast gate.

