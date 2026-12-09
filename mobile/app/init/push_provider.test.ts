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
    formatDeviceToken,
    getActiveAndroidPushProvider,
    getLastRegisteredAndroidPushToken,
    isSupportedAndroidPushPrefix,
    registerAndroidPushProvider,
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
        Platform.OS = 'android';
        NativeModules.BettermostPushProvider = {
            getActiveProvider: jest.fn(),
            register: jest.fn(),
            getLastRegisteredToken: jest.fn(),
        };
        DatabaseManager.serverDatabases = {};
        jest.mocked(checkNotifications).mockResolvedValue({status: RESULTS.GRANTED, settings: {}});
        jest.mocked(getVoIPDeviceToken).mockResolvedValue('');
    });

    afterEach(() => {
        Platform.OS = originalOS;
        NativeModules.BettermostPushProvider = originalNativeModule;
        DatabaseManager.serverDatabases = originalServerDatabases;
    });

    it('should recognize supported Android push prefixes and format v2 device tokens', () => {
        expect(isSupportedAndroidPushPrefix(Device.PUSH_NOTIFY_ANDROID_REACT_NATIVE)).toBe(true);
        expect(isSupportedAndroidPushPrefix(Device.PUSH_NOTIFY_HUAWEI_REACT_NATIVE)).toBe(true);
        expect(isSupportedAndroidPushPrefix('unknown_rn')).toBe(false);
        expect(formatDeviceToken(Device.PUSH_NOTIFY_HUAWEI_REACT_NATIVE, 'IQAAAACy0:tok')).toBe('huawei_rn-v2:IQAAAACy0:tok');
    });

    it('should return null on iOS without invoking native Android module', async () => {
        Platform.OS = 'ios';

        expect(await getActiveAndroidPushProvider()).toBeNull();
        expect(await registerAndroidPushProvider()).toBeNull();
        expect(await getLastRegisteredAndroidPushToken()).toBeNull();
        expect(subscribeToAndroidPushTokenUpdates(jest.fn())).toBeUndefined();
        expect(NativeModules.BettermostPushProvider.getActiveProvider).not.toHaveBeenCalled();
    });

    it('should return active provider only when supported', async () => {
        NativeModules.BettermostPushProvider.getActiveProvider.mockResolvedValueOnce('huawei_rn');
        expect(await getActiveAndroidPushProvider()).toBe('huawei_rn');

        NativeModules.BettermostPushProvider.getActiveProvider.mockResolvedValueOnce('unsupported_rn');
        expect(await getActiveAndroidPushProvider()).toBeNull();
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

    it('should sync updated device token across all connected servers and isolate per-server errors', async () => {
        const serverA = 'https://server-a.example.com';
        const serverB = 'https://server-b.example.com';
        DatabaseManager.serverDatabases = {
            [serverA]: {} as ServerDatabase,
            [serverB]: {} as ServerDatabase,
        };

        const clientA = {setExtraSessionProps: jest.fn().mockRejectedValueOnce(new Error('offline'))};
        const clientB = {setExtraSessionProps: jest.fn().mockResolvedValueOnce({})};
        const getClientSpy = jest.spyOn(NetworkManager, 'getClient').mockImplementation((url) => {
            return (url === serverA ? clientA : clientB) as unknown as Client;
        });

        await syncDeviceTokenWithServers('huawei_rn-v2:hms-token-1');

        expect(clientA.setExtraSessionProps).toHaveBeenCalledWith('huawei_rn-v2:hms-token-1', false, '0.0.0', undefined);
        expect(clientB.setExtraSessionProps).toHaveBeenCalledWith('huawei_rn-v2:hms-token-1', false, '0.0.0', undefined);
        getClientSpy.mockRestore();
    });
});
