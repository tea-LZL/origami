import { useEffect, useRef, useState } from 'react';

import {
    clearIdentityImage,
    fileToDownscaledDataUrl,
    getIdentityImage,
    getOrigamiAccountFilter,
    getOrigamiPref,
    origamiInvoke,
    saveIdentityImage,
    setOrigamiAccountFilter,
} from '../adapter';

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

const fieldStyle: React.CSSProperties = {
    background: 'var(--background-norm)',
    border: '1px solid var(--border-norm)',
    color: 'var(--text-norm)',
    borderRadius: 6,
    padding: '6px 8px',
    width: '100%',
};

const smallButtonStyle: React.CSSProperties = { padding: '4px 10px', fontSize: 12 };

const statusText = (s?: Status) => {
    if (!s) return 'Online';
    if (s.error) return `Error: ${s.error}`;
    if (s.state === 'syncing') return 'Syncing…';
    if (s.state === 'error') return 'Error';
    return 'Online';
};

const Avatar = ({ scope, label }: { scope: string; label: string }) => {
    const img = getIdentityImage(scope);
    if (img) {
        return (
            <img
                src={img}
                alt=""
                style={{ width: 32, height: 32, borderRadius: 8, objectFit: 'cover', flexShrink: 0 }}
            />
        );
    }
    return (
        <span
            aria-hidden="true"
            style={{
                width: 32,
                height: 32,
                borderRadius: 8,
                background: 'var(--primary)',
                color: 'var(--primary-contrast)',
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
                fontWeight: 700,
                flexShrink: 0,
            }}
        >
            {label.trim().charAt(0).toUpperCase() || '?'}
        </span>
    );
};

/** Origami account manager: identity image, sync status, sync/retry,
 *  edit, remove, and add-account wizard over the core sidecar commands. */
const OrigamiAccountManagerPanel = () => {
    const [accounts, setAccounts] = useState<Account[]>([]);
    const [statuses, setStatuses] = useState<Record<string, Status>>({});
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

    const refresh = async () => {
        try {
            const [accts, stats] = await Promise.all([
                origamiInvoke('list_accounts').catch(() => []),
                origamiInvoke('account_statuses').catch(() => ({})),
            ]);
            if (Array.isArray(accts)) setAccounts(accts);
            if (stats && typeof stats === 'object') setStatuses(stats);
        } catch {
            // sidecar unavailable; keep last known state
        }
    };

    useEffect(() => {
        let alive = true;
        void refresh();
        if (getOrigamiPref<boolean>('open-add-account', false)) {
            try {
                localStorage.removeItem('origami-pref-open-add-account');
            } catch {
                // ignore
            }
            if (alive) setShowAdd(true);
        }
        return () => {
            alive = false;
        };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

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
            <button
                type="button"
                className="button button-small button-norm"
                style={smallButtonStyle}
                onClick={() => fileInputs.current[scope]?.click()}
            >
                Image
            </button>
            {getIdentityImage(scope) && (
                <button
                    type="button"
                    className="button button-small button-norm"
                    style={smallButtonStyle}
                    aria-label={scope === 'all' ? 'Remove all-accounts image' : `Remove image for ${label}`}
                    onClick={() => {
                        clearIdentityImage(scope);
                        setImgVersion((v) => v + 1);
                    }}
                >
                    Remove
                </button>
            )}
        </span>
    );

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
            setTimeout(() => window.location.reload(), 600);
        } catch (e: any) {
            setAddError(String(e?.message ?? e));
        }
    };

    const textField = (
        label: string,
        value: string,
        onChange: (v: string) => void,
        opts?: { password?: boolean; placeholder?: string },
    ) => (
        <label className="flex flex-column gap-1">
            <span className="text-bold text-sm">{label}</span>
            <input
                type={opts?.password ? 'password' : 'text'}
                autoComplete="off"
                placeholder={opts?.placeholder}
                style={fieldStyle}
                value={value}
                onChange={(e) => onChange(e.target.value)}
            />
        </label>
    );

    return (
        <div className="flex flex-column gap-2">
            {error && <p className="color-danger text-sm m-0">{error}</p>}

            <div className="p-2 rounded border border-weak flex items-center gap-2">
                <Avatar scope="all" label="All accounts" />
                <span className="flex-1">
                    <span className="text-bold block">All accounts</span>
                    <span className="color-weak text-sm">Unified view across every account</span>
                </span>
                {imageControls('all', 'Upload all-accounts image')}
            </div>

            {accounts.map((a) => {
                const s = statuses[a.id] ?? {};
                const isEditing = editingId === a.id;
                return (
                    <div key={a.id} className="p-2 rounded border border-weak flex flex-column gap-2">
                        <div className="flex items-center gap-2">
                            <Avatar scope={a.dbId} label={a.name || a.email} />
                            <span className="flex-1">
                                <span className="text-bold block">{a.name}</span>
                                <span className="color-weak text-sm">{a.email}</span>
                                <span
                                    className={`text-sm block ${
                                        s.error || s.state === 'error' ? 'color-danger' : 'color-weak'
                                    }`}
                                >
                                    {statusText(s)}
                                    {(s.pendingOperations ?? 0) > 0 || (s.failedOperations ?? 0) > 0
                                        ? ` · Pending: ${s.pendingOperations ?? 0} · Failed: ${s.failedOperations ?? 0}`
                                        : ''}
                                </span>
                            </span>
                            {imageControls(a.dbId, `Upload image for ${a.email}`)}
                        </div>
                        <div className="flex items-center gap-1 flex-wrap">
                            <button
                                type="button"
                                className="button button-small button-norm"
                                style={smallButtonStyle}
                                onClick={() => void syncNow(a)}
                            >
                                Sync now
                            </button>
                            {(s.failedOperations ?? 0) > 0 && (
                                <button
                                    type="button"
                                    className="button button-small button-norm"
                                    style={smallButtonStyle}
                                    onClick={() => void retryOutbox(a)}
                                >
                                    Retry outbox
                                </button>
                            )}
                            <button
                                type="button"
                                className="button button-small button-norm"
                                style={smallButtonStyle}
                                onClick={() => (isEditing ? setEditingId(null) : void openEdit(a))}
                            >
                                {isEditing ? 'Close' : 'Edit'}
                            </button>
                            {confirmRemoveId === a.id ? (
                                <span className="flex items-center gap-1">
                                    <span className="text-sm text-bold">Remove this account?</span>
                                    <button
                                        type="button"
                                        className="button button-small button-solid-danger"
                                        style={smallButtonStyle}
                                        onClick={() => void removeAccount(a)}
                                    >
                                        Confirm remove
                                    </button>
                                    <button
                                        type="button"
                                        className="button button-small button-norm"
                                        style={smallButtonStyle}
                                        onClick={() => setConfirmRemoveId(null)}
                                    >
                                        Cancel
                                    </button>
                                </span>
                            ) : (
                                <button
                                    type="button"
                                    className="button button-small button-norm"
                                    style={smallButtonStyle}
                                    disabled={accounts.length <= 1}
                                    title={accounts.length <= 1 ? 'Cannot remove the last account' : undefined}
                                    onClick={() => setConfirmRemoveId(a.id)}
                                >
                                    Remove
                                </button>
                            )}
                        </div>
                        {isEditing && (
                            <div className="flex flex-column gap-2">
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
                                {textField('Password', editForm.password ?? '', (v) =>
                                    setEditForm({ ...editForm, password: v }),
                                )}
                                {
                                    <label className="flex flex-column gap-1">
                                        <span className="text-bold text-sm">Auth</span>
                                        <select
                                            style={fieldStyle}
                                            value={editForm.auth ?? 'login'}
                                            onChange={(e) => setEditForm({ ...editForm, auth: e.target.value })}
                                        >
                                            <option value="login">Login</option>
                                            <option value="plain">Plain</option>
                                            <option value="xoauth2">OAuth2 (XOAUTH2)</option>
                                            <option value="oauthbearer">OAuthBearer</option>
                                        </select>
                                    </label>
                                }
                                <label className="flex flex-column gap-1">
                                    <span className="text-bold text-sm">Signature</span>
                                    <textarea
                                        style={fieldStyle}
                                        rows={3}
                                        value={editForm.signature ?? ''}
                                        onChange={(e) => setEditForm({ ...editForm, signature: e.target.value })}
                                    />
                                </label>
                                <p className="color-weak text-sm m-0">
                                    Leave a field blank to keep its current value (Signature blank clears it).
                                </p>
                                <button
                                    type="button"
                                    className="button button-solid-norm"
                                    style={{ padding: '8px 18px' }}
                                    onClick={() => void saveEdit(a)}
                                >
                                    Save account
                                </button>
                            </div>
                        )}
                    </div>
                );
            })}
            {accounts.length === 0 && <p className="color-weak text-sm m-0">No accounts configured.</p>}

            {!showAdd ? (
                <button
                    type="button"
                    className="button button-norm"
                    style={{ padding: '8px 18px', alignSelf: 'flex-start' }}
                    onClick={() => setShowAdd(true)}
                >
                    Add account
                </button>
            ) : (
                <div className="p-2 rounded border border-weak flex flex-column gap-2">
                    <p className="text-bold m-0">Add account</p>
                    {textField('Email', addForm.email ?? '', (v) => setAddForm({ ...addForm, email: v }))}
                    <button
                        type="button"
                        className="button button-norm"
                        style={{ ...smallButtonStyle, alignSelf: 'flex-start' }}
                        onClick={() => void lookupHints()}
                    >
                        Look up provider
                    </button>
                    {oauthNote && <p className="color-weak text-sm m-0">{oauthNote}</p>}
                    {textField('Display name', addForm.name ?? '', (v) => setAddForm({ ...addForm, name: v }))}
                    {textField('Username', addForm.username ?? '', (v) => setAddForm({ ...addForm, username: v }))}
                    {textField('Password', addForm.password ?? '', (v) =>
                        setAddForm({ ...addForm, password: v }),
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
                    <label className="flex flex-column gap-1">
                        <span className="text-bold text-sm">Auth</span>
                        <select
                            style={fieldStyle}
                            value={addForm.auth ?? 'login'}
                            onChange={(e) => setAddForm({ ...addForm, auth: e.target.value })}
                        >
                            <option value="login">Login</option>
                            <option value="plain">Plain</option>
                            <option value="xoauth2">OAuth2 (XOAUTH2)</option>
                            <option value="oauthbearer">OAuthBearer</option>
                        </select>
                    </label>
                    {addError && <p className="color-danger text-sm m-0">{addError}</p>}
                    <div className="flex items-center gap-2">
                        <button
                            type="button"
                            className="button button-solid-norm"
                            style={{ padding: '8px 18px' }}
                            onClick={() => void submitAdd()}
                        >
                            Add account
                        </button>
                        <button
                            type="button"
                            className="button button-norm"
                            style={{ padding: '8px 18px' }}
                            onClick={() => setShowAdd(false)}
                        >
                            Cancel
                        </button>
                    </div>
                </div>
            )}
        </div>
    );
};

export default OrigamiAccountManagerPanel;
