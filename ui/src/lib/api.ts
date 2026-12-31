import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import type { ComposerOriginMessage, Envelope, EnvelopeSource, Flag, Mailbox } from "./types";

export interface AccountDto {
  id: string;
  dbId: string;
  name: string;
  email: string;
  hasImap: boolean;
  hasSmtp: boolean;
  signature?: string | null;
}

export interface AccountStatusDto {
  state: "online" | "syncing" | "error";
  error: string | null;
  pendingOperations: number;
  failedOperations: number;
}

export interface OfflineCacheBatchDto {
  cached: number;
  remaining: number;
  failed: boolean;
}

export interface DroppedFile {
  name: string;
  mime: string;
  size: number;
  dataBase64: string;
}

export interface OutboxSummary {
  id: number;
  kind: string;
  detail: string;
  createdAt: number;
  attempts: number;
  lastError: string | null;
  failedAt: number | null;
}

export interface AttachmentMeta {
  index: number;
  partPath: string;
  name: string | null;
  mime: string;
  size: number;
  inline: boolean;
  cid: string | null;
}

export interface MessageHeaders {
  cc: { name: string | null; addr: string }[];
  bcc?: { name: string | null; addr: string }[];
  replyTo: { name: string | null; addr: string }[];
  sender: { name: string | null; addr: string }[];
  messageId: string | null;
  inReplyTo: string[];
  references: string[];
  listUnsubscribe: string[];
  authenticationResults: string | null;
}

export interface MimePart {
  path: string;
  mime: string;
  charset: string | null;
  disposition: string | null;
  filename: string | null;
  contentId: string | null;
  contentLocation: string | null;
  encodedSize: number;
  decodedSize: number;
  inline: boolean;
  attachment: boolean;
  text: boolean;
  html: boolean;
  encodingProblem: boolean;
}

export interface MessageDto {
  envelope: Envelope;
  text: string | null;
  html: string | null;
  headers: MessageHeaders;
  attachments: AttachmentMeta[];
  parts: MimePart[];
  parseWarnings: string[];
  verificationCode: { code: string; source: "text" | "html" } | null;
}

export interface Draft {
  fromName: string | null;
  fromAddr: string;
  to: string[];
  cc?: string[];
  bcc?: string[];
  subject: string;
  html: string;
  text?: string | null;
  inReplyTo?: string | null;
  references?: string[];
  attachments?: {
    name: string;
    mime: string;
    dataBase64: string;
  }[];
}

export interface SavedComposerDraft {
  accountId: string | null;
  draft: {
    to: string;
    cc: string;
    bcc: string;
    subject: string;
    html: string;
    composeMode?: "rich" | "plain";
};
  attachments: {
    name: string;
    mime: string;
    size: number;
    dataBase64: string;
  }[];
  threading?: {
    inReplyTo: string | null;
    references: string[];
    answered?: ComposerOriginMessage[];
    forwarded?: ComposerOriginMessage[];
  };
}

export interface StoredComposerDraft {
  id: string;
  draft: SavedComposerDraft;
}

export interface SavedSearch {
  id: string;
  name: string;
  query: string;
}

export interface Correspondent {
  name: string | null;
  addr: string;
  messageCount: number;
  lastSeen?: number;
  sentCount?: number;
}

export interface KeywordCount {
  name: string;
  count: number;
}

export type RuleAction =
  | { kind: "move"; folder: string }
  | { kind: "add_labels"; labels: string[] }
  | { kind: "remove_labels"; labels: string[] }
  | { kind: "mark_read" }
  | { kind: "mark_unread" }
  | { kind: "flag" }
  | { kind: "unflag" }
  | { kind: "junk" };

export interface Rule {
  id: string;
  name: string;
  position: number;
  enabled: boolean;
  stop: boolean;
  matchQuery: string;
  actions: RuleAction[];
  createdAt: number;
  updatedAt: number;
}

export interface RuleDraft {
  id?: string;
  name: string;
  matchQuery: string;
  actions: RuleAction[];
  enabled: boolean;
  stop: boolean;
}

export interface RulePreview {
  total: number;
  rows: Envelope[];
}

export interface SkippedSieveRule {
  rule: string;
  reason: string;
}

export interface SieveSyncReport {
  scriptName: string;
  rulesTotal: number;
  rulesSynced: number;
  skipped: SkippedSieveRule[];
  uploaded: boolean;
  warnings: string | null;
}

export interface NotificationSettings {
  preview: "full" | "sender_only" | "hidden";
  folderScope: "all" | "inbox";
  quietHours: { start: string; end: string } | null;
  groupedPerAccount: boolean;
}

export const api = {
  appInfo: () => invoke<{ name: string; coreVersion: string; shellVersion: string }>("app_info"),
  listAccounts: () => invoke<AccountDto[]>("list_accounts"),
  listFolders: (accountDbId?: string) => invoke<Mailbox[]>("list_folders", { accountDbId: accountDbId ?? null }),
  createFolder: (accountId: string, name: string) =>
    invoke<void>("create_folder", { accountId, name }),
  setFolderSubscribed: (folderId: string, subscribed: boolean) =>
    invoke<void>("set_folder_subscribed", { folderId, subscribed }),
  renameFolder: (folderId: string, name: string) =>
    invoke<void>("rename_folder", { folderId, name }),
  deleteFolder: (folderId: string) => invoke<void>("delete_folder", { folderId }),
  listEnvelopes: (folderId: string, page = 1, pageSize = 50, unreadOnly = false) =>
    invoke<Envelope[]>("list_envelopes", { folderId, page, pageSize, unreadOnly }),
  listUnifiedInbox: (page = 1, pageSize = 50, unreadOnly = false) =>
    invoke<Envelope[]>("list_unified_inbox", { page, pageSize, unreadOnly }),
  prefetchSelectedFolder: (folderId: string) =>
    invoke<void>("prefetch_selected_folder", { folderId }),
  prefetchHistory: (limit?: number) =>
    invoke<OfflineCacheBatchDto>("prefetch_history", { limit }),
  trimDisplayCache: () => invoke<number>("trim_display_cache"),
  prefetchDisplay: (
    requests: { folderId: string; serverUid: number; priority: "open" | "predictive" | "viewport" }[],
  ) => invoke<void>("prefetch_display", { requests }),
  getCachedMessage: (folderId: string, serverUid: number) =>
    invoke<MessageDto | null>("get_cached_message", { folderId, serverUid }),
  getMessage: (folderId: string, serverUid: number) =>
    invoke<MessageDto>("get_message", { folderId, serverUid }),
  getMessageAny: (sources: EnvelopeSource[]) =>
    invoke<MessageDto | null>("get_message_any", { sources }),
  getMessageRaw: (folderId: string, serverUid: number) =>
    invoke<string>("get_message_raw", { folderId, serverUid }),
  getAttachment: (folderId: string, serverUid: number, index: number) =>
    invoke<string>("get_attachment", { folderId, serverUid, index }),
  openAttachment: (folderId: string, serverUid: number, index: number) =>
    invoke<void>("open_attachment", { folderId, serverUid, index }),
  openExternalUrl: (url: string) => invoke<void>("open_external_url", { url }),
  storeFlags: (folderId: string, serverUid: number, flags: Flag[]) =>
    invoke<void>("store_flags", { folderId, serverUid, flags }),
  storeFlagsBatch: (
    folderId: string,
    flag: Flag,
    enabled: boolean,
    updates: { serverUid: number; flags: Flag[] }[],
  ) => invoke<void>("store_flags_batch", { folderId, flag, enabled, updates }),
  markFolderRead: (folderId: string) => invoke<number>("mark_folder_read", { folderId }),
  storeKeywordsBatch: (
    folderId: string,
    updates: { serverUid: number; flags: Flag[]; keywords: string[] }[],
  ) => invoke<void>("store_keywords_batch", { folderId, updates }),
  moveMessages: (folderId: string, destinationFolderId: string, serverUids: number[]) =>
    invoke<void>("move_messages", { folderId, destinationFolderId, serverUids }),
  deleteMessages: (folderId: string, serverUids: number[]) =>
    invoke<void>("delete_messages", { folderId, serverUids }),
  emptyTrash: (folderId: string) => invoke<number>("empty_trash", { folderId }),
  syncNow: (accountId?: string) => invoke<void>("sync_now", { accountId: accountId ?? null }),
  search: (query: string, limit = 50) => invoke<Envelope[]>("search", { query, limit }),
  searchCount: (query: string) => invoke<number>("search_count", { query }),
  threadEnvelopes: (folderId: string, threadId: string) =>
    invoke<Envelope[]>("thread_envelopes", { folderId, threadId }),
  searchPage: (query: string, page = 1, pageSize = 200) =>
    invoke<Envelope[]>("search_page", { query, page, pageSize }),
  listRules: () => invoke<Rule[]>("list_rules"),
  saveRule: (rule: RuleDraft) => invoke<Rule>("save_rule", { rule }),
  deleteRule: (id: string) => invoke<void>("delete_rule", { id }),
  reorderRules: (ids: string[]) => invoke<void>("reorder_rules", { ids }),
  previewRule: (query: string, limit = 20) =>
    invoke<RulePreview>("preview_rule", { query, limit }),
  runRulesNow: (accountId?: string) =>
    invoke<number>("run_rules_now", { accountId: accountId ?? null }),
  syncSieve: (accountId: string) =>
    invoke<SieveSyncReport>("sync_sieve", { accountId }),
  listSavedSearches: () => invoke<SavedSearch[]>("list_saved_searches"),
  saveSearch: (name: string, query: string) =>
    invoke<SavedSearch>("save_search", { name, query }),
  deleteSavedSearch: (id: string) => invoke<void>("delete_saved_search", { id }),
  listKeywords: () => invoke<KeywordCount[]>("list_keywords"),
  listCorrespondents: (limit = 200) => invoke<Correspondent[]>("list_correspondents", { limit }),
  saveComposerDraft: (id: string, draft: SavedComposerDraft) =>
    invoke<void>("save_composer_draft", { id, draft }),
  listComposerDrafts: () => invoke<StoredComposerDraft[]>("list_composer_drafts"),
  adoptServerDraft: (folderId: string, serverUid: number) =>
    invoke<StoredComposerDraft>("adopt_server_draft", { folderId, serverUid }),
  syncComposerDraft: (id: string) => invoke<void>("sync_composer_draft", { id }),
  deleteComposerDraft: (id: string) => invoke<void>("delete_composer_draft", { id }),
  sendMessage: (draft: Draft) => invoke<{ accepted: boolean }>("send_message", { draft }),
  removeAccount: (accountId: string) => invoke<AccountDto[]>("remove_account", { accountId }),
  accountStatuses: () => invoke<Record<string, AccountStatusDto>>("account_statuses"),
  startupNotice: () => invoke<string | null>("startup_notice"),
  listOutbox: (accountId: string) => invoke<OutboxSummary[]>("list_outbox", { accountId }),
  retryOutbox: (accountId: string) => invoke<void>("retry_outbox", { accountId }),
  reopenOutboxEntry: (id: number) => invoke<void>("reopen_outbox_entry", { id }),
  discardOutboxEntry: (id: number) => invoke<void>("discard_outbox_entry", { id }),
  readDroppedFile: (path: string) => invoke<DroppedFile>("read_dropped_file", { path }),
  getNotificationSettings: () =>
    invoke<NotificationSettings>("get_notification_settings"),
  updateNotificationSettings: (settings: NotificationSettings) =>
    invoke<void>("update_notification_settings", { settings }),
  updateAccount: (args: {
    accountId: string;
    name?: string;
    email?: string;
    imapHost?: string;
    imapPort?: number;
    smtpHost?: string;
    smtpPort?: number;
    auth?: string;
    username?: string;
    password?: string;
    oauthAccessToken?: string;
    oauthRefreshToken?: string;
    signature?: string;
    oauthProvider?: "google" | "microsoft";
  }) => invoke<void>("update_account", args),
};

export function onSyncEvent(cb: (event: unknown) => void): Promise<UnlistenFn> {
  return listen("sync-event", (e) => cb(e.payload));
}
