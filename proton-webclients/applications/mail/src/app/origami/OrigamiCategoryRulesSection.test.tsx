import { fireEvent, render, screen, waitFor } from '@testing-library/react';

import OrigamiCategoryRulesSection from './OrigamiCategoryRulesSection';

const mocks = vi.hoisted(() => ({
    invoke: vi.fn(),
    refresh: vi.fn(),
}));

vi.mock('./adapter', () => ({
    origamiInvoke: mocks.invoke,
    refreshOrigamiCategoryOverrides: mocks.refresh,
}));

const subjectRow = [
    'subject',
    'db-1:fnb@noreply.fnb.co.za|get a personal loan up to r450k',
    '21',
];

const secondRow = [
    'subject',
    'db-1:receipts@anoma.ly|your opencode receipt',
    '24',
];

describe('OrigamiCategoryRulesSection', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it('opens a searchable modal listing learned subject rules and removes one', async () => {
        let rows = [subjectRow, secondRow];
        mocks.invoke.mockImplementation(async (cmd: string) => {
            if (cmd === 'category_overrides') return rows;
            if (cmd === 'delete_category_override') {
                rows = [secondRow];
                return 1;
            }
            return null;
        });
        mocks.refresh.mockResolvedValue(undefined);

        render(<OrigamiCategoryRulesSection />);

        expect(screen.queryByText('get a personal loan up to r450k')).not.toBeInTheDocument();
        fireEvent.click(screen.getByTestId('origami-category-rules-open'));

        expect(await screen.findByTestId('origami-category-rules-modal')).toBeInTheDocument();
        expect(await screen.findByText('get a personal loan up to r450k')).toBeInTheDocument();
        expect(screen.getByText('From fnb@noreply.fnb.co.za → Promotions')).toBeInTheDocument();
        expect(screen.getByText('your opencode receipt')).toBeInTheDocument();

        fireEvent.change(screen.getByTestId('origami-category-rules-search'), {
            target: { value: 'opencode' },
        });

        await waitFor(() => expect(screen.queryByText('get a personal loan up to r450k')).not.toBeInTheDocument());
        expect(screen.getByText('your opencode receipt')).toBeInTheDocument();

        fireEvent.change(screen.getByTestId('origami-category-rules-search'), {
            target: { value: 'fnb' },
        });
        expect(await screen.findByText('get a personal loan up to r450k')).toBeInTheDocument();
        fireEvent.click(screen.getByTestId('origami-category-rule-remove:0'));

        await waitFor(() =>
            expect(mocks.invoke).toHaveBeenCalledWith('delete_category_override', {
                scope: 'subject',
                key: 'db-1:fnb@noreply.fnb.co.za|get a personal loan up to r450k',
            })
        );
        expect(mocks.refresh).toHaveBeenCalledTimes(1);
        expect(await screen.findByTestId('origami-category-rules-no-results')).toBeInTheDocument();
    });

    it('shows the empty state and clears all category rules', async () => {
        let rows = [subjectRow];
        mocks.invoke.mockImplementation(async (cmd: string) => {
            if (cmd === 'category_overrides') return rows;
            if (cmd === 'clear_category_overrides') {
                rows = [];
                return 1;
            }
            return null;
        });
        mocks.refresh.mockResolvedValue(undefined);

        render(<OrigamiCategoryRulesSection />);

        fireEvent.click(screen.getByTestId('origami-category-rules-open'));
        expect(await screen.findByText('get a personal loan up to r450k')).toBeInTheDocument();
        fireEvent.click(await screen.findByTestId('origami-category-rules-clear'));

        await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith('clear_category_overrides'));
        expect(mocks.refresh).toHaveBeenCalledTimes(1);
        expect(await screen.findByTestId('origami-category-rules-empty')).toBeInTheDocument();
    });
});
