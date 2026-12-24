import { useEffect, useMemo, useState } from 'react';

import useDrawer from '@proton/components/hooks/drawer/useDrawer';
import { DRAWER_NATIVE_APPS } from '@proton/shared/lib/drawer/interfaces';

import { origamiInvoke } from '../adapter';

interface Correspondent {
    name?: string | null;
    addr: string;
    messageCount?: number;
    message_count?: number;
    sentCount?: number;
    sent_count?: number;
    lastSeen?: number;
    last_seen?: number;
}

interface SavedContact {
    name?: string;
    addr: string;
}

interface ContactRow {
    name: string;
    addr: string;
    total: number;
    sent: number;
    seen?: number;
    saved: boolean;
}

interface Props {
    onCompose?: (emails: { Name: string; Address: string }[], attachments: File[]) => void | Promise<void>;
}

const ADDRESS_BOOK_KEY = 'origami-address-book';

const loadSavedContacts = (): SavedContact[] => {
    try {
        const parsed = JSON.parse(localStorage.getItem(ADDRESS_BOOK_KEY) || '[]');
        if (!Array.isArray(parsed)) return [];
        return parsed
            .filter((entry) => entry && typeof entry.addr === 'string' && entry.addr.trim())
            .map((entry) => ({
                name: typeof entry.name === 'string' && entry.name.trim() ? entry.name.trim() : undefined,
                addr: entry.addr.trim(),
            }));
    } catch {
        return [];
    }
};

const persistSavedContacts = (contacts: SavedContact[]) => {
    try {
        localStorage.setItem(ADDRESS_BOOK_KEY, JSON.stringify(contacts));
    } catch {
        // storage unavailable; keep in-memory list
    }
};

const fmtDate = (ts?: number) => {
    if (!ts) return '';
    const d = new Date(ts * 1000);
    return Number.isNaN(d.getTime()) ? '' : d.toLocaleDateString();
};

const rowFromCorrespondent = (c: Correspondent, saved: boolean): ContactRow => ({
    name: c.name || c.addr,
    addr: c.addr,
    total: c.messageCount ?? c.message_count ?? 0,
    sent: c.sentCount ?? c.sent_count ?? 0,
    seen: c.lastSeen ?? c.last_seen,
    saved,
});

/** Lift replacement for Proton Contacts drawer: local Origami address book
 *  plus selective import of recipients from sent mail. */
const OrigamiContactsPanel = ({ onCompose }: Props) => {
    const { toggleDrawerApp } = useDrawer();
    const [items, setItems] = useState<Correspondent[]>([]);
    const [saved, setSaved] = useState<SavedContact[]>(() => loadSavedContacts());
    const [error, setError] = useState('');
    const [loading, setLoading] = useState(true);
    const [query, setQuery] = useState('');
    const [importOpen, setImportOpen] = useState(false);
    const [importQuery, setImportQuery] = useState('');
    const [selectedAddrs, setSelectedAddrs] = useState<string[]>([]);
    const [notice, setNotice] = useState('');

    useEffect(() => {
        let alive = true;
        origamiInvoke('list_correspondents', { limit: 1000 })
            .then((rows: any) => {
                if (alive && Array.isArray(rows)) setItems(rows);
            })
            .catch((e: any) => {
                if (alive) setError(String(e?.message ?? e));
            })
            .finally(() => {
                if (alive) setLoading(false);
            });
        return () => {
            alive = false;
        };
    }, []);

    const savedKeys = useMemo(() => new Set(saved.map((c) => c.addr.toLowerCase())), [saved]);

    const contacts = useMemo<ContactRow[]>(() => {
        const byAddr = new Map<string, Correspondent>();
        for (const item of items) byAddr.set(item.addr.toLowerCase(), item);
        const savedRows: ContactRow[] = saved
            .map((entry) => {
                const match = byAddr.get(entry.addr.toLowerCase());
                if (match) {
                    const row = rowFromCorrespondent(match, true);
                    return { ...row, name: entry.name || row.name };
                }
                return {
                    name: entry.name || entry.addr,
                    addr: entry.addr,
                    total: 0,
                    sent: 0,
                    saved: true,
                };
            })
            .sort((a, b) => a.name.localeCompare(b.name) || a.addr.localeCompare(b.addr));
        return savedRows;
    }, [items, saved]);

    const filtered = useMemo(() => {
        const q = query.trim().toLowerCase();
        if (!q) return contacts;
        return contacts.filter(
            (c) => c.name.toLowerCase().includes(q) || c.addr.toLowerCase().includes(q),
        );
    }, [contacts, query]);

    const sentRecipients = useMemo(() => {
        const byAddr = new Map<string, ContactRow>();
        for (const item of items) {
            const row = rowFromCorrespondent(item, savedKeys.has(item.addr.toLowerCase()));
            if (row.sent <= 0) continue;
            const key = row.addr.toLowerCase();
            const existing = byAddr.get(key);
            if (!existing || row.sent > existing.sent || (row.seen ?? 0) > (existing.seen ?? 0)) {
                byAddr.set(key, row);
            }
        }
        return [...byAddr.values()].sort(
            (a, b) => b.sent - a.sent || (b.seen ?? 0) - (a.seen ?? 0) || a.addr.localeCompare(b.addr),
        );
    }, [items, savedKeys]);

    const importResults = useMemo(() => {
        const q = importQuery.trim().toLowerCase();
        if (!q) return sentRecipients;
        return sentRecipients.filter(
            (c) => c.name.toLowerCase().includes(q) || c.addr.toLowerCase().includes(q),
        );
    }, [sentRecipients, importQuery]);

    const importableResults = useMemo(
        () => importResults.filter((c) => !savedKeys.has(c.addr.toLowerCase())),
        [importResults, savedKeys],
    );
    const allImportableSelected =
        importableResults.length > 0 &&
        importableResults.every((c) => selectedAddrs.includes(c.addr.toLowerCase()));

    const openImport = () => {
        setImportOpen(true);
        setImportQuery('');
        setSelectedAddrs([]);
        setNotice('');
    };

    const closeImport = () => {
        setImportOpen(false);
        setSelectedAddrs([]);
        setImportQuery('');
    };

    const toggleSelected = (addr: string) => {
        const key = addr.toLowerCase();
        setSelectedAddrs((current) =>
            current.includes(key) ? current.filter((value) => value !== key) : [...current, key],
        );
    };

    const toggleSelectAll = () => {
        if (allImportableSelected) {
            setSelectedAddrs([]);
        } else {
            setSelectedAddrs(importableResults.map((c) => c.addr.toLowerCase()));
        }
    };

    const importSelected = () => {
        const chosen = sentRecipients.filter((c) => selectedAddrs.includes(c.addr.toLowerCase()));
        if (chosen.length === 0) return;
        const nextSaved = [...saved];
        let added = 0;
        for (const row of chosen) {
            const key = row.addr.toLowerCase();
            if (nextSaved.some((entry) => entry.addr.toLowerCase() === key)) continue;
            nextSaved.push({ name: row.name !== row.addr ? row.name : undefined, addr: row.addr });
            added += 1;
        }
        persistSavedContacts(nextSaved);
        setSaved(nextSaved);
        setImportOpen(false);
        setSelectedAddrs([]);
        setImportQuery('');
        setNotice(
            added === 1 ? 'Imported 1 contact into the address book.' : `Imported ${added} contacts into the address book.`,
        );
    };

    const ImportCheckbox = ({ row }: { row: ContactRow }) => {
        const alreadySaved = savedKeys.has(row.addr.toLowerCase());
        const checked = alreadySaved || selectedAddrs.includes(row.addr.toLowerCase());
        return (
            <input
                type="checkbox"
                data-testid={`origami-contacts:import-check:${row.addr}`}
                aria-label={`Select ${row.addr}`}
                checked={checked}
                disabled={alreadySaved}
                onChange={() => toggleSelected(row.addr)}
                onClick={(event) => event.stopPropagation()}
                style={{ accentColor: 'var(--primary)', width: 16, height: 16, flexShrink: 0 }}
            />
        );
    };

    return (
        <div
            className="p-4 flex flex-column gap-2 h-full"
            style={{ flexWrap: 'nowrap', overflow: 'hidden' }}
            data-testid="origami-contacts-panel"
        >
            <div className="flex items-center gap-2" style={{ flexShrink: 0 }}>
                <h2 className="text-lg text-bold m-0 flex-1">{importOpen ? 'Import from sent' : 'Contacts'}</h2>
                {importOpen && (
                    <button
                        type="button"
                        aria-label="Back to contacts"
                        data-testid="origami-contacts:import-back"
                        className="interactive-pseudo px-2 rounded"
                        onClick={closeImport}
                    >
                        ←
                    </button>
                )}
                <button
                    type="button"
                    aria-label="Close contacts"
                    className="interactive-pseudo px-2 rounded"
                    onClick={() => toggleDrawerApp({ app: DRAWER_NATIVE_APPS.CONTACTS })()}
                >
                    ×
                </button>
            </div>

            {!importOpen ? (
                <>
                    <p className="color-weak text-sm m-0" style={{ flexShrink: 0 }}>
                        Contacts saved in your local Origami address book.
                    </p>
                    <input
                        className="field-box w-full"
                        style={{
                            flexShrink: 0,
                            background: 'var(--background-norm)',
                            border: '1px solid var(--border-norm)',
                            color: 'var(--text-norm)',
                            borderRadius: 6,
                            padding: '6px 8px',
                        }}
                        placeholder="Search contacts"
                        value={query}
                        onChange={(e) => setQuery(e.target.value)}
                    />
                    <button
                        type="button"
                        data-testid="origami-contacts:import-sent"
                        className="interactive-pseudo w-full flex items-center justify-center gap-2 p-2 rounded text-sm"
                        style={{
                            flexShrink: 0,
                            border: '1px solid var(--border-weak)',
                            background: 'var(--background-norm)',
                            color: 'var(--text-norm)',
                            cursor: 'pointer',
                        }}
                        onClick={openImport}
                    >
                        <span aria-hidden="true">⌕</span>
                        <span>Import from sent emails</span>
                    </button>
                    {notice && (
                        <p
                            className="text-xs m-0"
                            data-testid="origami-contacts:import-notice"
                            style={{ flexShrink: 0, color: 'var(--primary)' }}
                        >
                            {notice}
                        </p>
                    )}
                    {loading && (
                        <p className="color-weak text-sm m-0" style={{ flexShrink: 0 }}>
                            Loading contacts…
                        </p>
                    )}
                    {error && (
                        <p className="color-danger text-sm m-0" style={{ flexShrink: 0 }}>
                            {error}
                        </p>
                    )}
                    {!loading && !error && contacts.length === 0 && (
                        <p className="color-weak text-sm m-0" style={{ flexShrink: 0 }}>
                            No contacts saved yet. Use Import from sent emails to add some.
                        </p>
                    )}
                    <div
                        className="flex flex-column gap-1"
                        style={{
                            flex: '1 1 0',
                            flexWrap: 'nowrap',
                            minHeight: 0,
                            overflowY: 'auto',
                            overflowX: 'hidden',
                        }}
                    >
                        {filtered.map((c) => (
                            <button
                                key={c.addr}
                                type="button"
                                data-testid={`origami-contacts:contact:${c.addr}`}
                                className="flex flex-column text-left p-2 rounded interactive-pseudo"
                                style={{
                                    flexShrink: 0,
                                    width: '100%',
                                    minWidth: 0,
                                    boxSizing: 'border-box',
                                    flexWrap: 'nowrap',
                                }}
                                onClick={() => onCompose?.([{ Name: c.name, Address: c.addr }], [])}
                            >
                                <span
                                    className="text-bold flex items-center gap-1"
                                    style={{ maxWidth: '100%', overflow: 'hidden', textOverflow: 'ellipsis' }}
                                >
                                    {c.saved && (
                                        <span aria-label="In address book" title="In address book">
                                            ✓
                                        </span>
                                    )}
                                    <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                                        {c.name}
                                    </span>
                                </span>
                                <span
                                    className="color-weak text-sm"
                                    style={{ maxWidth: '100%', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
                                >
                                    {c.addr}
                                </span>
                                <span
                                    className="color-weak text-sm"
                                    style={{ maxWidth: '100%', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
                                >
                                    {c.total} messages{c.sent ? ` · ${c.sent} sent` : ''}
                                    {c.seen ? ` · last ${fmtDate(c.seen)}` : ''}
                                </span>
                            </button>
                        ))}
                    </div>
                </>
            ) : (
                <>
                    <p className="color-weak text-sm m-0" style={{ flexShrink: 0 }}>
                        Search recipients from emails you have sent, then select addresses to add to your address
                        book.
                    </p>
                    <input
                        className="field-box w-full"
                        data-testid="origami-contacts:import-search"
                        style={{
                            flexShrink: 0,
                            background: 'var(--background-norm)',
                            border: '1px solid var(--border-norm)',
                            color: 'var(--text-norm)',
                            borderRadius: 6,
                            padding: '6px 8px',
                        }}
                        placeholder="Search sent emails or email addresses"
                        value={importQuery}
                        onChange={(e) => setImportQuery(e.target.value)}
                    />
                    {loading && (
                        <p className="color-weak text-sm m-0" style={{ flexShrink: 0 }}>
                            Loading sent recipients…
                        </p>
                    )}
                    {!loading && sentRecipients.length === 0 && (
                        <p className="color-weak text-sm m-0" style={{ flexShrink: 0 }}>
                            No sent email recipients found.
                        </p>
                    )}
                    {!loading && sentRecipients.length > 0 && (
                        <>
                            <div className="flex items-center justify-between gap-2" style={{ flexShrink: 0 }}>
                                <label className="flex items-center gap-2 text-sm color-weak">
                                    <input
                                        type="checkbox"
                                        data-testid="origami-contacts:import-select-all"
                                        checked={allImportableSelected}
                                        disabled={importableResults.length === 0}
                                        onChange={toggleSelectAll}
                                        style={{ accentColor: 'var(--primary)', width: 16, height: 16 }}
                                    />
                                    <span>
                                        Select all ({importableResults.length} new)
                                    </span>
                                </label>
                                <span className="color-weak text-xs">
                                    {selectedAddrs.length} selected
                                </span>
                            </div>
                            <div
                                className="flex flex-column gap-1"
                                style={{
                                    flex: '1 1 0',
                                    flexWrap: 'nowrap',
                                    minHeight: 0,
                                    overflowY: 'auto',
                                    overflowX: 'hidden',
                                }}
                                data-testid="origami-contacts:import-results"
                            >
                                {importResults.length === 0 && (
                                    <p className="color-weak text-sm m-0">No matching sent recipients.</p>
                                )}
                                {importResults.map((c) => {
                                    const alreadySaved = savedKeys.has(c.addr.toLowerCase());
                                    return (
                                        <label
                                            key={c.addr}
                                            className="flex items-center gap-2 p-2 rounded interactive-pseudo"
                                            data-testid={`origami-contacts:import-row:${c.addr}`}
                                            style={{
                                                flexShrink: 0,
                                                boxSizing: 'border-box',
                                                flexWrap: 'nowrap',
                                                border: '1px solid var(--border-weak)',
                                                background: 'var(--background-norm)',
                                                cursor: alreadySaved ? 'default' : 'pointer',
                                            }}
                                        >
                                            <ImportCheckbox row={c} />
                                            <span className="flex flex-column overflow-hidden flex-1">
                                                <span className="text-bold text-ellipsis">{c.name}</span>
                                                <span className="color-weak text-sm text-ellipsis">{c.addr}</span>
                                            </span>
                                            <span className="color-weak text-xs text-right shrink-0">
                                                {alreadySaved ? (
                                                    <span>Saved</span>
                                                ) : (
                                                    <>
                                                        {c.sent} sent
                                                        {c.seen ? (
                                                            <span className="block">last {fmtDate(c.seen)}</span>
                                                        ) : null}
                                                    </>
                                                )}
                                            </span>
                                        </label>
                                    );
                                })}
                            </div>
                            <div className="flex items-center gap-2" style={{ flexShrink: 0 }}>
                                <button
                                    type="button"
                                    className="interactive-pseudo px-3 py-2 rounded text-sm flex-1"
                                    onClick={closeImport}
                                >
                                    Cancel
                                </button>
                                <button
                                    type="button"
                                    data-testid="origami-contacts:import-confirm"
                                    className="px-3 py-2 rounded text-sm text-bold flex-1"
                                    disabled={selectedAddrs.length === 0}
                                    onClick={importSelected}
                                    style={{
                                        background: selectedAddrs.length ? 'var(--primary)' : 'var(--background-weak)',
                                        color: selectedAddrs.length
                                            ? 'var(--primary-contrast)'
                                            : 'var(--text-disabled)',
                                        border: '1px solid var(--border-weak)',
                                        cursor: selectedAddrs.length ? 'pointer' : 'default',
                                    }}
                                >
                                    Import selected ({selectedAddrs.length})
                                </button>
                            </div>
                        </>
                    )}
                </>
            )}
        </div>
    );
};

export default OrigamiContactsPanel;
