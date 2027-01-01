const baseState = {
    supported: true,
    status: 'idle',
    currentVersion: '0.12.2',
    latestVersion: null,
    releaseUrl: null,
    packageName: null,
    downloaded: 0,
    total: 0,
    error: null,
    command: null,
    dismissed: false,
};

function makeBridge(overrides: Record<string, any> = {}) {
    let listener: ((state: any) => void) | undefined;
    const bridge = {
        getUpdateState: vi.fn(() => Promise.resolve(baseState)),
        checkForUpdates: vi.fn(() =>
            Promise.resolve({ ...baseState, status: 'available', latestVersion: '0.13.0' }),
        ),
        installUpdate: vi.fn(() =>
            Promise.resolve({ ...baseState, status: 'installed', latestVersion: '0.13.0' }),
        ),
        dismissUpdate: vi.fn(() => Promise.resolve({ ...baseState, dismissed: true })),
        restartApp: vi.fn(() => Promise.resolve()),
        copyText: vi.fn(() => Promise.resolve(true)),
        openExternal: vi.fn(() => Promise.resolve(true)),
        onUpdateState: vi.fn((next: (state: any) => void) => {
            listener = next;
        }),
        ...overrides,
    };
    return {
        bridge,
        emit: (state: any) => listener?.(state),
    };
}

describe('Origami update adapter bridge', () => {
    beforeEach(() => {
        vi.resetModules();
        delete (window as any).__ORIGAMI_SHELL__;
    });

    afterEach(() => {
        delete (window as any).__ORIGAMI_SHELL__;
    });

    it('stays inert without the Electron shell bridge', async () => {
        const adapter = await import('./adapter');
        adapter.startOrigamiUpdates();

        expect(adapter.getOrigamiUpdateState()).toMatchObject({
            supported: false,
            status: 'unavailable',
        });
        await expect(adapter.checkOrigamiUpdates()).resolves.toMatchObject({
            supported: false,
            status: 'unavailable',
        });
    });

    it('starts the background check once and receives pushed states', async () => {
        const { bridge, emit } = makeBridge();
        (window as any).__ORIGAMI_SHELL__ = bridge;
        const adapter = await import('./adapter');
        const listener = vi.fn();
        const unsubscribe = adapter.subscribeOrigamiUpdateState(listener);

        adapter.startOrigamiUpdates();
        adapter.startOrigamiUpdates();
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(bridge.onUpdateState).toHaveBeenCalledTimes(1);
        expect(bridge.getUpdateState).toHaveBeenCalledTimes(1);
        expect(bridge.checkForUpdates).toHaveBeenCalledTimes(1);
        expect(bridge.checkForUpdates).toHaveBeenCalledWith({ background: true });
        expect(adapter.getOrigamiUpdateState()).toMatchObject({
            supported: true,
            status: 'available',
            latestVersion: '0.13.0',
        });

        emit({ ...baseState, status: 'downloading', downloaded: 5, total: 10 });
        expect(adapter.getOrigamiUpdateState()).toMatchObject({
            status: 'downloading',
            downloaded: 5,
            total: 10,
        });
        expect(listener).toHaveBeenCalled();

        unsubscribe();
        emit({ ...baseState, status: 'failed', error: 'boom' });
        expect(adapter.getOrigamiUpdateState().status).toBe('failed');
    });

    it('keeps the manual checking state for at least one second', async () => {
        vi.useFakeTimers();
        try {
            const { bridge, emit } = makeBridge();
            (window as any).__ORIGAMI_SHELL__ = bridge;
            const adapter = await import('./adapter');

            const promise = adapter.checkOrigamiUpdates();
            expect(adapter.getOrigamiUpdateState()).toMatchObject({
                supported: true,
                status: 'checking',
            });

            emit({ ...baseState, status: 'available', latestVersion: '0.13.0' });
            await vi.advanceTimersByTimeAsync(999);
            expect(adapter.getOrigamiUpdateState().status).toBe('checking');

            await vi.advanceTimersByTimeAsync(1);
            await expect(promise).resolves.toMatchObject({
                status: 'available',
                latestVersion: '0.13.0',
            });
        } finally {
            vi.useRealTimers();
        }
    });

    it('swallows startup failures and reports manual check/install errors', async () => {
        const { bridge } = makeBridge({
            getUpdateState: vi.fn(() => Promise.reject(new Error('offline'))),
            checkForUpdates: vi.fn(() => Promise.reject(new Error('offline'))),
            installUpdate: vi.fn(() => Promise.reject(new Error('denied'))),
        });
        (window as any).__ORIGAMI_SHELL__ = bridge;
        const adapter = await import('./adapter');

        adapter.startOrigamiUpdates();
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(adapter.getOrigamiUpdateState()).toMatchObject({
            supported: false,
            status: 'unavailable',
        });

        const checked = await adapter.checkOrigamiUpdates();
        expect(checked.status).toBe('failed');
        expect(checked.error).toContain('offline');

        const installed = await adapter.installOrigamiUpdate();
        expect(installed.status).toBe('failed');
        expect(installed.error).toContain('denied');
    });

    it('forwards check, install, dismiss, restart, copy, and open actions', async () => {
        const { bridge } = makeBridge();
        (window as any).__ORIGAMI_SHELL__ = bridge;
        const adapter = await import('./adapter');

        await adapter.checkOrigamiUpdates();
        expect(bridge.checkForUpdates).toHaveBeenCalledWith({});

        await adapter.installOrigamiUpdate();
        expect(bridge.installUpdate).toHaveBeenCalledTimes(1);

        await adapter.dismissOrigamiUpdate();
        expect(bridge.dismissUpdate).toHaveBeenCalledTimes(1);

        await adapter.restartOrigami();
        expect(bridge.restartApp).toHaveBeenCalledTimes(1);

        await expect(adapter.copyOrigamiUpdateCommand("sudo pacman -U '/tmp/x'")).resolves.toBe(true);
        expect(bridge.copyText).toHaveBeenCalledWith("sudo pacman -U '/tmp/x'");

        await expect(
            adapter.openOrigamiRelease('https://github.com/tea-LZL/origami/releases/tag/v0.13.0'),
        ).resolves.toBe(true);
        expect(bridge.openExternal).toHaveBeenCalledWith(
            'https://github.com/tea-LZL/origami/releases/tag/v0.13.0',
        );
    });
});
