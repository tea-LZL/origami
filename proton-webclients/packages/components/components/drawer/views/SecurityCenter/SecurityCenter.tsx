import { selectCanDisplayAccountSecuritySection } from '@proton/account/accountSecurity/accountSecuritySlice';
import { baseUseSelector } from '@proton/react-redux-store/ProtonStoreContext';

import DrawerAppScrollContainer from '../shared/DrawerAppScrollContainer';
import AccountSecurity from './AccountSecurity/AccountSecurity';
import BreachAlertsSecurityCenter from './BreachAlerts/BreachAlertsSecurityCenter';
import ProtonSentinel from './ProtonSentinel/ProtonSentinel';

const SecurityCenter = () => {
    const canDisplayAccountSecurity = baseUseSelector(selectCanDisplayAccountSecuritySection);

    return (
        <DrawerAppScrollContainer>
            <ProtonSentinel />
            <BreachAlertsSecurityCenter />
            {canDisplayAccountSecurity && <AccountSecurity />}
        </DrawerAppScrollContainer>
    );
};

export default SecurityCenter;
