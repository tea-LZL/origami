import { useEffect, useState } from 'react';

import {
    checkOrigamiUpdates,
    copyOrigamiUpdateCommand,
    getOrigamiUpdateState,
    installOrigamiUpdate,
    openOrigamiRelease,
    restartOrigami,
    startOrigamiUpdates,
    subscribeOrigamiUpdateState,
    type OrigamiUpdateState,
} from './adapter';

const buttonStyle: React.CSSProperties = {
    padding: '6px 12px',
    borderRadius: 6,
    border: '1px solid var(--border-norm, rgba(128,128,128,.35))',
    background: 'transparent',
    color: 'inherit',
    cursor: 'pointer',
};

const primaryButtonStyle: React.CSSProperties = {
    ...buttonStyle,
    borderColor: 'transparent',
    background: 'var(--primary, #1d65c1)',
    color: 'var(--primary-contrast, #ffffff)',
};

/** Settings → About controls for checking, installing, and restarting updates. */
const OrigamiUpdateSettings = () => {
    const [state, setState] = useState<OrigamiUpdateState>(() => getOrigamiUpdateState());
    const [copied, setCopied] = useState(false);

    useEffect(() => {
        const sync = () => setState(getOrigamiUpdateState());
        startOrigamiUpdates();
        sync();
        return subscribeOrigamiUpdateState(sync);
    }, []);

    useEffect(() => {
        setCopied(false);
    }, [state.command]);

    if (!state.supported) return null;

    const busy =
        state.status === 'checking' ||
        state.status === 'downloading' ||
        state.status === 'installing';
    const percent =
        state.total > 0
            ? Math.max(0, Math.min(100, (state.downloaded / state.total) * 100))
            : 0;

    const statusText =
        state.status === 'checking'
            ? 'Checking for updates…'
            : state.status === 'up_to_date'
              ? 'Origami is up to date.'
              : state.status === 'available'
                ? 'An update is available.'
                : state.status === 'downloading'
                  ? `Downloading update${state.total > 0 ? ` (${percent.toFixed(1)}%)` : ''}…`
                  : state.status === 'installing'
                    ? 'Installing update — waiting for authorization…'
                    : state.status === 'installed'
                      ? 'Update installed. Restart Origami to finish.'
                      : state.status === 'failed'
                        ? state.error ?? 'The update failed.'
                        : 'Check for a newer Origami release.';

    const copyCommand = async () => {
        if (!state.command) return;
        if (await copyOrigamiUpdateCommand(state.command)) setCopied(true);
    };

    return (
        <div
            data-testid="origami-update-settings"
            className="color-weak text-sm"
            style={{ display: 'flex', flexDirection: 'column', gap: 8, marginTop: 10 }}
        >
            <div>
                Current version: {state.currentVersion || 'unknown'}
                {state.latestVersion && <> · Latest version: {state.latestVersion}</>}
            </div>
            <div>{statusText}</div>
            <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}>
                <button
                    type="button"
                    data-testid="origami-update-settings:check"
                    onClick={() => void checkOrigamiUpdates()}
                    disabled={busy}
                    style={{ ...buttonStyle, opacity: busy ? 0.6 : 1 }}
                >
                    Check for updates
                </button>
                {state.status === 'available' && (
                    <button
                        type="button"
                        data-testid="origami-update-settings:install"
                        onClick={() => void installOrigamiUpdate()}
                        style={primaryButtonStyle}
                    >
                        Install update
                    </button>
                )}
                {state.status === 'failed' && state.latestVersion && (
                    <button
                        type="button"
                        data-testid="origami-update-settings:retry"
                        onClick={() => void installOrigamiUpdate()}
                        style={primaryButtonStyle}
                    >
                        Retry install
                    </button>
                )}
                {state.status === 'installed' && (
                    <button
                        type="button"
                        data-testid="origami-update-settings:restart"
                        onClick={() => void restartOrigami()}
                        style={primaryButtonStyle}
                    >
                        Restart Origami
                    </button>
                )}
                {state.releaseUrl && (
                    <button
                        type="button"
                        data-testid="origami-update-settings:release"
                        onClick={() => void openOrigamiRelease(state.releaseUrl!)}
                        style={buttonStyle}
                    >
                        Release notes
                    </button>
                )}
            </div>
            {state.status === 'failed' && state.command && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                    <code
                        data-testid="origami-update-settings:command"
                        style={{
                            padding: '6px 8px',
                            borderRadius: 6,
                            background: 'var(--background-weak, rgba(128,128,128,.15))',
                            overflowWrap: 'anywhere',
                            userSelect: 'all',
                        }}
                    >
                        {state.command}
                    </code>
                    <div>
                        <button
                            type="button"
                            data-testid="origami-update-settings:copy"
                            onClick={() => void copyCommand()}
                            style={buttonStyle}
                        >
                            {copied ? 'Copied' : 'Copy command'}
                        </button>
                    </div>
                </div>
            )}
        </div>
    );
};

export default OrigamiUpdateSettings;
