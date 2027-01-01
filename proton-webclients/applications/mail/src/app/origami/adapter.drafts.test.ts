const DRAFT_ID = 'draft-1798750000000';
const folders = [
    { id: 'inbox', accountId: 'acc-1', name: 'Inbox', role: 'Inbox', total: 0, unread: 0, subscribed: true },
    { id: 'drafts', accountId: 'acc-1', name: 'Drafts', role: 'Drafts', total: 0, unread: 0, subscribed: true },
    { id: 'sent', accountId: 'acc-1', name: 'Sent', role: 'Sent', total: 0, unread: 0, subscribed: true },
];
let savedDrafts = new Map<string, any>();
let remoteDraftIds = new Set<string>();
const calls: { cmd: string; args: any }[] = [];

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
        case 'category_counts':
            return [];
        case 'list_envelopes':
        case 'list_label_envelopes':
            return [];
        case 'count_label_envelopes':
            return 0;
        case 'list_composer_drafts':
            return [...savedDrafts.entries()].map(([id, draft]) => ({ id, draft }));
        case 'list_composer_draft_summaries':
            return [...savedDrafts.entries()].map(([id, record]) => ({
                id,
                accountId: record?.accountId ?? null,
                to: record?.draft?.to ?? '',
                cc: record?.draft?.cc ?? '',
                bcc: record?.draft?.bcc ?? '',
                subject: record?.draft?.subject ?? '',
                html: record?.draft?.html ?? '',
                attachmentCount: Array.isArray(record?.attachments) ? record.attachments.length : 0,
                hasRemote: remoteDraftIds.has(id),
            }));
        case 'save_composer_draft':
            savedDrafts.set(args.id, args.draft);
            return null;
        case 'delete_composer_draft':
            savedDrafts.delete(args.id);
            return null;
        default:
            return null;
    }
}

const draftRecord = () => ({
    accountId: 'acc-1',
    draft: {
        to: 'tea@tealzl.com',
        cc: 'lodashtea@gmail.com',
        bcc: '',
        subject: 'Saved draft',
        html: '<p>Hello <img src="cid:inline@test"></p>',
    },
    attachments: [
        {
            name: 'pic.png',
            mime: 'image/png',
            dataBase64: 'aGVsbG8=',
        },
    ],
});

describe('Origami adapter drafts folder', () => {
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

    beforeEach(async () => {
        calls.length = 0;
        remoteDraftIds = new Set();
        const draftsFolder = folders.find((folder) => folder.role === 'Drafts');
        if (draftsFolder) {
            draftsFolder.total = 0;
            draftsFolder.unread = 0;
        }
        savedDrafts = new Map([[DRAFT_ID, draftRecord()]]);
        await fetch('/api/core/v5/events/origami-0?Trigger=Code');
    });

    it('lists, counts, opens, and deletes persisted composer drafts in Drafts', async () => {
        const listResponse = await fetch('/api/mail/v4/messages?LabelID=8&PageSize=50');
        const list = await listResponse.json();
        expect(list.Total).toBe(1);
        expect(list.Messages).toHaveLength(1);
        expect(list.Messages[0]).toMatchObject({
            ID: DRAFT_ID,
            ConversationID: `draft-thread-${DRAFT_ID}`,
            Subject: 'Saved draft',
            Flags: 0,
        });
        expect(list.Messages[0].ToList).toEqual([{ Name: 'tea@tealzl.com', Address: 'tea@tealzl.com' }]);

        const conversationsResponse = await fetch('/api/mail/v4/conversations?LabelID=8&PageSize=50');
        const conversations = await conversationsResponse.json();
        expect(conversations.Total).toBe(1);
        expect(conversations.Conversations[0].ID).toBe(`draft-thread-${DRAFT_ID}`);
        expect(conversations.Conversations[0].Labels.map((label: any) => label.ID)).toContain('8');

        const countsResponse = await fetch('/api/mail/v4/messages/count');
        const counts = await countsResponse.json();
        expect(counts.Counts.find((row: any) => row.LabelID === '8').Total).toBe(1);

        const messageResponse = await fetch(`/api/mail/v4/messages/${DRAFT_ID}`);
        const message = await messageResponse.json();
        expect(message.Message).toMatchObject({
            ID: DRAFT_ID,
            Subject: 'Saved draft',
            Flags: 0,
            Body: '<p>Hello <img src="cid:inline@test"></p>',
        });
        expect(message.Message.Attachments[0]).toMatchObject({
            Name: 'pic.png',
            MIMEType: 'image/png',
            Headers: {
                'content-id': 'inline@test',
                'content-disposition': 'inline',
            },
        });

        const conversationResponse = await fetch(`/api/mail/v4/conversations/draft-thread-${DRAFT_ID}`);
        const conversation = await conversationResponse.json();
        expect(conversation.Messages).toHaveLength(1);
        expect(conversation.Messages[0].ID).toBe(DRAFT_ID);

        const attachmentResponse = await fetch(
            `/api/mail/v4/attachments/${message.Message.Attachments[0].ID}`
        );
        expect(await attachmentResponse.text()).toBe('hello');

        const deleteResponse = await fetch('/api/mail/v4/messages/delete', {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ IDs: [DRAFT_ID], LabelID: '3' }),
        });
        expect(deleteResponse.status).toBe(200);
        expect(calls).toContainEqual(
            expect.objectContaining({ cmd: 'delete_composer_draft', args: { id: DRAFT_ID } })
        );

        const afterDelete = await fetch('/api/mail/v4/messages?LabelID=8&PageSize=50');
        const emptyList = await afterDelete.json();
        expect(emptyList.Total).toBe(0);
        expect(emptyList.Messages).toHaveLength(0);
    });

    it('reflects draft edits in the Drafts list and hides blank drafts', async () => {
        savedDrafts.set('draft-blank', {
            accountId: 'acc-1',
            draft: { to: '', cc: '', bcc: '', subject: '', html: '<div><br></div>' },
            attachments: [],
        });

        const initial = await (await fetch('/api/mail/v4/messages?LabelID=8&PageSize=50')).json();
        expect(initial.Messages.map((message: any) => message.ID)).toEqual([DRAFT_ID]);

        await fetch(`/api/mail/v4/messages/${DRAFT_ID}`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                Message: {
                    ID: DRAFT_ID,
                    Subject: 'Updated draft',
                    ToList: [{ Name: 'tea@tealzl.com', Address: 'tea@tealzl.com' }],
                    CCList: [],
                    BCCList: [],
                    Body: '<p>Updated</p>',
                    Attachments: [],
                },
            }),
        });

        const updated = await (await fetch('/api/mail/v4/messages?LabelID=8&PageSize=50')).json();
        expect(updated.Messages).toHaveLength(1);
        expect(updated.Messages[0]).toMatchObject({
            ID: DRAFT_ID,
            Subject: 'Updated draft',
        });

        const events = await (
            await fetch('/api/core/v5/events/origami-0?Trigger=Code')
        ).json();
        expect(events.Messages).toContainEqual(
            expect.objectContaining({
                ID: DRAFT_ID,
                Action: 3,
                Message: expect.objectContaining({ Subject: 'Updated draft' }),
            })
        );
    });

    it('keeps the synthetic draft thread id consistent from creation through event delivery', async () => {
        const response = await fetch('/api/mail/v4/messages', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                Message: {
                    ID: 'draft-new',
                    AddressID: 'acc-1',
                    Sender: { Name: 'Tealzl', Address: 'tealzl@purelymail.com' },
                    ToList: [{ Name: 'tea', Address: 'tea@tealzl.com' }],
                    CCList: [],
                    BCCList: [],
                    Subject: 'Fresh draft',
                    Body: '<p>Fresh</p>',
                    Attachments: [],
                },
            }),
        });
        const created = await response.json();
        expect(created.Message.ConversationID).toBe('draft-thread-draft-new');

        const events = await (
            await fetch('/api/core/v5/events/origami-0?Trigger=Code')
        ).json();
        const event = events.Messages.find((item: any) => item.ID === 'draft-new');
        expect(event?.Message.ConversationID).toBe('draft-thread-draft-new');

        const conversation = await (
            await fetch('/api/mail/v4/conversations/draft-thread-draft-new')
        ).json();
        expect(conversation.Conversation.ID).toBe('draft-thread-draft-new');
    });

    it('counts synced drafts once and does not load attachment payloads for counts', async () => {
        remoteDraftIds.add(DRAFT_ID);
        const draftsFolder = folders.find((folder) => folder.role === 'Drafts');
        if (draftsFolder) draftsFolder.total = 1;
        savedDrafts.set('draft-local-only', {
            accountId: 'acc-1',
            draft: { to: '', cc: '', bcc: '', subject: 'Local only', html: '<p>Local</p>' },
            attachments: [],
        });

        calls.length = 0;
        const countsResponse = await fetch('/api/mail/v4/messages/count');
        const counts = await countsResponse.json();
        expect(counts.Counts.find((row: any) => row.LabelID === '8').Total).toBe(2);
        expect(counts.Counts.find((row: any) => row.LabelID === '1').Total).toBe(2);
        expect(calls.some((call) => call.cmd === 'list_composer_draft_summaries')).toBe(true);
        expect(calls.some((call) => call.cmd === 'list_composer_drafts')).toBe(false);
    });

    it('preserves plain-text draft mode in persisted drafts and update events', async () => {
        savedDrafts.set('draft-plain', {
            accountId: 'acc-1',
            draft: {
                to: '',
                cc: '',
                bcc: '',
                subject: 'Plain draft',
                html: 'line one\nline two',
                composeMode: 'plain',
            },
            attachments: [],
        });

        const message = await (await fetch('/api/mail/v4/messages/draft-plain')).json();
        expect(message.Message).toMatchObject({
            ID: 'draft-plain',
            Subject: 'Plain draft',
            MIMEType: 'text/plain',
            Body: 'line one\nline two',
        });

        await fetch('/api/mail/v4/messages/draft-plain', {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                Message: {
                    ID: 'draft-plain',
                    Subject: 'Plain updated',
                    ToList: [],
                    CCList: [],
                    BCCList: [],
                    Body: 'line one\nline two',
                    MIMEType: 'text/plain',
                    Attachments: [],
                },
            }),
        });
        const events = await (
            await fetch('/api/core/v5/events/origami-0?Trigger=Code')
        ).json();
        const event = events.Messages.find((item: any) => item.ID === 'draft-plain');
        expect(event?.Message).toMatchObject({
            Subject: 'Plain updated',
            MIMEType: 'text/plain',
        });
        expect(savedDrafts.get('draft-plain')?.draft?.composeMode).toBe('plain');
    });

    it('sends restored plain-text drafts with a plain-text body', async () => {
        savedDrafts.set('draft-plain-send', {
            accountId: 'acc-1',
            draft: {
                to: 'tea@tealzl.com',
                cc: '',
                bcc: '',
                subject: 'Plain send',
                html: 'line one\nline two',
                composeMode: 'plain',
            },
            attachments: [],
        });

        const response = await fetch('/api/mail/v4/messages/draft-plain-send', {
            method: 'POST',
            body: new FormData(),
        });
        expect(response.status).toBe(200);
        const sendCall = calls.find((call) => call.cmd === 'send_message');
        expect(sendCall?.args.draft).toMatchObject({
            html: '',
            text: 'line one\nline two',
        });
    });

    it('keeps drafts whose only content is markup such as an image', async () => {
        savedDrafts.set('draft-image-only', {
            accountId: 'acc-1',
            draft: { to: '', cc: '', bcc: '', subject: '', html: '<img src="https://example.com/pixel.png">' },
            attachments: [],
        });

        const list = await (await fetch('/api/mail/v4/messages?LabelID=8&PageSize=50')).json();
        expect(list.Messages.map((message: any) => message.ID)).toEqual(
            expect.arrayContaining([DRAFT_ID, 'draft-image-only'])
        );
    });

    it('skips persisted drafts whose account no longer exists', async () => {
        savedDrafts.set('draft-orphan', {
            accountId: 'removed-account',
            draft: { to: 'tea@tealzl.com', cc: '', bcc: '', subject: 'Orphan', html: '<p>Orphan</p>' },
            attachments: [],
        });

        const list = await (await fetch('/api/mail/v4/messages?LabelID=8&PageSize=50')).json();
        expect(list.Messages.map((message: any) => message.ID)).toEqual([DRAFT_ID]);
    });

    it('does not label local-only drafts as part of All Mail', async () => {
        const conversations = await (
            await fetch('/api/mail/v4/conversations?LabelID=8&PageSize=50')
        ).json();
        const labelIds = conversations.Conversations[0].Labels.map((label: any) => label.ID);
        expect(labelIds).toContain('8');
        expect(labelIds).not.toContain('5');
    });
});
