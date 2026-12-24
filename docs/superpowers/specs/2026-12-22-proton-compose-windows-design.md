# Proton-style compose windows

## Intent

Replace the single compose pane + tab strip with Proton Mail's model: every draft is its own window docked along the bottom edge of the app. Open drafts are window surfaces (inactive ones dimmed), minimized drafts collapse to their own title bar flush with the bottom edge, and expand fills the whole app.

The user supplied Proton screenshots showing: a single minimized title bar docked bottom-right; one open window bottom-right; two open windows side by side with the inactive one dimmed; an open window beside a minimized bar; and a fullscreen compose. Our current strip (screenshot: five "New message" labels spread across one wide bar) is the opposite of that.

## Goals

- Each composer session renders as its own window: header bar (drag-grip affordance, title/subject-or-recipient label, minimize, expand/restore, close) + body when not minimized.
- Windows dock along the bottom edge (flush, no floating gap below), tiled right-to-left with a small gap; clicking a window/header focuses it (others dim).
- Minimized drafts are individual header bars at the bottom edge, width-owned (window width), no shared strip, no scrollbar, no overflow (overflow hidden; excess windows auto-minimise oldest-first to fit instead of scrolling off or clipping).
- Expanded draft fills the whole content area (edge to edge under the titlebar); other windows hide behind it.
- Draft text, recipients, attachments, autosave, send/undo-send holds, discard confirmation, Escape-minimize, Ctrl+Enter send, drag-drop attachments, and focus-on-open behavior all preserved.
- Reduced motion: open/minimize/expand transitions are transform/opacity only and disabled under reduced motion (existing overrides).

## Non-goals

- Draggable windows (Proton headers drag) — docked-only in this pass; grip icon is visual affordance only for now.
- Changing draft persistence, send pipeline, or TipTap editor.
- The tab strip in any form (deleted).

## Current state

- `ui/src/lib/stores.svelte.ts` holds `composerSessions` plus a single global `activeComposerId`; visibility is a global minimized/pane model, and `ComposeTabs.svelte` renders one horizontal strip of all sessions.
- `ui/src/lib/ComposePane.svelte` renders the editor, recipients, attachments, send controls, and discard confirmation for the active session.
- Escape minimizes the active composer, `N` opens a new composer, reply/forward call `openComposer`, and held-send surfaces an Undo pill above the compose area.

## Approach

Per-session window state in the store (`minimized: boolean` per session, plus `expanded: boolean` if compose maximize becomes per-session, and focus order) replaces the global active/minimize model. `App.svelte` renders one `ComposePane` window per session inside a bottom-docked flex row; `ComposeTabs.svelte` is deleted. Inactive open windows stay mounted (editor state preserved) and dimmed.

Focus/activation semantics: activating a window sets it active (for keyboard commands/Escape/Ctrl+Enter). Minimizing is each window's own state; "active" for editing is simply the last focused session. Minimizing the active window leaves other sessions' own minimized state intact and moves focus to the next open session (or none). Preserve existing exported functions' callers (Escape, N key, reply/forward `openComposer`) with compatible behavior: `activeComposerId` remains the focused session, `minimizeComposer` minimizes the active session, `activateComposer(id)` un-minimizes and focuses it, and newly opened composers are visible and focused while other sessions keep their state.

Layout:

- Bottom dock: fixed to the bottom edge, right-aligned, gap 8–12px, `overflow: hidden` on every dock container (no scrollbars in the dock).
- One window element per session: header always visible; body only when the session is not minimized and not hidden behind an expanded window.
- Header: decorative grip dots, title (`subject` || first recipient || "New message"), minimize, expand/restore, close with accessible labels; header and body click activate the window.
- Inactive open windows are dimmed (approx. opacity 0.55); clicking focuses first.
- Minimized window: only its header bar, same window width, flush to the bottom edge.
- Auto-minimise oldest open windows when the total dock width would exceed the viewport, keeping the focused/newest open.
- Expanded window: fixed inset below the titlebar, covering the dock; other windows hide behind it. Restore returns to the prior tile.
- Transitions: transform/opacity only, ~140ms, disabled under the existing reduced-motion overrides.

Dock height is derived from the rendered dock and used to offset the Undo pill so it is never occluded by open or minimized windows.

## Constraints

- Svelte 5 runes, custom CSS tokens, WebKitGTK 2.54 target; no scrollbars in the windows dock (overflow hidden everywhere in the dock).
- Existing e2e (compose-send) must be updated to the window model, not weakened.
- Manual WebKitGTK pass remains the acceptance gate; screenshots (Playwright, dark cyberpunk, wide, 2560) are required evidence before handoff:
  one open, two open (one dimmed), one minimized + one open, many minimized, expanded fullscreen.
- No commits; prior uncommitted polish changes on the branch are left untouched.

## Open questions

- Whether expanded state should be strictly single-window (current compose maximize behavior) or per-session simultaneously — plan assumes per-session flag with only the focused window rendered expanded so restoring is exact.
- Exact width of a compose window at 2560px and the auto-minimise threshold; tune against screenshots and WebKitGTK pass.
