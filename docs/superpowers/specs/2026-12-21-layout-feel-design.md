# Gmail/Outlook layout and feel

## Intent

The app should feel as stable and trustworthy as Gmail and Outlook: the information architecture people already know, adapted to a desktop mail client, with Proton's smoothness. Origami keeps its own themes, tokens, and identity; this workstream changes structure and interaction, not the design language.

## Goals

- The compose experience becomes a floating, Gmail-style window in wide layouts (bottom-right, above the reader), with tabs and minimize; in narrow layouts it becomes a full-height sheet.
- Reading a message at narrow (half-screen) widths is a single-page flow: the reader replaces the list, a clear back affordance and Escape return to the list with selection and scroll preserved, and the transition is continuous rather than a pop.
- The message list gets a Gmail/Outlook-style toolbar (select all, refresh, unread filter, overflow) and rows with the familiar hierarchy (sender, subject and snippet, date, hover actions).
- The reader header reads like a mail client: sender identity, recipients, date, and reply/forward/archive/trash/star actions in one bar.
- Motion is short, transform/opacity only, connected between states (list -> reader, compose open/minimize), and fully disabled under reduced motion.

## Non-goals

- Replacing Origami's color themes, typography, or the contrast gate.
- OTP extraction (next workstream).
- Backend, protocol, or store changes unless a command already exists.
- Pixel-for-pixel copies of Gmail/Outlook/Proton; the goal is their structure and confidence.

## Anti-goals

- A redesign that loses keyboard-first navigation, focus management, or the full-app reader semantics.
- Motion that runs under reduced motion.
- Layout churn that regresses the 10k-message virtual list.

## Constraints

- Svelte 5 runes, TypeScript, custom CSS tokens, no Tailwind.
- WebKitGTK is the target renderer; effects must be compositor-friendly.
- The UI stays provider-neutral.
- Existing e2e and axe suites must stay green; manual visual checks are batched after all workstreams.
- No commits unless the user asks.

## Approaches considered

- **A. Visual reskin only** (copy Gmail's colors and spacing): rejected; the user likes Origami's identity and the contrast gate is built around its themes.
- **B. Structure and interaction adoption** (chosen): adopt Gmail/Outlook's information architecture and Proton's motion while keeping Origami's design language.
- **C. Wholesale clone**: rejected; it would fight the theme system and add no structural benefit over B.

## Decisions

- Floating composer in wide layouts, sheet in narrow ones; drafts and tab state stay in the existing store.
- Single-page reader breakpoint stays the existing narrow breakpoint (760 px) unless a task finds a concrete reason to move it; the work is continuity, back affordance, and state restoration.
- All new motion goes through CSS transitions/animations so the existing reduced-motion overrides remain the single switch.

## Verification

From `ui/` on 2026-12-21 (`layout-feel` branch, Tasks 1-5 in the working tree):

- `bun run check` - svelte-check: 0 errors, 0 warnings.
- `bun run test` - 42 test files, 345 unit tests passed.
- `bun run test:e2e` - 60 Playwright tests passed (6 in `motion.spec.ts`: motion tokens, default surface duration, and reduced-motion assertions for the compose pane, folder children, incoming pulse, and the narrow reader enter/exit animations).
- `bun run check:contrast` - contrast gate ok (5 themes).

### Batched manual pass (one pass, on the user's machine)

1. Half-screen width: open a message and go Back - the list scroll position and selected row are restored, and the reader slides in/out instead of popping.
2. Floating composer over the reader at wide width: open, minimize, reopen - draft text and tab state survive, and the reader stays usable behind the floating surface.
3. Compose sheet at narrow width: the composer fills the content area, and minimizing returns it to the tab bar.
4. Tab switching with several drafts open: the indicator lands on the active tab, no pile-up.
5. All five themes (light, dark, ember, cyberpunk, synthwave): layout and motion look right in each.
6. Reduced motion on: every transition (reader slide, composer rise, folder expand, tab slide, new-mail pulse) is disabled, not shortened.
7. 150% interface scale: the reader header, list rows, composer and toolbar stay usable without clipping.
8. Long folder at 10k rows: scrolling, hover, and selection stay instant with the new row markup.
