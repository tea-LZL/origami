const folders = [
    { id: 'inbox', accountId: 'db-1', name: 'INBOX', role: 'Inbox', total: 1, unread: 0, subscribed: true },
    { id: 'archive', accountId: 'db-1', name: 'All Mail', role: 'Archive', total: 1, unread: 0, subscribed: true },
];

function envelope() {
    return {
        id: 'env-1',
        mailboxId: 'inbox',
        subject: 'Legacy labelled',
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
        sources: [{ mailboxId: 'inbox', serverUid: 101 }],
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
        case 'category_counts':
            return [];
        case 'list_label_envelopes':
            return [envelope()];
        case 'count_label_envelopes':
            return 1;
        case 'get_envelopes_by_ids': {
            const ids: string[] = args.ids ?? [];
            return ids.includes('origami-thread:db-1:thread-1') ? [envelope()] : [];
        }
        case 'resolve_legacy_label_threads':
            return [
                { threadId: 'thread-1', accountDbIds: ['db-1'] },
                { threadId: 'shared-thread', accountDbIds: ['db-1', 'db-2'] },
            ];
        default:
            return null;
    }
}

describe('Origami adapter legacy label migration', () => {
    let originalFetch: typeof window.fetch;

    beforeAll(async () => {
        originalFetch = window.fetch;
        localStorage.setItem(
            'origami-pref-local-labels',
            JSON.stringify([
                { id: 'work', name: 'Work', color: '#ff0000', order: 1 },
                { id: 'shared', name: 'Shared', color: '#00ff00', order: 2 },
            ])
        );
        localStorage.setItem(
            'origami-pref-label-assignments',
            JSON.stringify({
                'origami-label:work': ['thread-1'],
                'origami-label:shared': ['shared-thread'],
            })
        );
        (window as any).__TAURI_INTERNALS__ = { invoke: fakeInvoke };
        const adapter = await import('./adapter');
        adapter.installOrigamiAdapter();
    });

    afterAll(() => {
        window.fetch = originalFetch;
        delete (window as any).__TAURI_INTERNALS__;
        localStorage.removeItem('origami-pref-local-labels');
        localStorage.removeItem('origami-pref-label-assignments');
    });

    it('migrates legacy raw thread assignments against the store on a cold cache', async () => {
        // Deliberately do not preload any envelope page: loadState must migrate
        // via the store command before the label list is requested.
        const labelled = await (
            await fetch(
                '/api/mail/v4/conversations?Page=0&PageSize=50&LabelID=origami-label%3Awork&Sort=Time&Desc=1'
            )
        ).json();
        expect(labelled.Conversations.map((conversation: any) => conversation.Subject)).toEqual([
            'Legacy labelled',
        ]);
        const assignments = JSON.parse(
            localStorage.getItem('origami-pref-label-assignments') || '{}'
        );
        expect(assignments['origami-label:work']).toEqual(
            expect.arrayContaining(['origami-thread:db-1:thread-1'])
        );
        expect(assignments['origami-label:work']).not.toContain('thread-1');
        expect(assignments['origami-label:shared']).toEqual(
            expect.arrayContaining([
                'origami-thread:db-1:shared-thread',
                'origami-thread:db-2:shared-thread',
            ])
        );
        expect(assignments['origami-label:shared']).not.toContain('shared-thread');
    });
});
