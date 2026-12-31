import { useEffect, useState } from 'react';

import {
    checkOrigamiUpdates,
    copyOrigamiUpdateCommand,
    dismissOrigamiUpdate,
    getOrigamiUpdateState,
    installOrigamiUpdate,
    restartOrigami,
    startOrigamiUpdates,
    subscribeOrigamiUpdateState,
    type OrigamiUpdateState,
} from './adapter';

const VISIBLE_STATUSES = new Set(['available', 'downloading', 'installing', 'installed', 'failed']);

/** Bottom-right update toast for release checks and Arch package installs. */
const OrigamiUpdateToaster = () => {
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

    if (!state.supported || state.dismissed || !VISIBLE_STATUSES.has(state.status)) return null;

    const version = state.latestVersion ? `v${state.latestVersion}` : 'update';
    const percent =
        state.total > 0
            ? Math.max(0, Math.min(100, (state.downloaded / state.total) * 100))
            : 0;
    const percentText = percent.toFixed(1);
    const title =
        state.status === 'available'
            ? `Origami ${version} is available`
            : state.status === 'downloading'
              ? `Downloading update ${version}`
              : state.status === 'installing'
                ? `Installing update ${version}`
                : state.status === 'installed'
                  ? `Origami updated to ${version}`
                  : 'Update failed';

    const copyCommand = async () => {
        if (!state.command) return;
        if (await copyOrigamiUpdateCommand(state.command)) setCopied(true);
    };

    return (
        <div
            data-testid="origami-update-toast"
            role="status"
            aria-live="polite"
            style={{
                position: 'fixed',
                right: 18,
                bottom: 18,
                zIndex: 10000,
                width: 360,
                maxWidth: 'calc(100vw - 36px)',
                padding: '12px 14px',
                borderRadius: 12,
                border: '1px solid var(--border-norm, rgba(128,128,128,.35))',
                background: 'var(--background-norm, #ffffff)',
                color: 'var(--text-norm, #1b1b1b)',
                boxShadow: '0 10px 30px rgba(0,0,0,.28)',
                boxSizing: 'border-box',
            }}
        >
            <div className="flex items-center justify-space-between gap-2">
                <span className="text-bold text-sm">{title}</span>
                {(state.status === 'available' || state.status === 'failed') && (
                    <button
                        type="button"
                        data-testid="origami-update-toast:dismiss"
                        onClick={() => void dismissOrigamiUpdate()}
                        className="color-weak text-xs interactive-pseudo"
                        style={{ background: 'transparent', border: 0, cursor: 'pointer' }}
                    >
                        Later
                    </button>
                )}
            </div>

            {state.status === 'available' && (
                <>
                    <div className="text-sm mt-1 color-weak">
                        You have {state.currentVersion}. Download and install the Arch package?
                    </div>
                    <div className="flex items-center gap-2 mt-2">
                        <button
                            type="button"
                            data-testid="origami-update-toast:install"
                            onClick={() => void installOrigamiUpdate()}
                            className="button button-solid-norm"
                            style={{ padding: '6px 12px' }}
                        >
                            Install update
                        </button>
                    </div>
                </>
            )}

            {state.status === 'downloading' && (
                <>
                    {state.total > 0 && (
                        <div
                            className="text-sm mt-1"
                            data-testid="origami-update-download-count"
                            style={{ fontVariantNumeric: 'tabular-nums' }}
                        >
                            {state.downloaded.toLocaleString()} / {state.total.toLocaleString()} ({percentText}%)
                        </div>
                    )}
                    <div
                        data-testid="origami-update-progress"
                        role="progressbar"
                        aria-label="Downloading update"
                        aria-valuemin={0}
                        aria-valuemax={state.total}
                        aria-valuenow={state.downloaded}
                        aria-valuetext={state.total > 0 ? `${percentText}%` : 'Downloading'}
                        style={{
                            height: 6,
                            marginTop: 8,
                            borderRadius: 999,
                            overflow: 'hidden',
                            background: 'var(--background-weak, rgba(128,128,128,.22))',
                        }}
                    >
                        <div
                            style={{
                                height: '100%',
                                width: `${percent}%`,
                                borderRadius: 999,
                                background: 'var(--interaction-norm, #1d65c1)',
                                transition: 'width .3s ease',
                            }}
                        />
                    </div>
                </>
            )}

            {state.status === 'installing' && (
                <div className="text-sm mt-1 color-weak">
                    Waiting for authorization in the system polkit prompt…
                </div>
            )}

            {state.status === 'installed' && (
                <>
                    <div className="text-sm mt-1 color-weak">
                        Restart Origami to finish the update.
                    </div>
                    <div className="flex items-center gap-2 mt-2">
                        <button
                            type="button"
                            data-testid="origami-update-toast:restart"
                            onClick={() => void restartOrigami()}
                            className="button button-solid-norm"
                            style={{ padding: '6px 12px' }}
                        >
                            Restart
                        </button>
                    </div>
                </>
            )}

            {state.status === 'failed' && (
                <>
                    <div className="text-sm mt-1 color-weak">
                        {state.error ?? 'The update could not be installed.'}
                    </div>
                    <div className="flex items-center gap-2 mt-2">
                        <button
                            type="button"
                            data-testid="origami-update-toast:retry"
                            onClick={() =>
                                void (state.latestVersion ? installOrigamiUpdate() : checkOrigamiUpdates())
                            }
                            className="button button-solid-norm"
                            style={{ padding: '6px 12px' }}
                        >
                            Retry
                        </button>
                    </div>
                    {state.command && (
                        <>
                            <code
                                data-testid="origami-update-command"
                                className="text-xs mt-2"
                                style={{
                                    display: 'block',
                                    padding: '6px 8px',
                                    borderRadius: 6,
                                    background: 'var(--background-weak, rgba(128,128,128,.15))',
                                    overflowWrap: 'anywhere',
                                    userSelect: 'all',
                                }}
                            >
                                {state.command}
                            </code>
                            <div className="flex items-center gap-2 mt-2">
                                <button
                                    type="button"
                                    data-testid="origami-update-toast:copy"
                                    onClick={() => void copyCommand()}
                                    className="button button-solid-norm"
                                    style={{ padding: '6px 12px' }}
                                >
                                    {copied ? 'Copied' : 'Copy command'}
                                </button>
                            </div>
                        </>
                    )}
                </>
            )}
        </div>
    );
};

export default OrigamiUpdateToaster;
