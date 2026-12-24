import type { Page } from "@playwright/test";
import type { AccountDto, MessageDto, Rule, RulePreview, StoredComposerDraft } from "../src/lib/api";
import type { Envelope, Mailbox } from "../src/lib/types";
import { account, inbox } from "./fixtures";

/** Commands the stub answers with caller-supplied data. Everything else gets a
 *  benign default so the shell can boot without a Rust process. */
export interface Scenario {
  accounts?: AccountDto[];
  folders?: Mailbox[];
  envelopes?: Envelope[];
  searchResults?: Envelope[];
  /** Keyed by `${mailboxId}:${serverUid}`. */
  messages?: Record<string, MessageDto>;
  /** Same keys as `messages`, but only the network fallback answers these:
   *  the body exists on the server and not yet in the local cache. */
  networkMessages?: Record<string, MessageDto>;
  /** Milliseconds to wait before answering a command, keyed by command name. */
  delays?: Record<string, number>;
  /** Answer for `provider_hints` while the add-account wizard detects. */
  providerHints?: Record<string, unknown>;
  /** Answer for `add_account` when the wizard saves. */
  addedAccount?: AccountDto;
  /** Drafts restored as minimized compose tabs at startup. */
  composerDrafts?: StoredComposerDraft[];
  rulePreview?: RulePreview;
  rules?: Rule[];
}

export interface RecordedCall {
  cmd: string;
  args: Record<string, unknown>;
}

declare global {
  interface Window {
    __TAURI_CALLS__?: RecordedCall[];
    __TAURI_INTERNALS__?: unknown;
  }
}

const defaults = (): Required<Scenario> => ({
  accounts: [account()],
  folders: [inbox()],
  envelopes: [],
  searchResults: [],
  messages: {},
  networkMessages: {},
  delays: {},
  providerHints: {
    description: "",
    imapHost: null,
    imapPort: null,
    smtpHost: null,
    smtpPort: null,
    auth: "login",
    oauthProvider: null,
  },
  addedAccount: account(),
  composerDrafts: [],
  rulePreview: { total: 0, rows: [] },
  rules: [],
});

/** Install the Tauri bridge before any page script runs and record every
 *  command so tests can assert what reached the shell. */
export async function installTauri(page: Page, scenario: Scenario = {}): Promise<void> {
  const data = { ...defaults(), ...scenario };
  await page.addInitScript((seed) => {
    const calls: RecordedCall[] = [];
    const savedRules = [...seed.rules];
    const callbacks = new Map<number, unknown>();
    window.__TAURI_CALLS__ = calls;
    const invoke = async (cmd: string, args: Record<string, unknown>) => {
      calls.push({ cmd, args });
      const delay = seed.delays?.[cmd];
      if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
      switch (cmd) {
        case "app_info":
          return { name: "Origami", coreVersion: "e2e", shellVersion: "e2e" };
        case "list_accounts":
          return seed.accounts;
        case "list_folders":
          return seed.folders;
        case "account_statuses":
          return {};
        case "provider_hints":
          return seed.providerHints;
        case "add_account":
          return seed.addedAccount;
        case "list_envelopes":
        case "list_unified_inbox":
          return seed.envelopes;
        case "search_page":
          return seed.searchResults;
        case "search_count":
          return seed.searchResults.length;
        case "get_cached_message":
          return seed.messages[`${String(args.folderId)}:${String(args.serverUid)}`] ?? null;
        case "get_message":
          return seed.messages[`${String(args.folderId)}:${String(args.serverUid)}`]
            ?? seed.networkMessages[`${String(args.folderId)}:${String(args.serverUid)}`]
            ?? null;
        case "get_message_any": {
          const sources = (args.sources ?? []) as { mailboxId: string; serverUid: number }[];
          for (const source of sources) {
            const cached = seed.messages[`${source.mailboxId}:${source.serverUid}`];
            if (cached) return cached;
          }
          for (const source of sources) {
            const remote = seed.networkMessages[`${source.mailboxId}:${source.serverUid}`];
            if (remote) return remote;
          }
          return null;
        }
        case "send_message":
          return { accepted: true };
        case "get_notification_settings":
          return { preview: "full", folderScope: "inbox", quietHours: null, groupedPerAccount: false };
        case "plugin:event|listen":
          return 0;
        case "plugin:window|is_maximized":
        case "plugin:window|is_fullscreen":
          return false;
        case "plugin:window|is_focused":
          return true;
        case "plugin:window|theme":
          return "light";
        case "plugin:window|scale_factor":
          return 1;
        case "prefetch_history":
          return { cached: 0, remaining: 0, failed: false };
        case "trim_display_cache":
          return 0;
        case "list_rules":
          return savedRules;
        case "save_rule": {
          const draft = args.rule as Partial<Rule> & { id?: string };
          const index = savedRules.findIndex((rule) => rule.id === draft.id);
          const saved: Rule = {
            id: draft.id ?? `rule-${savedRules.length + 1}`,
            name: draft.name ?? "",
            position: index >= 0 ? savedRules[index].position : savedRules.length,
            enabled: draft.enabled ?? true,
            stop: draft.stop ?? false,
            matchQuery: draft.matchQuery ?? "",
            actions: draft.actions ?? [],
            createdAt: 0,
            updatedAt: 0,
          };
          if (index >= 0) savedRules[index] = saved;
          else savedRules.push(saved);
          return saved;
        }
        case "delete_rule":
          savedRules.splice(savedRules.findIndex((rule) => rule.id === args.id), 1);
          return null;
        case "reorder_rules": {
          const ids = args.ids as string[];
          savedRules.sort((a, b) => ids.indexOf(a.id) - ids.indexOf(b.id));
          return null;
        }
        case "preview_rule":
          return seed.rulePreview;
        case "list_saved_searches":
        case "list_keywords":
        case "list_correspondents":
        case "list_outbox":
        case "thread_envelopes":
          return [];
        case "list_composer_drafts":
          return seed.composerDrafts;
        default:
          return null;
      }
    };
    window.__TAURI_INTERNALS__ = {
      metadata: {
        currentWindow: { label: "main" },
        currentWebview: { windowLabel: "main", label: "main" },
      },
      transformCallback: (callback: unknown) => {
        const id = Math.floor(Math.random() * 1e9);
        callbacks.set(id, callback);
        return id;
      },
      unregisterCallback: (id: number) => {
        callbacks.delete(id);
      },
      convertFileSrc: (path: string) => path,
      invoke,
    };
  }, data);
}

/** Commands the page sent to the stubbed shell, in order. */
export async function tauriCalls(page: Page): Promise<RecordedCall[]> {
  return page.evaluate(() => window.__TAURI_CALLS__ ?? []);
}

/** Last call for a command, or undefined. */
export async function lastCall(page: Page, cmd: string): Promise<RecordedCall | undefined> {
  return (await tauriCalls(page)).filter((call) => call.cmd === cmd).at(-1);
}
