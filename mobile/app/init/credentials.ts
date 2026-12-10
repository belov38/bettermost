// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {Platform} from 'react-native';
import * as KeyChain from 'react-native-keychain';

import DatabaseManager from '@database/manager';
import {
    hasNativeAndroidBackgroundSyncWorker,
    setAndroidServerRequiresClientSync,
} from '@init/android_push_provider';
import EphemeralStore from '@store/ephemeral_store';
import {getFullErrorMessage} from '@utils/errors';
import {logDebug, logWarning} from '@utils/log';
import {getIOSAppGroupDetails} from '@utils/mattermost_managed';

// Account value written into the pre-auth secret keychain entry. Must stay in lockstep with
// ios/Gekidou/Sources/Gekidou/Keychain.swift getPreauthSecret(for:).
const PREAUTH_SECRET_ACCOUNT = 'preauth_secret';

// Superseded by PREAUTH_SECRET_ACCOUNT; only read by migrateLegacyPreauthSecret. See MM-70605.
export const LEGACY_PREAUTH_SECRET_ACCOUNT = 'preshared_secret';

// Android keeps internet credentials and generic passwords in ONE alias namespace
// (KeychainModule.setInternetCredentialsForServer delegates to setGenericPassword(server, ...)),
// so a bare server URL here would overwrite the session token. iOS keeps them in separate item
// classes and ios/Gekidou/Sources/Gekidou/Keychain.swift looks the secret up with
// kSecAttrService == <serverUrl>, so iOS must use the bare URL.
const ANDROID_PREAUTH_SERVICE_PREFIX = 'preauth-secret::';

// After initialize(), this is the logged-in DB-active set — not a live Keystore listing.
let cachedServerCredentials: ServerCredential[] | undefined;

// Monotonic per-server counter bumped synchronously whenever new credentials are written.
// Lets recipient-bound teardown detect a concurrent sign-in (e.g. magic-link or Add Server)
// even before the KeyChain write or subsequent DB creation completes.
const serverCredentialEpochs = new Map<string, number>();

// Per-server FIFO serialization queue for native KeyChain internet-credential writes/resets
// so an in-flight reset for an old session can never reorder after a newer sign-in's write.
const serverCredentialChains = new Map<string, Promise<unknown>>();

export const getServerCredentialEpoch = (serverUrl: string): number => {
    return serverCredentialEpochs.get(serverUrl) ?? 0;
};

const enqueueServerCredentialOp = <T>(serverUrl: string, op: () => Promise<T>): Promise<T> => {
    const previous = serverCredentialChains.get(serverUrl) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(op);
    const tail = next.catch(() => undefined).finally(() => {
        if (serverCredentialChains.get(serverUrl) === tail) {
            serverCredentialChains.delete(serverUrl);
        }
    });
    serverCredentialChains.set(serverUrl, tail);
    return next;
};

const getPreauthSecretService = (serverUrl: string) => (
    Platform.OS === 'ios' ? serverUrl : `${ANDROID_PREAUTH_SERVICE_PREFIX}${serverUrl}`
);

// Constant for the process lifetime, and resolving it crosses the native bridge, so it is
// resolved once instead of on every pre-auth read, write and delete.
let cachedKeychainAccessGroup: string | undefined;

const getKeychainAccessGroup = () => {
    if (Platform.OS !== 'ios') {
        return undefined;
    }

    if (!cachedKeychainAccessGroup) {
        cachedKeychainAccessGroup = getIOSAppGroupDetails().appGroupIdentifier;
    }

    return cachedKeychainAccessGroup;
};

// Shared by every pre-auth read, write and delete so the options can never drift apart.
const getPreauthSecretOptions = (serverUrl: string): KeyChain.BaseOptions => ({
    service: getPreauthSecretService(serverUrl),
    accessGroup: getKeychainAccessGroup(),
});

// The legacy write never set `service`, so both platforms fell back to their default
// (iOS: main bundle identifier, Android: empty alias). Omitting `service` reproduces that lookup.
const getLegacyPreauthSecretOptions = (): KeyChain.BaseOptions => ({
    accessGroup: getKeychainAccessGroup(),
});

const preauthStateEpochs = new Map<string, number>();
const activePreauthTransitions = new Map<string, number>();
const livePreauthSecretActive = new Map<string, boolean>();
const eligibilityBridgeQueues = new Map<string, Promise<unknown>>();

const bumpPreauthStateEpoch = (serverUrl: string): number => {
    const next = (preauthStateEpochs.get(serverUrl) ?? 0) + 1;
    preauthStateEpochs.set(serverUrl, next);
    return next;
};

const enqueueEligibilityBridgeUpdate = <T>(serverUrl: string, task: () => Promise<T>): Promise<T> => {
    const previous = eligibilityBridgeQueues.get(serverUrl) ?? Promise.resolve();
    const run = previous.catch(() => undefined).then(task);
    const tracked = run.catch(() => undefined).finally(() => {
        if (eligibilityBridgeQueues.get(serverUrl) === tracked) {
            eligibilityBridgeQueues.delete(serverUrl);
        }
    });
    eligibilityBridgeQueues.set(serverUrl, tracked);
    return run;
};

const hasConservativePreauthSignal = (serverUrl: string): boolean => {
    if (!serverUrl.trim().toLowerCase().startsWith('https://')) {
        return true;
    }
    if ((activePreauthTransitions.get(serverUrl) ?? 0) > 0) {
        return true;
    }
    if (livePreauthSecretActive.get(serverUrl) === true) {
        return true;
    }
    return Boolean(EphemeralStore.getPendingPreauthSecret(serverUrl));
};

export const invalidateAndroidBackgroundEligibility = (
    serverUrl: string,
    {requireDurable = false}: {requireDurable?: boolean} = {},
): Promise<boolean> => {
    bumpPreauthStateEpoch(serverUrl);
    return enqueueEligibilityBridgeUpdate(serverUrl, async () => {
        if (!hasNativeAndroidBackgroundSyncWorker()) {
            return true;
        }
        if (!requireDurable) {
            await setAndroidServerRequiresClientSync(serverUrl, true).catch(() => undefined);
            return true;
        }
        const revoked = await setAndroidServerRequiresClientSync(serverUrl, true);
        if (revoked !== true) {
            throw new Error('Failed to durably revoke Android background push sync eligibility');
        }
        return true;
    });
};

export const noteLivePreauthSecretHeader = async (serverUrl: string, hasLiveSecret: boolean): Promise<boolean> => {
    const previous = livePreauthSecretActive.get(serverUrl);
    livePreauthSecretActive.set(serverUrl, hasLiveSecret);
    try {
        return await invalidateAndroidBackgroundEligibility(serverUrl, {requireDurable: hasLiveSecret});
    } catch (error) {
        if (previous === undefined) {
            livePreauthSecretActive.delete(serverUrl);
        } else {
            livePreauthSecretActive.set(serverUrl, previous);
        }
        throw error;
    }
};

export const clearLivePreauthSecretHeader = (serverUrl: string): void => {
    bumpPreauthStateEpoch(serverUrl);
    livePreauthSecretActive.delete(serverUrl);
};

export const beginPreauthTransition = async (
    serverUrl: string,
    {requireDurable = false}: {requireDurable?: boolean} = {},
): Promise<boolean> => {
    activePreauthTransitions.set(serverUrl, (activePreauthTransitions.get(serverUrl) ?? 0) + 1);
    try {
        return await invalidateAndroidBackgroundEligibility(serverUrl, {requireDurable});
    } catch (error) {
        endPreauthTransition(serverUrl);
        throw error;
    }
};

export const endPreauthTransition = (serverUrl: string): void => {
    const current = activePreauthTransitions.get(serverUrl) ?? 0;
    if (current <= 1) {
        activePreauthTransitions.delete(serverUrl);
    } else {
        activePreauthTransitions.set(serverUrl, current - 1);
    }
};

/**
 * Completes a preauth transition and, when [shouldReclassify] is true (e.g. after
 * a completed rollback to empty or successful removal), reclassifies Android
 * background-worker eligibility using the current strict live+stored state and
 * epoch fence so normal HTTPS servers are not left permanently disabled.
 */
export const finishPreauthTransition = async (serverUrl: string, shouldReclassify = true): Promise<boolean> => {
    endPreauthTransition(serverUrl);
    if (!shouldReclassify) {
        return true;
    }
    return syncAndroidBackgroundEligibility(serverUrl).catch(() => true);
};

/**
 * Classifies and syncs Android native background-worker eligibility conservatively across
 * live client headers, active Edit Server / KeyChain transitions, pending EphemeralStore
 * secrets, and persisted KeyChain storage, fenced by a monotonic per-server epoch and
 * serialized bridge queue so a stale lookup can never re-enable background sync after a
 * newer invalidation or provisional preauth update.
 *
 * @returns `true` if foreground client sync is required (native worker disabled), `false` if opted in.
 */
export const syncAndroidBackgroundEligibility = async (serverUrl: string): Promise<boolean> => {
    const epochBefore = preauthStateEpochs.get(serverUrl) ?? 0;

    if (hasConservativePreauthSignal(serverUrl)) {
        await enqueueEligibilityBridgeUpdate(serverUrl, async () => {
            await setAndroidServerRequiresClientSync(serverUrl, true).catch(() => undefined);
        });
        return true;
    }

    const lookup = await lookupPreauthSecretStrict(serverUrl).catch(() => ({ok: false as const}));
    const epochAfter = preauthStateEpochs.get(serverUrl) ?? 0;

    if (!lookup.ok || Boolean(lookup.secret) || epochAfter !== epochBefore || hasConservativePreauthSignal(serverUrl)) {
        await enqueueEligibilityBridgeUpdate(serverUrl, async () => {
            await setAndroidServerRequiresClientSync(serverUrl, true).catch(() => undefined);
        });
        return true;
    }

    return enqueueEligibilityBridgeUpdate(serverUrl, async () => {
        const finalEpoch = preauthStateEpochs.get(serverUrl) ?? 0;
        if (finalEpoch !== epochBefore || hasConservativePreauthSignal(serverUrl)) {
            await setAndroidServerRequiresClientSync(serverUrl, true).catch(() => undefined);
            return true;
        }
        if (!hasNativeAndroidBackgroundSyncWorker()) {
            return false;
        }
        const optedIn = await setAndroidServerRequiresClientSync(serverUrl, false).catch(() => false);
        return optedIn !== true;
    });
};

export const clearCachedServerCredentials = () => {
    cachedServerCredentials = undefined;
    preauthStateEpochs.clear();
    activePreauthTransitions.clear();
    livePreauthSecretActive.clear();
    eligibilityBridgeQueues.clear();
};

const replaceCachedCredential = (serverUrl: string, credential: ServerCredential | null) => {
    if (cachedServerCredentials === undefined) {
        return;
    }

    const rest = cachedServerCredentials.filter((c) => c.serverUrl !== serverUrl);
    cachedServerCredentials = credential ? [...rest, credential] : rest;
};

const updateCachedPreauthSecret = (serverUrl: string, preauthSecret: string | undefined) => {
    const existing = cachedServerCredentials?.find((c) => c.serverUrl === serverUrl);
    if (existing) {
        replaceCachedCredential(serverUrl, {...existing, preauthSecret});
    }
};

const getAllKeychainServerUrls = async (): Promise<string[]> => {
    if (Platform.OS === 'ios') {
        return KeyChain.getAllInternetPasswordServers();
    }

    // Android lists every generic-password alias, which includes our per-server pre-auth aliases
    // and, before the migration runs, the legacy shared empty alias.
    const services = await KeyChain.getAllGenericPasswordServices();
    return services.filter((service) => service && !service.startsWith(ANDROID_PREAUTH_SERVICE_PREFIX));
};

export const getAllServerCredentials = async (knownServerUrls?: string[]): Promise<ServerCredential[]> => {
    if (cachedServerCredentials !== undefined) {
        return cachedServerCredentials.map((c) => ({...c}));
    }

    let serverUrls: string[];

    // Empty knownServerUrls intentionally lists (wiped/fresh DB).
    if (knownServerUrls?.length) {
        serverUrls = knownServerUrls;
    } else {
        serverUrls = await getAllKeychainServerUrls();
    }

    const serverCredentials = (await Promise.all(
        serverUrls.map((serverUrl) => getServerCredentials(serverUrl)),
    )).filter((credential): credential is ServerCredential => Boolean(credential));

    cachedServerCredentials = serverCredentials;
    return serverCredentials.map((c) => ({...c}));
};

export const getActiveServerUrl = async () => {
    let serverUrl = await DatabaseManager.getActiveServerUrl();
    if (!serverUrl) {
        const serverUrls = await getAllKeychainServerUrls();
        serverUrl = serverUrls[0];
    }
    return serverUrl || undefined;
};

export const setServerCredentials = async (serverUrl: string, token: string) => {
    if (!(serverUrl && token)) {
        logDebug('setServerCredentials: skipped, missing serverUrl or token');
        return;
    }

    serverCredentialEpochs.set(serverUrl, (serverCredentialEpochs.get(serverUrl) ?? 0) + 1);

    await enqueueServerCredentialOp(serverUrl, async () => {
        try {
            const stored = await KeyChain.setInternetCredentials(serverUrl, token, token, {
                accessGroup: getKeychainAccessGroup(),
                securityLevel: KeyChain.SECURITY_LEVEL.SECURE_SOFTWARE,
            });
            if (stored === false) {
                throw new Error('failed to store credentials');
            }

            // The pre-auth secret lives in its own entry; a token write must never disturb it.
            const existing = cachedServerCredentials?.find((c) => c.serverUrl === serverUrl);
            replaceCachedCredential(serverUrl, {serverUrl, userId: token, token, preauthSecret: existing?.preauthSecret});
        } catch (e) {
            logWarning('setServerCredentials: could not set credentials', getFullErrorMessage(e));
            throw e;
        }
    });
};

/**
 * @returns whether the secret is now stored. Callers that then destroy another copy of it must
 * check this rather than assume the write landed.
 */
export const setPreauthSecret = async (serverUrl: string, preauthSecret: string): Promise<boolean> => {
    if (!(serverUrl && preauthSecret)) {
        logDebug('setPreauthSecret: skipped, missing serverUrl or secret');
        return false;
    }

    // Conservatively and durably revoke native background-worker eligibility and hold a
    // preauth transition fence BEFORE yielding to KeyChain so concurrent push registration
    // cannot observe empty KeyChain and an already-allowlisted worker cannot stay eligible.
    try {
        await beginPreauthTransition(serverUrl, {requireDurable: true});
    } catch (e) {
        logWarning('setPreauthSecret: could not revoke Android background eligibility', getFullErrorMessage(e));
        return false;
    }

    try {
        const stored = await KeyChain.setGenericPassword(PREAUTH_SECRET_ACCOUNT, preauthSecret, {
            ...getPreauthSecretOptions(serverUrl),
            securityLevel: KeyChain.SECURITY_LEVEL.SECURE_SOFTWARE,
        });
        if (stored === false) {
            throw new Error('failed to store preauth secret');
        }

        updateCachedPreauthSecret(serverUrl, preauthSecret);
        return true;
    } catch (e) {
        logWarning('setPreauthSecret: could not set preauth secret', getFullErrorMessage(e));
        return false;
    } finally {
        endPreauthTransition(serverUrl);
    }
};

export const removeServerCredentials = async (serverUrl: string, expectedCredentialEpoch?: number): Promise<boolean> => {
    if (expectedCredentialEpoch !== undefined && getServerCredentialEpoch(serverUrl) !== expectedCredentialEpoch) {
        return false;
    }

    return enqueueServerCredentialOp(serverUrl, async () => {
        // Re-check synchronously at the native KeyChain dispatch boundary so a
        // concurrent sign-in that began while queued aborts this stale reset.
        if (expectedCredentialEpoch !== undefined && getServerCredentialEpoch(serverUrl) !== expectedCredentialEpoch) {
            return false;
        }

        await beginPreauthTransition(serverUrl);
        try {
            if (expectedCredentialEpoch !== undefined && getServerCredentialEpoch(serverUrl) !== expectedCredentialEpoch) {
                return false;
            }
            const epochBeforeReset = getServerCredentialEpoch(serverUrl);
            await KeyChain.resetInternetCredentials({server: serverUrl});
            if (getServerCredentialEpoch(serverUrl) === epochBeforeReset) {
                livePreauthSecretActive.delete(serverUrl);
                replaceCachedCredential(serverUrl, null);
            }
            return true;
        } finally {
            endPreauthTransition(serverUrl);
        }
    });
};

export const removePreauthSecret = async (serverUrl: string): Promise<boolean> => {
    // Conservatively invalidate native background eligibility and hold a transition fence
    // while clearing preauth configuration; next foreground sync will re-classify once verified.
    await beginPreauthTransition(serverUrl);
    try {
        const reset = await KeyChain.resetGenericPassword(getPreauthSecretOptions(serverUrl));
        if (reset === false) {
            return false;
        }
        updateCachedPreauthSecret(serverUrl, undefined);
        return true;
    } catch (e) {
        logWarning('removePreauthSecret: could not remove preauth secret', getFullErrorMessage(e));
        return false;
    } finally {
        endPreauthTransition(serverUrl);
    }
};

export const getPreauthSecret = async (serverUrl: string): Promise<string | undefined> => {
    try {
        const preauthCredentials = await KeyChain.getGenericPassword(getPreauthSecretOptions(serverUrl));
        return preauthCredentials ? preauthCredentials.password : undefined;
    } catch (e) {
        // Logged because callers cannot tell this apart from "no secret stored".
        logWarning('getPreauthSecret: could not read preauth secret', getFullErrorMessage(e));
        return undefined;
    }
};

/**
 * Strict preauth-secret lookup for conservative background-sync eligibility classification.
 * Distinguishes a verified absence of a secret from a KeyChain read failure so failed
 * lookups never opt a server into native background WorkManager sync.
 */
export const lookupPreauthSecretStrict = async (serverUrl: string): Promise<{ok: true; secret: string | undefined} | {ok: false}> => {
    try {
        const preauthCredentials = await KeyChain.getGenericPassword(getPreauthSecretOptions(serverUrl));
        return {ok: true, secret: preauthCredentials ? preauthCredentials.password : undefined};
    } catch (e) {
        await invalidateAndroidBackgroundEligibility(serverUrl).catch(() => undefined);
        logWarning('lookupPreauthSecretStrict: could not read preauth secret', getFullErrorMessage(e));
        return {ok: false};
    }
};

/**
 * Reads the pre-MM-70605 shared pre-auth secret entry.
 * Returns undefined unless the entry is ours, since on iOS the lookup matches on service only.
 * Throws on keychain errors so callers (migration) can retry instead of treating failure as "missing".
 */
export const getLegacyPreauthSecret = async (): Promise<string | undefined> => {
    try {
        const found = await KeyChain.getGenericPassword(getLegacyPreauthSecretOptions());
        if (!found || found.username !== LEGACY_PREAUTH_SECRET_ACCOUNT) {
            return undefined;
        }
        return found.password;
    } catch (e) {
        logWarning('getLegacyPreauthSecret: could not read the legacy preauth secret', getFullErrorMessage(e));
        throw e;
    }
};

/**
 * Deletes the shared legacy entry. react-native-keychain cannot scope a generic-password delete by
 * account, so this matches on service alone: the app bundle identifier on iOS, the empty alias on
 * Android. The access group keeps it inside our own targets' items.
 */
export const removeLegacyPreauthSecret = async () => {
    await KeyChain.resetGenericPassword(getLegacyPreauthSecretOptions());
};

export const removeActiveServerCredentials = async () => {
    const serverUrl = await getActiveServerUrl();
    if (serverUrl) {
        await removeServerCredentials(serverUrl);
    }
};

export const getServerCredentials = async (serverUrl: string): Promise<ServerCredential|null> => {
    const cached = cachedServerCredentials?.find((c) => c.serverUrl === serverUrl);
    if (cached) {
        return {...cached};
    }

    try {
        // Get main credentials
        const credentials = await KeyChain.getInternetCredentials(serverUrl);

        if (!credentials) {
            return null;
        }

        // TODO: Pre-Gekidou we were concatenating the deviceToken and the userId in
        // credentials.username so we need to check the length of credentials.username.split(',').
        // This check should be removed at some point. https://mattermost.atlassian.net/browse/MM-43483
        const parts = credentials.username.split(',');
        const userId = parts[parts.length - 1];
        const token = credentials.password;

        if (!token || token === 'undefined') {
            return null;
        }

        const preauthSecret = await getPreauthSecret(serverUrl);

        return {
            serverUrl,
            userId,
            token,
            preauthSecret,
        };
    } catch (e) {
        return null;
    }
};
