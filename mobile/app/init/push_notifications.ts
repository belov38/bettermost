// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import RNUtils from '@mattermost/rnutils/src';
import {defineMessages} from 'react-intl';
import {AppState, DeviceEventEmitter, Platform, type EmitterSubscription} from 'react-native';
import {
    Notification,
    NotificationAction,
    NotificationBackgroundFetchResult,
    NotificationCategory,
    type NotificationCompletion,
    Notifications,
    type NotificationTextInput,
    type Registered,
    type RegistrationError,
} from 'react-native-notifications';
import {requestNotifications} from 'react-native-permissions';

import {storeDeviceToken} from '@actions/app/global';
import {markChannelAsViewed} from '@actions/local/channel';
import {attachAuditEventErrorReason, enqueueAuditEvent} from '@actions/local/ephemeral_mode/audit_queue';
import {updateThread} from '@actions/local/thread';
import {setExtraSessionProps} from '@actions/remote/entry/common';
import {backgroundNotification, openNotification} from '@actions/remote/notifications';
import {isCallsStartedMessage} from '@calls/utils';
import {Device, Events, PushNotification, Screens} from '@constants';
import {EphemeralModeAuditEventKind} from '@constants/ephemeral_mode';
import DatabaseManager from '@database/manager';
import {DEFAULT_LOCALE, getLocalizedMessage} from '@i18n';
import {getServerCredentialEpoch, syncAndroidBackgroundEligibility} from '@init/credentials';
import EphemeralModeManager from '@managers/ephemeral_mode_manager';
import {getDeviceToken, getDeviceTokenStrict} from '@queries/app/global';
import {getServerDisplayName} from '@queries/app/servers';
import {getCurrentChannelId, getCurrentUserId, getExpiredSession} from '@queries/servers/system';
import {getIsCRTEnabled, getThreadById} from '@queries/servers/thread';
import EphemeralStore from '@store/ephemeral_store';
import InAppNotificationStore from '@store/in_app_notification_store';
import {NavigationStore} from '@store/navigation_store';
import {getFullErrorMessage} from '@utils/errors';
import {isBetaApp} from '@utils/general';
import {isMainActivity, isTablet} from '@utils/helpers';
import {logDebug, logError, logInfo, logWarning} from '@utils/log';
import {convertToNotificationData} from '@utils/notification';

import {
    clearAndroidDeferredPushSync,
    confirmAndroidPushTokenSynced,
    getLatestAndroidPushTokenSnapshot,
    hasPendingAndroidPushSync,
    isAndroidPushProviderAvailable,
    scheduleAndroidBackgroundTokenSync,
} from './android_push_provider';
import {
    type AndroidPushTokenEvent,
    formatDeviceToken,
    getActiveAndroidPushProvider,
    getLastRegisteredAndroidPushToken,
    hasPendingDeviceTokenSync,
    hasUnmigratedConfirmedServer,
    isSupportedAndroidPushPrefix,
    registerAndroidPushProvider,
    registerPendingTokenRegistrationRetrier,
    retryPendingDeviceTokenRegistration,
    seedLegacyServerDeviceTokens,
    subscribeToAndroidPushTokenUpdates,
    syncDeviceTokenWithServers,
} from './push_provider';

const messages = defineMessages({
    replyTitle: {
        id: 'mobile.push_notification_reply.title',
        defaultMessage: 'Reply',
    },
    replyButton: {
        id: 'mobile.push_notification_reply.button',
        defaultMessage: 'Send',
    },
    replyPlaceholder: {
        id: 'mobile.push_notification_reply.placeholder',
        defaultMessage: 'Write a reply...',
    },
});

type PendingTokenRegistration = {
    prefix: string;
    deviceToken: string;
    sequence?: number;
    version: number;
};

class PushNotificationsSingleton {
    configured = false;
    activeAndroidProvider?: string;
    lastRegisteredToken?: string;
    lastStoredAndroidGeneration = 0;
    localTokenWriteQueue: Promise<void> = Promise.resolve();
    registrationPromise?: Promise<void>;
    pendingSyncServers = new Set<string>();
    appStateSubscription?: {remove: () => void};
    subscriptions?: EmitterSubscription[];
    private registrationQueue: Promise<void> = Promise.resolve();
    private lastAndroidTokenSequence = 0;
    private latestRegistrationVersion = 0;
    private pendingRegistration: PendingTokenRegistration | null = null;

    init(register: boolean) {
        logDebug('PushNotifications: Initializing');
        this.subscriptions?.forEach((v) => v.remove());
        this.appStateSubscription?.remove();
        const subscriptions: EmitterSubscription[] = [
            Notifications.events().registerNotificationOpened(this.onNotificationOpened),
            Notifications.events().registerRemoteNotificationsRegistered(this.onRemoteNotificationsRegistered),
            Notifications.events().registerNotificationReceivedBackground(this.onNotificationReceivedBackground),
            Notifications.events().registerNotificationReceivedForeground(this.onNotificationReceivedForeground),
            Notifications.events().registerRemoteNotificationsRegistrationFailed(this.NotificationsRegistrationFailed),
            Notifications.events().registerRemoteNotificationsRegistrationDenied(this.onRemoteNotificationsRegistrationDenied),
        ];
        const androidProviderSub = subscribeToAndroidPushTokenUpdates(this.onAndroidProviderTokenRegistered);
        if (androidProviderSub) {
            subscriptions.push(androidProviderSub);
        }
        this.subscriptions = subscriptions;
        this.appStateSubscription = AppState.addEventListener('change', this.onAppStateChange);

        if (register) {
            this.registerIfNeeded();
        }
    }

    cleanup() {
        this.subscriptions?.forEach((v) => v.remove());
        this.subscriptions = [];
        this.appStateSubscription?.remove();
        this.appStateSubscription = undefined;
        this.lastAndroidTokenSequence = 0;
        this.latestRegistrationVersion = 0;
        this.pendingRegistration = null;
        registerPendingTokenRegistrationRetrier(null);
    }

    onAppStateChange = async (nextState: string) => {
        if (nextState !== 'active' || AppState.currentState !== 'active') {
            return;
        }
        await retryPendingDeviceTokenRegistration();
        if (AppState.currentState !== 'active') {
            return;
        }
        let syncedServerUrls: Set<string> | undefined;
        if (this.pendingSyncServers.size > 0 && this.lastRegisteredToken) {
            if (Platform.OS === 'android' && isAndroidPushProviderAvailable()) {
                await clearAndroidDeferredPushSync().catch(() => undefined);
                if (AppState.currentState !== 'active') {
                    return;
                }
            }
            const targets = Array.from(this.pendingSyncServers);
            syncedServerUrls = new Set(targets);
            await this.syncDeviceTokenToServers(this.lastRegisteredToken, targets, true);
            if (AppState.currentState !== 'active') {
                return;
            }
        }
        if (Platform.OS === 'android' && isAndroidPushProviderAvailable()) {
            const hasPending = await hasPendingAndroidPushSync().catch(() => false);
            if (!hasPending || AppState.currentState !== 'active') {
                return;
            }
            const token = this.lastRegisteredToken || await getDeviceToken();
            if (!token || AppState.currentState !== 'active') {
                return;
            }
            const allActiveServers = Object.keys(DatabaseManager.serverDatabases ?? {});
            const remainingServers = syncedServerUrls ? allActiveServers.filter((url) => !syncedServerUrls!.has(url)) : undefined;
            if (remainingServers && remainingServers.length === 0) {
                return;
            }
            await clearAndroidDeferredPushSync().catch(() => undefined);
            if (AppState.currentState !== 'active') {
                return;
            }
            await this.syncDeviceTokenToServers(token, remainingServers, true);
        }
    };

    private recordPendingRegistration = (
        prefix: string,
        deviceToken: string,
        version: number,
        sourceSequence?: number,
    ) => {
        if (version !== this.latestRegistrationVersion) {
            return;
        }
        const hasSequence = typeof sourceSequence === 'number' && sourceSequence > 0;
        if (hasSequence && sourceSequence < this.lastAndroidTokenSequence) {
            return;
        }
        this.pendingRegistration = {
            prefix,
            deviceToken,
            version,
            ...(hasSequence ? {sequence: sourceSequence} : {}),
        };
        registerPendingTokenRegistrationRetrier(() => this.retryPendingDeviceTokenRegistration());
    };

    private clearPendingRegistrationIfSatisfied = (version: number) => {
        if (!this.pendingRegistration) {
            return;
        }
        if (this.pendingRegistration.version <= version) {
            this.pendingRegistration = null;
            registerPendingTokenRegistrationRetrier(null);
        }
    };

    retryPendingDeviceTokenRegistration = async (): Promise<void> => {
        const pending = this.pendingRegistration;
        if (!pending) {
            return;
        }
        if (
            pending.version !== this.latestRegistrationVersion ||
            (typeof pending.sequence === 'number' && pending.sequence > 0 && pending.sequence < this.lastAndroidTokenSequence)
        ) {
            this.pendingRegistration = null;
            registerPendingTokenRegistrationRetrier(null);
            return;
        }
        await this.enqueueDeviceTokenRegistration(pending.prefix, pending.deviceToken, pending.sequence, undefined, pending);
    };

    async registerIfNeeded() {
        const isRegistered = await Notifications.isRegisteredForRemoteNotifications();
        if (!isRegistered) {
            await requestNotifications(['alert', 'sound', 'badge']);
        }

        if (Platform.OS === 'android' && isAndroidPushProviderAvailable()) {
            const run = (async () => {
                try {
                    if (!this.activeAndroidProvider) {
                        const persisted = await getActiveAndroidPushProvider();
                        if (persisted) {
                            this.activeAndroidProvider = persisted;
                        }
                    }
                    const registration = (await registerAndroidPushProvider()) || (await getLastRegisteredAndroidPushToken());
                    if (registration?.provider && registration?.deviceToken) {
                        this.activeAndroidProvider = registration.provider;
                        await this.registerDeviceToken(
                            registration.provider,
                            registration.deviceToken,
                            registration.sequence,
                            registration.generation,
                        );
                    } else {
                        logDebug('PushNotifications: No working Android push channel available');
                    }
                } catch (error) {
                    logWarning('PushNotifications.registerIfNeeded', getFullErrorMessage(error));
                }
            })();
            this.registrationPromise = run;
            try {
                await run;
            } finally {
                if (this.registrationPromise === run) {
                    this.registrationPromise = undefined;
                }
            }
            return;
        }

        Notifications.registerRemoteNotifications();

        // Never call Notifications.registerPushKit() — PushKit is owned by
        // @mattermost/calls-native; a second PKPushRegistry would break it.
    }

    createReplyCategory = () => {
        const replyTitle = getLocalizedMessage(DEFAULT_LOCALE, messages.replyTitle.id);
        const replyButton = getLocalizedMessage(DEFAULT_LOCALE, messages.replyButton.id);
        const replyPlaceholder = getLocalizedMessage(DEFAULT_LOCALE, messages.replyPlaceholder.id);
        const replyTextInput: NotificationTextInput = {buttonTitle: replyButton, placeholder: replyPlaceholder};
        const replyAction = new NotificationAction(PushNotification.REPLY_ACTION, 'background', replyTitle, true, replyTextInput);
        return new NotificationCategory(PushNotification.CATEGORY, [replyAction]);
    };

    getServerUrlFromNotification = async (notification: NotificationWithData) => {
        const {payload} = notification;

        let serverUrl = payload?.server_url;
        if (!serverUrl && payload?.server_id) {
            serverUrl = await DatabaseManager.getServerUrlFromIdentifier(payload.server_id);
        }

        return serverUrl;
    };

    handleClearNotification = async (notification: NotificationWithData) => {
        const {payload} = notification;
        const serverUrl = await this.getServerUrlFromNotification(notification);

        if (serverUrl && payload?.channel_id) {
            const database = DatabaseManager.serverDatabases[serverUrl]?.database;
            if (database) {
                const isCRTEnabled = await getIsCRTEnabled(database);
                if (isCRTEnabled && payload.root_id) {
                    const thread = await getThreadById(database, payload.root_id);
                    if (thread?.isFollowing) {
                        const data: Partial<ThreadWithViewedAt> = {
                            unread_mentions: 0,
                            unread_replies: 0,
                            last_viewed_at: Date.now(),
                        };
                        await updateThread(serverUrl, payload.root_id, data);
                    }
                } else {
                    await markChannelAsViewed(serverUrl, payload.channel_id);
                }
            }
        }
    };

    handleInAppNotification = async (serverUrl: string, notification: NotificationWithData) => {
        const {payload} = notification;

        // Do not show overlay if this is a call-started message (the call_notification will alert the user)
        if (isCallsStartedMessage(payload)) {
            return;
        }

        const database = DatabaseManager.serverDatabases[serverUrl]?.database;
        if (database) {
            const isTabletDevice = isTablet();
            const displayName = await getServerDisplayName(serverUrl);
            const channelId = await getCurrentChannelId(database);
            const isCRTEnabled = await getIsCRTEnabled(database);
            let serverName;
            if (Object.keys(DatabaseManager.serverDatabases).length > 1) {
                serverName = displayName;
            }

            const isThreadNotification = Boolean(payload?.root_id);

            const isSameChannelNotification = payload?.channel_id === channelId;
            const isSameThreadNotification = isThreadNotification && payload?.root_id === EphemeralStore.getCurrentThreadId();

            let isInChannelScreen = NavigationStore.getVisibleScreen() === Screens.CHANNEL;
            if (isTabletDevice) {
                isInChannelScreen = NavigationStore.getVisibleScreen() === Screens.CHANNEL_LIST;
            }
            const isInThreadScreen = NavigationStore.getVisibleScreen() === Screens.THREAD;

            // Conditions:
            // 1. If not in channel screen or thread screen, show the notification
            const condition1 = !isInChannelScreen && !isInThreadScreen;

            // 2. If is in channel screen,
            //      - Show notification of other channels
            //        or
            //      - Show notification if CRT is enabled and it's a thread notification (doesn't matter if it's the same channel)
            const condition2 = isInChannelScreen && (!isSameChannelNotification || (isCRTEnabled && isThreadNotification));

            // 3. If is in thread screen,
            //      - Show the notification if it doesn't belong to the thread
            const condition3 = isInThreadScreen && !isSameThreadNotification;

            if (condition1 || condition2 || condition3) {
                InAppNotificationStore.show(notification, serverUrl, serverName);
            }
        }
    };

    handleMessageNotification = async (notification: NotificationWithData) => {
        const {payload, foreground, userInteraction} = notification;
        const serverUrl = await this.getServerUrlFromNotification(notification);
        if (serverUrl) {
            if (foreground) {
                // Move this to a local action
                this.handleInAppNotification(serverUrl, notification);
            } else if (userInteraction && !payload?.userInfo?.local) {
                // Handle notification tapped
                openNotification(serverUrl, notification);
            } else {
                // Awaited so the caller can keep the app alive until the DB write
                // completes (see onNotificationReceivedBackground).
                await backgroundNotification(serverUrl, notification);
            }
        }
    };

    isSessionTargetStillActive = async (
        serverUrl: string,
        expectedUserId: string | undefined,
        startEpoch: number,
        expectedDatabase?: unknown,
        startCredentialEpoch?: number,
    ): Promise<boolean> => {
        if ((DatabaseManager.getServerLifecycleEpoch?.(serverUrl) ?? 0) !== startEpoch) {
            return false;
        }
        if (startCredentialEpoch !== undefined && (getServerCredentialEpoch?.(serverUrl) ?? 0) !== startCredentialEpoch) {
            return false;
        }
        if (!expectedUserId) {
            return true;
        }
        const database = DatabaseManager.serverDatabases[serverUrl]?.database;
        if (!database || (expectedDatabase && database !== expectedDatabase)) {
            return false;
        }
        try {
            // Fail closed for recipient-bound destructive wipes: empty '' (DB transition
            // or unavailable) must never match a verified recipient user ID.
            const currentUserId = await getCurrentUserId(database);
            if (!currentUserId || currentUserId !== expectedUserId) {
                return false;
            }
            if ((DatabaseManager.getServerLifecycleEpoch?.(serverUrl) ?? 0) !== startEpoch) {
                return false;
            }
            if (startCredentialEpoch !== undefined && (getServerCredentialEpoch?.(serverUrl) ?? 0) !== startCredentialEpoch) {
                return false;
            }
            return DatabaseManager.serverDatabases[serverUrl]?.database === database;
        } catch {
            return false;
        }
    };

    private isConfirmedLocalSessionExpiry = async (serverUrl: string, notification: NotificationWithData): Promise<boolean> => {
        const payload = notification.payload;
        if (!payload || payload.signature || payload.server_id) {
            return false;
        }
        const hasLocalMarker = Boolean(payload.userInfo?.local || payload.ack_id === serverUrl);
        if (!hasLocalMarker) {
            return false;
        }
        const database = DatabaseManager.serverDatabases[serverUrl]?.database;
        if (!database) {
            return false;
        }
        try {
            const expiredSession = await getExpiredSession(database);
            return Boolean(expiredSession?.id || expiredSession?.notificationId);
        } catch {
            return false;
        }
    };

    handleSessionNotification = async (notification: NotificationWithData) => {
        logInfo('Session expired notification');

        const serverUrl = await this.getServerUrlFromNotification(notification);

        if (serverUrl) {
            // Only trust the native-verified recipient user ID stamped after ECDSA
            // JWT verification — never read unauthenticated payload fields like sender_id.
            const expectedUserId = notification.payload?.verified_session_user_id;
            const startEpoch = DatabaseManager.getServerLifecycleEpoch?.(serverUrl) ?? 0;
            const startCredentialEpoch = expectedUserId ? (getServerCredentialEpoch?.(serverUrl) ?? 0) : undefined;
            const expectedDatabase = expectedUserId ? DatabaseManager.serverDatabases[serverUrl]?.database : undefined;

            if (notification.userInteraction) {
                if (expectedUserId) {
                    if (!(await this.isSessionTargetStillActive(serverUrl, expectedUserId, startEpoch, expectedDatabase, startCredentialEpoch))) {
                        logDebug('PushNotifications: skipping stale session expiry interaction after account/session change', serverUrl);
                        return;
                    }
                    DeviceEventEmitter.emit(Events.SESSION_EXPIRED, {
                        serverUrl,
                        expectedUserId,
                        expectedLifecycleEpoch: startEpoch,
                        expectedCredentialEpoch: startCredentialEpoch,
                    });
                    return;
                }

                if (Platform.OS === 'android') {
                    // On Android, an unverified remote or compatibility-only session interaction
                    // must never authorize destructive teardown; allow only a confirmed local
                    // scheduled session-expiry notification.
                    const confirmedLocal = await this.isConfirmedLocalSessionExpiry(serverUrl, notification);
                    if (!confirmedLocal) {
                        logDebug('PushNotifications: rejecting unverified Android session interaction without signed recipient or local expiry record', serverUrl);
                        return;
                    }
                }

                DeviceEventEmitter.emit(Events.SESSION_EXPIRED, serverUrl);
                return;
            }

            // On Android, silent destructive SERVER_LOGOUT requires an explicit
            // native-verified signed recipient user ID from the ECDSA wipe JWT;
            // ordinary signed pushes or compatibility-only events must never
            // authorize clearing credentials or deleting a local database.
            if (Platform.OS === 'android' && !expectedUserId) {
                logDebug('PushNotifications: rejecting Android silent session wipe without verified signed recipient user ID', serverUrl);
                return;
            }

            if (!(await this.isSessionTargetStillActive(serverUrl, expectedUserId, startEpoch, expectedDatabase, startCredentialEpoch))) {
                logDebug('PushNotifications: skipping stale session notification after account/session change', serverUrl);
                return;
            }

            const auditEventId = await this.enqueueSessionWipeAuditEvent(serverUrl, notification.payload?.signature);
            if (!(await this.isSessionTargetStillActive(serverUrl, expectedUserId, startEpoch, expectedDatabase, startCredentialEpoch))) {
                logDebug('PushNotifications: skipping stale SERVER_LOGOUT after account/session change', serverUrl);
                await this.markAbortedSessionWipeAuditEvent(serverUrl, auditEventId, 'session wipe aborted: active account changed');
                return;
            }
            DeviceEventEmitter.emit(Events.SERVER_LOGOUT, {
                serverUrl,
                auditEventId,
                ...(expectedUserId ? {
                    expectedUserId,
                    expectedLifecycleEpoch: startEpoch,
                    expectedCredentialEpoch: startCredentialEpoch,
                } : {}),
            });
        }
    };

    private markAbortedSessionWipeAuditEvent = async (serverUrl: string, auditEventId: string | undefined, reason: string) => {
        if (!auditEventId || typeof attachAuditEventErrorReason !== 'function') {
            return;
        }
        try {
            await attachAuditEventErrorReason(serverUrl, auditEventId, reason);
        } catch (error) {
            logWarning('markAbortedSessionWipeAuditEvent: failed to record abort reason', getFullErrorMessage(error));
        }
    };

    enqueueSessionWipeAuditEvent = async (serverUrl: string, signature?: string): Promise<string | undefined> => {
        if (!EphemeralModeManager.isEphemeralModeEnabled(serverUrl)) {
            logDebug('enqueueSessionWipeAuditEvent: ephemeral mode not enabled for', serverUrl);
            return undefined;
        }

        if (!signature) {
            logDebug('enqueueSessionWipeAuditEvent: no signature for', serverUrl);
            return undefined;
        }

        try {
            return await enqueueAuditEvent(serverUrl, {
                kind: EphemeralModeAuditEventKind.SessionWipe,
                signature,
                occurredAt: Date.now(),
            });
        } catch (error) {
            logError('enqueueSessionWipeAuditEvent', getFullErrorMessage(error));
            return undefined;
        }
    };

    processNotification = async (notification: NotificationWithData) => {
        const {payload} = notification;

        if (payload) {
            switch (payload.type) {
                case PushNotification.NOTIFICATION_TYPE.CLEAR:
                    await this.handleClearNotification(notification);
                    break;
                case PushNotification.NOTIFICATION_TYPE.MESSAGE:
                    await this.handleMessageNotification(notification);
                    break;
                case PushNotification.NOTIFICATION_TYPE.SESSION:
                    await this.handleSessionNotification(notification);
                    break;
            }
        }
    };

    localNotification = (notification: Notification) => {
        Notifications.postLocalNotification(notification);
    };

    // This triggers when a notification is tapped and the app was in the background (iOS)
    onNotificationOpened = (incoming: Notification, completion: () => void) => {
        const notification = convertToNotificationData(incoming, false);
        notification.userInteraction = true;

        this.processNotification(notification);
        completion();
    };

    // This triggers when the app was in the background (iOS)
    onNotificationReceivedBackground = async (incoming: Notification, completion: (response: NotificationBackgroundFetchResult) => void) => {
        if (incoming.payload.verified === 'false') {
            logDebug('not handling background notification because it was not verified, ackId=', incoming.payload.ackId);

            // Always finish the iOS background completion handler, or the OS
            // keeps the app awake until it times out and then terminates it.
            completion(NotificationBackgroundFetchResult.NO_DATA);
            return;
        }
        const notification = convertToNotificationData(incoming, false);

        // Wait until the notification is fully processed (including its DB
        // read/write) before signaling completion. iOS keeps the app alive
        // until the fetch completion handler is called; calling it early lets
        // the OS re-suspend the app while a WatermelonDB statement still holds
        // the shared App Group SQLite lock, which triggers a RUNNINGBOARD
        // 0xdead10cc termination. completion() must run on every path,
        // including failures, for the same reason.
        try {
            await this.processNotification(notification);
            completion(NotificationBackgroundFetchResult.NEW_DATA);
        } catch (error) {
            logWarning('onNotificationReceivedBackground', error);
            completion(NotificationBackgroundFetchResult.FAILED);
        }
    };

    // This triggers when the app was in the foreground (Android and iOS)
    // Also triggers when the app was in the background (Android)
    onNotificationReceivedForeground = (incoming: Notification, completion: (response: NotificationCompletion) => void) => {
        if (incoming.payload.verified === 'false') {
            logDebug('not handling foreground notification because it was not verified, ackId=', incoming.payload.ackId);
            return;
        }
        const notification = convertToNotificationData(incoming, false);
        if (AppState.currentState !== 'inactive') {
            notification.foreground = AppState.currentState === 'active' && isMainActivity();

            this.processNotification(notification);
        }

        // Always play a sound, except when this is a foreground notification about a call
        const sound = !(notification.foreground && isCallsStartedMessage(notification.payload));
        completion({alert: false, sound, badge: true});
    };

    syncDeviceTokenToServers = async (token: string, targetServerUrls?: string[], foregroundOnly = false) => {
        const activeServerUrls = Object.keys(DatabaseManager.serverDatabases ?? {});
        for (const pendingUrl of Array.from(this.pendingSyncServers)) {
            if (!activeServerUrls.includes(pendingUrl)) {
                this.pendingSyncServers.delete(pendingUrl);
            }
        }

        const serverUrls = targetServerUrls ? targetServerUrls.filter((url) => activeServerUrls.includes(url)) : activeServerUrls;
        if (!serverUrls.length) {
            if (this.pendingSyncServers.size === 0 && activeServerUrls.length === 0 && Platform.OS === 'android' && isAndroidPushProviderAvailable()) {
                await confirmAndroidPushTokenSynced(token).catch((error) => {
                    logDebug('PushNotifications.confirmAndroidPushTokenSynced', getFullErrorMessage(error));
                });
            }
            return;
        }

        const useAndroidProvider = Platform.OS === 'android' && isAndroidPushProviderAvailable();
        let needsBackgroundRetry = false;

        await Promise.all(serverUrls.map(async (serverUrl) => {
            let requiresClientSync = false;
            try {
                if (useAndroidProvider) {
                    requiresClientSync = await syncAndroidBackgroundEligibility(serverUrl).catch(() => true);
                }
                const serverForegroundOnly = foregroundOnly || (useAndroidProvider && (requiresClientSync || !serverUrl.trim().toLowerCase().startsWith('https://')));
                if (serverForegroundOnly && AppState.currentState !== 'active') {
                    this.pendingSyncServers.add(serverUrl);
                    return;
                }
                const res = serverForegroundOnly ? await setExtraSessionProps(serverUrl, undefined, true) : await setExtraSessionProps(serverUrl);
                if (res && 'error' in res && res.error) {
                    this.pendingSyncServers.add(serverUrl);
                    const statusCode = (res.error as {status_code?: number}).status_code;
                    if (!(serverForegroundOnly && statusCode === 499) && !requiresClientSync && serverUrl.trim().toLowerCase().startsWith('https://')) {
                        needsBackgroundRetry = true;
                    }
                } else {
                    this.pendingSyncServers.delete(serverUrl);
                }
            } catch (error) {
                this.pendingSyncServers.add(serverUrl);
                if (!requiresClientSync && serverUrl.trim().toLowerCase().startsWith('https://')) {
                    needsBackgroundRetry = true;
                }
                logDebug('PushNotifications.syncDeviceTokenToServers', getFullErrorMessage(error));
            }
        }));

        if (useAndroidProvider) {
            if (this.pendingSyncServers.size === 0) {
                await confirmAndroidPushTokenSynced(token).catch((error) => {
                    logDebug('PushNotifications.confirmAndroidPushTokenSynced', getFullErrorMessage(error));
                });
            } else if (needsBackgroundRetry) {
                await scheduleAndroidBackgroundTokenSync().catch((error) => {
                    logDebug('PushNotifications.scheduleAndroidBackgroundTokenSync', getFullErrorMessage(error));
                });
            }
        }
    };

    onRemoteNotificationsRegistered = async (event: Registered) => {
        const {deviceToken} = event;
        if (!deviceToken) {
            logDebug('PushNotifications: ignoring empty device token registration');
            return null;
        }

        if (Platform.OS === 'android' && isAndroidPushProviderAvailable()) {
            if (this.registrationPromise) {
                await this.registrationPromise;
            }

            let activeProvider = this.activeAndroidProvider;
            if (!activeProvider) {
                try {
                    activeProvider = (await getActiveAndroidPushProvider()) ?? undefined;
                    if (activeProvider) {
                        this.activeAndroidProvider = activeProvider;
                    }
                } catch (error) {
                    logDebug('PushNotifications.onRemoteNotificationsRegistered: failed to read active Android provider', getFullErrorMessage(error));
                    return null;
                }
            }

            if (activeProvider !== Device.PUSH_NOTIFY_ANDROID_REACT_NATIVE) {
                logDebug('PushNotifications: ignoring FCM token while active Android provider is', activeProvider ?? 'unresolved');
                return null;
            }
        }

        let prefix: string;
        if (Platform.OS === 'ios') {
            prefix = Device.PUSH_NOTIFY_APPLE_REACT_NATIVE;
            if (isBetaApp) {
                prefix = `${prefix}beta`;
            }
        } else {
            const activeProvider = this.activeAndroidProvider || (await getActiveAndroidPushProvider());
            if (activeProvider && activeProvider !== Device.PUSH_NOTIFY_ANDROID_REACT_NATIVE) {
                logDebug('PushNotifications: ignoring FCM token while alternative provider is active', activeProvider);
                return null;
            }
            prefix = Device.PUSH_NOTIFY_ANDROID_REACT_NATIVE;
            this.activeAndroidProvider = prefix;
        }

        await this.registerDeviceToken(prefix, deviceToken);
        return null;
    };

    onAndroidProviderTokenRegistered = async (event: AndroidPushTokenEvent) => {
        if (!event?.deviceToken || !event.provider || !isSupportedAndroidPushPrefix(event.provider)) {
            logDebug('PushNotifications: ignoring invalid Android provider token event');
            return;
        }

        const activeProvider = await getActiveAndroidPushProvider();
        if (activeProvider && activeProvider !== event.provider) {
            logDebug('PushNotifications: ignoring token from inactive provider', event.provider, 'active:', activeProvider);
            return;
        }

        this.activeAndroidProvider = event.provider;
        await this.registerDeviceToken(event.provider, event.deviceToken, event.sequence, event.generation);
    };

    registerDeviceToken = (
        prefix: string,
        deviceToken: string,
        sourceSequence?: number,
        generation?: number,
    ): Promise<void> => {
        const hasSequence = typeof sourceSequence === 'number' && sourceSequence > 0;
        if (hasSequence) {
            if (sourceSequence < this.lastAndroidTokenSequence) {
                logDebug('PushNotifications: ignoring stale Android token sequence', sourceSequence, 'latest:', this.lastAndroidTokenSequence);
                return Promise.resolve();
            }

            // Keep latest-seen native sequence monotonic across temporary local failures
            // so delayed lower-sequence events (e.g. seq1 after failed seq2) can never slip in.
            this.lastAndroidTokenSequence = sourceSequence;
        }

        return this.enqueueDeviceTokenRegistration(prefix, deviceToken, sourceSequence, generation);
    };

    private enqueueDeviceTokenRegistration = (
        prefix: string,
        deviceToken: string,
        sourceSequence?: number,
        generation?: number,
        retryTarget?: PendingTokenRegistration,
    ): Promise<void> => {
        const hasSequence = typeof sourceSequence === 'number' && sourceSequence > 0;
        const registrationVersion = retryTarget ? retryTarget.version : ++this.latestRegistrationVersion;
        let committed = false;

        const isSuperseded = () => {
            if (registrationVersion !== this.latestRegistrationVersion) {
                return true;
            }
            if (hasSequence && sourceSequence < this.lastAndroidTokenSequence) {
                return true;
            }
            if (retryTarget && !committed && this.pendingRegistration !== retryTarget) {
                return true;
            }
            return false;
        };

        const task = this.registrationQueue.then(async () => {
            if (isSuperseded()) {
                logDebug('PushNotifications: skipping superseded device token registration', registrationVersion, 'latest:', this.latestRegistrationVersion);
                return;
            }

            const token = formatDeviceToken(prefix, deviceToken);
            const isFirstRegistration = !this.configured;
            const useAndroidProvider = Platform.OS === 'android' && isAndroidPushProviderAvailable();
            const rollbackOnFailure = () => {
                if (isFirstRegistration) {
                    this.configured = false;
                }
                this.recordPendingRegistration(prefix, deviceToken, registrationVersion, sourceSequence);
            };

            if (useAndroidProvider) {
                const latest = await getLatestAndroidPushTokenSnapshot().catch(() => null);
                if (latest) {
                    const staleGeneration = generation !== undefined && latest.generation > generation;
                    const staleToken = latest.prefixedToken !== token;
                    if (staleGeneration || staleToken) {
                        logDebug('PushNotifications: skipping stale native generation local token write');
                        return;
                    }
                } else if (generation !== undefined && generation < this.lastStoredAndroidGeneration) {
                    logDebug('PushNotifications: skipping older generation local token write');
                    return;
                }
            }

            let previousToken = '';
            try {
                // Distinguish a genuinely absent deviceToken row ('') from an
                // app-DB lookup failure (throws) so a transient read error can
                // never skip legacy seeding and overwrite a live previous token.
                previousToken = await getDeviceTokenStrict();
            } catch (error) {
                logWarning('PushNotifications: aborting token replacement because reading previous device token failed', getFullErrorMessage(error));
                rollbackOnFailure();
                return;
            }

            if (isSuperseded()) {
                return;
            }

            const tokenChanged = previousToken !== token;
            if (tokenChanged && previousToken) {
                // Seed pre-existing servers durably BEFORE overwriting global
                // deviceToken so offline/unconnected servers continue verifying
                // signed pushes on their old token/channel after restart.
                const seeded = await seedLegacyServerDeviceTokens(previousToken);
                if (!seeded) {
                    logWarning('PushNotifications: aborting token replacement because legacy server seeding did not persist');
                    rollbackOnFailure();
                    return;
                }
            }

            if (isSuperseded()) {
                return;
            }

            if (isFirstRegistration || tokenChanged) {
                try {
                    const storeResult = await storeDeviceToken(token);
                    if (storeResult && typeof storeResult === 'object' && 'error' in storeResult && storeResult.error) {
                        logWarning('PushNotifications: aborting server token sync because local device token commit failed', getFullErrorMessage(storeResult.error));
                        rollbackOnFailure();
                        return;
                    }
                } catch (error) {
                    logWarning('PushNotifications: aborting server token sync because local device token commit threw', getFullErrorMessage(error));
                    rollbackOnFailure();
                    return;
                }

                if (useAndroidProvider) {
                    const latestAfter = await getLatestAndroidPushTokenSnapshot().catch(() => null);
                    if (latestAfter && ((generation !== undefined && latestAfter.generation > generation) || latestAfter.prefixedToken !== token)) {
                        logDebug('PushNotifications: superseded during storeDeviceToken; preserving newer state');
                        return;
                    }
                    const committedGen = generation ?? latestAfter?.generation ?? this.lastStoredAndroidGeneration;
                    if (committedGen > this.lastStoredAndroidGeneration) {
                        this.lastStoredAndroidGeneration = committedGen;
                    }
                }

                const redactedDeviceId = deviceToken.substring(0, 16);
                logDebug('Notification token registered', `${prefix}-v2:${redactedDeviceId}...`);
            }

            committed = true;
            this.lastRegisteredToken = token;
            this.clearPendingRegistrationIfSatisfied(registrationVersion);

            if (isFirstRegistration) {
                this.configured = true;
                this.requestNotificationReplyPermissions();
            }

            if (isSuperseded()) {
                return;
            }

            const nativeHasPending = useAndroidProvider ? await hasPendingAndroidPushSync().catch(() => false) : false;
            if (tokenChanged || hasPendingDeviceTokenSync() || nativeHasPending || (await hasUnmigratedConfirmedServer(token))) {
                await syncDeviceTokenWithServers(token);
                if (useAndroidProvider && !hasPendingDeviceTokenSync()) {
                    await confirmAndroidPushTokenSynced(token).catch((error) => {
                        logDebug('PushNotifications.confirmAndroidPushTokenSynced', getFullErrorMessage(error));
                    });
                }
            }
        });

        // Keep queue alive even if a single registration attempt throws.
        this.registrationQueue = task.catch(() => undefined);
        return task;
    };

    onRemoteNotificationsRegistrationDenied = () => {
        logDebug('Notification registration denied');
    };

    NotificationsRegistrationFailed = (event: RegistrationError) => {
        logDebug('Notification registration failed', event);
    };

    removeChannelNotifications = async (serverUrl: string, channelId: string) => {
        RNUtils.removeChannelNotifications(serverUrl, channelId);
    };

    removeServerNotifications = (serverUrl: string) => {
        RNUtils.removeServerNotifications(serverUrl);
    };

    removeThreadNotifications = async (serverUrl: string, threadId: string) => {
        RNUtils.removeThreadNotifications(serverUrl, threadId);
    };

    requestNotificationReplyPermissions = () => {
        if (Platform.OS === 'ios') {
            const replyCategory = this.createReplyCategory();
            Notifications.setCategories([replyCategory]);
        }
    };

    scheduleNotification = (notification: Notification) => {
        if (notification.fireDate) {
            if (Platform.OS === 'ios') {
                notification.fireDate = new Date(notification.fireDate).toISOString();
            }

            return Notifications.postLocalNotification(notification);
        }

        return 0;
    };

    cancelScheduleNotification = (notificationId: number) => {
        Notifications.cancelLocalNotification(notificationId);
    };
}

const PushNotifications = new PushNotificationsSingleton();
export default PushNotifications;
