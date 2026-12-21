# Motion polish

## Intent

Proton feels smooth because state changes are continuous and short. Origami currently mounts and unmounts surfaces instantly (the compose pane, folder children, tab switches), so changes pop. Add restrained CSS motion to the surfaces that change state, keeping the existing reduced-motion guarantees.

## Goals

- The compose pane animates open and minimize (opacity + 6px rise; 140 ms in, 120 ms out).
- Sidebar folder children animate expand/collapse (140 ms).
- The compose tab indicator slides between tabs (120 ms).
- A newly arrived mail row gets a one-shot 600 ms accent pulse.
- The reader body keeps its short fade-in; no scale on text.
- Reduced motion (OS preference or `data-motion`) disables all of it through the existing CSS overrides.

## Non-goals

- FLIP animation on the virtual list: rows are windowed and absolutely positioned, so animating them fights scrolling. Revisit with the layout work.
- The Gmail/Outlook layout redesign (next workstream).
- The View Transitions API (not reliable in WebKitGTK).

## Anti-goals

- Motion for its own sake: no animation on hover, scrolling, typing, or list virtualization.
- Any animation that runs when reduced motion is set.

## Approach

CSS-only motion driven by classes and state attributes: `grid-template-rows: 0fr -> 1fr` for folder children, a compose pane that stays mounted while it animates out, and transform/opacity for tabs and the new-mail pulse. Svelte `transition:` directives are not used, so the existing `@media (prefers-reduced-motion)` and `[data-motion]` overrides in `app.css` remain the single switch.

## Constraints

- Svelte 5 runes, TypeScript, custom CSS tokens, no Tailwind.
- WebKitGTK is the target renderer.
- No commits unless the user asks; manual checks are batched after all workstreams.

## Verification

From `ui/` on 2026-12-21 (`motion-polish` branch):

- `bun run check` - svelte-check: 0 errors, 0 warnings.
- `bun run test` - 42 test files, 345 unit tests passed.
- `bun run test:e2e` - 50 Playwright tests passed (5 in `motion.spec.ts`: compose pane, folder children, and incoming pulse reduced-motion assertions, plus the motion tokens and default surface duration).
- `bun run check:contrast` - contrast gate ok (5 themes).

The motion e2e spec must keep proving the reduced-motion overrides.

### Batched manual pass (one pass, on the user's machine)

1. Compose minimize, then reopen: draft text and tab state survive the animation.
2. Folder expand, then collapse quickly: no stuck height or clipped rows.
3. Rapid tab switching: the indicator lands on the active tab, no pile-up.
4. Incoming mail while the list is scrolled: the pulse targets the inserted row, not a recycled one.
5. All five themes (light, dark, ember, cyberpunk, synthwave): motion looks right.
6. Reduced motion on: none of the above animates.
