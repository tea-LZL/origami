import { useEffect, useState } from 'react';

import AppVersion from '@proton/components/components/version/AppVersion';

import { origamiInvoke } from './adapter';

/** Real Origami version in the sidebar footer (instead of Proton's
 *  placeholder build version). */
const OrigamiAppVersion = () => {
    const [version, setVersion] = useState<string | undefined>(undefined);

    useEffect(() => {
        let alive = true;
        origamiInvoke('app_info')
            .then((info: any) => {
                if (!alive) return;
                const value = info?.coreVersion || info?.shellVersion;
                if (value) setVersion(String(value));
            })
            .catch(() => {});
        return () => {
            alive = false;
        };
    }, []);

    if (!version) return null;
    return <AppVersion appVersion={version} appName="Origami" />;
};

export default OrigamiAppVersion;
