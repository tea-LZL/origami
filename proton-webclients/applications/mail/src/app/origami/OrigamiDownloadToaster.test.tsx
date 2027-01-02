import { act, fireEvent, render, screen } from '@testing-library/react';

import OrigamiDownloadToaster from './OrigamiDownloadToaster';

const mocks = vi.hoisted(() => {
    const listeners = new Set<() => void>();
    const state: { current: any } = { current: null };
    const notify = () => {
        for (const listener of [...listeners]) listener();
    };
    return {
        state,
        listeners,
        notify,
        start: vi.fn(),
        retry: vi.fn(),
        stop: vi.fn(() => {
            state.current = null;
            notify();
        }),
        subscribe: vi.fn((listener: () => void) => {
            listeners.add(listener);
            return () => listeners.delete(listener);
        }),
        get: () => state.current,
    };
});

vi.mock('./adapter', () => ({
    getOrigamiDownloadProgress: mocks.get,
    subscribeOrigamiDownloadProgress: mocks.subscribe,
    startOrigamiDownload: mocks.start,
    retryOrigamiDownload: mocks.retry,
    stopOrigamiDownload: mocks.stop,
}));

describe('OrigamiDownloadToaster', () => {
    beforeEach(() => {
        mocks.state.current = null;
        mocks.listeners.clear();
        vi.clearAllMocks();
    });

    it('shows downloaded count, total and fractional percentage without auto-starting', () => {
        mocks.state.current = { total: 400, downloaded: 50, remaining: 350, done: false };
        render(<OrigamiDownloadToaster />);

        expect(mocks.start).not.toHaveBeenCalled();
        expect(screen.getByTestId('origami-download-toast')).toHaveTextContent('Downloading messages');
        expect(screen.getByTestId('origami-download-count')).toHaveTextContent('50 / 400 (12.5%)');
        expect(screen.getByTestId('origami-download-progress')).toHaveAttribute('aria-valuenow', '50');
        expect(screen.getByTestId('origami-download-progress')).toHaveAttribute('aria-valuetext', '12.5%');
        expect(
            (screen.getByTestId('origami-download-progress').firstElementChild as HTMLElement).style.width,
        ).toBe('12.5%');
    });

    it('updates live progress and announces completion', () => {
        mocks.state.current = { total: 100, downloaded: 25, remaining: 75, done: false };
        render(<OrigamiDownloadToaster />);

        act(() => {
            mocks.state.current = { total: 100, downloaded: 100, remaining: 0, done: true };
            mocks.notify();
        });

        expect(screen.getByTestId('origami-download-toast')).toHaveTextContent('Messages downloaded');
        expect(screen.getByTestId('origami-download-count')).toHaveTextContent('100 / 100 (100.0%)');
        expect(screen.queryByTestId('origami-download-toast:stop')).toBeNull();
    });

    it('stops the download from the stop button', () => {
        mocks.state.current = { total: 100, downloaded: 25, remaining: 75, done: false };
        render(<OrigamiDownloadToaster />);

        fireEvent.click(screen.getByTestId('origami-download-toast:stop'));

        expect(mocks.stop).toHaveBeenCalledTimes(1);
        expect(screen.queryByTestId('origami-download-toast')).toBeNull();
    });

    it('shows a persistent failed summary with retry and dismiss actions', () => {
        mocks.state.current = { total: 100, downloaded: 98, remaining: 2, done: true, failed: 2 };
        render(<OrigamiDownloadToaster />);

        expect(screen.getByTestId('origami-download-toast')).toHaveTextContent(
            'Some messages could not be downloaded'
        );
        expect(screen.getByTestId('origami-download-count')).toHaveTextContent(
            '2 messages could not be cached'
        );
        fireEvent.click(screen.getByTestId('origami-download-toast:retry'));
        expect(mocks.retry).toHaveBeenCalledTimes(1);
        fireEvent.click(screen.getByTestId('origami-download-toast:dismiss'));
        expect(mocks.stop).toHaveBeenCalledTimes(1);
    });
});
