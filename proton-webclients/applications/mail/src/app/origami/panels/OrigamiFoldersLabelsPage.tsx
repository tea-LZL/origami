import { useEffect, useState } from 'react';

import { Button } from '@proton/atoms/Button/Button';
import MailLogo from '@proton/components/components/logo/MailLogo';
import { SettingsLayoutVariant } from '@proton/components/containers/layout/interface';
import { IcChevronLeft } from '@proton/icons/icons/IcChevronLeft';
import { IcCross } from '@proton/icons/icons/IcCross';
import FoldersSection from '@proton/mail-settings/labels/FoldersSection';
import LabelsSection from '@proton/mail-settings/labels/LabelsSection';

import { origamiInvoke } from '../adapter';
import { openOrigamiAccountsManager } from '../accountsManager';
import { ORIGAMI_OPEN_FOLDERS_LABELS_EVENT } from '../foldersLabels';

/** Full-page Folders and labels settings (Proton account-settings layout):
 *  left settings navigation + Folders and Labels sections. Opened by the
 *  folder/label gear buttons in the sidebar and Settings. */
const OrigamiFoldersLabelsPage = () => {
    const [open, setOpen] = useState(false);
    const [info, setInfo] = useState<{ name?: string; coreVersion?: string; shellVersion?: string }>({});

    useEffect(() => {
        const onOpen = () => setOpen(true);
        window.addEventListener(ORIGAMI_OPEN_FOLDERS_LABELS_EVENT, onOpen);
        return () => window.removeEventListener(ORIGAMI_OPEN_FOLDERS_LABELS_EVENT, onOpen);
    }, []);

    useEffect(() => {
        if (!open) return;
        let alive = true;
        origamiInvoke('app_info')
            .then((value: any) => {
                if (alive && value && typeof value === 'object') setInfo(value);
            })
            .catch(() => {});
        return () => {
            alive = false;
        };
    }, [open]);

    if (!open) return null;

    const close = () => setOpen(false);

    const openAccounts = () => {
        close();
        openOrigamiAccountsManager();
    };

    const navItemStyle = (active: boolean): React.CSSProperties => ({
        background: active ? 'var(--primary)' : 'transparent',
        color: active ? 'var(--primary-contrast, #ffffff)' : 'var(--text-norm)',
        fontWeight: active ? 600 : 400,
        borderRadius: 8,
        padding: '8px 12px',
        width: '100%',
        textAlign: 'left',
        display: 'flex',
        alignItems: 'center',
        gap: 8,
        cursor: 'pointer',
    });

    return (
        <div
            data-testid="origami-folders-labels-page"
            style={{
                position: 'fixed',
                inset: 0,
                zIndex: 1000,
                display: 'flex',
                background: 'var(--background-norm)',
                color: 'var(--text-norm)',
                overflow: 'hidden',
            }}
        >
            <aside
                style={{
                    width: 256,
                    flexShrink: 0,
                    background: 'var(--background-elevated, var(--background-weak))',
                    '--origami-logo-bg': 'var(--background-elevated, var(--background-weak))',
                    borderRight: '1px solid var(--border-weak)',
                    padding: 16,
                    overflowY: 'auto',
                    display: 'flex',
                    flexDirection: 'column',
                }}
            >
                <div className="px-2 mb-4">
                    <MailLogo variant="with-wordmark" />
                </div>
                <Button
                    shape="outline"
                    color="weak"
                    fullWidth
                    onClick={close}
                    data-testid="origami-folders:back"
                    className="mb-4"
                >
                    <IcChevronLeft className="mr-2" />
                    Inbox
                </Button>

                <div className="color-weak text-sm px-3 mb-1">Account</div>
                <button
                    type="button"
                    style={navItemStyle(false)}
                    onClick={openAccounts}
                    data-testid="origami-folders:nav-accounts"
                >
                    Accounts
                </button>

                <div className="color-weak text-sm px-3 mt-4 mb-1">Origami Mail</div>
                <button
                    type="button"
                    aria-current="page"
                    style={navItemStyle(true)}
                    data-testid="origami-folders:nav-folders-labels"
                >
                    Folders and labels
                </button>

                <div className="mt-auto pt-6 px-3 color-weak text-xs">
                    {info.name ?? 'Origami'}
                    {info.coreVersion ? ` · ${info.coreVersion}` : ''}
                </div>
            </aside>

            <main className="flex-1" style={{ overflowY: 'auto' }}>
                <div style={{ maxWidth: '52em', margin: '0 auto', padding: '2rem 2.5rem' }}>
                    <div className="flex flex-nowrap items-start justify-space-between gap-4 mb-6">
                        <div>
                            <h1 className="text-bold m-0" style={{ fontSize: '2rem', lineHeight: 1.15 }}>
                                Folders and labels
                            </h1>
                            <p className="color-weak m-0 mt-2">
                                Keep your inbox organized with folders and labels.
                            </p>
                        </div>
                        <Button
                            shape="ghost"
                            icon
                            onClick={close}
                            aria-label="Close folders and labels"
                            data-testid="origami-folders:close"
                        >
                            <IcCross />
                        </Button>
                    </div>

                    <FoldersSection variant={SettingsLayoutVariant.Card} />

                    <div style={{ marginTop: '2rem' }}>
                        <LabelsSection variant={SettingsLayoutVariant.Card} />
                    </div>
                </div>
            </main>
        </div>
    );
};

export default OrigamiFoldersLabelsPage;
