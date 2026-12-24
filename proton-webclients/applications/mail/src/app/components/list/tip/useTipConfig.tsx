import { useModalStateObject } from '@proton/components/components/modalTwo/useModalState';
import EditLabelModal from '@proton/mail-settings/labels/modals/EditLabelModal';
import { getRandomAccentColor } from '@proton/shared/lib/colors';
import { LABEL_TYPE, ROOT_FOLDER } from '@proton/shared/lib/constants';

import { TipActionType } from '../../../models/tip';
import useProtonTipsTelemetry from './useProtonTipsTelemetry';

const SUGGESTED_FOLDER_NAME = 'Receipts';
const SUGGESTED_LABEL_NAME = 'To pay';

interface Props {
    actionType: TipActionType;
}

const useTipConfig = ({ actionType }: Props) => {
    const { sendCTAButtonClickedReport } = useProtonTipsTelemetry();
    const createLabelModal = useModalStateObject();

    const isFolder = actionType === TipActionType.CreateFolder;
    const isLabel = actionType === TipActionType.CreateLabel;

    const modalContent = createLabelModal.render ? (
        isFolder ? (
            <EditLabelModal
                {...createLabelModal.modalProps}
                type="folder"
                label={{
                    Name: SUGGESTED_FOLDER_NAME,
                    Color: getRandomAccentColor(),
                    Type: LABEL_TYPE.MESSAGE_FOLDER,
                    ParentID: ROOT_FOLDER,
                    Notify: 1,
                }}
            />
        ) : (
            <EditLabelModal
                {...createLabelModal.modalProps}
                type="label"
                label={{
                    Name: SUGGESTED_LABEL_NAME,
                    Color: getRandomAccentColor(),
                    Type: LABEL_TYPE.MESSAGE_LABEL,
                    ParentID: undefined,
                    Notify: 0,
                }}
            />
        )
    ) : undefined;

    const onClick = () => {
        if (isFolder || isLabel) {
            createLabelModal.openModal(true);
        }
        sendCTAButtonClickedReport(actionType);
    };

    return {
        modalContent,
        onClick,
        redirectToSettings: false,
        loadingProtonDomains: false,
        sendCTAButtonClickedReport,
    };
};

export default useTipConfig;
