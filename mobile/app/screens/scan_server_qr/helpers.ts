// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {router} from 'expo-router';

import {Launch} from '@constants';
import {getActiveServerUrl} from '@init/credentials';
import {determineRouteFromLaunchProps} from '@init/launch';
import {dismissBottomSheet, dismissToStackRoot, propsToParams} from '@screens/navigation';
import {NavigationStore} from '@store/navigation_store';

/**
 * Transitions the app into the newly signed-in server after a Mobile QR Login
 * completes, matching the warm-start post-login flow in +native-intent.ts.
 */
export async function completeMobileQrSignInNavigation(needsEntry?: boolean): Promise<void> {
    await dismissBottomSheet();
    await dismissToStackRoot();
    if (NavigationStore.isModalOpen()) {
        await dismissToStackRoot();
    }

    const serverUrl = await getActiveServerUrl();
    const launchRoute = await determineRouteFromLaunchProps({
        launchType: Launch.Normal,
        serverUrl,
        coldStart: Boolean(needsEntry),
    });
    router.replace({
        pathname: launchRoute.route,
        params: propsToParams(launchRoute.params),
    });
}
