import { useEffect, useState } from 'react';

import {
    discardOrigamiSendFailure,
    getOrigamiSendFailures,
    retryOrigamiSendFailure,
    startOrigamiSendFailures,
    subscribeOrigamiSendFailures,
    type OrigamiSendFailure,
} from './adapter';

/** Persistent bottom-left toast for queued sends that failed in the outbox. */
const OrigamiSendFailureToaster = () => {
    const [failures, setFailures] = useState<OrigamiSendFailure[]>(() =>
        getOrigamiSendFailures()
    );

    useEffect(() => {
        const sync = () => setFailures(getOrigamiSendFailures());
        startOrigamiSendFailures();
        sync();
        return subscribeOrigamiSendFailures(sync);
    }, []);

    if (failures.length === 0) return null;

    return (
        <div
            data-testid="origami-send-failure-toast"
            role="alert"
            aria-live="assertive"
            style={{
                position: 'fixed',
                left: 18,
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
            <div className="text-bold text-sm">Message not sent</div>
            {failures.map((failure) =>
                failure.entries.map((entry) => (
                    <div
                        key={`${failure.accountId}:${entry.id}`}
                        data-testid={`origami-send-failure:${entry.id}`}
                        style={{
                            marginTop: 8,
                            paddingTop: 8,
                            borderTop: '1px solid var(--border-weak, rgba(128,128,128,.25))',
                        }}
                    >
                        <div className="text-sm">
                            {failure.accountName}: {entry.lastError || 'Delivery failed'}
                        </div>
                        <div className="flex items-center gap-2 mt-2">
                            <button
                                type="button"
                                data-testid={`origami-send-failure:retry:${entry.id}`}
                                onClick={() =>
                                    void retryOrigamiSendFailure(failure.accountId, entry.id)
                                }
                                className="button button-solid-norm"
                                style={{ padding: '6px 12px' }}
                            >
                                Retry
                            </button>
                            <button
                                type="button"
                                data-testid={`origami-send-failure:discard:${entry.id}`}
                                onClick={() =>
                                    void discardOrigamiSendFailure(failure.accountId, entry.id)
                                }
                                className="button button-ghost-weak"
                                style={{ padding: '6px 12px' }}
                            >
                                Delete failed send
                            </button>
                        </div>
                    </div>
                ))
            )}
        </div>
    );
};

export default OrigamiSendFailureToaster;
