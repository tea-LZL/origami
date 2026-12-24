// Lightweight event bus between the profile picker / sidebar / settings
// and the full-page Accounts manager (mounted once in PrivateLayout).

export const ORIGAMI_OPEN_ACCOUNTS_EVENT = 'origami:open-accounts-manager';
export const ORIGAMI_ACCOUNTS_CHANGED_EVENT = 'origami:accounts-changed';

export interface OpenAccountsManagerDetail {
    add?: boolean;
}

export function openOrigamiAccountsManager(options: OpenAccountsManagerDetail = {}) {
    window.dispatchEvent(
        new CustomEvent<OpenAccountsManagerDetail>(ORIGAMI_OPEN_ACCOUNTS_EVENT, { detail: options }),
    );
}

export function notifyOrigamiAccountsChanged() {
    try {
        window.dispatchEvent(new Event(ORIGAMI_ACCOUNTS_CHANGED_EVENT));
    } catch {
        // window unavailable (should not happen in renderer)
    }
}

// Stable per-account accent colours (also used for Calendar events later).
export const ACCOUNT_ACCENT_COLORS = [
    '#8a6eff',
    '#2fa4ff',
    '#27c2a3',
    '#f5a623',
    '#ff6f91',
    '#c084fc',
    '#34d399',
    '#f97316',
    '#60a5fa',
    '#f472b6',
    '#a3e635',
    '#fb7185',
];

export function getAccountAccentColor(identifier: string): string {
    let hash = 0;
    for (const char of identifier || '') {
        hash = (char.codePointAt(0)! + ((hash << 5) - hash)) % 65537;
    }
    return ACCOUNT_ACCENT_COLORS[Math.abs(hash) % ACCOUNT_ACCENT_COLORS.length];
}
