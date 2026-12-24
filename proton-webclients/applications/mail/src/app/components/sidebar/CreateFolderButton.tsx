import { useCallback } from 'react';

import { c } from 'ttag';

import DropdownMenuButton from '@proton/components/components/dropdown/DropdownMenuButton';
import type { Folder } from '@proton/shared/lib/interfaces/Folder';
import clsx from '@proton/utils/clsx';

import { useLabelActionsContext } from './EditLabelContext';

interface Props {
    folders: Folder[];
    className?: string;
    parentFolderId?: string;
    onShowUpsellModal?: () => void;
}

const CreateFolderButton = ({ className, parentFolderId }: Props) => {
    const { createLabel } = useLabelActionsContext();

    const handleCreate = useCallback(() => {
        createLabel('folder', parentFolderId);
    }, [createLabel, parentFolderId]);

    return (
        <DropdownMenuButton className={clsx('text-left', className)} onClick={handleCreate}>
            {c('Action').t`Create a new folder`}
        </DropdownMenuButton>
    );
};

export default CreateFolderButton;
