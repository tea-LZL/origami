import { fireEvent, render, screen, waitFor } from '@testing-library/react';

import OrigamiUpdateToaster from './OrigamiUpdateToaster';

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
        subscribe: vi.fn((listener: () => void) => {
            listeners.add(listener);
            return () => listeners.delete(listener);
        }),
        get: () => state.current,
        check: vi.fn(),
        install: vi.fn(() => Promise.resolve(state.current)),
        dismiss: vi.fn(() => Promise.resolve()),
        restart: vi.fn(() => Promise.resolve()),
        copy: vi.fn(() => Promise.resolve(true)),
        openRelease: vi.fn(() => Promise.resolve(true)),
    };
});

vi.mock('./adapter', () => ({
    getOrigamiUpdateState: mocks.get,
    subscribeOrigamiUpdateState: mocks.subscribe,
    startOrigamiUpdates: mocks.start,
    checkOrigamiUpdates: mocks.check,
    installOrigamiUpdate: mocks.install,
    dismissOrigamiUpdate: mocks.dismiss,
    restartOrigami: mocks.restart,
    copyOrigamiUpdateCommand: mocks.copy,
    openOrigamiRelease: mocks.openRelease,
}));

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

describe('OrigamiUpdateToaster', () => {
    beforeEach(() => {
        mocks.state.current = baseState;
        mocks.listeners.clear();
        vi.clearAllMocks();
    });

    it('shows an available update and starts installation', () => {
        mocks.state.current = {
            ...baseState,
            status: 'available',
            latestVersion: '0.13.0',
            releaseUrl: 'https://github.com/tea-LZL/origami/releases/tag/v0.13.0',
        };
        render(<OrigamiUpdateToaster />);

        expect(mocks.start).toHaveBeenCalledTimes(1);
        expect(screen.getByTestId('origami-update-toast')).toHaveTextContent('0.13.0');
        fireEvent.click(screen.getByTestId('origami-update-toast:install'));
        expect(mocks.install).toHaveBeenCalledTimes(1);
    });

    it('shows download progress without an install button', () => {
        mocks.state.current = {
            ...baseState,
            status: 'downloading',
            latestVersion: '0.13.0',
            downloaded: 50,
            total: 200,
        };
        render(<OrigamiUpdateToaster />);

        expect(screen.getByTestId('origami-update-toast')).toHaveTextContent('Downloading update');
        expect(screen.getByTestId('origami-update-progress')).toHaveAttribute('aria-valuenow', '50');
        expect(screen.queryByTestId('origami-update-toast:install')).toBeNull();
    });

    it('shows installing and waiting for authorization', () => {
        mocks.state.current = {
            ...baseState,
            status: 'installing',
            latestVersion: '0.13.0',
        };
        render(<OrigamiUpdateToaster />);

        expect(screen.getByTestId('origami-update-toast')).toHaveTextContent(/installing/i);
        expect(screen.getByTestId('origami-update-toast')).toHaveTextContent(/authorization/i);
    });

    it('offers restart after a successful install', () => {
        mocks.state.current = {
            ...baseState,
            status: 'installed',
            latestVersion: '0.13.0',
        };
        render(<OrigamiUpdateToaster />);

        fireEvent.click(screen.getByTestId('origami-update-toast:restart'));
        expect(mocks.restart).toHaveBeenCalledTimes(1);
    });

    it('shows the copyable fallback command after failure', async () => {
        const command = "sudo pacman -U --noconfirm '/tmp/x.pkg.tar.zst'";
        mocks.state.current = {
            ...baseState,
            status: 'failed',
            latestVersion: '0.13.0',
            error: 'dismissed by user',
            command,
        };
        render(<OrigamiUpdateToaster />);

        expect(screen.getByTestId('origami-update-toast')).toHaveTextContent(command);
        fireEvent.click(screen.getByTestId('origami-update-toast:copy'));
        await waitFor(() => expect(screen.getByText('Copied')).toBeInTheDocument());
        expect(mocks.copy).toHaveBeenCalledWith(command);
    });

    it('retries a failed install from the toast', () => {
        mocks.state.current = {
            ...baseState,
            status: 'failed',
            latestVersion: '0.13.0',
            error: 'dismissed by user',
            command: "sudo pacman -U --noconfirm '/tmp/x.pkg.tar.zst'",
        };
        render(<OrigamiUpdateToaster />);

        fireEvent.click(screen.getByTestId('origami-update-toast:retry'));
        expect(mocks.install).toHaveBeenCalledTimes(1);
    });

    it('retries a failed check when no version is known', () => {
        mocks.state.current = {
            ...baseState,
            status: 'failed',
            error: 'offline',
        };
        render(<OrigamiUpdateToaster />);

        fireEvent.click(screen.getByTestId('origami-update-toast:retry'));
        expect(mocks.check).toHaveBeenCalledTimes(1);
    });

    it('renders nothing when updates are unsupported or dismissed', () => {
        mocks.state.current = { ...baseState, supported: false, status: 'unavailable' };
        const { unmount } = render(<OrigamiUpdateToaster />);
        expect(screen.queryByTestId('origami-update-toast')).toBeNull();
        unmount();

        mocks.state.current = {
            ...baseState,
            status: 'available',
            latestVersion: '0.13.0',
            dismissed: true,
        };
        render(<OrigamiUpdateToaster />);
        expect(screen.queryByTestId('origami-update-toast')).toBeNull();
    });

    it('dismisses the toast', () => {
        mocks.state.current = {
            ...baseState,
            status: 'available',
            latestVersion: '0.13.0',
        };
        render(<OrigamiUpdateToaster />);

        fireEvent.click(screen.getByTestId('origami-update-toast:dismiss'));
        expect(mocks.dismiss).toHaveBeenCalledTimes(1);
    });
});
