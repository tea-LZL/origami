import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

describe('Origami offline download loop', () => {
    beforeEach(() => {
        vi.useFakeTimers();
        delete (window as any).__ORIGAMI_E2E__;
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    it('stops retrying and reports failed messages when prefetch keeps making no progress', async () => {
        let prefetches = 0;
        (window as any).__TAURI_INTERNALS__ = {
            invoke: async (cmd: string) => {
                if (cmd === 'download_progress') {
                    return { total: 2, downloaded: 0, remaining: 2 };
                }
                if (cmd === 'prefetch_history') {
                    prefetches += 1;
                    return { cached: 0, failed: true, total: 2, downloaded: 0, remaining: 2 };
                }
                return null;
            },
        };
        vi.resetModules();
        const adapter = await import('./adapter');
        adapter.startOrigamiDownload();
        await vi.advanceTimersByTimeAsync(2500);
        await vi.advanceTimersByTimeAsync(60_000);

        const progress = adapter.getOrigamiDownloadProgress();
        expect(prefetches).toBeGreaterThan(0);
        expect(prefetches).toBeLessThanOrEqual(4);
        expect(progress).toMatchObject({ done: true, failed: 2, remaining: 2 });

        adapter.stopOrigamiDownload();
        delete (window as any).__TAURI_INTERNALS__;
    });

    it('allows retrying after a failed download', async () => {
        let prefetches = 0;
        (window as any).__TAURI_INTERNALS__ = {
            invoke: async (cmd: string) => {
                if (cmd === 'download_progress') {
                    return { total: 2, downloaded: 0, remaining: 2 };
                }
                if (cmd === 'prefetch_history') {
                    prefetches += 1;
                    return { cached: 0, failed: true, total: 2, downloaded: 0, remaining: 2 };
                }
                return null;
            },
        };
        vi.resetModules();
        const adapter = await import('./adapter');
        adapter.startOrigamiDownload();
        await vi.advanceTimersByTimeAsync(2500 + 60_000);
        const firstRun = prefetches;
        expect(firstRun).toBeGreaterThan(0);
        expect(adapter.getOrigamiDownloadProgress()?.failed).toBe(2);

        adapter.startOrigamiDownload();
        await vi.advanceTimersByTimeAsync(2500 + 60_000);
        expect(prefetches).toBeGreaterThan(firstRun);
        adapter.stopOrigamiDownload();
        delete (window as any).__TAURI_INTERNALS__;
    });

    it('clears prefetch failure backoff when retrying explicitly', async () => {
        let cleared = 0;
        let prefetches = 0;
        (window as any).__TAURI_INTERNALS__ = {
            invoke: async (cmd: string) => {
                if (cmd === 'clear_prefetch_failures') {
                    cleared += 1;
                    return 2;
                }
                if (cmd === 'download_progress') {
                    return { total: 1, downloaded: prefetches, remaining: prefetches ? 0 : 1 };
                }
                if (cmd === 'prefetch_history') {
                    prefetches += 1;
                    return { cached: 1, failed: false, total: 1, downloaded: 1, remaining: 0 };
                }
                return null;
            },
        };
        vi.resetModules();
        const adapter = await import('./adapter');
        adapter.retryOrigamiDownload();
        await vi.advanceTimersByTimeAsync(2500 + 100);
        expect(cleared).toBe(1);
        expect(prefetches).toBe(1);
        adapter.stopOrigamiDownload();
        delete (window as any).__TAURI_INTERNALS__;
    });

    it('restarts cleanly after stopping during the initial delay', async () => {
        let prefetches = 0;
        (window as any).__TAURI_INTERNALS__ = {
            invoke: async (cmd: string) => {
                if (cmd === 'download_progress') {
                    return { total: 1, downloaded: prefetches, remaining: prefetches ? 0 : 1 };
                }
                if (cmd === 'prefetch_history') {
                    prefetches += 1;
                    return { cached: 1, failed: false, total: 1, downloaded: 1, remaining: 0 };
                }
                return null;
            },
        };
        vi.resetModules();
        const adapter = await import('./adapter');
        adapter.startOrigamiDownload();
        await vi.advanceTimersByTimeAsync(1000);
        expect(adapter.getOrigamiDownloadProgress()).toBeNull();
        adapter.stopOrigamiDownload();

        adapter.startOrigamiDownload();
        await vi.advanceTimersByTimeAsync(2500 + 100);
        expect(prefetches).toBe(1);
        expect(adapter.getOrigamiDownloadProgress()).toMatchObject({ done: true });
        adapter.stopOrigamiDownload();
        delete (window as any).__TAURI_INTERNALS__;
    });

    it('restarts a fresh run after stopping while the old loop is sleeping', async () => {
        let prefetches = 0;
        (window as any).__TAURI_INTERNALS__ = {
            invoke: async (cmd: string) => {
                if (cmd === 'download_progress') {
                    return { total: 2, downloaded: 0, remaining: 2 };
                }
                if (cmd === 'prefetch_history') {
                    prefetches += 1;
                    return { cached: 0, failed: true, total: 2, downloaded: 0, remaining: 2 };
                }
                return null;
            },
        };
        vi.resetModules();
        const adapter = await import('./adapter');
        adapter.startOrigamiDownload();
        await vi.advanceTimersByTimeAsync(2500 + 50);
        const firstRun = prefetches;
        expect(firstRun).toBe(1);
        adapter.stopOrigamiDownload();
        expect(adapter.getOrigamiDownloadProgress()).toBeNull();

        adapter.startOrigamiDownload();
        await vi.advanceTimersByTimeAsync(2500 + 50);
        expect(prefetches).toBeGreaterThan(firstRun);
        expect(adapter.getOrigamiDownloadProgress()).toMatchObject({ remaining: 2 });
        adapter.stopOrigamiDownload();
        delete (window as any).__TAURI_INTERNALS__;
    });
});
