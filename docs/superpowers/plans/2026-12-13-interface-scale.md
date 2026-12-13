# Interface Scale and Hit-Target Sizing Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make daily mail surfaces easier to click by raising hit targets to a 32 px floor (36 px for primary icons) and adding a persisted Interface scale preference that multiplies spacing and control boxes.

**Architecture:** One root CSS variable (`--ui-scale`) drives `--control-*` and `--space-*` tokens in `app.css`; a new `interfaceScale` preference in `stores.svelte.ts` applies it (default 110, bounds 90–140), and daily-surface components consume the tokens. Thread-list row height is computed once in `ThreadList.svelte` from density base × font scale × interface scale, and `VirtualList` receives that exact value.

**Tech Stack:** Svelte 5, TypeScript, Vitest + Testing Library, CSS custom properties.

**Spec:** `docs/superpowers/specs/2026-12-13-interface-scale-design.md`

## Global Constraints

- Do not commit. Origami's AGENTS.md allows commits only when explicitly requested; the user has not requested one.
- No new dependencies and no new abstractions beyond the tokens and the one preference.
- Keep the UI provider-neutral; no provider logic in components.
- Default interface scale 110; bounds 90–140; missing/invalid saved values fall back to 110 (non-numeric) or clamp (numeric).
- Interactive controls on daily surfaces use at least `--control-md`; primary icon buttons use `--control-lg`.
- Text size stays owned by font scale; interface scale must not change `--fs-*`.
- Scope is daily mail surfaces only: sidebar, thread list, reader, composer, and the App chrome listed. Leave menus, dialogs, Preferences controls, and the titlebar sizing alone.
- Run UI commands from `ui/`.

## Review Focus

- Interface scale 140 with font scale 150 → thread row height 134 px; controls inside must not clip or overlap.
- Saved preferences with a missing or absurd `interfaceScale` → app loads at 110 or clamps to 90–140, never `NaN`.
- Virtual list row CSS and `itemHeight` disagreeing at a non-default scale → rows overlap or clip.
- Compact density stacked with interface scale → row base 56 × both factors, not double-applied density.
- Hit boxes expanded at 140 % overlapping a neighboring action in a dense toolbar or chip row.

---

### Task 1: Interface-scale preference plumbing

**Files:**
- Modify: `ui/src/lib/stores.svelte.ts` (constants near line 84, `State` near 166, `initial` near 227, `loadPreferences` 395-423, `savePreferences` 425-442, `setPreferences` 444-473, `applyFontScale` 92-95)
- Test: `ui/src/lib/stores.markread.test.ts:232-258` (new describe beside font scale)
- Test: `ui/src/lib/stores.startup.test.ts` (new bootstrap fallback cases)

**Interfaces:**
- Consumes: existing `bounded(value, fallback, min, max)` and `patch(partial)` in `stores.svelte.ts`.
- Produces: `INTERFACE_SCALE_MIN = 90`, `INTERFACE_SCALE_MAX = 140`, `INTERFACE_SCALE_DEFAULT = 110`, `applyInterfaceScale(percent: number): void`, and `State.interfaceScale: number`.

- [ ] **Step 1: Write the failing preference tests**

Add to `ui/src/lib/stores.markread.test.ts` (import `applyInterfaceScale` from `./stores.svelte` in the existing import at line 19), directly after the `font scale` describe:

```ts
describe("interface scale", () => {
  beforeEach(() => {
    stubLocalStorage();
    vi.clearAllMocks();
    app.value.interfaceScale = 110;
  });

  it("interface_scale_clamps_to_bounds", () => {
    setPreferences({ interfaceScale: 999 });
    expect(app.value.interfaceScale).toBe(140);
    setPreferences({ interfaceScale: 10 });
    expect(app.value.interfaceScale).toBe(90);
  });

  it("interface_scale_persists_with_preferences", () => {
    setPreferences({ interfaceScale: 120 });
    const saved = JSON.parse(localStorage.getItem("origami-preferences") ?? "{}");
    expect(saved.interfaceScale).toBe(120);
  });

  it("apply_interface_scale_sets_the_root_multiplier", () => {
    applyInterfaceScale(120);
    expect(document.documentElement.style.getPropertyValue("--ui-scale")).toBe("1.2");
    applyInterfaceScale(60);
    expect(document.documentElement.style.getPropertyValue("--ui-scale")).toBe("0.9");
  });
});
```

Add to `ui/src/lib/stores.startup.test.ts` inside `describe("startup folder restoration")`:

```ts
it("defaults_the_interface_scale_when_unset", async () => {
  await bootstrap();
  expect(app.value.interfaceScale).toBe(110);
});

it("clamps_a_saved_interface_scale_on_bootstrap", async () => {
  localStorage.setItem("origami-preferences", JSON.stringify({ interfaceScale: 999 }));
  await bootstrap();
  expect(app.value.interfaceScale).toBe(140);
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npx vitest run src/lib/stores.markread.test.ts src/lib/stores.startup.test.ts`
Expected: FAIL — `applyInterfaceScale` is not exported, and `app.value.interfaceScale` is undefined.

- [ ] **Step 3: Implement the preference**

In `ui/src/lib/stores.svelte.ts`:

```ts
/** Interface scale bounds, in percent of the spacing/control base. */
export const INTERFACE_SCALE_MIN = 90;
export const INTERFACE_SCALE_MAX = 140;
export const INTERFACE_SCALE_DEFAULT = 110;

/**
 * Apply the interface-scale preference as the root `--ui-scale` multiplier
 * consumed by `--control-*` and `--space-*`. Text stays on `--ui-font-scale`.
 */
export function applyInterfaceScale(percent: number): void {
  const scale = Math.min(INTERFACE_SCALE_MAX, Math.max(INTERFACE_SCALE_MIN, Math.round(percent)));
  document.documentElement.style.setProperty("--ui-scale", String(scale / 100));
}
```

Then:
- `State`: add `interfaceScale: number;` beside `fontScale`.
- `initial`: `interfaceScale: INTERFACE_SCALE_DEFAULT,`.
- `loadPreferences` patch: `interfaceScale: bounded(saved.interfaceScale, INTERFACE_SCALE_DEFAULT, INTERFACE_SCALE_MIN, INTERFACE_SCALE_MAX),`.
- `savePreferences` object: `interfaceScale: app.value.interfaceScale,`.
- `setPreferences` Pick: add `"interfaceScale"`, and clamp like font scale:
  ```ts
  if ("interfaceScale" in patchable) {
    patchable.interfaceScale = bounded(
      patchable.interfaceScale,
      app.value.interfaceScale,
      INTERFACE_SCALE_MIN,
      INTERFACE_SCALE_MAX,
    );
  }
  ```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `npx vitest run src/lib/stores.markread.test.ts src/lib/stores.startup.test.ts`
Expected: PASS.

---

### Task 2: Token layer, pre-paint, apply, and preference control

**Files:**
- Modify: `ui/src/app.css:84-117` (token block)
- Modify: `ui/index.html:20-27` (pre-paint bootstrap)
- Modify: `ui/src/App.svelte:76-82` (apply effect)
- Modify: `ui/src/lib/Preferences.svelte:234-248` (new select under Font scale)

**Interfaces:**
- Consumes: `applyInterfaceScale` and `app.value.interfaceScale` from Task 1.
- Produces: CSS tokens `--ui-scale`, `--control-sm/md/lg/xl`, `--space-1..6` for Tasks 3–7.

- [ ] **Step 1: Add the tokens**

In `ui/src/app.css`, immediately after the `--fs-*` block in `:root`:

```css
  /* Interface scale: spacing and control boxes. Text stays on --fs-*. */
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

- [ ] **Step 2: Apply the scale before paint and at runtime**

`ui/index.html`, after the font-scale block inside the bootstrap `try`:

```js
          var uiScale = saved.interfaceScale;
          if (typeof uiScale === "number" && isFinite(uiScale)) {
            uiScale = Math.min(140, Math.max(90, Math.round(uiScale))) / 100;
            document.documentElement.style.setProperty("--ui-scale", String(uiScale));
          }
```

`ui/src/App.svelte`: import `applyInterfaceScale` beside `applyFontScale`, and in the same `$effect` add `applyInterfaceScale(app.value.interfaceScale);` after the font-scale call.

- [ ] **Step 3: Add the preference control**

In `ui/src/lib/Preferences.svelte`, directly after the Font scale `<label>`:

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

- [ ] **Step 4: Verify**

Run: `npm run check && npm test`
Expected: type check clean, all unit tests pass.

Manual: `npm run dev` in `ui/`, open Preferences → Appearance, change Interface scale to 140, confirm controls feel roomier after Task 3+ land; reload and confirm no first-paint jump.

---

### Task 3: Thread rows, checkbox, and virtualization

**Files:**
- Modify: `ui/src/lib/ThreadList.svelte:39-40` (row height), `:716-730` (skeleton), `:574-581`, `:630-661`, `:674-711`, `:805-813` (targets)
- Modify: `ui/src/lib/VirtualList.svelte:200-212` (row padding)
- Modify: `ui/src/lib/MessageSelectCheckbox.svelte:22-47` (checkbox)
- Test: `ui/src/lib/ThreadList.test.ts:254-278` (row height) and the `mocks.app.value` fixtures at `:4-35` and `:96-116`

**Interfaces:**
- Consumes: `--control-md`, `--control-lg`, `--space-4`, `--space-5` from Task 2; `app.value.interfaceScale` from Task 1.
- Produces: the single row-height formula other code reads through `rowHeight`.

- [ ] **Step 1: Update the failing row-height tests**

In `ThreadList.test.ts`, add `interfaceScale: 100` to both `mocks.app.value` fixtures. Replace the existing `row_height_follows_the_font_scale` expectation:

```ts
  it("row_height_follows_the_font_scale", () => {
    mocks.app.value.density = "compact";
    mocks.app.value.fontScale = 150;
    mocks.app.value.interfaceScale = 100;
    // ...existing envelope fixture unchanged...
    render(ThreadList);
    const row = document.querySelector(".row") as HTMLElement | null;
    expect(row?.style.height).toBe("84px");
  });

  it("row_height_follows_the_interface_scale", () => {
    mocks.app.value.density = "comfortable";
    mocks.app.value.fontScale = 100;
    mocks.app.value.interfaceScale = 140;
    // copy the envelope fixture from the font-scale test above
    render(ThreadList);
    const row = document.querySelector(".row") as HTMLElement | null;
    expect(row?.style.height).toBe("90px");
  });

  it("row_height_stacks_font_and_interface_scale", () => {
    mocks.app.value.density = "compact";
    mocks.app.value.fontScale = 150;
    mocks.app.value.interfaceScale = 140;
    // copy the envelope fixture from the font-scale test above
    render(ThreadList);
    const row = document.querySelector(".row") as HTMLElement | null;
    expect(row?.style.height).toBe("118px");
  });
```

Keep the envelope fixture in each test (compact 56 × 1.5 = 84; comfortable 64 × 1.4 = 89.6 → 90; compact stacked 56 × 1.5 × 1.4 = 117.6 → 118).

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npx vitest run src/lib/ThreadList.test.ts`
Expected: FAIL — the font-scale test returns 78 px, the interface-scale test 64 px, and the stacked test 78 px.

- [ ] **Step 3: Implement the row-height formula and row chrome**

`ThreadList.svelte`:

```ts
  const baseRowHeight = $derived(app.value.density === "compact" ? 56 : 64);
  const rowHeight = $derived(
    Math.round(baseRowHeight * (app.value.fontScale / 100) * (app.value.interfaceScale / 100)),
  );
```

Skeleton CSS: `.skeleton-row { height: calc(64px * var(--ui-font-scale) * var(--ui-scale)); padding: var(--space-4) var(--space-5); }` and the compact override `height: calc(56px * var(--ui-font-scale) * var(--ui-scale));` (keep its `padding-block` adjustment as `var(--space-3)`). Unread pip offsets use `var(--space-4)` (compact `var(--space-3)`).

Targets:
- `.layout-button`, `.save-search button`, `.saved-searches button`, `.bulk-bar button`, `.bulk-bar .clear`, `.label-editor button`, `.thread-count`: `min-height: var(--control-md)` (chips keep their visual padding; the thread count span gets `display: inline-flex; align-items: center; padding-inline: var(--space-2)`).
- `.search-box input`: `min-height: var(--control-lg)`.
- `.search-box button`: `width: var(--control-md); height: var(--control-md)`.

`VirtualList.svelte` `.row`: `padding: var(--space-4) var(--space-5);`.

`MessageSelectCheckbox.svelte` `.select-control`: `width: var(--control-md); height: var(--control-md)`; keep `.select-paper` at 21 px centered.

- [ ] **Step 4: Run the tests to verify they pass**

Run: `npx vitest run src/lib/ThreadList.test.ts && npm run check`
Expected: PASS, type check clean.

---

### Task 4: Sidebar targets

**Files:**
- Modify: `ui/src/lib/Sidebar.svelte:469-548`, `:564-633`, `:735-801`

**Interfaces:**
- Consumes: `--control-md`, `--control-lg`, `--space-*` from Task 2.

- [ ] **Step 1: Record the baseline**

Run: `npm test -- --run src/lib/folderNav.test.ts`
Expected: PASS (baseline before the CSS edit).

- [ ] **Step 2: Raise the targets**

In `ui/src/lib/Sidebar.svelte`:
- `.folder`: `min-height: var(--control-lg)`.
- `.folder-select`: `min-height: var(--control-lg)` (it fills the row).
- `.twist`: `min-width: var(--control-md); min-height: var(--control-md)`; keep the caret glyph size.
- `.gear`: `width: var(--control-md); height: var(--control-md)`.
- `.status-actions button`, `.outbox-status`, `.actions button`: `min-height: var(--control-md)`.
- `.context-menu button`: `min-height: var(--control-lg)`.
- Leave `.unified`, `.tag-row`, `.add-account`, dialogs, and the non-interactive `.status-pill` unchanged.

- [ ] **Step 3: Verify**

Run: `npm test -- --run src/lib/folderNav.test.ts && npm run check`
Expected: PASS, type check clean.

Manual at 110 % and 140 %: every folder row, twist, gear, and context-menu item is easy to hit; no row clips.

---

### Task 5: Reader toolbar targets

**Files:**
- Modify: `ui/src/lib/MessageView.svelte:818-827`, `:865-883`, `:894`, `:933-944`, `:986-993`, `:1021-1027`, `:1097-1139`
- Test: `ui/src/lib/MessageView.test.ts` (existing coverage)

**Interfaces:**
- Consumes: `--control-md`, `--control-lg`, `--space-*` from Task 2.

- [ ] **Step 1: Record the baseline**

Run: `npx vitest run src/lib/MessageView.test.ts`
Expected: PASS.

- [ ] **Step 2: Raise the targets**

In `ui/src/lib/MessageView.svelte`:
- `.back-to-messages`: `min-height: var(--control-md)`.
- `.message-actions button`: `min-height: var(--control-lg)`; `.message-actions button.icon`: `width: var(--control-lg); height: var(--control-lg)`.
- `.content-mode button`, `.remote-actions button`, `.attachment-view-bar button`, `.file-actions button`: `min-height: var(--control-md)`.
- `.details-toggle`: `width: var(--control-md); height: var(--control-md)`.
- `.conversation button`: `min-height: var(--control-md)`.
- Keep the 16 px `ActionIcon` glyphs unchanged.

- [ ] **Step 3: Verify**

Run: `npx vitest run src/lib/MessageView.test.ts && npm run check`
Expected: PASS, type check clean.

Manual at 140 %: the action row wraps without overlap; details toggle and conversation chip are hittable.

---

### Task 6: Composer targets

**Files:**
- Modify: `ui/src/lib/ComposePane.svelte:587-645`, `:681-717`, `:773-801`, `:814-833`, `:892-921`
- Modify: `ui/src/lib/ComposeTabs.svelte:130-146`
- Modify: `ui/src/lib/RecipientInput.svelte:223-249`
- Test: `ui/src/lib/ComposePane.test.ts`, `ui/src/lib/ComposeTabs.test.ts`, `ui/src/lib/RecipientInput.test.ts`

**Interfaces:**
- Consumes: `--control-md`, `--control-lg`, `--space-*` from Task 2.

- [ ] **Step 1: Record the baseline**

Run: `npx vitest run src/lib/ComposePane.test.ts src/lib/ComposeTabs.test.ts src/lib/RecipientInput.test.ts`
Expected: PASS.

- [ ] **Step 2: Raise the targets**

`ComposePane.svelte`:
- `.cc-toggle`, `.minimize`, `.mode-toggle`, `.link-row button`, `.discard-confirm button`, `.sync-retry`: `min-height: var(--control-md)` (`.minimize` also `width: var(--control-md)`).
- `.toolbar .tool`: `min-width: var(--control-lg); min-height: var(--control-lg)`.
- `.fields input`, `.from-select .select-trigger`: `min-height: var(--control-lg)`.
- `.link-row input`: `min-height: var(--control-md)`.
- `.attachments button` (×): keep the 18 px glyph, expand the target:
  ```css
  width: var(--control-md);
  height: var(--control-md);
  margin: calc(-1 * var(--space-3));
  display: grid;
  place-items: center;
  ```

`ComposeTabs.svelte`:
- `.tab-button`: `min-height: var(--control-lg)`.
- `.tab-close`: `width: var(--control-md); height: var(--control-md)`; glyph unchanged.

`RecipientInput.svelte`:
- `.chip-remove`: same expanded-box pattern as the attachment remove (`--control-md`, negative `--space-3` margin, centered 16 px glyph).
- `.chips input`: `min-height: var(--control-md)`.

- [ ] **Step 3: Verify**

Run: `npx vitest run src/lib/ComposePane.test.ts src/lib/ComposeTabs.test.ts src/lib/RecipientInput.test.ts && npm run check`
Expected: PASS, type check clean.

Manual at 140 %: composer toolbar does not overflow; chip remove targets do not cover chip labels.

---

### Task 7: App chrome and full verification

**Files:**
- Modify: `ui/src/App.svelte:305-338`, `:368-374`

**Interfaces:**
- Consumes: `--control-md`, `--ui-scale` from Task 2.

- [ ] **Step 1: Raise the App chrome targets**

In `ui/src/App.svelte`:
- `.send-hold button`: `min-height: var(--control-md)`.
- `.undo-toast button`: `min-height: var(--control-md)`.
- `.fab`: `height: calc(44px * var(--ui-scale)); min-width: calc(56px * var(--ui-scale));`.

- [ ] **Step 2: Run the full unit suite and type check**

Run: `npm test && npm run check && npm run check:contrast`
Expected: all PASS; contrast gate unchanged (no colors touched).

- [ ] **Step 3: Run the e2e safety net**

Run: `npx playwright test e2e/a11y.spec.ts e2e/preferences.spec.ts`
Expected: PASS. If the environment lacks the Playwright browser, report it as unrun rather than a failure.

- [ ] **Step 4: Manual scale matrix**

`npm run dev`, then check 90 %, 110 %, and 140 % with both densities:
- sidebar rows, twist, gear, context menu;
- thread rows at comfortable and compact (no clipping or overlap in the virtual list; scroll to the end);
- reader action row, details toggle, conversation chip;
- composer toolbar, tabs, chip remove.

Record any overflow at 140 % as a follow-up rather than silently compressing the control.
