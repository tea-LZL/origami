const calls: { cmd: string; args: any }[] = [];

async function fakeInvoke(cmd: string, args: any = {}) {
    calls.push({ cmd, args });
    switch (cmd) {
        case 'list_accounts':
            return [{ id: 'acc-config', dbId: 'db-1', name: 'Tealzl', email: 'tealzl@purelymail.com' }];
        case 'list_folders':
            return [
                { id: 'inbox', accountId: 'db-1', name: 'INBOX', role: 'Inbox', total: 0, unread: 0, subscribed: true },
                { id: 'drafts', accountId: 'db-1', name: 'Drafts', role: 'Drafts', total: 0, unread: 0, subscribed: true },
                { id: 'sent', accountId: 'db-1', name: 'Sent', role: 'Sent', total: 0, unread: 0, subscribed: true },
            ];
        case 'storage_usage':
            return { usedBytes: 0 };
        case 'category_overrides':
        case 'category_counts':
            return [];
        case 'list_label_envelopes':
            return [];
        case 'count_label_envelopes':
            return 0;
        case 'list_correspondents':
            return [
                { name: 'Grace Hopper', addr: 'grace@example.com', sentCount: 4, lastSeen: 1700000000 },
                { name: null, addr: 'linus@example.com', sentCount: 1, lastSeen: 1600000000 },
                { name: null, addr: 'zero@example.com', sentCount: 7, lastSeen: 0 },
            ];
        case 'list_composer_drafts':
        case 'list_composer_draft_summaries':
            return [];
        case 'save_composer_draft':
        case 'sync_composer_draft':
        case 'delete_composer_draft':
            return null;
        case 'send_message':
            return { accepted: true };
        default:
            return null;
    }
}

describe('Origami adapter contacts', () => {
    let originalFetch: typeof window.fetch;

    beforeAll(async () => {
        originalFetch = window.fetch;
        localStorage.setItem(
            'origami-address-book',
            JSON.stringify([{ name: 'Ada Lovelace', addr: 'ada@example.com' }])
        );
        (window as any).__TAURI_INTERNALS__ = { invoke: fakeInvoke };
        const adapter = await import('./adapter');
        adapter.installOrigamiAdapter();
    });

    afterAll(() => {
        window.fetch = originalFetch;
        delete (window as any).__TAURI_INTERNALS__;
        localStorage.removeItem('origami-address-book');
    });

    beforeEach(() => {
        calls.length = 0;
        localStorage.setItem(
            'origami-address-book',
            JSON.stringify([{ name: 'Ada Lovelace', addr: 'ada@example.com' }])
        );
    });

    it('exposes saved contacts and correspondents to the contacts email API', async () => {
        const response = await fetch('/api/contacts/v4/contacts/emails?Page=0&PageSize=100');
        const body = await response.json();
        expect(body.Total).toBe(4);
        const byEmail = new Map(body.ContactEmails.map((row: any) => [row.Email, row]));
        expect(byEmail.get('ada@example.com')).toMatchObject({
            Email: 'ada@example.com',
            Name: 'Ada Lovelace',
            LabelIDs: [],
        });
        expect(byEmail.get('grace@example.com')).toMatchObject({
            Email: 'grace@example.com',
            Name: 'Grace Hopper',
        });
        expect(byEmail.get('linus@example.com')).toMatchObject({
            Email: 'linus@example.com',
            Name: 'linus@example.com',
        });
        expect(byEmail.get('zero@example.com')).toMatchObject({
            Email: 'zero@example.com',
            LastUsedTime: 7,
        });
        expect(byEmail.get('ada@example.com').ID).toBeTruthy();
        expect(Array.isArray(byEmail.get('ada@example.com').Type)).toBe(true);
        expect(calls.some((call) => call.cmd === 'list_correspondents')).toBe(true);
    });

    it('paginates contacts with global Order values', async () => {
        const first = await (
            await fetch('/api/contacts/v4/contacts/emails?Page=0&PageSize=2')
        ).json();
        expect(first.Total).toBe(4);
        expect(first.ContactEmails.map((row: any) => row.Order)).toEqual([0, 1]);
        const second = await (
            await fetch('/api/contacts/v4/contacts/emails?Page=1&PageSize=2')
        ).json();
        expect(second.Total).toBe(4);
        expect(second.ContactEmails.map((row: any) => row.Order)).toEqual([2, 3]);
    });

    it('filters by Email for contact key lookup', async () => {
        const response = await fetch(
            '/api/contacts/v4/contacts/emails?Email=grace%40example.com&Page=0&PageSize=100'
        );
        const body = await response.json();
        expect(body.ContactEmails.map((row: any) => row.Email)).toEqual(['grace@example.com']);
    });

    it('auto-saves recipients to the address book when sending', async () => {
        const create = await fetch('/api/mail/v4/messages', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                Message: {
                    ID: 'draft-contact-save',
                    AddressID: 'db-1',
                    Sender: { Name: 'Tealzl', Address: 'tealzl@purelymail.com' },
                    ToList: [{ Name: 'New Person', Address: 'new@example.com' }],
                    CCList: [],
                    BCCList: [],
                    Subject: 'Hello',
                    Body: '<p>Hi</p>',
                    Attachments: [],
                },
            }),
        });
        expect(create.status).toBe(200);
        const sent = await fetch('/api/mail/v4/messages/draft-contact-save', {
            method: 'POST',
            body: new FormData(),
        });
        expect(sent.status).toBe(200);
        const saved = JSON.parse(localStorage.getItem('origami-address-book') || '[]');
        expect(saved).toEqual(
            expect.arrayContaining([
                expect.objectContaining({ name: 'New Person', addr: 'new@example.com' }),
            ])
        );
    });
});
