const folders = [
    { id: 'inbox', accountId: 'db-1', name: 'Inbox', role: 'Inbox', total: 1, unread: 0, subscribed: true },
    { id: 'spam', accountId: 'db-1', name: 'Spam', role: 'Junk', total: 0, unread: 0, subscribed: true },
    { id: 'trash', accountId: 'db-1', name: 'Trash', role: 'Trash', total: 0, unread: 0, subscribed: true },
];

let messageLocation = 'inbox';
let messageUid = 101;
let originalFetch: typeof window.fetch;

function envelope() {
    return {
        id: 'env-1',
        mailboxId: messageLocation,
        subject: 'Move me to spam',
        from: [{ name: 'Sender', addr: 'sender@example.org' }],
        to: [{ name: 'User', addr: 'user@example.org' }],
        receivedAt: 1700000000,
        date: null,
        flags: [],
        hasAttachment: false,
        size: 100,
        messageId: '<move-me@example.org>',
        threadId: 'thread-1',
        keywords: [],
        sources: [{ mailboxId: messageLocation, serverUid: messageUid }],
    };
}

async function fakeInvoke(cmd: string, args: any = {}) {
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
            return (args.folderIds ?? []).includes(messageLocation) ? [envelope()] : [];
        case 'count_label_envelopes':
            return (args.folderIds ?? []).includes(messageLocation) ? 1 : 0;
        case 'move_messages': {
            if (args.folderId !== messageLocation || !(args.serverUids ?? []).includes(messageUid)) {
                return [];
            }
            const newUid = args.destinationFolderId === 'spam' ? 501 : 601;
            const moved = [[messageUid, newUid]];
            messageLocation = args.destinationFolderId;
            messageUid = newUid;
            return moved;
        }
        case 'store_flags':
        case 'prefetch_display':
        case 'prefetch_messages':
        case 'proxy_remote_image':
            return null;
        default:
            return null;
    }
}

describe('Origami adapter undo support', () => {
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
        messageLocation = 'inbox';
        messageUid = 101;
    });

    it('returns an undo token for moving to spam and restores the message on undo', async () => {
        const list = await fetch('/api/mail/v4/messages?LabelID=0&PageSize=50');
        expect(list.status).toBe(200);

        const moved = await fetch('/api/mail/v4/messages/label', {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ IDs: ['env-1'], LabelID: '4', SpamAction: 0 }),
        });
        const movedBody = await moved.json();
        expect(movedBody.Code).toBe(1000);
        expect(movedBody.UndoToken?.Token).toEqual(expect.any(String));
        expect(messageLocation).toBe('spam');
        expect(messageUid).toBe(501);

        const undone = await fetch('/api/mail/v4/undoactions', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ Token: movedBody.UndoToken.Token }),
        });
        const undoneBody = await undone.json();
        expect(undoneBody.Code).toBe(1000);
        expect(messageLocation).toBe('inbox');
        expect(messageUid).toBe(601);
    });

    it('answers explicit event refreshes without waiting for the long poll', async () => {
        const result = await Promise.race([
            fetch('/api/core/v5/events/origami-0?Trigger=Code').then((response) => response.json()),
            new Promise((_, reject) => setTimeout(() => reject(new Error('event call timed out')), 200)),
        ]);
        expect((result as any).Code).toBe(1000);
    });
});
