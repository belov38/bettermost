// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {NativeEventEmitter, NativeModules, Platform, type EmitterSubscription} from 'react-native';

import {Device} from '@constants';

export type AndroidPushTokenEvent = {
    provider: string;
    deviceToken: string;
    sequence?: number;
    generation?: number;
};

export type AndroidPushTokenSnapshot = {
    prefixedToken: string;
    generation: number;
};

export type AndroidServerSyncLease = {
    serverUrl: string;
    leaseId: string;
    prefixedToken: string;
    generation: number;
    sessionEpoch?: number;
};

export type AndroidServerSyncLeaseCompletion = {
    superseded: boolean;
    latestPrefixedToken: string | null;
    latestGeneration: number;
    confirmedUpToLatest: boolean;
    needsDelayedReconciliation?: boolean;
    reconcileDelayMs?: number;
    foregroundReconciliationOnly?: boolean;
    sessionSuperseded?: boolean;
    persistenceFailed?: boolean;
};

type AndroidPushProviderNativeModule = {
    register?: () => Promise<AndroidPushTokenEvent | null>;
    getActiveProvider?: () => Promise<string | null>;
    getLastRegisteredToken?: () => Promise<AndroidPushTokenEvent | null>;
    getLatestTokenSnapshot?: () => Promise<AndroidPushTokenSnapshot | null>;
    seedServerDeviceTokensIfAbsent?: (serverUserIds: Record<string, string>, deviceToken: string) => Promise<boolean | void>;
    getConfirmedServerDeviceTokens?: () => Promise<Record<string, {token: string; userId: string} | string> | null>;
    confirmServerDeviceToken?: (serverUrl: string, deviceToken: string, userId?: string, lifecycleEpoch?: number) => Promise<boolean | void> | boolean | void;
    clearConfirmedServerDeviceToken?: (serverUrl: string, lifecycleEpoch?: number) => void;
    acquireServerSyncLease?: (serverUrl: string) => Promise<AndroidServerSyncLease | null>;
    releaseServerSyncLeaseWithoutMutation?: (serverUrl: string, leaseId: string) => Promise<boolean>;
    completeServerSyncLease?: (
        serverUrl: string,
        leaseId: string,
        sentGeneration: number,
        sentSessionEpoch: number,
        succeeded: boolean,
        ambiguousFailure: boolean,
    ) => Promise<AndroidServerSyncLeaseCompletion>;
    rotateServerSessionEpoch?: (serverUrl: string) => Promise<number>;
    confirmTokenSynced?: (prefixedToken: string) => Promise<boolean>;
    setServerRequiresClientSync?: (serverUrl: string, required: boolean) => Promise<boolean>;
    clearDeferredSyncForServer?: (serverUrl: string | null) => Promise<boolean>;
    hasPendingTokenSync?: () => Promise<boolean>;
    scheduleBackgroundTokenSync?: () => Promise<boolean>;
    addListener?: (eventName: string) => void;
    removeListeners?: (count: number) => void;
};

export const ANDROID_PUSH_TOKEN_UPDATED_EVENT = 'BettermostPushTokenRegistered';

const MAX_LEASE_REPLAYS = 8;

const LEGACY_LOGIN_DEVICE_PLATFORMS = new Set<string>([
    Device.PUSH_NOTIFY_APPLE_REACT_NATIVE,
    `${Device.PUSH_NOTIFY_APPLE_REACT_NATIVE}beta`,
    Device.PUSH_NOTIFY_ANDROID_REACT_NATIVE,
]);

export function getNativeAndroidPushProvider(): AndroidPushProviderNativeModule | undefined {
    if (Platform.OS !== 'android') {
        return undefined;
    }
    return (NativeModules.BettermostPushProvider ?? NativeModules.AndroidPushProvider) as AndroidPushProviderNativeModule | undefined;
}

function getNativeModule(): AndroidPushProviderNativeModule | undefined {
    return getNativeAndroidPushProvider();
}

export function isAmbiguousTransportError(error: unknown): boolean {
    if (!error || typeof error !== 'object') {
        return true;
    }
    const maybeStatus = (error as {status_code?: unknown}).status_code;
    return !(typeof maybeStatus === 'number' && maybeStatus >= 100 && maybeStatus <= 599);
}

export function isAndroidPushProviderAvailable(): boolean {
    const mod = getNativeModule();
    return Boolean(mod && typeof mod.register === 'function');
}

export function hasNativeAndroidBackgroundSyncWorker(): boolean {
    const mod = getNativeModule();
    return Boolean(mod && typeof mod.setServerRequiresClientSync === 'function');
}

export async function registerAndroidPushChannel(): Promise<AndroidPushTokenEvent | null> {
    const mod = getNativeModule();
    if (!mod || typeof mod.register !== 'function') {
        return null;
    }
    return mod.register();
}

export async function getActiveAndroidPushProvider(): Promise<string | null> {
    const mod = getNativeModule();
    if (!mod || typeof mod.getActiveProvider !== 'function') {
        return null;
    }
    return mod.getActiveProvider();
}

export async function getLatestAndroidPushTokenSnapshot(): Promise<AndroidPushTokenSnapshot | null> {
    const mod = getNativeModule();
    if (!mod || typeof mod.getLatestTokenSnapshot !== 'function') {
        return null;
    }
    return mod.getLatestTokenSnapshot();
}

export async function rotateAndroidServerSessionEpoch(serverUrl: string): Promise<number> {
    const mod = getNativeModule();
    if (!mod || typeof mod.rotateServerSessionEpoch !== 'function') {
        return 0;
    }
    return mod.rotateServerSessionEpoch(serverUrl);
}

export async function syncAndroidServerTokenWithLease(
    serverUrl: string,
    sendToken: (exactToken?: string) => Promise<{error?: unknown; skipped?: boolean; preDispatchFailure?: boolean} | undefined>,
): Promise<{
    succeeded: boolean;
    skipped?: boolean;
    latestToken?: string;
    needsDelayedReconciliation?: boolean;
    reconcileDelayMs?: number;
    foregroundReconciliationOnly?: boolean;
    error?: unknown;
}> {
    const mod = getNativeModule();
    if (!mod || typeof mod.acquireServerSyncLease !== 'function' || typeof mod.completeServerSyncLease !== 'function') {
        try {
            const res = await sendToken(undefined);
            if (res && 'skipped' in res && res.skipped) {
                return {succeeded: false, skipped: true, error: res.error};
            }
            if (res && 'error' in res && res.error) {
                return {succeeded: false, error: res.error};
            }
            return {succeeded: true};
        } catch (error) {
            return {succeeded: false, error};
        }
    }

    /* eslint-disable no-await-in-loop */
    for (let attempt = 0; attempt < MAX_LEASE_REPLAYS; attempt++) {
        let lease: AndroidServerSyncLease | null;
        try {
            lease = await mod.acquireServerSyncLease(serverUrl);
        } catch (error) {
            return {succeeded: false, error};
        }
        if (!lease) {
            // No native Android push token snapshot exists yet (e.g. cold upgrade
            // before register() runs). Pass an explicit empty token ('') so
            // setExtraSessionProps never rereads a stale legacy token from app.db
            // outside the lease; server handleDeviceProps preserves existing
            // session.DeviceId when device_id is empty (>=10.1.0) and older
            // servers (<10.1.0) skip the PUT until a leased registration runs.
            try {
                const res = await sendToken('');
                if (res && 'skipped' in res && res.skipped) {
                    return {succeeded: false, skipped: true, error: res.error};
                }
                if (res && 'error' in res && res.error) {
                    return {succeeded: false, error: res.error};
                }
                return {succeeded: true};
            } catch (error) {
                return {succeeded: false, error};
            }
        }

        let succeeded = false;
        let skipped = false;
        let preDispatchFailure = false;
        let lastError: unknown;
        try {
            const res = await sendToken(lease.prefixedToken);
            if (res && 'skipped' in res && res.skipped) {
                skipped = true;
                lastError = res.error;
            } else if (res && 'error' in res && res.error) {
                succeeded = false;
                preDispatchFailure = Boolean(res.preDispatchFailure);
                lastError = res.error;
            } else {
                succeeded = true;
            }
        } catch (error) {
            succeeded = false;
            lastError = error;
        }

        if (skipped) {
            // Callback skipped or was invalidated (e.g. stale JS session epoch,
            // server removed, no PUT issued, or foreground-only postponed). Release
            // the lease WITHOUT mutating confirmation/ambiguity state and NEVER
            // replay this stale JS context under a newer native session epoch.
            if (typeof mod.releaseServerSyncLeaseWithoutMutation === 'function') {
                await mod.releaseServerSyncLeaseWithoutMutation(serverUrl, lease.leaseId).catch(() => false);
            } else {
                await mod.completeServerSyncLease(
                    serverUrl,
                    lease.leaseId,
                    lease.generation,
                    lease.sessionEpoch ?? 0,
                    false,
                    false,
                ).catch(() => undefined);
            }
            return {
                succeeded: false,
                skipped: true,
                error: lastError,
            };
        }

        let completion: AndroidServerSyncLeaseCompletion;
        try {
            completion = await mod.completeServerSyncLease(
                serverUrl,
                lease.leaseId,
                lease.generation,
                lease.sessionEpoch ?? 0,
                succeeded,
                !succeeded && !preDispatchFailure && isAmbiguousTransportError(lastError),
            );
        } catch (error) {
            return {succeeded: false, error: lastError ?? error};
        }

        if (completion.sessionSuperseded) {
            // The server session logged out or relogged in while this PUT was in flight.
            // Never replay this caller's stale JS session context under the new native epoch.
            return {
                succeeded: false,
                skipped: true,
                error: lastError,
            };
        }

        if (completion.superseded) {
            // A newer token generation arrived within the SAME session while our PUT was in flight.
            // Replay iteratively strictly AFTER the stale PUT completed.
            continue;
        }

        return {
            succeeded,
            latestToken: completion.latestPrefixedToken ?? lease.prefixedToken,
            needsDelayedReconciliation: Boolean(completion.needsDelayedReconciliation),
            reconcileDelayMs: completion.reconcileDelayMs,
            foregroundReconciliationOnly: Boolean(completion.foregroundReconciliationOnly),
            error: lastError,
        };
    }
    /* eslint-enable no-await-in-loop */

    return {succeeded: false, error: new Error('Exceeded max push token sync lease replays')};
}

export async function confirmAndroidPushTokenSynced(prefixedToken: string): Promise<boolean> {
    const mod = getNativeModule();
    if (!mod || typeof mod.confirmTokenSynced !== 'function') {
        return false;
    }
    return mod.confirmTokenSynced(prefixedToken);
}

export async function setAndroidServerRequiresClientSync(serverUrl: string, required: boolean): Promise<boolean> {
    const mod = getNativeModule();
    if (!mod || typeof mod.setServerRequiresClientSync !== 'function') {
        return false;
    }
    return mod.setServerRequiresClientSync(serverUrl, required);
}

export async function clearAndroidDeferredPushSync(serverUrl?: string): Promise<boolean> {
    const mod = getNativeModule();
    if (!mod || typeof mod.clearDeferredSyncForServer !== 'function') {
        return false;
    }
    return mod.clearDeferredSyncForServer(serverUrl ?? null);
}

export async function hasPendingAndroidPushSync(): Promise<boolean> {
    const mod = getNativeModule();
    if (!mod || typeof mod.hasPendingTokenSync !== 'function') {
        return false;
    }
    return mod.hasPendingTokenSync();
}

export async function scheduleAndroidBackgroundTokenSync(): Promise<boolean> {
    const mod = getNativeModule();
    if (!mod || typeof mod.scheduleBackgroundTokenSync !== 'function') {
        return false;
    }
    return mod.scheduleBackgroundTokenSync();
}

export function hasNativeAndroidSyncLease(): boolean {
    const mod = getNativeModule();
    return Boolean(mod && typeof mod.acquireServerSyncLease === 'function' && typeof mod.completeServerSyncLease === 'function');
}

export function subscribeAndroidPushTokenUpdates(
    listener: (event: AndroidPushTokenEvent) => void,
): EmitterSubscription | undefined {
    const mod = getNativeModule();
    if (!mod) {
        return undefined;
    }
    const emitter = new NativeEventEmitter(mod as ConstructorParameters<typeof NativeEventEmitter>[0]);
    return emitter.addListener(ANDROID_PUSH_TOKEN_UPDATED_EVENT, listener);
}

/**
 * Returns deviceToken unchanged for legacy prefixes universally accepted by
 * older Mattermost/Bettermost servers during pre-auth login (apple_rn,
 * apple_rnbeta, android_rn, with optional -v<N>). Returns '' for newer vendor
 * prefixes (such as rustore_rn) so login succeeds against older servers and
 * the token is attached post-login via setExtraSessionProps.
 */
export function getLoginCompatibleDeviceToken(deviceToken: string): string {
    if (!deviceToken) {
        return '';
    }
    const colonIndex = deviceToken.indexOf(':');
    if (colonIndex <= 0) {
        return '';
    }
    const rawPlatform = deviceToken.slice(0, colonIndex).replace(/-v\d+$/, '');
    return LEGACY_LOGIN_DEVICE_PLATFORMS.has(rawPlatform) ? deviceToken : '';
}
