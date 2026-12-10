// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {router} from 'expo-router';
import {AppState, type AppStateStatus, DeviceEventEmitter, type EventSubscription, type NativeEventSubscription, Platform} from 'react-native';

import {storeGlobal, storeOnboardingViewedValue} from '@actions/app/global';
import {attachAuditEventErrorReason} from '@actions/local/ephemeral_mode/audit_queue';
import {
    cancelAllSessionNotifications,
    type ExpectedSessionTarget,
    hasNewSessionStartedForServer,
    isExpectedSessionTargetActive,
    terminateSession,
} from '@actions/local/session';
import {flushAuditQueue} from '@actions/remote/ephemeral_mode';
import {logout, scheduleSessionNotification} from '@actions/remote/session';
import {Events, Launch} from '@constants';
import {GLOBAL_IDENTIFIERS} from '@constants/database';
import {getDefaultThemeByAppearance} from '@context/theme';
import DatabaseManager from '@database/manager';
import {getAllServerCredentials, getServerCredentialEpoch, getServerCredentials} from '@init/credentials';
import {determineRouteFromLaunchProps} from '@init/launch';
import {retryPendingDeviceTokenRegistration} from '@init/push_provider';
import EphemeralModeManager from '@managers/ephemeral_mode_manager';
import IntuneManager from '@managers/intune_manager';
import SecurityManager from '@managers/security_manager';
import SessionAttributesManager from '@managers/session_attributes_manager';
import {queryGlobalValue} from '@queries/app/global';
import {getAllServers, getServerDisplayName} from '@queries/app/servers';
import {propsToParams} from '@screens/navigation';
import EphemeralStore from '@store/ephemeral_store';
import {getFullErrorMessage} from '@utils/errors';
import {deleteFileCacheByDir} from '@utils/file';
import {isMainActivity} from '@utils/helpers';
import {logDebug, logError} from '@utils/log';
import {addNewServer} from '@utils/server';

import type {LaunchType} from '@typings/launch';

type LogoutCallbackArg = {
    serverUrl: string;
    removeServer: boolean;
    auditEventId?: string;
    expectedUserId?: string;
    expectedLifecycleEpoch?: number;
    expectedCredentialEpoch?: number;
}

type SessionExpiredCallbackArg = string | {
    serverUrl: string;
    expectedUserId?: string;
    expectedLifecycleEpoch?: number;
    expectedCredentialEpoch?: number;
};

type QueuedSessionTermination =
    | {kind: 'logout'; arg: LogoutCallbackArg}
    | {kind: 'expired'; arg: SessionExpiredCallbackArg};

export class SessionManagerSingleton {
    private previousAppState: AppStateStatus;
    private scheduling = false;
    private terminatingSessionUrl = new Set<string>();
    private pendingTerminationsByUrl = new Map<string, QueuedSessionTermination[]>();
    private appStateChangeListener: NativeEventSubscription | undefined;
    private appStateBlurListener: NativeEventSubscription | undefined;
    private appStateFocusListener: NativeEventSubscription | undefined;
    private serverLogoutListener: EventSubscription | undefined;
    private sessionExpiredListener: EventSubscription | undefined;

    constructor() {
        if (Platform.OS === 'android') {
            this.appStateBlurListener = AppState.addEventListener('blur', () => {
                this.onAppStateChange('inactive');
            });
            this.appStateFocusListener = AppState.addEventListener('focus', () => {
                this.onAppStateChange('active');
            });
        } else {
            this.appStateChangeListener = AppState.addEventListener('change', this.onAppStateChange);
        }

        this.serverLogoutListener = DeviceEventEmitter.addListener(Events.SERVER_LOGOUT, this.onLogout);
        this.sessionExpiredListener = DeviceEventEmitter.addListener(Events.SESSION_EXPIRED, this.onSessionExpired);

        this.previousAppState = AppState.currentState;
    }

    init() {
        logDebug('SessionManager: Initializing');
        cancelAllSessionNotifications();

        let updateToMigrationDone = false;
        queryGlobalValue(GLOBAL_IDENTIFIERS.CACHE_MIGRATION)?.fetch().then((records) => {
            const cacheMigrationDone = Boolean(records?.[0]?.value);
            if (!cacheMigrationDone) {
                if (Platform.OS === 'ios') {
                    deleteFileCacheByDir('com.hackemist.SDImageCache');
                } else if (Platform.OS === 'android') {
                    deleteFileCacheByDir('image_cache');
                    deleteFileCacheByDir('image_manager_disk_cache');
                }
                updateToMigrationDone = true;
            }
        }).finally(() => {
            if (updateToMigrationDone) {
                storeGlobal(GLOBAL_IDENTIFIERS.CACHE_MIGRATION, true);
            }
        });
    }

    cleanup() {
        this.appStateChangeListener?.remove();
        this.appStateBlurListener?.remove();
        this.appStateFocusListener?.remove();
        this.serverLogoutListener?.remove();
        this.sessionExpiredListener?.remove();
    }

    private scheduleAllSessionNotifications = async () => {
        if (!this.scheduling) {
            this.scheduling = true;
            const serverCredentials = await getAllServerCredentials();
            const promises: Array<Promise<{error: unknown} | {error?: undefined}>> = [];
            for (const {serverUrl} of serverCredentials) {
                promises.push(scheduleSessionNotification(serverUrl));
            }

            await Promise.all(promises);
            this.scheduling = false;
        }
    };

    private onAppStateChange = async (appState: AppStateStatus) => {
        if (appState === this.previousAppState || !isMainActivity()) {
            return;
        }

        this.previousAppState = appState;
        switch (appState) {
            case 'active':
                setTimeout(cancelAllSessionNotifications, 750);
                retryPendingDeviceTokenRegistration();
                break;
            case 'inactive':
                this.scheduleAllSessionNotifications();
                break;
        }
    };

    private captureExpectedSessionTarget = async (
        serverUrl: string,
        expectedUserId: string,
        expectedLifecycleEpoch?: number,
        expectedCredentialEpoch?: number,
    ): Promise<ExpectedSessionTarget | null> => {
        const expectedDatabase = DatabaseManager.serverDatabases[serverUrl]?.database;
        if (!expectedDatabase) {
            return null;
        }
        const capturedLifecycleEpoch = DatabaseManager.getServerLifecycleEpoch?.(serverUrl) ?? 0;
        if (expectedLifecycleEpoch !== undefined && capturedLifecycleEpoch !== expectedLifecycleEpoch) {
            return null;
        }
        const capturedCredentialEpoch = getServerCredentialEpoch?.(serverUrl) ?? 0;
        if (expectedCredentialEpoch !== undefined && capturedCredentialEpoch !== expectedCredentialEpoch) {
            return null;
        }

        let expectedCredentialToken: string | undefined;
        if (typeof getServerCredentials === 'function') {
            try {
                expectedCredentialToken = (await getServerCredentials(serverUrl))?.token;
            } catch {
                return null;
            }
        }

        const target: ExpectedSessionTarget = {
            expectedUserId,
            expectedDatabase,
            expectedLifecycleEpoch: capturedLifecycleEpoch,
            expectedCredentialEpoch: capturedCredentialEpoch,
            expectedCredentialToken,
        };
        if (!(await isExpectedSessionTargetActive(serverUrl, target))) {
            return null;
        }
        return target;
    };

    private recordAbortedSessionWipe = async (serverUrl: string, auditEventId: string | undefined, reason: string) => {
        if (!auditEventId) {
            return;
        }
        try {
            await attachAuditEventErrorReason(serverUrl, auditEventId, reason);
        } catch (error) {
            logError('SessionManager.recordAbortedSessionWipe', getFullErrorMessage(error));
        }
    };

    private enqueuePendingTermination = (serverUrl: string, item: QueuedSessionTermination) => {
        const queue = this.pendingTerminationsByUrl.get(serverUrl);
        if (queue) {
            queue.push(item);
        } else {
            this.pendingTerminationsByUrl.set(serverUrl, [item]);
        }
    };

    private drainNextPendingTermination = (serverUrl: string) => {
        const queue = this.pendingTerminationsByUrl.get(serverUrl);
        if (!queue?.length) {
            this.pendingTerminationsByUrl.delete(serverUrl);
            return;
        }
        const next = queue.shift()!;
        if (!queue.length) {
            this.pendingTerminationsByUrl.delete(serverUrl);
        }
        if (next.kind === 'logout') {
            this.onLogout(next.arg);
        } else {
            this.onSessionExpired(next.arg);
        }
    };

    private onLogout = async (arg: LogoutCallbackArg) => {
        const {
            serverUrl,
            removeServer,
            auditEventId,
            expectedUserId,
            expectedLifecycleEpoch,
            expectedCredentialEpoch,
        } = arg;
        if (this.terminatingSessionUrl.has(serverUrl)) {
            // Never drop a verified recipient-bound wipe (e.g. for a replacement
            // account) while an older teardown on the same URL is winding down.
            if (expectedUserId) {
                this.enqueuePendingTermination(serverUrl, {kind: 'logout', arg});
            }
            return;
        }
        try {
            this.terminatingSessionUrl.add(serverUrl);

            let sessionTarget: ExpectedSessionTarget | undefined;
            if (expectedUserId) {
                const captured = await this.captureExpectedSessionTarget(
                    serverUrl,
                    expectedUserId,
                    expectedLifecycleEpoch,
                    expectedCredentialEpoch,
                );
                if (!captured) {
                    logDebug('SessionManager: skipping stale logout because active account/session changed or is unavailable', serverUrl);
                    await this.recordAbortedSessionWipe(serverUrl, auditEventId, 'session wipe aborted: active account changed');
                    return;
                }
                sessionTarget = captured;
            }

            const activeServerUrl = await DatabaseManager.getActiveServerUrl();
            const activeServerDisplayName = await DatabaseManager.getActiveServerDisplayName();

            if (sessionTarget && !(await isExpectedSessionTargetActive(serverUrl, sessionTarget))) {
                logDebug('SessionManager: aborting stale logout before unenrollServer because active account changed', serverUrl);
                await this.recordAbortedSessionWipe(serverUrl, auditEventId, 'session wipe aborted: active account changed');
                return;
            }

            // We do not unenroll with Wipe as we already removed all the data during terminateSession
            await IntuneManager.unenrollServer(serverUrl, false);

            if (sessionTarget && !(await isExpectedSessionTargetActive(serverUrl, sessionTarget))) {
                logDebug('SessionManager: aborting stale logout before terminateSession because active account changed', serverUrl);
                await this.recordAbortedSessionWipe(serverUrl, auditEventId, 'session wipe aborted: active account changed');
                return;
            }

            const result = await terminateSession(serverUrl, removeServer, sessionTarget);
            if (result.aborted) {
                logDebug('SessionManager: aborted stale logout during terminateSession because active account/session changed', serverUrl);
                await this.recordAbortedSessionWipe(serverUrl, auditEventId, 'session wipe aborted: active account changed');
                return;
            }
            const postTerminateEpoch = DatabaseManager.getServerLifecycleEpoch?.(serverUrl) ?? 0;

            await this.recordSessionWipeOutcome(serverUrl, auditEventId, result);
            if (sessionTarget && (await hasNewSessionStartedForServer(serverUrl, sessionTarget, postTerminateEpoch))) {
                logDebug('SessionManager: skipping post-wipe cleanup because a new session started on server', serverUrl);
                return;
            }
            SecurityManager.removeServer(serverUrl);
            EphemeralModeManager.removeServer(serverUrl);
            SessionAttributesManager.removeServer(serverUrl);

            if (activeServerUrl === serverUrl) {
                let displayName = '';
                let launchType: LaunchType = Launch.AddServer;
                if (!Object.keys(DatabaseManager.serverDatabases).length) {
                    EphemeralStore.setTheme(getDefaultThemeByAppearance());
                    launchType = Launch.Normal;

                    if (activeServerDisplayName) {
                        displayName = activeServerDisplayName;
                    }
                }

                // set the onboardingViewed value to false so the launch will show the onboarding screen after all servers were removed
                const servers = await getAllServers();
                if (sessionTarget && (await hasNewSessionStartedForServer(serverUrl, sessionTarget, postTerminateEpoch))) {
                    return;
                }
                if (!servers.length) {
                    await storeOnboardingViewedValue(false);
                }
                const launchRoute = await determineRouteFromLaunchProps({launchType, serverUrl, displayName});
                if (sessionTarget && (await hasNewSessionStartedForServer(serverUrl, sessionTarget, postTerminateEpoch))) {
                    return;
                }

                requestAnimationFrame(() => {
                    router.replace({pathname: launchRoute.route, params: propsToParams(launchRoute.params)});
                });
            }
        } finally {
            this.terminatingSessionUrl.delete(serverUrl);
            this.drainNextPendingTermination(serverUrl);
        }
    };

    // Runs for every logout; without an auditEventId (non-push triggers) only the opportunistic flush runs.
    private recordSessionWipeOutcome = async (
        serverUrl: string,
        auditEventId: string | undefined,
        result: Awaited<ReturnType<typeof terminateSession>>,
    ) => {
        try {
            if (auditEventId && result.error) {
                const reason = result.error.map(({operation}) => operation).join(', ');
                await attachAuditEventErrorReason(serverUrl, auditEventId, `terminateSession failed: ${reason}`);
            }
        } catch (error) {
            logError('SessionManager.recordSessionWipeOutcome', getFullErrorMessage(error));
        } finally {
            flushAuditQueue(serverUrl);
        }
    };

    private onSessionExpired = async (arg: SessionExpiredCallbackArg) => {
        const serverUrl = typeof arg === 'string' ? arg : arg.serverUrl;
        const expectedUserId = typeof arg === 'string' ? undefined : arg.expectedUserId;
        const expectedLifecycleEpoch = typeof arg === 'string' ? undefined : arg.expectedLifecycleEpoch;
        const expectedCredentialEpoch = typeof arg === 'string' ? undefined : arg.expectedCredentialEpoch;

        if (this.terminatingSessionUrl.has(serverUrl)) {
            if (expectedUserId) {
                this.enqueuePendingTermination(serverUrl, {kind: 'expired', arg});
            }
            return;
        }

        this.terminatingSessionUrl.add(serverUrl);

        try {
            let sessionTarget: ExpectedSessionTarget | undefined;
            if (expectedUserId) {
                const captured = await this.captureExpectedSessionTarget(
                    serverUrl,
                    expectedUserId,
                    expectedLifecycleEpoch,
                    expectedCredentialEpoch,
                );
                if (!captured) {
                    logDebug('SessionManager: skipping stale session expiration because active account/session changed or is unavailable', serverUrl);
                    return;
                }
                sessionTarget = captured;
            }

            // logout is not doing anything in this scenario, but we keep it
            // to keep the same flow as other logout scenarios.
            await logout(serverUrl, undefined, {skipServerLogout: true, skipEvents: true});

            if (sessionTarget && !(await isExpectedSessionTargetActive(serverUrl, sessionTarget))) {
                logDebug('SessionManager: aborting stale session expiration before terminateSession because active account changed', serverUrl);
                return;
            }

            const result = await terminateSession(serverUrl, false, sessionTarget);
            if (result.aborted) {
                logDebug('SessionManager: aborted stale session expiration during terminateSession because active account/session changed', serverUrl);
                return;
            }
            const postTerminateEpoch = DatabaseManager.getServerLifecycleEpoch?.(serverUrl) ?? 0;

            if (sessionTarget && (await hasNewSessionStartedForServer(serverUrl, sessionTarget, postTerminateEpoch))) {
                logDebug('SessionManager: skipping post-expiration cleanup because a new session started on server', serverUrl);
                return;
            }

            SecurityManager.removeServer(serverUrl);
            EphemeralModeManager.removeServer(serverUrl);
            SessionAttributesManager.removeServer(serverUrl);
            await IntuneManager.unenrollServer(serverUrl, true);

            if (sessionTarget && (await hasNewSessionStartedForServer(serverUrl, sessionTarget, postTerminateEpoch))) {
                return;
            }

            const activeServerUrl = await DatabaseManager.getActiveServerUrl();
            const serverDisplayName = await getServerDisplayName(serverUrl);

            const launchRoute = await determineRouteFromLaunchProps({launchType: Launch.Normal, serverUrl, displayName: serverDisplayName});
            if (sessionTarget && (await hasNewSessionStartedForServer(serverUrl, sessionTarget, postTerminateEpoch))) {
                return;
            }
            router.replace({pathname: launchRoute.route, params: propsToParams(launchRoute.params)});
            if (activeServerUrl) {
                addNewServer(EphemeralStore.getTheme(), serverUrl, serverDisplayName);
            } else {
                EphemeralStore.setTheme(getDefaultThemeByAppearance());
            }
        } finally {
            this.terminatingSessionUrl.delete(serverUrl);
            this.drainNextPendingTermination(serverUrl);
        }
    };
}

const SessionManager = new SessionManagerSingleton();
export default SessionManager;
