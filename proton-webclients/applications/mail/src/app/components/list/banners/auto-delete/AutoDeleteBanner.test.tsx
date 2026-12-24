import { render, screen } from '@testing-library/react';

import AutoDeleteBanner from './AutoDeleteBanner';

describe('AutoDeleteBanner', () => {
    describe('when bannerType is paid', () => {
        it('does not render the removed enable banner', () => {
            const { container } = render(<AutoDeleteBanner bannerType="paid-banner" />);
            expect(container).toBeEmptyDOMElement();
        });
    });

    describe('when bannerType is free', () => {
        it('does not render the removed upsell banner', () => {
            const { container } = render(<AutoDeleteBanner bannerType="free-banner" />);
            expect(container).toBeEmptyDOMElement();
        });
    });

    describe('when bannerType is enabled', () => {
        it('should render correct banner', () => {
            render(<AutoDeleteBanner bannerType="enabled" />);
            expect(
                screen.getByText(
                    /Messages that have been in trash and spam more than 30 days will be automatically deleted./i
                )
            ).toBeInTheDocument();
        });
    });
});
