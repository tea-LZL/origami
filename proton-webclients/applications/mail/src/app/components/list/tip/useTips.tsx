import { useEffect, useMemo, useState } from 'react';

import { differenceInDays } from 'date-fns';
import { c } from 'ttag';

import { useEntitlementChecksForOrgAndUser } from '@proton/account/entitlementCatalog/hooks';
import { FeatureCode } from '@proton/features/interface';
import useFeature from '@proton/features/useFeature';
import { IcFolders } from '@proton/icons/icons/IcFolders';
import { IcTag } from '@proton/icons/icons/IcTag';
import { useFolders, useLabels } from '@proton/mail/store/labels/hooks';

import type { TipData } from '../../../models/tip';
import { TipActionType } from '../../../models/tip';
import ProtonTipCTA from './ProtonTipCTA';

// Suggested folder/label name shouldn't get translated
const suggestedFolderName = 'Receipts';
const suggestedLabelName = 'To pay';

const TIP_HIDDEN = -1 as const;

const useTips = () => {
    const [folders, loadingFolders] = useFolders();
    const [labels, loadingLabels] = useLabels();
    const [entitlements, loadingEntitlements] = useEntitlementChecksForOrgAndUser();

    const loading = loadingFolders || loadingLabels || loadingEntitlements;

    const [isTipDismissed, setIsTipDismissed] = useState(false);
    const [shouldDisplayTips, setShouldDisplayTips] = useState(false);

    const { feature } = useFeature(FeatureCode.ProtonTipsSnoozeTime);

    useEffect(() => {
        if (!feature) {
            return;
        }

        // Users can hide the tips in the appearance settings
        if (feature.Value === TIP_HIDDEN) {
            setShouldDisplayTips(false);
            return;
        }

        const displayTips = differenceInDays(new Date(), feature.Value) >= 60;
        setShouldDisplayTips(displayTips);
    }, [feature]);

    // Origami lift: only keep the two local folder/label tips. Proton product
    // promotion tips are tracked separately as future features when relevant.
    const tipMessages: TipData[] = useMemo(
        () => [
            {
                id: 0,
                icon: IcFolders,
                message: c('Info')
                    .t`Create a folder such as “${suggestedFolderName}“ to keep all your online receipts in one place.`,
                cta: (
                    <ProtonTipCTA
                        actionType={TipActionType.CreateFolder}
                        ctaText={c('Tip Action').t`Create “${suggestedFolderName}“ folder`}
                    />
                ),
                action: TipActionType.CreateFolder,
            },
            {
                id: 1,
                icon: IcTag,
                message: c('Info')
                    .t`Give incoming bills a color-coded label, such as “${suggestedLabelName}“. Once they're paid, change the label to “Paid“.`,
                cta: (
                    <ProtonTipCTA
                        actionType={TipActionType.CreateLabel}
                        ctaText={c('Tip Action').t`Create label “${suggestedLabelName}“`}
                    />
                ),
                action: TipActionType.CreateLabel,
            },
        ],
        // eslint-disable-next-line react-hooks/exhaustive-deps -- autofix-eslint-49AB53
        []
    );

    const showTip = (actionType: TipActionType) => {
        switch (actionType) {
            case TipActionType.CreateFolder:
                return (
                    !!folders &&
                    !folders.some((folder) => folder.Name.toLowerCase() === suggestedFolderName.toLowerCase())
                );
            case TipActionType.CreateLabel:
                return (
                    !!labels && !labels.some((label) => label.Name.toLowerCase() === suggestedLabelName.toLowerCase())
                );
            default:
                return false;
        }
    };

    const tips = loading ? [] : tipMessages.filter((tip) => showTip(tip.action));
    return {
        tips,
        isTipDismissed,
        setIsTipDismissed,
        shouldDisplayTips: !entitlements.isB2B && shouldDisplayTips,
    };
};

export default useTips;
