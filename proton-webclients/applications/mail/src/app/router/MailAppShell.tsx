import { type Ref, forwardRef } from 'react';

import { useModalStateObject } from '@proton/components/components/modalTwo/useModalState';
import MailShortcutsModal from '@proton/mail-settings/mail/MailShortcutsModal';

import BootLayoutHints from '../BootLayoutHints';
import AssistantIframe from '../components/assistant/AssistantIframe';
import PrivateLayout from '../components/layout/PrivateLayout';
import { LabelActionsContextProvider } from '../components/sidebar/EditLabelContext';
import { RouterMailboxContainer } from './RouterMailboxContainer';
import { MailboxLayoutProvider } from './components/MailboxLayoutContext';
import { useAppShellSideEffects } from './sideEffects/useAppShellSideEffects';

const MailAppShell = (_props: {}, ref: Ref<HTMLDivElement>) => {
    const mailShortcut = useModalStateObject();

    /**
     * Temporary: App side effects
     */
    useAppShellSideEffects({ openShortcutsModal: (value: boolean) => mailShortcut.openModal(value) });

    return (
        <PrivateLayout ref={ref}>
            <BootLayoutHints />
            <LabelActionsContextProvider>
                <MailboxLayoutProvider>
                    <RouterMailboxContainer />
                </MailboxLayoutProvider>
            </LabelActionsContextProvider>
            <AssistantIframe />
            {mailShortcut.render && <MailShortcutsModal {...mailShortcut.modalProps} />}
        </PrivateLayout>
    );
};

export default forwardRef(MailAppShell);
