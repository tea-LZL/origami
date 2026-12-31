import type { MessageStateWithData, PublicPrivateKey } from '@proton/mail-message/store/messages/messagesTypes';
import { upload } from '@proton/mail-composer/helpers/attachment/attachmentUploader';
import { ATTACHMENT_DISPOSITION } from '@proton/shared/lib/mail/constants';

describe('Origami attachment uploader', () => {
    it('keeps raw preview bytes so inline images render immediately', async () => {
        const originalFetch = window.fetch;
        const fetchMock = vi.fn(async () =>
            new Response(
                JSON.stringify({
                    Code: 1000,
                    Attachment: {
                        ID: 'attachment-id',
                        Name: 'pic.png',
                        MIMEType: 'image/png',
                        Size: 3,
                        Headers: { 'content-id': 'inline@test', 'content-disposition': 'inline' },
                    },
                }),
                { headers: { 'Content-Type': 'application/json' } }
            )
        );
        window.fetch = fetchMock as unknown as typeof window.fetch;

        try {
            const message = {
                localID: 'local',
                data: { ID: 'message-id', AddressID: 'address-id' },
            } as MessageStateWithData;
            const messageKeys = { encryptionKey: {}, signingKeys: [] } as unknown as PublicPrivateKey;
            const file = new File([new Uint8Array([1, 2, 3])], 'pic.png', { type: 'image/png' });

            const [uploadInfo] = upload(
                [file],
                message,
                messageKeys,
                ATTACHMENT_DISPOSITION.INLINE,
                'uid',
                { API_URL: 'https://mail.proton.me/api', APP_NAME: 'proton-mail', APP_VERSION: '5.0.0.0' } as const,
                'inline@test'
            );
            const result = await uploadInfo.resultPromise;

            expect(result.packets.Preview).toEqual(new Uint8Array([1, 2, 3]));
            expect(result.packets.data).toEqual(new Uint8Array([1, 2, 3]));
            const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
            const body = init.body as FormData;
            expect(body.get('ContentID')).toBe('inline@test');
            expect(body.get('Filename')).toBe('pic.png');
        } finally {
            window.fetch = originalFetch;
        }
    });
});
