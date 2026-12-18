// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

// *******************************************************************
// - [#] indicates a test step (e.g. # Go to a screen)
// - [*] indicates an assertion (e.g. * Check the title)
// - Use element testID when selecting an element. Create one if none.
// *******************************************************************

import {serverOneUrl} from '@support/test_config';
import {
    LoginScreen,
    ServerScreen,
} from '@support/ui/screen';
import {expect} from 'detox';

describe('Server Login - Preauth Secret Connection', () => {
    const {
        serverUrlInput,
        serverDisplayNameInput,
        preauthSecretInput,
        preauthSecretHelp,
    } = ServerScreen;

    beforeEach(async () => {
        // * Verify on server screen
        await ServerScreen.toBeVisible();

        await serverUrlInput.clearText();
    });

    afterEach(async () => {
        // # Navigate back to server screen if we ended up on login screen
        try {
            await LoginScreen.toBeVisible();
            await LoginScreen.back();
            await ServerScreen.toBeVisible();
        } catch (error) {
            // Not on login screen, no need to navigate back
        }
    });

    it('MM-T5000_1 - only asks for the address before connecting', async () => {
        await expect(serverUrlInput).toBeVisible();
        await expect(serverDisplayNameInput).not.toExist();
        await expect(preauthSecretInput).not.toExist();
        await expect(preauthSecretHelp).not.toExist();
    });

    const protectedServerTest = process.env.PREAUTH_SERVER_URL && process.env.PREAUTH_SERVER_SECRET ? it : it.skip;
    protectedServerTest('MM-T5000_2 - requests a secret when the server requires it', async () => {
        await ServerScreen.connectToServerWithPreauthSecret(process.env.PREAUTH_SERVER_URL!, process.env.PREAUTH_SERVER_SECRET!);
        await LoginScreen.toBeVisible();
    });

    it('MM-T5000_3 - should connect to server without preauth secret', async () => {
        // # Connect to server using the standard method (no preauth secret)
        await ServerScreen.connectToServer(serverOneUrl);

        // * Verify successful connection to login screen
        await LoginScreen.toBeVisible();
    });
});
