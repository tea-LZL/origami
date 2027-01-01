import { openDraft } from '@proton/mail-message/store/messages/draft/messagesDraftReducers';

describe('reopening a composer draft', () => {
    it('preserves the prepared document for an unsaved new draft', () => {
        const document = { body: true } as any;
        const messageImages = { hasEmbeddedImages: false, hasRemoteImages: false, images: [] } as any;
        const state: any = {
            'draft-1': {
                localID: 'draft-1',
                data: { Subject: 'Hello', Body: '<p>Hello</p>' },
                messageDocument: { initialized: true, document },
                messageImages,
                draftFlags: {},
            },
        };

        openDraft(state, { type: 'openDraft', payload: { ID: 'draft-1', fromUndo: true } });

        expect(state['draft-1'].messageDocument).toEqual({ initialized: true, document });
        expect(state['draft-1'].messageImages).toBe(messageImages);
        expect(state['draft-1'].draftFlags).toMatchObject({
            openDraftFromUndo: true,
            isSentDraft: false,
        });
    });

    it('preserves the composer document for a saved draft reopened after undo', () => {
        const document = { body: true } as any;
        const state: any = {
            'draft-1': {
                localID: 'draft-1',
                data: { ID: 'server-draft-1', Subject: 'Hello', Body: '<p>Hello</p>' },
                messageDocument: { initialized: true, document },
                messageImages: { images: [] },
            },
        };

        openDraft(state, { type: 'openDraft', payload: { ID: 'draft-1', fromUndo: true } });

        expect(state['draft-1'].messageDocument).toEqual({ initialized: true, document });
        expect(state['draft-1'].messageImages).toEqual({ images: [] });
    });

    it('clears a draft that has not been initialized so it can be loaded fresh', () => {
        const state: any = {
            'draft-1': {
                localID: 'draft-1',
                data: { ID: 'server-draft-1', Body: '<p>Hello</p>' },
                messageDocument: { initialized: false },
                messageImages: { images: [] },
            },
        };

        openDraft(state, { type: 'openDraft', payload: { ID: 'draft-1', fromUndo: false } });

        expect(state['draft-1'].messageDocument).toBeUndefined();
        expect(state['draft-1'].messageImages).toBeUndefined();
    });
});
