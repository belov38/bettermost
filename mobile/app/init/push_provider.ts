// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {nativeApplicationVersion} from 'expo-application';
import {AppState, DeviceEventEmitter, Platform, type EmitterSubscription} from 'react-native';
import {RESULTS, checkNotifications} from 'react-native-permissions';

import {Device} from '@constants';
import DatabaseManager from '@database/manager';
import {
    confirmAndroidPushTokenSynced,
    getNativeAndroidPushProvider,
    hasNativeAndroidSyncLease,
    syncAndroidServerTokenWithLease,
} from '@init/android_push_provider';
import {syncAndroidBackgroundEligibility} from '@init/credentials';
import NetworkManager from '@managers/network_manager';
import {getDeviceToken, getVoIPDeviceToken} from '@queries/app/global';
import {getAllServersStrict} from '@queries/app/servers';
import {getConfigValue, getCurrentUserId} from '@queries/servers/system';
import {getFullErrorMessage} from '@utils/errors';
import {isMinimumServerVersion} from '@utils/helpers';
import {logDebug} from '@utils/log';

export const ANDROID_PUSH_TOKEN_EVENT = 'BettermostPushTokenRegistered';

export type AndroidPushTokenEvent = {
    provider: string;
    deviceToken: string;
    sequence?: number;
    generation?: number;
};

export type SyncSessionPropsOptions = {
    force?: boolean;
    groupLabel?: RequestGroupLabel;
    foregroundOnly?: boolean;
};

export type SyncSessionPropsResult = {
    error?: unknown;
};

type ConfirmedServerEntry = {
    token: string;
    userId: string;
};

type BettermostPushProviderNativeModule = {
    getActiveProvider?: () => Promise<string | null>;
    register?: () => Promise<AndroidPushTokenEvent | null>;
    getLastRegisteredToken?: () => Promise<AndroidPushTokenEvent | null>;
    seedServerDeviceTokensIfAbsent?: (serverUserIds: Record<string, string>, deviceToken: string) => Promise<boolean | void>;
    getConfirmedServerDeviceTokens?: () => Promise<Record<string, ConfirmedServerEntry | string> | null>;
    confirmServerDeviceToken?: (serverUrl: string, deviceToken: string, userId?: string, lifecycleEpoch?: number) => Promise<boolean | void> | boolean | void;
    clearConfirmedServerDeviceToken?: (serverUrl: string, lifecycleEpoch?: number) => void;
};

// Supported Android push provider prefixes. Additional Android providers
// can be added here alongside their native PushProvider implementation.
const SUPPORTED_ANDROID_PUSH_PREFIXES = new Set<string>([
    Device.PUSH_NOTIFY_ANDROID_REACT_NATIVE,
    Device.PUSH_NOTIFY_HUAWEI_REACT_NATIVE,
    Device.PUSH_NOTIFY_RUSTORE_REACT_NATIVE,
]);

// Non-legacy Android vendor prefixes that older Mattermost/Bettermost servers
// reject in DoLogin with HTTP 400. These are omitted during pre-auth login
// requests and attached post-login via PUT /api/v4/users/sessions/device.
const ALTERNATIVE_ANDROID_PUSH_PREFIXES = new Set<string>([
    Device.PUSH_NOTIFY_HUAWEI_REACT_NATIVE,
    Device.PUSH_NOTIFY_RUSTORE_REACT_NATIVE,
]);

const DEFAULT_FOREGROUND_RECONCILE_DELAY_MS = 35_000;
const MAX_FOREGROUND_RECONCILE_TRANSIENT_RETRIES = 3;
const FOREGROUND_RECONCILE_TRANSIENT_BACKOFF_MS = 5_000;
const foregroundPushReconcileTimers = new Map<string, {timer: ReturnType<typeof setTimeout>; dueAtMs: number}>();
const foregroundReconcileTransientRetries = new Map<string, number>();

export const cancelForegroundPushReconciliation = (serverUrl: string): void => {
    const existing = foregroundPushReconcileTimers.get(serverUrl);
    if (existing !== undefined) {
        clearTimeout(existing.timer);
        foregroundPushReconcileTimers.delete(serverUrl);
    }
    foregroundReconcileTransientRetries.delete(serverUrl);
};

const scheduleForegroundPushReconciliation = (serverUrl: string, delayMs?: number, isTransientFailure = false): void => {
    if (AppState.currentState !== 'active') {
        return;
    }

    let boundedDelayMs = Math.max(1, Math.min(delayMs ?? DEFAULT_FOREGROUND_RECONCILE_DELAY_MS, DEFAULT_FOREGROUND_RECONCILE_DELAY_MS));
    if (isTransientFailure) {
        const currentRetries = foregroundReconcileTransientRetries.get(serverUrl) ?? 0;
        const candidateDelayMs = (delayMs ?? 0) <= 1 ?
            Math.min(FOREGROUND_RECONCILE_TRANSIENT_BACKOFF_MS * (currentRetries + 1), DEFAULT_FOREGROUND_RECONCILE_DELAY_MS) :
            boundedDelayMs;
        const existingTimer = foregroundPushReconcileTimers.get(serverUrl);
        if (existingTimer !== undefined && existingTimer.dueAtMs >= Date.now() + candidateDelayMs) {
            // Existing timer already covers or extends past this deadline; keep it without spending a retry slot.
            return;
        }
        const nextRetry = currentRetries + 1;
        if (nextRetry > MAX_FOREGROUND_RECONCILE_TRANSIENT_RETRIES) {
            return;
        }
        foregroundReconcileTransientRetries.set(serverUrl, nextRetry);
        boundedDelayMs = candidateDelayMs;
    } else {
        foregroundReconcileTransientRetries.delete(serverUrl);
    }

    const targetDueAtMs = Date.now() + boundedDelayMs;
    const existing = foregroundPushReconcileTimers.get(serverUrl);
    if (existing !== undefined) {
        if (existing.dueAtMs >= targetDueAtMs) {
            return;
        }
        clearTimeout(existing.timer);
        foregroundPushReconcileTimers.delete(serverUrl);
    }

    const timer = setTimeout(() => {
        foregroundPushReconcileTimers.delete(serverUrl);
        if (AppState.currentState !== 'active' || !DatabaseManager.serverDatabases?.[serverUrl]) {
            return;
        }
        syncSessionPropsForServer(serverUrl, {force: true, foregroundOnly: true}).catch((error) => {
            logDebug('PushProvider.foregroundReconciliation', getFullErrorMessage(error));
        });
    }, boundedDelayMs);
    foregroundPushReconcileTimers.set(serverUrl, {timer, dueAtMs: targetDueAtMs});
};

let latestDeviceToken = '';
let confirmedTokensHydrated = false;
let serverRemovedSubscribed = false;
let pendingRegistrationRetrier: (() => Promise<void>) | null = null;
let isRetryingPendingRegistration = false;
const syncedEntryByServer = new Map<string, ConfirmedServerEntry>();
const pendingSyncServers = new Set<string>();
const inFlightSyncByServer = new Map<string, Promise<SyncSessionPropsResult>>();
const serverLifecycleEpoch = new Map<string, number>();

const getNativePushProvider = (): BettermostPushProviderNativeModule | undefined => {
    return getNativeAndroidPushProvider() as BettermostPushProviderNativeModule | undefined;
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

const confirmServerAndroidPushToken = async (
    serverUrl: string,
    deviceToken: string,
    userId: string,
    lifecycleEpoch: number,
): Promise<boolean> => {
    if (Platform.OS !== 'android') {
        return true;
    }
    if (!serverUrl || !deviceToken) {
        return false;
    }

    const confirmNative = getNativePushProvider()?.confirmServerDeviceToken;
    if (!confirmNative) {
        return true;
    }

    try {
        const persisted = await confirmNative(serverUrl, deviceToken, userId, lifecycleEpoch);
        return persisted !== false;
    } catch (error) {
        logDebug('PushProvider: failed to confirm server device token', getFullErrorMessage(error));
        return false;
    }
};

export const clearConfirmedServerAndroidPushToken = (serverUrl: string, lifecycleEpoch = -1): void => {
    if (Platform.OS !== 'android' || !serverUrl) {
        return;
    }

    try {
        getNativePushProvider()?.clearConfirmedServerDeviceToken?.(serverUrl, lifecycleEpoch);
    } catch (error) {
        logDebug('PushProvider: failed to clear confirmed server device token', getFullErrorMessage(error));
    }
};

const getCurrentServerEpoch = (serverUrl: string): number => {
    const dbEpoch = DatabaseManager?.getServerLifecycleEpoch?.(serverUrl) ?? 0;
    const localEpoch = serverLifecycleEpoch.get(serverUrl) ?? 0;
    return Math.max(dbEpoch, localEpoch);
};

/**
 * Clears JS sync tracking and native confirmed push registration for a single
 * server on logout/removal, and advances its lifecycle epoch so any stale
 * in-flight PUT for the previous session cannot overwrite a future login.
 */
export const clearServerDeviceTokenState = (serverUrl: string, lifecycleEpoch?: number): void => {
    if (!serverUrl) {
        return;
    }
    const current = getCurrentServerEpoch(serverUrl);
    const nextEpoch = typeof lifecycleEpoch === 'number' && lifecycleEpoch > current ? lifecycleEpoch : current + 1;
    serverLifecycleEpoch.set(serverUrl, nextEpoch);
    cancelForegroundPushReconciliation(serverUrl);
    pendingSyncServers.delete(serverUrl);
    syncedEntryByServer.delete(serverUrl);
    clearConfirmedServerAndroidPushToken(serverUrl, nextEpoch);
};

/**
 * Resets cached JS confirmation tracking for a server URL right before a fresh
 * login starts `loginEntry`, ensuring a new session on the same URL always
 * attaches its device token once while still allowing post-login coalescing.
 */
export const resetServerSessionSyncConfirmation = (serverUrl: string): void => {
    if (!serverUrl) {
        return;
    }
    pendingSyncServers.delete(serverUrl);
    syncedEntryByServer.delete(serverUrl);
};

// Lazily subscribe to DatabaseManager logout/removal events after module
// initialization completes (avoids circular-import TDZ when @database/manager
// transitively imports push_provider during startup).
const ensureServerRemovedSubscribed = (): void => {
    if (serverRemovedSubscribed || !DatabaseManager?.onServerRemoved) {
        return;
    }
    serverRemovedSubscribed = true;
    DatabaseManager.onServerRemoved(clearServerDeviceTokenState);
};

const safeGetCurrentUserId = async (serverUrl: string): Promise<string> => {
    try {
        const db = DatabaseManager.serverDatabases[serverUrl]?.database;
        if (!db) {
            return '';
        }
        return (await getCurrentUserId(db)) || '';
    } catch {
        return '';
    }
};

const safeGetStoredDeviceToken = async (): Promise<string> => {
    try {
        return (await getDeviceToken()) || '';
    } catch {
        return '';
    }
};

const getAuthoritativeExistingServerUrls = async (): Promise<{urls: string[]; complete: boolean}> => {
    const urls = new Set<string>(Object.keys(DatabaseManager.serverDatabases));
    let complete = true;
    try {
        const allServers = await getAllServersStrict();
        for (const server of allServers) {
            if (server?.url && server.identifier && server.lastActiveAt > 0) {
                urls.add(server.url);
            }
        }
    } catch (error) {
        complete = false;
        logDebug('PushProvider: failed to query authoritative servers', getFullErrorMessage(error));
    }
    return {urls: Array.from(urls), complete};
};

const hydrateConfirmedServerTokensIfNeeded = async (): Promise<void> => {
    if (confirmedTokensHydrated || Platform.OS !== 'android') {
        return;
    }
    confirmedTokensHydrated = true;
    const nativeModule = getNativePushProvider();
    if (!nativeModule?.getConfirmedServerDeviceTokens) {
        return;
    }

    try {
        const persisted = await nativeModule.getConfirmedServerDeviceTokens();
        if (!persisted) {
            return;
        }
        for (const [serverUrl, rawEntry] of Object.entries(persisted)) {
            if (!serverUrl || syncedEntryByServer.has(serverUrl)) {
                continue;
            }
            if (typeof rawEntry === 'string' && rawEntry) {
                syncedEntryByServer.set(serverUrl, {token: rawEntry, userId: ''});
            } else if (rawEntry && typeof rawEntry === 'object' && rawEntry.token) {
                syncedEntryByServer.set(serverUrl, {
                    token: rawEntry.token,
                    userId: rawEntry.userId || '',
                });
            }
        }
    } catch (error) {
        logDebug('PushProvider: failed to hydrate confirmed server device tokens', getFullErrorMessage(error));
    }
};

/**
 * Conservatively seeds native `confirmed_server_tokens` from an existing legacy
 * global device token BEFORE JS overwrites the global token with a new/rotated
 * token. Covers all authoritative pre-existing logged-in servers (including
 * servers not yet connected in `DatabaseManager.serverDatabases`) and never
 * overwrites an already-confirmed entry or newly added servers.
 */
export const seedLegacyServerDeviceTokens = async (previousToken: string): Promise<boolean> => {
    if (Platform.OS !== 'android' || !previousToken) {
        return true;
    }

    ensureServerRemovedSubscribed();
    await hydrateConfirmedServerTokensIfNeeded();
    const {urls: existingServerUrls, complete} = await getAuthoritativeExistingServerUrls();
    if (!complete) {
        return false;
    }
    if (!existingServerUrls.length) {
        return true;
    }

    const serverUserIds: Record<string, string> = {};
    for (const serverUrl of existingServerUrls) {
        if (!syncedEntryByServer.has(serverUrl)) {
            // eslint-disable-next-line no-await-in-loop
            const userId = await safeGetCurrentUserId(serverUrl);
            serverUserIds[serverUrl] = userId;
        }
    }

    const urlsToSeed = Object.keys(serverUserIds);
    if (!urlsToSeed.length) {
        return true;
    }

    const seedNative = getNativePushProvider()?.seedServerDeviceTokensIfAbsent;
    if (!seedNative) {
        logDebug('PushProvider: native legacy seeder unavailable; deferring global token overwrite');
        return false;
    }

    try {
        const persisted = await seedNative(serverUserIds, previousToken);
        if (persisted === false) {
            logDebug('PushProvider: native legacy seed commit returned false');
            return false;
        }
    } catch (error) {
        logDebug('PushProvider: failed to seed legacy confirmed server tokens', getFullErrorMessage(error));
        return false;
    }

    for (const serverUrl of urlsToSeed) {
        if (!syncedEntryByServer.has(serverUrl)) {
            syncedEntryByServer.set(serverUrl, {token: previousToken, userId: serverUserIds[serverUrl]});
            pendingSyncServers.add(serverUrl);
        }
    }
    return true;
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
        return Boolean(
            latestDeviceToken &&
            syncedEntryByServer.get(serverUrl)?.token !== latestDeviceToken &&
            serverUrl in DatabaseManager.serverDatabases,
        );
    }
    return pendingSyncServers.size > 0;
};

export const hasUnmigratedConfirmedServer = async (currentToken: string): Promise<boolean> => {
    if (!currentToken) {
        return false;
    }
    await hydrateConfirmedServerTokensIfNeeded();
    for (const entry of syncedEntryByServer.values()) {
        if (entry.token !== currentToken) {
            return true;
        }
    }
    return false;
};

export const resetDeviceTokenSyncState = (): void => {
    latestDeviceToken = '';
    confirmedTokensHydrated = false;
    syncedEntryByServer.clear();
    pendingSyncServers.clear();
    inFlightSyncByServer.clear();
    serverLifecycleEpoch.clear();
    for (const url of Array.from(foregroundPushReconcileTimers.keys())) {
        cancelForegroundPushReconciliation(url);
    }
};

const isSessionStillValid = async (
    serverUrl: string,
    startEpoch: number,
    startUserId: string,
    requireRegisteredServerDb: boolean,
): Promise<{valid: boolean; userId: string}> => {
    if (getCurrentServerEpoch(serverUrl) !== startEpoch) {
        return {valid: false, userId: ''};
    }
    if (requireRegisteredServerDb && !(serverUrl in DatabaseManager.serverDatabases)) {
        return {valid: false, userId: ''};
    }

    const currentUserId = await safeGetCurrentUserId(serverUrl);

    // Re-check lifecycle epoch and server presence AFTER the async DB read so a
    // logout/DB removal occurring while getCurrentUserId was deferred is never missed.
    if (getCurrentServerEpoch(serverUrl) !== startEpoch) {
        return {valid: false, userId: ''};
    }
    if (requireRegisteredServerDb && !(serverUrl in DatabaseManager.serverDatabases)) {
        return {valid: false, userId: ''};
    }
    if (startUserId && currentUserId && currentUserId !== startUserId) {
        return {valid: false, userId: currentUserId};
    }
    return {valid: true, userId: currentUserId || startUserId};
};

const executeLeasedAndroidSessionPropsPut = async (
    serverUrl: string,
    options: SyncSessionPropsOptions,
): Promise<SyncSessionPropsResult> => {
    const {force = false, groupLabel, foregroundOnly = false} = options;
    const startEpoch = getCurrentServerEpoch(serverUrl);

    if (foregroundOnly && AppState.currentState !== 'active') {
        return {error: {status_code: 499, message: 'Foreground reconciliation postponed: app not active'}};
    }

    const requiresClientSync = await syncAndroidBackgroundEligibility(serverUrl).catch(() => true);
    const effectiveForegroundOnly = foregroundOnly || requiresClientSync || !serverUrl.trim().toLowerCase().startsWith('https://');
    if (effectiveForegroundOnly && AppState.currentState !== 'active') {
        return {error: {status_code: 499, message: 'Foreground reconciliation postponed: app not active'}};
    }

    let leaseResult: Awaited<ReturnType<typeof syncAndroidServerTokenWithLease>>;
    try {
        leaseResult = await syncAndroidServerTokenWithLease(
            serverUrl,
            async (exactToken) => {
                let dispatched = false;
                try {
                    if (effectiveForegroundOnly && AppState.currentState !== 'active') {
                        return {skipped: true, error: {status_code: 499, message: 'Foreground reconciliation postponed: app not active'}};
                    }
                    if (getCurrentServerEpoch(serverUrl) !== startEpoch) {
                        return {skipped: true};
                    }
                    if (!force && !(serverUrl in DatabaseManager.serverDatabases)) {
                        return {skipped: true};
                    }

                    const {database} = DatabaseManager.getServerDatabaseAndOperator(serverUrl);
                    const serverVersion = await getConfigValue(database, 'Version');
                    const startUserId = (await getCurrentUserId(database).catch(() => '')) || '';
                    const deviceToken = exactToken ?? '';
                    const voipDeviceToken = await getVoIPDeviceToken();

                    // Coalesce non-forced callers (e.g. post-login vendor attach after loginEntry's
                    // first-connect sync) once the exact token is already confirmed for this session.
                    if (!force && deviceToken) {
                        const existingEntry = syncedEntryByServer.get(serverUrl);
                        if (existingEntry?.token === deviceToken && (!startUserId || existingEntry.userId === startUserId) && !pendingSyncServers.has(serverUrl)) {
                            return {skipped: true};
                        }
                    }

                    if (isMinimumServerVersion(serverVersion, 10, 1, 0) || deviceToken) {
                        const res = await checkNotifications();
                        if (effectiveForegroundOnly && AppState.currentState !== 'active') {
                            return {skipped: true, error: {status_code: 499, message: 'Foreground reconciliation postponed: app not active'}};
                        }
                        if (getCurrentServerEpoch(serverUrl) !== startEpoch) {
                            return {skipped: true};
                        }
                        const granted = res.status === RESULTS.GRANTED || res.status === RESULTS.LIMITED;
                        const client = NetworkManager.getClient(serverUrl);
                        dispatched = true;
                        await client.setExtraSessionProps(
                            deviceToken,
                            !granted,
                            nativeApplicationVersion,
                            voipDeviceToken || undefined,
                            groupLabel,
                        );

                        const sessionCheck = await isSessionStillValid(serverUrl, startEpoch, startUserId, !force);
                        if (!sessionCheck.valid || getCurrentServerEpoch(serverUrl) !== startEpoch) {
                            return {skipped: true};
                        }
                        if (deviceToken) {
                            const nativeConfirmed = await confirmServerAndroidPushToken(serverUrl, deviceToken, sessionCheck.userId, startEpoch);
                            if (!nativeConfirmed) {
                                return {error: Object.assign(new Error('failed to persist confirmed server push token'), {status_code: 500})};
                            }
                            if (getCurrentServerEpoch(serverUrl) === startEpoch) {
                                syncedEntryByServer.set(serverUrl, {token: deviceToken, userId: sessionCheck.userId});
                                if (!latestDeviceToken || latestDeviceToken === deviceToken) {
                                    pendingSyncServers.delete(serverUrl);
                                }
                            }
                        }
                        return {};
                    }
                    return {skipped: true};
                } catch (error) {
                    if (getCurrentServerEpoch(serverUrl) === startEpoch) {
                        pendingSyncServers.add(serverUrl);
                    }
                    logDebug('error on setExtraSessionProps', getFullErrorMessage(error));
                    return {error, preDispatchFailure: !dispatched};
                }
            },
        );
    } catch (error) {
        leaseResult = {succeeded: false, error};
    }

    if (leaseResult.skipped) {
        if (leaseResult.error) {
            if (getCurrentServerEpoch(serverUrl) === startEpoch) {
                pendingSyncServers.add(serverUrl);
            }
            return {error: leaseResult.error};
        }
        return {};
    }

    if (!leaseResult.succeeded) {
        const errStatus = (leaseResult.error as {status_code?: number} | undefined)?.status_code;
        const isPostponedForBackground = errStatus === 499;
        if (getCurrentServerEpoch(serverUrl) === startEpoch) {
            pendingSyncServers.add(serverUrl);
        }
        if (!isPostponedForBackground && leaseResult.needsDelayedReconciliation && leaseResult.foregroundReconciliationOnly) {
            scheduleForegroundPushReconciliation(serverUrl, leaseResult.reconcileDelayMs, true);
        }
        return {error: leaseResult.error};
    }

    if (leaseResult.needsDelayedReconciliation && leaseResult.foregroundReconciliationOnly) {
        scheduleForegroundPushReconciliation(serverUrl, leaseResult.reconcileDelayMs, false);
        return {};
    }

    cancelForegroundPushReconciliation(serverUrl);
    if (leaseResult.latestToken) {
        await confirmAndroidPushTokenSynced(leaseResult.latestToken).catch((error) => {
            logDebug('PushProvider.confirmAndroidPushTokenSynced', getFullErrorMessage(error));
        });
    }
    return {};
};

const executeSessionPropsPut = async (
    serverUrl: string,
    options: SyncSessionPropsOptions,
): Promise<SyncSessionPropsResult> => {
    if (Platform.OS === 'android' && hasNativeAndroidSyncLease()) {
        return executeLeasedAndroidSessionPropsPut(serverUrl, options);
    }

    const {force = false, groupLabel, foregroundOnly = false} = options;
    const startEpoch = getCurrentServerEpoch(serverUrl);

    if (foregroundOnly && AppState.currentState !== 'active') {
        return {error: {status_code: 499, message: 'Foreground sync postponed: app not active'}};
    }

    if (force) {
        let fallbackToken = '';
        try {
            const {database} = DatabaseManager.getServerDatabaseAndOperator(serverUrl);
            const serverVersion = await getConfigValue(database, 'Version');
            const startUserId = (await getCurrentUserId(database).catch(() => '')) || '';
            fallbackToken = (await getDeviceToken()) || '';
            const voipDeviceToken = await getVoIPDeviceToken();

            // For new servers, send all session properties. For old servers,
            // only send when a device token is available.
            const tokenBeforePermission = latestDeviceToken || fallbackToken;
            if (!isMinimumServerVersion(serverVersion, 10, 1, 0) && !tokenBeforePermission) {
                return {};
            }

            const res = await checkNotifications();
            if (foregroundOnly && AppState.currentState !== 'active') {
                return {error: {status_code: 499, message: 'Foreground sync postponed: app not active'}};
            }
            const granted = res.status === RESULTS.GRANTED || res.status === RESULTS.LIMITED;

            if (getCurrentServerEpoch(serverUrl) !== startEpoch) {
                return {};
            }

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

            const sessionCheck = await isSessionStillValid(serverUrl, startEpoch, startUserId, false);
            if (!sessionCheck.valid || getCurrentServerEpoch(serverUrl) !== startEpoch) {
                return {};
            }

            if (targetToken) {
                syncedEntryByServer.set(serverUrl, {token: targetToken, userId: sessionCheck.userId});
                confirmServerAndroidPushToken(serverUrl, targetToken, sessionCheck.userId, startEpoch);
                if (!latestDeviceToken || latestDeviceToken === targetToken) {
                    pendingSyncServers.delete(serverUrl);
                } else {
                    pendingSyncServers.add(serverUrl);
                    return executeSessionPropsPut(serverUrl, {force: false});
                }
            }
            return {};
        } catch (error) {
            if (getCurrentServerEpoch(serverUrl) === startEpoch && (latestDeviceToken || fallbackToken)) {
                pendingSyncServers.add(serverUrl);
            }
            logDebug('error on setExtraSessionProps', getFullErrorMessage(error));
            return {error};
        }
    }

    if (!(serverUrl in DatabaseManager.serverDatabases)) {
        return {};
    }

    const startUserId = await safeGetCurrentUserId(serverUrl);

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

    if (getCurrentServerEpoch(serverUrl) !== startEpoch || !(serverUrl in DatabaseManager.serverDatabases)) {
        return {};
    }

    const targetToken = latestDeviceToken || (await safeGetStoredDeviceToken());
    if (!targetToken) {
        pendingSyncServers.delete(serverUrl);
        return {};
    }
    const existingEntry = syncedEntryByServer.get(serverUrl);
    if (existingEntry?.token === targetToken && (!startUserId || existingEntry.userId === startUserId)) {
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

        const sessionCheck = await isSessionStillValid(serverUrl, startEpoch, startUserId, true);
        if (!sessionCheck.valid || getCurrentServerEpoch(serverUrl) !== startEpoch || !(serverUrl in DatabaseManager.serverDatabases)) {
            return {};
        }

        const nativeConfirmed = await confirmServerAndroidPushToken(serverUrl, targetToken, sessionCheck.userId, startEpoch);
        if (!nativeConfirmed) {
            if (getCurrentServerEpoch(serverUrl) === startEpoch) {
                pendingSyncServers.add(serverUrl);
            }
            logDebug('PushProvider: native confirmation commit failed; preserving prior confirmed token and retrying later', serverUrl);
            return {error: new Error('failed to persist confirmed server push token')};
        }

        // Re-check lifecycle epoch and DB presence after awaiting native commit
        // before advancing JS synced state.
        if (getCurrentServerEpoch(serverUrl) !== startEpoch || !(serverUrl in DatabaseManager.serverDatabases)) {
            return {};
        }

        syncedEntryByServer.set(serverUrl, {token: targetToken, userId: sessionCheck.userId});

        if (!latestDeviceToken || latestDeviceToken === targetToken) {
            pendingSyncServers.delete(serverUrl);
            return {};
        }

        // A newer token superseded targetToken while in flight: send it next
        // so the server always converges to the newest token.
        return executeSessionPropsPut(serverUrl, {force: false});
    } catch (error) {
        if (getCurrentServerEpoch(serverUrl) === startEpoch) {
            pendingSyncServers.add(serverUrl);
        }
        logDebug('PushProvider: failed to sync device token with server', serverUrl, getFullErrorMessage(error));
        return {error};
    }
};

/**
 * Single serialized per-server writer for `PUT /api/v4/users/sessions/device`.
 * Used by both first-connect `setExtraSessionProps` and push token rotation /
 * reconnect flush so concurrent callers cannot race or overwrite a newer token
 * with an older one, and stale PUTs from logged-out sessions are discarded.
 */
export const syncSessionPropsForServer = (
    serverUrl: string,
    options: SyncSessionPropsOptions = {},
): Promise<SyncSessionPropsResult> => {
    ensureServerRemovedSubscribed();
    if (Platform.OS === 'android' && hasNativeAndroidSyncLease()) {
        // Native ServerSyncLeaseManager serializes ALL Android PUTs per (serverUrl, sessionEpoch)
        // across both JS callers and native WorkManager background sync.
        return executeLeasedAndroidSessionPropsPut(serverUrl, options);
    }

    const existing = inFlightSyncByServer.get(serverUrl);
    if (existing) {
        return existing.then(() => {
            if (options.foregroundOnly && AppState.currentState !== 'active') {
                return {error: {status_code: 499, message: 'Foreground sync postponed: app not active'}};
            }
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

    ensureServerRemovedSubscribed();
    latestDeviceToken = deviceToken;
    await hydrateConfirmedServerTokensIfNeeded();

    const {urls: existingServerUrls, complete} = await getAuthoritativeExistingServerUrls();
    const authoritativeServers = new Set<string>(existingServerUrls);
    const trackedServers = new Set<string>([
        ...Array.from(pendingSyncServers),
        ...Array.from(syncedEntryByServer.keys()),
    ]);

    // Only prune servers when the authoritative server list read succeeded;
    // a transient app-DB query failure must never wipe confirmations of offline servers.
    if (complete) {
        for (const trackedUrl of trackedServers) {
            if (!authoritativeServers.has(trackedUrl)) {
                clearServerDeviceTokenState(trackedUrl);
            }
        }
    }

    const serversToSync: string[] = [];
    for (const serverUrl of authoritativeServers) {
        if (syncedEntryByServer.get(serverUrl)?.token !== deviceToken || pendingSyncServers.has(serverUrl)) {
            pendingSyncServers.add(serverUrl);
            if (serverUrl in DatabaseManager.serverDatabases) {
                serversToSync.push(serverUrl);
            }
        }
    }

    if (!serversToSync.length) {
        return;
    }

    await Promise.all(serversToSync.map((serverUrl) => syncSessionPropsForServer(serverUrl, {force: false})));
};

export const registerPendingTokenRegistrationRetrier = (retrier: (() => Promise<void>) | null): void => {
    pendingRegistrationRetrier = retrier;
};

/**
 * Retries the latest transiently failed local token registration (if any) on
 * an existing reconnect or foreground-resume trigger. Guarded against
 * re-entrancy so a single trigger never loops.
 */
export const retryPendingDeviceTokenRegistration = async (): Promise<void> => {
    if (!pendingRegistrationRetrier || isRetryingPendingRegistration) {
        return;
    }
    isRetryingPendingRegistration = true;
    try {
        await pendingRegistrationRetrier();
    } catch (error) {
        logDebug('PushProvider: pending device token registration retry failed', getFullErrorMessage(error));
    } finally {
        isRetryingPendingRegistration = false;
    }
};

export const flushPendingDeviceTokenSync = async (serverUrl: string): Promise<void> => {
    ensureServerRemovedSubscribed();
    await retryPendingDeviceTokenRegistration();
    await hydrateConfirmedServerTokensIfNeeded();

    if (!hasPendingDeviceTokenSync(serverUrl)) {
        // After a process restart, check if native prefs show this server is
        // still confirmed on an older token than the current stored token.
        const confirmedToken = syncedEntryByServer.get(serverUrl)?.token;
        if (!confirmedToken || !(serverUrl in DatabaseManager.serverDatabases)) {
            return;
        }
        const currentToken = latestDeviceToken || (await safeGetStoredDeviceToken());
        if (!currentToken || confirmedToken === currentToken) {
            return;
        }
        pendingSyncServers.add(serverUrl);
    }

    await syncSessionPropsForServer(serverUrl, {force: false});
};
