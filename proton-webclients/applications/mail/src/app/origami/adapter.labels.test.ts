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
            if (args.starredOnly) {
                return [
                    envelope(),
                    {
                        ...envelope(),
                        id: 'env-archived-starred',
                        mailboxId: 'archive',
                        subject: 'Archived starred',
                        threadId: 'thread-archived',
                        flags: ['Flagged'],
                        sources: [{ mailboxId: 'archive', serverUid: 301 }],
                    },
                ];
            }
            return (args.folderIds ?? []).some((id: string) => id === 'inbox' || id === 'archive')
                ? [envelope()]
                : [];
        case 'count_label_envelopes':
            if (args.starredOnly && args.unreadOnly) return 2;
            if (args.starredOnly) return 5;
            return (args.folderIds ?? []).some((id: string) => id === 'inbox' || id === 'archive') ? 1 : 0;
        case 'get_envelopes_by_ids': {
            const ids: string[] = args.ids ?? [];
            const result: any[] = [];
            if (ids.includes('env-local-label')) {
                result.push({
                    ...envelope(),
                    id: 'env-local-label',
                    mailboxId: 'archive',
                    subject: 'Archived labelled',
                    receivedAt: 1700000500,
                    flags: ['Flagged'],
                    sources: [{ mailboxId: 'archive', serverUid: 401 }],
                });
            }
            if (
                ids.includes('thread-1') ||
                ids.includes('origami-thread:db-1:thread-1') ||
                ids.includes('env-1')
            ) {
                result.push(envelope());
            }
            if (ids.includes('origami-mid:db-1:label-test@example.org')) {
                result.push({
                    ...envelope(),
                    id: 'env-moved',
                    mailboxId: 'archive',
                    subject: 'Moved labelled',
                    receivedAt: 1700001000,
                    threadId: 'thread-moved',
                    sources: [{ mailboxId: 'archive', serverUid: 501 }],
                });
            }
            return result;
        }
        default:
            return null;
    }
}

describe('Origami adapter label membership', () => {
    let originalFetch: typeof window.fetch;

    beforeAll(async () => {
        originalFetch = window.fetch;
        localStorage.setItem(
            'origami-pref-local-labels',
            JSON.stringify([{ id: 'work', name: 'Work', color: '#ff0000', order: 1 }])
        );
        localStorage.setItem(
            'origami-pref-label-assignments',
            JSON.stringify({ 'origami-label:work': ['env-local-label'] })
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

    it('lists Starred messages across all mail folders with server-side starred filtering', async () => {
        const response = await fetch(
            '/api/mail/v4/conversations?Page=0&PageSize=50&Limit=50&LabelID=10&Sort=Time&Desc=1'
        );
        const body = await response.json();
        expect(body.Conversations.map((c: any) => c.Subject)).toEqual(
            expect.arrayContaining(['Label test', 'Archived starred'])
        );
        const listCall = calls.find((call) => call.cmd === 'list_label_envelopes');
        expect(listCall?.args.folderIds).toEqual(
            expect.arrayContaining(['inbox', 'archive', 'sent', 'drafts'])
        );
        expect(listCall?.args.starredOnly).toBe(true);
    });

    it('reports real Starred total and unread counts from the core', async () => {
        const response = await fetch('/api/mail/v4/conversations/count');
        const body = await response.json();
        const starred = (body.Counts as any[]).find((row) => row.LabelID === '10');
        expect(starred.Total).toBe(5);
        expect(starred.Unread).toBe(2);
    });

    it('resolves local-label assignments outside the Inbox through the core', async () => {
        const response = await fetch(
            `/api/mail/v4/conversations?Page=0&PageSize=50&Limit=50&LabelID=${encodeURIComponent('origami-label:work')}&Sort=Time&Desc=1`
        );
        const body = await response.json();
        expect(body.Conversations.map((c: any) => c.Subject)).toEqual(['Archived labelled']);
        const lookup = calls.find((call) => call.cmd === 'get_envelopes_by_ids');
        expect(lookup?.args.ids).toEqual(['env-local-label']);
    });

    it('stores stable tokens for conversation and message labels so moves keep the label', async () => {
        const { setOrigamiPref } = await import('./adapter');
        setOrigamiPref('label-assignments', { 'origami-label:work': ['env-local-label'] });
        // Populate the adapter envelope cache through a normal list request.
        await fetch('/api/mail/v4/conversations?Page=0&PageSize=50&LabelID=5&Sort=Time&Desc=1');

        await fetch('/api/mail/v4/conversations/label', {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ IDs: ['thread-1'], LabelID: 'origami-label:work' }),
        });
        const assignments = JSON.parse(
            localStorage.getItem('origami-pref-label-assignments') || '{}'
        );
        const assigned = assignments['origami-label:work'];
        expect(assigned).toEqual(
            expect.arrayContaining(['origami-thread:db-1:thread-1'])
        );
        expect(assigned).not.toContain('thread-1');
        expect(assigned).not.toContain('env-1');
        expect(assigned).not.toContain('origami-mid:db-1:label-test@example.org');

        await fetch('/api/mail/v4/messages/label', {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ IDs: ['env-1'], LabelID: 'origami-label:work' }),
        });
        const updated = JSON.parse(
            localStorage.getItem('origami-pref-label-assignments') || '{}'
        );
        expect(updated['origami-label:work']).toEqual(
            expect.arrayContaining([
                'env-1',
                'origami-thread:db-1:thread-1',
                'origami-mid:db-1:label-test@example.org',
            ])
        );
        const labelled = await (
            await fetch(
                `/api/mail/v4/conversations?Page=0&PageSize=50&LabelID=${encodeURIComponent('origami-label:work')}&Sort=Time&Desc=1`
            )
        ).json();
        expect(labelled.Conversations.map((c: any) => c.Subject)).toEqual(
            expect.arrayContaining(['Moved labelled'])
        );

        await fetch('/api/mail/v4/conversations/unlabel', {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ IDs: ['thread-1'], LabelID: 'origami-label:work' }),
        });
        const afterUnlabel = JSON.parse(
            localStorage.getItem('origami-pref-label-assignments') || '{}'
        );
        expect(afterUnlabel['origami-label:work']).not.toContain('thread-1');
        expect(afterUnlabel['origami-label:work']).not.toContain(
            'origami-thread:db-1:thread-1'
        );
        // Message-level label remains until that message is unlabeled.
        expect(afterUnlabel['origami-label:work']).toEqual(
            expect.arrayContaining(['env-1', 'origami-mid:db-1:label-test@example.org'])
        );

        await fetch('/api/mail/v4/messages/unlabel', {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ IDs: ['env-1'], LabelID: 'origami-label:work' }),
        });
        const afterMessageUnlabel = JSON.parse(
            localStorage.getItem('origami-pref-label-assignments') || '{}'
        );
        expect(afterMessageUnlabel['origami-label:work']).not.toContain('env-1');
        expect(afterMessageUnlabel['origami-label:work']).not.toContain(
            'origami-mid:db-1:label-test@example.org'
        );

        await fetch('/api/mail/v4/messages/label', {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ IDs: ['env-1'], LabelID: 'origami-label:work' }),
        });
        const messageOnly = JSON.parse(
            localStorage.getItem('origami-pref-label-assignments') || '{}'
        );
        expect(messageOnly['origami-label:work']).toEqual(
            expect.arrayContaining(['env-1', 'origami-mid:db-1:label-test@example.org'])
        );
        expect(messageOnly['origami-label:work']).not.toContain(
            'origami-thread:db-1:thread-1'
        );
    });

});
