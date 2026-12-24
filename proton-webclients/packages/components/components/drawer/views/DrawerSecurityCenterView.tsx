import { c } from 'ttag';

import clsx from '@proton/utils/clsx';

import { useIsNgc } from '../../../hooks/useIsNgc';
import type { SelectedDrawerOption } from './DrawerView';
import DrawerView from './DrawerView';
import SecurityCenter from './SecurityCenter/SecurityCenter';

import './SecurityCenter/SecurityCenter.scss';

const DrawerSecurityCenterView = () => {
    const isNgc = useIsNgc();
    const tab: SelectedDrawerOption = {
        text: c('Title').t`Security center`,
        value: 'security-center',
    };

    return (
        <DrawerView
            tab={tab}
            id="drawer-app-security-center"
            className={clsx('securityCenter', !isNgc && 'bg-lowered')}
        >
            <SecurityCenter />
        </DrawerView>
    );
};

export default DrawerSecurityCenterView;
