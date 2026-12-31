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

describe('OrigamiCategoryRulesSection', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it('lists learned subject rules and removes one', async () => {
        let rows = [subjectRow];
        mocks.invoke.mockImplementation(async (cmd: string) => {
            if (cmd === 'category_overrides') return rows;
            if (cmd === 'delete_category_override') {
                rows = [];
                return 1;
            }
            return null;
        });
        mocks.refresh.mockResolvedValue(undefined);

        render(<OrigamiCategoryRulesSection />);

        expect(await screen.findByText('get a personal loan up to r450k')).toBeInTheDocument();
        expect(screen.getByText('From fnb@noreply.fnb.co.za → Promotions')).toBeInTheDocument();

        fireEvent.click(screen.getByTestId('origami-category-rule-remove:0'));

        await waitFor(() =>
            expect(mocks.invoke).toHaveBeenCalledWith('delete_category_override', {
                scope: 'subject',
                key: 'db-1:fnb@noreply.fnb.co.za|get a personal loan up to r450k',
            })
        );
        expect(mocks.refresh).toHaveBeenCalledTimes(1);
        expect(await screen.findByTestId('origami-category-rules-empty')).toBeInTheDocument();
    });

    it('clears all category rules', async () => {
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

        fireEvent.click(await screen.findByTestId('origami-category-rules-clear'));

        await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith('clear_category_overrides'));
        expect(mocks.refresh).toHaveBeenCalledTimes(1);
        expect(await screen.findByTestId('origami-category-rules-empty')).toBeInTheDocument();
    });
});
