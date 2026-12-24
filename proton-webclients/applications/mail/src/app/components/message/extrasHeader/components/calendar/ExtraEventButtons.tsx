import type { Dispatch, SetStateAction } from 'react';

import { useAddresses } from '@proton/account/addresses/hooks';
import type { MessageState } from '@proton/mail-message/store/messages/messagesTypes';
import { getIsBYOEOnlyAccount } from '@proton/shared/lib/helpers/address';
import type { RequireSome } from '@proton/shared/lib/interfaces/utils';

import type { InvitationModel } from '../../../../../helpers/calendar/invite';
import { getDoNotDisplayButtons } from '../../../../../helpers/calendar/invite';
import { getCalendarEventLink } from '../../../../../helpers/calendar/inviteLink';
import ExtraEventAlert from './ExtraEventAlert';
import ExtraEventAttendeeButtons from './ExtraEventAttendeeButtons';
import ExtraEventImportButton from './ExtraEventImportButton';
import ExtraEventOrganizerButtons from './ExtraEventOrganizerButtons';

interface Props {
    model: RequireSome<InvitationModel, 'invitationIcs'>;
    setModel: Dispatch<SetStateAction<InvitationModel>>;
    message: MessageState;
    reloadWidget: () => void;
}

const ExtraEventButtons = ({ model, setModel, message, reloadWidget }: Props) => {
    const [addresses] = useAddresses();
    const isBYOEOnlyAccount = getIsBYOEOnlyAccount(addresses);
    const inviteButtons = model.isOrganizerMode ? (
        <ExtraEventOrganizerButtons model={model} setModel={setModel} />
    ) : (
        <ExtraEventAttendeeButtons model={model} setModel={setModel} message={message} reloadWidget={reloadWidget} />
    );
    const importButton = <ExtraEventImportButton model={model} setModel={setModel} />;
    const buttons = model.isImport ? importButton : inviteButtons;
    const displayButtons = getDoNotDisplayButtons(model) ? null : buttons;
    const link = getCalendarEventLink(model);

    return (
        <>
            {link && !isBYOEOnlyAccount && <div className="mb-2">{link}</div>}
            <ExtraEventAlert model={model} />
            {!isBYOEOnlyAccount && displayButtons}
        </>
    );
};

export default ExtraEventButtons;
