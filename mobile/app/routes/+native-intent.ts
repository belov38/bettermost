// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {router} from 'expo-router';
import urlParse from 'url-parse';

import {Launch, Sso} from '@constants';
import {DEFAULT_LOCALE} from '@i18n';
import {getActiveServerUrl} from '@init/credentials';
import {determineRouteFromLaunchProps} from '@init/launch';
import {dismissBottomSheet, dismissToStackRoot, propsToParams} from '@screens/navigation';
import {NavigationStore} from '@store/navigation_store';
import {alertInvalidDeepLink, parseAndHandleDeepLink} from '@utils/deep_link';
import {getIntlShape} from '@utils/general';

const isSsoCallbackUrl = (url: string) => {
    const lower = url.toLowerCase();
    return lower.startsWith(Sso.REDIRECT_URL_SCHEME.toLowerCase()) ||
        lower.startsWith(Sso.REDIRECT_URL_SCHEME_DEV.toLowerCase());
};

// OS URLs never reach expo-router routing, because the app's own deep link handling consumes them.
// The cold start URL goes to the root route, whose launch logic reads it with Linking.getInitialURL.
export async function redirectSystemPath({path, initial}: {path: string; initial: boolean}) {
    // SSO callbacks are consumed by the SSO screen listener, so they must not be handled as deep links
    if (isSsoCallbackUrl(path)) {
        return null;
    }

    if (initial) {
        return '/';
    }

    if (urlParse(path).host) {
        const {error, alertShown, signedIn, needsEntry} = await parseAndHandleDeepLink(path, undefined, undefined, true);
        if (error && !alertShown) {
            alertInvalidDeepLink(getIntlShape(DEFAULT_LOCALE));
        }

        if (signedIn) {
            await dismissBottomSheet();
            await dismissToStackRoot();
            if (NavigationStore.isModalOpen()) {
                await dismissToStackRoot();
            }

            const serverUrl = await getActiveServerUrl();
            const launchRoute = await determineRouteFromLaunchProps({launchType: Launch.Normal, serverUrl, coldStart: Boolean(needsEntry)});
            router.replace({pathname: launchRoute.route, params: propsToParams(launchRoute.params)});
        }
    }

    return null;
}
