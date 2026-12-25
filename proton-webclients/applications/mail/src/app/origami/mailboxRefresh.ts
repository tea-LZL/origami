import { conversationCountsThunk } from '@proton/mail/store/counts/conversationCountsSlice';
import { messageCountsThunk } from '@proton/mail/store/counts/messageCountsSlice';
import { CacheType } from '@proton/redux-utilities/interface';

import { invalidate } from '../store/elements/elementsActions';
import type { MailDispatch } from '../store/store';

/**
 * Reload the current mailbox list and counters after the local Origami store
 * changes (new mail, account switch, date filter).
 *
 * Invalidate the list instead of resetting elements params: a partial reset
 * dropped `categoryIDs`, `elementID` and filters, which closed the open message
 * and showed the unfiltered inbox until the next route change restored the tab.
 */
export const refreshOrigamiMailbox = (dispatch: MailDispatch) => {
    dispatch(invalidate());
    void dispatch(conversationCountsThunk({ cache: CacheType.None }));
    void dispatch(messageCountsThunk({ cache: CacheType.None }));
};
