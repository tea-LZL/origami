const folders = [
    { id: 'inbox', accountId: 'db-1', name: 'INBOX', role: 'Inbox', total: 4, unread: 0, subscribed: true },
];

let overrideRows: [string, string, string][] = [];
let originalFetch: typeof window.fetch;

const envelopes = [
    {
        id: 'env-1',
        mailboxId: 'inbox',
        subject: 'Get a personal loan up to R450K',
        from: [{ name: 'FNB', addr: 'FNB@noreply.fnb.co.za' }],
        to: [{ name: 'User', addr: 'user@example.org' }],
        receivedAt: 1700000400,
        date: null,
        flags: [],
        hasAttachment: false,
        size: 100,
        messageId: '<loan-1@example.org>',
        threadId: 'thread-1',
        keywords: [],
        sources: [{ mailboxId: 'inbox', serverUid: 1 }],
    },
    {
        id: 'env-2',
        mailboxId: 'inbox',
        subject: 'Get a personal loan up to R450K',
        from: [{ name: 'FNB', addr: 'fnb@noreply.fnb.co.za' }],
        to: [{ name: 'User', addr: 'user@example.org' }],
        receivedAt: 1700000300,
        date: null,
        flags: [],
        hasAttachment: false,
        size: 100,
        messageId: '<loan-2@example.org>',
        threadId: 'thread-2',
        keywords: [],
        sources: [{ mailboxId: 'inbox', serverUid: 2 }],
    },
    {
        id: 'env-3',
        mailboxId: 'inbox',
        subject: 'Your FNB home loan statement',
        from: [{ name: 'FNB', addr: 'fnb@noreply.fnb.co.za' }],
        to: [{ name: 'User', addr: 'user@example.org' }],
        receivedAt: 1700000200,
        date: null,
        flags: [],
        hasAttachment: false,
        size: 100,
        messageId: '<home-loan@example.org>',
        threadId: 'thread-3',
        keywords: [],
        sources: [{ mailboxId: 'inbox', serverUid: 3 }],
    },
    {
        id: 'env-4',
        mailboxId: 'inbox',
        subject: 'Get a personal loan up to R450K',
        from: [{ name: 'Other Bank', addr: 'loans@other.example' }],
        to: [{ name: 'User', addr: 'user@example.org' }],
        receivedAt: 1700000100,
        date: null,
        flags: [],
        hasAttachment: false,
        size: 100,
        messageId: '<other-loan@example.org>',
        threadId: 'thread-4',
        keywords: [],
        sources: [{ mailboxId: 'inbox', serverUid: 4 }],
    },
];

function normalizeSubject(subject: string) {
    return subject.trim().replace(/\s+/g, ' ').toLowerCase();
}

function upsert(scope: string, key: string, category: string) {
    overrideRows = overrideRows.filter((row) => !(row[0] === scope && row[1] === key));
    overrideRows.push([scope, key, category]);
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
            return overrideRows.map((row) => [...row]);
        case 'category_counts':
            return [];
        case 'list_label_envelopes':
            return envelopes;
        case 'count_label_envelopes':
            return envelopes.length;
        case 'set_category_overrides': {
            const category = String(args.category);
            for (const entry of args.entries ?? []) {
                if (!entry.conversationId) continue;
                const envelope = envelopes.find((item) =>
                    item.sources.some(
                        (source) =>
                            source.mailboxId === entry.folderId && source.serverUid === entry.serverUid
                    )
                );
                if (!envelope) continue;
                const sender = envelope.from[0].addr.toLowerCase();
                upsert('message', `db-1:${envelope.messageId.replace(/[<>]/g, '')}`, category);
                upsert('thread', `db-1:${entry.conversationId}`, category);
                upsert(
                    'subject',
                    `db-1:${sender}|${normalizeSubject(envelope.subject)}`,
                    category
                );
            }
            return args.entries?.length ?? 0;
        }
        case 'replace_category_overrides':
            overrideRows = (args.rows ?? []).map((row: any) => [String(row[0]), String(row[1]), String(row[2])]);
            return overrideRows.length;
        default:
            return null;
    }
}

describe('Origami adapter category rules', () => {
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
        overrideRows = [];
        calls.length = 0;
    });

    it('matches category rules by sender and subject, refreshes, and persists undo', async () => {
        const listLabels = async () => {
            const response = await fetch(
                '/api/mail/v4/conversations?Page=0&PageSize=50&Limit=50&LabelID=0&Sort=Time&Desc=1'
            );
            const body = await response.json();
            return Object.fromEntries(
                body.Conversations.map((conversation: any) => [
                    conversation.ID,
                    conversation.Labels.map((label: any) => label.ID),
                ])
            );
        };

        const before = await listLabels();
        expect(before['thread-1']).toEqual(expect.arrayContaining(['0', '24']));

        let events = 0;
        const onChange = () => {
            events += 1;
        };
        window.addEventListener('origami:category-overrides-changed', onChange);

        const moved = await fetch('/api/mail/v4/conversations/label', {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ IDs: ['thread-1'], LabelID: '21' }),
        });
        const movedBody = await moved.json();
        expect(movedBody.UndoToken?.Token).toEqual(expect.any(String));
        expect(events).toBe(1);
        expect(overrideRows.some(([scope]) => scope === 'subject')).toBe(true);

        const afterMove = await listLabels();
        expect(afterMove['thread-1']).toEqual(expect.arrayContaining(['0', '21']));
        expect(afterMove['thread-1']).not.toContain('24');
        expect(afterMove['thread-2']).toEqual(expect.arrayContaining(['0', '21']));
        expect(afterMove['thread-2']).not.toContain('24');
        expect(afterMove['thread-3']).toEqual(expect.arrayContaining(['0', '24']));
        expect(afterMove['thread-3']).not.toContain('21');
        expect(afterMove['thread-4']).toEqual(expect.arrayContaining(['0', '24']));
        expect(afterMove['thread-4']).not.toContain('21');

        const undone = await fetch('/api/mail/v4/undoactions', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ Token: movedBody.UndoToken.Token }),
        });
        const undoneBody = await undone.json();
        expect(undoneBody.Code).toBe(1000);
        expect(events).toBe(2);
        const replaceCall = calls.find((call) => call.cmd === 'replace_category_overrides');
        expect(replaceCall?.args.rows).toEqual([]);
        expect(overrideRows).toEqual([]);

        const afterUndo = await listLabels();
        expect(afterUndo['thread-1']).toEqual(expect.arrayContaining(['0', '24']));
        expect(afterUndo['thread-2']).toEqual(expect.arrayContaining(['0', '24']));

        window.removeEventListener('origami:category-overrides-changed', onChange);
    });
});
