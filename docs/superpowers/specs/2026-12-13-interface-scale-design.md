# Interface scale and hit-target sizing

- Date: 2026-12-13
- Status: approved design, pending implementation plan
- Scope: daily mail surfaces (sidebar, thread list, reader toolbar, composer)

## Problem

Interactive controls are ad hoc sizes (26–44 px), and many daily-use targets are
under 32 px: sidebar twist 14×22, account gear 24×24, folder label 22 px; thread-list
Unread toggle ≈25 px, saved-search chips ≈21 px, bulk bar 28 px; reader icon buttons
30×30, details toggle 22×22; composer tab close 20×20, toolbar tools 30×30, mode toggle
≈24 px, recipient chip remove 16×16. There is no spacing or control-size token layer,
so every component hardcodes px and nothing responds to a global preference.

The app should feel less clunky and be easier to click, and the roominess should be
user-adjustable like the existing font scale.

## Goals

- Every interactive control on the daily surfaces has a hit target of at least 32 px
  at 100 % scale; primary icon buttons 36 px.
- A persisted **Interface scale** preference (percent) multiplies spacing and control
  boxes globally, implemented with CSS tokens.
- Thread-list row height stays consistent with virtualization math.
- No provider logic in the UI; no new dependencies.

## Non-goals

- Settings dialogs, menus, titlebar, preferences controls (second pass).
- Colors, radius, typography, motion.
- Scaling text: the existing Font scale owns type size.

## Design

### 1. Preference

`ui/src/lib/stores.svelte.ts`:

- New `State.interfaceScale: number` (percent), default `INTERFACE_SCALE_DEFAULT = 110`.
- Bounds `INTERFACE_SCALE_MIN = 90`, `INTERFACE_SCALE_MAX = 140` (exported like
  `FONT_SCALE_MIN` / `FONT_SCALE_MAX`).
- `loadPreferences()`: `interfaceScale: bounded(saved.interfaceScale, INTERFACE_SCALE_DEFAULT, MIN, MAX)`
  so missing, non-numeric, or out-of-range saved values fall back/clamp (same pattern as
  `fontScale` at stores.svelte.ts:416).
- `savePreferences()`: include `interfaceScale`.
- `setPreferences()`: add `interfaceScale` to the patchable Pick and clamp it with
  `bounded(...)` (same pattern as `fontScale`, stores.svelte.ts:452-459).
- `applyInterfaceScale(percent)` mirrors `applyFontScale` (stores.svelte.ts:92-95): clamps
  and sets `--ui-scale` = percent / 100 on `document.documentElement`.
- `App.svelte` calls `applyInterfaceScale(app.value.interfaceScale)` next to the existing
  `applyFontScale` call (App.svelte:81).

Text size is unchanged by this preference; interface scale and font scale multiply
independently.

### 2. Token layer (`ui/src/app.css`)

Add to `:root`, next to the existing type scale:

```css
/* Interface scale: spacing and control boxes; text stays on --fs-* */
--ui-scale: 1.1;
--control-sm: calc(28px * var(--ui-scale));
--control-md: calc(32px * var(--ui-scale));
--control-lg: calc(36px * var(--ui-scale));
--control-xl: calc(40px * var(--ui-scale));
--space-1: calc(2px * var(--ui-scale));
--space-2: calc(4px * var(--ui-scale));
--space-3: calc(6px * var(--ui-scale));
--space-4: calc(8px * var(--ui-scale));
--space-5: calc(12px * var(--ui-scale));
--space-6: calc(16px * var(--ui-scale));
```

The CSS default `1.1` matches the preference default so first paint matches when no
preference is saved. `--control-sm` is only for secondary chrome; interactive controls
use `--control-md` or larger. Icon glyphs stay fixed (16 px); the button box grows around
them.

### 3. Component sizing

Rule: interactive control ≥ `--control-md` (32 px base); primary icon buttons
`--control-lg` (36 px base); rows and primary inputs ≥ `--control-lg`. Tiny glyph buttons
(chip remove, details toggle, tab close) keep their glyph but get a `--control-md` hit box,
using padding or a centered box with negative margin so the surrounding layout does not
balloon.

Daily surfaces, from the audit:

**Sidebar (`ui/src/lib/Sidebar.svelte`)**
- Folder row min-height 32 → `--control-lg`; `.folder-select` stretches to the row height.
- `.twist` hit target `--control-md` (caret glyph unchanged).
- `.gear` 24×24 → `--control-md`.
- Status/outbox action buttons and `.outbox-status` → `--control-md`.
- Context-menu items 32 → `--control-lg`.
- Non-interactive labels (`.status-pill`) unchanged.

**Thread list (`ui/src/lib/ThreadList.svelte`, `MessageSelectCheckbox.svelte`)**
- Unread toggle, search `+`, save-search, saved-search chips, bulk bar, label editor,
  clickable thread count → `--control-md`.
- Search input → `--control-lg`.
- Checkbox 28 → `--control-md`.

**Reader (`ui/src/lib/MessageView.svelte`)**
- Back-to-messages 26 → `--control-md`.
- Action icon buttons 30 → `--control-lg`; content-mode and attachment-view bar → `--control-md`.
- Details toggle, conversation chip, remote-content actions → `--control-md` hit target.

**Composer (`ComposePane.svelte`, `ComposeTabs.svelte`, `RecipientInput.svelte`)**
- Compose tab ≥ `--control-lg`; tab close `--control-md` hit box.
- Toolbar tools 30 → `--control-lg`; cc toggle, minimize, mode toggle, link-row buttons,
  discard confirm, sync retry → `--control-md`.
- Recipient chip remove 16 → `--control-md` hit box with a fixed small glyph.
- Recipient input → `--control-md`.

**App chrome (`ui/src/App.svelte`)**
- Undo-send and send-hold buttons → `--control-md`.
- Compose FAB keeps its 44 px base, multiplied by `--ui-scale`.

Hardcoded paddings around these controls move to `--space-*` steps where they set target
size or gap; values that only affect decoration stay as-is.

### 4. Thread rows and virtualization

`ThreadList.svelte`:

- Base row height: comfortable 60 → **64**, compact 52 → **56**.
- Effective height: `Math.round(base * (fontScale / 100) * (interfaceScale / 100))`.
- Skeleton CSS uses the same factors:
  `height: calc(64px * var(--ui-font-scale) * var(--ui-scale))` (compact 56 px).
- Row padding uses `--space-4` / `--space-5`; unread-pip offsets follow the row height.
- `VirtualList` keeps receiving `rowHeight` as `itemHeight`; no second formula anywhere.

At defaults (font 100, interface 110) a comfortable row is 70 px.

### 5. Preference UI

`ui/src/lib/Preferences.svelte`, Appearance section, directly under Font scale:

```svelte
<label>
  Interface scale
  <Select
    value={String(app.value.interfaceScale)}
    ariaLabel="Interface scale"
    options={[90, 100, 110, 120, 130, 140].map((v) => ({ value: String(v), label: `${v}%` }))}
    onValueChange={(scale) => setPreferences({ interfaceScale: Number(scale) })}
  />
</label>
```

### 6. Pre-paint

`ui/index.html` bootstrap already applies theme and font scale. Add the saved
`interfaceScale`, clamped to 90–140, as `--ui-scale` so a non-default preference does not
flash the default layout.

## Migration and fallbacks

- Saved preferences without `interfaceScale` → 110.
- Non-numeric or out-of-range values → clamp to 90–140 (non-numeric → 110).
- Existing `density: compact` still wins for the row base; interface scale multiplies on top.
- No storage key change; no Rust or schema change.

## Files touched

- `ui/src/app.css` (tokens)
- `ui/index.html` (pre-paint)
- `ui/src/App.svelte` (apply scale; undo buttons)
- `ui/src/lib/stores.svelte.ts` (state, bounds, apply, load/save/set)
- `ui/src/lib/Preferences.svelte` (control)
- `ui/src/lib/Sidebar.svelte`
- `ui/src/lib/ThreadList.svelte`
- `ui/src/lib/MessageSelectCheckbox.svelte`
- `ui/src/lib/MessageView.svelte`
- `ui/src/lib/ComposePane.svelte`
- `ui/src/lib/ComposeTabs.svelte`
- `ui/src/lib/RecipientInput.svelte`
- Tests: `ui/src/lib/stores.markread.test.ts` (preference clamp/save/apply alongside the
  existing font-scale cases), `ui/src/lib/ThreadList.test.ts` (row height with interface scale)

## Verification

- `npm test` and `npm run check` in `ui/`.
- Unit: `setPreferences({ interfaceScale: 999 })` → 140; `10` → 90; persisted round-trip;
  `applyInterfaceScale` sets `--ui-scale`; ThreadList row height reflects both factors.
- e2e: existing `a11y.spec.ts` and `preferences.spec.ts` still pass; optionally extend
  `preferences.spec.ts` to set Interface scale, reload, and assert persistence.
- Manual: 90 %, 110 %, 140 % on the four panes; check the composer and reader at 140 % for
  overflow, and that virtual rows do not clip or overlap.

## Risks

- **Virtualization mismatch** → clipped or overlapping rows. Mitigation: one formula in
  `ThreadList`, skeleton CSS mirrors it, no other height source.
- **Overflow at 140 %** in the composer toolbar and reader header.
- **Hit-box overlap** when expanding tiny glyph buttons; verify each expanded target does
  not sit over a neighboring action.
- **Layout jump** if pre-paint scale is missing; the bootstrap step covers it.

## Follow-ups

- Second pass: menus, dialogs, preferences controls, titlebar.
- Adopting the same tokens anywhere else that hardcodes control sizes.
