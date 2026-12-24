import { useEffect, useMemo, useRef, useState } from 'react';

import { conversationCountsThunk } from '@proton/mail/store/counts/conversationCountsSlice';
import { messageCountsThunk } from '@proton/mail/store/counts/messageCountsSlice';
import useDrawer from '@proton/components/hooks/drawer/useDrawer';
import { CacheType } from '@proton/redux-utilities/interface';
import { APPS } from '@proton/shared/lib/constants';
import { getInitials } from '@proton/shared/lib/helpers/string';

import {
    getIdentityImage,
    getOrigamiAccountFilter,
    getOrigamiDateRange,
    origamiInvoke,
    origamiRangeBounds,
    setOrigamiAccountFilter,
    setOrigamiDateFilter,
} from '../adapter';
import { getAccountAccentColor, ORIGAMI_ACCOUNTS_CHANGED_EVENT } from '../accountsManager';
import { reset } from '../../store/elements/elementsActions';
import { selectLabelID } from '../../store/elements/elementsSelectors';
import { useMailDispatch, useMailSelector } from '../../store/hooks';

interface Account {
    id: string;
    dbId: string;
    name: string;
    email: string;
}

const dateKey = (date: Date) =>
    `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;

const dateFromKey = (key: string) => {
    const [year, month, day] = key.split('-').map(Number);
    return new Date(year || 1970, (month || 1) - 1, day || 1);
};

const Identity = ({ scope, label, all = false }: { scope: string; label: string; all?: boolean }) => {
    const image = getIdentityImage(scope);
    if (image) {
        return (
            <img
                src={image}
                alt=""
                className="rounded shrink-0"
                style={{ width: 32, height: 32, objectFit: 'cover' }}
            />
        );
    }
    const accent = all ? 'var(--primary)' : getAccountAccentColor(scope);
    return (
        <span
            aria-hidden="true"
            className="flex items-center justify-center rounded shrink-0 text-sm"
            style={{
                width: 32,
                height: 32,
                fontWeight: 600,
                backgroundColor: `color-mix(in srgb, ${accent} 20%, var(--background-norm))`,
                color: 'var(--text-norm)',
                border: `1px solid color-mix(in srgb, ${accent} 45%, transparent)`,
            }}
        >
            {all ? 'A' : getInitials(label || '?')}
        </span>
    );
};

/** Lift replacement for the Proton Calendar drawer: local month view plus
 *  per-account received-email cards for the selected day or dragged range.
 *  Clicking a card toggles a date/account filter on the mail list. */
const OrigamiCalendarPanel = () => {
    const { toggleDrawerApp } = useDrawer();
    const dispatch = useMailDispatch();
    const currentLabelID = useMailSelector(selectLabelID);
    const today = new Date();
    const initialRange = getOrigamiDateRange();
    const initialDayKey = initialRange?.startKey ?? dateKey(today);
    const initialDate = dateFromKey(initialDayKey);
    const [range, setRange] = useState<{ startKey: string; endKey: string }>(() => ({
        startKey: initialRange?.startKey ?? initialDayKey,
        endKey: initialRange?.endKey ?? initialDayKey,
    }));
    const rangeRef = useRef(range);
    const dragAnchorRef = useRef<string | null>(null);
    const dragMovedRef = useRef(false);
    const [dragging, setDragging] = useState(false);
    const [cursor, setCursor] = useState(() => new Date(initialDate.getFullYear(), initialDate.getMonth(), 1));
    const [accounts, setAccounts] = useState<Account[]>([]);
    const [counts, setCounts] = useState<Record<string, number>>({});
    const [refreshTick, setRefreshTick] = useState(0);
    const [activeCard, setActiveCard] = useState<'all' | string | null>(() => {
        if (!initialRange) return null;
        return getOrigamiAccountFilter() || 'all';
    });
    const previousAccountFilter = useRef<string | null>(initialRange ? null : getOrigamiAccountFilter());

    const updateRange = (startKey: string, endKey: string) => {
        let first = startKey;
        let last = endKey;
        if (last < first) [first, last] = [last, first];
        const next = { startKey: first, endKey: last };
        rangeRef.current = next;
        setRange(next);
    };

    useEffect(() => {
        const onAccountsChanged = () => setRefreshTick((value) => value + 1);
        window.addEventListener(ORIGAMI_ACCOUNTS_CHANGED_EVENT, onAccountsChanged);
        return () => window.removeEventListener(ORIGAMI_ACCOUNTS_CHANGED_EVENT, onAccountsChanged);
    }, []);

    useEffect(() => {
        let alive = true;
        const { begin, end } = origamiRangeBounds(range.startKey, range.endKey);
        Promise.all([
            origamiInvoke('list_accounts').catch(() => []),
            origamiInvoke('mail_date_counts', { begin, end }).catch(() => []),
        ]).then(([accountRows, countRows]) => {
            if (!alive) return;
            if (Array.isArray(accountRows)) setAccounts(accountRows);
            const next: Record<string, number> = {};
            if (Array.isArray(countRows)) {
                for (const row of countRows) {
                    if (row && typeof row.accountDbId === 'string') {
                        next[row.accountDbId] = Number(row.count) || 0;
                    }
                }
            }
            setCounts(next);
        });
        return () => {
            alive = false;
        };
    }, [range.startKey, range.endKey, refreshTick]);

    const refreshMailList = () => {
        dispatch(reset({ params: { labelID: currentLabelID } }));
        void dispatch(conversationCountsThunk({ cache: CacheType.None }));
        void dispatch(messageCountsThunk({ cache: CacheType.None }));
    };

    const applyDateFilter = (nextRange = rangeRef.current) => {
        setOrigamiDateFilter(nextRange.startKey, nextRange.endKey);
        refreshMailList();
    };

    const clearCardFilter = () => {
        setActiveCard(null);
        setOrigamiDateFilter(null);
        setOrigamiAccountFilter(previousAccountFilter.current ?? null);
        refreshMailList();
    };

    const toggleCard = (key: 'all' | string) => {
        if (activeCard === key) {
            clearCardFilter();
            return;
        }
        if (activeCard === null) {
            previousAccountFilter.current = getOrigamiAccountFilter();
        }
        setActiveCard(key);
        setOrigamiDateFilter(rangeRef.current.startKey, rangeRef.current.endKey);
        setOrigamiAccountFilter(key === 'all' ? null : key);
        refreshMailList();
    };

    const { weeks, label } = useMemo(() => {
        const year = cursor.getFullYear();
        const month = cursor.getMonth();
        const first = new Date(year, month, 1);
        const startDay = (first.getDay() + 6) % 7; // Monday-first
        const daysInMonth = new Date(year, month + 1, 0).getDate();
        const cells: (number | null)[] = [
            ...Array.from({ length: startDay }, () => null),
            ...Array.from({ length: daysInMonth }, (_, i) => i + 1),
        ];
        while (cells.length % 7 !== 0) cells.push(null);
        const weeks: (number | null)[][] = [];
        for (let i = 0; i < cells.length; i += 7) weeks.push(cells.slice(i, i + 7));
        const label = first.toLocaleDateString(undefined, { month: 'long', year: 'numeric' });
        return { weeks, label };
    }, [cursor]);

    const keyForDay = (day: number) => dateKey(new Date(cursor.getFullYear(), cursor.getMonth(), day));

    const isToday = (day: number) =>
        day === today.getDate() && cursor.getFullYear() === today.getFullYear() && cursor.getMonth() === today.getMonth();

    const isInRange = (day: number) => {
        const key = keyForDay(day);
        return key >= range.startKey && key <= range.endKey;
    };

    const isEndpoint = (day: number) => {
        const key = keyForDay(day);
        return key === range.startKey || key === range.endKey;
    };

    const selectDay = (day: number) => {
        const key = keyForDay(day);
        updateRange(key, key);
        if (activeCard !== null) {
            applyDateFilter({ startKey: key, endKey: key });
        }
    };

    const goToday = () => {
        const key = dateKey(today);
        setCursor(new Date(today.getFullYear(), today.getMonth(), 1));
        updateRange(key, key);
        if (activeCard !== null) {
            applyDateFilter({ startKey: key, endKey: key });
        }
    };

    const move = (delta: number) => {
        const next = new Date(cursor.getFullYear(), cursor.getMonth() + delta, 1);
        const key = dateKey(next);
        setCursor(next);
        updateRange(key, key);
        if (activeCard !== null) {
            applyDateFilter({ startKey: key, endKey: key });
        }
    };

    const handleDayPointerDown = (day: number, event: React.PointerEvent<HTMLButtonElement>) => {
        if (event.button !== 0) return;
        const key = keyForDay(day);
        dragAnchorRef.current = key;
        dragMovedRef.current = false;
        setDragging(true);
        updateRange(key, key);
    };

    const handleDayPointerEnter = (day: number) => {
        const anchor = dragAnchorRef.current;
        if (!anchor) return;
        const key = keyForDay(day);
        if (key !== anchor) dragMovedRef.current = true;
        updateRange(anchor, key);
    };

    const handleDayClick = (day: number) => {
        if (dragMovedRef.current) {
            dragMovedRef.current = false;
            return;
        }
        selectDay(day);
    };

    useEffect(() => {
        const finishDrag = () => {
            if (dragAnchorRef.current === null) return;
            dragAnchorRef.current = null;
            setDragging(false);
            if (dragMovedRef.current && activeCard !== null) {
                applyDateFilter(rangeRef.current);
            }
        };
        window.addEventListener('pointerup', finishDrag);
        window.addEventListener('pointercancel', finishDrag);
        return () => {
            window.removeEventListener('pointerup', finishDrag);
            window.removeEventListener('pointercancel', finishDrag);
        };
        // eslint-disable-next-line react-hooks/exhaustive-deps -- applyDateFilter reads refs
    }, [activeCard, currentLabelID]);

    const gridStyle: React.CSSProperties = {
        display: 'grid',
        gridTemplateColumns: 'repeat(7, 1fr)',
        gap: 4,
        textAlign: 'center',
        userSelect: 'none',
        touchAction: 'none',
        cursor: dragging ? 'crosshair' : undefined,
    };

    const totalCount = accounts.reduce((sum, account) => sum + (counts[account.dbId] ?? 0), 0);
    const isRange = range.startKey !== range.endKey;
    const formatDay = (key: string) =>
        dateFromKey(key).toLocaleDateString(undefined, {
            weekday: 'short',
            day: 'numeric',
            month: 'short',
            year: 'numeric',
        });
    const selectedLabel = isRange
        ? `${dateFromKey(range.startKey).toLocaleDateString(undefined, {
              day: 'numeric',
              month: 'short',
          })} – ${formatDay(range.endKey)}`
        : formatDay(range.startKey);

    const cardStyle = (active: boolean): React.CSSProperties => ({
        display: 'flex',
        alignItems: 'center',
        gap: 10,
        width: '100%',
        textAlign: 'left',
        padding: '10px 12px',
        borderRadius: 'var(--border-radius-md, 8px)',
        border: `1px solid ${active ? 'var(--primary)' : 'var(--border-weak)'}`,
        background: active
            ? 'color-mix(in srgb, var(--primary) 12%, var(--background-norm))'
            : 'var(--background-norm)',
        color: 'var(--text-norm)',
        cursor: 'pointer',
    });

    return (
        <div
            className="p-4 flex flex-column flex-nowrap gap-2 h-full"
            data-testid="origami-calendar-panel"
            style={{ overflowY: 'auto', overflowX: 'hidden', minWidth: 0 }}
        >
            <div className="flex items-center gap-2">
                <h2 className="text-lg text-bold m-0 flex-1">{label}</h2>
                <button
                    type="button"
                    data-testid="origami-calendar:today"
                    className="interactive-pseudo px-2 rounded text-sm"
                    onClick={goToday}
                    title="Go to today"
                >
                    Today
                </button>
                <button
                    type="button"
                    className="interactive-pseudo px-2 rounded"
                    onClick={() => move(-1)}
                    aria-label="Previous month"
                >
                    ‹
                </button>
                <button
                    type="button"
                    className="interactive-pseudo px-2 rounded"
                    onClick={() => move(1)}
                    aria-label="Next month"
                >
                    ›
                </button>
                <button
                    type="button"
                    aria-label="Close calendar"
                    className="interactive-pseudo px-2 rounded"
                    onClick={() => toggleDrawerApp({ app: APPS.PROTONCALENDAR })()}
                >
                    ×
                </button>
            </div>
            <div style={gridStyle} className="color-weak text-sm">
                {['Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa', 'Su'].map((d) => (
                    <div key={d}>{d}</div>
                ))}
            </div>
            <div style={gridStyle}>
                {weeks.flat().map((day, i) => {
                    if (day === null) return <div key={i} />;
                    const inRange = isInRange(day);
                    const endpoint = inRange && isEndpoint(day);
                    const todayCell = isToday(day);
                    return (
                        <button
                            key={i}
                            type="button"
                            data-testid={`origami-calendar:day:${keyForDay(day)}`}
                            data-in-range={inRange ? 'true' : 'false'}
                            aria-label={new Date(cursor.getFullYear(), cursor.getMonth(), day).toDateString()}
                            aria-pressed={inRange}
                            onPointerDown={(event) => handleDayPointerDown(day, event)}
                            onPointerEnter={() => handleDayPointerEnter(day)}
                            onClick={() => handleDayClick(day)}
                            style={{
                                padding: '6px 0',
                                borderRadius: 6,
                                border: `1px solid ${
                                    endpoint
                                        ? 'var(--primary)'
                                        : inRange
                                          ? 'color-mix(in srgb, var(--primary) 35%, transparent)'
                                          : todayCell
                                            ? 'color-mix(in srgb, var(--primary) 45%, transparent)'
                                            : 'transparent'
                                }`,
                                background: endpoint
                                    ? 'var(--primary)'
                                    : inRange
                                      ? 'color-mix(in srgb, var(--primary) 18%, transparent)'
                                      : todayCell
                                        ? 'color-mix(in srgb, var(--primary) 10%, transparent)'
                                        : 'transparent',
                                color: endpoint ? 'var(--primary-contrast)' : 'var(--text-norm)',
                                fontWeight: endpoint || todayCell ? 700 : 400,
                                cursor: 'pointer',
                            }}
                        >
                            {day}
                        </button>
                    );
                })}
            </div>

            <div className="flex items-center justify-space-between mt-2">
                <span className="text-bold text-sm">Emails received</span>
                <span className="color-weak text-xs">{selectedLabel}</span>
            </div>

            <div className="flex flex-column gap-2">
                <button
                    type="button"
                    data-testid="origami-calendar:card:all"
                    aria-pressed={activeCard === 'all'}
                    onClick={() => toggleCard('all')}
                    style={cardStyle(activeCard === 'all')}
                >
                    <Identity scope="all" label="All Account" all />
                    <span className="flex-1 overflow-hidden">
                        <span className="text-bold text-ellipsis block">All Account</span>
                        <span className="color-weak text-xs text-ellipsis block">All email accounts</span>
                    </span>
                    <span className="text-right shrink-0">
                        <span
                            className="text-bold block"
                            data-testid="origami-calendar:count:all"
                            style={{ fontSize: 18, lineHeight: 1.1 }}
                        >
                            {totalCount}
                        </span>
                        <span className="color-weak text-xs">{totalCount === 1 ? 'email' : 'emails'}</span>
                    </span>
                </button>

                {accounts.map((account) => {
                    const count = counts[account.dbId] ?? 0;
                    const active = activeCard === account.dbId;
                    return (
                        <button
                            key={account.id}
                            type="button"
                            data-testid={`origami-calendar:card:${account.email}`}
                            aria-pressed={active}
                            onClick={() => toggleCard(account.dbId)}
                            style={cardStyle(active)}
                        >
                            <Identity scope={account.dbId} label={account.name || account.email} />
                            <span className="flex-1 overflow-hidden">
                                <span className="text-bold text-ellipsis block">{account.name || account.email}</span>
                                <span className="color-weak text-xs text-ellipsis block">{account.email}</span>
                            </span>
                            <span className="text-right shrink-0">
                                <span
                                    className="text-bold block"
                                    data-testid={`origami-calendar:count:${account.email}`}
                                    style={{ fontSize: 18, lineHeight: 1.1 }}
                                >
                                    {count}
                                </span>
                                <span className="color-weak text-xs">{count === 1 ? 'email' : 'emails'}</span>
                            </span>
                        </button>
                    );
                })}
            </div>
            {activeCard !== null && (
                <p className="color-weak text-xs m-0">
                    Filtering the mail list by this {isRange ? 'date range' : 'date'}. Click the active card again to
                    clear.
                </p>
            )}
        </div>
    );
};

export default OrigamiCalendarPanel;
