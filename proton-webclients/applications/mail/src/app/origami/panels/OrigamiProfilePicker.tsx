import { useEffect, useState } from 'react';

import { Button } from '@proton/atoms/Button/Button';
import { ButtonLike } from '@proton/atoms/Button/ButtonLike';
import { usePopperAnchor } from '@proton/atoms/Popper/usePopperAnchor';
import Dropdown from '@proton/components/components/dropdown/Dropdown';
import { DropdownSizeUnit } from '@proton/components/components/dropdown/utils';
import { getInitials } from '@proton/shared/lib/helpers/string';
import { useTheme } from '@proton/theme/ThemeProvider';
import clsx from '@proton/utils/clsx';

import {
    getIdentityImage,
    getOrigamiAccountFilter,
    origamiInvoke,
} from '../adapter';
import { openOrigamiAccountsManager, ORIGAMI_ACCOUNTS_CHANGED_EVENT } from '../accountsManager';

interface OrigamiAccount {
    id: string;
    dbId: string;
    name: string;
    email: string;
}

/** Origami profile picker: the header user menu modeled on Proton's
 *  UserDropdown card, stripped of Proton account/plan/help/referral/shop
 *  items. Shows the active account scope (or the All accounts profile)
 *  with Add another account and Edit (opens the Accounts manager page). */
const OrigamiProfilePicker = () => {
    const [accounts, setAccounts] = useState<OrigamiAccount[]>([]);
    const [filterDbId, setFilterDbId] = useState<string | null>(() => getOrigamiAccountFilter());
    const [copiedEmail, setCopiedEmail] = useState<string | null>(null);
    const [, setVersion] = useState(0);
    const { anchorRef, isOpen, toggle, close } = usePopperAnchor<HTMLButtonElement>();
    const { information } = useTheme();
    const dark = information.dark;

    const load = () => {
        setFilterDbId(getOrigamiAccountFilter());
        origamiInvoke('list_accounts')
            .then((rows: unknown) => {
                if (Array.isArray(rows)) setAccounts(rows as OrigamiAccount[]);
            })
            .catch(() => {});
        setVersion((v) => v + 1);
    };

    useEffect(() => {
        load();
        const onChange = () => load();
        window.addEventListener(ORIGAMI_ACCOUNTS_CHANGED_EVENT, onChange);
        return () => window.removeEventListener(ORIGAMI_ACCOUNTS_CHANGED_EVENT, onChange);
    }, []);

    const selected = accounts.find((a) => a.dbId === filterDbId) ?? null;
    const scope = selected ? selected.dbId : 'all';
    const displayName = selected ? selected.name || selected.email : 'All accounts';
    const displayEmail = selected
        ? selected.email
        : `${accounts.length} account${accounts.length === 1 ? '' : 's'}`;
    const image = getIdentityImage(scope);
    const initials = selected ? getInitials(displayName) : 'A';
    const triggerLabel = selected ? selected.email : 'All accounts';

    const avatarStyle: React.CSSProperties = {
        width: '3.4rem',
        height: '3.4rem',
        color: dark ? 'var(--interaction-norm-contrast)' : 'var(--interaction-norm)',
        backgroundColor: dark
            ? 'color-mix(in srgb, var(--primary) 15%, transparent)'
            : 'color-mix(in srgb, var(--interaction-norm) 15%, transparent)',
        borderColor: 'color-mix(in srgb, var(--interaction-norm) 25%, transparent)',
    };

    const triggerAvatarStyle: React.CSSProperties = {
        minWidth: 28,
        minHeight: 28,
        padding: 4,
        borderRadius: 'var(--border-radius-md)',
        color: dark ? 'var(--interaction-norm-contrast)' : 'var(--interaction-norm)',
        backgroundColor: dark
            ? 'color-mix(in srgb, var(--primary) 15%, transparent)'
            : 'color-mix(in srgb, var(--interaction-norm) 15%, transparent)',
        borderColor: 'color-mix(in srgb, var(--interaction-norm) 25%, transparent)',
    };

    const copyEmail = async (email: string) => {
        try {
            const bridge = (window as any).__ORIGAMI_SHELL__;
            if (bridge?.copyText) {
                await bridge.copyText(email);
            } else {
                await navigator.clipboard.writeText(email);
            }
            setCopiedEmail(email);
            setTimeout(() => setCopiedEmail((current) => (current === email ? null : current)), 1400);
        } catch {
            // clipboard unavailable; leave email visible for manual copy
        }
    };

    const handleAdd = () => {
        close();
        openOrigamiAccountsManager({ add: true });
    };

    const handleEdit = () => {
        close();
        openOrigamiAccountsManager();
    };

    return (
        <>
            <button
                type="button"
                ref={anchorRef}
                aria-expanded={isOpen}
                aria-label="Profile"
                data-testid="origami-profile-trigger"
                onClick={() => {
                    load();
                    toggle();
                }}
                className="max-w-full flex items-center flex-nowrap gap-3 relative interactive-pseudo-protrude rounded interactive--no-background"
                title={triggerLabel}
            >
                <span className="block text-ellipsis text-sm" style={{ maxInlineSize: '12.5rem' }}>
                    {triggerLabel}
                </span>
                {image ? (
                    <img
                        src={image}
                        alt=""
                        width={28}
                        height={28}
                        className="border rounded shrink-0"
                        style={{ objectFit: 'cover' }}
                    />
                ) : (
                    <span
                        className="border rounded inline-flex items-center justify-center shrink-0 text-sm"
                        style={triggerAvatarStyle}
                        aria-hidden="true"
                    >
                        {initials}
                    </span>
                )}
            </button>
            <Dropdown
                className="origamiProfileDropdown rounded-lg overflow-hidden"
                isOpen={isOpen}
                anchorRef={anchorRef}
                onClose={close}
                originalPlacement="bottom-end"
                adaptiveForTouchScreens={false}
                size={{
                    height: DropdownSizeUnit.Dynamic,
                    maxHeight: DropdownSizeUnit.Viewport,
                    width: '17.25rem',
                    maxWidth: '20rem',
                }}
            >
                <div className="pb-4" data-testid="origami-profile-dropdown">
                    <div className="p-4">
                        <div className="flex justify-center items-center flex-column">
                            {image ? (
                                <img
                                    src={image}
                                    alt=""
                                    className="mb-2 rounded-xl border shrink-0"
                                    style={{ width: '3.4rem', height: '3.4rem', objectFit: 'cover' }}
                                />
                            ) : (
                                <span
                                    className={clsx(
                                        'mb-2 text-sm rounded-xl border relative flex shrink-0 items-center justify-center text-2xl',
                                    )}
                                    style={avatarStyle}
                                    aria-hidden="true"
                                >
                                    <span className="m-auto">{initials}</span>
                                </span>
                            )}
                            {selected ? (
                                <div className="text-center mb-2 w-full">
                                    <div
                                        className="text-ellipsis"
                                        title={displayName}
                                        data-testid="origami-profile:name"
                                    >
                                        {displayName}
                                    </div>
                                    <div className="flex flex-nowrap justify-center items-center">
                                        <span
                                            className="text-ellipsis block color-weak"
                                            title={displayEmail}
                                            data-testid="origami-profile:email"
                                        >
                                            {displayEmail}
                                        </span>
                                    </div>
                                </div>
                            ) : (
                                <div
                                    className="flex flex-column items-center gap-1 w-full mb-2"
                                    data-testid="origami-profile:account-emails"
                                >
                                    {accounts.map((account) => (
                                        <button
                                            key={account.id}
                                            type="button"
                                            className="color-weak hover:color-norm text-sm text-ellipsis max-w-full"
                                            title={`Copy ${account.email}`}
                                            data-testid={`origami-profile:copy-email:${account.email}`}
                                            onClick={() => void copyEmail(account.email)}
                                        >
                                            {copiedEmail === account.email ? 'Copied!' : account.email}
                                        </button>
                                    ))}
                                    {accounts.length === 0 && (
                                        <span className="color-weak text-sm">No accounts</span>
                                    )}
                                </div>
                            )}
                        </div>
                    </div>
                    <div className="mb-4 px-4 flex flex-column gap-2">
                        <ButtonLike
                            as="button"
                            shape="outline"
                            color="weak"
                            fullWidth
                            onClick={handleAdd}
                            data-testid="origami-profile:add-account"
                        >
                            Add another account
                        </ButtonLike>
                        <Button
                            shape="outline"
                            color="norm"
                            fullWidth
                            onClick={handleEdit}
                            data-testid="origami-profile:edit"
                        >
                            Edit
                        </Button>
                    </div>
                </div>
            </Dropdown>
        </>
    );
};

export default OrigamiProfilePicker;
