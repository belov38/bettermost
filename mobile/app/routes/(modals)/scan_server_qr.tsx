// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import React, {useCallback} from 'react';
import {useIntl} from 'react-intl';

import {useTheme} from '@context/theme';
import {useNavigationHeader} from '@hooks/navigation_header';
import {usePropsFromParams} from '@hooks/props_from_params';
import {navigateBack} from '@screens/navigation';
import ScanServerQrScreen, {type ValidScannedQrResult} from '@screens/scan_server_qr';
import {completeMobileQrSignInNavigation} from '@screens/scan_server_qr/helpers';
import {handleDeepLink} from '@utils/deep_link';

type ScanServerQrRouteProps = {
    theme?: Theme;
};

export default function ScanServerQrRoute() {
    const intl = useIntl();
    const contextTheme = useTheme();
    const {theme: themeProp} = usePropsFromParams<ScanServerQrRouteProps>();
    const theme = themeProp || contextTheme;

    useNavigationHeader({
        showWhenPushed: true,
        headerOptions: {
            headerShown: false,
        },
    });

    const handleClose = useCallback(() => {
        navigateBack();
    }, []);

    const handleScanned = useCallback(async (scanned: ValidScannedQrResult) => {
        await navigateBack();

        if (scanned.type === 'mobile_qr_login') {
            const result = await handleDeepLink(scanned.deepLink, intl);
            if (result.signedIn) {
                await completeMobileQrSignInNavigation(result.needsEntry);
            }
            return;
        }

        await handleDeepLink(scanned.deepLink, intl);
    }, [intl]);

    return (
        <ScanServerQrScreen
            onClose={handleClose}
            onScanned={handleScanned}
            theme={theme}
        />
    );
}
