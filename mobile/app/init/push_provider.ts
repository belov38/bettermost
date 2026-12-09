// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {nativeApplicationVersion} from 'expo-application';
import {DeviceEventEmitter, NativeModules, Platform, type EmitterSubscription} from 'react-native';
import {RESULTS, checkNotifications} from 'react-native-permissions';

import {Device} from '@constants';
import DatabaseManager from '@database/manager';
import NetworkManager from '@managers/network_manager';
import {getDeviceToken, getVoIPDeviceToken} from '@queries/app/global';
import {getConfigValue} from '@queries/servers/system';
import {getFullErrorMessage} from '@utils/errors';
import {isMinimumServerVersion} from '@utils/helpers';
import {logDebug} from '@utils/log';

export const ANDROID_PUSH_TOKEN_EVENT = 'BettermostPushTokenRegistered';

export type AndroidPushTokenEvent = {
    provider: string;
    deviceToken: string;
    sequence?: number;
};

export type SyncSessionPropsOptions = {
    force?: boolean;
    groupLabel?: RequestGroupLabel;
};

export type SyncSessionPropsResult = {
    error?: unknown;
};

type BettermostPushProviderNativeModule = {
    getActiveProvider?: () => Promise<string | null>;
    register?: () => Promise<AndroidPushTokenEvent | null>;
    getLastRegisteredToken?: () => Promise<AndroidPushTokenEvent | null>;
    confirmServerDeviceToken?: (serverUrl: string, deviceToken: string) => void;
    clearConfirmedServerDeviceToken?: (serverUrl: string) => void;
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
const inFlightSyncByServer = new Map<string, Promise<SyncSessionPropsResult>>();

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

const confirmServerAndroidPushToken = (serverUrl: string, deviceToken: string): void => {
    if (Platform.OS !== 'android' || !serverUrl || !deviceToken) {
        return;
    }

    try {
        getNativePushProvider()?.confirmServerDeviceToken?.(serverUrl, deviceToken);
    } catch (error) {
        logDebug('PushProvider: failed to confirm server device token', getFullErrorMessage(error));
    }
};

export const clearConfirmedServerAndroidPushToken = (serverUrl: string): void => {
    if (Platform.OS !== 'android' || !serverUrl) {
        return;
    }

    try {
        getNativePushProvider()?.clearConfirmedServerDeviceToken?.(serverUrl);
    } catch (error) {
        logDebug('PushProvider: failed to clear confirmed server device token', getFullErrorMessage(error));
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

const safeGetStoredDeviceToken = async (): Promise<string> => {
    try {
        return (await getDeviceToken()) || '';
    } catch {
        return '';
    }
};

const executeSessionPropsPut = async (
    serverUrl: string,
    options: SyncSessionPropsOptions,
): Promise<SyncSessionPropsResult> => {
    const {force = false, groupLabel} = options;

    if (force) {
        let fallbackToken = '';
        try {
            const {database} = DatabaseManager.getServerDatabaseAndOperator(serverUrl);
            const serverVersion = await getConfigValue(database, 'Version');
            fallbackToken = (await getDeviceToken()) || '';
            const voipDeviceToken = await getVoIPDeviceToken();

            // For new servers, send all session properties. For old servers,
            // only send when a device token is available.
            const tokenBeforePermission = latestDeviceToken || fallbackToken;
            if (!isMinimumServerVersion(serverVersion, 10, 1, 0) && !tokenBeforePermission) {
                return {};
            }

            const res = await checkNotifications();
            const granted = res.status === RESULTS.GRANTED || res.status === RESULTS.LIMITED;

            // Re-read latestDeviceToken AFTER awaiting VoIP/permission checks so
            // a concurrent token update is never overwritten by an older token.
            const targetToken = latestDeviceToken || fallbackToken;
            const client = NetworkManager.getClient(serverUrl);
            await client.setExtraSessionProps(
                targetToken,
                !granted,
                nativeApplicationVersion,
                voipDeviceToken || undefined,
                groupLabel,
            );

            if (targetToken) {
                syncedTokenByServer.set(serverUrl, targetToken);
                confirmServerAndroidPushToken(serverUrl, targetToken);
                if (!latestDeviceToken || latestDeviceToken === targetToken) {
                    pendingSyncServers.delete(serverUrl);
                } else {
                    pendingSyncServers.add(serverUrl);
                    return executeSessionPropsPut(serverUrl, {force: false});
                }
            }
            return {};
        } catch (error) {
            if (latestDeviceToken || fallbackToken) {
                pendingSyncServers.add(serverUrl);
            }
            logDebug('error on setExtraSessionProps', getFullErrorMessage(error));
            return {error};
        }
    }

    if (!(serverUrl in DatabaseManager.serverDatabases)) {
        pendingSyncServers.delete(serverUrl);
        syncedTokenByServer.delete(serverUrl);
        clearConfirmedServerAndroidPushToken(serverUrl);
        return {};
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

    if (!(serverUrl in DatabaseManager.serverDatabases)) {
        pendingSyncServers.delete(serverUrl);
        syncedTokenByServer.delete(serverUrl);
        clearConfirmedServerAndroidPushToken(serverUrl);
        return {};
    }

    const targetToken = latestDeviceToken || (await safeGetStoredDeviceToken());
    if (!targetToken) {
        pendingSyncServers.delete(serverUrl);
        return {};
    }
    if (syncedTokenByServer.get(serverUrl) === targetToken) {
        pendingSyncServers.delete(serverUrl);
        return {};
    }

    try {
        const client = NetworkManager.getClient(serverUrl);
        await client.setExtraSessionProps(
            targetToken,
            notificationDisabled,
            nativeApplicationVersion,
            voipDeviceToken || undefined,
            groupLabel,
        );
        syncedTokenByServer.set(serverUrl, targetToken);
        confirmServerAndroidPushToken(serverUrl, targetToken);

        if (!latestDeviceToken || latestDeviceToken === targetToken) {
            pendingSyncServers.delete(serverUrl);
            return {};
        }

        // A newer token superseded targetToken while in flight: send it next
        // so the server always converges to the newest token.
        return executeSessionPropsPut(serverUrl, {force: false});
    } catch (error) {
        pendingSyncServers.add(serverUrl);
        logDebug('PushProvider: failed to sync device token with server', serverUrl, getFullErrorMessage(error));
        return {error};
    }
};

/**
 * Single serialized per-server writer for `PUT /api/v4/users/sessions/device`.
 * Used by both first-connect `setExtraSessionProps` and push token rotation /
 * reconnect flush so concurrent callers cannot race or overwrite a newer token
 * with an older one.
 */
export const syncSessionPropsForServer = (
    serverUrl: string,
    options: SyncSessionPropsOptions = {},
): Promise<SyncSessionPropsResult> => {
    const existing = inFlightSyncByServer.get(serverUrl);
    if (existing) {
        return existing.then(() => {
            if (options.force || hasPendingDeviceTokenSync(serverUrl)) {
                return syncSessionPropsForServer(serverUrl, options);
            }
            return {};
        });
    }

    const promise = executeSessionPropsPut(serverUrl, options).finally(() => {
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

    const trackedServers = new Set<string>([
        ...Array.from(pendingSyncServers),
        ...Array.from(syncedTokenByServer.keys()),
    ]);
    for (const trackedUrl of trackedServers) {
        if (!(trackedUrl in DatabaseManager.serverDatabases)) {
            pendingSyncServers.delete(trackedUrl);
            syncedTokenByServer.delete(trackedUrl);
            clearConfirmedServerAndroidPushToken(trackedUrl);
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

    await Promise.all(serversToSync.map((serverUrl) => syncSessionPropsForServer(serverUrl, {force: false})));
};

export const flushPendingDeviceTokenSync = async (serverUrl: string): Promise<void> => {
    if (!hasPendingDeviceTokenSync(serverUrl)) {
        return;
    }
    await syncSessionPropsForServer(serverUrl, {force: false});
};
