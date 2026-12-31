// Svelte 5 rune-based state. One file, one $state root object holding
// the whole app. Mutations go through small helpers to keep the API
// surface tidy.

import {
  api,
  onSyncEvent,
  type AccountDto,
  type MessageDto,
  type SavedSearch,
  type Correspondent,
  type KeywordCount,
  type AccountStatusDto,
  type SavedComposerDraft,
  type StoredComposerDraft,
} from "./api";
import { withUnreadToken } from "./searchHighlight";
import { parseRecipientList } from "./recipients";
import { isValidImapKeyword, normalizeKeyword } from "./keywords";
import { mergeThreadMembers, threadKey } from "./threads";
import { createPrefetcher } from "./prefetch";
import { perfMark, perfMeasure } from "./perf";
import { insertIncomingEnvelope } from "./incoming";
import {
  applyUnreadListReload,
  folderViewKey as unreadFolderViewKey,
  retainForUnreadFilter as retainUnreadRows,
  unreadKeepIds,
} from "./unreadList";
import type { Envelope, EnvelopeSource, Flag, Mailbox, MailboxRole } from "./types";
import type { ComposerOriginMessage } from "./types";
import { formatMessageDate } from "./formatDate";
import { buildForward, type ForwardAttachment } from "./forward";
import { buildReplyQuote } from "./reply";

/// Shared display-prefetch scheduler (hover/keyboard predicted, viewport later).
export const prefetcher = createPrefetcher();

export type ThemePref =
  | "system"
  | "light"
  | "dark"
  | "ember"
  | "cyberpunk"
  | "synthwave";
export type ThemeName = Exclude<ThemePref, "system">;

/** Resolve a preference to a concrete theme attribute value. */
export function resolveTheme(pref: ThemePref, prefersDark: boolean): ThemeName {
  return pref === "system" ? (prefersDark ? "dark" : "light") : pref;
}

/** Saved preference values outside the known set fall back to "system". */
export function normalizeThemePref(raw: unknown): ThemePref {
  return raw === "system"
    || raw === "light"
    || raw === "dark"
    || raw === "ember"
    || raw === "cyberpunk"
    || raw === "synthwave"
    ? raw
    : "system";
}

let appliedPref: ThemePref = "system";
let systemListenerBound = false;

/**
 * Apply the theme preference as a concrete `data-theme` attribute (never
 * absent — the CSS has no media-query fallback) and follow OS scheme flips
 * while the preference stays "system".
 */
export function applyThemePreference(pref: ThemePref): void {
  appliedPref = pref;
  const media = typeof window !== "undefined" && typeof window.matchMedia === "function"
    ? window.matchMedia("(prefers-color-scheme: dark)")
    : null;
  document.documentElement.dataset.theme = resolveTheme(pref, media?.matches ?? false);
  if (media && !systemListenerBound) {
    systemListenerBound = true;
    media.addEventListener("change", (event) => {
      document.documentElement.dataset.theme = resolveTheme(appliedPref, event.matches);
    });
  }
}

/** UI font scale bounds, in percent of the 14 px base. */
export const FONT_SCALE_MIN = 85;
export const FONT_SCALE_MAX = 150;

/**
 * Apply the font-scale preference as the root `--ui-font-scale` multiplier
 * every `--fs-*` type token multiplies. Message-body zoom is separate.
 */
export function applyFontScale(percent: number): void {
  const scale = Math.min(FONT_SCALE_MAX, Math.max(FONT_SCALE_MIN, Math.round(percent)));
  document.documentElement.style.setProperty("--ui-font-scale", String(scale / 100));
}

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

export type WorkspaceLayout = "three-pane" | "two-pane" | "reading";

/** Options for opening a message; `reload` forces a fresh body fetch. */
export type SelectOptions = { reload?: boolean };

export interface ComposerAttachment {
  name: string;
  mime: string;
  size: number;
  dataBase64: string;
}

export interface ComposerSession {
  id: string;
  accountId: string | null;
  draft: {
    to: string;
    cc: string;
    bcc: string;
    subject: string;
    html: string;
    composeMode: "rich" | "plain";
  };
  attachments: ComposerAttachment[];
  threading: {
    inReplyTo: string | null;
    references: string[];
    /** Original message to mark \Answered once the reply is sent. */
    answered?: ComposerOriginMessage[];
    /** Original message to mark $Forwarded once the forward is sent. */
    forwarded?: ComposerOriginMessage[];
  };
  saveState: "idle" | "saving" | "saved" | "error";
  syncState: "local" | "syncing" | "synced" | "error";
  lastSavedAt: number | null;
  lastSyncedHash: string | null;
  /** Window state: collapsed to its docked title bar. UI-only, never persisted. */
  minimized: boolean;
  /** Window state: expanded to fill the workspace. UI-only, never persisted. */
  expanded: boolean;
}

export interface State {
  ready: boolean;
  accounts: AccountDto[];
  folders: Mailbox[];
  selectedFolderId: string | null;
  unifiedInbox: boolean;
  unreadOnly: boolean;
  envelopes: Envelope[];
  /**
   * Bumped on structural list changes (folder/search load, paging, incoming
   * insert, removal), not on row-only flag/attachment patches. Incremental
   * thread counts memoize on this revision. See getThreadCounts().
   */
  envelopeListVersion: number;
  envelopesLoading: boolean;
  envelopesLoadingMore: boolean;
  selectingAll: boolean;
  envelopePage: number;
  hasMoreEnvelopes: boolean;
  searchQuery: string;
  searchTotal: number | null;
  searching: boolean;
  savedSearches: SavedSearch[];
  correspondents: Correspondent[];
  keywords: KeywordCount[];
  selectedEnvelope: Envelope | null;
  selectedMessageIds: string[];
  selectionAnchorId: string | null;
  /** Envelopes just inserted by `flushIncoming`, each due one arrival pulse. */
  incomingPulseIds: string[];
  message: MessageDto | null;
  messageLoading: boolean;
  composerSessions: ComposerSession[];
  activeComposerId: string | null;
  sendingComposerId: string | null;
  /** Composer id → epoch ms when the held send leaves the undo window. */
  heldSends: Record<string, number>;
  discardConfirmId: string | null;
  threadCrossFolder: Envelope[];
  threadRequest: number;
  markReadDelay: number;
  messageZoom: number;
  fontScale: number;
  interfaceScale: number;
  /** Seconds to hold a send so it can be undone (0 disables). */
  sendDelay: number;
  /** Progressively cache display bodies for the whole mailbox. */
  offlineCache: boolean;
  syncing: boolean;
  lastError: string | null;
  lastNotice: string | null;
  accountErrors: Record<string, string>;
  accountStatuses: Record<string, AccountStatusDto>;
  preferencesOpen: boolean;
  /** A condition/name seeded by "Create rule from email…". */
  ruleSeed: { name: string; query: string } | null;
  commandPaletteOpen: boolean;
  shortcutsOpen: boolean;
  outboxAccountId: string | null;
  theme: ThemePref;
  density: "comfortable" | "compact";
  motion: "system" | "full" | "reduced";
  layout: WorkspaceLayout;
  /** Panes collapse independently; `layout` is the persisted preset label. */
  sidebarCollapsed: boolean;
  listCollapsed: boolean;
  sidebarWidth: number;
  threadListWidth: number;
  undoAction: { message: string; token: number } | null;
}

const initial: State = {
  ready: false,
  accounts: [],
  folders: [],
  selectedFolderId: null,
  unifiedInbox: false,
  unreadOnly: false,
  envelopes: [],
  envelopeListVersion: 0,
  envelopesLoading: false,
  envelopesLoadingMore: false,
  selectingAll: false,
  envelopePage: 1,
  hasMoreEnvelopes: true,
  searchQuery: "",
  searchTotal: null,
  searching: false,
  savedSearches: [],
  correspondents: [],
  keywords: [],
  selectedEnvelope: null,
  selectedMessageIds: [],
  selectionAnchorId: null,
  incomingPulseIds: [],
  message: null,
  messageLoading: false,
  composerSessions: [],
  activeComposerId: null,
  sendingComposerId: null,
  heldSends: {},
  discardConfirmId: null,
  threadCrossFolder: [],
  threadRequest: 0,
  markReadDelay: 0,
  messageZoom: 100,
  fontScale: 100,
  interfaceScale: INTERFACE_SCALE_DEFAULT,
  sendDelay: 5,
  offlineCache: false,
  syncing: false,
  lastError: null,
  lastNotice: null,
  accountErrors: {},
  accountStatuses: {},
  preferencesOpen: false,
  ruleSeed: null,
  commandPaletteOpen: false,
  shortcutsOpen: false,
  outboxAccountId: null,
  theme: "system",
  density: "comfortable",
  motion: "system",
  layout: "three-pane",
  sidebarCollapsed: false,
  listCollapsed: false,
  sidebarWidth: 260,
  threadListWidth: 360,
  undoAction: null,
};

export const app: { value: State } = $state({ value: { ...initial } });

let envelopeRequest = 0;
let messageRequest = 0;
/** Envelope whose body request is in flight; guards against duplicate loads. */
let loadingEnvelopeId: string | null = null;
/** Request that owns the in-flight marker; a superseded request's marker is stale. */
let loadingRequest = 0;
let markReadTimer: ReturnType<typeof setTimeout> | null = null;
/** How long the previous body stays visible while the next one loads. */
const MESSAGE_STALE_GRACE_MS = 400;
let staleMessageTimer: ReturnType<typeof setTimeout> | null = null;
let folderRefreshTimer: ReturnType<typeof setTimeout> | null = null;
let catalogRefreshPending = false;
let undoToken = 0;
let pendingUndo: {
  token: number;
  timer: ReturnType<typeof setTimeout>;
  restore: () => void;
  execute: () => Promise<void>;
} | null = null;
let accountStatusRequest = 0;

/** Single-draft key used before per-session drafts; kept for migration. */
export const LEGACY_COMPOSER_DRAFT_ID = "composer";

const composerSaveTimers = new Map<string, ReturnType<typeof setTimeout>>();
const composerSyncTimers = new Map<string, ReturnType<typeof setTimeout>>();

type FolderView = {
  envelopes: Envelope[];
  envelopePage: number;
  hasMoreEnvelopes: boolean;
  selectedEnvelope: Envelope | null;
  selectedMessageIds: string[];
  selectionAnchorId: string | null;
  scrollTop: number;
};

const folderViews = new Map<string, FolderView>();
let folderScrollTop = 0;

function folderViewKey(folderId: string): string {
  return unreadFolderViewKey(folderId, app.value.unreadOnly);
}

function unreadOnly(): boolean {
  return app.value.unreadOnly;
}

// New mail is pushed per message while the folder sync is still running.
// Coalesce a burst into one state patch: the row appears without waiting for
// `folderSynced`, which stays the authoritative reconciliation.
let incomingQueue: Array<{ folderId: string; envelope: Envelope }> = [];
let incomingTimer: ReturnType<typeof setTimeout> | null = null;
let incomingPulseTimer: ReturnType<typeof setTimeout> | null = null;
/** How long a pulse id survives without its row reporting `animationend`. */
const INCOMING_PULSE_FALLBACK_MS = 700;

function enqueueIncoming(folderId: string, envelope: Envelope) {
  incomingQueue.push({ folderId, envelope });
  if (incomingTimer === null) {
    incomingTimer = setTimeout(flushIncoming, 100);
  }
}

function flushIncoming() {
  incomingTimer = null;
  const queued = incomingQueue;
  incomingQueue = [];
  if (queued.length === 0) return;

  const selected = app.value.folders.find(
    (folder) => folder.id === app.value.selectedFolderId,
  );
  const selectedSources = new Set(selected?.sourceIds ?? []);
  const inboxFolders = new Set(
    app.value.folders
      .filter((folder) => folder.role === "Inbox")
      .map((folder) => folder.id),
  );
  const view = {
    unreadOnly: unreadOnly(),
    searchActive: app.value.searchQuery.trim() !== "",
    page: app.value.envelopePage,
    unifiedInbox: app.value.unifiedInbox,
  };
  let envelopes = app.value.envelopes;
  let inserted = false;
  const insertedIds: string[] = [];
  for (const item of queued) {
    const relevant = app.value.unifiedInbox
      ? inboxFolders.has(item.folderId)
      : selectedSources.has(item.folderId);
    const result = insertIncomingEnvelope({ ...view, envelopes, relevant }, item.envelope);
    envelopes = result.envelopes;
    if (result.inserted) {
      inserted = true;
      insertedIds.push(item.envelope.id);
    }
  }
  if (inserted) {
    // The list keys rows by envelope id, so a pulse id can only ever land on
    // the inserted row, never on a recycled virtual row.
    const pulses = new Set([...app.value.incomingPulseIds, ...insertedIds]);
    patch({ envelopes, incomingPulseIds: [...pulses] });
    if (incomingPulseTimer !== null) clearTimeout(incomingPulseTimer);
    // Rows outside the virtual window never fire animationend; drop their
    // pulse so it cannot replay when they scroll into view later.
    incomingPulseTimer = setTimeout(() => {
      incomingPulseTimer = null;
      patch({ incomingPulseIds: [] });
    }, INCOMING_PULSE_FALLBACK_MS);
  }
}

/** One-shot pulse finished on the row; stop tracking it. */
export function clearIncomingPulse(id: string) {
  if (!app.value.incomingPulseIds.includes(id)) return;
  patch({
    incomingPulseIds: app.value.incomingPulseIds.filter((item) => item !== id),
  });
}

/** Key of the list currently on screen. The unified inbox has no folder id,
    but it is a list like any other and shares the same snapshot map. */
function currentFolderViewKey(): string | null {
  if (app.value.selectedFolderId) return folderViewKey(app.value.selectedFolderId);
  if (app.value.unifiedInbox) return folderViewKey("unified");
  return null;
}

export function recordFolderScroll(scrollTop: number) {
  // Search results are transient; scrolling them must not overwrite the
  // folder's saved position.
  if (app.value.searchQuery.trim()) return;
  folderScrollTop = scrollTop;
  const key = currentFolderViewKey();
  if (!key) return;
  const view = folderViews.get(key);
  if (view) view.scrollTop = scrollTop;
}

export function restoredFolderScroll(): number {
  const key = currentFolderViewKey();
  if (!key) return 0;
  const cached = folderViews.get(key);
  if (cached) return cached.scrollTop;
  // A view that has never been snapshotted still has a live baseline in
  // folderScrollTop; use it only while that key is the view on screen.
  return currentFolderViewKey() === key ? folderScrollTop : 0;
}

function snapshotFolderView() {
  // Search results are transient; snapshotting them would overwrite the
  // folder's cached envelopes, selection, and scroll.
  if (app.value.searchQuery.trim()) return;
  const key = currentFolderViewKey();
  if (!key) return;
  folderViews.set(key, {
    envelopes: app.value.envelopes,
    envelopePage: app.value.envelopePage,
    hasMoreEnvelopes: app.value.hasMoreEnvelopes,
    selectedEnvelope: app.value.selectedEnvelope,
    selectedMessageIds: app.value.selectedMessageIds,
    selectionAnchorId: app.value.selectionAnchorId,
    scrollTop: folderScrollTop,
  });
}

function patch(
  partial: Partial<State>,
  options: { keepThreadCounts?: boolean } = {},
) {
  Object.assign(app.value, partial);
  if (partial.envelopes !== undefined && !options.keepThreadCounts) {
    // Structural list change: invalidate memoized thread counts.
    app.value.envelopeListVersion += 1;
  }
}

/** Run a chore after the browser has had a chance to paint the click. */
function afterPaint(task: () => void) {
  setTimeout(task, 0);
}

/**
 * Patch one list row in place. Replacing only the touched element keeps every
 * other row referentially stable, so keyed rows do not re-render. Returns false
 * when the row is missing or every change is already equal.
 */
function patchEnvelope(id: string, changes: Partial<Envelope>): boolean {
  const index = app.value.envelopes.findIndex((item) => item.id === id);
  if (index === -1) return false;
  const current = app.value.envelopes[index]!;
  const keys = Object.keys(changes) as (keyof Envelope)[];
  if (keys.every((key) => current[key] === changes[key])) return false;
  const envelopes = [...app.value.envelopes];
  envelopes[index] = { ...current, ...changes };
  // Flag/attachment patches keep list membership and thread keys intact, so
  // thread counts do not need to be rebuilt.
  const affectsThreadMembership = keys.some(
    (key) => key === "id" || key === "threadId" || key === "subject" || key === "messageId",
  );
  patch({ envelopes }, { keepThreadCounts: !affectsThreadMembership });
  return true;
}

type ThreadKeyMemo = {
  key: string;
  threadId: string | null;
  subject: string;
  messageId: string | null;
};
let threadKeyById = new Map<string, ThreadKeyMemo>();
let threadCountMemo: {
  version: number;
  viewKey: string;
  length: number;
  firstId: string | null;
  lastId: string | null;
  counts: Map<string, number>;
} | null = null;

function threadCountViewKey(): string {
  const folder = app.value.unifiedInbox
    ? "unified"
    : app.value.selectedFolderId ?? "";
  return `${folder}\u0000${app.value.unreadOnly ? "1" : "0"}\u0000${app.value.searchQuery}`;
}

/**
 * Thread counts for the loaded list, keyed by threadKey. The memo lives
 * outside reactivity and is invalidated only by:
 * - envelopeListVersion (structural list changes: folder/search load, paging,
 *   incoming insert, unread-filter removal), and
 * - the folder/search/unread view key plus list bounds (defensive fallback for
 *   direct list resets such as deleting a folder from the sidebar).
 * Row-only patches (opening/mark-read/flag/attachment) keep the version and
 * view key, so this returns the same Map reference without scanning or
 * re-normalizing subjects. threadKey results are cached by envelope id so a
 * later load only pays subject normalization for new rows.
 */
const threadCountsDerived = $derived.by((): Map<string, number> => {
  const envelopes = app.value.envelopes;
  const version = app.value.envelopeListVersion ?? 0;
  const viewKey = threadCountViewKey();
  const length = envelopes.length;
  const firstId = envelopes[0]?.id ?? null;
  const lastId = envelopes[length - 1]?.id ?? null;
  const memo = threadCountMemo;
  if (
    memo
    && memo.version === version
    && memo.viewKey === viewKey
    && memo.length === length
    && memo.firstId === firstId
    && memo.lastId === lastId
  ) {
    return memo.counts;
  }

  const counts = new Map<string, number>();
  const nextKeys = new Map<string, ThreadKeyMemo>();
  for (const envelope of envelopes) {
    const cached = threadKeyById.get(envelope.id);
    const key = cached
      && cached.threadId === (envelope.threadId ?? null)
      && cached.subject === envelope.subject
      && cached.messageId === (envelope.messageId ?? null)
      ? cached.key
      : threadKey(envelope);
    nextKeys.set(envelope.id, {
      key,
      threadId: envelope.threadId ?? null,
      subject: envelope.subject,
      messageId: envelope.messageId ?? null,
    });
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  threadKeyById = nextKeys;
  threadCountMemo = { version, viewKey, length, firstId, lastId, counts };
  return counts;
});

/** Current memoized thread counts map for the loaded envelope list. */
export function getThreadCounts(): Map<string, number> {
  return threadCountsDerived;
}

/** Mark-as-read delay seconds: 0 = immediately, -1 = never. */
function clampMarkReadDelay(value: unknown): number {
  if (value === -1 || value === 3 || value === 10 || value === 0) return value;
  return 0;
}

const SEND_DELAY_OPTIONS = [0, 5, 10, 20, 30] as const;

/** Undo-send window seconds; unknown saved values fall back to 5. */
function clampSendDelay(value: unknown): number {
  return typeof value === "number"
    && (SEND_DELAY_OPTIONS as readonly number[]).includes(value)
    ? value
    : 5;
}

function bounded(value: unknown, fallback: number, min: number, max: number): number {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.min(max, Math.max(min, Math.round(value)))
    : fallback;
}

function loadPreferences() {
  try {
    const saved = JSON.parse(localStorage.getItem("origami-preferences") ?? "{}") as Partial<State>;
    const savedLayout = ["three-pane", "two-pane", "reading"].includes(saved.layout ?? "")
      ? saved.layout as WorkspaceLayout : "three-pane";
    patch({
      theme: normalizeThemePref(saved.theme),
      density: ["comfortable", "compact"].includes(saved.density ?? "")
        ? saved.density as State["density"] : "comfortable",
      motion: ["system", "full", "reduced"].includes(saved.motion ?? "")
        ? saved.motion as State["motion"] : "system",
      layout: savedLayout,
      sidebarCollapsed: typeof saved.sidebarCollapsed === "boolean"
        ? saved.sidebarCollapsed : savedLayout !== "three-pane",
      listCollapsed: typeof saved.listCollapsed === "boolean"
        ? saved.listCollapsed : savedLayout === "reading",
      sidebarWidth: bounded(saved.sidebarWidth, 260, 200, 420),
      threadListWidth: bounded(saved.threadListWidth, 360, 280, 520),
      unreadOnly: typeof saved.unreadOnly === "boolean" ? saved.unreadOnly : false,
      markReadDelay: clampMarkReadDelay(saved.markReadDelay),
      messageZoom: bounded(saved.messageZoom, 100, 50, 300),
      fontScale: bounded(saved.fontScale, 100, FONT_SCALE_MIN, FONT_SCALE_MAX),
      interfaceScale: bounded(saved.interfaceScale, INTERFACE_SCALE_DEFAULT, INTERFACE_SCALE_MIN, INTERFACE_SCALE_MAX),
      sendDelay: clampSendDelay(saved.sendDelay),
      offlineCache: typeof saved.offlineCache === "boolean" ? saved.offlineCache : false,
    });
  } catch {
    // Invalid preferences fall back to defaults.
  }
}

function savePreferences() {
  localStorage.setItem("origami-preferences", JSON.stringify({
    theme: app.value.theme,
    density: app.value.density,
    motion: app.value.motion,
    layout: app.value.layout,
    sidebarCollapsed: app.value.sidebarCollapsed,
    listCollapsed: app.value.listCollapsed,
    sidebarWidth: app.value.sidebarWidth,
    threadListWidth: app.value.threadListWidth,
    unreadOnly: app.value.unreadOnly,
    markReadDelay: app.value.markReadDelay,
    messageZoom: app.value.messageZoom,
    fontScale: app.value.fontScale,
    interfaceScale: app.value.interfaceScale,
    sendDelay: app.value.sendDelay,
    offlineCache: app.value.offlineCache,
  }));
}

export function setPreferences(
  preferences: Partial<Pick<State, "theme" | "density" | "motion" | "markReadDelay" | "messageZoom" | "fontScale" | "interfaceScale" | "sendDelay" | "offlineCache">>,
) {
  const patchable = { ...preferences } as typeof preferences;
  if ("markReadDelay" in patchable) patchable.markReadDelay = clampMarkReadDelay(patchable.markReadDelay);
  if ("sendDelay" in patchable) {
    patchable.sendDelay = clampSendDelay(patchable.sendDelay);
  }
  if ("fontScale" in patchable) {
    patchable.fontScale = bounded(
      patchable.fontScale,
      app.value.fontScale,
      FONT_SCALE_MIN,
      FONT_SCALE_MAX,
    );
  }
  if ("interfaceScale" in patchable) {
    patchable.interfaceScale = bounded(
      patchable.interfaceScale,
      app.value.interfaceScale,
      INTERFACE_SCALE_MIN,
      INTERFACE_SCALE_MAX,
    );
  }
  if ("messageZoom" in patchable) {
    patchable.messageZoom = bounded(patchable.messageZoom, 100, 50, 300);
  }
  patch(patchable);
  savePreferences();
  if ("offlineCache" in patchable) {
    if (app.value.offlineCache) {
      startOfflineCache();
    } else {
      stopOfflineCache();
      api.trimDisplayCache().catch(() => {});
    }
  }
}

const OFFLINE_CACHE_BATCH = 250;
let offlineCacheTimer: ReturnType<typeof setTimeout> | null = null;
let offlineCacheBusy = false;

/** Stop the progressive offline-cache loop (preference off or app teardown). */
export function stopOfflineCache() {
  if (offlineCacheTimer !== null) {
    clearTimeout(offlineCacheTimer);
    offlineCacheTimer = null;
  }
}

/** Start caching display bodies for the whole mailbox, newest first. */
export function startOfflineCache() {
  stopOfflineCache();
  if (!app.value.offlineCache) return;
  scheduleOfflineCache(3_000);
}

function scheduleOfflineCache(delay: number) {
  if (offlineCacheTimer !== null) clearTimeout(offlineCacheTimer);
  offlineCacheTimer = setTimeout(() => {
    offlineCacheTimer = null;
    void runOfflineCacheBatch();
  }, delay);
}

async function runOfflineCacheBatch() {
  if (!app.value.ready || !app.value.offlineCache || offlineCacheBusy) return;
  offlineCacheBusy = true;
  let delay = 5_000;
  try {
    const { cached, remaining, failed } = await api.prefetchHistory(OFFLINE_CACHE_BATCH);
    if (remaining === 0) delay = 5 * 60_000;
    else if (failed || cached === 0) delay = 60_000;
    else delay = 2_000;
  } catch {
    delay = 60_000;
  } finally {
    offlineCacheBusy = false;
    if (app.value.offlineCache) scheduleOfflineCache(delay);
  }
}

export function setLayout(layout: WorkspaceLayout) {
  fullAppReturnLayout = null;
  patch({
    layout,
    sidebarCollapsed: layout !== "three-pane",
    listCollapsed: layout === "reading",
  });
  savePreferences();
}

function syncLayoutPreset() {
  const layout: WorkspaceLayout = app.value.listCollapsed
    ? "reading"
    : app.value.sidebarCollapsed ? "two-pane" : "three-pane";
  patch({ layout });
}

export function toggleSidebar() {
  fullAppReturnLayout = null;
  patch({ sidebarCollapsed: !app.value.sidebarCollapsed });
  syncLayoutPreset();
  savePreferences();
}

export function toggleList() {
  // Showing the list from the full-app reader restores the layout the reader
  // replaced (sidebar and list), keeping the open message.
  if (app.value.listCollapsed && fullAppReturnLayout) {
    setLayout(fullAppReturnLayout);
    return;
  }
  fullAppReturnLayout = null;
  // Hiding the list unmounts it; record what it was showing so remounting
  // restores the same view. snapshotFolderView skips transient search results.
  if (!app.value.listCollapsed) snapshotFolderView();
  patch({ listCollapsed: !app.value.listCollapsed });
  syncLayoutPreset();
  savePreferences();
}

/** Layout to return to when the full-app reader closes (null if not entered
    from the list). Kept here so it survives the list unmounting. */
let fullAppReturnLayout: WorkspaceLayout | null = null;

/** Double-click entry: open the message with the sidebar and list hidden. */
export function openEnvelopeFullApp(envelope: Envelope) {
  if (app.value.selectedEnvelope?.id !== envelope.id) selectEnvelopeExclusive(envelope);
  const replacesList = !app.value.listCollapsed;
  if (replacesList) fullAppReturnLayout = app.value.layout;
  // Record the list's scroll and selection before the reader replaces it, so
  // closing the reader returns to the same place. This is the same folder-view
  // snapshot folder switches restore from, not a second scroll store. Nothing
  // is replaced when the reader is already open, and a search result list is
  // not a folder view, so neither may overwrite the cached one.
  if (replacesList && app.value.searchQuery.trim() === "") snapshotFolderView();
  // Transient: double-click opening a message must not rewrite the saved
  // workspace layout, so quitting from the reader still starts in it.
  patch({ layout: "reading", sidebarCollapsed: true, listCollapsed: true });
}

/** Leave the full-app reader, restoring the layout it was opened from. */
export function closeFullAppReader() {
  const previous = fullAppReturnLayout;
  fullAppReturnLayout = null;
  if (previous) setLayout(previous);
  else if (app.value.listCollapsed) toggleList();
}

export function updatePaneWidth(kind: "sidebar" | "threadList", width: number) {
  if (kind === "sidebar") {
    patch({ sidebarWidth: bounded(width, app.value.sidebarWidth, 200, 420) });
  } else {
    patch({ threadListWidth: bounded(width, app.value.threadListWidth, 280, 520) });
  }
}

export function commitPaneWidth() {
  savePreferences();
}

export async function refreshKeywords() {
  try {
    patch({ keywords: await api.listKeywords() });
  } catch {
    // Catalog refresh is best-effort.
  }
}

export function selectKeyword(name: string) {
  void searchMessages(`tag:${name}`);
}

function refreshFoldersSoon(refreshCatalog = false) {
  if (refreshCatalog) catalogRefreshPending = true;
  if (folderRefreshTimer) clearTimeout(folderRefreshTimer);
  folderRefreshTimer = setTimeout(async () => {
    folderRefreshTimer = null;
    const refreshCatalogNow = catalogRefreshPending;
    catalogRefreshPending = false;
    try {
      const folders = await api.listFolders();
      patch({ folders });
      // The tag catalog is a full-table JSON scan; refresh it on account
      // convergence, not on every folder sync event.
      if (refreshCatalogNow) void refreshKeywords();
      if (app.value.unifiedInbox) return;

      const selectedFolderStillExists = app.value.selectedFolderId
        ? folders.some((folder) => folder.id === app.value.selectedFolderId)
        : false;
      if (!selectedFolderStillExists) {
        const initialFolder = folders.find((folder) => folder.role === "Inbox") ?? folders[0];
        if (initialFolder) {
          await selectFolder(initialFolder.id);
        } else {
          patch({
            selectedFolderId: null,
            envelopes: [],
            selectedEnvelope: null,
            selectedMessageIds: [],
            selectionAnchorId: null,
            message: null,
          });
        }
      }
    } catch {
      // Sync event refreshes are best-effort; normal commands surface errors.
    }
  }, 100);
}

function mergeCorrespondentLists(
  primary: Correspondent[],
  secondary: Correspondent[],
): Correspondent[] {
  const byAddr = new Map<string, Correspondent>();
  for (const contact of [...primary, ...secondary]) {
    const key = contact.addr.toLowerCase();
    const existing = byAddr.get(key);
    if (!existing) {
      byAddr.set(key, { ...contact });
      continue;
    }
    existing.messageCount = Math.max(existing.messageCount, contact.messageCount);
    existing.lastSeen = Math.max(existing.lastSeen ?? 0, contact.lastSeen ?? 0);
    existing.sentCount = Math.max(existing.sentCount ?? 0, contact.sentCount ?? 0);
    existing.name ??= contact.name;
  }
  return [...byAddr.values()].sort((a, b) =>
    (b.sentCount ?? 0) - (a.sentCount ?? 0)
    || (b.lastSeen ?? 0) - (a.lastSeen ?? 0)
    || b.messageCount - a.messageCount
    || a.addr.localeCompare(b.addr)
  );
}

/** Refresh the address book without dropping recipients merged in from a
    just-sent message that the server copy has not reached yet. */
let correspondentsRefreshedAt = 0;

export function refreshCorrespondents(): void {
  const now = Date.now();
  if (now - correspondentsRefreshedAt < 60_000) return;
  correspondentsRefreshedAt = now;
  try {
    void api.listCorrespondents(500).then((fresh) => {
      patch({ correspondents: mergeCorrespondentLists(fresh, app.value.correspondents) });
    }).catch(() => {});
  } catch {
    // Contact refresh is best-effort; composing must not depend on it.
  }
}

async function loadSecondaryData() {
  try {
    const [savedSearches, correspondents, keywords] = await Promise.all([
      api.listSavedSearches(),
      api.listCorrespondents(500),
      api.listKeywords(),
    ]);
    patch({ savedSearches, correspondents, keywords });
    correspondentsRefreshedAt = Date.now();
  } catch (error) {
    // Best-effort: compose autocomplete and the tag catalog can load later.
    patch({ lastError: `Could not load saved searches, contacts, and labels: ${String(error)}` });
  }
}

export async function bootstrap() {
  loadPreferences();
  try {
    const [accounts, folders, accountStatuses, recoveryNotice] = await Promise.all([
      api.listAccounts(),
      api.listFolders(),
      api.accountStatuses(),
      api.startupNotice(),
    ]);
    patch({
      accounts,
      folders,
      accountStatuses,
      lastError: recoveryNotice ?? app.value.lastError,
      accountErrors: Object.fromEntries(
        Object.entries(accountStatuses)
          .filter(([, status]) => status.error)
          .map(([id, status]) => [id, status.error as string]),
      ),
      ready: true,
    });
    // Saved searches, correspondents, and the tag catalog are not needed for
    // the first mail page. Run them alongside the first folder load so their
    // full-table scans never hold up the list.
    const secondary = loadSecondaryData();
    const draftsRestored = restoreComposerSessions().catch((error) => {
      patch({ lastError: `Could not restore drafts: ${String(error)}` });
    });
    const lastViewed = localStorage.getItem("origami-last-folder");
    if (lastViewed === "unified") {
      await selectUnifiedInbox();
    } else {
      const initialFolder = (lastViewed && folders.find((folder) => folder.id === lastViewed))
        ?? folders.find((folder) => folder.role === "Inbox")
        ?? folders[0];
      if (initialFolder) await selectFolder(initialFolder.id);
    }
    await Promise.all([draftsRestored, secondary]);
  } catch (e) {
    patch({ ready: true, lastError: String(e) });
  }

  // Poll runtime status as recovery for lagged or missed events.
  pollAccountErrors();
  setInterval(pollAccountErrors, 5000);

  // Offline cache: warm history when enabled, otherwise keep the bounded
  // recent-only cache the app has always had.
  if (app.value.offlineCache) startOfflineCache();
  else api.trimDisplayCache().catch(() => {});

  await onSyncEvent((event) => {
    const e = event as { type: string; folder?: string; accountId?: string };
    if (e.type === "newEnvelope") {
      const pushed = event as { folder?: string; envelope?: Envelope };
      if (pushed.folder && pushed.envelope) {
        enqueueIncoming(pushed.folder, pushed.envelope);
      }
    }
    if (e.type === "sendFinished") {
      const finished = event as { delivered?: boolean; error?: string | null };
      if (finished.delivered) {
        patch({ lastNotice: "Message sent" });
      } else if (finished.error) {
        patch({ lastError: `Message not sent: ${finished.error}` });
      }
      pollAccountErrors();
      return;
    }
    if (e.type === "folderSynced") {
      if (
        app.value.unifiedInbox
        && app.value.folders.some((folder) => folder.id === e.folder && folder.role === "Inbox")
      ) {
        void loadUnifiedInbox();
      }
      const selectedFolder = app.value.folders.find(
        (folder) => folder.id === app.value.selectedFolderId,
      );
      if (
        !app.value.searchQuery.trim()
        && e.folder
        && selectedFolder?.sourceIds.includes(e.folder)
      ) {
        void loadEnvelopes(selectedFolder.id);
      }
      refreshFoldersSoon();
    }
    if (
      e.type === "accountSyncStarted"
      || e.type === "error"
      || e.type === "accountSynced"
      || e.type === "outboxChanged"
    ) {
      pollAccountErrors();
    }
    if (e.type === "accountSynced") {
      refreshFoldersSoon(true);
      // With offline caching off, keep the bounded recent-only cache.
      if (!app.value.offlineCache) api.trimDisplayCache().catch(() => {});
    } else if (e.type === "error") refreshFoldersSoon();
  });
}

export async function selectFolder(folderId: string) {
  if (app.value.selectedFolderId === folderId && !app.value.unifiedInbox) {
    await loadEnvelopes(folderId);
    return;
  }
  snapshotFolderView();
  messageRequest += 1;
  if (staleMessageTimer !== null) {
    clearTimeout(staleMessageTimer);
    staleMessageTimer = null;
  }
  prefetcher.cancel();
  localStorage.setItem("origami-last-folder", folderId);
  const cached = folderViews.get(folderViewKey(folderId));
  folderScrollTop = cached?.scrollTop ?? 0;
  patch({
    selectedFolderId: folderId,
    unifiedInbox: false,
    searchQuery: "",
    searching: false,
    envelopes: cached?.envelopes ?? [],
    envelopePage: cached?.envelopePage ?? 1,
    hasMoreEnvelopes: cached?.hasMoreEnvelopes ?? true,
    selectingAll: false,
    selectedEnvelope: cached?.selectedEnvelope ?? null,
    selectedMessageIds: cached?.selectedMessageIds ?? [],
    selectionAnchorId: cached?.selectionAnchorId ?? null,
    message: cached?.selectedEnvelope?.id === app.value.message?.envelope.id
      ? app.value.message
      : null,
    messageLoading: false,
    activeComposerId: null,
  });
  await loadEnvelopes(folderId);
  api.prefetchSelectedFolder(folderId).catch(() => {});
  if (cached?.selectedEnvelope) {
    const stillThere = app.value.envelopes.some((item) => item.id === cached.selectedEnvelope?.id);
    if (stillThere) void selectEnvelope(cached.selectedEnvelope);
  }
}

export async function selectUnifiedInbox() {
  // Selecting the unified inbox again must not clear the list or its
  // selection; there is nothing to restore or snapshot.
  if (app.value.unifiedInbox) return;
  snapshotFolderView();
  messageRequest += 1;
  if (staleMessageTimer !== null) {
    clearTimeout(staleMessageTimer);
    staleMessageTimer = null;
  }
  prefetcher.cancel();
  localStorage.setItem("origami-last-folder", "unified");
  folderScrollTop = folderViews.get(folderViewKey("unified"))?.scrollTop ?? 0;
  patch({
    selectedFolderId: null,
    unifiedInbox: true,
    searchQuery: "",
    envelopes: [],
    envelopePage: 1,
    hasMoreEnvelopes: true,
    selectingAll: false,
    selectedEnvelope: null,
    selectedMessageIds: [],
    selectionAnchorId: null,
    message: null,
    messageLoading: false,
    activeComposerId: null,
  });
  await loadUnifiedInbox();
}

async function loadUnifiedInbox() {
  const request = ++envelopeRequest;
  patch({ envelopesLoading: true, envelopesLoadingMore: false });
  try {
    const loaded = await api.listUnifiedInbox(1, 200, unreadOnly());
    if (request !== envelopeRequest || !app.value.unifiedInbox) return;
    const { envelopes, selectedMessageIds } = applyUnreadListReload({
      loaded,
      previous: app.value.envelopes,
      selectedEnvelope: app.value.selectedEnvelope,
      selectedMessageIds: app.value.selectedMessageIds,
      unreadOnly: app.value.unreadOnly,
    });
    patch({
      envelopes,
      searchTotal: null,
      envelopesLoading: false,
      envelopePage: 1,
      hasMoreEnvelopes: loaded.length === 200,
      selectedMessageIds,
    });
  } catch (error) {
    if (request !== envelopeRequest) return;
    patch({ envelopesLoading: false, lastError: String(error) });
  }
}

export async function loadEnvelopes(folderId: string) {
  const request = ++envelopeRequest;
  patch({
    envelopesLoading: app.value.envelopes.length === 0,
    envelopesLoadingMore: false,
  });
  try {
    const loaded = await api.listEnvelopes(folderId, 1, 200, unreadOnly());
    if (request !== envelopeRequest || app.value.selectedFolderId !== folderId) return;
    const { envelopes, selectedMessageIds } = applyUnreadListReload({
      loaded,
      previous: app.value.envelopes,
      selectedEnvelope: app.value.selectedEnvelope,
      selectedMessageIds: app.value.selectedMessageIds,
      unreadOnly: app.value.unreadOnly,
    });
    patch({
      envelopes,
      searchTotal: null,
      envelopesLoading: false,
      envelopePage: 1,
      hasMoreEnvelopes: loaded.length === 200,
      selectedMessageIds,
    });
  } catch (e) {
    if (request !== envelopeRequest || app.value.selectedFolderId !== folderId) return;
    patch({ envelopesLoading: false, lastError: String(e) });
  }
}

export async function loadMoreEnvelopes() {
  const folderId = app.value.selectedFolderId;
  const query = app.value.searchQuery.trim();
  if (query) {
    if (
      app.value.envelopesLoading
      || app.value.envelopesLoadingMore
      || !app.value.hasMoreEnvelopes
    ) return;

    const request = envelopeRequest;
    const page = app.value.envelopePage + 1;
    patch({ envelopesLoadingMore: true });
    try {
      const next = await api.searchPage(withUnreadToken(query, unreadOnly()), page, 200);
      if (request !== envelopeRequest || app.value.searchQuery.trim() !== query) {
        if (request === envelopeRequest) patch({ envelopesLoadingMore: false });
        return;
      }
      const known = new Set(app.value.envelopes.map((envelope) => envelope.id));
      patch({
        envelopes: [...app.value.envelopes, ...next.filter((envelope) => !known.has(envelope.id))],
        envelopesLoadingMore: false,
        envelopePage: page,
        hasMoreEnvelopes: next.length === 200,
      });
    } catch (error) {
      if (request !== envelopeRequest || app.value.searchQuery.trim() !== query) {
        if (request === envelopeRequest) patch({ envelopesLoadingMore: false });
        return;
      }
      patch({ envelopesLoadingMore: false, lastError: String(error) });
    }
    return;
  }

  if (
    (!folderId && !app.value.unifiedInbox)
    || app.value.envelopesLoading
    || app.value.envelopesLoadingMore
    || !app.value.hasMoreEnvelopes
  ) return;

  const request = envelopeRequest;
  const page = app.value.envelopePage + 1;
  patch({ envelopesLoadingMore: true });
  try {
    const next = app.value.unifiedInbox
      ? await api.listUnifiedInbox(page, 200, unreadOnly())
      : await api.listEnvelopes(folderId!, page, 200, unreadOnly());
    if (request !== envelopeRequest || (!app.value.unifiedInbox && app.value.selectedFolderId !== folderId)) {
      if (request === envelopeRequest) patch({ envelopesLoadingMore: false });
      return;
    }
    const known = new Set(app.value.envelopes.map((envelope) => envelope.id));
    patch({
      envelopes: [...app.value.envelopes, ...next.filter((envelope) => !known.has(envelope.id))],
      envelopesLoadingMore: false,
      envelopePage: page,
      hasMoreEnvelopes: next.length === 200,
    });
  } catch (error) {
    if (request !== envelopeRequest || app.value.selectedFolderId !== folderId) {
      if (request === envelopeRequest) patch({ envelopesLoadingMore: false });
      return;
    }
    patch({ envelopesLoadingMore: false, lastError: String(error) });
  }
}

export async function selectEnvelope(envelope: Envelope, options?: SelectOptions) {
  const sources = envelopeSources(envelope);
  const primary = sources.find((source) =>
    source.mailboxId === envelope.mailboxId && source.serverUid === envelope.serverUid,
  ) ?? sources[0];
  if (!primary) return;
  // Selecting the row that is already open (or still loading) is a no-op:
  // rapid j/k or repeated clicks must not refetch the same body.
  if (
    !options?.reload
    && app.value.selectedEnvelope?.id === envelope.id
    && (app.value.message?.envelope.id === envelope.id
      || (loadingEnvelopeId === envelope.id && loadingRequest === messageRequest))
  ) return;
  perfMark("origami:select:start");
  const request = ++messageRequest;
  loadingEnvelopeId = envelope.id;
  loadingRequest = request;
  prefetcher.cancel();
  if (markReadTimer !== null) {
    clearTimeout(markReadTimer);
    markReadTimer = null;
  }
  patch({ selectedEnvelope: envelope, messageLoading: true, activeComposerId: null });
  perfMark("origami:select:patched");
  // Keep the previous body visible for a short grace period while the new
  // one loads; the skeleton only appears if the load outlives the grace.
  if (app.value.message && app.value.message.envelope.id !== envelope.id) {
    if (staleMessageTimer !== null) clearTimeout(staleMessageTimer);
    staleMessageTimer = setTimeout(() => {
      staleMessageTimer = null;
      if (request === messageRequest) patch({ message: null });
    }, MESSAGE_STALE_GRACE_MS);
  }
  try {
    const orderedSources = [primary, ...sources.filter((item) => item !== primary)];
    // One hop: Rust resolves every physical source in order (DisplayLru ->
    // SQLite -> network) and returns the first hit.
    const message = await api.getMessageAny(orderedSources);
    if (!message) throw new Error("message not found");
    if (
      request !== messageRequest
      || app.value.selectedEnvelope?.id !== envelope.id
    ) return;
    const loadedSource = orderedSources.find(
      (source) =>
        source.mailboxId === message.envelope.mailboxId
        && source.serverUid === message.envelope.serverUid,
    ) ?? primary;
    const attachmentState = message.attachments.length > 0;
    const messageWithAttachmentState = {
      ...message,
      envelope: {
        ...message.envelope,
        ...envelope,
        mailboxId: loadedSource.mailboxId,
        serverUid: loadedSource.serverUid,
        sources,
        hasAttachment: attachmentState,
      },
    };
    if (staleMessageTimer !== null) {
      clearTimeout(staleMessageTimer);
      staleMessageTimer = null;
    }
    patch({ message: messageWithAttachmentState, messageLoading: false });
    // Only the opened row's attachment flag can change; patching it in place
    // keeps every other row and the list identity stable.
    patchEnvelope(envelope.id, { hasAttachment: attachmentState });
    perfMark("origami:message:patched");
    perfMeasure("origami:select->message", "origami:select:start");
    prefetcher.focusMove(envelope);
    afterPaint(() => { void loadThreadMembers(envelope); });
    // First-open marks as read per the configured delay: optimistic local
    // flip + command. Delayed flips fire only if the same message is still
    // selected when the timer lands.
    const delay = app.value.markReadDelay;
    if (delay !== -1 && !messageWithAttachmentState.envelope.flags.includes("Seen")) {
      const markSeen = async () => {
        if (request !== messageRequest || app.value.selectedEnvelope?.id !== envelope.id) return;
        const next: Flag[] = Array.from(new Set([...messageWithAttachmentState.envelope.flags, "Seen"]));
        patchEnvelope(envelope.id, { flags: next });
        // The opened row stays in an unread-only list because it is selected,
        // but rows marked read by an earlier open must still drop out.
        if (app.value.unreadOnly) {
          const retained = retainForUnreadFilter(app.value.envelopes);
          if (retained.length !== app.value.envelopes.length) patch({ envelopes: retained });
        }
        const selectedNext =
          app.value.envelopes.find((item) => item.id === envelope.id) ?? app.value.selectedEnvelope;
        patch({
          // Keep the selection state in sync with the page patch — a stale
          // unseen copy would otherwise win later merges (see known-drift).
          selectedEnvelope: selectedNext,
          message: {
            ...messageWithAttachmentState,
            envelope: { ...messageWithAttachmentState.envelope, flags: next },
          },
        });
        try {
          await Promise.all(
            sources.map((source) => api.storeFlags(source.mailboxId, source.serverUid, next)),
          );
          refreshFoldersSoon();
        } catch (e) {
          patch({ lastError: String(e) });
        }
      };
      if (delay > 0) {
        if (markReadTimer !== null) clearTimeout(markReadTimer);
        markReadTimer = setTimeout(() => {
          markReadTimer = null;
          void markSeen();
        }, delay * 1000);
      } else {
        afterPaint(() => { void markSeen(); });
      }
    }
  } catch (e) {
    if (request !== messageRequest) return;
    if (staleMessageTimer !== null) {
      clearTimeout(staleMessageTimer);
      staleMessageTimer = null;
    }
    patch({ messageLoading: false, lastError: String(e) });
    if (app.value.message?.envelope.id !== envelope.id) patch({ message: null });
  } finally {
    // Only the latest request owns the in-flight marker; a superseded
    // request must not clear the newer one.
    if (request === messageRequest) loadingEnvelopeId = null;
  }
}


let threadRequest = 0;

/** Cross-folder conversation members for the selected thread. */
export async function loadThreadMembers(envelope: Envelope) {
  const request = ++threadRequest;
  if (!envelope.threadId) {
    patch({ threadCrossFolder: [] });
    return;
  }
  try {
    const members = await api.threadEnvelopes(envelope.mailboxId, envelope.threadId);
    if (request !== threadRequest || app.value.selectedEnvelope?.id !== envelope.id) return;
    patch({ threadCrossFolder: members });
  } catch {
    if (request === threadRequest) patch({ threadCrossFolder: [] });
  }
}

export async function searchMessages(query: string) {
  const normalized = query.trim();
  prefetcher.cancel();
  patch({
    searchQuery: query,
    selectedMessageIds: [],
    selectionAnchorId: null,
    selectingAll: false,
    activeComposerId: null,
  });
  if (!normalized) {
    patch({ searchTotal: null });
    if (app.value.unifiedInbox) await loadUnifiedInbox();
    else if (app.value.selectedFolderId) await loadEnvelopes(app.value.selectedFolderId);
    return;
  }

  const request = ++envelopeRequest;
  patch({
    searching: true,
    envelopesLoading: true,
    envelopesLoadingMore: false,
    selectedEnvelope: null,
    message: null,
  });
  try {
    const token = withUnreadToken(query, unreadOnly());
    const [envelopes, total] = await Promise.all([
      api.searchPage(token, 1, 200),
      api.searchCount(token).catch(() => null),
    ]);
    if (request !== envelopeRequest || app.value.searchQuery.trim() !== normalized) return;
    patch({
      envelopes,
      searchTotal: total,
      searching: false,
      envelopesLoading: false,
      envelopePage: 1,
      hasMoreEnvelopes: envelopes.length === 200,
    });
  } catch (error) {
    if (request !== envelopeRequest) return;
    patch({ searching: false, envelopesLoading: false, lastError: String(error) });
  }
}

export async function setUnreadOnly(unreadOnly: boolean) {
  if (app.value.unreadOnly === unreadOnly) return;
  snapshotFolderView();
  patch({ unreadOnly });
  savePreferences();
  const query = app.value.searchQuery.trim();
  if (query) await searchMessages(app.value.searchQuery);
  else if (app.value.unifiedInbox) await loadUnifiedInbox();
  else if (app.value.selectedFolderId) await loadEnvelopes(app.value.selectedFolderId);
}

function retainForUnreadFilter(envelopes: Envelope[]): Envelope[] {
  return retainUnreadRows(
    envelopes,
    app.value.unreadOnly,
    unreadKeepIds(app.value.selectedEnvelope, app.value.selectedMessageIds),
  );
}

export async function saveCurrentSearch(name: string) {
  const query = app.value.searchQuery.trim();
  if (!name.trim() || !query) return;
  try {
    const saved = await api.saveSearch(name, query);
    patch({ savedSearches: [...app.value.savedSearches, saved] });
  } catch (error) {
    patch({ lastError: String(error) });
  }
}

export async function removeSavedSearch(id: string) {
  try {
    await api.deleteSavedSearch(id);
    patch({ savedSearches: app.value.savedSearches.filter((saved) => saved.id !== id) });
  } catch (error) {
    patch({ lastError: String(error) });
  }
}

export function selectEnvelopeExclusive(envelope: Envelope, options?: SelectOptions) {
  // Opening a message is not a bulk selection: the action bar belongs to the
  // checkboxes, while the anchor keeps shift-click ranges starting here.
  patch({ selectionAnchorId: envelope.id });
  return selectEnvelope(envelope, options);
}

function envelopeSources(envelope: Envelope): EnvelopeSource[] {
  const sources = envelope.sources?.length
    ? envelope.sources
    : envelope.mailboxId && envelope.serverUid != null
      ? [{ mailboxId: envelope.mailboxId, serverUid: envelope.serverUid }]
      : [];
  const unique = new Map<string, EnvelopeSource>();
  for (const source of sources) {
    unique.set(`${source.mailboxId}:${source.serverUid}`, source);
  }
  return [...unique.values()];
}

function folderForSource(sourceId: string): Mailbox | undefined {
  return app.value.folders.find(
    (folder) => folder.id === sourceId || folder.sourceIds.includes(sourceId),
  );
}

export function toggleEnvelopeSelection(envelope: Envelope, extendRange = false) {
  const selected = new Set(app.value.selectedMessageIds);
  if (extendRange && app.value.selectionAnchorId) {
    const start = app.value.envelopes.findIndex((item) => item.id === app.value.selectionAnchorId);
    const end = app.value.envelopes.findIndex((item) => item.id === envelope.id);
    if (start >= 0 && end >= 0) {
      const [from, to] = start < end ? [start, end] : [end, start];
      for (const item of app.value.envelopes.slice(from, to + 1)) selected.add(item.id);
    }
  } else if (selected.has(envelope.id)) {
    selected.delete(envelope.id);
  } else {
    selected.add(envelope.id);
  }
  patch({
    selectedMessageIds: [...selected],
    selectionAnchorId: extendRange ? app.value.selectionAnchorId : envelope.id,
  });
}

export function clearMessageSelection() {
  patch({ selectedMessageIds: [], selectionAnchorId: null });
}

export function clearMessageView() {
  messageRequest += 1;
  if (staleMessageTimer !== null) {
    clearTimeout(staleMessageTimer);
    staleMessageTimer = null;
  }
  patch({ selectedEnvelope: null, message: null, messageLoading: false });
}

export function selectAllLoadedMessages() {
  patch({
    selectedMessageIds: app.value.envelopes.map((envelope) => envelope.id),
    selectionAnchorId: app.value.envelopes[0]?.id ?? null,
  });
}

/// Load every locally available page before selecting, so Ctrl/Cmd+A and the
/// bulk toolbar do not silently exclude messages beyond the current viewport.
export async function selectAllMessages() {
  if (app.value.selectingAll) return;
  const context = {
    folderId: app.value.selectedFolderId,
    unifiedInbox: app.value.unifiedInbox,
    query: app.value.searchQuery,
  };
  const sameContext = () => app.value.selectedFolderId === context.folderId
    && app.value.unifiedInbox === context.unifiedInbox
    && app.value.searchQuery === context.query;

  patch({ selectingAll: true });
  try {
    while (sameContext() && app.value.hasMoreEnvelopes) {
      const beforePage = app.value.envelopePage;
      const beforeCount = app.value.envelopes.length;
      await loadMoreEnvelopes();
      if (
        !sameContext()
        || (app.value.envelopePage === beforePage
          && app.value.envelopes.length === beforeCount
          && app.value.hasMoreEnvelopes)
      ) break;
    }
    if (sameContext()) selectAllLoadedMessages();
  } finally {
    if (sameContext()) patch({ selectingAll: false });
  }
}

async function applyFlag(targets: Envelope[], flag: Flag, enabled: boolean) {
  if (flag === "Seen" && !enabled && markReadTimer !== null) {
    clearTimeout(markReadTimer);
    markReadTimer = null;
  }
  if (targets.length === 0) return;
  const affected = new Set(targets.map((envelope) => envelope.id));
  const nextFlags = (envelope: Envelope): Flag[] => enabled
    ? Array.from(new Set([...envelope.flags, flag]))
    : envelope.flags.filter((item) => item !== flag);
  const updatesByFolder = new Map<string, { serverUid: number; flags: Flag[] }[]>();
  for (const envelope of targets) {
    for (const source of envelopeSources(envelope)) {
      const updates = updatesByFolder.get(source.mailboxId) ?? [];
      updates.push({ serverUid: source.serverUid, flags: nextFlags(envelope) });
      updatesByFolder.set(source.mailboxId, updates);
    }
  }
  const beforeCount = app.value.envelopes.length;
  const envelopes = retainForUnreadFilter(app.value.envelopes.map((envelope) =>
    affected.has(envelope.id) ? { ...envelope, flags: nextFlags(envelope) } : envelope
  ));
  const message = app.value.message && affected.has(app.value.message.envelope.id)
    ? {
        ...app.value.message,
        envelope: {
          ...app.value.message.envelope,
          flags: nextFlags(app.value.message.envelope),
        },
      }
    : app.value.message;
  // Flag edits do not change thread keys or membership unless the unread-only
  // filter drops rows; only then must thread counts be recomputed.
  patch({ envelopes, message }, { keepThreadCounts: envelopes.length === beforeCount });

  try {
    await Promise.all(
      [...updatesByFolder].map(([folderId, folderUpdates]) =>
        api.storeFlagsBatch(folderId, flag, enabled, folderUpdates),
      ),
    );
    await refreshAfterMessageAction();
  } catch (error) {
    patch({ lastError: String(error) });
    if (app.value.searchQuery.trim()) {
      await searchMessages(app.value.searchQuery);
    } else if (app.value.selectedFolderId) {
      await loadEnvelopes(app.value.selectedFolderId);
    }
  }
}

export async function setSelectedFlag(flag: Flag, enabled: boolean) {
  return applyFlag(selectedTargets(), flag, enabled);
}

/** Header actions act on the open message even when other rows are checked. */
export async function setEnvelopeFlag(envelope: Envelope, flag: Flag, enabled: boolean) {
  return applyFlag([envelope], flag, enabled);
}

/** Mark every message in a folder read, optimistically clearing its badges. */
export async function markFolderAsRead(folder: Mailbox) {
  const sourceIds = new Set([folder.id, ...folder.sourceIds]);
  const beforeCount = app.value.envelopes.length;
  const envelopes = retainForUnreadFilter(app.value.envelopes.map((envelope): Envelope =>
    envelopeSources(envelope).some((source) => sourceIds.has(source.mailboxId))
      && !envelope.flags.includes("Seen")
      ? { ...envelope, flags: [...envelope.flags, "Seen"] }
      : envelope
  ));
  const message: MessageDto | null = app.value.message
    && envelopeSources(app.value.message.envelope)
      .some((source) => sourceIds.has(source.mailboxId))
    && !app.value.message.envelope.flags.includes("Seen")
    ? {
        ...app.value.message,
        envelope: {
          ...app.value.message.envelope,
          flags: [...app.value.message.envelope.flags, "Seen"],
        },
      }
    : app.value.message;
  patch({
    folders: app.value.folders.map((item) =>
      (item.id === folder.id || item.sourceIds.some((id) => sourceIds.has(id)))
        && item.unread > 0
        ? { ...item, unread: 0 }
        : item
    ),
    envelopes,
    message,
  }, { keepThreadCounts: envelopes.length === beforeCount });

  let marked: number | null = null;
  try {
    marked = await api.markFolderRead(folder.id);
  } catch (error) {
    patch({ lastError: String(error) });
    try {
      patch({ folders: await api.listFolders() });
    } catch {
      // The next folder refresh reconciles the optimistic counts.
    }
    try {
      if (app.value.searchQuery.trim()) {
        await searchMessages(app.value.searchQuery);
      } else if (app.value.unifiedInbox) {
        await loadUnifiedInbox();
      } else if (app.value.selectedFolderId === folder.id) {
        await loadEnvelopes(folder.id);
      }
    } catch {
      // The next sync-driven reload reconciles the optimistic flags.
    }
    return;
  }

  if (typeof marked === "number" && marked > 0) {
    patch({ lastNotice: `Marked ${marked} message${marked === 1 ? "" : "s"} as read` });
  }
  try {
    patch({ folders: await api.listFolders() });
  } catch {
    // The optimistic counts remain until the next folder refresh.
  }
}

export async function setSelectedKeyword(rawKeyword: string, enabled: boolean) {
  // Removing an existing server/legacy tag must target the exact stored
  // keyword even if it predates the stricter atom validation.
  const keyword = enabled ? normalizeKeyword(rawKeyword) : rawKeyword.trim();
  if (!keyword) return;
  if (enabled && !isValidImapKeyword(keyword)) {
    patch({
      lastError:
        "Tag names may only use ASCII letters, numbers, and punctuation without spaces, parentheses, %, *, ], quotes, or backslashes.",
    });
    return;
  }
  const selected = new Set(app.value.selectedMessageIds);
  if (selected.size === 0) return;
  const targets = selectedTargets();
  const nextKeywords = (envelope: Envelope): string[] => enabled
    ? Array.from(new Set([...envelope.keywords, keyword]))
    : envelope.keywords.filter((item) => item !== keyword);
  const envelopes = app.value.envelopes.map((envelope) =>
    selected.has(envelope.id) ? { ...envelope, keywords: nextKeywords(envelope) } : envelope
  );
  const message = app.value.message && selected.has(app.value.message.envelope.id)
    ? {
        ...app.value.message,
        envelope: {
          ...app.value.message.envelope,
          keywords: nextKeywords(app.value.message.envelope),
        },
      }
    : app.value.message;
  // Tag edits only change keywords; membership and thread keys are unchanged.
  patch({ envelopes, message }, { keepThreadCounts: true });

  const byFolder = new Map<string, {
    serverUid: number;
    flags: Flag[];
    keywords: string[];
  }[]>();
  for (const target of targets) {
    for (const source of envelopeSources(target)) {
      const updates = byFolder.get(source.mailboxId) ?? [];
      updates.push({
        serverUid: source.serverUid,
        flags: target.flags,
        keywords: nextKeywords(target),
      });
      byFolder.set(source.mailboxId, updates);
    }
  }
  try {
    await Promise.all(
      [...byFolder].map(([folderId, updates]) => api.storeKeywordsBatch(folderId, updates)),
    );
    await refreshAfterMessageAction();
    await refreshKeywords();
  } catch (error) {
    patch({ lastError: String(error) });
    if (app.value.searchQuery.trim()) await searchMessages(app.value.searchQuery);
    else if (app.value.selectedFolderId) await loadEnvelopes(app.value.selectedFolderId);
  }
}

function removeSelectedLocally(targets: Envelope[]) {
  const removed = new Set(targets.map((target) => target.id));
  const folderChanges = new Map<string, { total: number; unread: number }>();
  for (const target of targets) {
    const displayedFolderIds = new Set<string>();
    for (const source of envelopeSources(target)) {
      const displayedFolderId = folderForSource(source.mailboxId)?.id ?? source.mailboxId;
      displayedFolderIds.add(displayedFolderId);
    }
    for (const displayedFolderId of displayedFolderIds) {
      const change = folderChanges.get(displayedFolderId) ?? { total: 0, unread: 0 };
      change.total -= 1;
      if (!target.flags.includes("Seen")) change.unread -= 1;
      folderChanges.set(displayedFolderId, change);
    }
  }
  patch({
    envelopes: app.value.envelopes.filter((envelope) => !removed.has(envelope.id)),
    folders: app.value.folders.map((folder) => {
      const change = folderChanges.get(folder.id);
      return change ? {
        ...folder,
        total: Math.max(0, folder.total + change.total),
        unread: Math.max(0, folder.unread + change.unread),
      } : folder;
    }),
    selectedMessageIds: [],
    selectionAnchorId: null,
    selectedEnvelope: app.value.selectedEnvelope && removed.has(app.value.selectedEnvelope.id)
      ? null : app.value.selectedEnvelope,
    message: app.value.message && removed.has(app.value.message.envelope.id)
      ? null : app.value.message,
  });
}

function nextAfterRemoval(envelopes: Envelope[], removed: Set<string>): Envelope | null {
  const first = envelopes.findIndex((envelope) => removed.has(envelope.id));
  if (first < 0) return envelopes.find((envelope) => !removed.has(envelope.id)) ?? null;
  for (let i = first; i < envelopes.length; i++) {
    if (!removed.has(envelopes[i]!.id)) return envelopes[i]!;
  }
  for (let i = first - 1; i >= 0; i--) {
    if (!removed.has(envelopes[i]!.id)) return envelopes[i]!;
  }
  return null;
}

function scheduleMessageAction(
  message: string,
  targets: Envelope[],
  execute: () => Promise<void>,
  options: { refill?: boolean } = {},
) {
  if (pendingUndo) {
    clearTimeout(pendingUndo.timer);
    void pendingUndo.execute();
    pendingUndo = null;
  }
  const snapshot = {
    folderId: app.value.selectedFolderId,
    searchQuery: app.value.searchQuery,
    envelopes: app.value.envelopes,
    folders: app.value.folders,
    selectedMessageIds: app.value.selectedMessageIds,
    selectionAnchorId: app.value.selectionAnchorId,
    selectedEnvelope: app.value.selectedEnvelope,
    currentMessage: app.value.message,
  };
  const token = ++undoToken;
  const restore = () => {
    if (
      app.value.selectedFolderId === snapshot.folderId
      && app.value.searchQuery === snapshot.searchQuery
    ) {
      patch({
        envelopes: snapshot.envelopes,
        folders: snapshot.folders,
        selectedMessageIds: snapshot.selectedMessageIds,
        selectionAnchorId: snapshot.selectionAnchorId,
        selectedEnvelope: snapshot.selectedEnvelope,
        message: snapshot.currentMessage,
      });
    }
  };
  const run = async () => {
    if (pendingUndo?.token === token) pendingUndo = null;
    if (app.value.undoAction?.token === token) patch({ undoAction: null });
    await execute();
  };
  const removed = new Set(targets.map((target) => target.id));
  const open = app.value.selectedEnvelope;
  const next = open != null && !removed.has(open.id)
    ? open
    : nextAfterRemoval(app.value.envelopes, removed);
  removeSelectedLocally(targets);
  if (next && app.value.envelopes.some((envelope) => envelope.id === next.id)) {
    void selectEnvelopeExclusive(next);
  } else if (options.refill !== false
    && app.value.envelopes.length === 0
    && app.value.hasMoreEnvelopes) {
    const request = envelopeRequest;
    void loadMoreEnvelopes().then(() => {
      if (request !== envelopeRequest) return;
      if (app.value.selectedMessageIds.length > 0 || app.value.selectedEnvelope !== null) return;
      const first = app.value.envelopes[0];
      if (first) void selectEnvelopeExclusive(first);
    });
  }
  const timer = setTimeout(() => void run(), 6000);
  pendingUndo = { token, timer, restore, execute: run };
  patch({ undoAction: { message, token } });
}

export function undoLastMessageAction() {
  if (!pendingUndo) return;
  clearTimeout(pendingUndo.timer);
  envelopeRequest += 1;
  pendingUndo.restore();
  pendingUndo = null;
  patch({ undoAction: null, envelopesLoadingMore: false });
}

function selectedTargets(): Envelope[] {
  const selected = new Set(app.value.selectedMessageIds);
  if (selected.size === 0) {
    const open = app.value.selectedEnvelope;
    return open && envelopeSources(open).length > 0 ? [open] : [];
  }
  return app.value.envelopes.filter(
    (envelope) => selected.has(envelope.id) && envelopeSources(envelope).length > 0,
  );
}

async function refreshAfterMessageAction() {
  try {
    patch({ folders: await api.listFolders() });
  } catch {
    // The local optimistic state remains authoritative until next sync.
  }
}

/** Reload folders and the current view after a rule pass mutated rows. */
export async function refreshAfterRules() {
  try {
    patch({ folders: await api.listFolders() });
  } catch {
    // The next sync reconciles folder counts.
  }
  if (app.value.searchQuery.trim()) {
    await searchMessages(app.value.searchQuery);
  } else if (app.value.unifiedInbox) {
    await loadUnifiedInbox();
  } else if (app.value.selectedFolderId) {
    await loadEnvelopes(app.value.selectedFolderId);
  }
}

export async function moveSelectedToFolder(destinationFolderId: string) {
  if (!destinationFolderId) return;
  const targets = selectedTargets();
  if (targets.length === 0) return;
  const destination = app.value.folders.find((folder) => folder.id === destinationFolderId);
  if (!destination) return;

  const destinationSources = new Set([destination.id, ...destination.sourceIds]);
  const byFolder = new Map<string, Set<number>>();
  for (const target of targets) {
    for (const source of envelopeSources(target)) {
      if (destinationSources.has(source.mailboxId)) continue;
      const sourceFolder = folderForSource(source.mailboxId);
      if (!sourceFolder || sourceFolder.accountId !== destination.accountId) {
        patch({ lastError: "Messages cannot be moved between accounts" });
        return;
      }
      const group = byFolder.get(source.mailboxId) ?? new Set<number>();
      group.add(source.serverUid);
      byFolder.set(source.mailboxId, group);
    }
  }
  if (byFolder.size === 0) return;

  scheduleMessageAction(`Moved ${targets.length} message${targets.length === 1 ? "" : "s"}`, targets, async () => {
    try {
      await Promise.all([...byFolder].map(([folderId, serverUids]) =>
        api.moveMessages(folderId, destinationFolderId, [...serverUids])
      ));
      await refreshAfterMessageAction();
    } catch (error) {
      patch({ lastError: String(error) });
      if (app.value.searchQuery.trim()) await searchMessages(app.value.searchQuery);
      else if (app.value.selectedFolderId) await loadEnvelopes(app.value.selectedFolderId);
    }
  });
}

type MoveRole = Extract<MailboxRole, "Archive" | "Trash" | "Junk" | "Inbox">;

/** Keywords that follow a role change so other clients agree on the state. */
function roleKeywords(role: MoveRole): { add: string; remove: string[] } | null {
  if (role === "Junk") return { add: "$Junk", remove: ["$NotJunk"] };
  if (role === "Inbox") return { add: "$NotJunk", remove: ["$Junk"] };
  return null;
}

async function moveTargetsToRole(targets: Envelope[], role: MoveRole) {
  if (targets.length === 0) return;
  const byFolder = new Map<string, Set<number>>();
  const keywordUpdates = new Map<
    string,
    { serverUid: number; flags: Flag[]; keywords: string[] }[]
  >();
  const marks = roleKeywords(role);
  for (const target of targets) {
    let keywords: string[] | null = null;
    if (marks) {
      const kept = target.keywords.filter(
        (keyword) => !marks.remove.some((remove) => remove.toLowerCase() === keyword.toLowerCase()),
      );
      const hasMark = kept.some((keyword) => keyword.toLowerCase() === marks.add.toLowerCase());
      keywords = hasMark ? kept : [...kept, marks.add];
    }
    for (const source of envelopeSources(target)) {
      const group = byFolder.get(source.mailboxId) ?? new Set<number>();
      group.add(source.serverUid);
      byFolder.set(source.mailboxId, group);
      if (keywords) {
        const updates = keywordUpdates.get(source.mailboxId) ?? [];
        updates.push({
          serverUid: source.serverUid,
          flags: [...target.flags],
          keywords: [...keywords],
        });
        keywordUpdates.set(source.mailboxId, updates);
      }
    }
  }
  const moves: { sourceId: string; destinationId: string; serverUids: number[] }[] = [];
  for (const [sourceId, serverUids] of byFolder) {
    const source = folderForSource(sourceId);
    const destination = app.value.folders.find(
      (folder) => folder.accountId === source?.accountId && folder.role === role,
    );
    if (!destination) {
      patch({ lastError: `${role} folder not found for ${source?.name ?? "this account"}` });
      return;
    }
    if (destination.id !== sourceId && !destination.sourceIds.includes(sourceId)) {
      moves.push({ sourceId, destinationId: destination.id, serverUids: [...serverUids] });
    }
  }
  if (moves.length === 0) return;

  scheduleMessageAction(`${role} ${targets.length} message${targets.length === 1 ? "" : "s"}`, targets, async () => {
    // Keywords are set before the MOVE so the copy carries them.
    try {
      await Promise.all([...keywordUpdates].map(([folderId, updates]) =>
        api.storeKeywordsBatch(folderId, updates)
      ));
    } catch (error) {
      patch({ lastError: String(error) });
    }
    try {
      await Promise.all(moves.map((move) => api.moveMessages(
        move.sourceId,
        move.destinationId,
        move.serverUids,
      )));
      await refreshAfterMessageAction();
    } catch (error) {
      patch({ lastError: String(error) });
      if (app.value.searchQuery.trim()) await searchMessages(app.value.searchQuery);
      else if (app.value.selectedFolderId) await loadEnvelopes(app.value.selectedFolderId);
    }
  });
}

export async function moveSelectedToRole(role: MoveRole) {
  return moveTargetsToRole(selectedTargets(), role);
}

/** Header actions act on the open message even when other rows are checked. */
export async function moveEnvelopeToRole(envelope: Envelope, role: MoveRole) {
  return moveTargetsToRole([envelope], role);
}

/** Empty the selected Trash folder behind the same undo window as triage. */
export function emptyTrash() {
  const folderId = app.value.selectedFolderId;
  const folder = app.value.folders.find((item) => item.id === folderId);
  if (!folder || folder.role !== "Trash") return;
  const targets = [...app.value.envelopes];
  scheduleMessageAction("Emptied Trash", targets, async () => {
    try {
      await api.emptyTrash(folder.id);
      await loadEnvelopes(folder.id);
      await refreshAfterMessageAction();
    } catch (error) {
      patch({ lastError: String(error) });
      await loadEnvelopes(folder.id);
      await refreshAfterMessageAction();
    }
  }, { refill: false });
}

async function deleteTargetsPermanently(targets: Envelope[]) {
  if (targets.length === 0) return;
  const byFolder = new Map<string, Set<number>>();
  for (const target of targets) {
    for (const source of envelopeSources(target)) {
      const group = byFolder.get(source.mailboxId) ?? new Set<number>();
      group.add(source.serverUid);
      byFolder.set(source.mailboxId, group);
    }
  }

  scheduleMessageAction(`Deleted ${targets.length} message${targets.length === 1 ? "" : "s"}`, targets, async () => {
    try {
      await Promise.all([...byFolder].map(([folderId, serverUids]) =>
        api.deleteMessages(folderId, [...serverUids])
      ));
      await refreshAfterMessageAction();
    } catch (error) {
      patch({ lastError: String(error) });
      if (app.value.searchQuery.trim()) await searchMessages(app.value.searchQuery);
      else if (app.value.selectedFolderId) await loadEnvelopes(app.value.selectedFolderId);
    }
  });
}

export async function deleteSelectedPermanently() {
  return deleteTargetsPermanently(selectedTargets());
}

/** Header actions act on the open message even when other rows are checked. */
export async function deleteEnvelopePermanently(envelope: Envelope) {
  return deleteTargetsPermanently([envelope]);
}

function blankDraft(): ComposerSession["draft"] {
  return {
    to: "",
    cc: "",
    bcc: "",
    subject: "",
    html: "<p></p>",
    composeMode: "rich",
  };
}

function blankThreading(): ComposerSession["threading"] {
  return { inReplyTo: null, references: [] };
}

function newComposerId(): string {
  const uuid = globalThis.crypto?.randomUUID;
  if (typeof uuid === "function") return uuid.call(globalThis.crypto);
  return `composer-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

/** Proton-style cap: at most 3 compose windows visible at once. */
export const COMPOSER_WINDOW_LIMIT = 3;

export function composerVisibleWindows(): ComposerSession[] {
  return app.value.composerSessions
    .filter((session) => composerIsVisibleWindow(session))
    .slice(-COMPOSER_WINDOW_LIMIT);
}

function bodyTextWithoutSignature(html: string): string {
  return html
    .replace(/<p><\/p><p>-- <\/p><p>[\s\S]*<\/p>$/, "")
    .replace(/<[^>]*>/g, "")
    .replaceAll("&nbsp;", " ")
    .trim();
}

/**
 * Pristine = the user has typed nothing yet (a signature-only body counts
 * as untouched). Pristine drafts are never persisted or synced, matching
 * Proton: no draft exists until something is typed.
 */
export function draftIsPristine(session: ComposerSession): boolean {
  const hasRecipients = [session.draft.to, session.draft.cc, session.draft.bcc]
    .some((value) => value.trim() !== "");
  return !hasRecipients
    && session.draft.subject.trim() === ""
    && bodyTextWithoutSignature(session.draft.html) === ""
    && session.attachments.length === 0
    && !session.threading.inReplyTo
    && session.threading.references.length === 0;
}

export function composerHasPersisted(session: ComposerSession): boolean {
  return session.saveState !== "idle"
    || session.syncState !== "local"
    || session.lastSavedAt !== null
    || session.lastSyncedHash !== null;
}

/** A session with nothing worth keeping is never persisted or synced. */
export function composerIsBlank(session: ComposerSession): boolean {
  const hasRecipients = [session.draft.to, session.draft.cc, session.draft.bcc]
    .some((value) => value.trim() !== "");
  const hasSubject = session.draft.subject.trim() !== "";
  const hasBody = session.draft.html
    .replace(/<[^>]*>/g, "")
    .replaceAll("&nbsp;", " ")
    .trim() !== "";
  return !hasRecipients && !hasSubject && !hasBody && session.attachments.length === 0;
}

function composerSnapshot(session: ComposerSession): SavedComposerDraft {
  return {
    accountId: session.accountId,
    draft: {
      to: session.draft.to,
      cc: session.draft.cc,
      bcc: session.draft.bcc,
      subject: session.draft.subject,
      html: session.draft.html,
      composeMode: session.draft.composeMode,
    },
    attachments: session.attachments.map(({ name, mime, size, dataBase64 }) => ({
      name,
      mime,
      size,
      dataBase64,
    })),
    threading: {
      inReplyTo: session.threading.inReplyTo,
      references: [...session.threading.references],
      ...(session.threading.answered?.length
        ? { answered: session.threading.answered }
        : {}),
      ...(session.threading.forwarded?.length
        ? { forwarded: session.threading.forwarded }
        : {}),
    },
  };
}

/**
 * Equality digest for the payload a remote draft sync would upload. Hashing
 * field by field avoids JSON-stringifying (and retaining) a second copy of
 * every attachment's base64, which for a large attachment is a multi-megabyte
 * transient allocation on every debounced sync check.
 *
 * Attachment bodies are sampled by length plus a prefix/suffix rather than
 * walked end to end: they are immutable once added, and a multi-megabyte
 * char-by-char JS loop would jank the UI thread at every sync check.
 */
function composerPayloadHash(session: ComposerSession): string {
  const snapshot = composerSnapshot(session);
  let low = 0x811c9dc5;
  let high = 0xc2b2ae35;
  const mix = (value: string) => {
    for (let index = 0; index < value.length; index += 1) {
      const code = value.charCodeAt(index);
      low = Math.imul(low ^ code, 0x01000193);
      high = Math.imul(high ^ code, 0x85ebca6b);
    }
    // Field separator, so concatenated fields cannot alias each other.
    low = Math.imul(low ^ 0x1f, 0x01000193);
    high = Math.imul(high ^ 0x1f, 0x85ebca6b);
  };
  mix(snapshot.accountId ?? "");
  mix(snapshot.draft.to);
  mix(snapshot.draft.cc);
  mix(snapshot.draft.bcc);
  mix(snapshot.draft.subject);
  mix(snapshot.draft.html);
  mix(snapshot.draft.composeMode ?? "rich");
  mix(snapshot.threading?.inReplyTo ?? "");
  for (const reference of snapshot.threading?.references ?? []) mix(reference);
  for (const attachment of snapshot.attachments) {
    mix(attachment.name);
    mix(attachment.mime);
    mix(String(attachment.size));
    const data = attachment.dataBase64;
    mix(String(data.length));
    mix(data.slice(0, 64));
    mix(data.slice(-64));
  }
  return `${low >>> 0}-${high >>> 0}`;
}

function findComposerSession(id: string): ComposerSession | null {
  return app.value.composerSessions.find((session) => session.id === id) ?? null;
}

function composerSessionFromSaved(
  id: string,
  saved: SavedComposerDraft,
  minimized = false,
): ComposerSession {
  return {
    id,
    accountId: saved.accountId ?? null,
    draft: { ...blankDraft(), ...(saved.draft ?? {}) },
    attachments: saved.attachments ?? [],
    threading: { ...blankThreading(), ...(saved.threading ?? {}) },
    saveState: "saved",
    syncState: "local",
    lastSavedAt: null,
    lastSyncedHash: null,
    minimized,
    expanded: false,
  };
}

function composerSessionFromLocalDraft(saved: Partial<ComposerSession["draft"]>): ComposerSession {
  return {
    id: newComposerId(),
    accountId: null,
    draft: { ...blankDraft(), ...saved },
    attachments: [],
    threading: blankThreading(),
    saveState: "idle",
    syncState: "local",
    lastSavedAt: null,
    lastSyncedHash: null,
    minimized: true,
    expanded: false,
  };
}

/** Reopen every stored draft as a minimized tab. Keeps dirty-worktree
 * semantics: nothing is deleted unless it is blank. */
export async function restoreComposerSessions(): Promise<void> {
  if (app.value.accounts.length === 0) return;
  let rows: StoredComposerDraft[] = [];
  try {
    rows = await api.listComposerDrafts();
  } catch {
    // Offline or backend unavailable: keep the drafts for the next launch.
    return;
  }
  const sessions: ComposerSession[] = [];
  for (const row of [...rows].reverse()) {
    const session = composerSessionFromSaved(row.id, row.draft, true);
    if (composerIsBlank(session)) {
      api.deleteComposerDraft(row.id).catch(() => {});
      continue;
    }
    sessions.push(session);
  }
  const legacyRaw = localStorage.getItem("origami-composer-draft");
  if (legacyRaw !== null) {
    localStorage.removeItem("origami-composer-draft");
    try {
      const parsed = JSON.parse(legacyRaw) as Partial<ComposerSession["draft"]>;
      const legacy = composerSessionFromLocalDraft(parsed);
      if (!composerIsBlank(legacy)) sessions.push(legacy);
    } catch {
      // A corrupt legacy draft is dropped; the key is already gone.
    }
  }
  const existing = new Set(app.value.composerSessions.map((session) => session.id));
  patch({
    composerSessions: [
      ...app.value.composerSessions,
      ...sessions.filter((session) => !existing.has(session.id)),
    ],
  });
}

function accountIdForMailbox(mailboxId: string | null | undefined): string | null {
  if (!mailboxId) return null;
  return app.value.folders.find((item) => item.id === mailboxId)?.accountId ?? null;
}

export function openComposer(
  draft?: Partial<ComposerSession["draft"]>,
  threading?: Partial<ComposerSession["threading"]>,
  attachments: ComposerAttachment[] = [],
  accountDbId: string | null = null,
) {
  if (app.value.accounts.length === 0) {
    patch({ lastNotice: "Add an account before composing a message." });
    return;
  }
  if (composerVisibleWindows().length >= COMPOSER_WINDOW_LIMIT) {
    patch({ lastNotice: "You can have at most 3 compose windows open" });
    return;
  }
  const folder = app.value.folders.find((item) => item.id === app.value.selectedFolderId);
  const account = (accountDbId
    ? app.value.accounts.find((item) => item.dbId === accountDbId)
    : undefined)
    ?? app.value.accounts.find((item) => item.dbId === folder?.accountId)
    ?? app.value.accounts[0];
  const restored = { ...blankDraft(), ...(draft ?? {}) };
  const signature = account?.signature ?? null;
  if (signature && !restored.html.includes("-- ")) {
    restored.html += `<p></p><p>-- </p><p>${signature
      .split(/\r?\n/)
      .map((line) => htmlEscape(line) || "<br>")
      .join("<br>")}</p>`;
  }
  const session: ComposerSession = {
    id: newComposerId(),
    accountId: account?.id ?? null,
    draft: restored,
    attachments,
    threading: { ...blankThreading(), ...(threading ?? {}) },
    saveState: "idle",
    syncState: "local",
    lastSavedAt: null,
    lastSyncedHash: null,
    minimized: false,
    expanded: false,
  };
  patch({
    composerSessions: [...app.value.composerSessions, session],
    activeComposerId: session.id,
    discardConfirmId: null,
  });
  refreshCorrespondents();
}

export function activateComposer(id: string) {
  const session = findComposerSession(id);
  if (!session) return;
  session.minimized = false;
  // A session outside the 3-window render slice becomes most-recent so it
  // renders as a window again.
  const visible = composerVisibleWindows();
  if (!visible.some((item) => item.id === id)) {
    patch({
      composerSessions: [
        ...app.value.composerSessions.filter((item) => item.id !== id),
        session,
      ],
      activeComposerId: id,
      discardConfirmId: null,
    });
    return;
  }
  patch({ activeComposerId: id, discardConfirmId: null });
}

/** Expand or restore one session's window; other sessions keep their state. */
export function setComposerExpanded(id: string, expanded: boolean) {
  const session = findComposerSession(id);
  if (!session) return;
  session.expanded = expanded;
}

/** A session renders as a window unless its send is held or in flight. */
export function composerIsVisibleWindow(session: ComposerSession): boolean {
  return app.value.heldSends[session.id] === undefined
    && app.value.sendingComposerId !== session.id;
}

export function minimizeComposer(targetId?: string) {
  const id = targetId ?? app.value.activeComposerId;
  if (!id) return;
  const session = findComposerSession(id);
  if (!session) return;
  session.minimized = true;
  session.expanded = false;
  // Minimizing a background window never steals focus. Minimizing the
  // focused window moves focus to the most recent remaining open window
  // (last in the list), skipping held/in-flight sessions.
  if (app.value.activeComposerId === id) {
    let next: string | null = null;
    for (let index = app.value.composerSessions.length - 1; index >= 0; index -= 1) {
      const candidate = app.value.composerSessions[index];
      if (candidate.id === id || candidate.minimized || !composerIsVisibleWindow(candidate)) continue;
      next = candidate.id;
      break;
    }
    patch({ activeComposerId: next, discardConfirmId: null });
  }
  void (async () => {
    await flushComposerSave(id);
    scheduleComposerSync(id);
  })();
}

/** Remove a session and activate the nearest remaining tab. */
function removeComposerSession(id: string, index: number, activateNext = true) {
  clearHeldSend(id);
  const saveTimer = composerSaveTimers.get(id);
  if (saveTimer !== undefined) {
    clearTimeout(saveTimer);
    composerSaveTimers.delete(id);
  }
  const syncTimer = composerSyncTimers.get(id);
  if (syncTimer !== undefined) {
    clearTimeout(syncTimer);
    composerSyncTimers.delete(id);
  }
  const sessions = app.value.composerSessions.filter((session) => session.id !== id);
  const wasActive = app.value.activeComposerId === id;
  const next = wasActive && activateNext
    ? sessions[Math.min(index, sessions.length - 1)] ?? null
    : null;
  if (next) next.minimized = false;
  const active = wasActive ? next?.id ?? null : app.value.activeComposerId;
  patch({ composerSessions: sessions, activeComposerId: active, discardConfirmId: null });
}

export async function discardComposer(id: string) {
  const index = app.value.composerSessions.findIndex((session) => session.id === id);
  if (index === -1) return;
  const session = app.value.composerSessions[index];
  patch({ discardConfirmId: null });
  // Never persisted (nothing typed yet): there is no draft row to delete.
  if (!(draftIsPristine(session) && !composerHasPersisted(session))) {
    try {
      await api.deleteComposerDraft(id);
    } catch {
      patch({ lastNotice: "Draft removed locally; server copy may remain" });
    }
  }
  removeComposerSession(id, index);
}

/** Blank/pristine sessions close synchronously: they were never persisted. */
export function requestDiscardComposer(id: string) {
  const session = findComposerSession(id);
  if (!session) return;
  if (draftIsPristine(session) && !composerHasPersisted(session)) {
    const index = app.value.composerSessions.findIndex((item) => item.id === id);
    removeComposerSession(id, index);
    return;
  }
  if (composerIsBlank(session)) {
    const index = app.value.composerSessions.findIndex((item) => item.id === id);
    removeComposerSession(id, index);
    // A session can become blank after being saved (user cleared it), so an
    // existing row and its remote copy still need deleting.
    api.deleteComposerDraft(id).catch(() => {});
    return;
  }
  patch({ discardConfirmId: id });
}

export function cancelDiscardComposer() {
  patch({ discardConfirmId: null });
}

function htmlEscape(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

export async function openReplyComposer(mode: "reply" | "replyAll") {
  const message = app.value.message;
  if (!message) return;
  const accountEmails = new Set(app.value.accounts.map((account) => account.email.toLowerCase()));
  const sender = message.envelope.from[0]?.addr ?? "";
  const replyTarget = message.headers.replyTo[0]?.addr ?? sender;
  const recipients = mode === "replyAll"
    ? [replyTarget, ...message.envelope.to.map((address) => address.addr), ...message.headers.cc.map((address) => address.addr)]
        .filter((address, index, all) =>
          address && !accountEmails.has(address.toLowerCase()) && all.indexOf(address) === index
        )
    : [replyTarget].filter(Boolean);
  const subject = /^Re:/i.test(message.envelope.subject)
    ? message.envelope.subject
    : `Re: ${message.envelope.subject}`;
  const origin: ComposerOriginMessage[] = envelopeSources(message.envelope).map((source) => ({
    mailboxId: source.mailboxId,
    serverUid: source.serverUid,
    flags: [...message.envelope.flags],
    keywords: [...message.envelope.keywords],
  }));
  const folderId = message.envelope.mailboxId;
  const serverUid = message.envelope.serverUid;
  const fetchAttachment = (index: number) => {
    if (serverUid == null) return Promise.reject(new Error("message has no server copy"));
    return api.getAttachment(folderId, serverUid, index);
  };
  const quote = await buildReplyQuote(message, fetchAttachment);
  openComposer({
    to: recipients.join(", "),
    subject,
    html: quote.html,
  }, {
    inReplyTo: message.headers.messageId,
    references: [...message.headers.references, ...(message.headers.messageId ? [message.headers.messageId] : [])],
    answered: origin,
  }, [], accountIdForMailbox(message.envelope.mailboxId));
  if (quote.skipped > 0) {
    patch({
      lastNotice: `${quote.skipped} inline part${quote.skipped === 1 ? "" : "s"} could not be quoted`,
    });
  }
}

/**
 * Build a proper forward: original headers, sanitized HTML (with inline
 * images fetched and inlined), and copied attachments. Runs before the
 * composer opens, so the reading-pane button shows a busy state.
 */
export async function forwardMessage(): Promise<void> {
  const message = app.value.message;
  if (!message) return;
  const subject = /^Fwd:/i.test(message.envelope.subject)
    ? message.envelope.subject
    : `Fwd: ${message.envelope.subject}`;
  const folderId = message.envelope.mailboxId;
  const serverUid = message.envelope.serverUid;
  const fetchAttachment = (index: number) => {
    if (serverUid == null) return Promise.reject(new Error("message has no server copy"));
    return api.getAttachment(folderId, serverUid, index);
  };
  try {
    const { html, attachments, skipped } = await buildForward(message, fetchAttachment);
    const origin: ComposerOriginMessage[] = envelopeSources(message.envelope).map((source) => ({
      mailboxId: source.mailboxId,
      serverUid: source.serverUid,
      flags: [...message.envelope.flags],
      keywords: [...message.envelope.keywords],
    }));
    openComposer(
      { subject, html },
      { forwarded: origin },
      attachments as ForwardAttachment[],
      accountIdForMailbox(message.envelope.mailboxId),
    );
    if (skipped > 0) {
      patch({
        lastNotice: `${skipped} part${skipped === 1 ? "" : "s"} could not be included in the forward`,
      });
    }
  } catch (error) {
    patch({ lastError: `Could not forward: ${String(error)}` });
  }
}

/** Attach the original message as `message/rfc822` (forward as attachment). */
export async function forwardAsAttachment(envelope?: Envelope): Promise<void> {
  const target = envelope ?? app.value.message?.envelope ?? app.value.selectedEnvelope;
  if (!target) return;
  const [source] = envelopeSources(target);
  if (!source) {
    patch({ lastError: "This message has no server copy to attach." });
    return;
  }
  const subject = /^Fwd:/i.test(target.subject) ? target.subject : `Fwd: ${target.subject}`;
  try {
    const dataBase64 = await api.getMessageRaw(source.mailboxId, source.serverUid);
    const origin: ComposerOriginMessage[] = envelopeSources(target).map((item) => ({
      mailboxId: item.mailboxId,
      serverUid: item.serverUid,
      flags: [...target.flags],
      keywords: [...target.keywords],
    }));
    const attachment: ComposerAttachment = {
      name: forwardedEmlName(target.subject),
      mime: "message/rfc822",
      size: base64ByteLength(dataBase64),
      dataBase64,
    };
    openComposer(
      { subject },
      { forwarded: origin },
      [attachment],
      accountIdForMailbox(target.mailboxId),
    );
  } catch (error) {
    patch({ lastError: `Could not attach the message: ${String(error)}` });
  }
}

function forwardedEmlName(subject: string): string {
  const cleaned = subject
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120)
    .trim();
  const base = cleaned || "message";
  return /\.eml$/i.test(base) ? base : `${base}.eml`;
}

function base64ByteLength(value: string): number {
  const padding = value.endsWith("==") ? 2 : value.endsWith("=") ? 1 : 0;
  return Math.max(0, Math.floor((value.length * 3) / 4) - padding);
}

/** Open a server-stored draft as a composer tab, adopting it once. */
export async function adoptServerDraft(envelope?: Envelope): Promise<void> {
  const target = envelope ?? app.value.message?.envelope ?? app.value.selectedEnvelope;
  if (!target) return;
  const [source] = envelopeSources(target);
  if (!source) {
    patch({ lastError: "This draft has no server copy." });
    return;
  }
  try {
    const saved = await api.adoptServerDraft(source.mailboxId, source.serverUid);
    if (app.value.composerSessions.some((session) => session.id === saved.id)) {
      activateComposer(saved.id);
      return;
    }
    if (composerVisibleWindows().length >= COMPOSER_WINDOW_LIMIT) {
      patch({ lastNotice: "You can have at most 3 compose windows open" });
      return;
    }
    const session = composerSessionFromSaved(saved.id, saved.draft);
    patch({
      composerSessions: [...app.value.composerSessions, session],
      activeComposerId: session.id,
      discardConfirmId: null,
    });
    refreshCorrespondents();
  } catch (error) {
    patch({ lastError: `Could not open the draft: ${String(error)}` });
  }
}

/** Persist one session locally now. No-op for blank sessions. */
export async function flushComposerSave(id: string): Promise<void> {
  const pending = composerSaveTimers.get(id);
  if (pending !== undefined) {
    clearTimeout(pending);
    composerSaveTimers.delete(id);
  }
  const session = findComposerSession(id);
  if (!session) return;
  // Nothing typed yet: no draft row is created (Proton model). A pristine
  // session that was previously persisted keeps the existing blank path.
  if (draftIsPristine(session) && !composerHasPersisted(session)) {
    session.saveState = "idle";
    return;
  }
  if (composerIsBlank(session)) {
    const syncTimer = composerSyncTimers.get(id);
    if (syncTimer !== undefined) {
      clearTimeout(syncTimer);
      composerSyncTimers.delete(id);
    }
    session.saveState = "idle";
    session.syncState = "local";
    session.lastSavedAt = null;
    session.lastSyncedHash = null;
    await api.deleteComposerDraft(id).catch(() => {});
    return;
  }
  // No pending timer and nothing new since the last save: calling flush from
  // the sync path must not re-save (and re-schedule sync) forever.
  if (session.saveState === "saved" && pending === undefined) return;
  session.saveState = "saving";
  try {
    await api.saveComposerDraft(id, composerSnapshot(session));
    const current = findComposerSession(id);
    if (!current) {
      // The tab was discarded or sent while this save was in flight; the
      // row this write just re-created must not survive.
      api.deleteComposerDraft(id).catch(() => {});
      return;
    }
    current.saveState = "saved";
    current.lastSavedAt = Date.now();
    scheduleComposerSync(id);
  } catch {
    const current = findComposerSession(id);
    if (current) current.saveState = "error";
  }
}

export function scheduleComposerSave(id: string) {
  const session = findComposerSession(id);
  if (!session) return;
  if (draftIsPristine(session) && !composerHasPersisted(session)) {
    const pending = composerSaveTimers.get(id);
    if (pending !== undefined) {
      clearTimeout(pending);
      composerSaveTimers.delete(id);
    }
    return;
  }
  const pending = composerSaveTimers.get(id);
  if (pending !== undefined) clearTimeout(pending);
  composerSaveTimers.set(id, setTimeout(() => {
    void flushComposerSave(id);
  }, 400));
}

async function syncComposerSession(id: string) {
  const session = findComposerSession(id);
  if (!session || composerIsBlank(session)) return;
  if (draftIsPristine(session) && !composerHasPersisted(session)) return;
  // The backend sync uploads whatever the DB row holds, so flush first and
  // remember the hash of exactly that payload.
  await flushComposerSave(id);
  const current = findComposerSession(id);
  if (!current || composerIsBlank(current)) return;
  const hash = composerPayloadHash(current);
  if (current.syncState === "synced" && current.lastSyncedHash === hash) return;
  current.syncState = "syncing";
  try {
    await api.syncComposerDraft(id);
    const done = findComposerSession(id);
    if (!done) return;
    done.lastSyncedHash = hash;
    done.syncState = "synced";
  } catch {
    const current = findComposerSession(id);
    if (current) current.syncState = "error";
  }
}

function scheduleComposerSync(id: string) {
  const session = findComposerSession(id);
  if (!session) return;
  if (draftIsPristine(session) && !composerHasPersisted(session)) return;
  const pending = composerSyncTimers.get(id);
  clearTimeout(pending);
  // Every remote sync APPENDs the whole message and deletes the previous copy,
  // so a draft carrying files re-uploads that base64 each time. Let text-only
  // drafts sync quickly and coalesce attachment-heavy edits over a longer idle.
  const delay = session.attachments.length > 0 ? 10_000 : 4_000;
  composerSyncTimers.set(id, setTimeout(() => {
    void syncComposerSession(id);
  }, delay));
}

export async function syncComposerNow(id: string) {
  const pending = composerSyncTimers.get(id);
  if (pending !== undefined) {
    clearTimeout(pending);
    composerSyncTimers.delete(id);
  }
  await syncComposerSession(id);
}

const pendingSendTimers = new Map<string, ReturnType<typeof setTimeout>>();

function clearHeldSend(id: string) {
  const timer = pendingSendTimers.get(id);
  if (timer !== undefined) {
    clearTimeout(timer);
    pendingSendTimers.delete(id);
  }
  if (app.value.heldSends[id] !== undefined) {
    const next = { ...app.value.heldSends };
    delete next[id];
    patch({ heldSends: next });
  }
}

/** Parse and validate recipients; returns an error message when invalid. */
function composerRecipients(
  session: ComposerSession,
): { to: string[]; cc: string[]; bcc: string[] } | string {
  const parse = (value: string) => parseRecipientList(value);
  const toEntries = parse(session.draft.to);
  const ccEntries = parse(session.draft.cc);
  const bccEntries = parse(session.draft.bcc);
  const invalid = [...toEntries, ...ccEntries, ...bccEntries].find((entry) => !entry.valid);
  if (invalid) return `invalid recipient: ${invalid.raw}`;
  const to = toEntries.map((entry) => entry.addr);
  const cc = ccEntries.map((entry) => entry.addr);
  const bcc = bccEntries.map((entry) => entry.addr);
  if (to.length === 0 && cc.length === 0 && bcc.length === 0) {
    return "add at least one recipient";
  }
  return { to, cc, bcc };
}

/**
 * Mark the replied or forwarded original once the send is queued.
 *
 * `\Answered` goes through the flag-delta store so flags another device
 * changed after the composer opened are not stripped. `$Forwarded` has no
 * keyword-delta path, so it uses the freshest cached envelope before
 * replacing the keyword list. Both markers are advisory: a failure here never
 * fails the send.
 */
async function markOrigin(threading: ComposerSession["threading"]): Promise<void> {
  const answered = new Map<string, { serverUid: number; flags: Flag[] }[]>();
  for (const source of threading.answered ?? []) {
    const fresh = await freshestOrigin(source);
    if (fresh.flags.includes("Answered")) continue;
    const updates = answered.get(source.mailboxId) ?? [];
    updates.push({
      serverUid: source.serverUid,
      flags: Array.from(new Set<Flag>([...fresh.flags, "Answered"])),
    });
    answered.set(source.mailboxId, updates);
  }
  const updates: Promise<void>[] = [...answered].map(([folderId, batch]) =>
    api.storeFlagsBatch(folderId, "Answered", true, batch)
  );
  for (const source of threading.forwarded ?? []) {
    const fresh = await freshestOrigin(source);
    if (fresh.keywords.some((keyword) => keyword.toLowerCase() === "$forwarded")) continue;
    updates.push(api.storeKeywordsBatch(source.mailboxId, [{
      serverUid: source.serverUid,
      flags: [...fresh.flags],
      keywords: [...fresh.keywords, "$Forwarded"],
    }]));
  }
  await Promise.all(updates);
}

/** Prefer the local store's envelope at send time over the open-time copy. */
async function freshestOrigin(source: ComposerOriginMessage): Promise<ComposerOriginMessage> {
  try {
    const cached = await api.getCachedMessage(source.mailboxId, source.serverUid);
    if (cached?.envelope) {
      return {
        mailboxId: source.mailboxId,
        serverUid: source.serverUid,
        flags: cached.envelope.flags,
        keywords: cached.envelope.keywords,
      };
    }
  } catch {
    // Fall back to the snapshot captured when the composer opened.
  }
  return source;
}

/** Send the composer as it stands now (after the undo window, if any). */
async function deliverComposer(id: string) {
  clearHeldSend(id);
  const session = findComposerSession(id);
  if (!session || app.value.sendingComposerId === id) return;
  const account = app.value.accounts.find((item) => item.id === session.accountId)
    ?? app.value.accounts[0];
  if (!account) {
    session.minimized = false;
    patch({ lastError: "no account configured", activeComposerId: id });
    return;
  }
  const recipients = composerRecipients(session);
  if (typeof recipients === "string") {
    session.minimized = false;
    patch({ lastError: recipients, activeComposerId: id });
    return;
  }
  const { to, cc, bcc } = recipients;
  patch({ sendingComposerId: id });
  try {
    const plain = session.draft.composeMode === "plain";
    await api.sendMessage({
      fromName: account.name,
      fromAddr: account.email,
      to,
      cc,
      bcc,
      subject: session.draft.subject,
      html: plain ? "" : session.draft.html,
      text: plain ? session.draft.html : undefined,
      inReplyTo: session.threading.inReplyTo,
      references: session.threading.references,
      attachments: session.attachments.map(({ name, mime, dataBase64 }) => ({
        name,
        mime,
        dataBase64,
      })),
    });
    // The message is durably queued; mark the original as answered or
    // forwarded in the background, like the Sent copy, without delaying the
    // composer close.
    void markOrigin(session.threading).catch(() => {
      patch({ lastNotice: "Message sent, but the original could not be marked" });
    });
    // Delivery now runs in the background; close the composer immediately and
    // let SendFinished report the outcome.
    const index = app.value.composerSessions.findIndex((item) => item.id === id);
    // A sent composer closes without activating another draft tab; the user
    // sent this window and expects it gone, not replaced by the next draft.
    removeComposerSession(id, Math.max(index, 0), false);
    const sentAt = Math.floor(Date.now() / 1000);
    patch({
      lastError: null,
      lastNotice: "Sending message…",
      correspondents: mergeCorrespondentLists(
        [...to, ...cc, ...bcc].map((addr) => ({
          name: null,
          addr,
          messageCount: 1,
          lastSeen: sentAt,
          sentCount: 1,
        })),
        app.value.correspondents,
      ),
    });
    api.deleteComposerDraft(id).catch(() => {
      patch({ lastNotice: "Draft removed locally; server copy may remain" });
    });
  } catch (e) {
    const current = findComposerSession(id);
    if (current) current.minimized = false;
    patch({ lastError: String(e), activeComposerId: id });
  } finally {
    if (app.value.sendingComposerId === id) patch({ sendingComposerId: null });
  }
}

export async function sendComposer(id: string) {
  const session = findComposerSession(id);
  if (
    !session
    || app.value.sendingComposerId === id
    || app.value.heldSends[id] !== undefined
  ) return;
  // Reject a bad draft before it enters the undo window.
  const recipients = composerRecipients(session);
  if (typeof recipients === "string") {
    patch({ lastError: recipients });
    return;
  }
  if (app.value.sendDelay > 0) {
    const delayMs = app.value.sendDelay * 1000;
    // The composer leaves the screen immediately; the message is held behind
    // an Undo control next to Compose until the countdown expires. Sending a
    // draft never activates another one.
    patch({
      heldSends: { ...app.value.heldSends, [id]: Date.now() + delayMs },
      activeComposerId: null,
      lastError: null,
    });
    pendingSendTimers.set(id, setTimeout(() => {
      void deliverComposer(id);
    }, delayMs));
    return;
  }
  // Close the composer on the click, not when SMTP finishes; the tab stays
  // hidden while `sendingComposerId` is set and returns only if sending fails.
  patch({ activeComposerId: null });
  await deliverComposer(id);
}

/** Cancel a held send and return the composer to the user. */
export function undoSend(id: string) {
  if (app.value.heldSends[id] === undefined) return;
  clearHeldSend(id);
  const session = findComposerSession(id);
  if (session) session.minimized = false;
  patch({ activeComposerId: id, lastNotice: "Send undone" });
}

export async function syncNow(accountId?: string) {
  patch({ syncing: true });
  try {
    await api.syncNow(accountId);
    const folders = await api.listFolders();
    const selectedFolder = folders.find((folder) => folder.id === app.value.selectedFolderId);
    if (app.value.unifiedInbox) {
      patch({ folders });
      await loadUnifiedInbox();
    } else if (selectedFolder) {
      patch({ folders });
      await loadEnvelopes(selectedFolder.id);
    } else {
      patch({ folders, selectedFolderId: null, envelopes: [], selectedEnvelope: null, message: null });
      const initialFolder = folders.find((folder) => folder.role === "Inbox") ?? folders[0];
      if (initialFolder) await selectFolder(initialFolder.id);
    }
  } catch (e) {
    patch({ lastError: String(e) });
  } finally {
    patch({ syncing: false });
  }
}

export async function removeAccount(accountId: string) {
  try {
    const accounts = await api.removeAccount(accountId);
    const folders = await api.listFolders();
    patch({
      accounts,
      folders,
      selectedFolderId: null,
      envelopes: [],
      selectedMessageIds: [],
      selectionAnchorId: null,
      message: null,
    });
    const initialFolder = folders.find((folder) => folder.role === "Inbox") ?? folders[0];
    if (initialFolder) await selectFolder(initialFolder.id);
  } catch (e) {
    patch({ lastError: String(e) });
  }
}

export async function pollAccountErrors() {
  const request = ++accountStatusRequest;
  try {
    const statuses = await api.accountStatuses();
    if (request !== accountStatusRequest) return;
    const errors = Object.fromEntries(
      Object.entries(statuses)
        .filter(([, status]) => status.error)
        .map(([id, status]) => [id, status.error as string]),
    );
    patch({ accountStatuses: statuses, accountErrors: errors });
  } catch {
    // Polling is best-effort.
  }
}

export async function reconnectAccount(accountId: string) {
  patch({ syncing: true });
  try {
    await api.syncNow(accountId);
    patch({ lastError: null });
  } catch (e) {
    patch({ lastError: String(e) });
  } finally {
    patch({ syncing: false });
    await pollAccountErrors();
  }
}
