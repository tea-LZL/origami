const savedDrafts = new Map<string, any>();
const calls: { cmd: string; args: any }[] = [];
let sendError: string | null = null;
let sidecarListener: ((event: any) => void) | null = null;
let lastEntryId = 0;
let autoSendSuccess = true;
let earlySendFailure = false;
let outboxRows: any[] = [];
const pendingSnapshots = new Map<number, any>();
let parentEnvelope: any = null;
let parentHeaders: any = null;
let failSaveDraft = false;

const folders = [
    { id: 'inbox', accountId: 'acc-1', name: 'Inbox', role: 'Inbox', total: 0, unread: 0, subscribed: true },
    { id: 'drafts', accountId: 'acc-1', name: 'Drafts', role: 'Drafts', total: 0, unread: 0, subscribed: true },
    { id: 'sent', accountId: 'acc-1', name: 'Sent', role: 'Sent', total: 0, unread: 0, subscribed: true },
];

async function fakeInvoke(cmd: string, args: any = {}) {
    calls.push({ cmd, args });
    switch (cmd) {
        case 'list_accounts':
            return [{ id: 'acc-config', dbId: 'acc-1', name: 'Tealzl', email: 'tealzl@purelymail.com' }];
        case 'list_folders':
            return folders;
        case 'list_outbox':
            return outboxRows;
        case 'list_unified_inbox':
            return parentEnvelope ? [parentEnvelope] : [];
        case 'get_message_any':
            if (
                parentEnvelope &&
                Array.isArray(args.sources) &&
                args.sources.some(
                    (source: any) =>
                        source.mailboxId === parentEnvelope.sources[0].mailboxId &&
                        source.serverUid === parentEnvelope.sources[0].serverUid
                )
            ) {
                return {
                    envelope: parentEnvelope,
                    headers: parentHeaders ?? {},
                    html: '<p>Parent</p>',
                    attachments: [],
                    parts: [],
                    parseWarnings: [],
                    verificationCode: null,
                };
            }
            return null;
        case 'list_send_snapshots':
            return [...pendingSnapshots.entries()].map(([entryId, snapshot]) => ({
                entryId,
                snapshot,
            }));
        case 'save_send_snapshot':
            pendingSnapshots.set(Number(args.entryId), args.snapshot);
            return null;
        case 'delete_send_snapshot':
            pendingSnapshots.delete(Number(args.entryId));
            return null;
        case 'storage_usage':
            return { usedBytes: 0 };
        case 'category_overrides':
            return [];
        case 'save_composer_draft':
            if (failSaveDraft) throw new Error('disk full');
            savedDrafts.set(args.id, args.draft);
            return null;
        case 'list_composer_drafts':
            return [...savedDrafts.entries()].map(([id, draft]) => ({ id, draft }));
        case 'delete_composer_draft':
            savedDrafts.delete(args.id);
            return null;
        case 'send_message': {
            if (sendError) throw new Error(sendError);
            const entryId = ++lastEntryId;
            if (earlySendFailure) {
                earlySendFailure = false;
                sidecarListener?.({
                    type: 'sendFinished',
                    accountId: 'acc-config',
                    entryId,
                    delivered: false,
                    terminal: true,
                    error: 'Immediate failure',
                });
            } else if (autoSendSuccess) {
                sidecarListener?.({
                    type: 'sendFinished',
                    accountId: 'acc-config',
                    entryId,
                    delivered: true,
                    terminal: false,
                    error: null,
                });
            }
            return { accepted: true, entryId };
        }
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
        (window as any).__ORIGAMI_SHELL__ = {
            onSidecarEvent(listener: (event: any) => void) {
                sidecarListener = listener;
                return () => {
                    sidecarListener = null;
                };
            },
        };
        (window as any).__TAURI_INTERNALS__ = { invoke: fakeInvoke };
        const adapter = await import('./adapter');
        adapter.installOrigamiAdapter();
    });

    afterAll(() => {
        window.fetch = originalFetch;
        delete (window as any).__TAURI_INTERNALS__;
        delete (window as any).__ORIGAMI_SHELL__;
    });

    beforeEach(() => {
        calls.length = 0;
        sendError = null;
        autoSendSuccess = true;
        earlySendFailure = false;
        outboxRows = [];
        pendingSnapshots.clear();
        parentEnvelope = null;
        parentHeaders = null;
        failSaveDraft = false;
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

    it('rejects sending when message expiration cannot be honored instead of silently dropping it', async () => {
        const draft = await createDraft('draft-expiration', '<p>Expiring</p>');
        const form = new FormData();
        form.append('ExpiresIn', '3600');
        const response = await fetch(`/api/mail/v4/messages/${draft.ID}`, {
            method: 'POST',
            body: form,
        });
        expect(response.status).toBe(422);
        const result = await response.json();
        expect(result.Error).toMatch(/expiration/i);
        expect(calls.some((call) => call.cmd === 'send_message')).toBe(false);
        expect(savedDrafts.has(draft.ID)).toBe(true);
    });

    it('rejects unsupported password, read-receipt, and public-key flags on send', async () => {
        const draft = await createDraft('draft-unsupported-flags', '<p>Options</p>');
        await fetch(`/api/mail/v4/messages/${draft.ID}`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                Message: {
                    ...draft,
                    Flags: 4 | 65536 | 131072,
                },
            }),
        });
        const response = await fetch(`/api/mail/v4/messages/${draft.ID}`, {
            method: 'POST',
            body: new FormData(),
        });
        expect(response.status).toBe(422);
        const result = await response.json();
        expect(result.Error).toMatch(/password/i);
        expect(result.Error).toMatch(/read receipt/i);
        expect(result.Error).toMatch(/public key/i);
        expect(calls.some((call) => call.cmd === 'send_message')).toBe(false);
        expect(savedDrafts.has(draft.ID)).toBe(true);
    });

    it('restores an editable draft when a queued send fails terminally', async () => {
        expect(sidecarListener).toBeTypeOf('function');
        autoSendSuccess = false;
        const draft = await createDraft('draft-late-failure', '<p>Later failure</p>');
        const response = await fetch(`/api/mail/v4/messages/${draft.ID}`, {
            method: 'POST',
            body: new FormData(),
        });
        expect(response.status).toBe(200);
        expect(savedDrafts.has(draft.ID)).toBe(false);
        expect(lastEntryId).toBeGreaterThan(0);

        // A transient failure must not restore the draft while the outbox will retry it.
        sidecarListener?.({
            type: 'sendFinished',
            accountId: 'acc-config',
            entryId: lastEntryId,
            delivered: false,
            terminal: false,
            error: 'Temporary failure',
        });
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(
            [...savedDrafts.keys()].some((id) => id.startsWith('draft-late-failure'))
        ).toBe(false);

        sidecarListener?.({
            type: 'sendFinished',
            accountId: 'acc-config',
            entryId: lastEntryId,
            delivered: false,
            terminal: true,
            error: 'Connection refused',
        });
        await new Promise((resolve) => setTimeout(resolve, 100));

        const restored = [...savedDrafts.entries()].find(([id]) => id.startsWith('draft-late-failure'));
        expect(restored).toBeTruthy();
        expect(restored?.[1]).toMatchObject({
            draft: expect.objectContaining({
                subject: 'Inline image test',
                html: '<p>Later failure</p>',
                to: 'tea@tealzl.com',
            }),
        });
    });

    it('restores the draft when the terminal failure event arrives before the send response', async () => {
        autoSendSuccess = false;
        earlySendFailure = true;
        const draft = await createDraft('draft-early-failure', '<p>Early failure</p>');
        const response = await fetch(`/api/mail/v4/messages/${draft.ID}`, {
            method: 'POST',
            body: new FormData(),
        });
        expect(response.status).toBe(200);
        await new Promise((resolve) => setTimeout(resolve, 100));
        const restored = [...savedDrafts.entries()].find(([id]) =>
            id.startsWith('draft-early-failure')
        );
        expect(restored).toBeTruthy();
        expect(restored?.[1]).toMatchObject({
            draft: expect.objectContaining({ html: '<p>Early failure</p>' }),
        });
    });

    it('persists password and expiration draft options from composer saves', async () => {
        const draft = await createDraft('draft-options-save', '<p>Options</p>');
        const expiration = new Date(Date.now() + 3_600_000).toISOString();
        await fetch(`/api/mail/v4/messages/${draft.ID}`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                Message: {
                    ...draft,
                    Flags: 4 | 65536 | 131072,
                    OrigamiPassword: 'secret',
                    OrigamiPasswordHint: 'hint',
                    OrigamiExpiresIn: expiration,
                },
            }),
        });
        expect(savedDrafts.get(draft.ID)?.draft).toMatchObject({
            flags: 4 | 65536 | 131072,
            password: 'secret',
            passwordHint: 'hint',
            expiresIn: expiration,
        });
    });

    it('updates an existing expiration date and prefers it over the stale value after reload', async () => {
        const draft = await createDraft('draft-expiration-update', '<p>Expiring</p>');
        const first = new Date(Date.now() + 3_600_000).toISOString();
        const second = new Date(Date.now() + 7_200_000).toISOString();
        await fetch(`/api/mail/v4/messages/${draft.ID}`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                Message: { ...draft, Flags: 4, OrigamiExpiresIn: first },
            }),
        });
        await fetch(`/api/mail/v4/messages/${draft.ID}`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                Message: { ...draft, Flags: 4, OrigamiExpiresIn: second },
            }),
        });
        const saved = savedDrafts.get(draft.ID);
        expect(saved?.draft.expiresIn).toBe(second);
        expect(saved?.draft.expirationTime).toBe(Math.floor(new Date(second).getTime() / 1000));
        savedDrafts.set('draft-expiration-reload', saved);
        const reloaded = await (
            await fetch('/api/mail/v4/messages/draft-expiration-reload')
        ).json();
        expect(reloaded.Message.ExpirationTime).toBe(
            Math.floor(new Date(second).getTime() / 1000)
        );
    });

    it('persists security/expiration options across draft reload and still rejects sending them', async () => {
        savedDrafts.set('draft-persisted-protected', {
            accountId: 'acc-config',
            draft: {
                to: 'tea@tealzl.com',
                cc: '',
                bcc: '',
                subject: 'Protected',
                html: '<p>Protected</p>',
                composeMode: 'rich',
                flags: 4 | 65536 | 131072,
                expirationTime: 2000000000,
            },
            attachments: [],
        });
        const loaded = await (await fetch('/api/mail/v4/messages/draft-persisted-protected')).json();
        expect(loaded.Message).toMatchObject({
            Flags: 4 | 65536 | 131072,
            ExpirationTime: 2000000000,
        });
        const response = await fetch('/api/mail/v4/messages/draft-persisted-protected', {
            method: 'POST',
            body: new FormData(),
        });
        expect(response.status).toBe(422);
        const result = await response.json();
        expect(result.Error).toMatch(/password/i);
        expect(result.Error).toMatch(/read receipt/i);
        expect(result.Error).toMatch(/public key/i);
        expect(result.Error).toMatch(/expiration/i);
        expect(calls.some((call) => call.cmd === 'send_message')).toBe(false);
    });

    it('clears persisted security options when the composer sends explicit nulls', async () => {
        const draft = await createDraft('draft-options-clear', '<p>Options</p>');
        const expiration = new Date(Date.now() + 3_600_000).toISOString();
        await fetch(`/api/mail/v4/messages/${draft.ID}`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                Message: {
                    ...draft,
                    Flags: 4,
                    OrigamiPassword: 'secret',
                    OrigamiPasswordHint: 'hint',
                    OrigamiExpiresIn: expiration,
                },
            }),
        });
        await fetch(`/api/mail/v4/messages/${draft.ID}`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                Message: {
                    ...draft,
                    Flags: 0,
                    OrigamiPassword: null,
                    OrigamiPasswordHint: null,
                    OrigamiExpiresIn: null,
                },
            }),
        });
        expect(savedDrafts.get(draft.ID)?.draft).toMatchObject({
            flags: 0,
            password: null,
            passwordHint: null,
            expiresIn: null,
            expirationTime: 0,
        });
        const send = await fetch(`/api/mail/v4/messages/${draft.ID}`, {
            method: 'POST',
            body: new FormData(),
        });
        expect(send.status).toBe(200);
    });

    it('correlates two in-flight sends so a failure restores the matching draft', async () => {
        autoSendSuccess = false;
        const firstEntryId = lastEntryId + 1;
        const secondEntryId = lastEntryId + 2;
        const first = await createDraft('draft-first', '<p>First</p>');
        const second = await createDraft('draft-second', '<p>Second</p>');
        await fetch(`/api/mail/v4/messages/${first.ID}`, { method: 'POST', body: new FormData() });
        await fetch(`/api/mail/v4/messages/${second.ID}`, { method: 'POST', body: new FormData() });
        expect(lastEntryId).toBe(secondEntryId);

        sidecarListener?.({
            type: 'sendFinished',
            accountId: 'acc-config',
            entryId: firstEntryId,
            delivered: true,
            terminal: false,
            error: null,
        });
        sidecarListener?.({
            type: 'sendFinished',
            accountId: 'acc-config',
            entryId: secondEntryId,
            delivered: false,
            terminal: true,
            error: 'Second failed',
        });
        await new Promise((resolve) => setTimeout(resolve, 100));
        const restored = [...savedDrafts.entries()].filter(([id]) => id.includes('-failed'));
        expect(restored).toHaveLength(1);
        expect(restored[0][0]).toContain('draft-second');
        expect(restored[0][1]).toMatchObject({
            draft: expect.objectContaining({ html: '<p>Second</p>' }),
        });
    });

    it('restores the draft snapshot when a failed send is discovered by an outbox refresh', async () => {
        autoSendSuccess = false;
        const adapter = await import('./adapter');
        const draft = await createDraft('draft-refresh-failure', '<p>Found on refresh</p>');
        await fetch(`/api/mail/v4/messages/${draft.ID}`, { method: 'POST', body: new FormData() });
        expect(pendingSnapshots.has(lastEntryId)).toBe(true);

        outboxRows = [
            {
                id: lastEntryId,
                kind: 'Send',
                detail: 'Send a queued message',
                createdAt: 1700000000,
                attempts: 5,
                lastError: 'Connection refused',
                failedAt: 1700000010,
            },
        ];
        await adapter.refreshOrigamiSendFailures('acc-config');
        await new Promise((resolve) => setTimeout(resolve, 100));
        const restored = [...savedDrafts.entries()].find(([id]) =>
            id.startsWith('draft-refresh-failure')
        );
        expect(restored).toBeTruthy();
        expect(restored?.[1]).toMatchObject({
            draft: expect.objectContaining({ html: '<p>Found on refresh</p>' }),
        });
        expect(pendingSnapshots.has(lastEntryId)).toBe(false);
    });

    it('drops durable snapshots whose outbox entry finished while the renderer was closed', async () => {
        autoSendSuccess = false;
        const adapter = await import('./adapter');
        const draft = await createDraft('draft-finished-offline', '<p>Sent while closed</p>');
        await fetch(`/api/mail/v4/messages/${draft.ID}`, { method: 'POST', body: new FormData() });
        const entryId = lastEntryId;
        expect(pendingSnapshots.has(entryId)).toBe(true);
        outboxRows = [];
        await adapter.refreshOrigamiSendFailures();
        await new Promise((resolve) => setTimeout(resolve, 100));
        expect(pendingSnapshots.has(entryId)).toBe(false);
    });

    it('keeps the snapshot and retries restoration when drafting the restored copy fails', async () => {
        autoSendSuccess = false;
        const adapter = await import('./adapter');
        const draft = await createDraft('draft-restore-fail', '<p>Keep me</p>');
        await fetch(`/api/mail/v4/messages/${draft.ID}`, { method: 'POST', body: new FormData() });
        const entryId = lastEntryId;
        failSaveDraft = true;
        sidecarListener?.({
            type: 'sendFinished',
            accountId: 'acc-config',
            entryId,
            delivered: false,
            terminal: true,
            error: 'Terminal failure',
        });
        await new Promise((resolve) => setTimeout(resolve, 100));
        expect(pendingSnapshots.has(entryId)).toBe(true);
        expect(
            [...savedDrafts.keys()].some((id) => id.startsWith('draft-restore-fail'))
        ).toBe(false);

        failSaveDraft = false;
        outboxRows = [
            {
                id: entryId,
                kind: 'Send',
                detail: 'Send a queued message',
                createdAt: 1700000000,
                attempts: 5,
                lastError: 'Terminal failure',
                failedAt: 1700000010,
            },
        ];
        await adapter.refreshOrigamiSendFailures('acc-config');
        await new Promise((resolve) => setTimeout(resolve, 100));
        expect(pendingSnapshots.has(entryId)).toBe(false);
        expect(
            [...savedDrafts.entries()].some(
                ([id, record]) =>
                    id.startsWith('draft-restore-fail') && record?.draft?.html === '<p>Keep me</p>'
            )
        ).toBe(true);
    });

    it('rewrites restored attachment metadata so attachments can be fetched immediately', async () => {
        autoSendSuccess = false;
        const draft = await createDraft('draft-restored-attachment', '<p>Attachment</p>');
        const fd = new FormData();
        fd.append('Filename', 'pic.png');
        fd.append('MessageID', draft.ID);
        fd.append('MIMEType', 'image/png');
        fd.append('DataPacket', new File([new Uint8Array([1, 2, 3])], 'pic.png', { type: 'image/png' }));
        await fetch('/api/mail/v4/attachments', { method: 'POST', body: fd });
        await fetch(`/api/mail/v4/messages/${draft.ID}`, { method: 'POST', body: new FormData() });
        const entryId = lastEntryId;
        sidecarListener?.({
            type: 'sendFinished',
            accountId: 'acc-config',
            entryId,
            delivered: false,
            terminal: true,
            error: 'Attachment send failed',
        });
        await new Promise((resolve) => setTimeout(resolve, 100));
        const restoredId = [...savedDrafts.keys()].find((id) =>
            id.startsWith('draft-restored-attachment')
        );
        expect(restoredId).toBeTruthy();
        const restored = await (
            await fetch(`/api/mail/v4/messages/${encodeURIComponent(restoredId!)}`)
        ).json();
        const attachmentId = restored.Message.Attachments[0].ID;
        expect(attachmentId).toContain(restoredId);
        const attachmentResponse = await fetch(
            `/api/mail/v4/attachments/${encodeURIComponent(attachmentId)}`
        );
        expect(attachmentResponse.status).toBe(200);
        expect([...new Uint8Array(await attachmentResponse.arrayBuffer())]).toEqual([1, 2, 3]);
    });

    it('removes the restored draft when a retried failed send later succeeds', async () => {
        autoSendSuccess = false;
        const draft = await createDraft('draft-retry-success', '<p>Retry me</p>');
        await fetch(`/api/mail/v4/messages/${draft.ID}`, { method: 'POST', body: new FormData() });
        const entryId = lastEntryId;
        sidecarListener?.({
            type: 'sendFinished',
            accountId: 'acc-config',
            entryId,
            delivered: false,
            terminal: true,
            error: 'Temporary terminal failure',
        });
        await new Promise((resolve) => setTimeout(resolve, 100));
        const restored = [...savedDrafts.keys()].find((id) =>
            id.startsWith('draft-retry-success')
        );
        expect(restored).toBeTruthy();

        calls.length = 0;
        sidecarListener?.({
            type: 'sendFinished',
            accountId: 'acc-config',
            entryId,
            delivered: true,
            terminal: false,
            error: null,
        });
        await new Promise((resolve) => setTimeout(resolve, 100));
        expect(savedDrafts.has(restored!)).toBe(false);
        expect(calls).toContainEqual(
            expect.objectContaining({
                cmd: 'delete_composer_draft',
                args: { id: restored },
            })
        );
    });

    it('derives reply threading headers from the composer ParentID', async () => {
        parentEnvelope = {
            id: 'parent-env',
            mailboxId: 'inbox',
            subject: 'Parent',
            from: [{ name: 'Alice', addr: 'alice@example.org' }],
            to: [{ name: 'Tealzl', addr: 'tealzl@purelymail.com' }],
            receivedAt: 1700000000,
            date: null,
            flags: ['Seen'],
            hasAttachment: false,
            size: 100,
            messageId: 'parent@example.org',
            threadId: 'thread-parent',
            keywords: [],
            sources: [{ mailboxId: 'inbox', serverUid: 900 }],
        };
        parentHeaders = {
            messageId: 'parent@example.org',
            inReplyTo: ['root@example.org'],
            references: ['root@example.org'],
        };
        await fetch('/api/mail/v4/messages/parent-env');
        const response = await fetch('/api/mail/v4/messages', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                Action: 0,
                ParentID: 'parent-env',
                Message: {
                    ID: 'draft-reply-threading',
                    AddressID: 'acc-1',
                    Sender: { Name: 'Tealzl', Address: 'tealzl@purelymail.com' },
                    ToList: [{ Name: 'Alice', Address: 'alice@example.org' }],
                    CCList: [],
                    BCCList: [],
                    Subject: 'Re: Parent',
                    Body: '<p>Reply</p>',
                    Attachments: [],
                },
            }),
        });
        expect(response.status).toBe(200);
        expect(savedDrafts.get('draft-reply-threading')?.threading).toEqual({
            inReplyTo: 'parent@example.org',
            references: ['root@example.org', 'parent@example.org'],
        });
        await fetch('/api/mail/v4/messages/draft-reply-threading', {
            method: 'POST',
            body: new FormData(),
        });
        const sendCall = calls.find((call) => call.cmd === 'send_message');
        expect(sendCall?.args.draft).toMatchObject({
            inReplyTo: 'parent@example.org',
            references: ['root@example.org', 'parent@example.org'],
        });
    });

    it('can send a draft that only exists in the persisted drafts store', async () => {
        savedDrafts.set('draft-persisted', {
            accountId: 'acc-config',
            draft: {
                to: 'tea@tealzl.com',
                cc: 'lodashtea@gmail.com',
                bcc: '',
                subject: 'Persisted',
                html: '<p>Persisted</p>',
            },
            attachments: [{ name: 'pic.png', mime: 'image/png', dataBase64: 'AQID', contentId: 'persisted@test' }],
            threading: {
                inReplyTo: '<parent@example.org>',
                references: ['<root@example.org>', '<parent@example.org>'],
            },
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
        expect(sendCall?.args.draft).toMatchObject({
            inReplyTo: 'parent@example.org',
            references: ['root@example.org', 'parent@example.org'],
        });
    });
});
