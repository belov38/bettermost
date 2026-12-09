// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {DeviceEventEmitter, NativeModules, Platform} from 'react-native';
import {RESULTS, checkNotifications} from 'react-native-permissions';

import {Device} from '@constants';
import DatabaseManager from '@database/manager';
import NetworkManager from '@managers/network_manager';
import {getVoIPDeviceToken} from '@queries/app/global';

import {
    ANDROID_PUSH_TOKEN_EVENT,
    confirmAndroidPushProvider,
    flushPendingDeviceTokenSync,
    formatDeviceToken,
    getActiveAndroidPushProvider,
    getDeviceTokenForLogin,
    getLastRegisteredAndroidPushToken,
    hasPendingDeviceTokenSync,
    isAlternativeAndroidPushToken,
    isSupportedAndroidPushPrefix,
    registerAndroidPushProvider,
    resetDeviceTokenSyncState,
    subscribeToAndroidPushTokenUpdates,
    syncDeviceTokenWithServers,
} from './push_provider';

import type {Client} from '@client/rest';
import type {ServerDatabase} from '@typings/database/database';

jest.mock('@queries/app/global', () => ({
    getVoIPDeviceToken: jest.fn(),
}));

describe('push_provider', () => {
    const originalOS = Platform.OS;
    const originalNativeModule = NativeModules.BettermostPushProvider;
    const originalServerDatabases = DatabaseManager.serverDatabases;

    beforeEach(() => {
        jest.clearAllMocks();
        resetDeviceTokenSyncState();
        Platform.OS = 'android';
        NativeModules.BettermostPushProvider = {
            getActiveProvider: jest.fn(),
            register: jest.fn(),
            getLastRegisteredToken: jest.fn(),
            confirmActiveProvider: jest.fn(),
        };
        DatabaseManager.serverDatabases = {};
        jest.mocked(checkNotifications).mockResolvedValue({status: RESULTS.GRANTED, settings: {}});
        jest.mocked(getVoIPDeviceToken).mockResolvedValue('');
    });

    afterEach(() => {
        Platform.OS = originalOS;
        NativeModules.BettermostPushProvider = originalNativeModule;
        DatabaseManager.serverDatabases = originalServerDatabases;
        resetDeviceTokenSyncState();
    });

    it('should recognize supported Android push prefixes and format v2 device tokens', () => {
        expect(isSupportedAndroidPushPrefix(Device.PUSH_NOTIFY_ANDROID_REACT_NATIVE)).toBe(true);
        expect(isSupportedAndroidPushPrefix(Device.PUSH_NOTIFY_HUAWEI_REACT_NATIVE)).toBe(true);
        expect(isSupportedAndroidPushPrefix('unknown_rn')).toBe(false);
        expect(formatDeviceToken(Device.PUSH_NOTIFY_HUAWEI_REACT_NATIVE, 'IQAAAACy0:tok')).toBe('huawei_rn-v2:IQAAAACy0:tok');
    });

    it('should omit alternative Android vendor prefixes during pre-auth login while preserving legacy FCM/APNs tokens', () => {
        expect(isAlternativeAndroidPushToken('huawei_rn-v2:hms-tok')).toBe(true);
        expect(isAlternativeAndroidPushToken('huawei_rn:hms-tok')).toBe(true);
        expect(isAlternativeAndroidPushToken('android_rn-v2:fcm-tok')).toBe(false);
        expect(isAlternativeAndroidPushToken('apple_rn-v2:apns-tok')).toBe(false);
        expect(isAlternativeAndroidPushToken('apple_rnbeta-v2:apns-tok')).toBe(false);

        expect(getDeviceTokenForLogin('huawei_rn-v2:hms-tok')).toBe('');
        expect(getDeviceTokenForLogin('huawei_rn:hms-tok')).toBe('');
        expect(getDeviceTokenForLogin('android_rn-v2:fcm-tok')).toBe('android_rn-v2:fcm-tok');
        expect(getDeviceTokenForLogin('apple_rn-v2:apns-tok')).toBe('apple_rn-v2:apns-tok');
        expect(getDeviceTokenForLogin('apple_rnbeta-v2:apns-tok')).toBe('apple_rnbeta-v2:apns-tok');
    });

    it('should return null on iOS without invoking native Android module', async () => {
        Platform.OS = 'ios';

        expect(await getActiveAndroidPushProvider()).toBeNull();
        expect(await registerAndroidPushProvider()).toBeNull();
        expect(await getLastRegisteredAndroidPushToken()).toBeNull();
        expect(subscribeToAndroidPushTokenUpdates(jest.fn())).toBeUndefined();
        confirmAndroidPushProvider(Device.PUSH_NOTIFY_HUAWEI_REACT_NATIVE);
        expect(NativeModules.BettermostPushProvider.getActiveProvider).not.toHaveBeenCalled();
        expect(NativeModules.BettermostPushProvider.confirmActiveProvider).not.toHaveBeenCalled();
    });

    it('should return active provider only when supported and confirm active provider on Android', async () => {
        NativeModules.BettermostPushProvider.getActiveProvider.mockResolvedValueOnce('huawei_rn');
        expect(await getActiveAndroidPushProvider()).toBe('huawei_rn');

        NativeModules.BettermostPushProvider.getActiveProvider.mockResolvedValueOnce('unsupported_rn');
        expect(await getActiveAndroidPushProvider()).toBeNull();

        confirmAndroidPushProvider('huawei_rn');
        expect(NativeModules.BettermostPushProvider.confirmActiveProvider).toHaveBeenCalledWith('huawei_rn');
    });

    it('should return registration result from native register and last token methods', async () => {
        NativeModules.BettermostPushProvider.register.mockResolvedValueOnce({
            provider: 'huawei_rn',
            deviceToken: 'hms-token-1',
        });
        expect(await registerAndroidPushProvider()).toEqual({
            provider: 'huawei_rn',
            deviceToken: 'hms-token-1',
        });

        NativeModules.BettermostPushProvider.getLastRegisteredToken.mockResolvedValueOnce({
            provider: 'huawei_rn',
            deviceToken: 'hms-token-2',
        });
        expect(await getLastRegisteredAndroidPushToken()).toEqual({
            provider: 'huawei_rn',
            deviceToken: 'hms-token-2',
        });
    });

    it('should subscribe to native Android push token events', () => {
        const listener = jest.fn();
        const sub = subscribeToAndroidPushTokenUpdates(listener);
        expect(sub).toBeDefined();

        DeviceEventEmitter.emit(ANDROID_PUSH_TOKEN_EVENT, {
            provider: 'huawei_rn',
            deviceToken: 'rotated-token',
        });

        expect(listener).toHaveBeenCalledWith({
            provider: 'huawei_rn',
            deviceToken: 'rotated-token',
        });
        sub?.remove();
    });

    it('should track per-server sync failure while offline and retry only pending servers on reconnect', async () => {
        const serverA = 'https://server-a.example.com';
        const serverB = 'https://server-b.example.com';
        DatabaseManager.serverDatabases = {
            [serverA]: {} as ServerDatabase,
            [serverB]: {} as ServerDatabase,
        };

        const clientA = {
            setExtraSessionProps: jest.fn().
                mockRejectedValueOnce(new Error('offline')).
                mockResolvedValueOnce({}),
        };
        const clientB = {setExtraSessionProps: jest.fn().mockResolvedValueOnce({})};
        const getClientSpy = jest.spyOn(NetworkManager, 'getClient').mockImplementation((url) => {
            return (url === serverA ? clientA : clientB) as unknown as Client;
        });

        await syncDeviceTokenWithServers('huawei_rn-v2:hms-token-1');

        expect(clientA.setExtraSessionProps).toHaveBeenCalledTimes(1);
        expect(clientB.setExtraSessionProps).toHaveBeenCalledTimes(1);
        expect(hasPendingDeviceTokenSync(serverA)).toBe(true);
        expect(hasPendingDeviceTokenSync(serverB)).toBe(false);

        // On reconnect, server A retries and succeeds; server B is already synced (no-op).
        await flushPendingDeviceTokenSync(serverB);
        expect(clientB.setExtraSessionProps).toHaveBeenCalledTimes(1);

        await flushPendingDeviceTokenSync(serverA);
        expect(clientA.setExtraSessionProps).toHaveBeenCalledTimes(2);
        expect(clientA.setExtraSessionProps).toHaveBeenLastCalledWith('huawei_rn-v2:hms-token-1', false, '0.0.0', undefined);
        expect(hasPendingDeviceTokenSync(serverA)).toBe(false);
        expect(hasPendingDeviceTokenSync()).toBe(false);

        getClientSpy.mockRestore();
    });

    it('should serialize per-server syncs so a newer token B always supersedes an in-flight token A', async () => {
        const serverUrl = 'https://chat.example.com';
        DatabaseManager.serverDatabases = {
            [serverUrl]: {} as ServerDatabase,
        };

        let resolveFirst!: () => void;
        const firstCallPromise = new Promise<Record<string, never>>((resolve) => {
            resolveFirst = () => resolve({});
        });
        const sentTokens: string[] = [];
        const mockClient = {
            setExtraSessionProps: jest.fn().mockImplementation((token: string) => {
                sentTokens.push(token);
                if (sentTokens.length === 1) {
                    return firstCallPromise;
                }
                return Promise.resolve({});
            }),
        };
        const getClientSpy = jest.spyOn(NetworkManager, 'getClient').mockReturnValue(mockClient as unknown as Client);

        // Start sync for token A, then while A is still in flight, rotate to token B.
        const syncA = syncDeviceTokenWithServers('huawei_rn-v2:token-A');
        await new Promise((resolve) => setImmediate(resolve));
        expect(sentTokens).toEqual(['huawei_rn-v2:token-A']);

        const syncB = syncDeviceTokenWithServers('huawei_rn-v2:token-B');

        // Second call must wait for in-flight A instead of racing out of order.
        expect(sentTokens).toEqual(['huawei_rn-v2:token-A']);

        resolveFirst();
        await Promise.all([syncA, syncB]);

        expect(sentTokens).toEqual(['huawei_rn-v2:token-A', 'huawei_rn-v2:token-B']);
        expect(hasPendingDeviceTokenSync(serverUrl)).toBe(false);

        getClientSpy.mockRestore();
    });
});
