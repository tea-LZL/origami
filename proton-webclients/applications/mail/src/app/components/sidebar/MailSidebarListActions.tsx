import type { MouseEvent as ReactMouseEvent } from 'react';

import { c } from 'ttag';

import { Tooltip } from '@proton/atoms/Tooltip/Tooltip';
import useDrawer from '@proton/components/hooks/drawer/useDrawer';
import { useIsNgc } from '@proton/components/hooks/useIsNgc';
import { IcCogWheel } from '@proton/icons/icons/IcCogWheel';
import { IcPlus } from '@proton/icons/icons/IcPlus';
import { DRAWER_NATIVE_APPS } from '@proton/shared/lib/drawer/interfaces';
import type { Folder } from '@proton/shared/lib/interfaces/Folder';
import type { Label } from '@proton/shared/lib/interfaces/Label';
import clsx from '@proton/utils/clsx';

import { openOrigamiFoldersLabels } from '../../origami/foldersLabels';
import { useLabelActionsContext } from './EditLabelContext';

interface LabelsProps {
    type: 'label';
    items: Label[];
}

interface FoldersProps {
    type: 'folder';
    items: Folder[];
}

type Props = LabelsProps | FoldersProps;

const MailSidebarListActions = ({ type }: Props) => {
    const isNgc = useIsNgc();
    const { createLabel } = useLabelActionsContext();
    const { appInView, toggleDrawerApp } = useDrawer();

    // Origami lift: local client has no plan limits — always create,
    // never show the Proton upsell modal.
    const handleCreate = () => {
        createLabel(type);
    };

    const openSettings = (event: ReactMouseEvent) => {
        event.preventDefault();
        event.stopPropagation();
        if (appInView === DRAWER_NATIVE_APPS.QUICK_SETTINGS) {
            toggleDrawerApp({ app: DRAWER_NATIVE_APPS.QUICK_SETTINGS })();
        }
        openOrigamiFoldersLabels();
    };

    return (
        <div className={clsx('flex items-center', isNgc && 'pl-0.5 gap-1')}>
            <Tooltip title={type === 'label' ? c('Action').t`Create a new label` : c('Action').t`Create a new folder`}>
                <button
                    type="button"
                    className="flex navigation-link-header-group-control shrink-0"
                    onClick={handleCreate}
                    data-testid={type === 'label' ? 'navigation-link:add-label' : 'navigation-link:add-folder'}
                >
                    <IcPlus
                        alt={type === 'label' ? c('Action').t`Create a new label` : c('Action').t`Create a new folder`}
                    />
                </button>
            </Tooltip>
            <Tooltip title={type === 'label' ? c('Info').t`Manage your labels` : c('Info').t`Manage your folders`}>
                <button
                    type="button"
                    className="flex navigation-link-header-group-control shrink-0"
                    onClick={openSettings}
                    data-testid={type === 'label' ? 'navigation-link:labels-settings' : 'navigation-link:folders-settings'}
                    aria-label={type === 'label' ? c('Info').t`Manage your labels` : c('Info').t`Manage your folders`}
                >
                    <IcCogWheel
                        className="navigation-icon"
                        alt={type === 'label' ? c('Info').t`Manage your labels` : c('Link').t`Manage your folders`}
                    />
                </button>
            </Tooltip>
        </div>
    );
};

export default MailSidebarListActions;
