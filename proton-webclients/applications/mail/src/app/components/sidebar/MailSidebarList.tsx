import type { ReactNode } from 'react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { c } from 'ttag';

import { useUser } from '@proton/account/user/hooks';
import { usePopperAnchor } from '@proton/atoms/Popper/usePopperAnchor';
import Dropdown from '@proton/components/components/dropdown/Dropdown';
import { DropdownSizeUnit } from '@proton/components/components/dropdown/utils';
import SidebarList from '@proton/components/components/sidebar/SidebarList';
import SimpleSidebarListItemHeader from '@proton/components/components/sidebar/SimpleSidebarListItemHeader';
import useLocalState from '@proton/components/hooks/useLocalState';
import { IcCheckmark } from '@proton/icons/icons/IcCheckmark';
import { IcCogWheel } from '@proton/icons/icons/IcCogWheel';
import { IcPlus } from '@proton/icons/icons/IcPlus';
import type { HotkeyTuple } from '@proton/hooks/useHotkeys';
import { useHotkeys } from '@proton/hooks/useHotkeys';
import { useFolders, useLabels, useSystemFolders } from '@proton/mail/store/labels/hooks';
import { useMailSettings } from '@proton/mail/store/mailSettings/hooks';
import { MAILBOX_LABEL_IDS } from '@proton/shared/lib/constants';
import { hasBit } from '@proton/shared/lib/helpers/bitset';
import { SOURCE_EVENT } from '@proton/shared/lib/helpers/collapsibleSidebar';
import { scrollIntoView } from '@proton/shared/lib/helpers/dom';
import { buildTreeview } from '@proton/shared/lib/helpers/folder';
import { getInitials } from '@proton/shared/lib/helpers/string';
import { getItem, setItem } from '@proton/shared/lib/helpers/storage';
import type { Folder, FolderWithSubFolders } from '@proton/shared/lib/interfaces/Folder';
import { LABEL_IDS_TO_HUMAN } from '@proton/shared/lib/mail/constants';
import { SHOW_MOVED } from '@proton/shared/lib/mail/mailSettings';
import isTruthy from '@proton/utils/isTruthy';

import { APPLY_LOCATION_TYPES } from '../../hooks/actions/applyLocation/interface';
import { useApplyLocation } from '../../hooks/actions/applyLocation/useApplyLocation';
import { useApplyLabelsToAll } from '../../hooks/actions/label/useApplyLabelsToAll';
import { MoveAllType, useMoveAllToFolder } from '../../hooks/actions/move/useMoveAllToFolder';
import { useMailboxCounter } from '../../hooks/mailboxCounter/useMailboxCounter';
import { LabelActionsContextProvider } from './EditLabelContext';
import { MailSidebarCollapsedButton } from './MailSidebarCollapsedButton';
import { MailSidebarCustomView } from './MailSidebarCustomView';
import MailSidebarListActions from './MailSidebarListActions';
import MailSidebarSystemFolders from './MailSidebarSystemFolders';
import SidebarFolders from './SidebarFolders';
import SidebarLabels from './SidebarLabels';
import { conversationCountsThunk } from '@proton/mail/store/counts/conversationCountsSlice';
import { messageCountsThunk } from '@proton/mail/store/counts/messageCountsSlice';
import { CacheType } from '@proton/redux-utilities/interface';

import {
    getIdentityImage,
    getOrigamiAccountFilter,
    origamiInvoke,
    setOrigamiAccountFilter,
} from '../../origami/adapter';
import {
    getAccountAccentColor,
    openOrigamiAccountsManager,
    ORIGAMI_ACCOUNTS_CHANGED_EVENT,
} from '../../origami/accountsManager';
import { reset } from '../../store/elements/elementsActions';
import { selectLabelID } from '../../store/elements/elementsSelectors';
import { useMailDispatch, useMailSelector } from '../../store/hooks';

interface Props {
    postItems: ReactNode;
    collapsed?: boolean;
    onClickExpandNav?: (sourceEvent: SOURCE_EVENT) => void;
}

const formatFolderID = (folderID: string): string => `folder_expanded_state_${folderID}`;

const MailSidebarList = ({ postItems, collapsed = false, onClickExpandNav }: Props) => {
    const [user] = useUser();
    const [mailSettings] = useMailSettings();
    const [systemFolders] = useSystemFolders();
    const [labels] = useLabels();
    const [folders, loadingFolders] = useFolders();
    const [displayMoreItems, toggleDisplayMoreItems] = useLocalState(false, `${user.ID || 'item'}-display-more-items`);
    const sidebarRef = useRef<HTMLDivElement>(null);
    const [focusedItem, setFocusedItem] = useState<string | null>(null);
    const dispatch = useMailDispatch();
    const currentLabelID = useMailSelector(selectLabelID);
    const [accounts, setAccounts] = useState<{ id: string; dbId: string; name: string; email: string }[]>([]);
    const [, setAccountsVersion] = useState(0);
    const {
        anchorRef: accountAnchorRef,
        isOpen: accountMenuOpen,
        toggle: toggleAccountMenu,
        close: closeAccountMenu,
    } = usePopperAnchor<HTMLButtonElement>();
    const [accountFilter, setAccountFilter] = useState('');
    useEffect(() => {
        let alive = true;
        const loadAccounts = () => {
            if (alive) setAccountFilter(getOrigamiAccountFilter() ?? '');
            origamiInvoke('list_accounts')
                .then((rows: any) => {
                    if (alive && Array.isArray(rows)) {
                        setAccounts(rows);
                        setAccountsVersion((v) => v + 1);
                    }
                })
                .catch(() => {});
        };
        loadAccounts();
        const onChanged = () => loadAccounts();
        window.addEventListener(ORIGAMI_ACCOUNTS_CHANGED_EVENT, onChanged);
        return () => {
            alive = false;
            window.removeEventListener(ORIGAMI_ACCOUNTS_CHANGED_EVENT, onChanged);
        };
    }, []);
    const handleAccountFilter = (dbId: string) => {
        setAccountFilter(dbId);
        setOrigamiAccountFilter(dbId || null);
        dispatch(reset({ params: { labelID: currentLabelID } }));
        void dispatch(conversationCountsThunk({ cache: CacheType.None }));
        void dispatch(messageCountsThunk({ cache: CacheType.None }));
    };
    const chooseAccount = (dbId: string) => {
        handleAccountFilter(dbId);
        closeAccountMenu();
    };
    const openAccountManager = (add: boolean) => {
        closeAccountMenu();
        openOrigamiAccountsManager({ add });
    };
    const selectedAccount = accounts.find((a) => a.dbId === accountFilter);
    const identityScope = accountFilter || 'all';
    const identityImg = getIdentityImage(identityScope);
    const triggerInitial = selectedAccount
        ? getInitials(selectedAccount.name || selectedAccount.email)
        : 'A';
    // Live refresh: the adapter's events endpoint stays empty, so poll
    // folder totals and reset the list element when they change (new
    // mail synced into the local store by the core engine).
    const labelIDRef = useRef(currentLabelID);
    labelIDRef.current = currentLabelID;
    const fingerprintRef = useRef<string | null>(null);
    useEffect(() => {
        let alive = true;
        const tick = async () => {
            try {
                const folders: any[] = await origamiInvoke('list_folders', { accountDbId: null });
                if (!alive || !Array.isArray(folders)) return;
                const fp = folders.map((f) => `${f.id}:${f.total ?? 0}:${f.unread ?? 0}`).join('|');
                if (fingerprintRef.current === null) {
                    fingerprintRef.current = fp;
                    return;
                }
                if (fp !== fingerprintRef.current) {
                    fingerprintRef.current = fp;
                    dispatch(reset({ params: { labelID: labelIDRef.current } }));
                    void dispatch(conversationCountsThunk({ cache: CacheType.None }));
                    void dispatch(messageCountsThunk({ cache: CacheType.None }));
                }
            } catch {
                // sidecar unavailable (fixture mode); retry next tick
            }
        };
        void tick();
        const timer = setInterval(tick, 30000);
        return () => {
            alive = false;
            clearInterval(timer);
        };
    }, [dispatch]);
    const [foldersUI, setFoldersUI] = useState<Folder[]>([]);
    const foldersTreeview = useMemo(() => buildTreeview(foldersUI), [foldersUI]);
    const { applyLabelsToAll, applyLabelsToAllModal } = useApplyLabelsToAll();
    const { applyLocation } = useApplyLocation();
    const { moveAllToFolder, selectAllMoveModal } = useMoveAllToFolder();
    const { getLocationCount } = useMailboxCounter();

    const numFolders = folders?.length || 0;
    const numLabels = labels?.length || 0;
    // Use user.ID or item because in the tests user ID is undefined
    // Origami lift: default expanded (folders/labels arrive async here,
    // so the upstream first-render default stuck at collapsed), under
    // fresh storage keys so existing profiles pick the new default up.
    const [displayFolders, toggleFolders] = useLocalState(true, `${user.ID || 'item'}-display-folders-v2`);
    const [displayLabels, toggleLabels] = useLocalState(true, `${user.ID || 'item'}-display-labels-v2`);

    useEffect(() => {
        if (folders) {
            setFoldersUI(
                folders
                    .filter((folder: any) => !accountFilter || folder.AccountID === accountFilter)
                    .map((folder) => ({
                        ...folder,
                        Expanded: getItem(formatFolderID(folder.ID)) === 'false' ? 0 : 1,
                    }))
            );
        }
    }, [folders, accountFilter]);

    const handleToggleFolder = useCallback(
        (folder: Folder, expanded: boolean) => {
            // Update view
            setFoldersUI(
                foldersUI.map((folderItem: Folder) => {
                    if (folderItem.ID === folder.ID) {
                        return {
                            ...folderItem,
                            Expanded: expanded ? 1 : 0,
                        };
                    }
                    return folderItem;
                })
            );

            // Save expanded state locally
            setItem(formatFolderID(folder.ID), `${expanded}`);
        },
        [foldersUI]
    );

    const treeviewReducer = (acc: string[], folder: FolderWithSubFolders) => {
        acc.push(folder.ID);

        if (folder.Expanded) {
            folder.subfolders?.forEach((folder) => treeviewReducer(acc, folder));
        }

        return acc;
    };

    const reduceFolderTreeview = useMemo(
        () => foldersTreeview.reduce((acc: string[], folder: FolderWithSubFolders) => treeviewReducer(acc, folder), []),
        // eslint-disable-next-line react-hooks/exhaustive-deps -- autofix-eslint-1942A8
        [foldersTreeview]
    );

    const updateFocusItem = useCallback((item: string) => {
        setFocusedItem(item);
        const element = sidebarRef?.current?.querySelector(`[data-shortcut-target~="${item}"]`) as HTMLElement;
        // If the active element is already contained inside the item, don't re-focus the parent. This can happen when there's a button
        // inside the item which we want to take focus instead of the parent.
        if (element?.contains(document.activeElement) || document.activeElement === element) {
            return;
        }
        element?.focus();
        scrollIntoView(element, { block: 'nearest' });
    }, []);

    const showScheduled = getLocationCount(MAILBOX_LABEL_IDS.SCHEDULED).Total > 0;
    const showSnoozed = getLocationCount(MAILBOX_LABEL_IDS.SNOOZED).Total > 0;
    const visibleSystemFolders = systemFolders?.filter((systemFolder) => {
        if (systemFolder.ID === MAILBOX_LABEL_IDS.OUTBOX) {
            return false;
        }
        if (systemFolder.ID === MAILBOX_LABEL_IDS.ALL_SENT) {
            return hasBit(mailSettings.ShowMoved, SHOW_MOVED.SENT);
        }
        if (systemFolder.ID === MAILBOX_LABEL_IDS.SENT) {
            return !hasBit(mailSettings.ShowMoved, SHOW_MOVED.SENT);
        }
        if (systemFolder.ID === MAILBOX_LABEL_IDS.ALL_DRAFTS) {
            return hasBit(mailSettings.ShowMoved, SHOW_MOVED.DRAFTS);
        }
        if (systemFolder.ID === MAILBOX_LABEL_IDS.DRAFTS) {
            return !hasBit(mailSettings.ShowMoved, SHOW_MOVED.DRAFTS);
        }
        if (systemFolder.ID === MAILBOX_LABEL_IDS.SCHEDULED) {
            return showScheduled;
        }
        if (systemFolder.ID === MAILBOX_LABEL_IDS.SNOOZED) {
            return showSnoozed;
        }
        return true;
    });

    const sidebarListItems = useMemo(() => {
        const foldersArray = folders?.length ? reduceFolderTreeview : ['add-folder'];
        const labelsArray = labels?.length ? labels.map((f) => f.ID) : ['add-label'];
        const topSystemFolders: string[] = [];
        const bottomSystemFolders: string[] = [];

        visibleSystemFolders?.forEach((folder) => {
            const humanLabelID = LABEL_IDS_TO_HUMAN[folder.ID as MAILBOX_LABEL_IDS];

            if (folder.Display) {
                topSystemFolders.push(humanLabelID);
            } else {
                bottomSystemFolders.push(humanLabelID);
            }
        });

        return [
            topSystemFolders?.length && topSystemFolders,
            'toggle-more-items',
            displayMoreItems && bottomSystemFolders?.length && bottomSystemFolders,
            'toggle-folders',
            displayFolders && foldersArray,
            'toggle-labels',
            displayLabels && labelsArray,
        ]
            .flat(1)
            .filter(isTruthy);
        // eslint-disable-next-line react-hooks/exhaustive-deps -- autofix-eslint-2FF225
    }, [
        reduceFolderTreeview,
        folders,
        labels,
        visibleSystemFolders,
        showScheduled,
        showSnoozed,
        displayFolders,
        displayLabels,
        displayMoreItems,
    ]);

    const shortcutHandlers: HotkeyTuple[] = [
        [
            'ArrowUp',
            (e) => {
                e.preventDefault();
                const currentIndex = sidebarListItems.indexOf(focusedItem || '');
                const previousIndex = currentIndex !== -1 ? Math.max(0, currentIndex - 1) : sidebarListItems.length - 1;
                updateFocusItem(sidebarListItems[previousIndex]);
            },
        ],
        [
            ['Meta', 'ArrowUp'],
            (e) => {
                e.preventDefault();
                updateFocusItem(sidebarListItems[0]);
            },
        ],
        [
            'ArrowDown',
            (e) => {
                e.preventDefault();
                const currentIndex = sidebarListItems.indexOf(focusedItem || '');
                const nextIndex = currentIndex !== -1 ? Math.min(sidebarListItems.length - 1, currentIndex + 1) : 0;
                updateFocusItem(sidebarListItems[nextIndex]);
            },
        ],
        [
            ['Meta', 'ArrowDown'],
            (e) => {
                e.preventDefault();
                updateFocusItem(sidebarListItems[sidebarListItems.length - 1]);
            },
        ],
        [
            'ArrowRight',
            () => {
                const element =
                    (document.querySelector(
                        '[data-shortcut-target="item-container"][data-shortcut-target-selected="true"]'
                    ) as HTMLElement) ||
                    (document.querySelector('[data-shortcut-target="item-container"]') as HTMLElement);
                element?.focus();
            },
        ],
    ];

    useHotkeys(sidebarRef, shortcutHandlers);

    return (
        <LabelActionsContextProvider>
            <div ref={sidebarRef} tabIndex={-1} className="outline-none grow-2">
                <SidebarList>
                    {accounts.length > 1 && (
                        <div className="px-3 pt-2 pb-1">
                            <button
                                type="button"
                                ref={accountAnchorRef}
                                aria-label="Account"
                                aria-haspopup="menu"
                                aria-expanded={accountMenuOpen}
                                className="flex items-center gap-2 w-full p-2 rounded interactive-pseudo text-left"
                                style={{
                                    background: 'var(--background-norm)',
                                    border: '1px solid var(--border-norm)',
                                    color: 'var(--text-norm)',
                                }}
                                onClick={() => toggleAccountMenu()}
                            >
                                {identityImg ? (
                                    <img
                                        src={identityImg}
                                        alt=""
                                        style={{ width: 24, height: 24, borderRadius: 6, objectFit: 'cover', flexShrink: 0 }}
                                    />
                                ) : (
                                    <span
                                        aria-hidden="true"
                                        style={{
                                            width: 24,
                                            height: 24,
                                            borderRadius: 6,
                                            background: 'var(--primary)',
                                            color: 'var(--primary-contrast)',
                                            display: 'inline-flex',
                                            alignItems: 'center',
                                            justifyContent: 'center',
                                            fontWeight: 700,
                                            fontSize: 12,
                                            flexShrink: 0,
                                        }}
                                    >
                                        {triggerInitial}
                                    </span>
                                )}
                                <span
                                    className="flex-1 overflow-hidden"
                                    style={{ textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
                                >
                                    {selectedAccount ? selectedAccount.email : 'All accounts'}
                                </span>
                                <span aria-hidden="true">▾</span>
                            </button>
                            <Dropdown
                                className="rounded-lg"
                                isOpen={accountMenuOpen}
                                anchorRef={accountAnchorRef}
                                onClose={closeAccountMenu}
                                originalPlacement="bottom-start"
                                size={{
                                    width: DropdownSizeUnit.Anchor,
                                    maxWidth: DropdownSizeUnit.Viewport,
                                    height: DropdownSizeUnit.Dynamic,
                                    maxHeight: DropdownSizeUnit.Viewport,
                                }}
                            >
                                <div
                                    className="flex flex-column py-2"
                                    role="menu"
                                    data-testid="origami-account-menu"
                                >
                                    <button
                                        type="button"
                                        role="menuitem"
                                        className="flex items-center gap-3 w-full px-4 py-2 interactive-pseudo-inset text-left color-inherit text-no-decoration"
                                        onClick={() => chooseAccount('')}
                                        data-testid="origami-account-menu:all"
                                    >
                                        <span className="flex-1 text-semibold">All accounts</span>
                                        {!selectedAccount && <IcCheckmark className="color-primary shrink-0" />}
                                    </button>
                                    {accounts.map((a) => {
                                        const accent = getAccountAccentColor(a.id || a.email);
                                        const img = getIdentityImage(a.dbId);
                                        const selected = selectedAccount?.dbId === a.dbId;
                                        return (
                                            <button
                                                key={a.dbId}
                                                type="button"
                                                role="menuitem"
                                                className="flex items-center gap-3 w-full px-4 py-2 interactive-pseudo-inset text-left color-inherit text-no-decoration"
                                                onClick={() => chooseAccount(a.dbId)}
                                                data-testid={`origami-account-menu:${a.email}`}
                                            >
                                                {img ? (
                                                    <img
                                                        src={img}
                                                        alt=""
                                                        width={28}
                                                        height={28}
                                                        className="rounded shrink-0"
                                                        style={{ objectFit: 'cover' }}
                                                    />
                                                ) : (
                                                    <span
                                                        aria-hidden="true"
                                                        className="flex items-center justify-center rounded shrink-0 text-sm"
                                                        style={{
                                                            width: 28,
                                                            height: 28,
                                                            fontWeight: 600,
                                                            backgroundColor: `color-mix(in srgb, ${accent} 22%, var(--background-norm))`,
                                                            color: 'var(--text-norm)',
                                                            border: `1px solid color-mix(in srgb, ${accent} 45%, transparent)`,
                                                        }}
                                                    >
                                                        {getInitials(a.name || a.email)}
                                                    </span>
                                                )}
                                                <span className="flex flex-column overflow-hidden flex-1">
                                                    <span className="flex items-center gap-2 text-semibold text-ellipsis">
                                                        <span
                                                            aria-hidden="true"
                                                            style={{
                                                                width: 8,
                                                                height: 8,
                                                                borderRadius: '50%',
                                                                background: accent,
                                                                flexShrink: 0,
                                                            }}
                                                        />
                                                        {a.name || a.email}
                                                    </span>
                                                    <span className="color-weak text-sm text-ellipsis">{a.email}</span>
                                                </span>
                                                {selected && <IcCheckmark className="color-primary shrink-0" />}
                                            </button>
                                        );
                                    })}
                                    <div className="border-top border-weak my-1" />
                                    <button
                                        type="button"
                                        role="menuitem"
                                        className="flex items-center gap-3 w-full px-4 py-2 interactive-pseudo-inset text-left color-inherit text-no-decoration"
                                        onClick={() => openAccountManager(true)}
                                        data-testid="origami-account-menu:add"
                                    >
                                        <IcPlus size={4} className="shrink-0" />
                                        <span className="flex-1">Add account…</span>
                                    </button>
                                    <button
                                        type="button"
                                        role="menuitem"
                                        className="flex items-center gap-3 w-full px-4 py-2 interactive-pseudo-inset text-left color-inherit text-no-decoration"
                                        onClick={() => openAccountManager(false)}
                                        data-testid="origami-account-menu:manage"
                                    >
                                        <IcCogWheel size={4} className="shrink-0" />
                                        <span className="flex-1">Manage accounts…</span>
                                    </button>
                                </div>
                            </Dropdown>
                        </div>
                    )}
                    <MailSidebarSystemFolders
                        setFocusedItem={setFocusedItem}
                        displayMoreItems={displayMoreItems}
                        showScheduled={showScheduled}
                        showSnoozed={showSnoozed}
                        onToggleMoreItems={toggleDisplayMoreItems}
                        collapsed={collapsed}
                        applyLabels={(params) =>
                            params.selectAll
                                ? applyLabelsToAll({
                                      elements: params.elements,
                                      changes: params.changes,
                                      fromLabelID: params.labelID,
                                      onCheckAll: params.onCheckAll,
                                  })
                                : applyLocation({
                                      type: APPLY_LOCATION_TYPES.APPLY_LABEL,
                                      changes: params.changes,
                                      elements: params.elements,
                                      destinationLabelID: params.destinationLabelID,
                                      createFilters: params.createFilters,
                                  })
                        }
                        moveToFolder={(params) =>
                            params.selectAll
                                ? moveAllToFolder({
                                      type: MoveAllType.selectAll,
                                      ...params,
                                  })
                                : applyLocation({
                                      type: APPLY_LOCATION_TYPES.MOVE,
                                      elements: params.elements,
                                      destinationLabelID: params.destinationLabelID!, // TODO: Improve this when removing old apply labels function
                                      createFilters: params.createFilters,
                                  })
                        }
                    />

                    <MailSidebarCustomView collapsed={collapsed} />

                    {collapsed ? (
                        <MailSidebarCollapsedButton
                            type="folders"
                            onClick={() => onClickExpandNav?.(SOURCE_EVENT.BUTTON_FOLDERS)}
                            title={c('Action').t`Expand navigation bar to see folders`}
                        />
                    ) : (
                        <>
                            <SimpleSidebarListItemHeader
                                toggle={displayFolders}
                                onToggle={(display: boolean) => toggleFolders(display)}
                                text={c('Link').t`Folders`}
                                title={c('Link').t`Folders`}
                                id="toggle-folders"
                                onFocus={setFocusedItem}
                                right={<MailSidebarListActions type="folder" items={folders || []} />}
                                spaceAbove
                            />
                            {displayFolders && (
                                <SidebarFolders
                                    folders={folders || []}
                                    loadingFolders={loadingFolders}
                                    updateFocusItem={updateFocusItem}
                                    handleToggleFolder={handleToggleFolder}
                                    foldersTreeview={foldersTreeview}
                                    applyLabels={(params) =>
                                        params.selectAll
                                            ? applyLabelsToAll({
                                                  elements: params.elements,
                                                  changes: params.changes,
                                                  fromLabelID: params.labelID,
                                                  onCheckAll: params.onCheckAll,
                                              })
                                            : applyLocation({
                                                  type: APPLY_LOCATION_TYPES.APPLY_LABEL,
                                                  changes: params.changes,
                                                  elements: params.elements,
                                                  destinationLabelID: params.destinationLabelID,
                                                  createFilters: params.createFilters,
                                              })
                                    }
                                    moveToFolder={(params) =>
                                        params.selectAll
                                            ? moveAllToFolder({
                                                  type: MoveAllType.selectAll,
                                                  ...params,
                                              })
                                            : applyLocation({
                                                  type: APPLY_LOCATION_TYPES.MOVE,
                                                  elements: params.elements,
                                                  destinationLabelID: params.destinationLabelID,
                                                  createFilters: params.createFilters,
                                              })
                                    }
                                />
                            )}
                        </>
                    )}

                    {collapsed ? (
                        <MailSidebarCollapsedButton
                            type="labels"
                            onClick={() => onClickExpandNav?.(SOURCE_EVENT.BUTTON_LABELS)}
                            title={c('Action').t`Expand navigation bar to see labels`}
                        />
                    ) : (
                        <>
                            <SimpleSidebarListItemHeader
                                toggle={displayLabels}
                                onToggle={(display: boolean) => toggleLabels(display)}
                                text={c('Link').t`Labels`}
                                title={c('Link').t`Labels`}
                                id="toggle-labels"
                                onFocus={setFocusedItem}
                                right={<MailSidebarListActions type="label" items={labels || []} />}
                                spaceAbove
                            />
                            {displayLabels && (
                                <SidebarLabels
                                    labels={labels || []}
                                    updateFocusItem={updateFocusItem}
                                    applyLabels={(params) =>
                                        params.selectAll
                                            ? applyLabelsToAll({
                                                  elements: params.elements,
                                                  changes: params.changes,
                                                  fromLabelID: params.labelID,
                                                  onCheckAll: params.onCheckAll,
                                              })
                                            : applyLocation({
                                                  type: APPLY_LOCATION_TYPES.APPLY_LABEL,
                                                  changes: params.changes,
                                                  elements: params.elements,
                                                  destinationLabelID: params.destinationLabelID!, // TODO: Improve this when removing old apply labels function
                                                  createFilters: params.createFilters,
                                              })
                                    }
                                    moveToFolder={(params) =>
                                        params.selectAll
                                            ? moveAllToFolder({
                                                  type: MoveAllType.selectAll,
                                                  ...params,
                                              })
                                            : applyLocation({
                                                  type: APPLY_LOCATION_TYPES.MOVE,
                                                  elements: params.elements,
                                                  destinationLabelID: params.destinationLabelID!, // TODO: Improve this when removing old apply labels function
                                                  createFilters: params.createFilters,
                                              })
                                    }
                                />
                            )}
                        </>
                    )}

                    {postItems}
                </SidebarList>
            </div>
            {selectAllMoveModal}
            {applyLabelsToAllModal}
        </LabelActionsContextProvider>
    );
};

export default MailSidebarList;
