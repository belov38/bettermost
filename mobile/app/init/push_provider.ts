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
    confirmActiveProvider?: (provider: string) => void;
};

// Supported Android push provider prefixes. Additional Android providers
// can be added here alongside their native PushProvider implementation.
const SUPPORTED_ANDROID_PUSH_PREFIXES = new Set<string>([
    Device.PUSH_NOTIFY_ANDROID_REACT_NATIVE,
    Device.PUSH_NOTIFY_HUAWEI_REACT_NATIVE,
]);

// Non-legacy Android vendor prefixes that older Mattermost/Bettermost servers
// reject in DoLogin with HTTP 400. These are omitted during pre-auth login
// requests and attached post-login via PUT /api/v4/users/sessions/device.
const ALTERNATIVE_ANDROID_PUSH_PREFIXES = new Set<string>([
    Device.PUSH_NOTIFY_HUAWEI_REACT_NATIVE,
]);

let latestDeviceToken = '';
const syncedTokenByServer = new Map<string, string>();
const pendingSyncServers = new Set<string>();
const inFlightSyncByServer = new Map<string, Promise<void>>();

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

export const isAlternativeAndroidPushToken = (deviceToken: string): boolean => {
    if (!deviceToken) {
        return false;
    }
    const colonIndex = deviceToken.indexOf(':');
    if (colonIndex <= 0) {
        return false;
    }
    let platform = deviceToken.slice(0, colonIndex);
    const versionIndex = platform.lastIndexOf('-v');
    if (versionIndex !== -1 && /^\d+$/.test(platform.slice(versionIndex + 2))) {
        platform = platform.slice(0, versionIndex);
    }
    return ALTERNATIVE_ANDROID_PUSH_PREFIXES.has(platform);
};

/**
 * Returns `deviceToken` unchanged for legacy FCM/APNs registrations and empty
 * string for alternative Android vendor prefixes (e.g. `huawei_rn-v2:...`) so
 * older servers do not reject login with HTTP 400; post-login session setup
 * attaches the vendor token via `setExtraSessionProps`.
 */
export const getDeviceTokenForLogin = (deviceToken: string): string => {
    return isAlternativeAndroidPushToken(deviceToken) ? '' : deviceToken;
};

export const confirmAndroidPushProvider = (provider: string): void => {
    if (Platform.OS !== 'android' || !provider || !isSupportedAndroidPushPrefix(provider)) {
        return;
    }

    try {
        getNativePushProvider()?.confirmActiveProvider?.(provider);
    } catch (error) {
        logDebug('PushProvider: failed to confirm active provider', getFullErrorMessage(error));
    }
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

export const hasPendingDeviceTokenSync = (serverUrl?: string): boolean => {
    if (serverUrl) {
        if (pendingSyncServers.has(serverUrl)) {
            return true;
        }
        return Boolean(latestDeviceToken && syncedTokenByServer.get(serverUrl) !== latestDeviceToken && serverUrl in DatabaseManager.serverDatabases);
    }
    return pendingSyncServers.size > 0;
};

export const resetDeviceTokenSyncState = (): void => {
    latestDeviceToken = '';
    syncedTokenByServer.clear();
    pendingSyncServers.clear();
    inFlightSyncByServer.clear();
};

const runSerializedServerSync = async (serverUrl: string): Promise<void> => {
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

    if (!latestDeviceToken) {
        return;
    }
    if (!(serverUrl in DatabaseManager.serverDatabases)) {
        pendingSyncServers.delete(serverUrl);
        syncedTokenByServer.delete(serverUrl);
        return;
    }

    const targetToken = latestDeviceToken;
    if (syncedTokenByServer.get(serverUrl) === targetToken) {
        pendingSyncServers.delete(serverUrl);
        return;
    }

    try {
        const client = NetworkManager.getClient(serverUrl);
        await client.setExtraSessionProps(
            targetToken,
            notificationDisabled,
            nativeApplicationVersion,
            voipDeviceToken || undefined,
        );
        syncedTokenByServer.set(serverUrl, targetToken);
        if (latestDeviceToken === targetToken) {
            pendingSyncServers.delete(serverUrl);
            return;
        }

        // A newer token superseded targetToken while in flight: send it next
        // so the server always converges to the newest token.
        await runSerializedServerSync(serverUrl);
    } catch (error) {
        pendingSyncServers.add(serverUrl);
        logDebug('PushProvider: failed to sync device token with server', serverUrl, getFullErrorMessage(error));
    }
};

const syncServerSerialized = (serverUrl: string): Promise<void> => {
    const existing = inFlightSyncByServer.get(serverUrl);
    if (existing) {
        return existing.then(() => {
            if (hasPendingDeviceTokenSync(serverUrl)) {
                return syncServerSerialized(serverUrl);
            }
            return undefined;
        });
    }

    const promise = runSerializedServerSync(serverUrl).finally(() => {
        if (inFlightSyncByServer.get(serverUrl) === promise) {
            inFlightSyncByServer.delete(serverUrl);
        }
    });
    inFlightSyncByServer.set(serverUrl, promise);
    return promise;
};

export const syncDeviceTokenWithServers = async (deviceToken: string): Promise<void> => {
    if (!deviceToken) {
        return;
    }

    latestDeviceToken = deviceToken;
    const serverUrls = Object.keys(DatabaseManager.serverDatabases);

    for (const trackedUrl of Array.from(pendingSyncServers)) {
        if (!(trackedUrl in DatabaseManager.serverDatabases)) {
            pendingSyncServers.delete(trackedUrl);
            syncedTokenByServer.delete(trackedUrl);
        }
    }

    if (!serverUrls.length) {
        return;
    }

    const serversToSync: string[] = [];
    for (const serverUrl of serverUrls) {
        if (syncedTokenByServer.get(serverUrl) !== deviceToken || pendingSyncServers.has(serverUrl)) {
            pendingSyncServers.add(serverUrl);
            serversToSync.push(serverUrl);
        }
    }

    await Promise.all(serversToSync.map((serverUrl) => syncServerSerialized(serverUrl)));
};

export const flushPendingDeviceTokenSync = async (serverUrl: string): Promise<void> => {
    if (!hasPendingDeviceTokenSync(serverUrl)) {
        return;
    }
    await syncServerSerialized(serverUrl);
};
