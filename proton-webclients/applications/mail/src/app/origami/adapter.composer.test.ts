const savedDrafts = new Map<string, any>();
const calls: { cmd: string; args: any }[] = [];
let sendError: string | null = null;

const folders = [
    { id: 'inbox', accountId: 'acc-1', name: 'Inbox', role: 'Inbox', total: 0, unread: 0, subscribed: true },
    { id: 'drafts', accountId: 'acc-1', name: 'Drafts', role: 'Drafts', total: 0, unread: 0, subscribed: true },
    { id: 'sent', accountId: 'acc-1', name: 'Sent', role: 'Sent', total: 0, unread: 0, subscribed: true },
];

async function fakeInvoke(cmd: string, args: any = {}) {
    calls.push({ cmd, args });
    switch (cmd) {
        case 'list_accounts':
            return [{ id: 'acc-1', dbId: 'acc-1', name: 'Tealzl', email: 'tealzl@purelymail.com' }];
        case 'list_folders':
            return folders;
        case 'storage_usage':
            return { usedBytes: 0 };
        case 'category_overrides':
            return [];
        case 'save_composer_draft':
            savedDrafts.set(args.id, args.draft);
            return null;
        case 'list_composer_drafts':
            return [...savedDrafts.entries()].map(([id, draft]) => ({ id, draft }));
        case 'delete_composer_draft':
            savedDrafts.delete(args.id);
            return null;
        case 'send_message':
            if (sendError) throw new Error(sendError);
            return { accepted: true };
        default:
            return null;
    }
}

async function createDraft(id: string, body: string) {
    const response = await fetch('/api/mail/v4/messages', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            Message: {
                ID: id,
                AddressID: 'acc-1',
                Sender: { Name: 'Tealzl', Address: 'tealzl@purelymail.com' },
                ToList: [{ Name: 'tea', Address: 'tea@tealzl.com' }],
                CCList: [],
                BCCList: [],
                Subject: 'Inline image test',
                Body: body,
                Attachments: [],
            },
        }),
    });
    return (await response.json()).Message;
}

describe('Origami adapter composer routes', () => {
    let originalFetch: typeof window.fetch;

    beforeAll(async () => {
        originalFetch = window.fetch;
        (window as any).__TAURI_INTERNALS__ = { invoke: fakeInvoke };
        const adapter = await import('./adapter');
        adapter.installOrigamiAdapter();
    });

    afterAll(() => {
        window.fetch = originalFetch;
        delete (window as any).__TAURI_INTERNALS__;
    });

    beforeEach(() => {
        calls.length = 0;
        sendError = null;
        savedDrafts.clear();
    });

    it('keeps inline attachment content ids through draft saves and send', async () => {
        const html = '<p>Hello <img src="cid:inline@test"></p>';
        const draft = await createDraft('draft-inline', html);

        const fd = new FormData();
        fd.append('Filename', 'pic.png');
        fd.append('MessageID', draft.ID);
        fd.append('ContentID', 'inline@test');
        fd.append('MIMEType', 'image/png');
        fd.append('DataPacket', new File([new Uint8Array([1, 2, 3])], 'pic.png', { type: 'image/png' }));
        const uploadResponse = await fetch('/api/mail/v4/attachments', { method: 'POST', body: fd });
        const upload = await uploadResponse.json();
        expect(upload.Attachment.Headers).toMatchObject({
            'content-id': 'inline@test',
            'content-disposition': 'inline',
        });

        const updateResponse = await fetch(`/api/mail/v4/messages/${draft.ID}`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                Message: {
                    ...draft,
                    Body: html,
                    Attachments: [upload.Attachment],
                },
            }),
        });
        expect(updateResponse.status).toBe(200);

        const savedCall = calls.filter((call) => call.cmd === 'save_composer_draft').pop();
        expect(savedCall?.args.draft.attachments[0]).toMatchObject({
            name: 'pic.png',
            mime: 'image/png',
            contentId: 'inline@test',
            dataBase64: 'AQID',
        });

        const sendResponse = await fetch(`/api/mail/v4/messages/${draft.ID}`, { method: 'POST', body: new FormData() });
        const send = await sendResponse.json();
        expect(send.Code).toBe(1000);
        expect(send.Sent).toBeTruthy();

        const sendCall = calls.find((call) => call.cmd === 'send_message');
        expect(sendCall?.args.draft.html).toBe(html);
        expect(sendCall?.args.draft.attachments[0]).toMatchObject({
            name: 'pic.png',
            mime: 'image/png',
            contentId: 'inline@test',
            dataBase64: 'AQID',
        });
        expect(calls).toContainEqual(
            expect.objectContaining({ cmd: 'delete_composer_draft', args: { id: draft.ID } })
        );
    });

    it('reports synchronous send failures instead of returning a fake Sent message', async () => {
        const draft = await createDraft('draft-send-failure', '<p>Hello</p>');
        sendError = 'account has no SMTP configured';

        const response = await fetch(`/api/mail/v4/messages/${draft.ID}`, {
            method: 'POST',
            body: new FormData(),
        });
        expect(response.status).toBe(422);
        const body = await response.json();

        expect(body).toMatchObject({
            Code: 2001,
            Error: 'account has no SMTP configured',
        });
        expect(body.Sent).toBeUndefined();
        expect(calls.some((call) => call.cmd === 'delete_composer_draft')).toBe(false);
        expect(savedDrafts.has(draft.ID)).toBe(true);
    });

    it('can send a draft that only exists in the persisted drafts store', async () => {
        savedDrafts.set('draft-persisted', {
            accountId: 'acc-1',
            draft: {
                to: 'tea@tealzl.com',
                cc: 'lodashtea@gmail.com',
                bcc: '',
                subject: 'Persisted',
                html: '<p>Persisted</p>',
            },
            attachments: [{ name: 'pic.png', mime: 'image/png', dataBase64: 'AQID', contentId: 'persisted@test' }],
        });

        const response = await fetch('/api/mail/v4/messages/draft-persisted', {
            method: 'POST',
            body: new FormData(),
        });
        const body = await response.json();

        expect(body.Code).toBe(1000);
        const sendCall = calls.find((call) => call.cmd === 'send_message');
        expect(sendCall?.args.draft).toMatchObject({
            fromAddr: 'tealzl@purelymail.com',
            to: ['tea@tealzl.com'],
            cc: ['lodashtea@gmail.com'],
            subject: 'Persisted',
        });
        expect(sendCall?.args.draft.attachments[0]).toMatchObject({
            name: 'pic.png',
            contentId: 'persisted@test',
        });
    });
});
