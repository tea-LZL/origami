// Origami bridge adapter for the lifted Proton Mail frontend.
//
// Intercepts Proton API fetch requests at window.fetch (the single
// createApi seam in bootstrap) and answers from Origami's Rust command
// layer via Tauri invokes. Outside Tauri (WK harness / plain browser
// dev) it falls back to in-memory fixtures with the same shapes, so the
// frontend can be exercised end to end without a shell.
//
// Proton response envelope: { Code: 1000, ...payload } on HTTP 200.

import { notifyOrigamiAccountsChanged } from './accountsManager';
import { origamiAttachmentHeaders } from './attachments';
import { resolveAccountFolder } from './folders';
import { PROTON_THEMES } from './protonThemes';

export { PROTON_THEMES };

type Invoke = (cmd: string, args?: Record<string, unknown>) => Promise<any>;

interface OrigamiAccount {
    id: string;
    dbId: string;
    name: string;
    email: string;
}
interface OrigamiMailbox {
    id: string;
    accountId: string; // account dbId
    name: string;
    role: string;
    total: number;
    unread: number;
    subscribed: boolean;
}
interface OrigamiSource {
    mailboxId: string;
    serverUid: number;
}
interface LocalLabel {
    id: string;
    name: string;
    color: string;
    order: number;
}

interface OrigamiEnvelope {
    id: string;
    mailboxId: string;
    subject: string;
    from: { name: string | null; addr: string }[];
    to: { name: string | null; addr: string }[];
    receivedAt?: number | null;
    date?: string | null;
    flags: string[];
    hasAttachment: boolean;
    size: number;
    messageId?: string | null;
    threadId?: string | null;
    keywords: string[];
    sources: OrigamiSource[];
}

// ---------------------------------------------------------------- fixtures

const FIXTURE_ACCOUNTS: OrigamiAccount[] = [
    { id: 'acc-1', dbId: 'db-1', name: 'Work', email: 'me@example.org' },
];

const FIXTURE_FOLDERS: OrigamiMailbox[] = [
    { id: 'inbox', accountId: 'db-1', name: 'Inbox', role: 'Inbox', total: 3, unread: 1, subscribed: true },
    { id: 'drafts', accountId: 'db-1', name: 'Drafts', role: 'Drafts', total: 0, unread: 0, subscribed: true },
    { id: 'sent', accountId: 'db-1', name: 'Sent', role: 'Sent', total: 1, unread: 0, subscribed: true },
    { id: 'archive', accountId: 'db-1', name: 'Archive', role: 'Archive', total: 0, unread: 0, subscribed: true },
    { id: 'junk', accountId: 'db-1', name: 'Junk', role: 'Junk', total: 0, unread: 0, subscribed: true },
    { id: 'trash', accountId: 'db-1', name: 'Trash', role: 'Trash', total: 0, unread: 0, subscribed: true },
    { id: 'projects', accountId: 'db-1', name: 'Projects', role: 'Other', total: 1, unread: 0, subscribed: true },
];

function fixtureEnvelope(partial: Partial<OrigamiEnvelope>): OrigamiEnvelope {
    return {
        id: 'env-0',
        mailboxId: 'inbox',
        subject: '',
        from: [],
        to: [],
        receivedAt: 1793000000,
        date: null,
        flags: [],
        hasAttachment: false,
        size: 2048,
        messageId: null,
        threadId: null,
        keywords: [],
        sources: [],
        ...partial,
    };
}

const FIXTURE_ENVELOPES: OrigamiEnvelope[] = [
    fixtureEnvelope({
        id: 'env-1',
        subject: 'Welcome aboard',
        threadId: 'thread-1',
        from: [{ name: 'Ada Lovelace', addr: 'ada@example.org' }],
        to: [{ name: 'Work', addr: 'me@example.org' }],
        receivedAt: 1793000000,
        flags: [],
        sources: [{ mailboxId: 'inbox', serverUid: 101 }],
    }),
    fixtureEnvelope({
        id: 'env-2',
        subject: 'Re: Welcome aboard',
        threadId: 'thread-1',
        from: [{ name: null, addr: 'me@example.org' }],
        to: [{ name: 'Ada Lovelace', addr: 'ada@example.org' }],
        receivedAt: 1793003600,
        flags: ['Seen'],
        mailboxId: 'sent',
        sources: [{ mailboxId: 'sent', serverUid: 55 }],
    }),
    fixtureEnvelope({
        id: 'env-3',
        subject: 'Invoice ready',
        from: [{ name: 'Billing', addr: 'billing@example.org' }],
        to: [{ name: 'Work', addr: 'me@example.org' }],
        receivedAt: 1792990000,
        flags: ['Seen'],
        hasAttachment: true,
        sources: [{ mailboxId: 'inbox', serverUid: 102 }],
    }),
    fixtureEnvelope({
        id: 'env-4',
        subject: 'Project notes',
        mailboxId: 'projects',
        from: [{ name: 'Ada Lovelace', addr: 'ada@example.org' }],
        to: [{ name: 'Work', addr: 'me@example.org' }],
        receivedAt: 1792980000,
        flags: ['Seen'],
        sources: [{ mailboxId: 'projects', serverUid: 201 }],
    }),
];

const FIXTURE_MESSAGES: Record<string, any> = {
    'inbox:101': {
        text: 'Welcome to Origami.\nSecond line.',
        html: '<p>Welcome to Origami.</p><p>Second line with <strong>formatting</strong>.</p>',
        attachments: [],
        headers: { cc: [], bcc: [] },
    },
    'sent:55': {
        text: 'Thanks for the welcome.',
        html: '<p>Thanks for the welcome.</p>',
        attachments: [],
        headers: { cc: [], bcc: [] },
    },
    'inbox:102': {
        text: 'Your invoice is attached.',
        html: '<p>Your invoice is attached.</p>',
        attachments: [
            { index: 0, partPath: '1.2', name: 'invoice.pdf', mime: 'application/pdf', size: 4096, inline: false, cid: null },
        ],
        headers: { cc: [], bcc: [] },
    },
};

async function fixtureInvoke(cmd: string, args: any = {}): Promise<any> {
    switch (cmd) {
        case 'list_accounts':
            return FIXTURE_ACCOUNTS;
        case 'list_folders':
            return FIXTURE_FOLDERS.filter(
                (f) => !args.accountDbId || f.accountId === args.accountDbId,
            );
        case 'list_unified_inbox':
            return FIXTURE_ENVELOPES.filter((e) => e.mailboxId === 'inbox');
        case 'list_envelopes':
            return FIXTURE_ENVELOPES.filter((e) => e.mailboxId === args.folderId);
        case 'thread_envelopes':
            return FIXTURE_ENVELOPES.filter(
                (e) => e.threadId === args.threadId || e.id === args.threadId,
            );
        case 'get_message_any': {
            for (const s of args.sources ?? []) {
                const dto = FIXTURE_MESSAGES[`${s.mailboxId}:${s.serverUid}`];
                if (dto) {
                    const env = FIXTURE_ENVELOPES.find(
                        (e) => e.id === (args.sources[0] ? undefined : undefined) || e.sources.some((x) => x.mailboxId === s.mailboxId && x.serverUid === s.serverUid),
                    );
                    return { envelope: env, ...dto, parts: [], parseWarnings: [], verificationCode: null };
                }
            }
            return null;
        }
        case 'get_cached_message':
        case 'get_message': {
            const dto = FIXTURE_MESSAGES[`${args.folderId}:${args.serverUid}`];
            const env = FIXTURE_ENVELOPES.find((e) => e.sources.some((x) => x.mailboxId === args.folderId && x.serverUid === args.serverUid));
            return dto ? { envelope: env, ...dto, parts: [], parseWarnings: [], verificationCode: null } : null;
        }
        case 'search_page':
        case 'search': {
            const q = String(args.query ?? '').toLowerCase();
            return FIXTURE_ENVELOPES.filter((e) => e.subject.toLowerCase().includes(q));
        }
        case 'get_envelopes_by_ids': {
            const ids = new Set((args.ids ?? []).map(String));
            return FIXTURE_ENVELOPES.filter(
                (e) =>
                    ids.has(e.id) ||
                    (e.threadId ? ids.has(e.threadId) : false) ||
                    (e.messageId ? ids.has(`origami-mid:db-1:${e.messageId.replace(/^<+|>+$/g, '').toLowerCase()}`) : false)
            );
        }
        case 'count_envelopes_by_ids': {
            const ids = new Set((args.ids ?? []).map(String));
            const matches = FIXTURE_ENVELOPES.filter(
                (e) =>
                    ids.has(e.id) ||
                    (e.threadId ? ids.has(e.threadId) : false) ||
                    (e.messageId ? ids.has(`origami-mid:db-1:${e.messageId.replace(/^<+|>+$/g, '').toLowerCase()}`) : false)
            );
            return {
                total: matches.length,
                unread: matches.filter((e) => !e.flags.includes('Seen')).length,
            };
        }
        case 'search_count':
            return FIXTURE_ENVELOPES.length;
        case 'app_info':
            return { name: 'Origami', coreVersion: 'lift', shellVersion: 'lift' };
        default:
            return null;
    }
}

// ------------------------------------------------------------------- bridge

function tauriInvoke(): Invoke | null {
    const internals = (window as any).__TAURI_INTERNALS__;
    if (internals?.invoke) {
        return (cmd, args) => internals.invoke(cmd, args ?? {});
    }
    return null;
}

const invoke: Invoke = (cmd, args) => {
    const tauri = tauriInvoke();
    if (tauri) return tauri(cmd, args);
    return fixtureInvoke(cmd, args);
};

/** Direct Origami command access for lift panels (contacts/settings/security). */
export function origamiInvoke(cmd: string, args?: Record<string, unknown>): Promise<any> {
    return invoke(cmd, args ?? {});
}

// ------------------------------------------------------------- preferences
// Proton settings persisted through the adapter's GET responses: stored
// fields merge over the static defaults in the settings routes below.
// Keys live under `origami-pref-<key>` in localStorage.

export function getOrigamiPref<T>(key: string, fallback: T): T {
    try {
        const raw = localStorage.getItem(`origami-pref-${key}`);
        return raw === null ? fallback : (JSON.parse(raw) as T);
    } catch {
        return fallback;
    }
}

export function setOrigamiPref(key: string, value: unknown): boolean {
    try {
        localStorage.setItem(`origami-pref-${key}`, JSON.stringify(value));
        return true;
    } catch {
        // storage unavailable/quota; pref simply does not persist
        return false;
    }
}

const ADDRESS_BOOK_KEY = 'origami-address-book';

interface SavedContact {
    name?: string;
    addr: string;
}

function loadOrigamiAddressBook(): SavedContact[] {
    try {
        const parsed = JSON.parse(localStorage.getItem(ADDRESS_BOOK_KEY) || '[]');
        if (!Array.isArray(parsed)) return [];
        return parsed
            .filter((entry) => entry && typeof entry.addr === 'string' && entry.addr.trim())
            .map((entry) => ({
                name:
                    typeof entry.name === 'string' && entry.name.trim()
                        ? entry.name.trim()
                        : undefined,
                addr: entry.addr.trim(),
            }));
    } catch {
        return [];
    }
}

function persistOrigamiAddressBook(contacts: SavedContact[]) {
    try {
        localStorage.setItem(ADDRESS_BOOK_KEY, JSON.stringify(contacts));
    } catch {
        // storage unavailable; address book changes stay in memory only
    }
}

function rememberRecipientsInAddressBook(lists: any[][]) {
    const book = loadOrigamiAddressBook();
    const byAddr = new Map(book.map((entry) => [entry.addr.toLowerCase(), entry]));
    let changed = false;
    for (const list of lists) {
        for (const recipient of list ?? []) {
            const addr = String(
                typeof recipient === 'string' ? recipient : recipient?.Address ?? ''
            ).trim();
            if (!addr || !addr.includes('@')) continue;
            const name = String(
                typeof recipient === 'string' ? '' : recipient?.Name ?? ''
            ).trim();
            const key = addr.toLowerCase();
            const existing = byAddr.get(key);
            if (existing) {
                if (name && !existing.name) {
                    existing.name = name;
                    changed = true;
                }
                continue;
            }
            const entry: SavedContact = {
                addr,
                ...(name && name.toLowerCase() !== key ? { name } : {}),
            };
            book.push(entry);
            byAddr.set(key, entry);
            changed = true;
        }
    }
    if (changed) persistOrigamiAddressBook(book);
}

// Local storage limit shown in the sidebar meter (GB, default 10).
export function getStorageLimitGb(): number {
    const raw = Number(getOrigamiPref<number>('storage-limit-gb', 10));
    return Number.isFinite(raw) && raw > 0 ? raw : 10;
}

export function getStorageLimitBytes(): number {
    return Math.round(getStorageLimitGb() * 1024 ** 3);
}

export function setStorageLimitGb(gb: number): boolean {
    const clamped = Math.max(1, Math.min(10000, Math.round(gb * 100) / 100));
    return setOrigamiPref('storage-limit-gb', clamped);
}

export const ORIGAMI_SECURITY_STATS_EVENT = 'origami:security-stats-changed';

export function notifyOrigamiSecurityStatsChanged() {
    try {
        window.dispatchEvent(new Event(ORIGAMI_SECURITY_STATS_EVENT));
    } catch {
        // window unavailable (should not happen in renderer)
    }
}

// ---------------------------------------------------------- identity image
// Custom avatar per scope (`all` for the unified view, else account
// dbId), stored as a downscaled data URL in prefs.

export function getIdentityImage(scope: string): string | null {
    return getOrigamiPref<string>(`identity-image-${scope}`, '') || null;
}

export function saveIdentityImage(scope: string, dataUrl: string): boolean {
    const ok = setOrigamiPref(`identity-image-${scope}`, dataUrl);
    if (ok) notifyOrigamiAccountsChanged();
    return ok;
}

export function clearIdentityImage(scope: string) {
    try {
        localStorage.removeItem(`origami-pref-identity-image-${scope}`);
    } catch {
        // ignore
    }
    notifyOrigamiAccountsChanged();
}

/** Downscale an uploaded image file to a square data URL (max 128px). */
export async function fileToDownscaledDataUrl(file: File, size = 128): Promise<string> {
    const url = URL.createObjectURL(file);
    try {
        const img = await new Promise<HTMLImageElement>((resolve, reject) => {
            const im = new Image();
            im.onload = () => resolve(im);
            im.onerror = () => reject(new Error('Could not read that image'));
            im.src = url;
        });
        const canvas = document.createElement('canvas');
        canvas.width = size;
        canvas.height = size;
        const ctx = canvas.getContext('2d');
        if (!ctx) throw new Error('Image processing unavailable');
        const side = Math.min(img.naturalWidth, img.naturalHeight);
        ctx.drawImage(
            img,
            (img.naturalWidth - side) / 2,
            (img.naturalHeight - side) / 2,
            side,
            side,
            0,
            0,
            size,
            size,
        );
        return canvas.toDataURL('image/png');
    } finally {
        URL.revokeObjectURL(url);
    }
}

// ------------------------------------------------------------------ themes
// Origami's five themes (ui/src/app.css) mapped onto Proton semantic
// CSS variables. Inline styles on <html> beat Proton's runtime theme
// stylesheet, so the selected theme wins regardless of base theme.

interface OrigamiThemeTokens {
    bg: string;
    raised: string;
    elevated: string;
    sunken: string;
    fg: string;
    muted: string;
    subtle: string;
    border: string;
    borderStrong: string;
    accent: string;
    accentHover: string;
    accentActive: string;
    accentFg: string;
    focus: string;
    dark: boolean;
}

export const ORIGAMI_THEMES: Record<string, OrigamiThemeTokens> = {
    paper: {
        bg: '#e8e3d8', raised: '#fbf8f0', elevated: '#fbf8f0', sunken: '#f1ece0', fg: '#252b38',
        muted: '#5c6272', subtle: '#60636a', border: '#d8d0c2', borderStrong: '#bdb29f',
        accent: '#1d65c1', accentHover: '#1554a6', accentActive: '#104485', accentFg: '#ffffff',
        focus: '#164f9e', dark: false,
    },
    midnight: {
        bg: '#101827', raised: '#182235', elevated: '#182235', sunken: '#121b2b', fg: '#edf0e9',
        muted: '#b0bbca', subtle: '#8e9caf', border: '#324058', borderStrong: '#4c5c77',
        accent: '#83b4ff', accentHover: '#a9cbff', accentActive: '#c8ddff', accentFg: '#102143',
        focus: '#b8d5ff', dark: true,
    },
    ember: {
        bg: '#1c1815', raised: '#262019', elevated: '#262019', sunken: '#16120f', fg: '#f2ebe0',
        muted: '#b8aa98', subtle: '#a09080', border: '#3e3427', borderStrong: '#5c4c36',
        accent: '#d99a3d', accentHover: '#e5aa52', accentActive: '#c8882f', accentFg: '#241a08',
        focus: '#e5aa52', dark: true,
    },
    cyberpunk: {
        bg: '#05070d', raised: '#0b1019', elevated: '#0b1019', sunken: '#03050a', fg: '#eafcff',
        muted: '#9db4c6', subtle: '#7f96aa', border: '#1d2a3a', borderStrong: '#2e4258',
        accent: '#fcee0a', accentHover: '#fff95e', accentActive: '#d9cc00', accentFg: '#0a0a00',
        focus: '#00f0ff', dark: true,
    },
    synthwave: {
        bg: '#10061c', raised: '#1a0c2c', elevated: '#1a0c2c', sunken: '#090310', fg: '#f7e9ff',
        muted: '#c2a6de', subtle: '#a888c8', border: '#2f1c47', borderStrong: '#4a2d6b',
        accent: '#ff2e97', accentHover: '#ff62b1', accentActive: '#d4006f', accentFg: '#1a0010',
        focus: '#00e5ff', dark: true,
    },
};

export const ORIGAMI_THEME_LABELS: Record<string, string> = {
    paper: 'Paper (light)',
    midnight: 'Midnight (dark)',
    ember: 'Ember',
    cyberpunk: 'Cyberpunk',
    synthwave: 'Synthwave',
};

export function getOrigamiTheme(): string {
    try {
        return localStorage.getItem('origami-theme') || 'paper';
    } catch {
        return 'paper';
    }
}

function themeVarValue(name: string, t: OrigamiThemeTokens): string | null {
    const n = name.replace(/^--optional-/, '');
    const has = (...parts: string[]) => parts.every((p) => n.includes(p));
    // Specific exceptions first.
    if (n === 'text-invert' || n === 'tooltip-text-color') return t.bg;
    if (n === 'tooltip-background-color') return t.fg;
    if (n === 'background-invert') return t.fg;
    if (n === 'logo-text-product-color' || n === 'promotion-interaction-hover') return t.accent;
    if (n === 'selection-text-color' || n === 'navigation-item-count-text-color') return t.accentFg;
    if (n === 'text-promotion-bw-button') return t.accentFg;
    if (has('mark')) return null;
    // Backgrounds.
    if (has('icon', 'background')) return has('selected') ? t.accent : t.sunken;
    if (n === 'email-list-background-color' || n === 'email-item-read-background-color') return t.sunken;
    if (n === 'email-item-selected-background-color') return t.accent;
    if (n === 'background-weak' || n === 'background-lowered' || n === 'background-strong') return t.sunken;
    if (n === 'canvas-background') return t.sunken;
    if (n === 'navigation-current-item-background-color') return t.sunken;
    if (n === 'navigation-item-count-background-color') return t.accent;
    if (n === 'field-disabled-background-color') return t.sunken;
    if (n === 'cat-background' || n === 'cat-background-dark') return t.sunken;
    if (n === 'button-hover-background-color') return t.accentHover;
    if (n === 'button-active-background-color') return t.accentActive;
    if (n === 'button-default-background-color') return t.accent;
    if (n === 'selection-background-color' || n === 'highlight-background-norm') return t.accent;
    // Proton chains: unread rows and elevated surfaces resolve through
    // --background-elevated (not --background-norm).
    if (n === 'email-item-unread-background-color' || n === 'background-elevated') return t.elevated;
    if (has('background')) return t.raised;
    // Text.
    if (n === 'text-norm') return t.fg;
    if (n === 'text-weak' || n === 'promotion-text-weak') return t.muted;
    if (n === 'text-hint' || n === 'text-disabled' || has('placeholder')) return t.subtle;
    if (has('disabled', 'text')) return t.subtle;
    if (has('text') && !has('background')) return t.fg;
    // Borders.
    if (n === 'border-strong') return t.borderStrong;
    if (n === 'toolbar-separator-color' || has('border')) return t.border;
    // Accent family.
    if (n === 'primary-contrast' || n === 'interaction-norm-contrast') return t.accentFg;
    if (n === 'interaction-norm-major-1' || n === 'link-hover') return t.accentHover;
    if (n === 'interaction-norm-major-2' || n === 'link-active') return t.accentActive;
    if (has('interaction-ngc-secondary')) {
        if (has('darker')) return t.borderStrong;
        if (has('active')) return t.accentActive;
        if (has('hover')) return t.border;
        return t.sunken;
    }
    if (n === 'focus-ring') return t.focus;
    if (n === 'shadow-primary-color') return t.border;
    if (n === 'primary' || has('interaction-norm') || has('interaction-ngc-control') || n === 'link-norm') {
        return t.accent;
    }
    return null;
}

const THEME_VAR_NAMES = [
    'background-elevated', 'background-invert', 'background-lowered', 'background-norm',
    'background-strong', 'background-weak', 'button-active-background-color',
    'button-default-background-color', 'button-hover-background-color', 'canvas-background',
    'canvas-border', 'cat-background', 'cat-background-dark', 'drawerappsection-background-color',
    'email-item-read-background-color', 'email-item-read-icon-background-color',
    'email-item-read-icon-text-color', 'email-item-read-text-color',
    'email-item-selected-background-color', 'email-item-selected-icon-background-color',
    'email-item-selected-icon-text-color', 'email-item-selected-text-color',
    'email-item-unread-background-color', 'email-item-unread-icon-background-color',
    'email-item-unread-icon-text-color', 'email-item-unread-text-color',
    'email-list-background-color', 'email-message-view-background-color',
    'email-message-view-comfort-background-color', 'field-background-color',
    'field-disabled-background-color', 'field-disabled-text-color', 'field-focus-background-color',
    'field-focus-text-color', 'field-hover-background-color', 'field-hover-text-color',
    'field-placeholder-color', 'field-text-color', 'file-preview-background-color',
    'file-preview-text-color', 'header-background-color', 'highlight-background-norm',
    'interaction-ngc-control-strong', 'interaction-ngc-control-stronger',
    'interaction-ngc-secondary', 'interaction-ngc-secondary-active',
    'interaction-ngc-secondary-darker', 'interaction-ngc-secondary-darker-active',
    'interaction-ngc-secondary-darker-hover', 'interaction-ngc-secondary-hover',
    'interaction-norm', 'interaction-norm-contrast', 'interaction-norm-major-1',
    'interaction-norm-major-2', 'item-icon-background-color', 'link-active', 'link-hover',
    'link-norm', 'logo-text-product-color', 'logo-text-proton-color', 'modal-background-color',
    'modal-text-color', 'navigation-current-item-background-color',
    'navigation-current-item-text-color', 'navigation-item-count-background-color',
    'navigation-item-count-text-color', 'primary', 'primary-contrast',
    'promotion-background-end', 'promotion-background-start', 'promotion-interaction-hover',
    'promotion-text-color', 'promotion-text-weak', 'search-field-focus-background',
    'select-background-color', 'selection-background-color', 'selection-text-color',
    'shadow-primary-color', 'sidebar-background-color', 'text-disabled', 'text-hint',
    'text-invert', 'text-norm', 'text-promotion-bw-button', 'text-weak',
    'toolbar-background-color', 'toolbar-border-bottom-color', 'toolbar-separator-color',
    'toolbar-text-color', 'tooltip-background-color', 'tooltip-text-color', 'border-norm',
    'border-weak', 'border-strong', 'focus-ring',
];

export function applyOrigamiTheme(name: string) {
    const decls: string[] = [];
    let dark: boolean;
    let extraRules = '';
    const proton = PROTON_THEMES[name];
    if (proton) {
        // Proton's own themes: apply their var map verbatim, mirroring
        // plain <-> --optional-* counterparts the theme doesn't define.
        dark = proton.dark;
        const vars = proton.vars;
        for (const [k, v] of Object.entries(vars)) {
            decls.push(`${k}:${v} !important;`);
        }
        for (const [k, v] of Object.entries(vars)) {
            if (k.startsWith('--optional-')) {
                const plain = k.slice('--optional-'.length);
                if (!(plain in vars)) decls.push(`${plain}:${v} !important;`);
            } else if (!(`--optional-${k}` in vars)) {
                decls.push(`--optional-${k}:${v} !important;`);
            }
        }
        // Fill-ins: vars a theme doesn't define still carry Snow values
        // from the base theme's inline vars (e.g. Carbon defines no
        // --optional-email-item-*-background-color, so list rows stayed
        // white). Derive missing surfaces from the theme's own anchors.
        const anchor = (...names: string[]) => {
            for (const n of names) {
                const v = vars[n];
                if (v && !v.includes('var(')) return v;
            }
            return undefined;
        };
        const bgNorm = anchor('--background-norm', '--optional-background-norm');
        const pseudo: OrigamiThemeTokens = {
            bg: anchor('--optional-canvas-background', '--background-weak', '--background-lowered') ?? bgNorm ?? '#ffffff',
            raised: bgNorm ?? '#ffffff',
            elevated: anchor('--optional-background-elevated', '--background-elevated') ?? bgNorm ?? '#ffffff',
            sunken:
                anchor('--optional-background-lowered', '--background-lowered', '--background-weak') ??
                bgNorm ??
                '#ffffff',
            fg: anchor('--text-norm', '--optional-text-norm') ?? '#000000',
            muted: anchor('--text-weak', '--optional-text-weak', '--text-norm') ?? '#000000',
            subtle: anchor('--text-hint', '--text-disabled', '--text-weak', '--text-norm') ?? '#000000',
            border: anchor('--border-norm', '--optional-border-norm', '--border-weak') ?? '#888888',
            borderStrong: anchor('--border-strong', '--border-norm', '--optional-border-norm') ?? '#888888',
            accent: anchor('--primary', '--interaction-norm', '--optional-link-norm') ?? '#6d4aff',
            accentHover: anchor('--primary-major-1', '--interaction-norm-major-1', '--primary') ?? '#6d4aff',
            accentActive: anchor('--primary-major-2', '--interaction-norm-major-2', '--primary') ?? '#6d4aff',
            accentFg: anchor('--primary-contrast', '--interaction-norm-contrast') ?? '#ffffff',
            focus: anchor('--focus-ring', '--optional-link-norm', '--primary') ?? '#6d4aff',
            dark: proton.dark,
        };
        for (const base of THEME_VAR_NAMES) {
            if (base in vars || `--optional-${base}` in vars) continue;
            const value = themeVarValue(base, pseudo);
            if (!value) continue;
            decls.push(`--${base}:${value} !important;`);
            decls.push(`--optional-${base}:${value} !important;`);
        }
        // Proton web runs the NGC canvas layout: panels sit on the
        // canvas tone. Legacy .main paints --background-norm; point it
        // (and the settings area) at the theme's canvas color so the
        // reading pane blends into the canvas like Proton's.
        const canvas = vars['--optional-canvas-background'] ?? vars['--canvas-background'];
        if (canvas && canvas !== 'transparent' && !canvas.includes('var(')) {
            extraRules = `.main,.main-area-content,.main header{background-color:${canvas} !important}`;
        }
        // Native Proton themes are applied by Proton's own
        // ThemeProvider (driven by the userSettings Theme payload);
        // our var sheet would only fight its stylesheet with
        // hand-derived values. Clear it and let the provider govern.
        decls.length = 0;
        extraRules = '';
    } else {
        const t = ORIGAMI_THEMES[name] ?? ORIGAMI_THEMES.paper;
        dark = t.dark;
        for (const base of THEME_VAR_NAMES) {
            const value = themeVarValue(base, t);
            if (!value) continue;
            decls.push(`--${base}:${value} !important;`);
            decls.push(`--optional-${base}:${value} !important;`);
        }
    }
    // Proton's ThemeProvider writes vars inline on the .ui-standard
    // wrapper, which shadows :root values. An !important stylesheet
    // targeting both layers beats those inline writes.
    let style = document.getElementById('origami-theme-vars') as HTMLStyleElement | null;
    if (!style) {
        style = document.createElement('style');
        style.id = 'origami-theme-vars';
        document.head.appendChild(style);
    }
    style.textContent =
        `:root,body,.ui-standard,.ui-prominent{${decls.join('')}}` +
        `:root{color-scheme:${dark ? 'dark' : 'light'}}` +
        extraRules;
    try {
        localStorage.setItem('origami-theme', name);
    } catch {
        // storage unavailable (rare); theme still applies this session
    }
}

// ------------------------------------------------------- theme day/night
// Proton-style Day/Night theme slots with optional sync to the system
// color scheme. With sync off, the last manually applied theme
// (`origami-theme`) wins, matching Proton's ThemeModeSetting modes.

export function isDarkThemeName(name: string): boolean {
    return ORIGAMI_THEMES[name]?.dark ?? PROTON_THEMES[name]?.dark ?? false;
}

export interface OrigamiThemeSlots {
    day: string;
    night: string;
    sync: boolean;
}

export function getOrigamiThemeSlots(): OrigamiThemeSlots {
    const legacy = getOrigamiTheme();
    const legacyDark = isDarkThemeName(legacy);
    return {
        // Proton's defaults: Duotone ("Proton") by day, Carbon by night.
        day: getOrigamiPref<string>('theme-day', 'proton-duotone'),
        night: getOrigamiPref<string>('theme-night', legacyDark ? legacy : 'proton-carbon'),
        sync: getOrigamiPref<boolean>('theme-sync', false),
    };
}

export function resolveOrigamiTheme(): string {
    const { day, night, sync } = getOrigamiThemeSlots();
    if (!sync) {
        return getOrigamiTheme();
    }
    return window.matchMedia('(prefers-color-scheme: dark)').matches ? night : day;
}

export function setOrigamiThemeSlot(slot: 'day' | 'night', value: string) {
    setOrigamiPref(`theme-${slot}`, value);
}

export function setOrigamiThemeSync(on: boolean) {
    setOrigamiPref('theme-sync', on);
}

// Proton ThemeTypes indexes (packages/theme/constants.ts) for slot
// themes that are native Proton themes; Origami themes fall back to
// Snow (day) / Carbon (night) for the native provider underneath our
// var sheet.
const PROTON_THEME_TYPES: Record<string, number> = {
    'proton-duotone': 0,
    'proton-carbon': 1,
    'proton-snow': 2,
    'proton-monokai': 3,
    'proton-contrast-light': 4,
    'proton-legacy': 5,
    'proton-classic': 6,
    'proton-contrast-dark': 7,
};

export function protonThemeTypeOf(name: string, fallback: number): number {
    return PROTON_THEME_TYPES[name] ?? fallback;
}

/** ThemeSettingPayload for Proton's native ThemeProvider, derived from
 *  the day/night slots. Mode: 0 Auto, 1 Dark, 2 Light. */
export function nativeThemeSettingPayload(slots: OrigamiThemeSlots, applied: string) {
    return {
        Mode: slots.sync ? 0 : isDarkThemeName(applied) ? 1 : 2,
        LightTheme: protonThemeTypeOf(slots.day, 2),
        DarkTheme: protonThemeTypeOf(slots.night, 1),
        FontSize: 0,
        FontFace: 0,
        Features: 0,
    };
}

// ------------------------------------------------------------ account filter
// null = all accounts. Read by the list/count handlers below.

let accountFilterDbId: string | null = null;

export function setOrigamiAccountFilter(dbId: string | null) {
    accountFilterDbId = dbId;
    notifyOrigamiAccountsChanged();
}

export function getOrigamiAccountFilter(): string | null {
    return accountFilterDbId;
}

// --------------------------------------------------------------- date filter
// Calendar day/range filter: inclusive local day keys (YYYY-MM-DD), null = off.

export const ORIGAMI_DATE_FILTER_EVENT = 'origami:date-filter-changed';

let dateFilter: { startKey: string; endKey: string; begin: number; end: number } | null = null;

function dayStartMs(dayKey: string): number {
    const [year, month, day] = dayKey.split('-').map(Number);
    return new Date(year || 1970, (month || 1) - 1, day || 1, 0, 0, 0, 0).getTime();
}

/** Unix-second bounds for an inclusive local day or date range. */
export function origamiRangeBounds(startKey: string, endKey = startKey): { begin: number; end: number } {
    let first = startKey;
    let last = endKey;
    if (last < first) [first, last] = [last, first];
    const beginMs = dayStartMs(first);
    const endMs = new Date(dayStartMs(last)).setDate(new Date(dayStartMs(last)).getDate() + 1);
    return { begin: Math.floor(beginMs / 1000), end: Math.floor(endMs / 1000) };
}

export function origamiDayBounds(dayKey: string): { begin: number; end: number } {
    return origamiRangeBounds(dayKey, dayKey);
}

export function setOrigamiDateFilter(startKey: string | null, endKey?: string | null) {
    if (!startKey) {
        dateFilter = null;
    } else {
        let first = startKey;
        let last = endKey || startKey;
        if (last < first) [first, last] = [last, first];
        dateFilter = { startKey: first, endKey: last, ...origamiRangeBounds(first, last) };
    }
    try {
        window.dispatchEvent(new Event(ORIGAMI_DATE_FILTER_EVENT));
    } catch {
        // window unavailable (should not happen in renderer)
    }
}

export function getOrigamiDateFilter(): string | null {
    return dateFilter?.startKey ?? null;
}

export function getOrigamiDateRange(): { startKey: string; endKey: string } | null {
    return dateFilter ? { startKey: dateFilter.startKey, endKey: dateFilter.endKey } : null;
}

function filterByDate(envs: OrigamiEnvelope[]): OrigamiEnvelope[] {
    if (!dateFilter) return envs;
    const { begin, end } = dateFilter;
    return envs.filter((env) => {
        const time = envelopeTime(env);
        return time >= begin && time < end;
    });
}

// Warm the Rust display cache in the background for the visible list page and
// hovered rows. This keeps the first click on older/uncached mail a local hit.
const prefetchedKeys = new Set<string>();

function prefetchEnvelopes(envs: OrigamiEnvelope[]) {
    if (prefetchedKeys.size > 4000) prefetchedKeys.clear();
    const requests: { folderId: string; serverUid: number }[] = [];
    for (const env of envs) {
        const source = env.sources?.[0];
        if (!source) continue;
        const key = `${source.mailboxId}:${source.serverUid}`;
        if (prefetchedKeys.has(key)) continue;
        prefetchedKeys.add(key);
        requests.push({ folderId: source.mailboxId, serverUid: source.serverUid });
    }
    if (requests.length === 0) return;
    invoke('prefetch_messages', { requests }).catch(() => {});
}

export interface OrigamiDownloadProgress {
    total: number;
    downloaded: number;
    remaining: number;
    done: boolean;
    /** Remaining messages that could not be cached when the retry cap was hit. */
    failed?: number;
}

const MAX_STALLED_DOWNLOAD_ATTEMPTS = 3;

let downloadProgressState: OrigamiDownloadProgress | null = null;
const downloadProgressListeners = new Set<() => void>();
let downloadLoopStarted = false;
let downloadCancelled = false;
let downloadRunToken = 0;
let downloadTimer: ReturnType<typeof setTimeout> | null = null;
let downloadPollTimer: ReturnType<typeof setInterval> | null = null;

function stopDownloadPoll() {
    if (downloadPollTimer) {
        clearInterval(downloadPollTimer);
        downloadPollTimer = null;
    }
}

function setDownloadProgress(next: OrigamiDownloadProgress | null) {
    downloadProgressState = next;
    for (const listener of [...downloadProgressListeners]) {
        try {
            listener();
        } catch {
            // a subscriber must not break the downloader
        }
    }
}

export function getOrigamiDownloadProgress(): OrigamiDownloadProgress | null {
    return downloadProgressState;
}

export function subscribeOrigamiDownloadProgress(listener: () => void): () => void {
    downloadProgressListeners.add(listener);
    return () => {
        downloadProgressListeners.delete(listener);
    };
}

const downloadSleep = (ms: number) =>
    new Promise<void>((resolve) => {
        setTimeout(resolve, ms);
    });

function toDownloadProgress(status: any, fallbackTotal = 0, done = false): OrigamiDownloadProgress | null {
    if (!status) return null;
    const rawTotal = Number(status.total);
    const total = Number.isFinite(rawTotal) && rawTotal > 0 ? Math.round(rawTotal) : fallbackTotal;
    if (!Number.isFinite(total) || total <= 0) return null;
    const rawRemaining = Number(status.remaining);
    const remaining = Number.isFinite(rawRemaining)
        ? Math.max(0, Math.min(total, Math.round(rawRemaining)))
        : 0;
    const rawDownloaded = Number(status.downloaded);
    const downloaded = Number.isFinite(rawDownloaded)
        ? Math.max(0, Math.min(total, Math.round(rawDownloaded)))
        : Math.max(0, total - remaining);
    return { total, downloaded, remaining, done };
}

/** Progressively cache message bodies for offline use and local content
 *  search. Shows live progress through the Origami download toaster. */
export function startOrigamiDownload(resetFailures = false) {
    if (downloadLoopStarted) return;
    if (typeof window !== 'undefined' && (window as any).__ORIGAMI_E2E__) return;
    downloadCancelled = false;
    const token = ++downloadRunToken;
    downloadLoopStarted = true;
    const isActive = () => token === downloadRunToken && !downloadCancelled;
    const run = async () => {
        try {
            if (!isActive()) return;
            if (resetFailures) {
                await origamiInvoke('clear_prefetch_failures').catch(() => {});
                if (!isActive()) return;
            }
            const status = await invoke('download_progress').catch(() => null);
            if (!isActive()) return;
            const initial = toDownloadProgress(status);
            if (!initial || initial.remaining <= 0) return;
            let progress = initial;
            let stalledAttempts = 0;
            setDownloadProgress(progress);
            // A batch can take a few seconds on a slow IMAP connection. Poll the
            // lightweight progress counter while it runs so the toast keeps
            // moving instead of looking frozen between batch responses.
            let pollInFlight = false;
            const pollProgress = () => {
                if (pollInFlight || !isActive() || downloadProgressState?.done) return;
                pollInFlight = true;
                void invoke('download_progress')
                    .then((status) => {
                        if (!isActive() || downloadProgressState?.done) return;
                        const next = toDownloadProgress(status, progress.total);
                        if (
                            next &&
                            progress.remaining > 0 &&
                            next.downloaded >= progress.downloaded
                        ) {
                            progress = next;
                            setDownloadProgress(progress);
                        }
                    })
                    .catch(() => {})
                    .finally(() => {
                        pollInFlight = false;
                    });
            };
            downloadPollTimer = setInterval(pollProgress, 1_000);
            while (isActive() && progress.remaining > 0) {
                const beforeDownloaded = progress.downloaded;
                const result = await invoke('prefetch_history', { limit: 100 }).catch(() => null);
                if (!isActive()) break;
                const next = toDownloadProgress(result, progress.total);
                if (next) {
                    progress = next;
                    setDownloadProgress(progress);
                }
                if (progress.remaining <= 0) break;
                if (progress.downloaded > beforeDownloaded) {
                    stalledAttempts = 0;
                } else {
                    stalledAttempts += 1;
                    if (stalledAttempts >= MAX_STALLED_DOWNLOAD_ATTEMPTS) break;
                }
                const waitMs = !result || (result.failed && !result.cached) ? 10_000 : 100;
                await downloadSleep(waitMs);
            }
            if (!isActive()) return;
            stopDownloadPoll();
            if (progress.remaining <= 0) {
                const completed: OrigamiDownloadProgress = {
                    ...progress,
                    downloaded: progress.total,
                    remaining: 0,
                    done: true,
                };
                setDownloadProgress(completed);
                setTimeout(() => {
                    if (token === downloadRunToken && downloadProgressState?.done && !downloadProgressState.failed) {
                        setDownloadProgress(null);
                    }
                }, 2_500);
            } else if (stalledAttempts >= MAX_STALLED_DOWNLOAD_ATTEMPTS) {
                setDownloadProgress({
                    ...progress,
                    done: true,
                    failed: progress.remaining,
                });
            }
        } finally {
            if (token === downloadRunToken) {
                stopDownloadPoll();
                downloadLoopStarted = false;
            }
        }
    };
    downloadTimer = setTimeout(() => {
        downloadTimer = null;
        void run();
    }, 2_500);
}

export function stopOrigamiDownload() {
    downloadCancelled = true;
    downloadRunToken++;
    downloadLoopStarted = false;
    if (downloadTimer) {
        clearTimeout(downloadTimer);
        downloadTimer = null;
    }
    stopDownloadPoll();
    setDownloadProgress(null);
}

export function retryOrigamiDownload() {
    stopOrigamiDownload();
    startOrigamiDownload(true);
}

export type OrigamiUpdateStatus =
    | 'unavailable'
    | 'idle'
    | 'checking'
    | 'up_to_date'
    | 'available'
    | 'downloading'
    | 'installing'
    | 'installed'
    | 'failed';

export interface OrigamiUpdateState {
    supported: boolean;
    status: OrigamiUpdateStatus;
    currentVersion: string;
    latestVersion: string | null;
    releaseUrl: string | null;
    packageName: string | null;
    downloaded: number;
    total: number;
    error: string | null;
    command: string | null;
    dismissed: boolean;
}

function unavailableUpdateState(): OrigamiUpdateState {
    return {
        supported: false,
        status: 'unavailable',
        currentVersion: '',
        latestVersion: null,
        releaseUrl: null,
        packageName: null,
        downloaded: 0,
        total: 0,
        error: null,
        command: null,
        dismissed: false,
    };
}

const MIN_UPDATE_CHECK_MS = 1000;
let updateState: OrigamiUpdateState = unavailableUpdateState();
const updateStateListeners = new Set<() => void>();
let updateBridgeInitialized = false;
let updateBackgroundCheckStarted = false;
let activeCheckUntil = 0;
let deferredUpdateState: OrigamiUpdateState | null = null;
let deferredUpdateTimer: ReturnType<typeof setTimeout> | null = null;

function getShellBridge(): any {
    if (typeof window === 'undefined') return null;
    return (window as any).__ORIGAMI_SHELL__ ?? null;
}

function normalizeUpdateState(raw: any): OrigamiUpdateState {
    return {
        ...unavailableUpdateState(),
        ...(raw && typeof raw === 'object' ? raw : {}),
        supported: raw?.supported !== false,
    };
}

function setUpdateState(next: OrigamiUpdateState) {
    updateState = next;
    for (const listener of [...updateStateListeners]) {
        try {
            listener();
        } catch {
            // a subscriber must not break update state delivery
        }
    }
}

function applyIncomingUpdateState(raw: unknown) {
    if (!raw || typeof raw !== 'object') return;
    const next = normalizeUpdateState(raw);
    if (activeCheckUntil > 0 && next.status !== 'checking') {
        const remaining = activeCheckUntil - Date.now();
        if (remaining > 0) {
            deferredUpdateState = next;
            if (!deferredUpdateTimer) {
                deferredUpdateTimer = setTimeout(() => {
                    deferredUpdateTimer = null;
                    const deferred = deferredUpdateState;
                    deferredUpdateState = null;
                    activeCheckUntil = 0;
                    if (deferred) setUpdateState(deferred);
                }, remaining);
            }
            return;
        }
        activeCheckUntil = 0;
    }
    setUpdateState(next);
}

function updateErrorState(error: unknown): OrigamiUpdateState {
    const next: OrigamiUpdateState = {
        ...getOrigamiUpdateState(),
        status: 'failed',
        error: String((error as any)?.message ?? error),
        command: null,
    };
    setUpdateState(next);
    return next;
}

export function getOrigamiUpdateState(): OrigamiUpdateState {
    return updateState;
}

export function subscribeOrigamiUpdateState(listener: () => void): () => void {
    updateStateListeners.add(listener);
    return () => {
        updateStateListeners.delete(listener);
    };
}

export function startOrigamiUpdates(): void {
    const bridge = getShellBridge();
    if (!bridge || (!bridge.getUpdateState && !bridge.checkForUpdates)) return;
    if (!updateBridgeInitialized) {
        updateBridgeInitialized = true;
        if (typeof bridge.onUpdateState === 'function') {
            bridge.onUpdateState((raw: unknown) => {
                applyIncomingUpdateState(raw);
            });
        }
        if (typeof bridge.getUpdateState === 'function') {
            Promise.resolve(bridge.getUpdateState())
                .then((raw: unknown) => {
                    applyIncomingUpdateState(raw);
                })
                .catch(() => {});
        }
    }
    if (!updateBackgroundCheckStarted && typeof bridge.checkForUpdates === 'function') {
        updateBackgroundCheckStarted = true;
        Promise.resolve(bridge.checkForUpdates({ background: true }))
            .then((raw: unknown) => {
                applyIncomingUpdateState(raw);
            })
            .catch(() => {});
    }
}

export async function checkOrigamiUpdates(options: { background?: boolean } = {}): Promise<OrigamiUpdateState> {
    const bridge = getShellBridge();
    if (!bridge?.checkForUpdates) return getOrigamiUpdateState();

    activeCheckUntil = Date.now() + MIN_UPDATE_CHECK_MS;
    setUpdateState({
        ...getOrigamiUpdateState(),
        supported: true,
        status: 'checking',
        error: null,
    });

    let checkedState: OrigamiUpdateState | null = null;
    let error: unknown = null;
    try {
        const raw = await Promise.resolve(bridge.checkForUpdates(options ?? {}));
        if (raw && typeof raw === 'object') checkedState = normalizeUpdateState(raw);
    } catch (caught) {
        error = caught;
    }

    const remaining = activeCheckUntil - Date.now();
    if (remaining > 0) {
        await new Promise((resolve) => setTimeout(resolve, remaining));
    }

    if (deferredUpdateTimer) {
        clearTimeout(deferredUpdateTimer);
        deferredUpdateTimer = null;
    }
    const deferred = deferredUpdateState;
    deferredUpdateState = null;
    activeCheckUntil = 0;

    if (error) return updateErrorState(error);
    if (checkedState) setUpdateState(checkedState);
    else if (deferred) setUpdateState(deferred);
    return getOrigamiUpdateState();
}

export function installOrigamiUpdate(): Promise<OrigamiUpdateState> {
    const bridge = getShellBridge();
    if (!bridge?.installUpdate) return Promise.resolve(getOrigamiUpdateState());
    return Promise.resolve(bridge.installUpdate())
        .then((raw: unknown) => {
            if (raw && typeof raw === 'object') setUpdateState(normalizeUpdateState(raw));
            return getOrigamiUpdateState();
        })
        .catch((error: unknown) => updateErrorState(error));
}

export function dismissOrigamiUpdate(): Promise<void> {
    const bridge = getShellBridge();
    if (!bridge?.dismissUpdate) {
        setUpdateState({ ...getOrigamiUpdateState(), dismissed: true });
        return Promise.resolve();
    }
    return Promise.resolve(bridge.dismissUpdate())
        .then((raw: unknown) => {
            if (raw && typeof raw === 'object') {
                setUpdateState(normalizeUpdateState(raw));
            } else {
                setUpdateState({ ...getOrigamiUpdateState(), dismissed: true });
            }
        })
        .catch(() => {
            setUpdateState({ ...getOrigamiUpdateState(), dismissed: true });
        });
}

export function restartOrigami(): Promise<void> {
    const bridge = getShellBridge();
    if (!bridge?.restartApp) return Promise.resolve();
    return Promise.resolve(bridge.restartApp())
        .then(() => undefined)
        .catch(() => undefined);
}

export function copyOrigamiUpdateCommand(command: string): Promise<boolean> {
    const bridge = getShellBridge();
    if (!bridge?.copyText) return Promise.resolve(false);
    try {
        return Promise.resolve(bridge.copyText(String(command ?? '')))
            .then(() => true)
            .catch(() => false);
    } catch {
        return Promise.resolve(false);
    }
}

export function openOrigamiRelease(url: string): Promise<boolean> {
    const bridge = getShellBridge();
    if (!bridge?.openExternal) return Promise.resolve(false);
    const target = String(url ?? '');
    if (!/^https?:\/\//i.test(target)) return Promise.resolve(false);
    try {
        return Promise.resolve(bridge.openExternal(target))
            .then((result: unknown) => result !== false)
            .catch(() => false);
    } catch {
        return Promise.resolve(false);
    }
}

export function origamiPrefetchElement(element: { ID?: string; ConversationID?: string } | undefined) {
    const id = element?.ID;
    if (!id) return;
    void loadState()
        .then((state) => {
            const matches = [...state.envelopeById.values()].filter(
                (env) => env.id === id || env.id === element?.ConversationID || (env.threadId ?? env.id) === id,
            );
            if (matches.length > 0) prefetchEnvelopes(matches.slice(0, 4));
        })
        .catch(() => {});
}

function filterByAccount(state: BridgeState, envs: OrigamiEnvelope[]): OrigamiEnvelope[] {
    if (!accountFilterDbId) return envs;
    const folderAccount = new Map(state.folders.map((f) => [f.id, f.accountId]));
    return envs.filter((e) => folderAccount.get(e.mailboxId) === accountFilterDbId);
}

// -------------------------------------------------------------------- state

interface CategoryOverrides {
    messages: Map<string, CategoryLabelId>;
    threads: Map<string, CategoryLabelId>;
    subjects: Map<string, CategoryLabelId>;
}

interface BridgeState {
    accounts: OrigamiAccount[];
    folders: OrigamiMailbox[];
    envelopeById: Map<string, OrigamiEnvelope>;
    labelByMailboxId: Map<string, string>;
    mailboxByLabelId: Map<string, string[]>;
    localLabels: LocalLabel[];
    labelAssignments: Record<string, string[]>;
    categoryOverrides: CategoryOverrides;
    storageUsed: number;
    // Drafts created in the composer (Proton-shaped Message payloads),
    // keyed by server ID assigned in the create-draft handler.
    localDrafts: Map<string, any>;
    // Composer attachments uploaded this session, keyed by message ID.
    // Bytes live here until the next draft save/send folds them in.
    composerAttachments: Map<string, ComposerAttachment[]>;
}

interface ComposerAttachment {
    id: string;
    name: string;
    mime: string;
    size: number;
    dataBase64: string;
    contentId: string;
}

let statePromise: Promise<BridgeState> | null = null;

const SYSTEM_LABELS: Record<string, { id: string; name: string; role: string }> = {
    Inbox: { id: '0', name: 'Inbox', role: 'Inbox' },
    Drafts: { id: '8', name: 'Drafts', role: 'Drafts' },
    Sent: { id: '7', name: 'Sent', role: 'Sent' },
    Archive: { id: '6', name: 'Archive', role: 'Archive' },
    Junk: { id: '4', name: 'Spam', role: 'Junk' },
    Trash: { id: '3', name: 'Trash', role: 'Trash' },
};
const ALL_DRAFTS_ID = '1';
const ALL_SENT_ID = '2';
const ALL_MAIL_ID = '5';
const ALL_MAIL_MEMBER_LABELS = [
    SYSTEM_LABELS.Inbox.id,
    SYSTEM_LABELS.Archive.id,
    SYSTEM_LABELS.Sent.id,
    SYSTEM_LABELS.Drafts.id,
];
const STARRED_ID = '10';

const CATEGORY_PRIMARY_ID = '24';
const CATEGORY_SOCIAL_ID = '20';
const CATEGORY_PROMOTIONS_ID = '21';
const CATEGORY_NEWSLETTERS_ID = '25';
const CATEGORY_UPDATES_ID = '22';
const CATEGORY_TRANSACTIONS_ID = '26';
type CategoryLabelId = '24' | '20' | '21' | '25';
const CATEGORY_LABEL_ID_SET = new Set([
    CATEGORY_PRIMARY_ID,
    CATEGORY_SOCIAL_ID,
    CATEGORY_PROMOTIONS_ID,
    CATEGORY_NEWSLETTERS_ID,
    CATEGORY_UPDATES_ID,
    CATEGORY_TRANSACTIONS_ID,
    '23',
]);

const CATEGORY_SOCIAL_PATTERNS = [
    'facebook.com',
    'facebookmail.com',
    'instagram.com',
    'twitter.com',
    'linkedin.com',
    'pinterest.com',
    'pinterestmail.com',
    'reddit.com',
    'tiktok.com',
    'youtube.com',
    'discord.com',
    'discordapp.com',
    'telegram.org',
    'telegram.me',
    'whatsapp.',
    'snapchat.com',
    'quora.com',
    'meetup.com',
    'nextdoor.com',
    'strava.com',
    'goodreads.com',
    'threads.net',
    'bsky.app',
    'mastodon',
    'flickr.com',
    'vimeo.com',
    'twitch.tv',
    'tumblr.com',
    '@x.com',
];
const CATEGORY_NEWSLETTER_PATTERNS = [
    'newsletter',
    'digest',
    'briefing',
    'bulletin',
    'substack.com',
    'mailchi.mp',
    'mailchimp',
    'beehiiv',
    'convertkit',
    'tinyletter',
    'buttondown',
    'ghost.io',
    'weekly roundup',
    'weekly update',
    'daily brief',
    'this week in',
    'morning brew',
];
const CATEGORY_PROMOTION_PATTERNS = [
    'promo',
    'marketing',
    'offers@',
    'deals@',
    'sales@',
    'shop@',
    'store@',
    '% off',
    'sale',
    'discount',
    'coupon',
    'voucher',
    'free shipping',
    'limited time',
    'shop now',
    'buy now',
    'clearance',
    'black friday',
    'cyber monday',
    'save up to',
    'special offer',
    'special price',
    'new arrivals',
    'exclusive deal',
    'giveaway',
    'deal of the day',
    'lowest price',
    'flash sale',
    'boxing day',
    'free delivery',
    'savings',
];
const CATEGORY_TRANSACTIONAL_PATTERNS = [
    'order delivery',
    'order #',
    'order number',
    'order confirmation',
    'order shipped',
    'order dispatched',
    'order status',
    'your order',
    'out for delivery',
    'delivery confirmation',
    'delivery update',
    'delivery date',
    'estimated delivery',
    'your delivery',
    'has shipped',
    'has been shipped',
    'tracking number',
    'tracking link',
    'track your',
    'tax invoice',
    'receipt',
    'payment successful',
    'payment received',
    'refund',
    'return request',
    'verification code',
    'one-time code',
    'password reset',
    'security alert',
    'booking confirmation',
    'reservation confirmation',
    'itinerary',
    'e-ticket',
];

function emptyCategoryOverrides(): CategoryOverrides {
    return { messages: new Map(), threads: new Map(), subjects: new Map() };
}

function normalizeCategorySubject(subject: string): string {
    return subject.trim().replace(/\s+/g, ' ').toLowerCase();
}

function categorySubjectRuleKey(accountId: string, sender: string, subject: string): string | null {
    const senderAddr = sender.trim().toLowerCase();
    const normalizedSubject = normalizeCategorySubject(subject);
    if (!senderAddr || !normalizedSubject) return null;
    return `${accountId}:${senderAddr}|${normalizedSubject}`;
}

function parseCategoryOverrides(rows: any[]): CategoryOverrides {
    const overrides = emptyCategoryOverrides();
    for (const row of rows ?? []) {
        if (!Array.isArray(row)) continue;
        const [scope, key, value] = row;
        const category =
            value === CATEGORY_PRIMARY_ID ||
            value === CATEGORY_SOCIAL_ID ||
            value === CATEGORY_PROMOTIONS_ID ||
            value === CATEGORY_NEWSLETTERS_ID
                ? (value as CategoryLabelId)
                : null;
        if (!category) continue;
        if (scope === 'message') overrides.messages.set(String(key), category);
        else if (scope === 'thread') overrides.threads.set(String(key), category);
        else if (scope === 'subject') overrides.subjects.set(String(key), category);
    }
    return overrides;
}

async function refreshCategoryOverrides(state: BridgeState) {
    const rows: any[] = (await invoke('category_overrides').catch(() => [])) ?? [];
    state.categoryOverrides = parseCategoryOverrides(rows);
}

export const ORIGAMI_CATEGORY_OVERRIDES_EVENT = 'origami:category-overrides-changed';
export const ORIGAMI_MAILBOX_CHANGED_EVENT = 'origami:mailbox-changed';

export function notifyOrigamiMailboxChanged() {
    try {
        window.dispatchEvent(new Event(ORIGAMI_MAILBOX_CHANGED_EVENT));
    } catch {
        // window unavailable (should not happen in renderer)
    }
}

export function notifyOrigamiCategoryOverridesChanged() {
    try {
        window.dispatchEvent(new Event(ORIGAMI_CATEGORY_OVERRIDES_EVENT));
    } catch {
        // window unavailable (should not happen in renderer)
    }
}

export async function refreshOrigamiCategoryOverrides() {
    const state = await loadState();
    await refreshCategoryOverrides(state);
    notifyOrigamiCategoryOverridesChanged();
}

export interface OrigamiOutboxEntry {
    id: number;
    kind: string;
    detail: string;
    createdAt: number;
    attempts: number;
    lastError?: string | null;
    failedAt?: number | null;
}

export interface OrigamiSendFailure {
    accountId: string;
    accountName: string;
    entries: OrigamiOutboxEntry[];
}

let sendFailures: OrigamiSendFailure[] = [];
const sendFailureListeners = new Set<() => void>();
interface PendingSentSnapshot {
    message: any;
    attachments: ComposerAttachment[];
    accountId?: string;
}
interface PendingSendOutcome {
    accountId: string;
    delivered: boolean;
    terminal: boolean;
    error?: string | null;
}
const pendingSentDrafts = new Map<number, PendingSentSnapshot>();
const earlySendOutcomes = new Map<number, PendingSendOutcome>();
const pendingSendRegistrations = new Map<number, Promise<boolean>>();
const settledSendEntries = new Set<number>();
const sendEntryTasks = new Map<number, Promise<void>>();
const legacyPendingSentDrafts = new Map<string, PendingSentSnapshot>();
let snapshotsLoaded = false;
let snapshotsLoadPromise: Promise<void> | null = null;
const RESTORED_SEND_STORAGE = 'origami-restored-send-drafts';
const restoredDraftByEntry = new Map<number, string>();
try {
    const stored = JSON.parse(localStorage.getItem(RESTORED_SEND_STORAGE) || '{}');
    if (stored && typeof stored === 'object') {
        for (const [entryId, draftId] of Object.entries(stored)) {
            const numericId = Number(entryId);
            if (
                Number.isFinite(numericId) &&
                numericId > 0 &&
                typeof draftId === 'string' &&
                draftId
            ) {
                restoredDraftByEntry.set(numericId, draftId);
            }
        }
    }
} catch {
    // ignore corrupt/unavailable storage; restored drafts remain in place
}
let sidecarEventsBound = false;
let syncMailboxRefreshTimer: ReturnType<typeof setTimeout> | null = null;
let syncMailboxRefreshAgain = false;
const outboxRefreshTimers = new Map<string, ReturnType<typeof setTimeout>>();

function setSendFailures(next: OrigamiSendFailure[]) {
    sendFailures = next;
    for (const listener of [...sendFailureListeners]) {
        try {
            listener();
        } catch {
            // a subscriber must not break send-failure delivery
        }
    }
}

export function getOrigamiSendFailures(): OrigamiSendFailure[] {
    return sendFailures;
}

export function subscribeOrigamiSendFailures(listener: () => void): () => void {
    sendFailureListeners.add(listener);
    return () => {
        sendFailureListeners.delete(listener);
    };
}

function persistRestoredDraftMap() {
    try {
        const payload = Object.fromEntries(
            [...restoredDraftByEntry.entries()].map(([entryId, draftId]) => [
                String(entryId),
                draftId,
            ])
        );
        if (Object.keys(payload).length === 0) {
            localStorage.removeItem(RESTORED_SEND_STORAGE);
        } else {
            localStorage.setItem(RESTORED_SEND_STORAGE, JSON.stringify(payload));
        }
    } catch {
        // ignore quota/unavailable storage
    }
}

function rememberRestoredDraft(entryId: number, draftId: string) {
    restoredDraftByEntry.set(entryId, draftId);
    persistRestoredDraftMap();
}

function forgetRestoredDraft(entryId: number) {
    restoredDraftByEntry.delete(entryId);
    persistRestoredDraftMap();
}

function rememberEarlyOutcome(entryId: number, outcome: PendingSendOutcome) {
    earlySendOutcomes.set(entryId, outcome);
    if (earlySendOutcomes.size > 200) {
        const oldest = earlySendOutcomes.keys().next().value;
        if (oldest !== undefined) earlySendOutcomes.delete(oldest);
    }
}

async function ensurePendingSnapshotsLoaded() {
    if (snapshotsLoaded) return;
    if (snapshotsLoadPromise) return snapshotsLoadPromise;
    snapshotsLoadPromise = (async () => {
        try {
            const rows = await origamiInvoke('list_send_snapshots');
            if (Array.isArray(rows)) {
                for (const row of rows) {
                    const entryId = Number(row?.entryId);
                    const snapshot = row?.snapshot;
                    if (!Number.isFinite(entryId) || entryId <= 0) continue;
                    if (snapshot && typeof snapshot === 'object' && snapshot.message) {
                        pendingSentDrafts.set(entryId, snapshot as PendingSentSnapshot);
                    }
                }
            }
            snapshotsLoaded = true;
        } catch (error) {
            logRoute(`list_send_snapshots failed ${String(error)}`);
        } finally {
            snapshotsLoadPromise = null;
        }
    })();
    return snapshotsLoadPromise;
}

async function loadPendingSnapshot(entryId: number): Promise<PendingSentSnapshot | null> {
    const registration = pendingSendRegistrations.get(entryId);
    if (registration) {
        await registration.catch(() => false);
    }
    const existing = pendingSentDrafts.get(entryId);
    if (existing) return existing;
    await ensurePendingSnapshotsLoaded();
    return pendingSentDrafts.get(entryId) ?? null;
}

async function savePendingSnapshot(
    entryId: number,
    snapshot: PendingSentSnapshot
): Promise<boolean> {
    try {
        await origamiInvoke('save_send_snapshot', { entryId, snapshot });
        pendingSentDrafts.set(entryId, snapshot);
        return true;
    } catch (error) {
        logRoute(`save_send_snapshot failed ${String(error)}`);
        return false;
    }
}

async function removePendingSnapshot(entryId: number): Promise<boolean> {
    pendingSentDrafts.delete(entryId);
    try {
        await origamiInvoke('delete_send_snapshot', { entryId });
        return true;
    } catch (error) {
        logRoute(`delete_send_snapshot failed ${String(error)}`);
        return false;
    }
}

function runSendEntryTask(entryId: number, task: () => Promise<void>): Promise<void> {
    const previous = sendEntryTasks.get(entryId) ?? Promise.resolve();
    let next: Promise<void>;
    next = previous
        .catch(() => {})
        .then(task)
        .catch((error) => {
            logRoute(`send entry ${entryId} handling failed ${String(error)}`);
        })
        .finally(() => {
            if (sendEntryTasks.get(entryId) === next) sendEntryTasks.delete(entryId);
        });
    sendEntryTasks.set(entryId, next);
    return next;
}

function registerPendingSnapshot(
    entryId: number,
    snapshot: PendingSentSnapshot
): Promise<boolean> {
    const task = savePendingSnapshot(entryId, snapshot);
    pendingSendRegistrations.set(entryId, task);
    void task.then((saved) => {
        if (pendingSendRegistrations.get(entryId) === task) {
            pendingSendRegistrations.delete(entryId);
        }
        if (!saved) {
            earlySendOutcomes.delete(entryId);
            return;
        }
        const early = earlySendOutcomes.get(entryId);
        if (!early) return;
        earlySendOutcomes.delete(entryId);
        void runSendEntryTask(entryId, async () => {
            const stored = await loadPendingSnapshot(entryId);
            if (stored) await applyPendingSendOutcome(entryId, early, stored);
        });
    });
    return task;
}

async function applyPendingSendOutcome(
    entryId: number,
    outcome: PendingSendOutcome,
    snapshot?: PendingSentSnapshot
) {
    if (outcome.delivered) {
        if (snapshot || (await loadPendingSnapshot(entryId))) {
            await removePendingSnapshot(entryId);
        }
        const restoredId = restoredDraftByEntry.get(entryId);
        if (restoredId) await removeRestoredDraft(entryId, restoredId);
        settledSendEntries.add(entryId);
        return;
    }
    if (!outcome.terminal) return;
    const stored = snapshot ?? (await loadPendingSnapshot(entryId));
    if (!stored) return;
    const restoredId = await restoreDraftFromSnapshot(stored, entryId);
    if (!restoredId) return;
    rememberRestoredDraft(entryId, restoredId);
    settledSendEntries.add(entryId);
    await removePendingSnapshot(entryId);
}

async function removeRestoredDraft(entryId: number, draftId: string) {
    cancelComposerDraftSync(draftId);
    try {
        const state = await loadState();
        state.localDrafts.delete(draftId);
        state.composerAttachments.delete(draftId);
        state.envelopeById.delete(draftId);
        queueDraftListEvent(EVENT_ACTION_DELETE, { ID: draftId });
        notifyOrigamiMailboxChanged();
    } catch (error) {
        logRoute(`restored draft state cleanup failed ${String(error)}`);
    }
    try {
        await invoke('delete_composer_draft', { id: draftId });
        forgetRestoredDraft(entryId);
    } catch (error) {
        logRoute(`delete restored draft failed ${String(error)}`);
    }
}

export async function refreshOrigamiSendFailures(accountId?: string): Promise<void> {
    await ensurePendingSnapshotsLoaded();
    let accountsRaw: any[];
    try {
        accountsRaw = (await origamiInvoke('list_accounts')) ?? [];
    } catch {
        // account list unavailable (e.g. fixture/browser harness); keep last state
        return;
    }
    const list = Array.isArray(accountsRaw) ? accountsRaw : [];
    const knownByAccount = new Map(sendFailures.map((item) => [item.accountId, item]));
    const ids = accountId
        ? [accountId]
        : list.map((account) => String(account?.id ?? '')).filter(Boolean);
    const groups: OrigamiSendFailure[] = [];
    const seenEntryIds = new Set<number>();
    let allOutboxesFetched = true;
    for (const id of ids) {
        const account = list.find((item) => String(item?.id ?? '') === id);
        let rows: any[];
        try {
            rows = (await origamiInvoke('list_outbox', { accountId: id })) ?? [];
        } catch {
            allOutboxesFetched = false;
            // Preserve known failures when the fetch fails for an account
            // that still exists; removed accounts must not stick forever.
            const accountStillExists = list.some(
                (item) => String(item?.id ?? '') === id
            );
            const known = knownByAccount.get(id);
            if (known && accountStillExists) groups.push(known);
            continue;
        }
        const allRows = Array.isArray(rows) ? rows : [];
        for (const row of allRows) {
            const rowId = Number(row?.id);
            if (Number.isFinite(rowId) && rowId > 0) seenEntryIds.add(rowId);
        }
        const entries = allRows.filter(
            (row) => row && row.kind === 'Send' && row.failedAt !== null && row.failedAt !== undefined
        );
        if (entries.length > 0) {
            const known = knownByAccount.get(id);
            groups.push({
                accountId: id,
                accountName: String(account?.name || account?.email || known?.accountName || id),
                entries,
            });
            for (const entry of entries) {
                const entryId = Number(entry.id);
                if (!Number.isFinite(entryId) || entryId <= 0) continue;
                void runSendEntryTask(entryId, async () => {
                    const snapshot = await loadPendingSnapshot(entryId);
                    if (!snapshot) return;
                    await applyPendingSendOutcome(
                        entryId,
                        { accountId: id, delivered: false, terminal: true },
                        snapshot
                    );
                });
            }
        }
    }
    if (!accountId && allOutboxesFetched && ids.length > 0) {
        // A send that completed while the renderer/app was closed has no
        // outbox row anymore; drop its durable snapshot (and attachments).
        for (const entryId of [...pendingSentDrafts.keys()]) {
            if (seenEntryIds.has(entryId) || pendingSendRegistrations.has(entryId)) continue;
            void runSendEntryTask(entryId, async () => {
                await removePendingSnapshot(entryId);
                settledSendEntries.add(entryId);
            });
        }
        // Retry cleanup for restored drafts whose earlier delete failed and
        // whose outbox row is now gone (usually a successful retry).
        for (const [entryId, draftId] of [...restoredDraftByEntry.entries()]) {
            if (seenEntryIds.has(entryId)) continue;
            void runSendEntryTask(entryId, async () => {
                await removeRestoredDraft(entryId, draftId);
            });
        }
    }
    if (accountId) {
        // Preserve failures for other accounts when refreshing just one.
        const others = sendFailures.filter((item) => item.accountId !== accountId);
        const next = [...others, ...groups].sort((a, b) => a.accountId.localeCompare(b.accountId));
        setSendFailures(next);
    } else {
        setSendFailures(groups);
    }
}

export async function retryOrigamiSendFailure(accountId: string, id: number): Promise<void> {
    const previousGroup = sendFailures.find((group) => group.accountId === accountId);
    const previousEntry = previousGroup?.entries.find((entry) => entry.id === id) ?? null;
    let retryFailed = false;
    try {
        await origamiInvoke('retry_outbox', { accountId, entryId: id });
    } catch (error) {
        retryFailed = true;
        logRoute(`retry outbox failed ${String(error)}`);
    }
    await refreshOrigamiSendFailures(accountId);
    if (retryFailed && previousEntry) {
        const stillVisible = sendFailures.some((group) =>
            group.entries.some((entry) => entry.id === id)
        );
        if (!stillVisible) {
            const existingGroup = sendFailures.find((group) => group.accountId === accountId);
            if (existingGroup) {
                setSendFailures(
                    sendFailures.map((group) =>
                        group.accountId === accountId
                            ? {
                                  ...group,
                                  entries: [...group.entries, previousEntry].sort((a, b) => a.id - b.id),
                              }
                            : group
                    )
                );
            } else {
                setSendFailures(
                    [
                        ...sendFailures,
                        {
                            accountId,
                            accountName: previousGroup?.accountName || accountId,
                            entries: [previousEntry],
                        },
                    ].sort((a, b) => a.accountId.localeCompare(b.accountId))
                );
            }
        }
    }
}

export async function discardOrigamiSendFailure(accountId: string, id: number): Promise<void> {
    try {
        await origamiInvoke('discard_outbox_entry', { id });
        await removePendingSnapshot(id);
        settledSendEntries.add(id);
    } catch (error) {
        logRoute(`discard outbox entry failed ${String(error)}`);
    }
    await refreshOrigamiSendFailures(accountId);
}

export function startOrigamiSendFailures(): void {
    startOrigamiSidecarEvents();
    void refreshOrigamiSendFailures();
}

function scheduleMailboxRefreshFromSync() {
    if (syncMailboxRefreshTimer) {
        syncMailboxRefreshAgain = true;
        return;
    }
    syncMailboxRefreshTimer = setTimeout(async () => {
        syncMailboxRefreshTimer = null;
        try {
            const state = await loadState();
            await refreshFolders(state);
        } catch {
            // keep cached folders if the core is unavailable
        }
        notifyOrigamiMailboxChanged();
        if (syncMailboxRefreshAgain) {
            syncMailboxRefreshAgain = false;
            scheduleMailboxRefreshFromSync();
        }
    }, 150);
}

function scheduleOutboxFailureRefresh(accountId?: string, delay = 100) {
    const key = accountId ?? '*';
    if (outboxRefreshTimers.has(key)) return;
    const timer = setTimeout(() => {
        outboxRefreshTimers.delete(key);
        void refreshOrigamiSendFailures(accountId);
    }, delay);
    outboxRefreshTimers.set(key, timer);
}

function handleOrigamiSidecarEvent(event: any) {
    if (!event || typeof event !== 'object') return;
    const type = String(event.type ?? '');
    if (type === 'resync') {
        scheduleMailboxRefreshFromSync();
        void refreshOrigamiSendFailures();
        return;
    }
    if (type === 'outboxChanged') {
        scheduleOutboxFailureRefresh(
            typeof event.accountId === 'string' ? event.accountId : undefined,
            150
        );
        scheduleMailboxRefreshFromSync();
        return;
    }
    if (type === 'sendFinished') {
        const accountId = typeof event.accountId === 'string' ? event.accountId : '';
        const rawEntryId = Number(event.entryId);
        const entryId = Number.isFinite(rawEntryId) && rawEntryId > 0 ? rawEntryId : null;
        const outcome: PendingSendOutcome = {
            accountId,
            delivered: event.delivered === true,
            terminal: event.terminal === true,
            error: typeof event.error === 'string' ? event.error : null,
        };
        if (entryId !== null) {
            if (pendingSendRegistrations.has(entryId)) {
                rememberEarlyOutcome(entryId, outcome);
            } else {
                void runSendEntryTask(entryId, async () => {
                    const snapshot = await loadPendingSnapshot(entryId);
                    if (snapshot) {
                        await applyPendingSendOutcome(entryId, outcome, snapshot);
                        return;
                    }
                    const restoredId = restoredDraftByEntry.get(entryId);
                    if (restoredId) {
                        if (outcome.delivered) {
                            await removeRestoredDraft(entryId, restoredId);
                            settledSendEntries.add(entryId);
                        }
                        return;
                    }
                    if (settledSendEntries.has(entryId)) return;
                    rememberEarlyOutcome(entryId, outcome);
                });
            }
        } else if (accountId) {
            const snapshot = legacyPendingSentDrafts.get(accountId);
            if (snapshot) {
                if (outcome.delivered || outcome.terminal) {
                    legacyPendingSentDrafts.delete(accountId);
                }
                void applySnapshotOutcome(snapshot, outcome);
            }
        }
        if (outcome.delivered === false && outcome.terminal) {
            scheduleOutboxFailureRefresh(accountId || undefined, 100);
        }
        scheduleMailboxRefreshFromSync();
        return;
    }
    if (type === 'folderSynced') {
        const stats = event.stats ?? {};
        if (
            (Number(stats.added) || 0) === 0 &&
            (Number(stats.changed) || 0) === 0 &&
            (Number(stats.removed) || 0) === 0
        ) {
            return;
        }
        scheduleMailboxRefreshFromSync();
        return;
    }
    if (
        type === 'newEnvelope' ||
        type === 'flagsChanged' ||
        type === 'accountSynced' ||
        type === 'rulesApplied' ||
        type === 'error'
    ) {
        scheduleMailboxRefreshFromSync();
    }
}

export function startOrigamiSidecarEvents(): void {
    if (sidecarEventsBound) return;
    const bridge = getShellBridge();
    if (!bridge || typeof bridge.onSidecarEvent !== 'function') return;
    sidecarEventsBound = true;
    bridge.onSidecarEvent(handleOrigamiSidecarEvent);
}

function categoryForEnvelope(state: BridgeState, env: OrigamiEnvelope): CategoryLabelId {
    const folderId = env.sources[0]?.mailboxId ?? env.mailboxId;
    const accountId = state.folders.find((folder) => folder.id === folderId)?.accountId;
    if (accountId) {
        const rawMessageId = env.messageId?.trim();
        const normalizedMessageId = rawMessageId
            ? rawMessageId.replace(/^<+/, '').replace(/>+$/, '')
            : '';
        const messageKey = `${accountId}:${normalizedMessageId || env.id}`;
        const messageOverride = state.categoryOverrides.messages.get(messageKey);
        if (messageOverride) return messageOverride;
        if (env.threadId) {
            const threadOverride = state.categoryOverrides.threads.get(`${accountId}:${env.threadId}`);
            if (threadOverride) return threadOverride;
        }
        if (state.categoryOverrides.subjects.size > 0) {
            const senderAddr = env.from[0]?.addr;
            if (senderAddr) {
                const subjectKey = categorySubjectRuleKey(accountId, senderAddr, env.subject);
                const subjectOverride = subjectKey
                    ? state.categoryOverrides.subjects.get(subjectKey)
                    : undefined;
                if (subjectOverride) return subjectOverride;
            }
        }
    }
    const text = `${env.from.map((f) => `${f.name ?? ''} ${f.addr}`).join(' ')} ${env.subject}`.toLowerCase();
    const has = (patterns: string[]) => patterns.some((pattern) => text.includes(pattern));
    if (has(CATEGORY_SOCIAL_PATTERNS)) return CATEGORY_SOCIAL_ID;
    if (has(CATEGORY_NEWSLETTER_PATTERNS)) return CATEGORY_NEWSLETTERS_ID;
    if (has(CATEGORY_TRANSACTIONAL_PATTERNS)) return CATEGORY_PRIMARY_ID;
    if (has(CATEGORY_PROMOTION_PATTERNS)) return CATEGORY_PROMOTIONS_ID;
    return CATEGORY_PRIMARY_ID;
}

function categoryLabels() {
    const overrides = getOrigamiPref<Record<string, Record<string, any>>>('category-settings', {});
    const definitions = [
        { ID: CATEGORY_PRIMARY_ID, Name: 'Primary', Display: 1, Notify: 1, Order: 5 },
        { ID: CATEGORY_SOCIAL_ID, Name: 'Social', Display: 1, Notify: 0, Order: 6 },
        { ID: CATEGORY_PROMOTIONS_ID, Name: 'Promotions', Display: 1, Notify: 0, Order: 7 },
        { ID: CATEGORY_NEWSLETTERS_ID, Name: 'Newsletters', Display: 1, Notify: 0, Order: 8 },
        { ID: CATEGORY_UPDATES_ID, Name: 'Updates', Display: 0, Notify: 0, Order: 9 },
        { ID: CATEGORY_TRANSACTIONS_ID, Name: 'Transactions', Display: 0, Notify: 0, Order: 10 },
    ];
    return definitions.map((definition) => ({
        ...definition,
        Color: '#888888',
        Type: 4,
        Path: '',
        Priority: 0,
        ...(overrides[definition.ID] ?? {}),
        ID: definition.ID,
    }));
}

async function loadState(): Promise<BridgeState> {
    if (!statePromise) {
        statePromise = (async () => {
            const accounts: OrigamiAccount[] = (await invoke('list_accounts')) ?? [];
            const folders: OrigamiMailbox[] = (await invoke('list_folders', { accountDbId: null })) ?? [];
            const usage = await invoke('storage_usage').catch(() => null);
            const storageUsed = Number(usage?.usedBytes) || 0;
            const overrideRows: any[] = (await invoke('category_overrides').catch(() => [])) ?? [];
            const categoryOverrides = parseCategoryOverrides(overrideRows);
            const labelByMailboxId = new Map<string, string>();
            const mailboxByLabelId = new Map<string, string[]>();
            const push = (labelId: string, mailboxId: string) => {
                labelByMailboxId.set(mailboxId, labelId);
                const arr = mailboxByLabelId.get(labelId) ?? [];
                arr.push(mailboxId);
                mailboxByLabelId.set(labelId, arr);
            };
            for (const folder of folders) {
                const system = SYSTEM_LABELS[folder.role];
                if (system) {
                    push(system.id, folder.id);
                } else {
                    push(`origami:${folder.id}`, folder.id);
                }
            }
            const state: BridgeState = {
                accounts,
                folders,
                envelopeById: new Map(),
                labelByMailboxId,
                mailboxByLabelId,
                localDrafts: new Map(),
                composerAttachments: new Map(),
                localLabels: getOrigamiPref<LocalLabel[]>('local-labels', []),
                labelAssignments: getOrigamiPref<Record<string, string[]>>('label-assignments', {}),
                categoryOverrides,
                storageUsed,
            };
            await migrateLegacyLabelAssignments(state);
            return state;
        })();
    }
    return statePromise;
}

function primaryAccount(state: BridgeState): OrigamiAccount {
    return (
        state.accounts[0] ?? { id: 'acc-1', dbId: 'db-1', name: 'Origami User', email: 'me@example.org' }
    );
}

export function fakeUser(state: BridgeState) {
    const primary = primaryAccount(state);
    const usedSpace = state.storageUsed || 0;
    const maxSpace = getStorageLimitBytes();
    return {
        ID: 'origami-user',
        Name: primary.name,
        DisplayName: primary.name,
        Email: primary.email,
        Role: 0,
        Type: 0,
        Currency: 'USD',
        Credit: 0,
        UsedSpace: usedSpace,
        UsedBaseSpace: usedSpace,
        UsedDriveSpace: 0,
        MaxSpace: maxSpace,
        MaxBaseSpace: maxSpace,
        MaxDriveSpace: maxSpace,
        MaxUpload: 0,
        NumAI: 0,
        NumLumo: 0,
        Private: 0,
        // Local client: treat as a paid mailbox so Proton's free-plan
        // label/folder limit upsell never intercepts actions.
        Subscribed: 1,
        isFree: false,
        isPaid: true,
        hasPaidMail: true,
        canPay: false,
        isMember: false,
        isAdmin: false,
        isDelinquent: false,
        hasPassLifetime: false,
        hasPaidVpn: false,
        hasPaidDrive: false,
        hasPaidPass: false,
        hasPaidLumo: false,
        hasPaidMeet: false,
        Services: 0,
        Delinquent: 0,
        Keys: [],
        DriveEarlyAccess: 0,
        ToMigrate: 0,
        MnemonicStatus: 0,
        ProductUsedSpace: { Calendar: 0, Contact: 0, Drive: 0, Mail: usedSpace, Pass: 0 },
        Idle: 0,
        CreateTime: 0,
        Flags: {
            protected: false,
            'drive-early-access': false,
            'onboard-checklist-storage-granted': false,
            'has-temporary-password': false,
            'test-account': true,
            'no-login': false,
            'no-proton-address': false,
            'recovery-attempt': false,
            'pass-lifetime': false,
            'pass-from-sl': false,
            sso: false,
            'has-a-byoe-address': false,
            'delegated-access': false,
            'org-access': false,
        },
        AccountRecovery: null,
    };
}

export async function getFakeUser() {
    const state = await loadState();
    return fakeUser(state);
}

// ------------------------------------------------------------------ mapping

const recip = (a: { name: string | null; addr: string }) => ({
    Name: a.name ?? a.addr,
    Address: a.addr,
    // Allow ContactImage to attempt a sender logo (served locally by the
    // shell from a cached favicon; falls back to initials when 404).
    DisplaySenderImage: 1,
});

function envelopeTime(env: OrigamiEnvelope): number {
    if (typeof env.receivedAt === 'number') return env.receivedAt;
    const parsed = env.date ? Date.parse(env.date) / 1000 : 0;
    return Number.isFinite(parsed) ? parsed : 0;
}

function isUnread(env: OrigamiEnvelope): boolean {
    return !env.flags.includes('Seen');
}

function normalizedMessageKey(messageId: string | null | undefined): string {
    return String(messageId ?? '')
        .trim()
        .replace(/^<+|>+$/g, '')
        .toLowerCase();
}

const LOCAL_MESSAGE_TOKEN_PREFIX = 'origami-mid:';
const LOCAL_THREAD_TOKEN_PREFIX = 'origami-thread:';

function envelopeAccountDbId(state: BridgeState, env: OrigamiEnvelope): string {
    const folder =
        state.folders.find((candidate) => candidate.id === env.mailboxId) ??
        state.folders.find((candidate) =>
            env.sources.some((source) => source.mailboxId === candidate.id)
        );
    return folder?.accountId ?? primaryAccount(state).dbId;
}

function localLabelMessageToken(state: BridgeState, env: OrigamiEnvelope): string | null {
    const key = normalizedMessageKey(env.messageId);
    if (!key) return null;
    return `${LOCAL_MESSAGE_TOKEN_PREFIX}${envelopeAccountDbId(state, env)}:${key}`;
}

function localLabelThreadToken(state: BridgeState, env: OrigamiEnvelope): string | null {
    const threadId = String(env.threadId ?? '').trim();
    if (!threadId) return null;
    return `${LOCAL_THREAD_TOKEN_PREFIX}${envelopeAccountDbId(state, env)}:${threadId}`;
}

function localLabelMatchesEnvelope(
    state: BridgeState,
    assigned: string[],
    env: OrigamiEnvelope
): boolean {
    if (assigned.includes(env.id)) return true;
    const threadToken = localLabelThreadToken(state, env);
    if (threadToken && assigned.includes(threadToken)) return true;
    const messageToken = localLabelMessageToken(state, env);
    return Boolean(messageToken && assigned.includes(messageToken));
}

const UUID_LIKE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Resolve pre-account-scope raw thread-id label tokens against the store so
 *  cold renderer caches cannot hide or misattribute persisted labels. */
async function migrateLegacyLabelAssignments(state: BridgeState) {
    const rawTokens = new Set<string>();
    for (const assigned of Object.values(state.labelAssignments)) {
        for (const token of assigned ?? []) {
            const value = String(token);
            if (
                value.startsWith(LOCAL_MESSAGE_TOKEN_PREFIX) ||
                value.startsWith(LOCAL_THREAD_TOKEN_PREFIX) ||
                UUID_LIKE.test(value)
            ) {
                continue;
            }
            rawTokens.add(value);
        }
    }
    if (rawTokens.size === 0) return;
    try {
        const rows: any[] = await invoke('resolve_legacy_label_threads', {
            threadIds: [...rawTokens],
        });
        if (!Array.isArray(rows)) return;
        const replacements = new Map<string, string[]>();
        for (const row of rows) {
            const threadId = String(row?.threadId ?? '');
            const accounts = Array.isArray(row?.accountDbIds)
                ? row.accountDbIds.map(String).filter(Boolean)
                : [];
            if (!threadId || accounts.length === 0) continue;
            replacements.set(
                threadId,
                [...new Set(accounts)].map(
                    (accountDbId) =>
                        `${LOCAL_THREAD_TOKEN_PREFIX}${accountDbId}:${threadId}`
                )
            );
        }
        if (replacements.size === 0) return;
        let changed = false;
        for (const [labelId, assigned] of Object.entries(state.labelAssignments)) {
            const next: string[] = [];
            for (const token of assigned ?? []) {
                const replacement = replacements.get(String(token));
                if (replacement) {
                    next.push(...replacement);
                    changed = true;
                } else {
                    next.push(String(token));
                }
            }
            state.labelAssignments[labelId] = [...new Set(next)];
        }
        if (changed) setOrigamiPref('label-assignments', state.labelAssignments);
    } catch (error) {
        logRoute(`resolve_legacy_label_threads failed ${String(error)}`);
    }
}

function localLabelAssignmentTokens(
    state: BridgeState,
    ids: string[],
    kind: 'messages' | 'conversations'
): string[] {
    const raw = new Set(ids.map((id) => String(id)));
    const tokens = new Set<string>();
    const consumed = new Set<string>();
    const threadAccounts = new Map<string, Set<string>>();
    if (kind === 'conversations') {
        for (const env of state.envelopeById.values()) {
            if (!env.threadId || !raw.has(env.threadId)) continue;
            const accountId = envelopeAccountDbId(state, env);
            if (accountFilterDbId && accountId !== accountFilterDbId) continue;
            const accounts = threadAccounts.get(env.threadId) ?? new Set<string>();
            accounts.add(accountId);
            threadAccounts.set(env.threadId, accounts);
        }
    }
    const chosenThreadAccount = (threadId: string): string | null => {
        if (accountFilterDbId) return accountFilterDbId;
        const accounts = [...(threadAccounts.get(threadId) ?? [])];
        return accounts.length > 0 ? accounts[0] : null;
    };
    for (const env of state.envelopeById.values()) {
        const accountId = envelopeAccountDbId(state, env);
        const threadToken = localLabelThreadToken(state, env);
        const messageToken = localLabelMessageToken(state, env);
        if (kind === 'messages') {
            if (
                raw.has(env.id) ||
                (messageToken && raw.has(messageToken))
            ) {
                tokens.add(env.id);
                if (messageToken) tokens.add(messageToken);
            }
            continue;
        }
        const matchesFilter = !accountFilterDbId || accountId === accountFilterDbId;
        const matchesRawThread =
            Boolean(env.threadId) &&
            raw.has(env.threadId!) &&
            matchesFilter &&
            chosenThreadAccount(env.threadId!) === accountId;
        const matchesScopedThread = Boolean(threadToken && raw.has(threadToken));
        const matchesEnv = raw.has(env.id) && matchesFilter;
        if (matchesRawThread) consumed.add(env.threadId!);
        if (matchesRawThread || matchesScopedThread || matchesEnv) {
            if (threadToken) tokens.add(threadToken);
            else if (matchesEnv) tokens.add(env.id);
        }
    }
    for (const id of raw) {
        if (!consumed.has(id)) tokens.add(id);
    }
    return [...tokens];
}

function labelsForEnvelope(state: BridgeState, env: OrigamiEnvelope) {
    const ids = new Set<string>();
    for (const source of env.sources) {
        const labelId = state.labelByMailboxId.get(source.mailboxId);
        if (labelId) ids.add(labelId);
    }
    if (env.sources.length > 0 && ALL_MAIL_MEMBER_LABELS.some((labelId) => ids.has(labelId))) {
        ids.add(ALL_MAIL_ID);
    }
    if (env.flags.includes('Flagged')) ids.add(STARRED_ID);
    if (ids.size === 0) {
        const fallback = state.labelByMailboxId.get(env.mailboxId);
        if (fallback) ids.add(fallback);
    }
    if (ids.has(SYSTEM_LABELS.Inbox.id)) {
        ids.add(categoryForEnvelope(state, env));
    }
    for (const label of state.localLabels) {
        const id = `origami-label:${label.id}`;
        if (localLabelMatchesEnvelope(state, state.labelAssignments[id] ?? [], env)) {
            ids.add(id);
        }
    }
    return [...ids].map((ID) => ({
        ID,
        ContextNumMessages: 1,
        ContextNumUnread: isUnread(env) ? 1 : 0,
        ContextTime: envelopeTime(env),
        ContextSize: env.size,
    }));
}

function conversationFromEnvelopes(state: BridgeState, envs: OrigamiEnvelope[]) {
    const sorted = [...envs].sort((a, b) => envelopeTime(a) - envelopeTime(b));
    const first = sorted[0];
    const last = sorted[sorted.length - 1];
    const senders = new Map<string, any>();
    const recipients = new Map<string, any>();
    for (const env of sorted) {
        for (const from of env.from) senders.set(from.addr, recip(from));
        for (const to of env.to) recipients.set(to.addr, recip(to));
    }
    const labelMap = new Map<string, any>();
    for (const env of sorted) {
        for (const label of labelsForEnvelope(state, env)) {
            const existing = labelMap.get(label.ID);
            if (existing) {
                existing.ContextNumMessages += 1;
                existing.ContextNumUnread += label.ContextNumUnread;
                existing.ContextTime = Math.max(existing.ContextTime, label.ContextTime);
                existing.ContextSize += label.ContextSize;
            } else {
                labelMap.set(label.ID, { ...label });
            }
        }
    }
    return {
        ID: first.threadId ?? first.id,
        Subject: last.subject,
        Size: sorted.reduce((sum, e) => sum + (e.size || 0), 0),
        Time: envelopeTime(last),
        ContextTime: envelopeTime(last),
        NumUnread: sorted.filter(isUnread).length,
        NumMessages: sorted.length,
        ContextNumUnread: sorted.filter(isUnread).length,
        ContextNumMessages: sorted.length,
        Senders: [...senders.values()],
        Recipients: [...recipients.values()],
        Labels: [...labelMap.values()],
        NumAttachments: sorted.filter((e) => e.hasAttachment).length,
        ContextNumAttachments: sorted.filter((e) => e.hasAttachment).length,
        AttachmentsMetadata: [],
    };
}

const ADOPTED_REMOTE_DRAFTS_STORAGE = 'origami-adopted-remote-drafts';
const adoptedRemoteDraftIds = new Map<string, string>();
try {
    const stored = JSON.parse(localStorage.getItem(ADOPTED_REMOTE_DRAFTS_STORAGE) || '{}');
    if (stored && typeof stored === 'object') {
        for (const [envId, draftId] of Object.entries(stored)) {
            if (typeof envId === 'string' && typeof draftId === 'string' && envId && draftId) {
                adoptedRemoteDraftIds.set(envId, draftId);
            }
        }
    }
} catch {
    // ignore corrupt/unavailable storage; adoption still works in memory
}

function persistAdoptedRemoteDraftMap() {
    try {
        const payload = Object.fromEntries(adoptedRemoteDraftIds.entries());
        if (Object.keys(payload).length === 0) {
            localStorage.removeItem(ADOPTED_REMOTE_DRAFTS_STORAGE);
        } else {
            localStorage.setItem(ADOPTED_REMOTE_DRAFTS_STORAGE, JSON.stringify(payload));
        }
    } catch {
        // quota/unavailable storage: in-memory mapping still covers this session
    }
}

function rememberAdoptedRemoteDraft(envId: string, draftId: string) {
    adoptedRemoteDraftIds.set(envId, draftId);
    persistAdoptedRemoteDraftMap();
}

function forgetAdoptedRemoteDraftsForTarget(targetId: string) {
    let changed = false;
    for (const [envId, draftId] of [...adoptedRemoteDraftIds.entries()]) {
        if (draftId === targetId) {
            adoptedRemoteDraftIds.delete(envId);
            changed = true;
        }
    }
    if (changed) persistAdoptedRemoteDraftMap();
}

function resolveDraftTargetId(id: string): string {
    return adoptedRemoteDraftIds.get(id) ?? id;
}

function draftPreviewFromEnvelope(
    state: BridgeState,
    env: OrigamiEnvelope,
    mailbox: OrigamiMailbox | undefined
) {
    const sender = env.from[0] ? recip(env.from[0]) : { Name: '', Address: '' };
    return {
        ID: env.id,
        ConversationID: env.threadId ?? env.id,
        Subject: env.subject,
        Unread: isUnread(env) ? 1 : 0,
        Sender: sender,
        ToList: env.to.map(recip),
        CCList: [],
        BCCList: [],
        Time: envelopeTime(env),
        Size: env.size,
        IsReplied: 0,
        IsRepliedAll: 0,
        IsForwarded: 0,
        AddressID: mailbox?.accountId ?? primaryAccount(state).dbId,
        LabelIDs: labelsForEnvelope(state, env).map((l) => l.ID),
        ExternalID: env.messageId ?? '',
        NumAttachments: env.hasAttachment ? 1 : 0,
        Flags: 0,
        SnoozeTime: 0,
        DisplaySnoozedReminder: false,
        NewsletterSubscriptionID: null,
        Body: '',
        Header: '',
        ParsedHeaders: { 'x-origami-plain': '1' },
        Attachments: [],
        AttachmentsMetadata: [],
        MIMEType: 'text/html',
        ReplyTo: sender,
        ReplyTos: env.from.map(recip),
    };
}

async function adoptServerDraftEnvelope(
    state: BridgeState,
    env: OrigamiEnvelope
): Promise<any | null> {
    const cachedId = adoptedRemoteDraftIds.get(env.id);
    if (cachedId) {
        const local = state.localDrafts.get(cachedId);
        if (local) return local;
    }
    const source = env.sources[0];
    if (!source) return null;
    try {
        const adopted: any = await invoke('adopt_server_draft', {
            folderId: source.mailboxId,
            serverUid: source.serverUid,
        });
        if (!adopted?.id) return null;
        const record = persistedDraftRecord(state, adopted, 0);
        if (!record) return null;
        cachePersistedDraftRecord(state, record);
        rememberAdoptedRemoteDraft(env.id, record.id);
        return record.message;
    } catch (error) {
        logRoute(`adopt_server_draft failed ${String(error)}`);
        return null;
    }
}

async function messageFromEnvelope(
    state: BridgeState,
    env: OrigamiEnvelope,
    options: { adoptDraft?: boolean } = {}
) {
    if (env.sources.length === 0) {
        const localDraft = state.localDrafts.get(env.id);
        if (localDraft) return localDraft;
    }
    const draftMailbox = state.folders.find((f) => f.id === env.mailboxId);
    const isDraftEnv = draftMailbox?.role === 'Drafts' || env.flags.includes('Draft');
    if (isDraftEnv && env.sources.length > 0) {
        if (options.adoptDraft === false) {
            return draftPreviewFromEnvelope(state, env, draftMailbox);
        }
        const adopted = await adoptServerDraftEnvelope(state, env);
        if (adopted) return adopted;
    }
    let dto: any = null;
    try {
        dto = await invoke('get_message_any', { sources: env.sources });
    } catch {
        dto = null;
    }
    const headers = dto?.headers ?? {};
    const dtoAttachments = Array.isArray(dto?.attachments) ? dto.attachments : [];
    const attachMeta = dtoAttachments.map((a: any, i: number) => ({
        ID: `${env.id}:${a.index ?? i}`,
        Disposition: a.inline ? 'inline' : 'attachment',
        Name: a.name ?? 'attachment',
        MIMEType: a.mime,
        Size: a.size,
    }));
    const mailbox = draftMailbox;
    const isDraftEnvelope = isDraftEnv;
    let flags = isDraftEnvelope ? 0 : 1; // FLAG_RECEIVED unless draft
    if (mailbox?.role === 'Sent') flags |= 2;
    if (env.flags.includes('Answered')) flags |= 32;
    const bodyHtml =
        dto?.html ??
        (dto?.text
            ? `<p>${String(dto.text)
                  .replace(/&/g, '&amp;')
                  .replace(/</g, '&lt;')
                  .replace(/\n/g, '</p><p>')}</p>`
            : '');
    // Record tracker/link-cleanup counts only when a received message is
    // opened (adapter resolves message detail on demand). The core upserts
    // per (account, message), so reopening never double-counts.
    const securityAccount = mailbox?.accountId;
    if (securityAccount && mailbox?.role !== 'Drafts' && mailbox?.role !== 'Sent') {
        invoke('record_message_security', {
            accountDbId: securityAccount,
            messageId: env.id,
            html: bodyHtml,
        })
            .then(() => notifyOrigamiSecurityStatsChanged())
            .catch(() => {});
    }
    return {
        ID: env.id,
        ConversationID: env.threadId ?? env.id,
        Subject: env.subject,
        Unread: isUnread(env) ? 1 : 0,
        Sender: env.from[0] ? recip(env.from[0]) : { Name: '', Address: '' },
        ToList: env.to.map(recip),
        CCList: (headers.cc ?? []).map((c: any) =>
            typeof c === 'string' ? { Name: c, Address: c } : recip(c),
        ),
        BCCList: (headers.bcc ?? []).map((c: any) =>
            typeof c === 'string' ? { Name: c, Address: c } : recip(c),
        ),
        Time: envelopeTime(env),
        Size: env.size,
        IsReplied: env.flags.includes('Answered') ? 1 : 0,
        IsRepliedAll: 0,
        IsForwarded: 0,
        AddressID: mailbox?.accountId ?? primaryAccount(state).dbId,
        LabelIDs: labelsForEnvelope(state, env).map((l) => l.ID),
        ExternalID: env.messageId ?? '',
        NumAttachments: attachMeta.length,
        Flags: flags,
        SnoozeTime: 0,
        DisplaySnoozedReminder: false,
        NewsletterSubscriptionID: null,
        Body: bodyHtml,
        Header: '',
        // Marker consumed by the patched decryptMessage in the vendored
        // @proton/mail-message: Origami bodies are already plaintext.
        ParsedHeaders: { 'x-origami-plain': '1' },
        Attachments: attachMeta.map((a: any, i: number) => ({
            ...a,
            Headers: origamiAttachmentHeaders(dtoAttachments[i] ?? {}),
            AddressID: mailbox?.accountId ?? '',
            MessageID: env.id,
            ConversationID: env.threadId ?? env.id,
            IsAutoForwardee: false,
            OrigamiPlain: 1,
        })),
        AttachmentsMetadata: attachMeta,
        MIMEType: 'text/html',
        InReplyTo: Array.isArray(headers.inReplyTo) ? headers.inReplyTo[0] ?? null : null,
        References: Array.isArray(headers.references) ? headers.references : [],
        ReplyTo: env.from[0] ? recip(env.from[0]) : { Name: '', Address: '' },
        ReplyTos: env.from.map(recip),
    };
}

interface PersistedDraftRecord {
    id: string;
    accountId: string;
    envelope: OrigamiEnvelope;
    message: any;
    attachments: ComposerAttachment[];
}

function parseDraftRecipientList(value: unknown) {
    const raw = String(value ?? '').trim();
    if (!raw) return [];
    const segments: string[] = [];
    let current = '';
    let quoted = false;
    let escaped = false;
    let angle = 0;
    for (const ch of raw) {
        if (escaped) {
            current += ch;
            escaped = false;
            continue;
        }
        if (quoted && ch === '\\') {
            current += ch;
            escaped = true;
            continue;
        }
        if (ch === '"') {
            quoted = !quoted;
            current += ch;
            continue;
        }
        if (!quoted && ch === '<') angle += 1;
        else if (!quoted && ch === '>' && angle > 0) angle -= 1;
        if (!quoted && angle === 0 && (ch === ',' || ch === ';')) {
            if (current.trim()) segments.push(current.trim());
            current = '';
            continue;
        }
        current += ch;
    }
    if (current.trim()) segments.push(current.trim());
    return segments
        .map((segment) => {
            const match = /^(.*)<([^>]+)>\s*$/.exec(segment);
            if (match) {
                const name = match[1].trim().replace(/^"|"$/g, '') || match[2].trim();
                return { Name: name, Address: match[2].trim() };
            }
            return { Name: segment, Address: segment };
        })
        .filter((entry) => entry.Address);
}

function persistedDraftTimestamp(id: string, index: number): number {
    const match = id.match(/(\d{10,})/);
    if (!match) return Math.floor(Date.now() / 1000) - index;
    const value = Number(match[1]);
    if (!Number.isFinite(value) || value <= 0) return Math.floor(Date.now() / 1000) - index;
    return value > 1e12 ? Math.floor(value / 1000) : value;
}

function draftThreadId(id: string): string {
    return `draft-thread-${id}`;
}

function normalizeDraftConversationId(id: string, candidate: unknown): string {
    return typeof candidate === 'string' && candidate && candidate !== id
        ? candidate
        : draftThreadId(id);
}

function resolveDraftAccount(state: BridgeState, accountId: unknown): OrigamiAccount | null {
    if (accountId === null || accountId === undefined || accountId === '') {
        return primaryAccount(state);
    }
    return (
        state.accounts.find((account) => account.dbId === accountId || account.id === accountId) ?? null
    );
}

function persistedDraftIsBlank(
    html: string,
    subject: string,
    toList: ReturnType<typeof parseDraftRecipientList>,
    ccList: ReturnType<typeof parseDraftRecipientList>,
    bccList: ReturnType<typeof parseDraftRecipientList>,
    attachmentCount: number
): boolean {
    const plainText = html
        .replace(/<(style|script)[\s\S]*?<\/\1>/gi, '')
        .replace(/<[^>]*>/g, '')
        .replace(/&nbsp;|&#160;/gi, ' ')
        .replace(/\s+/g, '')
        .trim();
    const hasMarkupContent = /<(?:img|video|audio|svg|canvas|iframe|object|embed|hr)\b/i.test(html);
    return (
        !toList.length &&
        !ccList.length &&
        !bccList.length &&
        !subject.trim() &&
        !plainText &&
        !hasMarkupContent &&
        attachmentCount === 0
    );
}

function persistedDraftRecord(
    state: BridgeState,
    row: any,
    index: number
): PersistedDraftRecord | null {
    const id = String(row?.id ?? '');
    const saved = row?.draft;
    if (!id || !saved || typeof saved !== 'object') return null;
    const fields = saved.draft && typeof saved.draft === 'object' ? saved.draft : {};
    const html = typeof fields.html === 'string' ? fields.html : '';
    const subject = typeof fields.subject === 'string' ? fields.subject : '';
    const toList = parseDraftRecipientList(fields.to);
    const ccList = parseDraftRecipientList(fields.cc);
    const bccList = parseDraftRecipientList(fields.bcc);
    const rawAttachments: any[] = Array.isArray(saved.attachments) ? saved.attachments : [];
    if (persistedDraftIsBlank(html, subject, toList, ccList, bccList, rawAttachments.length)) {
        return null;
    }

    const account = resolveDraftAccount(state, saved.accountId);
    if (!account) return null;
    const composeMode = fields.composeMode === 'plain' ? 'plain' : 'rich';
    const draftFolders = state.mailboxByLabelId.get(SYSTEM_LABELS.Drafts.id) ?? [];
    const mailboxId =
        draftFolders.find(
            (folderId) =>
                state.folders.find((folder) => folder.id === folderId)?.accountId === account.dbId
        ) ??
        draftFolders[0] ??
        'drafts';
    const usedCids = new Set(
        rawAttachments
            .map((attachment) => (typeof attachment?.contentId === 'string' ? attachment.contentId : ''))
            .filter(Boolean)
    );
    const unmatchedCids = [...html.matchAll(/cid:([^"'\s>)]+)/gi)]
        .map((match) => match[1])
        .filter((cid) => !usedCids.has(cid));
    const attachments: ComposerAttachment[] = rawAttachments.map((attachment, attachmentIndex) => {
        const dataBase64 = String(attachment?.dataBase64 ?? '');
        const mime = String(attachment?.mime ?? 'application/octet-stream');
        let contentId = typeof attachment?.contentId === 'string' ? attachment.contentId : '';
        if (!contentId && /^image\//i.test(mime) && unmatchedCids.length > 0) {
            contentId = unmatchedCids.shift() ?? '';
        }
        return {
            id: `origami-att-${id}-${attachmentIndex}`,
            name: String(attachment?.name ?? 'attachment'),
            mime,
            size: dataBase64 ? Math.floor((dataBase64.length * 3) / 4) : 0,
            dataBase64,
            contentId,
        };
    });
    const timestamp = persistedDraftTimestamp(id, index);
    // Keep the draft's synthetic thread id distinct from its message id so a
    // conversation detail load cannot overwrite the listed draft message.
    const conversationId = draftThreadId(id);
    const sender = { name: account.name || account.email, addr: account.email };
    const attachmentsMetadata = attachments.map((attachment) => ({
        ID: attachment.id,
        Disposition: attachment.contentId ? 'inline' : 'attachment',
        Name: attachment.name,
        MIMEType: attachment.mime,
        Size: attachment.size,
        MessageID: id,
        ConversationID: conversationId,
        AddressID: account.dbId,
        Headers: origamiAttachmentHeaders({
            inline: !!attachment.contentId,
            cid: attachment.contentId || null,
        }),
        IsAutoForwardee: false,
        OrigamiPlain: 1,
    }));
    const size =
        html.length +
        attachments.reduce((sum, attachment) => sum + attachment.size, 0);
    const rawFlags = Number(fields.flags ?? 0);
    const draftFlags = Number.isFinite(rawFlags) && rawFlags > 0 ? Math.floor(rawFlags) : 0;
    const expirationTime = Number(fields.expirationTime ?? 0) || 0;
    let expiresInTime = 0;
    if (fields.expiresIn) {
        const parsed = new Date(fields.expiresIn);
        if (!Number.isNaN(parsed.getTime())) {
            expiresInTime = Math.floor(parsed.getTime() / 1000);
        }
    }
    if (expiresInTime <= 0 && expirationTime > 0) {
        expiresInTime = expirationTime;
    }
    const password = typeof fields.password === 'string' ? fields.password : '';
    const passwordHint =
        typeof fields.passwordHint === 'string' ? fields.passwordHint : '';
    const threading =
        saved.threading && typeof saved.threading === 'object' ? saved.threading : {};
    const envelope: OrigamiEnvelope = {
        id,
        mailboxId,
        subject,
        from: [sender],
        to: toList.map((recipient) => ({
            name: recipient.Name,
            addr: recipient.Address,
        })),
        receivedAt: timestamp,
        date: null,
        flags: ['Seen'],
        hasAttachment: attachments.length > 0,
        size,
        messageId: null,
        threadId: conversationId,
        keywords: [],
        sources: [],
    };
    const message = {
        ID: id,
        ConversationID: conversationId,
        Subject: subject,
        Unread: 0,
        Sender: recip(sender),
        ToList: toList,
        CCList: ccList,
        BCCList: bccList,
        Time: timestamp,
        Size: size,
        IsReplied: 0,
        IsRepliedAll: 0,
        IsForwarded: 0,
        AddressID: account.dbId,
        LabelIDs: [SYSTEM_LABELS.Drafts.id, ALL_DRAFTS_ID],
        ExternalID: '',
        NumAttachments: attachments.length,
        Flags: draftFlags,
        SnoozeTime: 0,
        DisplaySnoozedReminder: false,
        NewsletterSubscriptionID: null,
        Body: html,
        Header: '',
        ParsedHeaders: { 'x-origami-plain': '1' },
        Attachments: attachmentsMetadata,
        AttachmentsMetadata: attachmentsMetadata,
        MIMEType: composeMode === 'plain' ? 'text/plain' : 'text/html',
        ReplyTo: recip(sender),
        ReplyTos: [recip(sender)],
        ...(password ? { Password: password } : {}),
        ...(passwordHint ? { PasswordHint: passwordHint } : {}),
        ...(expiresInTime > 0 ? { ExpirationTime: expiresInTime } : {}),
        InReplyTo: typeof threading.inReplyTo === 'string' ? threading.inReplyTo : null,
        References: Array.isArray(threading.references) ? threading.references : [],
    };
    return {
        id,
        accountId: account.dbId,
        envelope,
        message,
        attachments,
    };
}

async function listPersistedDraftRecords(state: BridgeState): Promise<PersistedDraftRecord[]> {
    const rows: any[] = (await invoke('list_composer_drafts').catch(() => [])) ?? [];
    if (!Array.isArray(rows)) return [];
    const records: PersistedDraftRecord[] = [];
    for (const [index, row] of rows.entries()) {
        const record = persistedDraftRecord(state, row, index);
        if (record) records.push(record);
    }
    return records;
}

interface PersistedDraftSummary {
    id: string;
    accountId: string;
    hasRemote: boolean;
}

async function listPersistedDraftSummaries(state: BridgeState): Promise<PersistedDraftSummary[]> {
    const rows: any[] = (await invoke('list_composer_draft_summaries').catch(() => [])) ?? [];
    if (!Array.isArray(rows)) return [];
    const summaries: PersistedDraftSummary[] = [];
    for (const row of rows) {
        const id = String(row?.id ?? '');
        if (!id) continue;
        const html = typeof row?.html === 'string' ? row.html : '';
        const subject = typeof row?.subject === 'string' ? row.subject : '';
        const toList = parseDraftRecipientList(row?.to);
        const ccList = parseDraftRecipientList(row?.cc);
        const bccList = parseDraftRecipientList(row?.bcc);
        const attachmentCount = Number.isFinite(Number(row?.attachmentCount))
            ? Math.max(0, Number(row.attachmentCount))
            : 0;
        if (persistedDraftIsBlank(html, subject, toList, ccList, bccList, attachmentCount)) {
            continue;
        }
        const account = resolveDraftAccount(state, row?.accountId);
        if (!account) continue;
        summaries.push({ id, accountId: account.dbId, hasRemote: row?.hasRemote === true });
    }
    return summaries;
}

async function findPersistedDraftRecord(
    state: BridgeState,
    id: string
): Promise<PersistedDraftRecord | null> {
    const records = await listPersistedDraftRecords(state);
    return (
        records.find(
            (record) => record.id === id || record.envelope.threadId === id
        ) ?? null
    );
}

function cachePersistedDraftRecord(state: BridgeState, record: PersistedDraftRecord) {
    if (!state.localDrafts.has(record.id)) state.localDrafts.set(record.id, record.message);
    if (!state.composerAttachments.has(record.id)) {
        state.composerAttachments.set(record.id, record.attachments);
    }
    state.envelopeById.set(record.id, record.envelope);
}

async function envelopesForLabel(state: BridgeState, labelId: string): Promise<OrigamiEnvelope[]> {
    if (labelId === '0' || labelId === ALL_MAIL_ID) {
        const unified: OrigamiEnvelope[] = (await invoke('list_unified_inbox', { page: 1, pageSize: 200, unreadOnly: false })) ?? [];
        for (const e of unified) state.envelopeById.set(e.id, e);
        return filterByAccount(state, unified);
    }
    if (labelId === ALL_DRAFTS_ID) {
        return envelopesForRole(state, 'Drafts');
    }
    if (labelId === ALL_SENT_ID) {
        return envelopesForRole(state, 'Sent');
    }
    if (labelId === STARRED_ID) {
        const all = await envelopesForLabel(state, ALL_MAIL_ID);
        return all.filter((e) => e.flags.includes('Flagged'));
    }
    if (labelId.startsWith('origami-label:')) {
        const assigned = [...new Set(state.labelAssignments[labelId] ?? [])];
        if (assigned.length === 0) return [];
        const list: OrigamiEnvelope[] =
            (await invoke('get_envelopes_by_ids', { ids: assigned }).catch(() => [])) ?? [];
        for (const env of list) state.envelopeById.set(env.id, env);
        return filterByDate(filterByAccount(state, list));
    }
    const mailboxIds = state.mailboxByLabelId.get(labelId) ?? [];
    const out: OrigamiEnvelope[] = [];
    for (const mailboxId of mailboxIds) {
        const list: OrigamiEnvelope[] = (await invoke('list_envelopes', { folderId: mailboxId, page: 1, pageSize: 200, unreadOnly: false })) ?? [];
        for (const e of list) state.envelopeById.set(e.id, e);
        out.push(...list);
    }
    if (labelId === SYSTEM_LABELS.Drafts.id) {
        const records = await listPersistedDraftRecords(state);
        const recordsById = new Map(records.map((record) => [record.id, record]));
        for (const record of records) cachePersistedDraftRecord(state, record);
        const linkedIds = records.map((record) => record.id);
        const remote = out.filter((env) => {
            const adoptedId = adoptedRemoteDraftIds.get(env.id);
            if (adoptedId && recordsById.has(adoptedId)) return false;
            if (!env.messageId || linkedIds.length === 0) return true;
            const normalized = env.messageId.replace(/^<+|>+$/g, '');
            return !linkedIds.some((id) => normalized.startsWith(`origami-draft-${id}-`));
        });
        const local = [...recordsById.values()].map((record) => record.envelope);
        const seen = new Set<string>();
        const merged = [...remote, ...local].filter((env) => {
            if (seen.has(env.id)) return false;
            seen.add(env.id);
            return true;
        });
        return filterByAccount(state, merged.sort((a, b) => envelopeTime(b) - envelopeTime(a)));
    }
    return filterByAccount(state, out);
}

const anchorNextPages = new Map<string, number>();

function allListLabelIds(query: URLSearchParams): string[] {
    const raw = [...query.getAll('LabelID[]'), ...query.getAll('LabelID')];
    return raw
        .flatMap((value) => value.split(','))
        .map((value) => value.trim())
        .filter((value) => value && value !== 'undefined');
}

function resolveListLabelId(query: URLSearchParams): string {
    const first = allListLabelIds(query).find((value) => value);
    if (first) return first;
    return query.get('Location') ?? '0';
}

function resolveListCategory(query: URLSearchParams): CategoryLabelId | null {
    const ids = allListLabelIds(query);
    if (ids.includes(CATEGORY_PRIMARY_ID)) return CATEGORY_PRIMARY_ID;
    if (ids.includes(CATEGORY_SOCIAL_ID)) return CATEGORY_SOCIAL_ID;
    if (ids.includes(CATEGORY_PROMOTIONS_ID)) return CATEGORY_PROMOTIONS_ID;
    if (ids.includes(CATEGORY_NEWSLETTERS_ID)) return CATEGORY_NEWSLETTERS_ID;
    if (ids.includes(CATEGORY_UPDATES_ID) || ids.includes(CATEGORY_TRANSACTIONS_ID) || ids.includes('23')) {
        return CATEGORY_PRIMARY_ID;
    }
    return null;
}

function parseListQuery(query: URLSearchParams) {
    const labelId = resolveListLabelId(query);
    const categoryId = resolveListCategory(query);
    const rawUnread = query.get('Unread');
    const unreadOnly = rawUnread === '1' || rawUnread === 'true';
    const readOnly = rawUnread === '0' || rawUnread === 'false';
    const attachmentsOnly =
        query.get('Attachments') === '1' || query.get('Attachments') === 'true';
    const starredOnly = query.get('Starred') === '1' || query.get('Starred') === 'true';
    const rawSize = Number(query.get('PageSize') ?? query.get('Limit') ?? 50);
    const pageSize = Number.isFinite(rawSize) && rawSize > 0 ? Math.min(200, Math.floor(rawSize)) : 50;
    const rawPage = query.get('Page');
    const anchorId = query.get('AnchorID') ?? '';
    let page = 1;
    if (rawPage !== null && rawPage !== undefined && rawPage !== '') {
        const parsed = Number(rawPage);
        page = Number.isFinite(parsed) ? Math.max(1, Math.floor(parsed) + 1) : 1;
    } else if (anchorId && anchorNextPages.has(anchorId)) {
        page = anchorNextPages.get(anchorId) || 1;
    }
    return {
        labelId,
        categoryId,
        unreadOnly,
        readOnly,
        attachmentsOnly,
        starredOnly,
        pageSize,
        page,
        anchorId,
    };
}

function totalForLabel(state: BridgeState, labelId: string, unreadOnly: boolean): number {
    const row = countsFor(state).find((entry) => entry.LabelID === labelId);
    if (!row) return 0;
    return unreadOnly ? row.Unread : row.Total;
}

function folderIdsForListLabel(state: BridgeState, labelId: string): string[] {
    const resolvedLabels =
        labelId === ALL_MAIL_ID || labelId === STARRED_ID
            ? ALL_MAIL_MEMBER_LABELS
            : [labelId];
    const folderIds = new Set(
        resolvedLabels.flatMap((resolvedLabel) => state.mailboxByLabelId.get(resolvedLabel) ?? [])
    );
    return [...folderIds].filter((folderId) => {
        if (!accountFilterDbId) return true;
        return state.folders.some((folder) => folder.id === folderId && folder.accountId === accountFilterDbId);
    });
}

interface ListFilters {
    unreadOnly: boolean;
    readOnly: boolean;
    attachmentsOnly: boolean;
    starredOnly: boolean;
    categoryId: CategoryLabelId | null;
}

function matchesClientFilters(env: OrigamiEnvelope, filters: ListFilters): boolean {
    if (filters.unreadOnly && !isUnread(env)) return false;
    if (filters.readOnly && isUnread(env)) return false;
    if (filters.attachmentsOnly && !env.hasAttachment) return false;
    if (filters.starredOnly && !env.flags.includes('Flagged')) return false;
    return true;
}

function buildSearchQuery(keyword: string, query: URLSearchParams, filters: ListFilters): string {
    const tokens = [keyword];
    if (filters.attachmentsOnly) tokens.push('has:attachment');
    if (filters.unreadOnly) tokens.push('is:unread');
    else if (filters.readOnly) tokens.push('is:read');
    if (filters.starredOnly) tokens.push('is:starred');
    const from = (query.get('From') || '').trim().replace(/\s+/g, '');
    if (from) tokens.push(`from:${from}`);
    const to = (query.get('Recipients') || query.get('To') || '').trim().replace(/\s+/g, '');
    if (to) tokens.push(`to:${to}`);
    const subject = (query.get('Subject') || '').trim();
    if (subject) tokens.push(`subject:${subject.replace(/\s+/g, ' ')}`);
    return tokens.join(' ');
}

function listFilterArgs(filters: ListFilters) {
    return {
        unreadOnly: filters.unreadOnly,
        readOnly: filters.readOnly,
        attachmentsOnly: filters.attachmentsOnly,
        starredOnly: filters.starredOnly,
        ...(filters.categoryId ? { category: filters.categoryId } : {}),
        ...(dateFilter ? { begin: dateFilter.begin, end: dateFilter.end } : {}),
    };
}

async function envelopesForListPage(
    state: BridgeState,
    labelId: string,
    filters: ListFilters,
    page: number,
    pageSize: number,
): Promise<OrigamiEnvelope[]> {
    const folderIds = folderIdsForListLabel(state, labelId);
    if (folderIds.length === 0) return [];
    const list: OrigamiEnvelope[] =
        (await invoke('list_label_envelopes', {
            folderIds,
            page,
            pageSize,
            ...listFilterArgs(filters),
        })) ?? [];
    for (const env of list) state.envelopeById.set(env.id, env);
    return [...list].sort((a, b) => envelopeTime(b) - envelopeTime(a));
}

async function totalForListLabel(
    state: BridgeState,
    labelId: string,
    filters: ListFilters,
): Promise<number> {
    if (
        labelId !== ALL_MAIL_ID &&
        !dateFilter &&
        !filters.unreadOnly &&
        !filters.readOnly &&
        !filters.attachmentsOnly &&
        !filters.starredOnly &&
        !filters.categoryId
    ) {
        return totalForLabel(state, labelId, false);
    }
    const folderIds = folderIdsForListLabel(state, labelId);
    if (folderIds.length === 0) return 0;
    const count = await invoke('count_label_envelopes', {
        folderIds,
        ...listFilterArgs(filters),
    }).catch(() => null);
    return typeof count === 'number' ? count : 0;
}

async function envelopesForRole(state: BridgeState, role: string): Promise<OrigamiEnvelope[]> {
    const labelId = Object.values(SYSTEM_LABELS).find((s) => s.role === role)?.id;
    if (!labelId) return [];
    return envelopesForLabel(state, labelId);
}

function groupConversations(envs: OrigamiEnvelope[]): OrigamiEnvelope[][] {
    const groups = new Map<string, OrigamiEnvelope[]>();
    for (const env of envs) {
        const key = env.threadId ?? env.id;
        const arr = groups.get(key) ?? [];
        arr.push(env);
        groups.set(key, arr);
    }
    return [...groups.values()];
}

function paginate<T>(items: T[], page: number, pageSize: number): T[] {
    const start = (Math.max(1, page) - 1) * pageSize;
    return items.slice(start, start + pageSize);
}

function systemLabels(state: BridgeState) {
    const labels: any[] = [];
    const rolesPresent = new Set(state.folders.map((f) => f.role));
    // Proton LABEL_TYPE: 1 label, 2 contact group, 3 folder, 4 system
    // folder. Selectors filter by exact Type, so system folders must
    // be 4 and custom folders 3 (Type 2 made them all invisible).
    // Display=1 puts Inbox/Drafts/Sent in the top group; rest go under
    // "More".
    for (const system of Object.values(SYSTEM_LABELS)) {
        if (rolesPresent.has(system.role)) {
            labels.push({
                ID: system.id,
                Name: system.name,
                Color: '#888888',
                Type: 4,
                Display: ['0', '8', '7'].includes(system.id) ? 1 : 0,
                Order: 0,
                Path: '',
                Priority: 0,
            });
        }
    }
    // Proton expects aggregate pseudo-labels to exist as well.
    labels.push({ ID: ALL_DRAFTS_ID, Name: 'All Drafts', Color: '#888888', Type: 4, Display: 0, Order: 1, Path: '', Priority: 0 });
    labels.push({ ID: ALL_SENT_ID, Name: 'All Sent', Color: '#888888', Type: 4, Display: 0, Order: 2, Path: '', Priority: 0 });
    labels.push({ ID: ALL_MAIL_ID, Name: 'All Mail', Color: '#888888', Type: 4, Display: 0, Order: 3, Path: '', Priority: 0 });
    labels.push({ ID: STARRED_ID, Name: 'Starred', Color: '#888888', Type: 4, Display: 0, Order: 4, Path: '', Priority: 0 });
    labels.push(...categoryLabels());
    for (const folder of state.folders) {
        if (!SYSTEM_LABELS[folder.role]) {
            labels.push({
                ID: `origami:${folder.id}`,
                Name: folder.name,
                Color: '#888888',
                Type: 3,
                Order: 10,
                Path: '',
                Priority: 0,
                // Lift-only field (ignored by Proton): which account this
                // folder belongs to, for the sidebar account filter.
                AccountID: folder.accountId,
            });
        }
    }
    // Origami-local labels (adapter-persisted; applied as message tags).
    for (const label of state.localLabels) {
        labels.push({
            ID: `origami-label:${label.id}`,
            Name: label.name,
            Color: label.color,
            Type: 1,
            Display: 1,
            Order: 10 + label.order,
            Path: '',
            Priority: 0,
        });
    }
    return labels;
}

function countsFor(state: BridgeState) {
    const byLabel = new Map<string, { LabelID: string; Total: number; Unread: number }>();
    const add = (labelId: string, total: number, unread: number) => {
        const cur = byLabel.get(labelId) ?? { LabelID: labelId, Total: 0, Unread: 0 };
        cur.Total += total;
        cur.Unread += unread;
        byLabel.set(labelId, cur);
    };
    for (const folder of state.folders) {
        if (accountFilterDbId && folder.accountId !== accountFilterDbId) continue;
        const labelId = state.labelByMailboxId.get(folder.id);
        if (labelId) add(labelId, folder.total, folder.unread);
    }
    const drafts = byLabel.get(SYSTEM_LABELS.Drafts.id);
    if (drafts) add(ALL_DRAFTS_ID, drafts.Total, drafts.Unread);
    const sent = byLabel.get(SYSTEM_LABELS.Sent.id);
    if (sent) add(ALL_SENT_ID, sent.Total, sent.Unread);
    // All Mail: inbox+archive+sent+drafts (approximation; excludes spam/trash).
    let total = 0;
    let unread = 0;
    for (const id of ['0', '6', '7', '8']) {
        const c = byLabel.get(id);
        if (c) {
            total += c.Total;
            unread += c.Unread;
        }
    }
    byLabel.set(ALL_MAIL_ID, { LabelID: ALL_MAIL_ID, Total: total, Unread: unread });
    byLabel.set(STARRED_ID, { LabelID: STARRED_ID, Total: 0, Unread: 0 });
    for (const label of state.localLabels) {
        const id = `origami-label:${label.id}`;
        byLabel.set(id, {
            LabelID: id,
            Total: (state.labelAssignments[id] ?? []).length,
            Unread: 0,
        });
    }
    return [...byLabel.values()];
}

async function countsWithCategories(state: BridgeState) {
    const base = countsFor(state).filter((row) => !CATEGORY_LABEL_ID_SET.has(row.LabelID));
    const folderIds = folderIdsForListLabel(state, SYSTEM_LABELS.Inbox.id);
    const allMailFolderIds = folderIdsForListLabel(state, ALL_MAIL_ID);
    const localLabelCounts = await Promise.all(
        state.localLabels.map(async (label) => {
            const id = `origami-label:${label.id}`;
            const ids = [...new Set(state.labelAssignments[id] ?? [])];
            if (ids.length === 0) return [id, { total: 0, unread: 0 }] as const;
            if (!accountFilterDbId) {
                const counted = await invoke('count_envelopes_by_ids', { ids }).catch(
                    () => null
                );
                if (
                    counted &&
                    Number.isFinite(Number(counted.total)) &&
                    Number.isFinite(Number(counted.unread))
                ) {
                    return [
                        id,
                        {
                            total: Math.max(0, Number(counted.total)),
                            unread: Math.max(0, Number(counted.unread)),
                        },
                    ] as const;
                }
            }
            const envs: OrigamiEnvelope[] =
                (await invoke('get_envelopes_by_ids', { ids }).catch(() => [])) ?? [];
            const filtered = filterByAccount(state, Array.isArray(envs) ? envs : []);
            return [
                id,
                { total: filtered.length, unread: filtered.filter(isUnread).length },
            ] as const;
        })
    );
    const [rows, allMailTotal, allMailUnread, starredTotal, starredUnread, draftSummaries] =
        await Promise.all([
            invoke('category_counts', { folderIds }).catch(() => []),
            invoke('count_label_envelopes', { folderIds: allMailFolderIds }).catch(() => null),
            invoke('count_label_envelopes', { folderIds: allMailFolderIds, unreadOnly: true }).catch(
                () => null
            ),
            invoke('count_label_envelopes', {
                folderIds: allMailFolderIds,
                starredOnly: true,
            }).catch(() => null),
            invoke('count_label_envelopes', {
                folderIds: allMailFolderIds,
                starredOnly: true,
                unreadOnly: true,
            }).catch(() => null),
            listPersistedDraftSummaries(state),
        ]);
    // Drafts with a remote copy are already included in the core folder totals.
    // Only local-only drafts need to be added, otherwise synced drafts count twice.
    const localOnlyDrafts = draftSummaries.filter(
        (summary) => !summary.hasRemote && (!accountFilterDbId || summary.accountId === accountFilterDbId)
    ).length;
    if (localOnlyDrafts > 0) {
        const addTo = (labelId: string) => {
            let row = base.find((entry) => entry.LabelID === labelId);
            if (!row) {
                row = { LabelID: labelId, Total: 0, Unread: 0 };
                base.push(row);
            }
            row.Total += localOnlyDrafts;
        };
        addTo(SYSTEM_LABELS.Drafts.id);
        addTo(ALL_DRAFTS_ID);
    }
    for (const row of (rows ?? []) as any[]) {
        if (!Array.isArray(row)) continue;
        base.push({
            LabelID: String(row[0]),
            Total: Number(row[1]) || 0,
            Unread: Number(row[2]) || 0,
        });
    }
    if (typeof allMailTotal === 'number') {
        const allMail = base.find((row) => row.LabelID === ALL_MAIL_ID);
        if (allMail) {
            allMail.Total = allMailTotal;
            allMail.Unread = typeof allMailUnread === 'number' ? allMailUnread : allMail.Unread;
        }
    }
    let starred = base.find((row) => row.LabelID === STARRED_ID);
    if (!starred) {
        starred = { LabelID: STARRED_ID, Total: 0, Unread: 0 };
        base.push(starred);
    }
    if (typeof starredTotal === 'number') starred.Total = starredTotal;
    if (typeof starredUnread === 'number') starred.Unread = starredUnread;
    for (const [labelId, counts] of localLabelCounts) {
        let row = base.find((entry) => entry.LabelID === labelId);
        if (!row) {
            row = { LabelID: labelId, Total: 0, Unread: 0 };
            base.push(row);
        }
        row.Total = counts.total;
        row.Unread = counts.unread;
    }
    return base;
}

// ------------------------------------------------------------------- routes

const requestLog: string[] = [];
(window as any).__origamiLog = requestLog;

function logRoute(route: string) {
    // Counts poll constantly and would drown out real errors.
    if (route.includes('/count')) return;
    if (requestLog.length < 600) requestLog.push(route);
}

const undoRegistry = new Map<string, () => Promise<void>>();
let undoSequence = 0;
const pendingMessageEvents: { ID: string; Action: number; Message?: any }[] = [];
const EVENT_ACTION_DELETE = 0;
const EVENT_ACTION_UPDATE_FLAGS = 3;

function queueDraftListEvent(action: number, message: any) {
    const id = String(message?.ID ?? '');
    if (!id) return;
    const event = {
        ID: id,
        Action: action,
        Message: action === EVENT_ACTION_DELETE ? undefined : message,
    };
    const existing = pendingMessageEvents.findIndex((item) => item.ID === id);
    if (existing >= 0) {
        if (action === EVENT_ACTION_DELETE) pendingMessageEvents[existing] = event;
        else if (pendingMessageEvents[existing].Action !== EVENT_ACTION_DELETE) {
            pendingMessageEvents[existing] = event;
        }
    } else {
        pendingMessageEvents.push(event);
    }
    if (pendingMessageEvents.length > 200) pendingMessageEvents.shift();
}

function takePendingMessageEvents() {
    return pendingMessageEvents.splice(0);
}

const DRAFT_SYNC_DEBOUNCE_MS = 250;
const composerDraftSyncState = new Map<
    string,
    { timer: ReturnType<typeof setTimeout> | null; running: boolean; dirty: boolean }
>();

function scheduleComposerDraftSync(id: string) {
    let state = composerDraftSyncState.get(id);
    if (!state) {
        state = { timer: null, running: false, dirty: false };
        composerDraftSyncState.set(id, state);
    }
    state.dirty = true;
    if (state.timer || state.running) return;
    state.timer = setTimeout(() => {
        state!.timer = null;
        void runComposerDraftSync(id);
    }, DRAFT_SYNC_DEBOUNCE_MS);
}

async function runComposerDraftSync(id: string) {
    const state = composerDraftSyncState.get(id);
    if (!state || state.running) return;
    state.running = true;
    try {
        do {
            state.dirty = false;
            try {
                await invoke('sync_composer_draft', { id });
            } catch (error) {
                logRoute(`sync_composer_draft failed ${String(error)}`);
            }
        } while (state.dirty);
    } finally {
        state.running = false;
        if (!state.dirty && !state.timer) composerDraftSyncState.delete(id);
    }
}

function cancelComposerDraftSync(id: string) {
    const state = composerDraftSyncState.get(id);
    if (state?.timer) clearTimeout(state.timer);
    composerDraftSyncState.delete(id);
}

const hasOwnField = (object: any, key: string) =>
    Boolean(object && typeof object === 'object' && Object.prototype.hasOwnProperty.call(object, key));

async function persistComposerDraft(
    state: BridgeState,
    id: string,
    msg: any
): Promise<boolean> {
    try {
        const fmt = (list: any[]) =>
            (list ?? [])
                .map((r: any) => (typeof r === 'string' ? r : r.Address ?? ''))
                .filter(Boolean)
                .join(', ');
        const account = resolveDraftAccount(state, msg.AddressID);
        const accountId = account?.id ?? primaryAccount(state).id;
        let expiresIn: string | null = null;
        const expiresRaw = hasOwnField(msg, 'OrigamiExpiresIn')
            ? msg.OrigamiExpiresIn
            : msg.draftFlags?.expiresIn;
        if (expiresRaw instanceof Date && !Number.isNaN(expiresRaw.getTime())) {
            expiresIn = expiresRaw.toISOString();
        } else if (typeof expiresRaw === 'string' || typeof expiresRaw === 'number') {
            const parsed = new Date(expiresRaw);
            if (!Number.isNaN(parsed.getTime())) expiresIn = parsed.toISOString();
        }
        const rawPassword = hasOwnField(msg, 'OrigamiPassword')
            ? msg.OrigamiPassword
            : msg.Password;
        const password =
            typeof rawPassword === 'string' && rawPassword ? rawPassword : null;
        const rawPasswordHint = hasOwnField(msg, 'OrigamiPasswordHint')
            ? msg.OrigamiPasswordHint
            : msg.PasswordHint;
        const passwordHint =
            typeof rawPasswordHint === 'string' && rawPasswordHint ? rawPasswordHint : null;
        const rawInReplyTo = hasOwnField(msg, 'InReplyTo') ? msg.InReplyTo : msg.inReplyTo;
        const inReplyTo =
            typeof rawInReplyTo === 'string'
                ? rawInReplyTo.trim().replace(/^<+|>+$/g, '') || null
                : null;
        const rawReferences = hasOwnField(msg, 'References')
            ? msg.References
            : msg.references;
        const references = Array.isArray(rawReferences)
            ? rawReferences
                  .map((value: any) =>
                      typeof value === 'string'
                          ? value.trim().replace(/^<+|>+$/g, '')
                          : ''
                  )
                  .filter(Boolean)
            : [];
        let expirationTime = Number(msg.ExpirationTime ?? 0) || 0;
        if (expiresIn) {
            const parsed = new Date(expiresIn);
            if (!Number.isNaN(parsed.getTime())) {
                expirationTime = Math.floor(parsed.getTime() / 1000);
            }
        } else if (hasOwnField(msg, 'OrigamiExpiresIn')) {
            expirationTime = 0;
        }
        await invoke('save_composer_draft', {
            id,
            draft: {
                accountId,
                draft: {
                    to: fmt(msg.ToList),
                    cc: fmt(msg.CCList),
                    bcc: fmt(msg.BCCList),
                    subject: msg.Subject ?? '',
                    html: typeof msg.Body === 'string' ? msg.Body : '',
                    composeMode: msg.MIMEType === 'text/plain' ? 'plain' : 'rich',
                    flags: Number(msg.Flags ?? 0) || 0,
                    password,
                    passwordHint,
                    expirationTime,
                    expiresIn,
                },
                attachments: (state.composerAttachments.get(id) ?? []).map((a) => ({
                    name: a.name,
                    mime: a.mime,
                    dataBase64: a.dataBase64,
                    contentId: a.contentId || null,
                    contentDisposition: a.contentId ? 'inline' : 'attachment',
                })),
                threading: {
                    inReplyTo,
                    references,
                },
            },
        });
        scheduleComposerDraftSync(id);
        return true;
    } catch (e) {
        logRoute(`save_composer_draft failed ${String(e)}`);
        return false;
    }
}

async function restoreDraftFromSnapshot(
    snapshot: PendingSentSnapshot,
    entryId: number
): Promise<string | null> {
    try {
        const state = await loadState();
        const baseId = String(snapshot.message?.ID ?? `draft-${entryId}`);
        const id = `${baseId}-failed-${entryId}`;
        if (state.localDrafts.has(id)) return id;
        const existingRecord = await findPersistedDraftRecord(state, id).catch(() => null);
        if (existingRecord) {
            cachePersistedDraftRecord(state, existingRecord);
            return id;
        }
        const restored = {
            ...snapshot.message,
            ID: id,
            ConversationID: normalizeDraftConversationId(id, null),
            ParsedHeaders: { 'x-origami-plain': '1' },
        };
        const restoredAttachments = (snapshot.attachments ?? []).map(
            (attachment, index) => ({
                ...attachment,
                id: `origami-att-${id}-${index}`,
            })
        );
        const previousMetadata = Array.isArray(restored.Attachments)
            ? restored.Attachments
            : [];
        const restoredMetadata = restoredAttachments.map((attachment, index) => ({
            ...(previousMetadata[index] ?? {}),
            ID: attachment.id,
            Disposition: attachment.contentId ? 'inline' : 'attachment',
            Name: attachment.name,
            MIMEType: attachment.mime,
            Size: attachment.size,
            MessageID: id,
            ConversationID: restored.ConversationID,
        }));
        restored.Attachments = restoredMetadata;
        restored.AttachmentsMetadata = restoredMetadata;
        restored.NumAttachments = restoredAttachments.length;
        state.localDrafts.set(id, restored);
        state.composerAttachments.set(id, restoredAttachments);
        const saved = await persistComposerDraft(state, id, restored);
        if (!saved) {
            state.localDrafts.delete(id);
            state.composerAttachments.delete(id);
            return null;
        }
        queueDraftListEvent(EVENT_ACTION_UPDATE_FLAGS, draftListEventMessage(state, restored));
        notifyOrigamiMailboxChanged();
        return id;
    } catch (error) {
        logRoute(`restore failed send draft failed ${String(error)}`);
        return null;
    }
}

async function applySnapshotOutcome(snapshot: PendingSentSnapshot, outcome: PendingSendOutcome) {
    if (outcome.delivered || !outcome.terminal) return;
    await restoreDraftFromSnapshot(snapshot, 0);
}

function normalizeThreadingId(value: unknown): string {
    return typeof value === 'string' ? value.trim().replace(/^<+|>+$/g, '') : '';
}

async function resolveParentThreading(
    state: BridgeState,
    parentId: unknown,
    action: unknown
): Promise<{ inReplyTo: string; references: string[] } | null> {
    if (typeof parentId !== 'string' || !parentId.trim()) return null;
    // MESSAGE_ACTIONS.FORWARD = 2; forwards keep the reference body but must
    // not thread the new message as a reply.
    if (Number(action) === 2) return null;
    const parent = parentId.trim();
    let env = state.envelopeById.get(parent);
    if (!env) {
        env = [...state.envelopeById.values()].find(
            (candidate) =>
                (candidate.threadId ?? candidate.id) === parent ||
                normalizeMessageIdKey(candidate.messageId) === normalizeMessageIdKey(parent)
        );
    }
    let headers: any = {};
    if (env?.sources?.length) {
        try {
            headers = (await invoke('get_message_any', { sources: env.sources }))?.headers ?? {};
        } catch {
            headers = {};
        }
    }
    const parentMessageId =
        normalizeThreadingId(headers.messageId) ||
        normalizeThreadingId(env?.messageId) ||
        (!env && parent.includes('@') ? normalizeThreadingId(parent) : '');
    if (!parentMessageId) return null;
    const references: string[] = [];
    const seen = new Set<string>();
    const addReference = (value: unknown) => {
        const id = normalizeThreadingId(value);
        if (!id) return;
        const key = id.toLowerCase();
        if (seen.has(key)) return;
        seen.add(key);
        references.push(id);
    };
    if (Array.isArray(headers.inReplyTo)) {
        for (const reference of headers.inReplyTo) addReference(reference);
    }
    if (Array.isArray(headers.references)) {
        for (const reference of headers.references) addReference(reference);
    }
    addReference(parentMessageId);
    return { inReplyTo: parentMessageId, references };
}

function normalizeMessageIdKey(value: unknown): string {
    return typeof value === 'string'
        ? value.trim().replace(/^<+|>+$/g, '').toLowerCase()
        : '';
}

function normalizeDraftOptionFields(msg: any, stored: any) {
    const next = { ...stored };
    if (hasOwnField(msg, 'OrigamiPassword')) {
        if (typeof msg.OrigamiPassword === 'string' && msg.OrigamiPassword) {
            next.OrigamiPassword = msg.OrigamiPassword;
        } else {
            delete next.OrigamiPassword;
            delete next.Password;
        }
    } else if (hasOwnField(msg, 'Password')) {
        if (typeof msg.Password === 'string' && msg.Password) {
            next.OrigamiPassword = msg.Password;
        } else {
            delete next.OrigamiPassword;
            delete next.Password;
        }
    }
    if (hasOwnField(msg, 'OrigamiPasswordHint')) {
        if (typeof msg.OrigamiPasswordHint === 'string' && msg.OrigamiPasswordHint) {
            next.OrigamiPasswordHint = msg.OrigamiPasswordHint;
        } else {
            delete next.OrigamiPasswordHint;
            delete next.PasswordHint;
        }
    } else if (hasOwnField(msg, 'PasswordHint')) {
        if (typeof msg.PasswordHint === 'string' && msg.PasswordHint) {
            next.OrigamiPasswordHint = msg.PasswordHint;
        } else {
            delete next.OrigamiPasswordHint;
            delete next.PasswordHint;
        }
    }
    if (hasOwnField(msg, 'OrigamiExpiresIn')) {
        if (msg.OrigamiExpiresIn) {
            next.OrigamiExpiresIn = msg.OrigamiExpiresIn;
            const parsed = new Date(msg.OrigamiExpiresIn);
            if (!Number.isNaN(parsed.getTime())) {
                next.ExpirationTime = Math.floor(parsed.getTime() / 1000);
            }
        } else {
            delete next.OrigamiExpiresIn;
            delete next.ExpirationTime;
        }
    } else if (hasOwnField(msg, 'ExpirationTime') && !Number(msg.ExpirationTime ?? 0)) {
        delete next.OrigamiExpiresIn;
        delete next.ExpirationTime;
    }
    return next;
}

function draftListEventMessage(state: BridgeState, stored: any) {
    const threadId = normalizeDraftConversationId(stored.ID, stored.ConversationID);
    const attachments = state.composerAttachments.get(stored.ID) ?? [];
    const attachmentsMetadata = attachments.map((attachment) => ({
        ID: attachment.id,
        Disposition: attachment.contentId ? 'inline' : 'attachment',
        Name: attachment.name,
        MIMEType: attachment.mime,
        Size: attachment.size,
    }));
    const size =
        (typeof stored.Body === 'string' ? stored.Body.length : 0) +
        attachments.reduce((sum, attachment) => sum + attachment.size, 0);
    return {
        ID: stored.ID,
        ConversationID: threadId,
        Subject: stored.Subject ?? '',
        Unread: 0,
        Sender: stored.Sender ?? { Name: '', Address: '' },
        ToList: stored.ToList ?? [],
        CCList: stored.CCList ?? [],
        BCCList: stored.BCCList ?? [],
        Time: stored.Time ?? Math.floor(Date.now() / 1000),
        Size: size,
        IsReplied: 0,
        IsRepliedAll: 0,
        IsForwarded: 0,
        AddressID: stored.AddressID ?? primaryAccount(state).dbId,
        LabelIDs: [SYSTEM_LABELS.Drafts.id, ALL_DRAFTS_ID],
        ExternalID: '',
        NumAttachments: attachmentsMetadata.length || stored.NumAttachments || 0,
        Flags: 0,
        SnoozeTime: 0,
        DisplaySnoozedReminder: false,
        NewsletterSubscriptionID: null,
        MIMEType: typeof stored.MIMEType === 'string' ? stored.MIMEType : 'text/html',
        AttachmentsMetadata: attachmentsMetadata,
    };
}

function registerUndo(undo: () => Promise<void>): string {
    const token = `origami-undo-${Date.now()}-${++undoSequence}`;
    undoRegistry.set(token, undo);
    if (undoRegistry.size > 500) {
        const oldest = undoRegistry.keys().next().value;
        if (oldest) undoRegistry.delete(oldest);
    }
    return token;
}

interface EnvelopeSnapshot {
    id: string;
    mailboxId: string;
    sources: OrigamiSource[];
    flags: string[];
}

function snapshotEnvelopes(envs: OrigamiEnvelope[]): EnvelopeSnapshot[] {
    return envs.map((env) => ({
        id: env.id,
        mailboxId: env.mailboxId,
        sources: env.sources.map((source) => ({ ...source })),
        flags: [...env.flags],
    }));
}

async function restoreEnvelopeSnapshots(state: BridgeState, snapshots: EnvelopeSnapshot[]) {
    const moveRoutes = new Map<
        string,
        { from: string; to: string; items: { snapshot: EnvelopeSnapshot; uid: number }[] }
    >();
    for (const snapshot of snapshots) {
        const env = state.envelopeById.get(snapshot.id);
        const target = snapshot.sources[0];
        if (!env || !target) continue;
        const current = env.sources[0];
        if (!current || current.mailboxId === target.mailboxId) continue;
        const key = `${current.mailboxId}\u0000${target.mailboxId}`;
        const route = moveRoutes.get(key) ?? {
            from: current.mailboxId,
            to: target.mailboxId,
            items: [],
        };
        route.items.push({ snapshot, uid: current.serverUid });
        moveRoutes.set(key, route);
    }

    const restoredUids = new Map<string, number>();
    for (const route of moveRoutes.values()) {
        const serverUids = route.items.map((item) => item.uid);
        let mapping: any = null;
        try {
            mapping = await invoke('move_messages', {
                folderId: route.from,
                destinationFolderId: route.to,
                serverUids,
            });
        } catch (error) {
            logRoute(`undo move_messages failed ${route.from} -> ${route.to}: ${String(error)}`);
        }
        const uidMap = new Map<number, number>();
        if (Array.isArray(mapping)) {
            for (const pair of mapping) {
                if (Array.isArray(pair) && pair.length >= 2) {
                    uidMap.set(Number(pair[0]), Number(pair[1]));
                }
            }
        }
        route.items.forEach((item, index) => {
            const nextUid = uidMap.get(serverUids[index]);
            if (nextUid) restoredUids.set(item.snapshot.id, nextUid);
        });
    }

    for (const snapshot of snapshots) {
        const env = state.envelopeById.get(snapshot.id);
        if (!env) continue;
        const flagsChanged =
            env.flags.length !== snapshot.flags.length ||
            env.flags.some((flag) => !snapshot.flags.includes(flag)) ||
            snapshot.flags.some((flag) => !env.flags.includes(flag));
        const restoredUid = restoredUids.get(snapshot.id);
        env.sources = snapshot.sources.map((source, index) => ({
            mailboxId: source.mailboxId,
            serverUid: index === 0 && restoredUid ? restoredUid : source.serverUid,
        }));
        env.mailboxId = snapshot.mailboxId;
        env.flags = [...snapshot.flags];
        if (flagsChanged) {
            for (const source of env.sources) {
                try {
                    await invoke('store_flags', {
                        folderId: source.mailboxId,
                        serverUid: source.serverUid,
                        flags: env.flags,
                    });
                } catch {
                    // fixture mode
                }
            }
        }
    }
    await refreshFolders(state);
}

/** Re-read folders from the core and rebuild label maps (after CRUD). */
async function refreshFolders(state: BridgeState) {
    try {
        const folders: OrigamiMailbox[] = (await invoke('list_folders', { accountDbId: null })) ?? [];
        state.folders = folders;
        state.labelByMailboxId.clear();
        state.mailboxByLabelId.clear();
        for (const folder of folders) {
            const system = SYSTEM_LABELS[folder.role];
            const labelId = system ? system.id : `origami:${folder.id}`;
            state.labelByMailboxId.set(folder.id, labelId);
            const arr = state.mailboxByLabelId.get(labelId) ?? [];
            arr.push(folder.id);
            state.mailboxByLabelId.set(labelId, arr);
        }
    } catch {
        // keep cached folders on failure
    }
}

function responsesFor(ids: string[], undoToken?: string) {
    return {
        Responses: ids.map((ID) => ({ Response: { Code: 1000, ID } })),
        ...(undoToken ? { UndoToken: { Token: undoToken } } : {}),
    };
}

function emptyEventPayload() {
    return {
        More: false,
        Refresh: false,
        EventID: 'origami-0',
        Users: [],
        Addresses: [],
        UserSettings: [],
        Organizations: [],
        OrganizationSettings: [],
        OrganizationEntitlements: [],
        Subscriptions: [],
        MemberEntitlements: [],
        Members: [],
        GroupMembers: [],
        Domains: [],
        PaymentsMethods: [],
        UserInvitations: [],
        Sso: [],
        Groups: [],
        Imports: [],
        ImportReports: [],
        ImporterSyncs: [],
        Invoices: [],
        OutgoingDelegatedAccess: [],
        IncomingDelegatedAccess: [],
        GroupOwners: [],
        AuthDevices: [],
        MemberAuthDevices: [],
        LumoCredits: [],
        SessionVerification: [],
        MailSettings: [],
        Labels: [],
        Filters: [],
        IncomingForwardings: [],
        OutgoingForwardings: [],
        Contacts: [],
        ContactEmails: [],
        Calendars: [],
        CalendarMembers: [],
        CalendarUserSettings: [],
    };
}

async function handleRoute(method: string, path: string, query: URLSearchParams, body: any): Promise<any> {
    const state = await loadState();
    const seg = path.split('/').filter(Boolean);

    if (path === 'mail/v4/undoactions' && method === 'POST') {
        const token = String(body?.Token ?? '');
        const undo = undoRegistry.get(token);
        if (!undo) return { Code: 2001, Error: 'Undo token expired or unknown' };
        undoRegistry.delete(token);
        try {
            await undo();
            return {};
        } catch (error) {
            logRoute(`undo failed ${String(error)}`);
            return { Code: 2001, Error: String(error) };
        }
    }

    // Users / settings / addresses (bootstrap preloads)
    if (path.endsWith('core/v4/users') || path.endsWith('core/v4/users/me')) {
        return { User: fakeUser(state) };
    }
    if (path.endsWith('core/v4/organizations') && method === 'GET') {
        return {
            Organization: {
                ID: 'origami-local',
                Name: 'Origami',
                DisplayName: 'Origami',
                Settings: { MailCategoryViewEnabled: true },
            },
        };
    }
    if (path.endsWith('core/v4/organizations/settings') && method === 'GET') {
        return { MailCategoryViewEnabled: true };
    }
    if (path.includes('core/v4/settings') && method === 'GET') {
        // Empty object crashes listeners doing BigInt(UsedClientFlags)
        // and Flags.PasswordReminderOptOut checks.
        const userDefaults = {
                '2FA': { Enabled: 0, Allowed: 0, ExpirationTime: null, RegisteredKeys: [], MaxRegisteredKeys: 0 },
                AIAssistantFlags: 1,
                AppWelcome: {},
                BreachAlerts: { Eligible: 0, Value: 0, EmailNotifications: 0 },
                CrashReports: 0,
                DateFormat: 1,
                DeviceRecovery: 0,
                Density: 1,
                EarlyAccess: 0,
                Email: { Value: '', Status: 0, Notify: 0, Reset: 0, UpdateTime: null },
                Flags: {
                    Welcomed: 1,
                    SupportPgpV6Keys: 0,
                    EdmOptOut: 1,
                    DisplayTrialEndModal: 0,
                    PasswordReminderOptOut: 1,
                    Fido2CredentialsPinOptIn: 0,
                },
                HideSidePanel: 0,
                InvoiceText: '',
                Locale: 'en-US',
                LogAuth: 0,
                News: 0,
                Phone: { Value: '', Status: 0, Notify: 0, Reset: 0, UpdateTime: null },
                Password: { Mode: 1, ExpirationTime: 0 },
                Mnemonic: { UpdateTime: null },
                HighSecurity: { Eligible: 0, Value: 0, SummaryEmail: 0 },
                SessionAccountRecovery: 0,
                LoginIdentifierPolicy: 0,
                Telemetry: 0,
                // Origami lift: force Proton's Snow light base theme;
                // Origami paper tokens are layered on top by the shell
                // (shell/origami.css). Mode 2 = Light, LightTheme 2 = Snow.
                Theme: { Mode: 2, LightTheme: 2, DarkTheme: 0, FontSize: 0, FontFace: 0, Features: 0 },
                ThemeType: 2,
                TimeFormat: 1,
                WeekStart: 1,
                WelcomeFlag: 1,
                Welcome: 0,
                ProductDisabled: { Mail: 0, VPN: 0, Calendar: 0, Drive: 0, Pass: 0, Wallet: 0 },
                UsedClientFlags: 0,
                OrganizationPolicy: { Enforced: 0 },
                NextPasswordReminderTime: null,
                EmergencyContactsLastModifiedTime: null,
                QrCodeSignInLastModifiedTime: null,
                RecoveryContactsLastModifiedTime: null,
                SignedInResetLastModifiedTime: null,
                UsedClients: [],
            };
        const storedUser = getOrigamiPref<Record<string, any>>('userSettings', {});
        return {
            UserSettings: {
                ...userDefaults,
                ...storedUser,
                // Native Proton theming is driven from the day/night
                // slots so Proton's own ThemeProvider loads the exact
                // theme stylesheet (see nativeThemeSettingPayload).
                Theme: nativeThemeSettingPayload(getOrigamiThemeSlots(), resolveOrigamiTheme()),
            },
        };
    }
    if (path.startsWith('core/v4/settings') && method === 'PUT') {
        // Per-key sub-paths (e.g. settings/density) all land here; Proton
        // update flows expect the full merged UserSettings back. Some
        // flows send Theme fields flat — nest them before storing.
        const stored = getOrigamiPref<Record<string, any>>('userSettings', {});
        const normalized: Record<string, any> = { ...(body ?? {}) };
        const themeKeys = ['Mode', 'LightTheme', 'DarkTheme', 'FontSize', 'FontFace'];
        if (themeKeys.some((k) => k in normalized)) {
            const theme: Record<string, any> = { ...(stored.Theme ?? {}) };
            for (const k of themeKeys) {
                if (k in normalized) {
                    theme[k] = normalized[k];
                    delete normalized[k];
                }
            }
            normalized.Theme = theme;
        }
        setOrigamiPref('userSettings', { ...stored, ...normalized });
        return handleRoute('GET', 'core/v4/settings', query, undefined);
    }
    if (path.includes('core/v4/users/apps')) {
        return { Apps: [] };
    }
    if (path.includes('core/v4/keys/all')) {
        return { Address: { Keys: [] }, Unverified: { Keys: [] } };
    }
    if (path.includes('account/v1/session-verifications') && method === 'GET') {
        return { SessionVerificationRequests: [] };
    }
    // Bootstrap preloads that otherwise return {} and crash renderers
    // (e.g. hasEntitlement doing OrganizationEntitlements.find).
    if (path.includes('entitlements') && path.includes('core/v')) {
        return { UserEntitlements: [], OrganizationEntitlements: [], MemberEntitlements: [] };
    }
    if (path.includes('core/v4/users/invitations') && method === 'GET') {
        return { UserInvitations: [] };
    }
    if (path.endsWith('mail/v4/filters') && method === 'GET') {
        return { Filters: [] };
    }
    if (path.includes('payments/v6/subscription/latest')) {
        return { Subscription: null };
    }
    if (path.includes('newsletter-subscriptions') && method === 'GET') {
        return { NewsletterSubscriptions: [], NextPage: null, Total: 0 };
    }
    if (path.endsWith('calendar/v1/user-settings')) {
        return {
            CalendarUserSettings: {
                DefaultCalendarID: null,
                WeekLength: 7,
                DisplayWeekNumber: 0,
                AutoDetectPrimaryTimezone: 1,
                PrimaryTimezone: 'UTC',
                DisplaySecondaryTimezone: 0,
                SecondaryTimezone: null,
                ViewPreference: 0,
                InviteLocale: null,
                AutoImportInvite: 0,
            },
        };
    }
    if (path.endsWith('calendar/v1') && method === 'GET') {
        return { Calendars: [] };
    }
    if (path.includes('core/v4/addresses') && method === 'GET') {
        return {
            Addresses: state.accounts.map((a) => ({
                ID: a.dbId,
                Email: a.email,
                Name: a.name,
                DisplayName: a.name,
                Status: 1,
                Type: 1,
                Send: 1,
                Receive: 1,
                Order: 0,
                Signature: '',
                Keys: [],
            })),
        };
    }
    if (path.endsWith('core/v4/labels/available') && method === 'GET') {
        const name = query.get('Name') ?? '';
        return { Available: !systemLabels(state).some((l: any) => l.Name === name) };
    }
    if (path.endsWith('core/v4/labels/order') || path.endsWith('core/v4/labels/order/tree')) {
        // Local order follows the core folder order / label creation order;
        // accept Proton's reorder request without erroring.
        return {};
    }
    if (path.includes('core/v4/labels') && method === 'GET') {
        // Proton fetches labels once per Type and concatenates; honor
        // the filter so entries are not duplicated fourfold.
        const typeParam = Number(query.get('Type'));
        const all = systemLabels(state);
        return { Labels: typeParam ? all.filter((l: any) => l.Type === typeParam) : all };
    }
    // Folder CRUD: Proton labels Type=3 map to Origami folders. Core
    // failures return a non-1000 Code so Proton surfaces the error
    // instead of treating the envelope as success.
    const folderError = (e: any) => ({ Code: 2001, Error: String(e?.message ?? e) });
    if (path === 'core/v4/labels' && method === 'POST') {
        const name = String(body?.Name ?? '').trim();
        const labelType = Number(body?.Type ?? 3);
        if (!name) {
            return { Code: 2001, Error: labelType === 1 ? 'Label name is required' : 'Folder name is required' };
        }
        if (labelType === 1) {
            const label: LocalLabel = {
                id: `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
                name,
                color: String(body?.Color ?? '#6d4aff'),
                order: state.localLabels.length + 1,
            };
            state.localLabels.push(label);
            setOrigamiPref('local-labels', state.localLabels);
            return {
                Label: {
                    ID: `origami-label:${label.id}`,
                    Name: label.name,
                    Color: label.color,
                    Type: 1,
                    Display: 1,
                    Order: 10 + label.order,
                    Path: '',
                    Priority: 0,
                },
            };
        }
        if (labelType !== 3) {
            return { Code: 2001, Error: 'Unsupported label type' };
        }
        const account = accountFilterDbId
            ? (state.accounts.find((a) => a.dbId === accountFilterDbId) ?? primaryAccount(state))
            : primaryAccount(state);
        try {
            await invoke('create_folder', { accountId: account.id, name });
        } catch (e) {
            return folderError(e);
        }
        await refreshFolders(state);
        const created = state.folders.find((f) => f.name === name && f.accountId === account.dbId);
        if (!created) {
            return { Code: 2001, Error: `Folder "${name}" was not created` };
        }
        return {
            Label: {
                ID: `origami:${created.id}`,
                Name: created.name,
                Color: body?.Color ?? '#888888',
                Type: 3,
                Order: 10,
                Path: '',
                Priority: 0,
                AccountID: created.accountId,
            },
        };
    }
    const labelIdMatch = path.match(/core\/v4\/labels\/([^/]+)$/);
    if (labelIdMatch && method === 'PUT') {
        const labelId = decodeURIComponent(labelIdMatch[1]);
        const name = String(body?.Name ?? '').trim();
        if (labelId.startsWith('origami-label:')) {
            const id = labelId.slice('origami-label:'.length);
            const label = state.localLabels.find((l) => l.id === id);
            if (!label) return { Code: 2001, Error: 'Label not found' };
            if (name) label.name = name;
            if (body?.Color) label.color = String(body.Color);
            setOrigamiPref('local-labels', state.localLabels);
            return {
                Label: {
                    ID: labelId,
                    Name: label.name,
                    Color: label.color,
                    Type: 1,
                    Display: 1,
                    Order: 10 + label.order,
                    Path: '',
                    Priority: 0,
                },
            };
        }
        if (CATEGORY_LABEL_ID_SET.has(labelId)) {
            const overrides = { ...getOrigamiPref<Record<string, any>>('category-settings', {}) };
            const current = overrides[labelId] ?? {};
            const next: Record<string, any> = { ...current };
            if (name) next.Name = name;
            if (body?.Color) next.Color = String(body.Color);
            if (body?.Display !== undefined) next.Display = Number(body.Display) ? 1 : 0;
            if (body?.Notify !== undefined) next.Notify = Number(body.Notify) ? 1 : 0;
            overrides[labelId] = next;
            setOrigamiPref('category-settings', overrides);
            return { Label: systemLabels(state).find((l: any) => l.ID === labelId) ?? {} };
        }
        const folderId = labelId.startsWith('origami:') ? labelId.slice('origami:'.length) : null;
        if (!folderId) {
            return { Code: 2001, Error: 'Only custom labels or folders can be renamed' };
        }
        if (!name) {
            return { Code: 2001, Error: 'Folder name is required' };
        }
        try {
            await invoke('rename_folder', { folderId, name });
        } catch (e) {
            return folderError(e);
        }
        await refreshFolders(state);
        const folder = state.folders.find((f) => f.id === folderId);
        return {
            Label: folder
                ? {
                      ID: `origami:${folder.id}`,
                      Name: folder.name,
                      Color: body?.Color ?? '#888888',
                      Type: 3,
                      Order: 10,
                      Path: '',
                      Priority: 0,
                      AccountID: folder.accountId,
                  }
                : {},
        };
    }
    if (labelIdMatch && method === 'DELETE') {
        const labelId = decodeURIComponent(labelIdMatch[1]);
        if (labelId.startsWith('origami-label:')) {
            const id = labelId.slice('origami-label:'.length);
            state.localLabels = state.localLabels.filter((l) => l.id !== id);
            delete state.labelAssignments[labelId];
            setOrigamiPref('local-labels', state.localLabels);
            setOrigamiPref('label-assignments', state.labelAssignments);
            return {};
        }
        const folderId = labelId.startsWith('origami:') ? labelId.slice('origami:'.length) : null;
        if (!folderId) {
            return { Code: 2001, Error: 'Only custom labels or folders can be deleted' };
        }
        try {
            await invoke('delete_folder', { folderId });
        } catch (e) {
            return folderError(e);
        }
        await refreshFolders(state);
        return {};
    }
    // Applying / removing local labels on messages or conversations.
    if (
        method === 'PUT' &&
        (path === 'mail/v4/messages/label' ||
            path === 'mail/v4/messages/unlabel' ||
            path === 'mail/v4/conversations/label' ||
            path === 'mail/v4/conversations/unlabel')
    ) {
        const labelId = String(body?.LabelID ?? '');
        const ids: string[] = Array.isArray(body?.IDs) ? body.IDs.map(String) : [];
        const isCategory = CATEGORY_LABEL_ID_SET.has(labelId);
        const isLocalLabel = labelId.startsWith('origami-label:');
        const isCustomFolder = labelId.startsWith('origami:');
        // System folder moves (Trash/Archive/Spam/Inbox...) are handled by
        // the mutation section below. Only custom labels and categories are
        // local-only metadata here; swallowing system labels left messages
        // in their source folder after a bogus successful move response.
        if (isCategory || isLocalLabel || isCustomFolder) {
            if (isCategory && !path.endsWith('/unlabel')) {
                const previousRows: [string, string, string][] =
                    (await invoke('category_overrides').catch(() => [])) ?? [];
                const isConversation = path.includes('/conversations/');
                const entries: { folderId: string; serverUid: number; conversationId?: string }[] = [];
                const seen = new Set<string>();
                for (const envelope of state.envelopeById.values()) {
                    const conversationId = envelope.threadId ?? envelope.id;
                    const matched = isConversation
                        ? ids.includes(conversationId)
                        : ids.includes(envelope.id);
                    if (!matched) continue;
                    for (const source of envelope.sources ?? []) {
                        const key = `${source.mailboxId}:${source.serverUid}`;
                        if (seen.has(key)) continue;
                        seen.add(key);
                        entries.push({
                            folderId: source.mailboxId,
                            serverUid: source.serverUid,
                            ...(isConversation ? { conversationId } : {}),
                        });
                    }
                }
                if (entries.length > 0) {
                    await invoke('set_category_overrides', { entries, category: labelId });
                    await refreshCategoryOverrides(state);
                    notifyOrigamiCategoryOverridesChanged();
                }
                const token = registerUndo(async () => {
                    await invoke('replace_category_overrides', { rows: previousRows });
                    await refreshCategoryOverrides(state);
                    notifyOrigamiCategoryOverridesChanged();
                });
                return responsesFor(ids, token);
            }
            if (isLocalLabel) {
                const previousAssignments = Object.fromEntries(
                    Object.entries(state.labelAssignments).map(([key, value]) => [key, [...value]])
                );
                const set = new Set(state.labelAssignments[labelId] ?? []);
                const tokens = localLabelAssignmentTokens(
                    state,
                    ids,
                    path.includes('/conversations/') ? 'conversations' : 'messages'
                );
                if (path.endsWith('/unlabel')) {
                    for (const token of tokens) set.delete(token);
                } else {
                    for (const token of tokens) set.add(token);
                }
                state.labelAssignments[labelId] = [...set];
                setOrigamiPref('label-assignments', state.labelAssignments);
                const token = registerUndo(async () => {
                    state.labelAssignments = previousAssignments;
                    setOrigamiPref('label-assignments', previousAssignments);
                });
                return responsesFor(ids, token);
            }
            if (isCustomFolder) {
                // Fall through so custom folders use a real IMAP move.
            }
        }
    }
    if (path.includes('mail/v4/incomingdefaults') && method === 'GET') {
        return { IncomingDefaults: [], Total: 0 };
    }
    if (
        path.endsWith('contacts/v4/contacts/emails') ||
        path.includes('contacts/v4/contacts/emails?')
    ) {
        if (method === 'GET') {
            const saved = loadOrigamiAddressBook();
            const correspondents: any[] =
                (await invoke('list_correspondents', { limit: 1000 }).catch(() => [])) ?? [];
            const map = new Map<
                string,
                {
                    ID: string;
                    Email: string;
                    Name: string;
                    Type: string[];
                    Defaults: number;
                    Order: number;
                    ContactID: string;
                    LabelIDs: string[];
                    LastUsedTime: number;
                }
            >();
            for (const person of Array.isArray(correspondents) ? correspondents : []) {
                const email = String(person?.addr ?? '').trim();
                if (!email) continue;
                const key = email.toLowerCase();
                const lastSeen = Number(person?.lastSeen ?? person?.last_seen ?? 0);
                const sent = Number(person?.sentCount ?? person?.sent_count ?? 0);
                map.set(key, {
                    ID: `origami-correspondent-${key}`,
                    Email: email,
                    Name: String(person?.name || email),
                    Type: ['other'],
                    Defaults: 0,
                    Order: 0,
                    ContactID: `origami-correspondent-${key}`,
                    LabelIDs: [],
                    LastUsedTime: Number.isFinite(lastSeen) && lastSeen > 0 ? lastSeen : sent,
                });
            }
            for (const contact of saved) {
                const email = String(contact.addr ?? '').trim();
                if (!email) continue;
                const key = email.toLowerCase();
                const existing = map.get(key);
                map.set(key, {
                    ID: existing?.ID ?? `origami-contact-${key}`,
                    Email: email,
                    Name: String(contact.name || existing?.Name || email),
                    Type: existing?.Type ?? ['other'],
                    Defaults: existing?.Defaults ?? 0,
                    Order: 0,
                    ContactID: existing?.ContactID ?? `origami-contact-${key}`,
                    LabelIDs: existing?.LabelIDs ?? [],
                    LastUsedTime: existing?.LastUsedTime ?? 0,
                });
            }
            const emailFilter = String(query.get('Email') ?? '').trim().toLowerCase();
            const rows = [...map.values()].filter(
                (row) => !emailFilter || row.Email.toLowerCase() === emailFilter
            );
            const total = rows.length;
            const rawPage = Number(query.get('Page') ?? 0);
            const rawPageSize = Number(query.get('PageSize') ?? 1000);
            const page = Number.isFinite(rawPage) ? Math.max(0, Math.floor(rawPage)) : 0;
            const pageSize =
                Number.isFinite(rawPageSize) && rawPageSize > 0
                    ? Math.min(1000, Math.floor(rawPageSize))
                    : 1000;
            const start = page * pageSize;
            const ContactEmails = rows
                .slice(start, start + pageSize)
                .map((row, index) => ({ ...row, Order: start + index }));
            return { ContactEmails, Total: total };
        }
        return {};
    }
    if (path.includes('calendar/v1/timezones') && method === 'GET') {
        return { TimeZones: [{ Timezone: 'UTC' }, { Timezone: 'Europe/Paris' }] };
    }
    if (path.includes('mail/v4/settings') && method === 'GET') {
        // Empty object leaves DraftMIMEType undefined, so new drafts
        // never render an editor (composer stuck at "Loading message").
        const mailDefaults = {
                DisplayName: '',
                Signature: '',
                Theme: '',
                AutoResponder: {
                    StartTime: 0,
                    EndTime: 0,
                    Repeat: 0,
                    DaysSelected: [],
                    Subject: 'Auto',
                    Message: '',
                    IsEnabled: false,
                    Zone: 'Europe/Zurich',
                },
                AutoSaveContacts: 1,
                ComposerMode: 0,
                MessageButtons: 0,
                HideRemoteImages: 0,
                HideEmbeddedImages: 0,
                ShowMoved: 0,
                ViewMode: 0,
                ViewLayout: 0,
                SwipeLeft: 3,
                SwipeRight: 0,
                Shortcuts: 1,
                PMSignature: 0,
                ImageProxy: 2,
                RightToLeft: 0,
                AttachPublicKey: 0,
                Sign: 0,
                PGPScheme: 16,
                PromptPin: 0,
                NumMessagePerPage: 50,
                DraftMIMEType: 'text/html',
                StickyLabels: 0,
                ConfirmLink: 1,
                DelaySendSeconds: 10,
                EnableFolderColor: 0,
                InheritParentFolderColor: 1,
                FontFace: null,
                FontSize: null,
                PMSignatureReferralLink: 0,
                SpamAction: null,
                BlockSenderConfirmation: null,
                HideSenderImages: 0,
                AutoDeleteSpamAndTrashDays: null,
                UnreadFavicon: 0,
                RecipientLimit: 100,
                AlmostAllMail: 0,
                ReceiveMIMEType: 'text/html',
                ShowMIMEType: 'text/html',
                PageSize: 50,
                NextMessageOnMove: 1,
                RemoveImageMetadata: false,
                KT: 0,
                MailCategoryView: true,
                MailCategoryViewCountersEnabled: true,
                ByoeNewMessageReminder: false,
            };
        return {
            MailSettings: { ...mailDefaults, ...getOrigamiPref<Record<string, any>>('mailSettings', {}) },
        };
    }
    if (path.startsWith('mail/v4/settings') && method === 'PUT') {
        // Per-key sub-paths (settings/viewlayout, settings/shortcuts, ...)
        // land here; Proton's updateMailSetting thunk expects the full
        // merged MailSettings back. Normalize Proton's aliased wire
        // field names (DraftMIMEType arrives as MIMEType, auto-delete
        // window as Days) so stored keys match the GET payload shape.
        const stored = getOrigamiPref<Record<string, any>>('mailSettings', {});
        const normalized: Record<string, any> = { ...(body ?? {}) };
        if ('MIMEType' in normalized) {
            normalized.DraftMIMEType = normalized.MIMEType;
            delete normalized.MIMEType;
        }
        if ('Days' in normalized) {
            normalized.AutoDeleteSpamAndTrashDays = normalized.Days;
            delete normalized.Days;
        }
        setOrigamiPref('mailSettings', { ...stored, ...normalized });
        return handleRoute('GET', 'mail/v4/settings', query, undefined);
    }
    if (path.includes('/events') || path.endsWith('/events')) {
        if (path.endsWith('/latest')) {
            return { EventID: 'origami-0' };
        }
        // Background polling stays quiet, but explicit refreshes (event
        // manager call() after an action or undo) must finish immediately.
        if (query.get('Trigger') !== 'Timer') {
            return { ...emptyEventPayload(), Messages: takePendingMessageEvents() };
        }
        await new Promise((r) => setTimeout(r, 15000));
        return { ...emptyEventPayload(), Messages: takePendingMessageEvents() };
    }
    if (path.includes('core/v4/features') && method === 'GET') {
        const requested = (query.get('Code') ?? '')
            .split(',')
            .map((code) => code.trim())
            .filter(Boolean);
        return {
            Features: requested.map((code) => ({
                Code: code,
                Type: 'boolean',
                DefaultValue: false,
                Value: code === 'NumAttachmentsWithoutEmbedded',
                Minimum: 0,
                Maximum: 0,
                Global: true,
                Writable: false,
                ExpirationTime: 0,
                UpdateTime: 0,
            })),
        };
    }
    if (path.includes('importer/v1/sync') && method === 'GET') {
        return { Syncs: [] };
    }
    if (path.includes('feature/v2/frontend') || path.includes('unleash')) {
        // Proton's coloured sender-initial avatars are behind these flags.
        return {
            toggles: [
                { name: 'AvatarColorWeb', enabled: true, variant: null },
                { name: 'AvatarColorWebUserDropDown', enabled: true, variant: null },
            ],
            version: 1,
        };
    }
    if (path.includes('feature')) {
        return {};
    }

    // Counts
    // Proton's counts thunks read `{ Counts }`; returning the wrong
    // key left the model value undefined, so its 5-day cache never
    // populated and every render refetched (~12x/sec busy loop).
    if (path.endsWith('mail/v4/conversations/count')) {
        return { Counts: await countsWithCategories(state) };
    }
    if (path.endsWith('mail/v4/messages/count')) {
        return { Counts: await countsWithCategories(state) };
    }

    // Conversation detail
    const convMatch = path.match(/mail\/v4\/conversations\/([^/]+)$/);
    if (convMatch && method === 'GET') {
        const conversationId = decodeURIComponent(convMatch[1]);
        let envs: OrigamiEnvelope[] = [];
        const cached = [...state.envelopeById.values()].filter(
            (e) => (e.threadId ?? e.id) === conversationId,
        );
        if (cached.length > 0) {
            envs = cached;
        } else {
            const inbox = await envelopesForLabel(state, '0');
            envs = inbox.filter((e) => (e.threadId ?? e.id) === conversationId);
            if (envs.length === 0 && state.envelopeById.has(conversationId)) {
                envs = [state.envelopeById.get(conversationId)!];
            }
            if (envs.length === 0) {
                const record = await findPersistedDraftRecord(state, conversationId);
                if (record) {
                    cachePersistedDraftRecord(state, record);
                    envs = [record.envelope];
                }
            }
        }
        if (envs.length > 1 && envs[0].threadId) {
            try {
                const threaded: OrigamiEnvelope[] =
                    (await invoke('thread_envelopes', {
                        folderId: envs[0].mailboxId,
                        threadId: envs[0].threadId,
                    })) ?? [];
                if (threaded.length > 0) envs = threaded;
            } catch {
                // keep cached group
            }
        }
        envs.sort((a, b) => envelopeTime(a) - envelopeTime(b));
        // The cross-folder query can choose a different physical row id than
        // the list page; cache these envelopes so follow-up read/flag actions
        // resolve the exact logical message and all of its sources.
        for (const env of envs) state.envelopeById.set(env.id, env);
        const messages = await Promise.all(envs.map((e) => messageFromEnvelope(state, e)));
        return {
            Conversation: conversationFromEnvelopes(state, envs),
            Messages: messages,
        };
    }

    // Local remote-image proxy: Proton's tracker-protection UI asks for
    // core/v4/images?Url=... (DryRun=1 to classify). Keep all fetching in
    // the Rust sidecar so trackers are never requested and no cookies or
    // referrer leak from the renderer.
    if (path === 'core/v4/images' && method === 'GET') {
        const imageUrl = query.get('Url') ?? '';
        const dryRun = query.get('DryRun') === '1' || query.get('DryRun') === 'true';
        let result: any = null;
        try {
            result = await invoke('proxy_remote_image', { url: imageUrl, dryRun });
        } catch {
            result = null;
        }
        if (!result) {
            return {
                __origamiBinaryBase64: '',
                __origamiStatus: 204,
                __origamiCode: 2902,
                __origamiContentType: 'image/png',
                __origamiTracker: '',
            };
        }
        return {
            __origamiBinaryBase64: result.dataBase64 ?? '',
            __origamiStatus: 200,
            __origamiCode: 1000,
            __origamiContentType: result.contentType || 'image/png',
            __origamiTracker: result.tracker || '',
        };
    }

    // Message detail. Proton's element fetcher also calls this with a
    // conversation ID in message mode, so resolve thread ids to their
    // first message and include the thread's Messages array.
    const msgMatch = path.match(/mail\/v4\/messages\/([^/]+)$/);
    if (msgMatch && method === 'GET') {
        const id = decodeURIComponent(msgMatch[1]);
        const localDraft = state.localDrafts.get(id);
        if (localDraft) {
            return { Message: localDraft };
        }
        let env = state.envelopeById.get(id);
        if (!env) {
            await envelopesForLabel(state, '0');
            env = state.envelopeById.get(id);
        }
        if (!env) {
            const inThread = [...state.envelopeById.values()]
                .filter((e) => (e.threadId ?? e.id) === id)
                .sort((a, b) => envelopeTime(a) - envelopeTime(b));
            if (inThread.length > 0) {
                const messages = await Promise.all(inThread.map((e) => messageFromEnvelope(state, e)));
                // The element fetcher in message mode requests
                // messages/:conversationID and keys its store stub by
                // that ID; load.fulfilled no-ops unless Message.ID
                // matches the requested ID. Alias the first message.
                return { Message: { ...messages[0], ID: id }, Messages: messages };
            }
            const record = await findPersistedDraftRecord(state, id);
            if (record) {
                cachePersistedDraftRecord(state, record);
                return { Message: record.message };
            }
            return { Message: undefined };
        }
        const message = await messageFromEnvelope(state, env);
        if (message?.ID && message.ID !== id) {
            return { Message: { ...message, ID: id } };
        }
        return { Message: message };
    }

    // Conversation list. Proton sends Page zero-based and batches follow-up
    // pages with AnchorID/Limit; map anchors to the next page and let the
    // Rust store filter/paginate by folder ids + unread so old unread mail
    // is never cut off by a fixed 200-envelope window.
    if (path.endsWith('mail/v4/conversations') && method === 'GET') {
        const keyword = query.get('Keyword');
        const { labelId, categoryId, unreadOnly, readOnly, attachmentsOnly, starredOnly, pageSize, page } =
            parseListQuery(query);
        const filters = {
            unreadOnly,
            readOnly,
            attachmentsOnly,
            starredOnly: starredOnly || labelId === STARRED_ID,
            categoryId,
        };
        let envs: OrigamiEnvelope[];
        let total: number;
        if (keyword) {
            const searchQuery = buildSearchQuery(keyword, query, filters);
            const categoryArg = categoryId ? { category: categoryId } : {};
            envs =
                (await invoke('search_page', {
                    query: searchQuery,
                    page,
                    pageSize,
                    ...categoryArg,
                })) ?? [];
            for (const e of envs) state.envelopeById.set(e.id, e);
            envs = filterByDate(filterByAccount(state, envs));
            const count = await invoke('search_count', { query: searchQuery, ...categoryArg }).catch(
                () => null,
            );
            total = typeof count === 'number' ? count : envs.length;
        } else if (
            labelId.startsWith('origami-label:') ||
            labelId === SYSTEM_LABELS.Drafts.id ||
            labelId === ALL_DRAFTS_ID
        ) {
            const all = filterByDate(await envelopesForLabel(state, labelId));
            const filtered = all.filter((env) => matchesClientFilters(env, filters));
            total = filtered.length;
            envs = paginate(filtered, page, pageSize);
        } else {
            envs = await envelopesForListPage(state, labelId, filters, page, pageSize);
            total = Math.max(await totalForListLabel(state, labelId, filters), envs.length);
        }
        prefetchEnvelopes(envs.slice(0, 50));
        const groups = groupConversations(envs).map((g) => conversationFromEnvelopes(state, g));
        const conversations = groups.slice(0, pageSize);
        const lastConversation = conversations[conversations.length - 1];
        if (lastConversation) {
            if (anchorNextPages.size > 500) anchorNextPages.clear();
            anchorNextPages.set(lastConversation.ID, page + 1);
        }
        return { Conversations: conversations, Total: total };
    }

    // Messages list (Proton list view)
    if (path.endsWith('mail/v4/messages') && method === 'GET') {
        const keyword = query.get('Keyword');
        const { labelId, categoryId, unreadOnly, readOnly, attachmentsOnly, starredOnly, pageSize, page } =
            parseListQuery(query);
        const filters = {
            unreadOnly,
            readOnly,
            attachmentsOnly,
            starredOnly: starredOnly || labelId === STARRED_ID,
            categoryId,
        };
        let envs: OrigamiEnvelope[];
        let total: number;
        if (keyword) {
            const searchQuery = buildSearchQuery(keyword, query, filters);
            const categoryArg = categoryId ? { category: categoryId } : {};
            envs =
                (await invoke('search_page', {
                    query: searchQuery,
                    page,
                    pageSize,
                    ...categoryArg,
                })) ?? [];
            for (const e of envs) state.envelopeById.set(e.id, e);
            envs = filterByDate(filterByAccount(state, envs));
            const count = await invoke('search_count', { query: searchQuery, ...categoryArg }).catch(
                () => null,
            );
            total = typeof count === 'number' ? count : envs.length;
        } else if (
            labelId.startsWith('origami-label:') ||
            labelId === SYSTEM_LABELS.Drafts.id ||
            labelId === ALL_DRAFTS_ID
        ) {
            const all = filterByDate(await envelopesForLabel(state, labelId));
            const filtered = all.filter((env) => matchesClientFilters(env, filters));
            total = filtered.length;
            envs = paginate(filtered, page, pageSize);
        } else {
            envs = await envelopesForListPage(state, labelId, filters, page, pageSize);
            total = Math.max(await totalForListLabel(state, labelId, filters), envs.length);
        }
        const slice = envs.slice(0, pageSize);
        for (const env of slice) state.envelopeById.set(env.id, env);
        const messages = await Promise.all(
            slice.map((e) => messageFromEnvelope(state, e, { adoptDraft: false }))
        );
        const lastMessage = messages[messages.length - 1];
        if (lastMessage) {
            if (anchorNextPages.size > 500) anchorNextPages.clear();
            anchorNextPages.set(String(lastMessage.ID), page + 1);
        }
        return { Messages: messages, Total: total };
    }

    // Mutations: flags / move (label) / delete. Proton treats folder
    // labels as moves; custom Origami folders are exposed as labels.
    // Each handler mutates cached envelopes (fixture fidelity) and
    // invokes the matching Origami command per source, best-effort.
    const normalizeMessageId = (value: string | null | undefined): string =>
        String(value ?? '')
            .trim()
            .replace(/^<+/, '')
            .replace(/>+$/, '')
            .toLowerCase();
    const resolveEnvelopes = (ids: string[]): OrigamiEnvelope[] => {
        const out: OrigamiEnvelope[] = [];
        const seen = new Set<string>();
        const push = (env: OrigamiEnvelope) => {
            if (seen.has(env.id)) return;
            seen.add(env.id);
            out.push(env);
        };
        const values = [...state.envelopeById.values()];
        for (const id of ids) {
            const byId = state.envelopeById.get(id);
            if (byId) {
                push(byId);
                continue;
            }
            const inThread = values.filter((e) => (e.threadId ?? e.id) === id);
            if (inThread.length > 0) {
                inThread.forEach(push);
                continue;
            }
            const normalized = normalizeMessageId(id);
            for (const env of values) {
                if (normalized && normalizeMessageId(env.messageId) === normalized) push(env);
            }
        }
        return out;
    };
    const applyFlags = async (envs: OrigamiEnvelope[], add: string[], remove: string[]) => {
        for (const env of envs) {
            env.flags = [...env.flags.filter((f) => !remove.includes(f)), ...add.filter((f) => !env.flags.includes(f))];
            for (const source of env.sources) {
                try {
                    await invoke('store_flags', { folderId: source.mailboxId, serverUid: source.serverUid, flags: env.flags });
                } catch {
                    // fixture mode
                }
            }
        }
        // Sidebar badges and folder counters read folder.unread snapshots;
        // refresh them so Archive/All Mail counters clear immediately.
        if (envs.length > 0) {
            await refreshFolders(state);
            notifyOrigamiMailboxChanged();
        }
    };
    const canInvokeCore = Boolean(tauriInvoke());
    const destinationForLabel = (labelId: string, sourceFolderId?: string) =>
        resolveAccountFolder(state.folders, state.mailboxByLabelId, labelId, sourceFolderId);
    const applyMove = async (
        envs: OrigamiEnvelope[],
        destinationFor: (env: OrigamiEnvelope) => string | undefined
    ) => {
        const routes = new Map<
            string,
            { folderId: string; destMailboxId: string; serverUids: number[]; envs: OrigamiEnvelope[] }
        >();
        for (const env of envs) {
            const first = env.sources[0];
            if (!first) continue;
            const destMailboxId = destinationFor(env);
            if (!destMailboxId || first.mailboxId === destMailboxId) continue;
            const key = `${first.mailboxId}\u0000${destMailboxId}`;
            const route = routes.get(key) ?? {
                folderId: first.mailboxId,
                destMailboxId,
                serverUids: [],
                envs: [],
            };
            route.serverUids.push(first.serverUid);
            route.envs.push(env);
            routes.set(key, route);
        }
        let changed = false;
        for (const route of routes.values()) {
            let moved = false;
            const movedUids = new Map<number, number>();
            try {
                const mapping = await invoke('move_messages', {
                    folderId: route.folderId,
                    destinationFolderId: route.destMailboxId,
                    serverUids: route.serverUids,
                });
                if (Array.isArray(mapping)) {
                    for (const pair of mapping) {
                        if (Array.isArray(pair) && pair.length >= 2) {
                            movedUids.set(Number(pair[0]), Number(pair[1]));
                        }
                    }
                }
                moved = true;
            } catch (error) {
                logRoute(`move_messages failed ${route.folderId} -> ${route.destMailboxId}: ${String(error)}`);
            }
            // Fixture mode has no Rust core; keep optimistic local updates there.
            if (!moved && canInvokeCore) continue;
            for (const env of route.envs) {
                const first = env.sources[0];
                if (!first) continue;
                env.sources = [
                    {
                        mailboxId: route.destMailboxId,
                        serverUid: movedUids.get(first.serverUid) ?? first.serverUid,
                    },
                ];
                env.mailboxId = route.destMailboxId;
            }
            changed = true;
        }
        // Folder counts drive list totals and empty-state handling; refresh
        // them or Proton keeps polling a deleted folder for phantom pages.
        if (changed) await refreshFolders(state);
    };
    const applyDelete = async (envs: OrigamiEnvelope[], permanent: boolean) => {
        if (!permanent) {
            await applyMove(envs, (env) =>
                destinationForLabel('3', env.sources[0]?.mailboxId)
            );
            return;
        }
        const byFolder = new Map<string, { serverUids: number[]; envs: OrigamiEnvelope[] }>();
        for (const env of envs) {
            const first = env.sources[0];
            if (!first) continue;
            const group = byFolder.get(first.mailboxId) ?? { serverUids: [], envs: [] };
            group.serverUids.push(first.serverUid);
            group.envs.push(env);
            byFolder.set(first.mailboxId, group);
        }
        let changed = false;
        for (const [folderId, group] of byFolder) {
            let deleted = false;
            try {
                await invoke('delete_messages', {
                    folderId,
                    serverUids: group.serverUids,
                });
                deleted = true;
            } catch (error) {
                logRoute(`delete_messages failed ${folderId}: ${String(error)}`);
            }
            if (!deleted && canInvokeCore) continue;
            for (const env of group.envs) state.envelopeById.delete(env.id);
            changed = true;
        }
        if (changed) await refreshFolders(state);
    };
    const mutMatch = path.match(/^mail\/v4\/(conversations|messages)\/(read|unread|label|unlabel|delete)$/);
    if (mutMatch && method === 'PUT') {
        const [, kind, action] = mutMatch;
        const ids: string[] = body?.IDs ?? [];
        const labelID: string | undefined = body?.LabelID ?? body?.CurrentLabelID;
        // Draft deletes are handled by the drafts section below when
        // every ID is a local draft; fall through in that case.
        const allLocalDrafts =
            kind === 'messages' &&
            action === 'delete' &&
            ids.length > 0 &&
            ids.every((i) => state.localDrafts.has(resolveDraftTargetId(String(i))));
        if (!allLocalDrafts) {
            const envs = resolveEnvelopes(ids);
            const snapshots = snapshotEnvelopes(envs);
            if (action === 'read') await applyFlags(envs, ['Seen'], []);
            else if (action === 'unread') await applyFlags(envs, [], ['Seen']);
            else if (action === 'label') {
                if (labelID === STARRED_ID) await applyFlags(envs, ['Flagged'], []);
                else if (labelID) {
                    await applyMove(envs, (env) =>
                        destinationForLabel(labelID, env.sources[0]?.mailboxId)
                    );
                }
            } else if (action === 'unlabel') {
                if (labelID === STARRED_ID) await applyFlags(envs, [], ['Flagged']);
            } else if (action === 'delete') {
                await applyDelete(envs, labelID === '3');
            }
            const permanentDelete = action === 'delete' && labelID === '3';
            const token = permanentDelete
                ? undefined
                : registerUndo(() => restoreEnvelopeSnapshots(state, snapshots));
            return responsesFor(ids, token);
        }
    }
    if (path === 'mail/v4/messages/empty' && method === 'DELETE') {
        const labelID = query.get('LabelID') ?? '';
        const dest = state.mailboxByLabelId.get(labelID) ?? [];
        const envs = [...state.envelopeById.values()].filter((e) => dest.includes(e.mailboxId));
        await applyDelete(envs, true);
        return {};
    }

    // Composer attachments: Proton uploads encrypted packets; the lift
    // uploads plaintext bytes (patched attachmentUploader). Bytes are
    // kept in memory keyed by message ID and folded into draft saves
    // and sends below.
    if (path === 'mail/v4/attachments' && method === 'POST') {
        const dataPacket = body?.DataPacket;
        const att: ComposerAttachment = {
            id: `origami-att-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
            name: body?.Filename ?? dataPacket?.name ?? 'attachment',
            mime: body?.MIMEType ?? dataPacket?.type ?? 'application/octet-stream',
            size: dataPacket?.dataBase64 ? Math.floor((dataPacket.dataBase64.length * 3) / 4) : 0,
            dataBase64: dataPacket?.dataBase64 ?? '',
            contentId: body?.ContentID ?? '',
        };
        const messageId = body?.MessageID ?? '';
        const list = state.composerAttachments.get(messageId) ?? [];
        list.push(att);
        state.composerAttachments.set(messageId, list);
        return {
            Attachment: {
                ID: att.id,
                Name: att.name,
                MIMEType: att.mime,
                Size: att.size,
                MessageID: messageId,
                ContentID: att.contentId,
                Disposition: att.contentId ? 'inline' : 'attachment',
                Headers: att.contentId
                    ? { 'content-id': att.contentId, 'content-disposition': 'inline' }
                    : {},
            },
        };
    }
    const attachmentMatch = path.match(/mail\/v4\/attachments\/([^/]+)$/);
    if (attachmentMatch && method === 'DELETE') {
        const attId = decodeURIComponent(attachmentMatch[1]);
        for (const [messageId, list] of state.composerAttachments) {
            state.composerAttachments.set(
                messageId,
                list.filter((a) => a.id !== attId),
            );
        }
        return {};
    }
    if (attachmentMatch && method === 'GET') {
        // Download: session uploads first, then stored messages via
        // `${envelopeId}:${index}` attachment IDs from the DTO mapper.
        const attId = decodeURIComponent(attachmentMatch[1]);
        for (const list of state.composerAttachments.values()) {
            const found = list.find((a) => a.id === attId);
            if (found) return { __origamiBinaryBase64: found.dataBase64 };
        }
        const sep = attId.lastIndexOf(':');
        const envId = sep > 0 ? attId.slice(0, sep) : '';
        const index = sep > 0 ? Number(attId.slice(sep + 1)) : NaN;
        const env = envId ? state.envelopeById.get(envId) : undefined;
        const source = env?.sources?.[0];
        if (source && Number.isFinite(index)) {
            try {
                const dataBase64 = await invoke('get_attachment', {
                    folderId: source.mailboxId,
                    serverUid: source.serverUid,
                    index,
                });
                if (typeof dataBase64 === 'string') return { __origamiBinaryBase64: dataBase64 };
            } catch {
                // fall through to empty payload
            }
        }
        return { __origamiBinaryBase64: '' };
    }

    // Drafts: composer autosave creates/updates a server draft. Bodies
    // arrive plaintext (patched prepareAndEncryptBody); persist via
    // Origami's save_composer_draft and keep an in-memory copy so the
    // composer store can re-read the message by its server ID.
    const persistDraft = (id: string, msg: any) => persistComposerDraft(state, id, msg);
    if (path === 'mail/v4/messages' && method === 'POST') {
        const msg = body?.Message ?? {};
        const id = msg.ID || `draft-${Date.now()}`;
        const parentThreading = await resolveParentThreading(
            state,
            body?.ParentID,
            body?.Action
        );
        const baseStored = {
            ...msg,
            ID: id,
            ConversationID: normalizeDraftConversationId(id, msg.ConversationID),
            Time: msg.Time ?? Math.floor(Date.now() / 1000),
            AddressID: msg.AddressID ?? primaryAccount(state).dbId,
            ParsedHeaders: { 'x-origami-plain': '1' },
            Attachments: msg.Attachments ?? [],
            NumAttachments: (msg.Attachments ?? []).length,
            ...(parentThreading && !normalizeThreadingId(msg.InReplyTo)
                ? {
                      InReplyTo: parentThreading.inReplyTo,
                      References: parentThreading.references,
                  }
                : {}),
        };
        const stored = normalizeDraftOptionFields(msg, baseStored);
        state.localDrafts.set(id, stored);
        await persistDraft(id, stored);
        queueDraftListEvent(EVENT_ACTION_UPDATE_FLAGS, draftListEventMessage(state, stored));
        notifyOrigamiMailboxChanged();
        return { Message: stored };
    }
    if (path === 'mail/v4/messages/delete' && method === 'PUT') {
        const ids: string[] = body?.IDs ?? [];
        const targetIds = ids.map((draftId) => resolveDraftTargetId(String(draftId)));
        for (const draftId of targetIds) {
            cancelComposerDraftSync(draftId);
            state.localDrafts.delete(draftId);
            state.composerAttachments.delete(draftId);
            state.envelopeById.delete(draftId);
            forgetAdoptedRemoteDraftsForTarget(draftId);
            queueDraftListEvent(EVENT_ACTION_DELETE, { ID: draftId });
        }
        try {
            for (const draftId of targetIds) await invoke('delete_composer_draft', { id: draftId });
        } catch {
            // fixture mode: nothing persisted
        }
        notifyOrigamiMailboxChanged();
        return { Responses: ids.map((ID) => ({ Response: { Code: 1000, ID } })) };
    }
    // Send: form-encoded POST mail/v4/messages/:id (Packages ignored;
    // the stored plaintext draft is sent through Origami's Rust layer).
    const sendMatch = path.match(/mail\/v4\/messages\/([^/]+)$/);
    if (sendMatch && method === 'POST') {
        const requestedId = decodeURIComponent(sendMatch[1]);
        const id = resolveDraftTargetId(requestedId);
        let draft = state.localDrafts.get(id);
        let attachments = state.composerAttachments.get(id) ?? [];
        if (!draft) {
            const record = await findPersistedDraftRecord(state, id);
            if (record) {
                cachePersistedDraftRecord(state, record);
                draft = record.message;
                attachments = record.attachments;
            }
        }
        if (!draft) {
            return { __origamiHttpStatus: 404, Code: 2001, Error: 'Draft not found' };
        }
        const addrs = (list: any[]) =>
            (list ?? []).map((r: any) => (typeof r === 'string' ? r : r.Address ?? '')).filter(Boolean);
        const isPlain = draft.MIMEType === 'text/plain';
        const draftBody = typeof draft.Body === 'string' ? draft.Body : '';
        const flags = Number(draft.Flags ?? 0) || 0;
        const passwordSet =
            (flags & 4) !== 0 ||
            Boolean(draft.Password) ||
            Boolean(draft.OrigamiPassword) ||
            Boolean(draft.PasswordHint) ||
            Boolean(draft.OrigamiPasswordHint);
        const unsupported: string[] = [];
        if (passwordSet) unsupported.push('password protection / external encryption');
        if ((flags & 65536) !== 0) unsupported.push('read receipts');
        if ((flags & 131072) !== 0) unsupported.push('attaching your public key');
        if (
            Number(body?.ExpiresIn ?? 0) > 0 ||
            Number(draft.ExpirationTime ?? 0) > 0 ||
            Boolean(draft.OrigamiExpiresIn)
        ) {
            unsupported.push('message expiration');
        }
        if (unsupported.length > 0) {
            return {
                __origamiHttpStatus: 422,
                Code: 2001,
                Error: `Origami cannot send ${unsupported.join(', ')} yet. Remove these options and try again.`,
            };
        }
        const senderAddress = String(
            draft.Sender?.Address ?? primaryAccount(state).email
        ).toLowerCase();
        const sendingAccount =
            state.accounts.find((account) => account.email.toLowerCase() === senderAddress) ??
            primaryAccount(state);
        let sendResult: any = null;
        try {
            sendResult = await invoke('send_message', {
                draft: {
                    fromName: draft.Sender?.Name ?? null,
                    fromAddr: draft.Sender?.Address ?? primaryAccount(state).email,
                    to: addrs(draft.ToList),
                    cc: addrs(draft.CCList),
                    bcc: addrs(draft.BCCList),
                    subject: draft.Subject ?? '',
                    html: isPlain ? '' : draftBody,
                    text: isPlain ? draftBody : null,
                    inReplyTo: normalizeThreadingId(draft.InReplyTo) || null,
                    references: Array.isArray(draft.References)
                        ? draft.References
                              .map((value: any) => normalizeThreadingId(value))
                              .filter(Boolean)
                        : [],
                    attachments: attachments.map((a) => ({
                        name: a.name,
                        mime: a.mime,
                        dataBase64: a.dataBase64,
                        contentId: a.contentId || null,
                    })),
                },
            });
        } catch (e) {
            const rawMessage = String((e as any)?.message ?? e);
            const message = rawMessage.replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/, '');
            logRoute(`send_message failed ${message}`);
            return { __origamiHttpStatus: 422, Code: 2001, Error: message };
        }
        rememberRecipientsInAddressBook([draft.ToList, draft.CCList, draft.BCCList]);
        const pendingSnapshot: PendingSentSnapshot = {
            message: { ...draft },
            attachments: (attachments ?? []).map((attachment) => ({ ...attachment })),
            accountId: sendingAccount.id,
        };
        const entryId = Number(sendResult?.entryId);
        let keepDraftOnFailure = false;
        if (Number.isFinite(entryId) && entryId > 0) {
            const snapshotSaved = await registerPendingSnapshot(entryId, pendingSnapshot);
            if (!snapshotSaved) {
                // The send is already queued, but the only recoverable copy
                // would not be durable. Keep the composer draft rather than
                // deleting it and risking data loss on a later failure.
                keepDraftOnFailure = true;
                logRoute(`send snapshot not durable for entry ${entryId}; kept draft ${id}`);
            }
        } else {
            legacyPendingSentDrafts.set(sendingAccount.id, pendingSnapshot);
        }
        if (!keepDraftOnFailure) {
            cancelComposerDraftSync(id);
            try {
                await invoke('delete_composer_draft', { id });
            } catch (e) {
                logRoute(`delete_composer_draft failed ${String(e)}`);
            }
            state.localDrafts.delete(id);
            state.composerAttachments.delete(id);
            state.envelopeById.delete(id);
            forgetAdoptedRemoteDraftsForTarget(id);
        }
        notifyOrigamiMailboxChanged();
        return {
            Sent: {
                ...draft,
                Flags: ((draft.Flags ?? 0) & ~1) | 2,
                LabelIDs: [SYSTEM_LABELS.Sent.id, ALL_SENT_ID, ALL_MAIL_ID],
            },
        };
    }
    const draftUpdateMatch = path.match(/mail\/v4\/messages\/([^/]+)$/);
    if (draftUpdateMatch && method === 'PUT') {
        const requestedId = decodeURIComponent(draftUpdateMatch[1]);
        const id = resolveDraftTargetId(requestedId);
        const msg = body?.Message ?? {};
        const previous = state.localDrafts.get(id);
        const parentThreading =
            body?.ParentID !== undefined
                ? await resolveParentThreading(state, body.ParentID, body.Action)
                : null;
        const baseStored = {
            ...(previous ?? {}),
            ...msg,
            ID: id,
            ConversationID: normalizeDraftConversationId(
                id,
                msg.ConversationID ?? previous?.ConversationID
            ),
            ParsedHeaders: { 'x-origami-plain': '1' },
            ...(parentThreading && !normalizeThreadingId(msg.InReplyTo)
                ? {
                      InReplyTo: parentThreading.inReplyTo,
                      References: parentThreading.references,
                  }
                : {}),
        };
        const stored = normalizeDraftOptionFields(msg, baseStored);
        state.localDrafts.set(id, stored);
        await persistDraft(id, stored);
        const listFieldsChanged =
            !previous ||
            previous.Subject !== stored.Subject ||
            JSON.stringify(previous.ToList ?? []) !== JSON.stringify(stored.ToList ?? []) ||
            JSON.stringify(previous.CCList ?? []) !== JSON.stringify(stored.CCList ?? []) ||
            JSON.stringify(previous.BCCList ?? []) !== JSON.stringify(stored.BCCList ?? []) ||
            (previous.Attachments?.length ?? 0) !== (stored.Attachments?.length ?? 0);
        if (listFieldsChanged) {
            queueDraftListEvent(EVENT_ACTION_UPDATE_FLAGS, draftListEventMessage(state, stored));
            notifyOrigamiMailboxChanged();
        }
        return { Message: id === requestedId ? stored : { ...stored, ID: requestedId } };
    }

    // Remaining mutations are Phase 2; acknowledge so the UI stays up.
    logRoute(`unhandled ${method} ${path}`);
    return {};
}

async function fileToBase64(file: File): Promise<string> {
    const bytes = new Uint8Array(await file.arrayBuffer());
    let bin = '';
    const CHUNK = 0x8000;
    for (let i = 0; i < bytes.length; i += CHUNK) {
        bin += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
    }
    return btoa(bin);
}

function jsonResponse(payload: any, status = 200): Response {
    return new Response(JSON.stringify(payload), {
        status,
        // createApi throws "Could not fetch server time" without this.
        headers: { 'Content-Type': 'application/json', Date: new Date().toUTCString() },
    });
}

let installed = false;

export function installOrigamiAdapter() {
    if (installed || typeof window === 'undefined') return;
    installed = true;
    startOrigamiSidecarEvents();
    applyOrigamiTheme(resolveOrigamiTheme());
    try {
        window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
            if (getOrigamiThemeSlots().sync) {
                applyOrigamiTheme(resolveOrigamiTheme());
            }
        });
    } catch {
        // matchMedia unavailable; theme sync simply never triggers
    }
    // Dev/e2e hook (also handy for support scripts).
    (window as any).__origamiApplyTheme = applyOrigamiTheme;
    window.addEventListener('error', (e) => logRoute(`PAGEERROR ${e.message}`));
    const origConsoleError = console.error.bind(console);
    console.error = (...args: any[]) => {
        try {
            const text = args
                .map((a) => (a instanceof Error ? a.stack ?? a.message : String(a)))
                .join(' ')
                .split('\n')
                .slice(0, 3)
                .join(' | ');
            logRoute(`CONSOLEERR ${text.slice(0, 500)}`);
        } catch {
            // ignore logging failures
        }
        origConsoleError(...args);
    };
    window.addEventListener('unhandledrejection', (e) => {
        const reason: any = (e as PromiseRejectionEvent).reason;
        const stack = (reason?.stack ?? String(reason)).split('\n').slice(0, 4).join(' | ');
        logRoute(`UNHANDLED ${stack.slice(0, 500)}`);
    });
    const originalFetch = window.fetch.bind(window);
    window.fetch = async (input: any, init?: any) => {
        try {
            const urlStr =
                typeof input === 'string'
                    ? input
                    : input instanceof URL
                      ? input.href
                      : (input as Request)?.url ?? '';
            let parsed: URL | null = null;
            try {
                parsed = new URL(urlStr, window.location.href);
            } catch {
                parsed = null;
            }
            const isApi =
                parsed !== null &&
                (parsed.pathname.startsWith('/api/') ||
                    parsed.hostname.includes('proton') ||
                    /^\/(mail|core|auth)\/v\d\//.test(parsed.pathname));
            if (!isApi) {
                return originalFetch(input, init);
            }
            const method = (init?.method ?? (input as Request)?.method ?? 'GET').toUpperCase();
            const path = parsed.pathname.replace(/^\/api\//, '');
            logRoute(`${method} ${path}`);
            let body: any = undefined;
            const rawBody = init?.body;
            if (typeof rawBody === 'string' && rawBody) {
                try {
                    body = JSON.parse(rawBody);
                } catch {
                    body = rawBody;
                }
            } else if (rawBody instanceof FormData) {
                body = {};
                for (const [key, value] of rawBody.entries()) {
                    body[key] =
                        value instanceof File
                            ? {
                                  __file: true,
                                  name: value.name,
                                  type: value.type,
                                  dataBase64: await fileToBase64(value),
                              }
                            : value;
                }
            }
            const payload = await handleRoute(method, path, parsed.searchParams, body);
            if (payload && payload.__origamiBinaryBase64 !== undefined) {
                const headers: Record<string, string> = {
                    'Content-Type': payload.__origamiContentType || 'application/octet-stream',
                    Date: new Date().toUTCString(),
                };
                if (payload.__origamiCode !== undefined) {
                    headers['x-pm-code'] = String(payload.__origamiCode);
                }
                if (payload.__origamiTracker !== undefined) {
                    headers['x-pm-tracker-provider'] = String(payload.__origamiTracker || '');
                }
                const status = payload.__origamiStatus ?? 200;
                if (status === 204) {
                    return new Response(null, { status, headers });
                }
                const bin = atob(String(payload.__origamiBinaryBase64 || ''));
                const bytes = new Uint8Array(bin.length);
                for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
                return new Response(bytes, { status, headers });
            }
            if (payload && typeof payload.__origamiHttpStatus === 'number') {
                const { __origamiHttpStatus: status, ...rest } = payload;
                return jsonResponse(rest, status);
            }
            return jsonResponse({ Code: 1000, ...payload });
        } catch (error) {
            logRoute(`error ${String(error)}`);
            return jsonResponse({ Code: 1000 });
        }
    };
}
