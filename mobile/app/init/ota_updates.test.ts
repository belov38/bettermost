// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import * as Updates from 'expo-updates';
import {AppState, type AppStateStatus} from 'react-native';

import OtaUpdates from './ota_updates';

describe('OtaUpdates', () => {
    let appStateHandler: ((state: AppStateStatus) => void) | undefined;
    let removeMock: jest.Mock;

    beforeEach(() => {
        jest.clearAllMocks();
        OtaUpdates.cleanup();
        appStateHandler = undefined;
        removeMock = jest.fn();
        jest.spyOn(AppState, 'addEventListener').mockImplementation((_type, handler) => {
            appStateHandler = handler as (state: AppStateStatus) => void;
            return {remove: removeMock} as ReturnType<typeof AppState.addEventListener>;
        });
        Object.defineProperty(AppState, 'currentState', {value: 'active', configurable: true});
    });

    afterEach(() => {
        OtaUpdates.cleanup();
        Object.defineProperty(Updates, 'isEnabled', {value: false, configurable: true});
        jest.restoreAllMocks();
    });

    it('is a no-op when Updates.isEnabled is false', async () => {
        Object.defineProperty(Updates, 'isEnabled', {value: false, configurable: true});

        OtaUpdates.init();
        expect(AppState.addEventListener).not.toHaveBeenCalled();
        await expect(OtaUpdates.checkAndFetchUpdate()).resolves.toBe('disabled');
        expect(Updates.checkForUpdateAsync).not.toHaveBeenCalled();
    });

    it('checks and downloads updates when returning to foreground and throttles repeats', async () => {
        Object.defineProperty(Updates, 'isEnabled', {value: true, configurable: true});
        jest.mocked(Updates.checkForUpdateAsync).mockResolvedValue({isAvailable: true} as Updates.UpdateCheckResult);
        jest.mocked(Updates.fetchUpdateAsync).mockResolvedValue({
            isNew: true,
            isRollBackToEmbedded: false,
            manifest: {id: 'update-123'} as Updates.Manifest,
        });

        let now = 1_000_000_000;
        jest.spyOn(Date, 'now').mockImplementation(() => now);

        OtaUpdates.init();
        expect(AppState.addEventListener).toHaveBeenCalledTimes(1);

        // Transition active -> background -> active triggers a check
        appStateHandler?.('background');
        appStateHandler?.('active');
        await Promise.resolve();
        await Promise.resolve();

        expect(Updates.checkForUpdateAsync).toHaveBeenCalledTimes(1);
        expect(Updates.fetchUpdateAsync).toHaveBeenCalledTimes(1);

        // Immediate repeat is throttled
        now += 60_000;
        appStateHandler?.('background');
        appStateHandler?.('active');
        await Promise.resolve();
        expect(Updates.checkForUpdateAsync).toHaveBeenCalledTimes(1);

        // After 15 minutes, checks again
        now += 15 * 60 * 1000;
        jest.mocked(Updates.checkForUpdateAsync).mockResolvedValueOnce({isAvailable: false} as Updates.UpdateCheckResult);
        appStateHandler?.('background');
        appStateHandler?.('active');
        await Promise.resolve();
        expect(Updates.checkForUpdateAsync).toHaveBeenCalledTimes(2);
        expect(Updates.fetchUpdateAsync).toHaveBeenCalledTimes(1);

        OtaUpdates.cleanup();
        expect(removeMock).toHaveBeenCalledTimes(1);
    });

    it('returns error without throwing if check fails', async () => {
        Object.defineProperty(Updates, 'isEnabled', {value: true, configurable: true});
        jest.mocked(Updates.checkForUpdateAsync).mockRejectedValueOnce(new Error('offline'));

        await expect(OtaUpdates.checkAndFetchUpdate()).resolves.toBe('error');
    });
});
