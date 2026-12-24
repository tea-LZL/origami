import { c } from 'ttag';

import { APPS } from '@proton/shared/lib/constants';
import type { Optional } from '@proton/shared/lib/interfaces/utils';

import useDrawer from '../../../hooks/drawer/useDrawer';
import useDynamicMonthDay from '../../../hooks/useDynamicMonthDay';
import CalendarDrawerLogo from '../drawerIcons/CalendarDrawerLogo';
import type { Props } from './DrawerAppButton';
import DrawerAppButton from './DrawerAppButton';

interface CalendarDrawerAppButtonProps extends Optional<Omit<Props, 'tooltipText' | 'buttonContent'>, 'onClick'> {}

const CalendarDrawerAppButton = ({ onClick, ...rest }: CalendarDrawerAppButtonProps) => {
    const { toggleDrawerApp } = useDrawer();
    const monthDay = useDynamicMonthDay();

    const handleClick = () => {
        onClick?.();
        toggleDrawerApp({ app: APPS.PROTONCALENDAR })();
    };

    return (
        <DrawerAppButton
            key="toggle-calendar-drawer-app-button"
            tooltipText="Calendar"
            data-testid="calendar-drawer-app-button:calendar-icon"
            buttonContent={<CalendarDrawerLogo monthDay={monthDay} />}
            onClick={handleClick}
            alt={c('Action').t`Toggle Calendar app`}
            aria-controls="drawer-app-iframe-proton-calendar"
            {...rest}
        />
    );
};

export default CalendarDrawerAppButton;
