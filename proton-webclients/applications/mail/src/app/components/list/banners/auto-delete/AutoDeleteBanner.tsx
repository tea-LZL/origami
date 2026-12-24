import type { AutoDeleteBannerType } from './useAutodeleteBanner';
import AutoDeleteEnabledBanner from './variations/AutoDeleteEnabledBanner';

interface Props {
    columnLayout?: boolean;
    isCompactView?: boolean;
    bannerType: AutoDeleteBannerType;
}

const AutoDeleteBanner = ({ bannerType, columnLayout = false, isCompactView = false }: Props) => {
    // Origami lift: free upsell and paid enable banners are removed until the
    // local auto-delete feature exists (tracked in GitHub issue #32).
    if (bannerType !== 'enabled') {
        return null;
    }

    return (
        <div data-testid="auto-delete:banner">
            <AutoDeleteEnabledBanner columnLayout={columnLayout} isCompactView={isCompactView} />
        </div>
    );
};

export default AutoDeleteBanner;
