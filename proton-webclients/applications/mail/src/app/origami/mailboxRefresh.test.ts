import { MAILBOX_LABEL_IDS } from '@proton/shared/lib/constants';

import { invalidate } from '../store/elements/elementsActions';
import { newElementsState } from '../store/elements/elementsInitialState';
import { elementsReducer } from '../store/elements/elementsSlice';
import { refreshOrigamiMailbox } from './mailboxRefresh';

describe('refreshOrigamiMailbox', () => {
    it('invalidates the current list instead of resetting its params', () => {
        const dispatch = vi.fn();

        refreshOrigamiMailbox(dispatch as any);

        const actions = dispatch.mock.calls.map(([action]) => action);
        expect(actions[0]).toMatchObject({ type: 'elements/invalidate' });
        expect(actions.some((action) => action?.type === 'elements/reset')).toBe(false);
    });

    it('keeps the open message and active category while reloading the list', () => {
        const state = newElementsState({
            params: {
                labelID: MAILBOX_LABEL_IDS.INBOX,
                categoryIDs: [MAILBOX_LABEL_IDS.CATEGORY_DEFAULT],
                elementID: 'message-1',
                messageID: 'message-1',
            },
        });

        const next = elementsReducer.elements(state, invalidate());

        expect(next.invalidated).toBe(true);
        expect(next.params.elementID).toBe('message-1');
        expect(next.params.messageID).toBe('message-1');
        expect(next.params.categoryIDs).toEqual([MAILBOX_LABEL_IDS.CATEGORY_DEFAULT]);
    });
});
