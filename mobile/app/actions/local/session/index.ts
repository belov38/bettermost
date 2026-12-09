// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import NetInfo from '@react-native-community/netinfo';
import {Platform} from 'react-native';

import {removePushDisabledInServerAcknowledged, removePushSigningKey} from '@actions/app/global';
import {pruneAuditQueueOnSessionEnd} from '@actions/local/ephemeral_mode/audit_queue';
import {clearRedactionInvalidations} from '@actions/websocket/access_control';
import {clearConversationCacheForServer} from '@agents/actions/remote/conversation';
import harnessStore from '@agents/store/harness_store';
import loopInStore from '@agents/store/loop_in_store';
import streamingStore from '@agents/store/streaming_store';
import {SYSTEM_IDENTIFIERS} from '@constants/database';
import DatabaseManager from '@database/manager';
import {resetMomentLocale} from '@i18n';
import {getAllServerCredentials, getServerCredentialEpoch, getServerCredentials, removeServerCredentials} from '@init/credentials';
import PushNotifications from '@init/push_notifications';
import NetworkManager from '@managers/network_manager';
import RedactionRevalidationManager from '@managers/redaction_revalidation_manager';
import WebsocketManager from '@managers/websocket_manager';
import {getDeviceToken} from '@queries/app/global';
import {getCurrentUserId, getExpiredSession} from '@queries/servers/system';
import {getCurrentUser} from '@queries/servers/user';
import EphemeralStore from '@store/ephemeral_store';
import RenderPermissionsStore from '@store/render_permissions_store';
import {deleteFileCache, deleteFileCacheByDir} from '@utils/file';
import {logError, logWarning} from '@utils/log';
import {clearCookiesForServer, getCSRFFromCookie, urlSafeBase64Encode} from '@utils/security';

import type {Database} from '@nozbe/watermelondb';

export type ExpectedSessionTarget = {
    expectedUserId: string;
    expectedDatabase: Database;
    expectedLifecycleEpoch: number;
    expectedCredentialEpoch: number;
    expectedCredentialToken?: string;
};

export const isExpectedSessionTargetActiveSync = (
    serverUrl: string,
    target: ExpectedSessionTarget,
): boolean => {
    const currentDatabase = DatabaseManager.serverDatabases[serverUrl]?.database;
    if (!currentDatabase || currentDatabase !== target.expectedDatabase) {
        return false;
    }
    const currentLifecycleEpoch = DatabaseManager.getServerLifecycleEpoch?.(serverUrl) ?? 0;
    if (currentLifecycleEpoch !== target.expectedLifecycleEpoch) {
        return false;
    }
    const currentCredentialEpoch = getServerCredentialEpoch?.(serverUrl) ?? 0;
    if (currentCredentialEpoch !== target.expectedCredentialEpoch) {
        return false;
    }
    return true;
};

export const isExpectedSessionTargetActive = async (
    serverUrl: string,
    target: ExpectedSessionTarget,
    options?: {sawCredentialsCleared?: boolean},
): Promise<boolean> => {
    if (!isExpectedSessionTargetActiveSync(serverUrl, target)) {
        return false;
    }
    try {
        // Fail closed for recipient-bound destructive wipes: empty string ''
        // (returned on DB transition/unavailability) or errors must never match.
        const currentUserId = await getCurrentUserId(target.expectedDatabase);
        if (!currentUserId || currentUserId !== target.expectedUserId) {
            return false;
        }
    } catch {
        return false;
    }
    if (typeof getServerCredentials === 'function') {
        try {
            const currentCredentials = await getServerCredentials(serverUrl);
            if (options?.sawCredentialsCleared) {
                if (currentCredentials?.token) {
                    return false;
                }
            } else if (currentCredentials?.token && target.expectedCredentialToken && currentCredentials.token !== target.expectedCredentialToken) {
                return false;
            }
        } catch {
            return false;
        }
    }
    return isExpectedSessionTargetActiveSync(serverUrl, target);
};

export const hasNewSessionStartedForServer = async (
    serverUrl: string,
    target: ExpectedSessionTarget,
    postDatabaseEpoch: number,
): Promise<boolean> => {
    const hasNewSessionSync = (): boolean => {
        const currentDatabase = DatabaseManager.serverDatabases[serverUrl]?.database;
        if (currentDatabase && currentDatabase !== target.expectedDatabase) {
            return true;
        }
        const currentLifecycleEpoch = DatabaseManager.getServerLifecycleEpoch?.(serverUrl) ?? 0;
        if (currentLifecycleEpoch !== postDatabaseEpoch) {
            return true;
        }
        const currentCredentialEpoch = getServerCredentialEpoch?.(serverUrl) ?? 0;
        if (currentCredentialEpoch !== target.expectedCredentialEpoch) {
            return true;
        }
        return false;
    };

    if (hasNewSessionSync()) {
        return true;
    }
    if (typeof getServerCredentials === 'function') {
        try {
            const currentCredentials = await getServerCredentials(serverUrl);
            if (currentCredentials?.token && currentCredentials.token !== target.expectedCredentialToken) {
                return true;
            }
        } catch {
            return true;
        }
    }
    return hasNewSessionSync();
};

const resetLocale = async () => {
    if (Object.keys(DatabaseManager.serverDatabases).length) {
        const serverDatabase = await DatabaseManager.getActiveServerDatabase();
        const user = await getCurrentUser(serverDatabase!);
        resetMomentLocale(user?.locale);
    } else {
        resetMomentLocale();
    }
};

export async function findSession(serverUrl: string, sessions: Session[]) {
    try {
        const {database} = DatabaseManager.getServerDatabaseAndOperator(serverUrl);
        const expiredSession = await getExpiredSession(database);
        const deviceToken = await getDeviceToken();

        // First try and find the session by the given identifier
        let session = sessions.find((s) => s.id === expiredSession?.id);
        if (session) {
            return session;
        }

        // Next try and find the session by deviceId
        if (deviceToken) {
            session = sessions.find((s) => s.device_id === deviceToken);
            if (session) {
                return session;
            }
        }

        // Next try and find the session by the CSRF token
        const csrfToken = await getCSRFFromCookie(serverUrl);
        if (csrfToken) {
            session = sessions.find((s) => s.props?.csrf === csrfToken);
            if (session) {
                return session;
            }
        }

        // Next try and find the session based on the OS
        // if multiple sessions exists with the same os type this can be inaccurate
        session = sessions.find((s) => s.props?.os.toLowerCase() === Platform.OS);
        if (session) {
            return session;
        }
    } catch (e) {
        logError('findSession', e);
    }

    // At this point we did not find the session
    return undefined;
}

export const cancelAllSessionNotifications = async () => {
    const serverCredentials = await getAllServerCredentials();
    for (const {serverUrl} of serverCredentials) {
        cancelSessionNotification(serverUrl);
    }
};

export const cancelSessionNotification = async (serverUrl: string) => {
    try {
        const {database, operator} = DatabaseManager.getServerDatabaseAndOperator(serverUrl);
        const expiredSession = await getExpiredSession(database);
        const rechable = (await NetInfo.fetch()).isInternetReachable;

        if (expiredSession?.notificationId && rechable) {
            PushNotifications.cancelScheduleNotification(parseInt(expiredSession.notificationId, 10));
            operator.handleSystem({
                systems: [{
                    id: SYSTEM_IDENTIFIERS.SESSION_EXPIRATION,
                    value: '',
                }],
                prepareRecordsOnly: false,
            });
        }

        return {};
    } catch (e) {
        logError('cancelSessionNotification', e);
        return {error: e};
    }
};

export const terminateSession = async (
    serverUrl: string,
    removeServer: boolean,
    expectedTarget?: ExpectedSessionTarget,
): Promise<{error?: Array<{operation: string; error: unknown}>; aborted?: boolean}> => {
    const errors: Array<{operation: string; error: unknown}> = [];
    let sawCredentialsCleared = false;

    const verifyTargetStillCurrent = async (): Promise<boolean> => {
        if (!expectedTarget) {
            return true;
        }
        return isExpectedSessionTargetActive(serverUrl, expectedTarget, {sawCredentialsCleared});
    };

    // Helper to safely execute operations and optionally track errors
    const safeExecute = async (operation: string, fn: () => Promise<unknown>, critical = true) => {
        try {
            const result = await fn();

            // Check if function returned {error}
            if (result && typeof result === 'object' && 'error' in result && critical) {
                errors.push({operation, error: result.error});
            }
        } catch (error) {
            if (critical) {
                errors.push({operation, error});
            } else {
                // Log but don't track as failure
                logWarning(`terminateSession: ${operation} failed (non-critical)`, error);
            }
        }
    };

    if (!(await verifyTargetStillCurrent())) {
        return {aborted: true};
    }

    // Cancel session notification (critical)
    await safeExecute('cancelSessionNotification', async () => {
        await cancelSessionNotification(serverUrl);
    }, false);

    if (!(await verifyTargetStillCurrent())) {
        return {aborted: true};
    }

    // Remove server credentials (critical)
    let credentialsResetAborted = false;
    await safeExecute('removeServerCredentials', async () => {
        const removed = expectedTarget ? await removeServerCredentials(serverUrl, expectedTarget.expectedCredentialEpoch) : await removeServerCredentials(serverUrl);
        if (removed === false) {
            credentialsResetAborted = true;
        }
    });
    if (credentialsResetAborted) {
        return {aborted: true};
    }

    if (expectedTarget) {
        if (!isExpectedSessionTargetActiveSync(serverUrl, expectedTarget)) {
            return {aborted: true};
        }
        if (typeof getServerCredentials === 'function') {
            try {
                const postRemoveCreds = await getServerCredentials(serverUrl);
                if (!postRemoveCreds?.token) {
                    sawCredentialsCleared = true;
                } else if (postRemoveCreds.token !== expectedTarget.expectedCredentialToken) {
                    return {aborted: true};
                }
            } catch {
                return {aborted: true};
            }
        }
        if (!(await verifyTargetStillCurrent())) {
            return {aborted: true};
        }
    }

    // Prune the audit queue (non-critical): session-attributed events can no longer be reported truthfully
    await safeExecute('auditQueue', async () => {
        await pruneAuditQueueOnSessionEnd(serverUrl, removeServer);
    }, false);

    if (!(await verifyTargetStillCurrent())) {
        return {aborted: true};
    }

    // Remove push notifications (synchronous, no error handling needed)
    PushNotifications.removeServerNotifications(serverUrl);

    // Invalidate clients (websocket waits for close event before destroying)
    await safeExecute('invalidateNetworkClient', async () => {
        NetworkManager.invalidateClient(serverUrl);
    });
    if (expectedTarget && !isExpectedSessionTargetActiveSync(serverUrl, expectedTarget)) {
        return {aborted: true};
    }
    await safeExecute('invalidateWebsocketClient', async () => {
        await WebsocketManager.invalidateClient(serverUrl);
    });

    if (!(await verifyTargetStillCurrent())) {
        return {aborted: true};
    }

    clearRedactionInvalidations(serverUrl);
    RedactionRevalidationManager.removeServer(serverUrl);
    RenderPermissionsStore.removeServer(serverUrl);
    EphemeralStore.clearManagedCategoryPropertyIds(serverUrl);
    EphemeralStore.clearClassificationCache(serverUrl);
    EphemeralStore.clearChannelAttributeValuesSynced(serverUrl);
    EphemeralStore.clearLinkedPostFetchAttempts(serverUrl);
    EphemeralStore.clearPendingChannelAccessChecks(serverUrl);

    // Post ids are not namespaced by server, so leaving the last viewable items behind would
    // let a stale entry read as "on screen" for whatever list mounts next.
    EphemeralStore.clearViewableItems();

    // Drop ephemeral agents caches for this server only; other connected
    // servers must keep their cached conversations and in-flight streams.
    clearConversationCacheForServer(serverUrl);
    streamingStore.removeServer(serverUrl);
    loopInStore.removeServer(serverUrl);
    harnessStore.removeServer(serverUrl);

    // Remove push disabled acknowledgment (non-critical)
    if (removeServer) {
        await safeExecute('removePushDisabledInServerAcknowledged', async () => {
            const result = await removePushDisabledInServerAcknowledged(urlSafeBase64Encode(serverUrl));
            if (result && typeof result === 'object' && 'error' in result) {
                throw result.error;
            }
        }, false);
        if (!(await verifyTargetStillCurrent())) {
            return {aborted: true};
        }
        await safeExecute('removePushSigningKey', async () => {
            const result = await removePushSigningKey(serverUrl);
            if (result && typeof result === 'object' && 'error' in result) {
                throw result.error;
            }
        }, false);
    }

    if (!(await verifyTargetStillCurrent())) {
        return {aborted: true};
    }

    // Database operations (critical)
    let databaseAborted = false;
    await safeExecute('databaseOperation', async () => {
        const expectedDbTarget = expectedTarget ? {
            expectedDatabase: expectedTarget.expectedDatabase,
            expectedLifecycleEpoch: expectedTarget.expectedLifecycleEpoch,
        } : undefined;
        let completed: boolean | void;
        if (removeServer) {
            completed = expectedDbTarget ? await DatabaseManager.destroyServerDatabase(serverUrl, expectedDbTarget) : await DatabaseManager.destroyServerDatabase(serverUrl);
        } else {
            completed = expectedDbTarget ? await DatabaseManager.deleteServerDatabase(serverUrl, expectedDbTarget) : await DatabaseManager.deleteServerDatabase(serverUrl);
        }
        if (completed === false) {
            databaseAborted = true;
        }
    });
    if (databaseAborted) {
        return {aborted: true};
    }

    const postDatabaseEpoch = DatabaseManager.getServerLifecycleEpoch?.(serverUrl) ?? 0;

    // Reset locale (non-critical)
    await safeExecute('resetLocale', async () => {
        await resetLocale();
    }, false);

    if (expectedTarget && (await hasNewSessionStartedForServer(serverUrl, expectedTarget, postDatabaseEpoch))) {
        return {aborted: true};
    }

    // Clear cookies (synchronous)
    clearCookiesForServer(serverUrl);

    // Delete file caches (synchronous, no error handling needed)
    deleteFileCache(serverUrl);
    deleteFileCacheByDir('mmPasteInput');
    deleteFileCacheByDir('thumbnails');

    if (errors.length > 0) {
        return {error: errors};
    }

    return {};
};
