import { useEffect, useState } from 'react';

import { Button } from '@proton/atoms/Button/Button';
import { Progress } from '@proton/atoms/Progress/Progress';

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
        state.status === 'checking' || state.status === 'downloading' || state.status === 'installing';
    const percent =
        state.total > 0 ? Math.max(0, Math.min(100, (state.downloaded / state.total) * 100)) : 0;
    const latest = state.latestVersion;

    const statusText =
        state.status === 'checking'
            ? 'Checking for updates…'
            : state.status === 'up_to_date'
              ? 'Origami is up to date.'
              : state.status === 'available'
                ? latest
                    ? `Origami ${latest} is available.`
                    : 'An update is available.'
                : state.status === 'downloading'
                  ? latest
                      ? `Downloading Origami ${latest}${state.total > 0 ? ` (${percent.toFixed(1)}%)` : ''}…`
                      : `Downloading update${state.total > 0 ? ` (${percent.toFixed(1)}%)` : ''}…`
                  : state.status === 'installing'
                    ? 'Installing update — waiting for authorization…'
                    : state.status === 'installed'
                      ? latest
                          ? `Origami ${latest} is installed. Restart Origami to finish.`
                          : 'Update installed. Restart Origami to finish.'
                      : state.status === 'failed'
                        ? state.error ?? 'The update failed.'
                        : 'Check for a newer Origami release.';

    const copyCommand = async () => {
        if (!state.command) return;
        if (await copyOrigamiUpdateCommand(state.command)) setCopied(true);
    };

    return (
        <div data-testid="origami-update-settings" className="flex flex-column gap-2">
            <div className="flex flex-wrap items-center justify-space-between gap-2">
                <span className={state.status === 'failed' ? 'color-danger text-sm' : 'color-weak text-sm'}>
                    {statusText}
                </span>
                <div className="flex flex-wrap items-center gap-2">
                    <Button
                        size="small"
                        color="weak"
                        shape="solid"
                        loading={state.status === 'checking'}
                        disabled={busy}
                        data-testid="origami-update-settings:check"
                        onClick={() => void checkOrigamiUpdates()}
                    >
                        Check for updates
                    </Button>
                    {state.status === 'available' && (
                        <Button
                            size="small"
                            color="norm"
                            shape="solid"
                            data-testid="origami-update-settings:install"
                            onClick={() => void installOrigamiUpdate()}
                        >
                            Install update
                        </Button>
                    )}
                    {state.status === 'failed' && state.latestVersion && (
                        <Button
                            size="small"
                            color="norm"
                            shape="solid"
                            data-testid="origami-update-settings:retry"
                            onClick={() => void installOrigamiUpdate()}
                        >
                            Retry install
                        </Button>
                    )}
                    {state.status === 'installed' && (
                        <Button
                            size="small"
                            color="norm"
                            shape="solid"
                            data-testid="origami-update-settings:restart"
                            onClick={() => void restartOrigami()}
                        >
                            Restart Origami
                        </Button>
                    )}
                    {state.releaseUrl && (
                        <Button
                            size="small"
                            color="weak"
                            shape="outline"
                            data-testid="origami-update-settings:release"
                            onClick={() => void openOrigamiRelease(state.releaseUrl!)}
                        >
                            Release notes
                        </Button>
                    )}
                </div>
            </div>
            {state.status === 'downloading' && state.total > 0 && (
                <Progress value={percent} data-testid="origami-update-progress" />
            )}
            {state.status === 'failed' && state.command && (
                <div className="flex flex-column gap-2">
                    <code
                        data-testid="origami-update-settings:command"
                        className="p-2 rounded bg-weak text-sm"
                        style={{ overflowWrap: 'anywhere', userSelect: 'all' }}
                    >
                        {state.command}
                    </code>
                    <div>
                        <Button
                            size="small"
                            color="weak"
                            shape="outline"
                            data-testid="origami-update-settings:copy"
                            onClick={() => void copyCommand()}
                        >
                            {copied ? 'Copied' : 'Copy command'}
                        </Button>
                    </div>
                </div>
            )}
        </div>
    );
};

export default OrigamiUpdateSettings;
