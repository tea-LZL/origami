const folders = [
    { id: 'inbox', accountId: 'db-1', name: 'INBOX', role: 'Inbox', total: 100, unread: 2, subscribed: true },
    {
        id: 'archive',
        accountId: 'db-1',
        name: '[Gmail]/All Mail',
        role: 'Archive',
        total: 120,
        unread: 3,
        subscribed: true,
    },
    { id: 'sent', accountId: 'db-1', name: 'Sent', role: 'Sent', total: 10, unread: 0, subscribed: true },
    { id: 'drafts', accountId: 'db-1', name: 'Drafts', role: 'Drafts', total: 0, unread: 0, subscribed: true },
];

function envelope() {
    return {
        id: 'env-1',
        mailboxId: 'inbox',
        subject: 'Label test',
        from: [{ name: 'Sender', addr: 'sender@example.org' }],
        to: [{ name: 'User', addr: 'user@example.org' }],
        receivedAt: 1700000000,
        date: null,
        flags: [],
        hasAttachment: false,
        size: 100,
        messageId: '<label-test@example.org>',
        threadId: 'thread-1',
        keywords: [],
        // The core returns every retained physical copy, even for a
        // single-folder list query.
        sources: [
            { mailboxId: 'inbox', serverUid: 101 },
            { mailboxId: 'archive', serverUid: 201 },
        ],
    };
}

const calls: { cmd: string; args: any }[] = [];

async function fakeInvoke(cmd: string, args: any = {}) {
    calls.push({ cmd, args });
    switch (cmd) {
        case 'list_accounts':
            return [{ id: 'acc-1', dbId: 'db-1', name: 'Account', email: 'user@example.org' }];
        case 'list_folders':
            return folders;
        case 'storage_usage':
            return { usedBytes: 0 };
        case 'category_overrides':
            return [];
        case 'category_counts':
            return [];
        case 'list_label_envelopes':
            return (args.folderIds ?? []).some((id: string) => id === 'inbox' || id === 'archive')
                ? [envelope()]
                : [];
        case 'count_label_envelopes':
            return (args.folderIds ?? []).some((id: string) => id === 'inbox' || id === 'archive') ? 1 : 0;
        default:
            return null;
    }
}

describe('Origami adapter label membership', () => {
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
    });

    it('lists All Mail across folders and includes the All Mail label', async () => {
        const response = await fetch(
            '/api/mail/v4/conversations?Page=0&PageSize=50&Limit=50&LabelID=5&Sort=Time&Desc=1'
        );
        const body = await response.json();
        const labelIds = body.Conversations[0].Labels.map((label: any) => label.ID);
        expect(labelIds).toEqual(expect.arrayContaining(['0', '5', '6']));
        const listCall = calls.find((call) => call.cmd === 'list_label_envelopes');
        expect(listCall?.args.folderIds).toEqual(expect.arrayContaining(['inbox', 'archive', 'sent', 'drafts']));
    });

    it('keeps the Archive label on archived conversations', async () => {
        const response = await fetch(
            '/api/mail/v4/conversations?Page=0&PageSize=50&Limit=50&LabelID=6&Sort=Time&Desc=1'
        );
        const body = await response.json();
        const labelIds = body.Conversations[0].Labels.map((label: any) => label.ID);
        expect(labelIds).toEqual(expect.arrayContaining(['6']));
    });

    it('marks every physical copy read when resolving an action by Message-ID', async () => {
        let mailboxEvents = 0;
        const onMailboxChanged = () => {
            mailboxEvents += 1;
        };
        window.addEventListener('origami:mailbox-changed', onMailboxChanged);
        const response = await fetch('/api/mail/v4/messages/read', {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ IDs: ['label-test@example.org'] }),
        });
        expect(response.status).toBe(200);
        const flagCalls = calls.filter((call) => call.cmd === 'store_flags');
        expect(flagCalls.map((call) => call.args.folderId)).toEqual(
            expect.arrayContaining(['inbox', 'archive'])
        );
        expect(flagCalls.every((call) => call.args.flags.includes('Seen'))).toBe(true);
        expect(mailboxEvents).toBe(1);
        window.removeEventListener('origami:mailbox-changed', onMailboxChanged);
    });

    it('uses the distinct list count for All Mail counts instead of summing folders', async () => {
        const response = await fetch('/api/mail/v4/conversations/count');
        const body = await response.json();
        const allMail = (body.Counts as any[]).find((row) => row.LabelID === '5');
        expect(allMail.Total).toBe(1);
        expect(allMail.Unread).toBe(1);
    });
});
