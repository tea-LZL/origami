import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const calls: { cmd: string; args: any }[] = [];
let sidecarListener: ((event: any) => void) | null = null;
let mailFolders = [
    { id: 'inbox', accountId: 'db-1', name: 'INBOX', role: 'Inbox', total: 1, unread: 1, subscribed: true },
];
let outboxRows: any[] = [
    {
        id: 7,
        kind: 'Send',
        detail: 'Send a queued message',
        createdAt: 1700000000,
        attempts: 3,
        lastError: 'Connection refused',
        failedAt: 1700000010,
    },
];
let failListOutbox = false;
let failRetryOutbox = false;
let accountList = [
    { id: 'acc-config', dbId: 'db-1', name: 'Tealzl', email: 'tealzl@purelymail.com' },
];

async function fakeInvoke(cmd: string, args: any = {}) {
    calls.push({ cmd, args });
    switch (cmd) {
        case 'list_accounts':
            return accountList;
        case 'list_folders':
            return mailFolders;
        case 'storage_usage':
            return { usedBytes: 0 };
        case 'category_overrides':
            return [];
        case 'list_outbox':
            if (failListOutbox) throw new Error('outbox unavailable');
            return outboxRows;
        case 'retry_outbox':
            if (failRetryOutbox) throw new Error('SMTP backend unavailable');
            return null;
        case 'reopen_outbox_entry':
        case 'discard_outbox_entry':
            return null;
        default:
            return null;
    }
}

describe('Origami adapter sidecar events', () => {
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
        vi.resetModules();
        const adapter = await import('./adapter');
        adapter.installOrigamiAdapter();
        adapter.startOrigamiSidecarEvents();
    });

    afterAll(() => {
        window.fetch = originalFetch;
        delete (window as any).__ORIGAMI_SHELL__;
        delete (window as any).__TAURI_INTERNALS__;
    });

    beforeEach(() => {
        calls.length = 0;
        failListOutbox = false;
        failRetryOutbox = false;
        accountList = [
            { id: 'acc-config', dbId: 'db-1', name: 'Tealzl', email: 'tealzl@purelymail.com' },
        ];
        outboxRows = [
            {
                id: 7,
                kind: 'Send',
                detail: 'Send a queued message',
                createdAt: 1700000000,
                attempts: 3,
                lastError: 'Connection refused',
                failedAt: 1700000010,
            },
        ];
    });

    it('refreshes folders and notifies the mailbox when new mail sync events arrive', async () => {
        expect(sidecarListener).toBeTypeOf('function');
        let mailboxEvents = 0;
        const onMailboxChanged = () => {
            mailboxEvents += 1;
        };
        window.addEventListener('origami:mailbox-changed', onMailboxChanged);
        mailFolders = [
            { id: 'inbox', accountId: 'db-1', name: 'INBOX', role: 'Inbox', total: 2, unread: 2, subscribed: true },
        ];
        sidecarListener?.({
            type: 'newEnvelope',
            accountId: 'acc-config',
            folder: 'INBOX',
            envelope: { id: 'env-new' },
        });
        await new Promise((resolve) => setTimeout(resolve, 250));

        expect(calls.some((call) => call.cmd === 'list_folders')).toBe(true);
        expect(mailboxEvents).toBeGreaterThan(0);
        window.removeEventListener('origami:mailbox-changed', onMailboxChanged);
    });

    it('refreshes the mailbox and outbox after a resync event', async () => {
        expect(sidecarListener).toBeTypeOf('function');
        let mailboxEvents = 0;
        const onMailboxChanged = () => {
            mailboxEvents += 1;
        };
        window.addEventListener('origami:mailbox-changed', onMailboxChanged);
        calls.length = 0;
        sidecarListener?.({ type: 'resync' });
        await new Promise((resolve) => setTimeout(resolve, 250));
        expect(calls.some((call) => call.cmd === 'list_folders')).toBe(true);
        expect(calls.some((call) => call.cmd === 'list_outbox')).toBe(true);
        expect(mailboxEvents).toBeGreaterThan(0);
        window.removeEventListener('origami:mailbox-changed', onMailboxChanged);
    });

    it('surfaces failed async sends from the outbox and retries or discards them', async () => {
        const adapter = await import('./adapter');
        sidecarListener?.({
            type: 'sendFinished',
            accountId: 'acc-config',
            delivered: false,
            error: 'Connection refused',
        });
        await new Promise((resolve) => setTimeout(resolve, 200));
        await adapter.refreshOrigamiSendFailures('acc-config');

        const failures = adapter.getOrigamiSendFailures();
        expect(failures).toHaveLength(1);
        expect(failures[0]).toMatchObject({
            accountId: 'acc-config',
            entries: [
                expect.objectContaining({
                    id: 7,
                    kind: 'Send',
                    lastError: 'Connection refused',
                }),
            ],
        });

        calls.length = 0;
        await adapter.retryOrigamiSendFailure('acc-config', 7);
        expect(calls).toContainEqual(
            expect.objectContaining({
                cmd: 'retry_outbox',
                args: { accountId: 'acc-config', entryId: 7 },
            })
        );

        calls.length = 0;
        await adapter.discardOrigamiSendFailure('acc-config', 7);
        expect(calls).toContainEqual(
            expect.objectContaining({ cmd: 'discard_outbox_entry', args: { id: 7 } })
        );
    });

    it('keeps failed sends visible when a retry request errors', async () => {
        const adapter = await import('./adapter');
        await adapter.refreshOrigamiSendFailures('acc-config');
        expect(adapter.getOrigamiSendFailures()).toHaveLength(1);

        failRetryOutbox = true;
        outboxRows = [];
        calls.length = 0;
        await adapter.retryOrigamiSendFailure('acc-config', 7);
        expect(calls).toContainEqual(
            expect.objectContaining({
                cmd: 'retry_outbox',
                args: { accountId: 'acc-config', entryId: 7 },
            })
        );
        expect(adapter.getOrigamiSendFailures()[0]?.entries).toEqual([
            expect.objectContaining({ id: 7, lastError: 'Connection refused' }),
        ]);
    });

    it('drops failed sends for an account removed from the config', async () => {
        const adapter = await import('./adapter');
        await adapter.refreshOrigamiSendFailures('acc-config');
        expect(adapter.getOrigamiSendFailures()).toHaveLength(1);

        accountList = [];
        failListOutbox = true;
        await adapter.refreshOrigamiSendFailures('acc-config');
        expect(adapter.getOrigamiSendFailures()).toEqual([]);
    });

    it('keeps known failed sends when refreshing an account outbox fails', async () => {
        const adapter = await import('./adapter');
        await adapter.refreshOrigamiSendFailures('acc-config');
        expect(adapter.getOrigamiSendFailures()[0]?.entries).toHaveLength(1);

        failListOutbox = true;
        await adapter.refreshOrigamiSendFailures('acc-config');
        expect(adapter.getOrigamiSendFailures()[0]?.entries).toEqual([
            expect.objectContaining({ id: 7, lastError: 'Connection refused' }),
        ]);
    });
});
