import { InlineLinkButton } from '@proton/atoms/InlineLinkButton/InlineLinkButton';

import type { TipActionType } from '../../../models/tip';
import useTipConfig from './useTipConfig';

interface Props {
    actionType: TipActionType;
    settingsUrl?: string;
    ctaText: string;
}

const ProtonTipCTA = ({ actionType, ctaText }: Props) => {
    const { onClick, modalContent } = useTipConfig({ actionType });

    return (
        <>
            {modalContent}
            <InlineLinkButton onClick={onClick}>{ctaText}</InlineLinkButton>
        </>
    );
};

export default ProtonTipCTA;
