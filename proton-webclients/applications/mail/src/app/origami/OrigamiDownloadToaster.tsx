import { useEffect, useState } from 'react';

import {
    getOrigamiDownloadProgress,
    retryOrigamiDownload,
    startOrigamiDownload,
    stopOrigamiDownload,
    subscribeOrigamiDownloadProgress,
    type OrigamiDownloadProgress,
} from './adapter';

/** Bottom-right progress toast for background message-body downloads. */
const OrigamiDownloadToaster = () => {
    const [progress, setProgress] = useState<OrigamiDownloadProgress | null>(() =>
        getOrigamiDownloadProgress(),
    );

    useEffect(() => {
        const sync = () => setProgress(getOrigamiDownloadProgress());
        const unsubscribe = subscribeOrigamiDownloadProgress(sync);
        startOrigamiDownload();
        return unsubscribe;
    }, []);

    if (!progress || progress.total <= 0) return null;

    const failedCount = progress.done ? progress.failed ?? 0 : 0;
    const percent =
        progress.done && failedCount === 0
            ? 100
            : Math.max(0, Math.min(100, (progress.downloaded / progress.total) * 100));
    const percentText = percent.toFixed(1);
    const title =
        failedCount > 0
            ? 'Some messages could not be downloaded'
            : progress.done
              ? 'Messages downloaded'
              : 'Downloading messages';

    return (
        <div
            data-testid="origami-download-toast"
            role="status"
            aria-live="polite"
            style={{
                position: 'fixed',
                right: 18,
                bottom: 18,
                zIndex: 10000,
                width: 320,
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
                {!progress.done && (
                    <button
                        type="button"
                        data-testid="origami-download-toast:stop"
                        onClick={() => stopOrigamiDownload()}
                        className="color-weak text-xs interactive-pseudo"
                        style={{ background: 'transparent', border: 0, cursor: 'pointer' }}
                    >
                        Stop
                    </button>
                )}
            </div>
            <div
                className="text-sm mt-1"
                data-testid="origami-download-count"
                style={{ fontVariantNumeric: 'tabular-nums' }}
            >
                {failedCount > 0
                    ? `${failedCount} message${failedCount === 1 ? '' : 's'} could not be cached`
                    : `${progress.downloaded.toLocaleString()} / ${progress.total.toLocaleString()} (${percentText}%)`}
            </div>
            {failedCount > 0 && (
                <div className="flex items-center gap-2 mt-2">
                    <button
                        type="button"
                        data-testid="origami-download-toast:retry"
                        onClick={() => retryOrigamiDownload()}
                        className="button button-solid-norm"
                        style={{ padding: '6px 12px' }}
                    >
                        Retry
                    </button>
                    <button
                        type="button"
                        data-testid="origami-download-toast:dismiss"
                        onClick={() => stopOrigamiDownload()}
                        className="button button-ghost-weak"
                        style={{ padding: '6px 12px' }}
                    >
                        Dismiss
                    </button>
                </div>
            )}
            <div
                data-testid="origami-download-progress"
                role="progressbar"
                aria-label="Downloading messages"
                aria-valuemin={0}
                aria-valuemax={progress.total}
                aria-valuenow={progress.downloaded}
                aria-valuetext={`${percentText}%`}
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
                        background:
                            failedCount > 0
                                ? 'var(--signal-danger, #dc3251)'
                                : progress.done
                                  ? 'var(--signal-success, #3b9b62)'
                                  : 'var(--interaction-norm, #1d65c1)',
                        transition: 'width .3s ease',
                    }}
                />
            </div>
        </div>
    );
};

export default OrigamiDownloadToaster;
