// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

// *******************************************************************
// - [#] indicates a test step (e.g. # Go to a screen)
// - [*] indicates an assertion (e.g. * Check the title)
// - Use element testID when selecting an element. Create one if none.
// *******************************************************************

import {serverOneUrl} from '@support/test_config';
import {Alert} from '@support/ui/component';
import {
    LoginScreen,
    ServerScreen,
} from '@support/ui/screen';
import {isIos, timeouts, wait} from '@support/utils';
import {expect} from 'detox';

describe('Server Login - Connect to Server', () => {
    const {
        connectButton,
        connectButtonDisabled,
        headerDescription,
        headerTitleConnectToServer,
        serverUrlInput,
        serverUrlInputError,
    } = ServerScreen;

    beforeEach(async () => {
        // * Verify on server screen
        await ServerScreen.toBeVisible();

        // # Clear fields
        await expect(serverUrlInput).toBeVisible();
        await serverUrlInput.clearText();
    });

    it('MM-T4676_1 - should match elements on server screen', async () => {
        // * Verify basic elements on server screen
        await expect(headerTitleConnectToServer).toHaveText('Sign in to Bettermost');
        await expect(headerDescription).toBeVisible();
        await expect(ServerScreen.serverDisplayNameInput).not.toExist();
        await expect(serverUrlInput).toBeVisible();
        await expect(connectButtonDisabled).toBeVisible();
    });

    it('MM-T4676_2 - enables Connect with just a server URL', async () => {
        await expect(connectButtonDisabled).toBeVisible();
        await serverUrlInput.replaceText(serverOneUrl);
        await expect(connectButton).toBeVisible();
    });

    it('MM-T4676_3 - should show invalid url error on invalid server url', async () => {
        // # Connect with invalid server url
        const invalidServerUrl = 'invalid';
        await device.setURLBlacklist([invalidServerUrl]);
        await serverUrlInput.replaceText(invalidServerUrl);
        await connectButton.tap();
        await wait(timeouts.ONE_SEC);

        // * Verify invalid url error
        await waitFor(serverUrlInputError).toExist().withTimeout(timeouts.TEN_SEC);
        const expectedErrorText = isIos()
            ? 'URLSessionTask failed with error: A server with the specified hostname could not be found.'
            : 'Unable to resolve host "invalid": No address associated with hostname';

        await expect(serverUrlInputError).toHaveText(expectedErrorText);
    });

    it('MM-T4676_4 - should show connection error on invalid ssl or invalid host', async () => {
        // # Connect to a real host with an expired SSL certificate — no URL blacklist, so this
        // # exercises the device's actual TLS handshake and native cert-trust prompt
        const expiredServerUrl = 'expired.badssl.com';

        await serverUrlInput.replaceText(expiredServerUrl);
        await connectButton.tap();
        await wait(timeouts.ONE_SEC);

        // * Verify invalid SSL cert error
        await waitFor(serverUrlInputError).toExist().withTimeout(timeouts.TEN_SEC);
        await expect(serverUrlInputError).toBeVisible();
    });

    it('MM-T4676_5 - should show login screen on successful connection to server', async () => {
        // # Connect to server with valid server url
        await serverUrlInput.replaceText(serverOneUrl);
        await connectButton.tap();
        await wait(timeouts.ONE_SEC);

        if (isIos() && !process.env.CI) {
            // # Tap alert okay button (may not appear if server has push notifications configured)
            try {
                await waitFor(Alert.okayButton).toExist().withTimeout(timeouts.TEN_SEC);
                await Alert.okayButton.tap();
            } catch {
                // Alert did not appear — server has push notifications configured
            }
        }

        // * Verify on login screen
        await LoginScreen.toBeVisible();
    });
});
