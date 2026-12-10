// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import urlParse from 'url-parse';

import {Sso} from '@constants';
import {DEFAULT_LOCALE} from '@i18n';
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
        const {error, alertShown} = await parseAndHandleDeepLink(path, undefined, undefined, true);
        if (error && !alertShown) {
            alertInvalidDeepLink(getIntlShape(DEFAULT_LOCALE));
        }
    }

    return null;
}
