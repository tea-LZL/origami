import { act, fireEvent, render, screen } from '@testing-library/react';

import OrigamiSendFailureToaster from './OrigamiSendFailureToaster';

const mocks = vi.hoisted(() => {
    const listeners = new Set<() => void>();
    const state: { current: any[] } = { current: [] };
    const notify = () => {
        for (const listener of [...listeners]) listener();
    };
    return {
        state,
        notify,
        start: vi.fn(),
        retry: vi.fn(),
        discard: vi.fn(),
        subscribe: vi.fn((listener: () => void) => {
            listeners.add(listener);
            return () => listeners.delete(listener);
        }),
        get: () => state.current,
    };
});

vi.mock('./adapter', () => ({
    getOrigamiSendFailures: mocks.get,
    subscribeOrigamiSendFailures: mocks.subscribe,
    startOrigamiSendFailures: mocks.start,
    retryOrigamiSendFailure: mocks.retry,
    discardOrigamiSendFailure: mocks.discard,
}));

describe('OrigamiSendFailureToaster', () => {
    beforeEach(() => {
        mocks.state.current = [];
        mocks.notify();
        vi.clearAllMocks();
    });

    it('shows failed sends with error detail and retry/discard actions', () => {
        mocks.state.current = [
            {
                accountId: 'acc-1',
                accountName: 'Tealzl',
                entries: [
                    {
                        id: 7,
                        kind: 'Send',
                        detail: 'Send a queued message',
                        createdAt: 1700000000,
                        attempts: 3,
                        lastError: 'Connection refused',
                        failedAt: 1700000010,
                    },
                ],
            },
        ];
        render(<OrigamiSendFailureToaster />);

        expect(mocks.start).toHaveBeenCalledTimes(1);
        expect(screen.getByTestId('origami-send-failure-toast')).toHaveTextContent('Message not sent');
        expect(screen.getByTestId('origami-send-failure-toast')).toHaveTextContent('Connection refused');
        expect(screen.getByTestId('origami-send-failure-toast')).toHaveTextContent('Tealzl');

        fireEvent.click(screen.getByTestId('origami-send-failure:retry:7'));
        expect(mocks.retry).toHaveBeenCalledWith('acc-1', 7);
        fireEvent.click(screen.getByTestId('origami-send-failure:discard:7'));
        expect(mocks.discard).toHaveBeenCalledWith('acc-1', 7);
    });

    it('updates live when failures arrive or clear', () => {
        render(<OrigamiSendFailureToaster />);
        expect(screen.queryByTestId('origami-send-failure-toast')).toBeNull();

        act(() => {
            mocks.state.current = [
                {
                    accountId: 'acc-1',
                    accountName: 'Tealzl',
                    entries: [
                        {
                            id: 9,
                            kind: 'Send',
                            detail: 'Send a queued message',
                            createdAt: 1700000000,
                            attempts: 3,
                            lastError: 'SMTP timeout',
                            failedAt: 1700000010,
                        },
                    ],
                },
            ];
            mocks.notify();
        });
        expect(screen.getByTestId('origami-send-failure-toast')).toHaveTextContent('SMTP timeout');

        act(() => {
            mocks.state.current = [];
            mocks.notify();
        });
        expect(screen.queryByTestId('origami-send-failure-toast')).toBeNull();
    });
});
