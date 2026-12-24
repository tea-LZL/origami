import { useEffect, useRef, useState } from 'react';

import { Button } from '@proton/atoms/Button/Button';
import { Input } from '@proton/atoms/Input/Input';
import { SettingsCardSection } from '@proton/components/containers/account/SettingsCardSection';
import { SettingsCardRows } from '@proton/components/containers/account/SettingsCardRows';
import { IcCross } from '@proton/icons/icons/IcCross';
import { getInitials } from '@proton/shared/lib/helpers/string';

import {
    clearIdentityImage,
    fileToDownscaledDataUrl,
    getIdentityImage,
    getOrigamiAccountFilter,
    origamiInvoke,
    saveIdentityImage,
    setOrigamiAccountFilter,
} from '../adapter';
import {
    notifyOrigamiAccountsChanged,
    ORIGAMI_OPEN_ACCOUNTS_EVENT,
    type OpenAccountsManagerDetail,
} from '../accountsManager';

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

interface AccountSettings {
    name?: string;
    email?: string;
    imapHost?: string | null;
    imapPort?: number | null;
    smtpHost?: string | null;
    smtpPort?: number | null;
    username?: string | null;
    auth?: string | null;
    signature?: string | null;
}

interface AccountStats {
    folders: number;
    total: number;
    unread: number;
}

const AVATAR_COLORS = [
    '#2E8378',
    '#34A48A',
    '#52CD96',
    '#51BE50',
    '#3F8B8E',
    '#764AC4',
    '#9E66FC',
    '#9C89FF',
    '#A1439F',
    '#7B3185',
    '#495EA9',
    '#4E7ABB',
    '#4989FF',
    '#3FB0D9',
    '#4F66DF',
];

const avatarColorFor = (name: string) => {
    let hash = 0;
    for (const char of name) {
        hash = (char.codePointAt(0)! + ((hash << 5) - hash)) % 65537;
    }
    return AVATAR_COLORS[Math.abs(hash) % AVATAR_COLORS.length];
};

const fieldStyle: React.CSSProperties = {
    background: 'var(--background-norm)',
    border: '1px solid var(--border-norm)',
    color: 'var(--text-norm)',
    borderRadius: 6,
    padding: '6px 8px',
    width: '100%',
};

const statusText = (s?: Status) => {
    if (!s) return 'Online';
    if (s.error) return `Error: ${s.error}`;
    if (s.state === 'syncing') return 'Syncing…';
    if (s.state === 'error') return 'Error';
    return 'Online';
};

const statusColor = (s?: Status) => {
    if (!s) return 'var(--signal-success, #1ea885)';
    if (s.error || s.state === 'error') return 'var(--signal-danger, #dc3251)';
    if (s.state === 'syncing') return 'var(--signal-warning, #ff9900)';
    return 'var(--signal-success, #1ea885)';
};

const Avatar = ({ scope, label, size = 40 }: { scope: string; label: string; size?: number }) => {
    const img = getIdentityImage(scope);
    if (img) {
        return (
            <img
                src={img}
                alt=""
                style={{ width: size, height: size, borderRadius: 10, objectFit: 'cover', flexShrink: 0 }}
            />
        );
    }
    const color = avatarColorFor(label || '?');
    return (
        <span
            aria-hidden="true"
            style={{
                width: size,
                height: size,
                borderRadius: 10,
                background: `color-mix(in srgb, ${color} 20%, var(--background-norm))`,
                color: 'var(--text-norm)',
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
                fontWeight: 600,
                fontSize: size * 0.4,
                flexShrink: 0,
            }}
        >
            {getInitials(label || '?')}
        </span>
    );
};

/** Full-page Accounts manager. Opened from the profile picker (Edit / Add
 *  another account), the sidebar account menu, or Settings → Accounts.
 *  Styled with Proton's SettingsCardSection/DashboardCard layout. */
const OrigamiAccountsManagerPage = () => {
    const [open, setOpen] = useState(false);
    const [accounts, setAccounts] = useState<Account[]>([]);
    const [statuses, setStatuses] = useState<Record<string, Status>>({});
    const [accountStats, setAccountStats] = useState<Record<string, AccountStats | null>>({});
    const [error, setError] = useState('');
    const [, setImgVersion] = useState(0);
    const [editingId, setEditingId] = useState<string | null>(null);
    const [editLoaded, setEditLoaded] = useState(false);
    const [editForm, setEditForm] = useState<Record<string, string>>({});
    const [confirmRemoveId, setConfirmRemoveId] = useState<string | null>(null);
    const [showAdd, setShowAdd] = useState(false);
    const [addForm, setAddForm] = useState<Record<string, string>>({});
    const [addError, setAddError] = useState('');
    const [oauthNote, setOauthNote] = useState('');
    const fileInputs = useRef<Record<string, HTMLInputElement | null>>({});
    const pageRef = useRef<HTMLDivElement>(null);
    const addFormRef = useRef<HTMLDivElement>(null);

    const refresh = async () => {
        try {
            const [accts, stats] = await Promise.all([
                origamiInvoke('list_accounts').catch(() => []),
                origamiInvoke('account_statuses').catch(() => ({})),
            ]);
            const list: Account[] = Array.isArray(accts) ? accts : [];
            if (Array.isArray(accts)) setAccounts(list);
            if (stats && typeof stats === 'object') setStatuses(stats);
            if (list.length) {
                const entries = await Promise.all(
                    list.map(async (a) => {
                        try {
                            const folders: any[] = await origamiInvoke('list_folders', { accountDbId: a.dbId });
                            if (!Array.isArray(folders)) return [a.id, null] as const;
                            let total = 0;
                            let unread = 0;
                            for (const f of folders) {
                                total += Number(f.total) || 0;
                                unread += Number(f.unread) || 0;
                            }
                            return [a.id, { folders: folders.length, total, unread }] as const;
                        } catch {
                            return [a.id, null] as const;
                        }
                    }),
                );
                setAccountStats(Object.fromEntries(entries));
            }
        } catch {
            // sidecar unavailable; keep last known state
        }
    };

    useEffect(() => {
        const onOpen = (event: Event) => {
            const detail = (event as CustomEvent<OpenAccountsManagerDetail>).detail ?? {};
            setOpen(true);
            setShowAdd(!!detail.add);
            setError('');
            setEditingId(null);
            setConfirmRemoveId(null);
            void refresh();
            // Scroll the page to top after render.
            setTimeout(() => pageRef.current?.scrollTo({ top: 0 }), 0);
        };
        const onKey = (event: KeyboardEvent) => {
            if (event.key === 'Escape') setOpen(false);
        };
        window.addEventListener(ORIGAMI_OPEN_ACCOUNTS_EVENT, onOpen as EventListener);
        window.addEventListener('keydown', onKey);
        return () => {
            window.removeEventListener(ORIGAMI_OPEN_ACCOUNTS_EVENT, onOpen as EventListener);
            window.removeEventListener('keydown', onKey);
        };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    useEffect(() => {
        if (!open) return;
        const timer = setInterval(() => {
            origamiInvoke('account_statuses')
                .then((s: any) => {
                    if (s && typeof s === 'object') setStatuses(s);
                })
                .catch(() => {});
        }, 5000);
        return () => clearInterval(timer);
    }, [open]);

    useEffect(() => {
        if (!open || !showAdd) return;
        const timer = setTimeout(() => addFormRef.current?.scrollIntoView({ block: 'center' }), 150);
        return () => clearTimeout(timer);
    }, [open, showAdd]);

    const onImageFile = async (scope: string, file: File | undefined) => {
        if (!file) return;
        setError('');
        if (file.size > 2 * 1024 * 1024) {
            setError('Image is too large (max 2 MB).');
            return;
        }
        try {
            const url = await fileToDownscaledDataUrl(file);
            if (!saveIdentityImage(scope, url)) {
                setError('Could not save the image (browser storage is full).');
                return;
            }
            setImgVersion((v) => v + 1);
        } catch (e: any) {
            setError(String(e?.message ?? e));
        }
    };

    const imageControls = (scope: string, label: string) => (
        <span className="flex items-center gap-1">
            <input
                ref={(el) => {
                    fileInputs.current[scope] = el;
                }}
                data-origami-identity-image={scope}
                type="file"
                accept="image/*"
                className="sr-only"
                aria-label={label}
                onChange={(e) => void onImageFile(scope, e.target.files?.[0])}
            />
            <Button
                size="small"
                shape="outline"
                color="weak"
                onClick={() => fileInputs.current[scope]?.click()}
            >
                {getIdentityImage(scope) ? 'Change image' : 'Image'}
            </Button>
            {getIdentityImage(scope) && (
                <Button
                    size="small"
                    shape="outline"
                    color="weak"
                    aria-label={scope === 'all' ? 'Remove all-accounts image' : `Remove image for ${label}`}
                    onClick={() => {
                        clearIdentityImage(scope);
                        setImgVersion((v) => v + 1);
                    }}
                >
                    Remove image
                </Button>
            )}
        </span>
    );

    const syncAll = async () => {
        setError('');
        try {
            await origamiInvoke('sync_now', { accountId: null });
            setTimeout(() => void refresh(), 2000);
        } catch (e: any) {
            setError(String(e?.message ?? e));
        }
    };

    const syncNow = async (a: Account) => {
        setError('');
        try {
            await origamiInvoke('sync_now', { accountId: a.id });
            setTimeout(() => void refresh(), 2000);
        } catch (e: any) {
            setError(String(e?.message ?? e));
        }
    };

    const retryOutbox = async (a: Account) => {
        setError('');
        try {
            await origamiInvoke('retry_outbox', { accountId: a.id });
            setTimeout(() => void refresh(), 1500);
        } catch (e: any) {
            setError(String(e?.message ?? e));
        }
    };

    const openEdit = async (a: Account) => {
        setError('');
        setEditingId(a.id);
        setEditLoaded(false);
        setEditForm({ name: a.name, email: a.email });
        try {
            const s: AccountSettings = await origamiInvoke('get_account_settings', { accountId: a.id });
            setEditForm({
                name: s.name ?? a.name,
                email: s.email ?? a.email,
                imapHost: s.imapHost ?? '',
                imapPort: s.imapPort?.toString() ?? '',
                smtpHost: s.smtpHost ?? '',
                smtpPort: s.smtpPort?.toString() ?? '',
                username: s.username ?? '',
                auth: s.auth ?? 'login',
                password: '',
                signature: s.signature ?? '',
            });
            setEditLoaded(true);
        } catch (e: any) {
            setError(String(e?.message ?? e));
        }
    };

    const saveEdit = async (a: Account) => {
        setError('');
        const parsePort = (v?: string): number | undefined | null => {
            if (!v) return undefined;
            if (!/^\d+$/.test(v.trim())) return null;
            const n = Number(v.trim());
            return n >= 1 && n <= 65535 ? n : null;
        };
        const imapPort = parsePort(editForm.imapPort);
        const smtpPort = parsePort(editForm.smtpPort);
        if (imapPort === null || smtpPort === null) {
            setError('Ports must be numbers between 1 and 65535.');
            return;
        }
        try {
            const args: Record<string, unknown> = {
                accountId: a.id,
                name: editForm.name || undefined,
                imapHost: editForm.imapHost || undefined,
                imapPort,
                smtpHost: editForm.smtpHost || undefined,
                smtpPort,
                auth: editForm.auth || undefined,
                username: editForm.username || undefined,
                // Only send signature when settings actually loaded —
                // a failed load must not wipe the stored signature.
                ...(editLoaded ? { signature: editForm.signature ?? '' } : {}),
            };
            if (editForm.password) args.password = editForm.password;
            await origamiInvoke('update_account', args);
            setEditingId(null);
            notifyOrigamiAccountsChanged();
            void refresh();
        } catch (e: any) {
            setError(String(e?.message ?? e));
        }
    };

    const removeAccount = async (a: Account) => {
        setError('');
        try {
            await origamiInvoke('remove_account', { accountId: a.id });
            if (getOrigamiAccountFilter() === a.dbId) {
                setOrigamiAccountFilter(null);
            }
            clearIdentityImage(a.dbId);
            setAccounts((prev) => prev.filter((x) => x.id !== a.id));
            setConfirmRemoveId(null);
            notifyOrigamiAccountsChanged();
            void refresh();
            // Sidebar/folders state rebuilds cleanly from the core; the
            // immediate updates above keep the manager correct even if
            // the reload is delayed or cancelled.
            setTimeout(() => window.location.reload(), 600);
        } catch (e: any) {
            setError(String(e?.message ?? e));
        }
    };

    const lookupHints = async () => {
        setAddError('');
        setOauthNote('');
        const email = addForm.email ?? '';
        if (!email.includes('@')) {
            setAddError('Enter an email address first.');
            return;
        }
        try {
            const hints: any = await origamiInvoke('provider_hints', { email });
            setAddForm((f) => ({
                ...f,
                imapHost: hints.imapHost ?? f.imapHost ?? '',
                imapPort: hints.imapPort?.toString() ?? f.imapPort ?? '',
                smtpHost: hints.smtpHost ?? f.smtpHost ?? '',
                smtpPort: hints.smtpPort?.toString() ?? f.smtpPort ?? '',
                auth: hints.auth ?? f.auth ?? 'login',
                username: f.username || email,
                name: f.name || email.split('@')[0],
            }));
            if (hints.oauthProvider) {
                setOauthNote(
                    `This provider uses OAuth (${hints.oauthProvider}). OAuth sign-in isn't available in this shell yet — an app password or IMAP password works here.`,
                );
            }
        } catch (e: any) {
            setAddError(String(e?.message ?? e));
        }
    };

    const submitAdd = async () => {
        setAddError('');
        const email = (addForm.email ?? '').trim();
        if (!email.includes('@')) {
            setAddError('Enter a valid email address.');
            return;
        }
        const local = email.split('@')[0].replace(/[^a-zA-Z0-9._-]/g, '') || 'account';
        const accountId = `${local}-${Date.now().toString(36)}`;
        try {
            await origamiInvoke('add_account', {
                accountId,
                name: addForm.name || email.split('@')[0],
                email,
                imapHost: addForm.imapHost || null,
                imapPort: addForm.imapPort ? Number(addForm.imapPort) : null,
                smtpHost: addForm.smtpHost || null,
                smtpPort: addForm.smtpPort ? Number(addForm.smtpPort) : null,
                auth: addForm.auth || 'login',
                username: addForm.username || email,
                password: addForm.password || null,
                oauthAccessToken: null,
                oauthRefreshToken: null,
            });
            void refresh();
            notifyOrigamiAccountsChanged();
            setTimeout(() => window.location.reload(), 600);
        } catch (e: any) {
            setAddError(String(e?.message ?? e));
        }
    };

    const fieldRow = (label: string, control: React.ReactNode) => (
        <label className="flex flex-column gap-1">
            <span className="text-sm color-weak">{label}</span>
            {control}
        </label>
    );

    const textField = (
        label: string,
        value: string,
        onChange: (v: string) => void,
        opts?: { password?: boolean; placeholder?: string },
    ) =>
        fieldRow(
            label,
            <Input
                type={opts?.password ? 'password' : 'text'}
                value={value}
                placeholder={opts?.placeholder}
                autoComplete="off"
                onChange={(e) => onChange(e.target.value)}
            />,
        );

    const authSelect = (value: string, onChange: (v: string) => void) =>
        fieldRow(
            'Authentication',
            <select style={fieldStyle} value={value} onChange={(e) => onChange(e.target.value)}>
                <option value="login">Login</option>
                <option value="plain">Plain</option>
                <option value="xoauth2">OAuth2 (XOAUTH2)</option>
                <option value="oauthbearer">OAuthBearer</option>
            </select>,
        );

    if (!open) {
        return null;
    }

    return (
        <div
            ref={pageRef}
            data-testid="origami-accounts-page"
            style={{
                position: 'fixed',
                inset: 0,
                zIndex: 1000,
                background: 'var(--background-lowered, var(--background-norm))',
                overflowY: 'auto',
                color: 'var(--text-norm)',
            }}
        >
            <div className="w-full mx-auto p-4 md:p-8" style={{ maxWidth: '52em' }}>
                <div className="flex flex-nowrap items-start justify-space-between gap-4 mb-4">
                    <div className="flex-1">
                        <h1 className="text-bold m-0" style={{ fontSize: '2rem', lineHeight: 1.2 }}>
                            Accounts
                        </h1>
                        <p className="color-weak m-0 mt-1">
                            Manage the email accounts Origami syncs locally: add new accounts, check stats, edit
                            connection settings, or remove an account.
                        </p>
                    </div>
                    <Button
                        shape="ghost"
                        icon
                        onClick={() => setOpen(false)}
                        aria-label="Close accounts manager"
                        data-testid="origami-accounts:close"
                    >
                        <IcCross />
                    </Button>
                </div>

                {error && <p className="color-danger m-0 mb-4">{error}</p>}

                <SettingsCardSection
                    title="Your accounts"
                    description="Each account syncs locally with its IMAP/SMTP servers."
                    actions={
                        <Button size="small" shape="outline" color="weak" onClick={() => void syncAll()}>
                            Sync all accounts
                        </Button>
                    }
                >
                    <SettingsCardRows>
                        <div className="flex items-center gap-3 flex-nowrap">
                            <Avatar scope="all" label="All accounts" size={40} />
                            <div className="flex-1 overflow-hidden">
                                <div className="text-bold">All accounts</div>
                                <div className="color-weak text-sm">
                                    Unified view across {accounts.length} account{accounts.length === 1 ? '' : 's'}
                                </div>
                            </div>
                            {imageControls('all', 'Upload all-accounts image')}
                        </div>

                        {accounts.map((a) => {
                            const s = statuses[a.id] ?? {};
                            const stats = accountStats[a.id];
                            const isEditing = editingId === a.id;
                            return (
                                <div
                                    key={a.id}
                                    data-testid={`origami-account:${a.email}`}
                                    className="flex flex-column gap-3"
                                >
                                    <div className="flex items-center gap-3 flex-nowrap">
                                        <Avatar scope={a.dbId} label={a.name || a.email} size={40} />
                                        <div className="flex-1 overflow-hidden">
                                            <div className="text-bold text-ellipsis">{a.name || a.email}</div>
                                            <div className="color-weak text-sm text-ellipsis">{a.email}</div>
                                            <div className="flex items-center gap-2 text-sm flex-wrap">
                                                <span
                                                    aria-hidden="true"
                                                    style={{
                                                        width: 8,
                                                        height: 8,
                                                        borderRadius: '50%',
                                                        background: statusColor(s),
                                                        flexShrink: 0,
                                                    }}
                                                />
                                                <span
                                                    className={
                                                        s.error || s.state === 'error'
                                                            ? 'color-danger'
                                                            : 'color-weak'
                                                    }
                                                >
                                                    {statusText(s)}
                                                </span>
                                                {(s.pendingOperations ?? 0) > 0 ||
                                                (s.failedOperations ?? 0) > 0 ? (
                                                    <span className="color-weak">
                                                        Pending: {s.pendingOperations ?? 0} · Failed:{' '}
                                                        {s.failedOperations ?? 0}
                                                    </span>
                                                ) : null}
                                            </div>
                                        </div>
                                        <div className="flex items-center gap-1 flex-wrap justify-end">
                                            <Button
                                                size="small"
                                                shape="outline"
                                                color="weak"
                                                onClick={() => void syncNow(a)}
                                            >
                                                Sync now
                                            </Button>
                                            {(s.failedOperations ?? 0) > 0 && (
                                                <Button
                                                    size="small"
                                                    shape="outline"
                                                    color="weak"
                                                    onClick={() => void retryOutbox(a)}
                                                >
                                                    Retry outbox
                                                </Button>
                                            )}
                                            <Button
                                                size="small"
                                                shape="outline"
                                                color="weak"
                                                onClick={() =>
                                                    isEditing ? setEditingId(null) : void openEdit(a)
                                                }
                                            >
                                                {isEditing ? 'Close' : 'Edit'}
                                            </Button>
                                            <Button
                                                size="small"
                                                shape="outline"
                                                color="danger"
                                                disabled={accounts.length <= 1}
                                                title={
                                                    accounts.length <= 1
                                                        ? 'Cannot remove the last account'
                                                        : undefined
                                                }
                                                onClick={() => setConfirmRemoveId(a.id)}
                                            >
                                                Remove
                                            </Button>
                                        </div>
                                    </div>

                                    <div className="flex items-center justify-space-between gap-2 flex-wrap">
                                        <div className="flex flex-wrap gap-4 text-sm color-weak">
                                            <span>
                                                <strong className="color-norm">
                                                    {stats ? stats.folders : '–'}
                                                </strong>{' '}
                                                folders
                                            </span>
                                            <span>
                                                <strong className="color-norm">
                                                    {stats ? stats.total : '–'}
                                                </strong>{' '}
                                                messages
                                            </span>
                                            <span>
                                                <strong className="color-norm">
                                                    {stats ? stats.unread : '–'}
                                                </strong>{' '}
                                                unread
                                            </span>
                                        </div>
                                        {imageControls(a.dbId, `Upload image for ${a.email}`)}
                                    </div>

                                    {confirmRemoveId === a.id && (
                                        <div
                                            className="flex items-center gap-2 flex-wrap rounded p-2"
                                            style={{
                                                border: '1px solid var(--signal-danger, var(--danger, #dc3251))',
                                            }}
                                        >
                                            <span className="text-sm flex-1">
                                                Remove {a.email} and all its local mail data? This cannot be
                                                undone.
                                            </span>
                                            <Button
                                                size="small"
                                                shape="solid"
                                                color="danger"
                                                onClick={() => void removeAccount(a)}
                                            >
                                                Confirm remove
                                            </Button>
                                            <Button
                                                size="small"
                                                shape="outline"
                                                color="weak"
                                                onClick={() => setConfirmRemoveId(null)}
                                            >
                                                Cancel
                                            </Button>
                                        </div>
                                    )}

                                    {isEditing && (
                                        <div
                                            className="flex flex-column gap-3 rounded p-3"
                                            style={{ background: 'var(--background-weak)' }}
                                        >
                                            <div className="text-bold">Connection settings</div>
                                            <div
                                                style={{
                                                    display: 'grid',
                                                    gridTemplateColumns:
                                                        'repeat(auto-fit, minmax(14rem, 1fr))',
                                                    gap: 12,
                                                }}
                                            >
                                                {textField('Display name', editForm.name ?? '', (v) =>
                                                    setEditForm({ ...editForm, name: v }),
                                                )}
                                                {textField('IMAP host', editForm.imapHost ?? '', (v) =>
                                                    setEditForm({ ...editForm, imapHost: v }),
                                                )}
                                                {textField('IMAP port', editForm.imapPort ?? '', (v) =>
                                                    setEditForm({ ...editForm, imapPort: v }),
                                                )}
                                                {textField('SMTP host', editForm.smtpHost ?? '', (v) =>
                                                    setEditForm({ ...editForm, smtpHost: v }),
                                                )}
                                                {textField('SMTP port', editForm.smtpPort ?? '', (v) =>
                                                    setEditForm({ ...editForm, smtpPort: v }),
                                                )}
                                                {textField('Username', editForm.username ?? '', (v) =>
                                                    setEditForm({ ...editForm, username: v }),
                                                )}
                                                {textField(
                                                    'Password',
                                                    editForm.password ?? '',
                                                    (v) => setEditForm({ ...editForm, password: v }),
                                                    { password: true },
                                                )}
                                                {authSelect(editForm.auth ?? 'login', (v) =>
                                                    setEditForm({ ...editForm, auth: v }),
                                                )}
                                            </div>
                                            {fieldRow(
                                                'Signature',
                                                <textarea
                                                    style={fieldStyle}
                                                    rows={3}
                                                    value={editForm.signature ?? ''}
                                                    onChange={(e) =>
                                                        setEditForm({ ...editForm, signature: e.target.value })
                                                    }
                                                />,
                                            )}
                                            <p className="color-weak text-sm m-0">
                                                Leave a field blank to keep its current value (Signature blank
                                                clears it).
                                            </p>
                                            <div className="flex items-center gap-2">
                                                <Button
                                                    shape="solid"
                                                    color="norm"
                                                    onClick={() => void saveEdit(a)}
                                                >
                                                    Save changes
                                                </Button>
                                                <Button
                                                    shape="outline"
                                                    color="weak"
                                                    onClick={() => setEditingId(null)}
                                                >
                                                    Cancel
                                                </Button>
                                            </div>
                                        </div>
                                    )}
                                </div>
                            );
                        })}
                        {accounts.length === 0 && (
                            <p className="color-weak text-sm m-0">No accounts configured.</p>
                        )}
                    </SettingsCardRows>
                </SettingsCardSection>

                <SettingsCardSection
                    title="Add another account"
                    description="Connect another IMAP/SMTP mailbox to sync in Origami."
                >
                    <div ref={addFormRef} data-testid="origami-accounts-add-form" className="flex flex-column gap-3">
                        {textField('Email address', addForm.email ?? '', (v) =>
                            setAddForm({ ...addForm, email: v }),
                        )}
                        <div>
                            <Button
                                size="small"
                                shape="outline"
                                color="weak"
                                onClick={() => void lookupHints()}
                            >
                                Look up provider settings
                            </Button>
                        </div>
                        {oauthNote && <p className="color-weak text-sm m-0">{oauthNote}</p>}
                        <div
                            style={{
                                display: 'grid',
                                gridTemplateColumns: 'repeat(auto-fit, minmax(14rem, 1fr))',
                                gap: 12,
                            }}
                        >
                            {textField('Display name', addForm.name ?? '', (v) =>
                                setAddForm({ ...addForm, name: v }),
                            )}
                            {textField('Username', addForm.username ?? '', (v) =>
                                setAddForm({ ...addForm, username: v }),
                            )}
                            {textField(
                                'Password',
                                addForm.password ?? '',
                                (v) => setAddForm({ ...addForm, password: v }),
                                { password: true },
                            )}
                            {textField('IMAP host', addForm.imapHost ?? '', (v) =>
                                setAddForm({ ...addForm, imapHost: v }),
                            )}
                            {textField('IMAP port', addForm.imapPort ?? '', (v) =>
                                setAddForm({ ...addForm, imapPort: v }),
                            )}
                            {textField('SMTP host', addForm.smtpHost ?? '', (v) =>
                                setAddForm({ ...addForm, smtpHost: v }),
                            )}
                            {textField('SMTP port', addForm.smtpPort ?? '', (v) =>
                                setAddForm({ ...addForm, smtpPort: v }),
                            )}
                            {authSelect(addForm.auth ?? 'login', (v) => setAddForm({ ...addForm, auth: v }))}
                        </div>
                        {addError && <p className="color-danger text-sm m-0">{addError}</p>}
                        <div>
                            <Button shape="solid" color="norm" onClick={() => void submitAdd()}>
                                Add account
                            </Button>
                        </div>
                    </div>
                </SettingsCardSection>
            </div>
        </div>
    );
};

export default OrigamiAccountsManagerPage;
