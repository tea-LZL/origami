import { useEffect, useState } from 'react';

import { Toggle } from '@proton/atoms/Toggle/Toggle';
import useDrawer from '@proton/components/hooks/drawer/useDrawer';
import { useUpdateMailSetting } from '@proton/mail/hooks/useUpdateMailSetting';
import { useMailSettings } from '@proton/mail/store/mailSettings/hooks';
import { DRAWER_NATIVE_APPS } from '@proton/shared/lib/drawer/interfaces';

import { ORIGAMI_SECURITY_STATS_EVENT, origamiInvoke } from '../adapter';
import { getAccountAccentColor, ORIGAMI_ACCOUNTS_CHANGED_EVENT } from '../accountsManager';

interface Account {
    id: string;
    dbId: string;
    name: string;
    email: string;
}

interface Status {
    state?: string;
    error?: string | null;
    pendingOperations?: number;
    failedOperations?: number;
}

interface AccountSecurityStats {
    accountDbId: string;
    name: string;
    email: string;
    trackersBlocked: number;
    linksCleaned: number;
    messagesOpened: number;
}

const formatAverage = (value: number) => {
    const rounded = Math.round(value * 10) / 10;
    return Number.isInteger(rounded) ? rounded.toLocaleString() : rounded.toLocaleString(undefined, {
        minimumFractionDigits: 1,
        maximumFractionDigits: 1,
    });
};

const ShieldGraphic = () => (
    <svg width="34" height="34" viewBox="0 0 36 36" fill="none" aria-hidden="true">
        <path
            d="M18 3.5 28.5 7v8.5c0 7.1-4.3 12.7-10.5 16-6.2-3.3-10.5-8.9-10.5-16V7L18 3.5Z"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinejoin="round"
        />
        <path
            d="m12.8 18 3.7 3.7 6.9-7.4"
            stroke="currentColor"
            strokeWidth="2.2"
            strokeLinecap="round"
            strokeLinejoin="round"
        />
    </svg>
);

const LinkGraphic = () => (
    <svg width="34" height="34" viewBox="0 0 36 36" fill="none" aria-hidden="true">
        <path d="m15 21 6-6" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" />
        <path
            d="m13.7 24.3-2 2a5 5 0 0 1-7.1-7.1l4-4a5 5 0 0 1 7.1 0"
            stroke="currentColor"
            strokeWidth="2.1"
            strokeLinecap="round"
        />
        <path
            d="m22.3 11.7 2-2a5 5 0 0 1 7.1 7.1l-4 4a5 5 0 0 1-7.1 0"
            stroke="currentColor"
            strokeWidth="2.1"
            strokeLinecap="round"
        />
    </svg>
);

const StatBars = ({ counts, testId }: { counts: number[]; testId: string }) => {
    const shown = counts.length > 0 ? counts.slice(0, 12) : [0, 0, 0, 0, 0];
    const max = Math.max(1, ...shown);
    return (
        <div
            data-testid={testId}
            style={{ display: 'flex', alignItems: 'flex-end', gap: 3, height: 26, overflow: 'hidden' }}
        >
            {shown.map((count, index) => (
                <span
                    key={index}
                    title={String(count)}
                    style={{
                        width: 6,
                        flexShrink: 0,
                        height: Math.max(4, Math.round((count / max) * 24)),
                        borderRadius: 3,
                        background: count > 0 ? 'var(--primary)' : 'var(--border-weak)',
                        opacity: count > 0 ? 0.9 : 0.65,
                    }}
                />
            ))}
        </div>
    );
};

/** Origami Security Center: local tracker/link-cleaning stats grouped by
 *  account plus the remote-content toggle. Counts are collected as messages
 *  are opened (deduped per message by the core). */
const OrigamiSecurityPanel = () => {
    const { toggleDrawerApp } = useDrawer();
    const [accounts, setAccounts] = useState<Account[]>([]);
    const [statuses, setStatuses] = useState<Record<string, Status>>({});
    const [stats, setStats] = useState<AccountSecurityStats[]>([]);
    const [notice, setNotice] = useState('');
    const [mailSettings] = useMailSettings();
    const { update, isLoading } = useUpdateMailSetting();

    const load = () => {
        Promise.all([
            origamiInvoke('list_accounts').catch(() => []),
            origamiInvoke('account_statuses').catch(() => ({})),
            origamiInvoke('security_stats').catch(() => []),
            origamiInvoke('startup_notice').catch(() => null),
        ]).then(([accts, statusMap, securityStats, startup]) => {
            if (Array.isArray(accts)) setAccounts(accts);
            if (statusMap && typeof statusMap === 'object') setStatuses(statusMap);
            if (Array.isArray(securityStats)) setStats(securityStats);
            if (typeof startup === 'string' && startup) setNotice(startup);
        });
    };

    useEffect(() => {
        let alive = true;
        load();
        const onStats = () => {
            origamiInvoke('security_stats')
                .then((rows) => {
                    if (alive && Array.isArray(rows)) setStats(rows);
                })
                .catch(() => {});
        };
        const onAccounts = () => {
            if (alive) load();
        };
        window.addEventListener(ORIGAMI_SECURITY_STATS_EVENT, onStats);
        window.addEventListener(ORIGAMI_ACCOUNTS_CHANGED_EVENT, onAccounts);
        return () => {
            alive = false;
            window.removeEventListener(ORIGAMI_SECURITY_STATS_EVENT, onStats);
            window.removeEventListener(ORIGAMI_ACCOUNTS_CHANGED_EVENT, onAccounts);
        };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    const statsByAccount = new Map(stats.map((row) => [row.accountDbId, row]));
    const totalTrackers = accounts.reduce(
        (sum, account) => sum + (statsByAccount.get(account.dbId)?.trackersBlocked ?? 0),
        0,
    );
    const totalLinks = accounts.reduce(
        (sum, account) => sum + (statsByAccount.get(account.dbId)?.linksCleaned ?? 0),
        0,
    );
    const totalOpened = accounts.reduce(
        (sum, account) => sum + (statsByAccount.get(account.dbId)?.messagesOpened ?? 0),
        0,
    );
    const accountDivisor = Math.max(1, accounts.length);
    const avgTrackersPerAccount = totalTrackers / accountDivisor;
    const avgLinksPerAccount = totalLinks / accountDivisor;
    const avgTrackersPerMessage = totalOpened > 0 ? totalTrackers / totalOpened : null;
    const avgLinksPerMessage = totalOpened > 0 ? totalLinks / totalOpened : null;
    const trackerCounts = accounts.map((account) => statsByAccount.get(account.dbId)?.trackersBlocked ?? 0);
    const linkCounts = accounts.map((account) => statsByAccount.get(account.dbId)?.linksCleaned ?? 0);
    const remoteContentEnabled = (mailSettings?.HideRemoteImages ?? 0) === 0;

    return (
        <div
            className="p-4 flex flex-column gap-3 overflow-auto h-full"
            style={{ flexWrap: 'nowrap', overflowY: 'auto', overflowX: 'hidden' }}
            data-testid="origami-security-panel"
        >
            <div className="flex items-center gap-2" style={{ flexShrink: 0 }}>
                <h2 className="text-lg text-bold m-0 flex-1">Security Center</h2>
                <button
                    type="button"
                    aria-label="Close security panel"
                    className="interactive-pseudo px-2 rounded"
                    onClick={() => toggleDrawerApp({ app: DRAWER_NATIVE_APPS.SECURITY_CENTER })()}
                >
                    ×
                </button>
            </div>
            <p className="color-weak text-sm m-0" style={{ flexShrink: 0 }}>
                Tracker blocking and link cleaning run locally. Counts build up as you open messages.
            </p>
            {notice && (
                <div className="p-2 rounded border border-weak" style={{ flexShrink: 0 }}>
                    <p className="text-bold m-0 mb-1">Startup notice</p>
                    <p className="color-weak text-sm m-0">{notice}</p>
                </div>
            )}

            <div
                className="flex flex-column gap-2"
                data-testid="origami-security:summary"
                style={{ flexShrink: 0, flexWrap: 'nowrap' }}
            >
                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
                    <div className="p-3 rounded border border-weak" style={{ minWidth: 0 }}>
                        <div className="flex items-start justify-space-between gap-2 flex-nowrap">
                            <div style={{ minWidth: 0 }}>
                                <div className="color-weak text-sm">Trackers blocked</div>
                                <div
                                    className="text-bold mt-1"
                                    data-testid="origami-security:trackers-total"
                                    style={{ fontSize: 28, lineHeight: 1.1 }}
                                >
                                    {totalTrackers}
                                </div>
                            </div>
                            <span
                                aria-hidden="true"
                                style={{
                                    display: 'inline-flex',
                                    alignItems: 'center',
                                    justifyContent: 'center',
                                    width: 38,
                                    height: 38,
                                    borderRadius: 10,
                                    background: 'var(--background-weak)',
                                    color: 'var(--primary)',
                                    flexShrink: 0,
                                }}
                            >
                                <ShieldGraphic />
                            </span>
                        </div>
                        <div className="color-weak text-xs mt-2" data-testid="origami-security:trackers-avg">
                            {accounts.length > 0
                                ? `Avg ${formatAverage(avgTrackersPerAccount)} / account`
                                : 'No accounts yet'}
                        </div>
                        <div style={{ marginTop: 8 }}>
                            <StatBars counts={trackerCounts} testId="origami-security:trackers-bars" />
                        </div>
                    </div>
                    <div className="p-3 rounded border border-weak" style={{ minWidth: 0 }}>
                        <div className="flex items-start justify-space-between gap-2 flex-nowrap">
                            <div style={{ minWidth: 0 }}>
                                <div className="color-weak text-sm">Links cleaned</div>
                                <div
                                    className="text-bold mt-1"
                                    data-testid="origami-security:links-total"
                                    style={{ fontSize: 28, lineHeight: 1.1 }}
                                >
                                    {totalLinks}
                                </div>
                            </div>
                            <span
                                aria-hidden="true"
                                style={{
                                    display: 'inline-flex',
                                    alignItems: 'center',
                                    justifyContent: 'center',
                                    width: 38,
                                    height: 38,
                                    borderRadius: 10,
                                    background: 'var(--background-weak)',
                                    color: 'var(--primary)',
                                    flexShrink: 0,
                                }}
                            >
                                <LinkGraphic />
                            </span>
                        </div>
                        <div className="color-weak text-xs mt-2" data-testid="origami-security:links-avg">
                            {accounts.length > 0
                                ? `Avg ${formatAverage(avgLinksPerAccount)} / account`
                                : 'No accounts yet'}
                        </div>
                        <div style={{ marginTop: 8 }}>
                            <StatBars counts={linkCounts} testId="origami-security:links-bars" />
                        </div>
                    </div>
                </div>
                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
                    <div
                        className="p-2 rounded border border-weak"
                        data-testid="origami-security:avg-trackers-per-message"
                    >
                        <div className="color-weak text-xs">Avg trackers / message</div>
                        <div className="text-bold" style={{ fontSize: 18, lineHeight: 1.2 }}>
                            {avgTrackersPerMessage === null ? '—' : formatAverage(avgTrackersPerMessage)}
                        </div>
                        <div className="color-weak text-xs">
                            {totalOpened > 0 ? `${totalOpened} opened` : 'Open messages to populate'}
                        </div>
                    </div>
                    <div
                        className="p-2 rounded border border-weak"
                        data-testid="origami-security:avg-links-per-message"
                    >
                        <div className="color-weak text-xs">Avg links / message</div>
                        <div className="text-bold" style={{ fontSize: 18, lineHeight: 1.2 }}>
                            {avgLinksPerMessage === null ? '—' : formatAverage(avgLinksPerMessage)}
                        </div>
                        <div className="color-weak text-xs">
                            {totalOpened > 0 ? `${totalOpened} opened` : 'Open messages to populate'}
                        </div>
                    </div>
                </div>
                <div
                    className="p-3 rounded border border-weak flex items-start justify-space-between gap-3 flex-nowrap"
                    style={{ flexWrap: 'nowrap' }}
                >
                    <label htmlFor="origami-security-remote-content" className="flex-1 cursor-pointer">
                        <span className="text-bold block">Load remote content</span>
                        <span className="color-weak text-sm block">
                            Images load through the local proxy; trackers are still blocked and counted. Turn off to
                            block all remote content until you click Load.
                        </span>
                    </label>
                    <Toggle
                        id="origami-security-remote-content"
                        data-testid="origami-security:remote-content-toggle"
                        checked={remoteContentEnabled}
                        loading={isLoading('HideRemoteImages')}
                        onChange={(event) =>
                            update('HideRemoteImages', event.target.checked ? 0 : 1, { notify: true })
                        }
                    />
                </div>
            </div>

            <div className="flex flex-column gap-2" style={{ flexShrink: 0, flexWrap: 'nowrap' }}>
                {accounts.map((account) => {
                    const status = statuses[account.id] ?? {};
                    const accountStats = statsByAccount.get(account.dbId);
                    const detail = status.error
                        ? `Error: ${status.error}`
                        : status.state === 'syncing'
                          ? 'Syncing…'
                          : status.state === 'error'
                            ? 'Error'
                            : 'Online';
                    const accent = getAccountAccentColor(account.id || account.email);
                    return (
                        <div
                            key={account.id}
                            className="p-3 rounded border border-weak flex flex-column gap-2"
                            data-testid={`origami-security:account:${account.email}`}
                        >
                            <div className="flex items-center gap-2 flex-nowrap">
                                <span
                                    aria-hidden="true"
                                    style={{
                                        width: 10,
                                        height: 10,
                                        borderRadius: '50%',
                                        background: accent,
                                        flexShrink: 0,
                                    }}
                                />
                                <div className="flex-1 overflow-hidden">
                                    <div className="text-bold text-ellipsis">{account.name || account.email}</div>
                                    <div className="color-weak text-sm text-ellipsis">{account.email}</div>
                                </div>
                                <span
                                    className={`text-sm ${status.error || status.state === 'error' ? 'color-danger' : 'color-weak'}`}
                                >
                                    {detail}
                                </span>
                            </div>
                            <div className="flex gap-4 flex-wrap text-sm">
                                <span>
                                    <span
                                        className="text-bold"
                                        data-testid={`origami-security:account:${account.email}:trackers`}
                                    >
                                        {accountStats?.trackersBlocked ?? 0}
                                    </span>{' '}
                                    trackers blocked
                                </span>
                                <span>
                                    <span
                                        className="text-bold"
                                        data-testid={`origami-security:account:${account.email}:links`}
                                    >
                                        {accountStats?.linksCleaned ?? 0}
                                    </span>{' '}
                                    links cleaned
                                </span>
                                {(accountStats?.messagesOpened ?? 0) > 0 && (
                                    <span className="color-weak">
                                        {accountStats?.messagesOpened} message
                                        {accountStats?.messagesOpened === 1 ? '' : 's'} opened
                                    </span>
                                )}
                            </div>
                            {(status.pendingOperations ?? 0) > 0 || (status.failedOperations ?? 0) > 0 ? (
                                <p className="color-weak text-sm m-0">
                                    Pending: {status.pendingOperations ?? 0} · Failed: {status.failedOperations ?? 0}
                                </p>
                            ) : null}
                        </div>
                    );
                })}
                {accounts.length === 0 && <p className="color-weak text-sm m-0">No accounts configured.</p>}
            </div>
        </div>
    );
};

export default OrigamiSecurityPanel;
