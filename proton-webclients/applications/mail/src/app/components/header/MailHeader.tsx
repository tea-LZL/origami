import type { ReactNode } from 'react';
import { memo, useCallback } from 'react';

import FloatingButton from '@proton/components/components/button/FloatingButton';
import Hamburger from '@proton/components/components/sidebar/Hamburger';
import PrivateHeader from '@proton/components/containers/heading/PrivateHeader';
import useActiveBreakpoint from '@proton/components/hooks/useActiveBreakpoint';
import { IcPen } from '@proton/icons/icons/IcPen';
import { useOnCompose } from '@proton/mail-composer/containers/ComposeProvider';
import { ComposeTypes } from '@proton/mail-composer/hooks/composer/useCompose';
import { selectHasFocusedComposer } from '@proton/mail-composer/store/composers/composerSelectors';
import { MESSAGE_ACTIONS } from '@proton/mail-message/constants';
import { useFolders, useLabels } from '@proton/mail/store/labels/hooks';
import { APPS } from '@proton/shared/lib/constants';
import { isElectronMail } from '@proton/shared/lib/helpers/desktop';

import { getLabelName } from '../../helpers/labels';
import type { ElementsStructure } from '../../hooks/mailbox/useElements';
import type { MailboxActions } from '../../router/interface';
import { selectElementID, selectLabelID } from '../../store/elements/elementsSelectors';
import { useMailDispatch, useMailSelector } from '../../store/hooks';
import { layoutActions } from '../../store/layout/layoutSlice';
import { selectLayoutIsExpanded } from '../../store/layout/layoutSliceSelectors';
import OrigamiProfilePicker from '../../origami/panels/OrigamiProfilePicker';
import { useCategoriesOnboarding } from '../categoryView/categoriesOnboarding/CategoriesOnboardingContext';
import { CategoriesOnboardingSpotlight } from '../categoryView/categoriesOnboarding/CategoriesOnboardingSpotlights';
import { OnboardingStep } from '../categoryView/categoriesOnboarding/onboardingInterface';
import { MailToolbar } from '../toolbar/MailToolbar';

interface Props {
    elementsData: ElementsStructure;
    actions: MailboxActions;
    settingsButton?: ReactNode;
}

const MailHeader = ({ elementsData, actions, settingsButton }: Props) => {
    const elementID = useMailSelector(selectElementID);
    const labelID = useMailSelector(selectLabelID);

    const [labels = []] = useLabels();
    const [folders = []] = useFolders();
    const dispatch = useMailDispatch();
    const expanded = useMailSelector(selectLayoutIsExpanded);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- autofix-eslint-A7EB47
    const onToggleExpand = useCallback(() => dispatch(layoutActions.toggleSidebarExpand()), []);

    const breakpoints = useActiveBreakpoint();

    const onCompose = useOnCompose();

    const { userIsInB2COnboardingFlow } = useCategoriesOnboarding();

    const isSmallViewport = breakpoints.viewportWidth['<=small'];
    const hideMenuButton = isSmallViewport && !!elementID;
    const labelName = getLabelName(labelID, labels, folders);

    const hasComposerInFocus = useMailSelector(selectHasFocusedComposer);
    const shouldDragInElectronMailClassName = hasComposerInFocus && isElectronMail ? 'ignore-drag' : '';

    // We override the hamburger menu for small viewports during category onboarding to show the last feature tour step.
    const customMenuButton =
        userIsInB2COnboardingFlow && isSmallViewport ? (
            <CategoriesOnboardingSpotlight step={OnboardingStep.CUSTOMIZE}>
                <Hamburger expanded={expanded} onToggle={onToggleExpand} />
            </CategoriesOnboardingSpotlight>
        ) : undefined;

    return (
        <>
            <PrivateHeader
                className={shouldDragInElectronMailClassName}
                userDropdown={<OrigamiProfilePicker />}
                hideMenuButton={hideMenuButton}
                overrideMenuButton={customMenuButton}
                title={labelName}
                actionArea={<MailToolbar placement="header" actions={actions} elementsData={elementsData} />}
                expanded={expanded}
                onToggleExpand={onToggleExpand}
                isSmallViewport={breakpoints.viewportWidth['<=small']}
                settingsButton={settingsButton}
                floatingButton={
                    <FloatingButton
                        data-testid="compose-floating-button"
                        onClick={() => onCompose({ type: ComposeTypes.newMessage, action: MESSAGE_ACTIONS.NEW })}
                    >
                        <IcPen size={6} className="m-auto" />
                    </FloatingButton>
                }
            />
        </>
    );
};

export default memo(MailHeader);
