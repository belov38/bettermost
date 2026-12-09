// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {DeviceEventEmitter, NativeModules, Platform} from 'react-native';

import {
    ANDROID_PUSH_TOKEN_UPDATED_EVENT,
    getActiveAndroidPushProvider,
    getLoginCompatibleDeviceToken,
    isAndroidPushProviderAvailable,
    registerAndroidPushChannel,
    subscribeAndroidPushTokenUpdates,
} from './android_push_provider';

describe('android_push_provider', () => {
    const originalPlatform = Platform.OS;
    const originalModule = NativeModules.AndroidPushProvider;

    afterEach(() => {
        Platform.OS = originalPlatform;
        NativeModules.AndroidPushProvider = originalModule;
        jest.restoreAllMocks();
    });

    it('should report unavailable on iOS even when native module exists', async () => {
        Platform.OS = 'ios';
        NativeModules.AndroidPushProvider = {
            register: jest.fn(),
            getActiveProvider: jest.fn(),
            addListener: jest.fn(),
            removeListeners: jest.fn(),
        };

        expect(isAndroidPushProviderAvailable()).toBe(false);
        await expect(registerAndroidPushChannel()).resolves.toBeNull();
        expect(subscribeAndroidPushTokenUpdates(jest.fn())).toBeUndefined();
    });

    it('should report unavailable on Android when native module is absent', async () => {
        Platform.OS = 'android';
        delete NativeModules.AndroidPushProvider;

        expect(isAndroidPushProviderAvailable()).toBe(false);
        await expect(registerAndroidPushChannel()).resolves.toBeNull();
        expect(subscribeAndroidPushTokenUpdates(jest.fn())).toBeUndefined();
    });

    it('should delegate registration and token update subscription to native module on Android', async () => {
        Platform.OS = 'android';
        const registerMock = jest.fn().mockResolvedValue({
            provider: 'rustore_rn',
            deviceToken: 'rs-token-1',
        });
        const getActiveProviderMock = jest.fn().mockResolvedValue('rustore_rn');
        NativeModules.AndroidPushProvider = {
            register: registerMock,
            getActiveProvider: getActiveProviderMock,
            addListener: jest.fn(),
            removeListeners: jest.fn(),
        };

        expect(isAndroidPushProviderAvailable()).toBe(true);
        await expect(getActiveAndroidPushProvider()).resolves.toBe('rustore_rn');
        await expect(registerAndroidPushChannel()).resolves.toEqual({
            provider: 'rustore_rn',
            deviceToken: 'rs-token-1',
        });
        expect(registerMock).toHaveBeenCalledTimes(1);

        const listener = jest.fn();
        const returnedSub = subscribeAndroidPushTokenUpdates(listener);
        expect(returnedSub).toBeDefined();

        DeviceEventEmitter.emit(ANDROID_PUSH_TOKEN_UPDATED_EVENT, {
            provider: 'rustore_rn',
            deviceToken: 'rs-token-2',
        });
        expect(listener).toHaveBeenCalledWith({
            provider: 'rustore_rn',
            deviceToken: 'rs-token-2',
        });

        returnedSub?.remove();
        DeviceEventEmitter.emit(ANDROID_PUSH_TOKEN_UPDATED_EVENT, {
            provider: 'rustore_rn',
            deviceToken: 'rs-token-3',
        });
        expect(listener).toHaveBeenCalledTimes(1);
    });

    it('should preserve legacy prefixes and omit vendor prefixes from pre-auth login requests', () => {
        expect(getLoginCompatibleDeviceToken('apple_rn-v2:tok1')).toBe('apple_rn-v2:tok1');
        expect(getLoginCompatibleDeviceToken('apple_rnbeta-v2:tok2')).toBe('apple_rnbeta-v2:tok2');
        expect(getLoginCompatibleDeviceToken('android_rn-v2:tok3')).toBe('android_rn-v2:tok3');
        expect(getLoginCompatibleDeviceToken('android_rn:tok4')).toBe('android_rn:tok4');
        expect(getLoginCompatibleDeviceToken('rustore_rn-v2:tok5')).toBe('');
        expect(getLoginCompatibleDeviceToken('rustore_rn:tok6')).toBe('');
        expect(getLoginCompatibleDeviceToken('')).toBe('');
        expect(getLoginCompatibleDeviceToken('malformed')).toBe('');
    });
});
