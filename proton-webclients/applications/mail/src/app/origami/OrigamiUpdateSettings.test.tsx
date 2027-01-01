import { fireEvent, render, screen, waitFor } from '@testing-library/react';

import OrigamiUpdateSettings from './OrigamiUpdateSettings';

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
        check: vi.fn(() => Promise.resolve(state.current)),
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

describe('OrigamiUpdateSettings', () => {
    beforeEach(() => {
        mocks.state.current = baseState;
        mocks.listeners.clear();
        vi.clearAllMocks();
    });

    it('does not repeat the current version and checks for updates on demand', () => {
        render(<OrigamiUpdateSettings />);

        expect(mocks.start).toHaveBeenCalledTimes(1);
        expect(screen.getByTestId('origami-update-settings')).not.toHaveTextContent('Current version');
        expect(screen.getByTestId('origami-update-settings')).not.toHaveTextContent('0.12.2');
        fireEvent.click(screen.getByTestId('origami-update-settings:check'));
        expect(mocks.check).toHaveBeenCalledWith();
    });

    it('shows the checking state with a loading button', () => {
        mocks.state.current = { ...baseState, status: 'checking' };
        render(<OrigamiUpdateSettings />);

        expect(screen.getByTestId('origami-update-settings')).toHaveTextContent('Checking for updates…');
        expect(screen.getByTestId('origami-update-settings:check')).toBeDisabled();
    });

    it('installs an available update', () => {
        mocks.state.current = {
            ...baseState,
            status: 'available',
            latestVersion: '0.13.0',
            releaseUrl: 'https://github.com/tea-LZL/origami/releases/tag/v0.13.0',
        };
        render(<OrigamiUpdateSettings />);

        expect(screen.getByTestId('origami-update-settings')).toHaveTextContent('0.13.0');
        fireEvent.click(screen.getByTestId('origami-update-settings:install'));
        expect(mocks.install).toHaveBeenCalledTimes(1);
    });

    it('restarts after an update is installed', () => {
        mocks.state.current = { ...baseState, status: 'installed', latestVersion: '0.13.0' };
        render(<OrigamiUpdateSettings />);

        fireEvent.click(screen.getByTestId('origami-update-settings:restart'));
        expect(mocks.restart).toHaveBeenCalledTimes(1);
    });

    it('shows the failure error and copyable fallback command', async () => {
        const command = "sudo pacman -U --noconfirm '/tmp/x.pkg.tar.zst'";
        mocks.state.current = {
            ...baseState,
            status: 'failed',
            latestVersion: '0.13.0',
            error: 'dismissed by user',
            command,
        };
        render(<OrigamiUpdateSettings />);

        expect(screen.getByTestId('origami-update-settings')).toHaveTextContent('dismissed by user');
        expect(screen.getByTestId('origami-update-settings')).toHaveTextContent(command);
        fireEvent.click(screen.getByTestId('origami-update-settings:copy'));
        await waitFor(() => expect(screen.getByText('Copied')).toBeInTheDocument());
        expect(mocks.copy).toHaveBeenCalledWith(command);
    });

    it('retries a failed install from settings', () => {
        mocks.state.current = {
            ...baseState,
            status: 'failed',
            latestVersion: '0.13.0',
            error: 'dismissed by user',
            command: "sudo pacman -U --noconfirm '/tmp/x.pkg.tar.zst'",
        };
        render(<OrigamiUpdateSettings />);

        fireEvent.click(screen.getByTestId('origami-update-settings:retry'));
        expect(mocks.install).toHaveBeenCalledTimes(1);
    });

    it('renders nothing when the shell bridge is unavailable', () => {
        mocks.state.current = { ...baseState, supported: false, status: 'unavailable' };
        const { container } = render(<OrigamiUpdateSettings />);
        expect(container).toBeEmptyDOMElement();
    });

    it('opens the release notes link', () => {
        const releaseUrl = 'https://github.com/tea-LZL/origami/releases/tag/v0.13.0';
        mocks.state.current = {
            ...baseState,
            status: 'available',
            latestVersion: '0.13.0',
            releaseUrl,
        };
        render(<OrigamiUpdateSettings />);

        fireEvent.click(screen.getByTestId('origami-update-settings:release'));
        expect(mocks.openRelease).toHaveBeenCalledWith(releaseUrl);
    });
});
