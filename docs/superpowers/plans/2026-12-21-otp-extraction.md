# OTP Extraction Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Detect a verification code in a message in Rust and offer a one-click copy in the reader.

**Architecture:** A pure extractor in `origami-core`, surfaced on `MessageDto` by `origami-app`, rendered by `MessageView.svelte` as a banner. No persistence, no network.

**Tech Stack:** Rust 2021, rusqlite/mail-parser as existing, Tauri 2 commands, Svelte 5 runes, Vitest, Playwright.

**Spec:** `docs/superpowers/specs/2026-12-21-otp-extraction-design.md`

## Global Constraints

- No commits; manual checks are batched after all workstreams.
- Never log, persist, or transmit the detected code.
- The UI stays provider-neutral; detection is Rust-side.
- Reduced motion and the contrast gate keep working.
- From `ui/`: `bun run check`, `bun run test`, `bun run test:e2e`, `bun run check:contrast`. Rust: `cargo test -p origami-core` / `cargo clippy --workspace --all-targets -- -D warnings` (origami-app cannot build here without webkit2gtk, so prefer core-level tests).

## Review Focus

1. False positives: a random 6-digit number (year, price, phone, order id) must not produce a banner.
2. Multiple codes in one message: the clearly labelled one wins; ties show nothing.
3. HTML-only messages: code found in the rendered text, never from raw markup attributes.
4. Copy: keyboard reachable, announces success, and copies exactly the shown code.
5. Long messages: extraction does not slow message open.

---

### Task 1: Core extractor

**Files:**
- Create: `crates/origami-core/src/verification_code.rs`
- Modify: `crates/origami-core/src/lib.rs`
- Test: inside `verification_code.rs` (`#[cfg(test)]`)

**Interfaces:**
- Produces: `pub struct VerificationCode { pub code: String, pub source: CodeSource }`, `pub enum CodeSource { Text, Html }`, `pub fn extract_verification_code(text: Option<&str>, html: Option<&str>) -> Option<VerificationCode>`.

- [ ] **Step 1:** Write failing tests: `"Your Verification Code is 181083"` -> `181083`; `"Code: 092112"` -> `092112`; `"OTP 123456"` -> `123456`; `"security code 4821"` -> `4821`; no match for `"Copyright 2026"`, `"$19.99"`, `"+1 555 123 4567"`, `"Order 123456 shipped"`, and empty input; two labelled codes -> the higher-scored one or None on a tie.
- [ ] **Step 2:** Run `cargo test -p origami-core verification_code`; expect failure (function missing).
- [ ] **Step 3:** Implement: normalize text, scan for 4-8 alphanumeric candidates on word boundaries, score by nearby keywords (verification, code, otp, passcode, pin, security, one-time, 2fa) within ~40 chars, penalize years/prices/phones/long runs, return the best above a confidence threshold. For HTML, strip tags/attributes and entities before scanning; never read attribute values.
- [ ] **Step 4:** Run the tests; expect pass. Run `cargo clippy -p origami-core --all-targets -- -D warnings`.

### Task 2: Expose on the message DTO

**Files:**
- Modify: `crates/origami-app/src/lib.rs` (where `MessageDto` is built and serde-serialized)
- Modify: `ui/src/lib/api.ts` (`MessageDto` type)
- Test: `crates/origami-core/tests/` or an existing app-level mapping test if one runs without webkit; otherwise a serde round-trip unit test in the DTO module.

**Interfaces:**
- Produces: `MessageDto.verificationCode: { code: string; source: "text" | "html" } | null` (camelCase serde), mirrored in the TS type.

- [ ] **Step 1:** Failing test: a DTO built from a message with a code serializes `verificationCode` with the code; one without serializes `null`.
- [ ] **Step 2:** Wire `extract_verification_code(message.text.as_deref(), message.html.as_deref())` into the DTO builder.
- [ ] **Step 3:** Update the TS `MessageDto` interface. Run the Rust test plus `cargo clippy`.

### Task 3: Reader banner and copy

**Files:**
- Modify: `ui/src/lib/MessageView.svelte`
- Test: `ui/src/lib/MessageView.test.ts`

**Interfaces:**
- Consumes: `app.value.message.verificationCode`.
- Produces: a `.code-banner` above the body with the code text and a Copy button; uses the existing clipboard helper if one exists, else `navigator.clipboard.writeText` with a Tauri fallback.

- [ ] **Step 1:** Failing test: render a message with `verificationCode: { code: "181083", source: "text" }`; assert the banner shows `181083`, clicking Copy calls the clipboard with exactly `181083`, and a `role="status"` confirmation appears. Render one with `null`; assert no banner.
- [ ] **Step 2:** Implement the banner with theme tokens, keyboard-reachable Copy, `aria-live="polite"` confirmation, and reduced-motion-safe feedback.
- [ ] **Step 3:** Run `bun run test -- MessageView` and `bun run check`.

### Task 4: E2E, gates and record

**Files:**
- Modify: `ui/e2e/read-mail.spec.ts`, `docs/superpowers/specs/2026-12-21-otp-extraction-design.md`

- [ ] **Step 1:** Add an e2e fixture message containing a code; assert the banner and the copied value through the stubbed clipboard.
- [ ] **Step 2:** Run from `ui/`: `bun run check`, `bun run test`, `bun run test:e2e`, `bun run check:contrast`; and `cargo test -p origami-core`. Record the counts in the spec.
- [ ] **Step 3:** Extend the batched manual checklist: banner on a real OTP mail, copy works in WebKitGTK, no banner on a newsletter with many numbers, all five themes.
