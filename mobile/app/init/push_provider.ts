// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {nativeApplicationVersion} from 'expo-application';
import {DeviceEventEmitter, NativeModules, Platform, type EmitterSubscription} from 'react-native';
import {RESULTS, checkNotifications} from 'react-native-permissions';

import {Device} from '@constants';
import DatabaseManager from '@database/manager';
import NetworkManager from '@managers/network_manager';
import {getVoIPDeviceToken} from '@queries/app/global';
import {getFullErrorMessage} from '@utils/errors';
import {logDebug} from '@utils/log';

export const ANDROID_PUSH_TOKEN_EVENT = 'BettermostPushTokenRegistered';

export type AndroidPushTokenEvent = {
    provider: string;
    deviceToken: string;
};

type BettermostPushProviderNativeModule = {
    getActiveProvider?: () => Promise<string | null>;
    register?: () => Promise<AndroidPushTokenEvent | null>;
    getLastRegisteredToken?: () => Promise<AndroidPushTokenEvent | null>;
};

// Supported Android push provider prefixes. Additional Android providers
// can be added here alongside their native PushProvider implementation.
const SUPPORTED_ANDROID_PUSH_PREFIXES = new Set<string>([
    Device.PUSH_NOTIFY_ANDROID_REACT_NATIVE,
    Device.PUSH_NOTIFY_HUAWEI_REACT_NATIVE,
]);

const getNativePushProvider = (): BettermostPushProviderNativeModule | undefined => {
    if (Platform.OS !== 'android') {
        return undefined;
    }

    return NativeModules.BettermostPushProvider as BettermostPushProviderNativeModule | undefined;
};

export const isSupportedAndroidPushPrefix = (prefix: string): boolean => {
    return SUPPORTED_ANDROID_PUSH_PREFIXES.has(prefix);
};

export const formatDeviceToken = (prefix: string, deviceToken: string): string => {
    return `${prefix}-v2:${deviceToken}`;
};

export const getActiveAndroidPushProvider = async (): Promise<string | null> => {
    const nativeModule = getNativePushProvider();
    if (!nativeModule?.getActiveProvider) {
        return null;
    }

    try {
        const provider = await nativeModule.getActiveProvider();
        if (provider && isSupportedAndroidPushPrefix(provider)) {
            return provider;
        }
        return null;
    } catch (error) {
        logDebug('PushProvider: failed to query active provider', getFullErrorMessage(error));
        return null;
    }
};

export const registerAndroidPushProvider = async (): Promise<AndroidPushTokenEvent | null> => {
    const nativeModule = getNativePushProvider();
    if (!nativeModule?.register) {
        return null;
    }

    try {
        const result = await nativeModule.register();
        if (result?.provider && result.deviceToken && isSupportedAndroidPushPrefix(result.provider)) {
            return result;
        }
        return null;
    } catch (error) {
        logDebug('PushProvider: failed to register active provider', getFullErrorMessage(error));
        return null;
    }
};

export const getLastRegisteredAndroidPushToken = async (): Promise<AndroidPushTokenEvent | null> => {
    const nativeModule = getNativePushProvider();
    if (!nativeModule?.getLastRegisteredToken) {
        return null;
    }

    try {
        const result = await nativeModule.getLastRegisteredToken();
        if (result?.provider && result.deviceToken && isSupportedAndroidPushPrefix(result.provider)) {
            return result;
        }
        return null;
    } catch (error) {
        logDebug('PushProvider: failed to read last registered token', getFullErrorMessage(error));
        return null;
    }
};

export const subscribeToAndroidPushTokenUpdates = (
    listener: (event: AndroidPushTokenEvent) => void,
): EmitterSubscription | undefined => {
    if (Platform.OS !== 'android') {
        return undefined;
    }

    return DeviceEventEmitter.addListener(ANDROID_PUSH_TOKEN_EVENT, listener);
};

export const syncDeviceTokenWithServers = async (deviceToken: string): Promise<void> => {
    const serverUrls = Object.keys(DatabaseManager.serverDatabases);
    if (!serverUrls.length || !deviceToken) {
        return;
    }

    let notificationDisabled = false;
    try {
        const res = await checkNotifications();
        const granted = res.status === RESULTS.GRANTED || res.status === RESULTS.LIMITED;
        notificationDisabled = !granted;
    } catch (error) {
        logDebug('PushProvider: failed to check notification permission state', getFullErrorMessage(error));
    }

    let voipDeviceToken = '';
    try {
        voipDeviceToken = await getVoIPDeviceToken();
    } catch (error) {
        logDebug('PushProvider: failed to read VoIP device token', getFullErrorMessage(error));
    }

    await Promise.all(serverUrls.map(async (serverUrl) => {
        try {
            const client = NetworkManager.getClient(serverUrl);
            await client.setExtraSessionProps(
                deviceToken,
                notificationDisabled,
                nativeApplicationVersion,
                voipDeviceToken || undefined,
            );
        } catch (error) {
            logDebug('PushProvider: failed to sync device token with server', serverUrl, getFullErrorMessage(error));
        }
    }));
};
