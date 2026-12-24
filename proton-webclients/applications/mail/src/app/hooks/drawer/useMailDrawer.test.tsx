import { renderHook } from '@testing-library/react';

import CalendarDrawerAppButton from '@proton/components/components/drawer/drawerAppButtons/CalendarDrawerAppButton';
import ContactDrawerAppButton from '@proton/components/components/drawer/drawerAppButtons/ContactDrawerAppButton';
import LumoDrawerAppButton from '@proton/components/components/drawer/drawerAppButtons/LumoDrawerAppButton';
import ReferralAppButton from '@proton/components/components/drawer/drawerAppButtons/ReferralAppButton';
import SecurityCenterDrawerAppButton from '@proton/components/components/drawer/drawerAppButtons/SecurityCenterDrawerAppButton';
import VPNDrawerAppButton from '@proton/components/components/drawer/drawerAppButtons/VPNDrawerAppButton';
import useAllowedProducts from '@proton/components/containers/organization/accessControl/useAllowedProducts';
import useDrawer from '@proton/components/hooks/drawer/useDrawer';
import { Product } from '@proton/shared/lib/ProductEnum';
import type { OrganizationSettingsAllowedProduct } from '@proton/shared/lib/interfaces/Organization';

import { getStoreWrapper } from '../../helpers/tests/render';
import useMailDrawer from './useMailDrawer';

vi.mock('@proton/components/containers/organization/accessControl/useAllowedProducts', () => ({
    __esModule: true,
    default: vi.fn(),
}));
vi.mock('@proton/components/hooks/drawer/useDrawer', () => ({ __esModule: true, default: vi.fn() }));

const setAppInView = (appInView: string | undefined) => {
    vi.mocked(useDrawer).mockReturnValue({
        appInView,
        showDrawerSidebar: true,
    } as unknown as ReturnType<typeof useDrawer>);
};

beforeEach(() => {
    setAppInView(undefined);
    vi.mocked(useAllowedProducts).mockReturnValue([new Set<OrganizationSettingsAllowedProduct>(), false]);
});

const renderMailDrawer = () => {
    const { Wrapper } = getStoreWrapper({});
    return renderHook(() => useMailDrawer(), { wrapper: Wrapper });
};

describe('useMailDrawer', () => {
    it('keeps Contacts, Calendar, and Security center drawer buttons', () => {
        vi.mocked(useAllowedProducts).mockReturnValue([
            new Set<OrganizationSettingsAllowedProduct>([Product.Calendar]),
            false,
        ]);

        const { result } = renderMailDrawer();

        expect(result.current.drawerSidebarButtons.map((button) => button.type)).toEqual([
            ContactDrawerAppButton,
            CalendarDrawerAppButton,
            SecurityCenterDrawerAppButton,
        ]);
    });

    it('omits Proton promotional drawer buttons (Lumo, VPN, referral)', () => {
        vi.mocked(useAllowedProducts).mockReturnValue([
            new Set<OrganizationSettingsAllowedProduct>([Product.Calendar]),
            false,
        ]);

        const { result } = renderMailDrawer();
        const buttonTypes = result.current.drawerSidebarButtons.map((button) => button.type);

        expect(buttonTypes).not.toContain(LumoDrawerAppButton);
        expect(buttonTypes).not.toContain(VPNDrawerAppButton);
        expect(buttonTypes).not.toContain(ReferralAppButton);
    });
});
