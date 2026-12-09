// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {AppState, DeviceEventEmitter, Platform} from 'react-native';

import {storeDeviceToken} from '@actions/app/global';
import {markChannelAsViewed} from '@actions/local/channel';
import {enqueueAuditEvent} from '@actions/local/ephemeral_mode/audit_queue';
import {updateThread} from '@actions/local/thread';
import {setExtraSessionProps} from '@actions/remote/entry/common';
import {openNotification} from '@actions/remote/notifications';
import {Device, Events, PushNotification, Screens} from '@constants';
import {EphemeralModeAuditEventKind} from '@constants/ephemeral_mode';
import DatabaseManager from '@database/manager';
import {syncAndroidBackgroundEligibility} from '@init/credentials';
import EphemeralModeManager from '@managers/ephemeral_mode_manager';
import {getDeviceToken} from '@queries/app/global';
import {getCurrentChannelId} from '@queries/servers/system';
import {getIsCRTEnabled, getThreadById} from '@queries/servers/thread';
import EphemeralStore from '@store/ephemeral_store';
import InAppNotificationStore from '@store/in_app_notification_store';
import {NavigationStore} from '@store/navigation_store';
import {isMainActivity} from '@utils/helpers';

import {
    clearAndroidDeferredPushSync,
    confirmAndroidPushTokenSynced,
    getActiveAndroidPushProvider,
    getLatestAndroidPushTokenSnapshot,
    hasPendingAndroidPushSync,
    isAndroidPushProviderAvailable,
    registerAndroidPushChannel,
    scheduleAndroidBackgroundTokenSync,
    subscribeAndroidPushTokenUpdates,
} from './android_push_provider';
import PushNotifications from './push_notifications';

import type ThreadModel from '@typings/database/models/servers/thread';

const subscription = {remove: jest.fn()};
const events = {
    registerNotificationOpened: jest.fn(() => subscription),
    registerRemoteNotificationsRegistered: jest.fn(() => subscription),
    registerNotificationReceivedBackground: jest.fn(() => subscription),
    registerNotificationReceivedForeground: jest.fn(() => subscription),
    registerRemoteNotificationsRegistrationFailed: jest.fn(() => subscription),
    registerRemoteNotificationsRegistrationDenied: jest.fn(() => subscription),
} as any;

const mockNotifications = {
    events: () => events,
    isRegisteredForRemoteNotifications: jest.fn(),
    registerRemoteNotifications: jest.fn(),
    setCategories: jest.fn(),
    postLocalNotification: jest.fn(),
    cancelLocalNotification: jest.fn(),
};

const NotificationBackgroundFetchResult = {
    NEW_DATA: 'new-data',
    NO_DATA: 'no-data',
    FAILED: 'failed',
};

class mockNotificationAction {
}

class mockNotificationCategory {
}

jest.mock('react-native-notifications', () => ({
    Notifications: mockNotifications,
    NotificationAction: mockNotificationAction,
    NotificationCategory: mockNotificationCategory,
    NotificationBackgroundFetchResult,
}));

jest.mock('@actions/app/global');
jest.mock('@actions/local/channel');
jest.mock('@actions/local/thread');
jest.mock('@actions/remote/entry/common', () => ({
    setExtraSessionProps: jest.fn().mockResolvedValue({}),
}));
jest.mock('@actions/remote/notifications');
jest.mock('./android_push_provider', () => ({
    clearAndroidDeferredPushSync: jest.fn().mockResolvedValue(true),
    confirmAndroidPushTokenSynced: jest.fn().mockResolvedValue(false),
    getActiveAndroidPushProvider: jest.fn().mockResolvedValue(null),
    getLatestAndroidPushTokenSnapshot: jest.fn().mockResolvedValue(null),
    hasPendingAndroidPushSync: jest.fn().mockResolvedValue(false),
    isAndroidPushProviderAvailable: jest.fn(() => false),
    registerAndroidPushChannel: jest.fn(),
    scheduleAndroidBackgroundTokenSync: jest.fn().mockResolvedValue(true),
    setAndroidServerRequiresClientSync: jest.fn().mockResolvedValue(true),
    subscribeAndroidPushTokenUpdates: jest.fn(),
}));
jest.mock('@init/credentials', () => ({
    syncAndroidBackgroundEligibility: jest.fn().mockResolvedValue(false),
}));
jest.mock('@queries/app/global', () => ({
    getDeviceToken: jest.fn().mockResolvedValue(''),
}));
jest.mock('@utils/general', () => ({
    ...jest.requireActual('@utils/general'),
    isBetaApp: jest.fn(),
}));
jest.mock('@utils/helpers', () => ({
    ...jest.requireActual('@utils/helpers'),
    isMainActivity: jest.fn(),
}));
jest.mock('@store/navigation_store', () => ({
    NavigationStore: {
        getVisibleScreen: jest.fn(),
    },
}));
jest.mock('@store/in_app_notification_store');

jest.mocked(NavigationStore.getVisibleScreen).mockReturnValue(Screens.CHANNEL);

jest.mock('@queries/servers/system', () => ({
    getCurrentChannelId: jest.fn(),
}));
jest.mock('@queries/servers/thread', () => ({
    getIsCRTEnabled: jest.fn(),
    getThreadById: jest.fn(),
}));
jest.mock('@managers/ephemeral_mode_manager', () => ({
    __esModule: true,
    default: {isEphemeralModeEnabled: jest.fn()},
}));
jest.mock('@actions/local/ephemeral_mode/audit_queue', () => ({
    enqueueAuditEvent: jest.fn(),
}));
describe('PushNotifications', () => {
    let pushNotifications: typeof PushNotifications;

    beforeEach(() => {
        jest.clearAllMocks();
        jest.mocked(isAndroidPushProviderAvailable).mockReturnValue(false);
        jest.mocked(getActiveAndroidPushProvider).mockResolvedValue(null);
        jest.mocked(getLatestAndroidPushTokenSnapshot).mockResolvedValue(null);
        jest.mocked(confirmAndroidPushTokenSynced).mockResolvedValue(false);
        jest.mocked(clearAndroidDeferredPushSync).mockResolvedValue(true);
        jest.mocked(hasPendingAndroidPushSync).mockResolvedValue(false);
        jest.mocked(scheduleAndroidBackgroundTokenSync).mockResolvedValue(true);
        jest.mocked(syncAndroidBackgroundEligibility).mockResolvedValue(false);
        jest.mocked(getDeviceToken).mockResolvedValue('');
        pushNotifications = require('./push_notifications').default;
        pushNotifications.pendingSyncServers.clear();
        pushNotifications.lastStoredAndroidGeneration = 0;
    });

    describe('init', () => {
        it('should register event listeners', () => {
            pushNotifications.init(false);

            expect(events.registerNotificationOpened).toHaveBeenCalled();
            expect(events.registerRemoteNotificationsRegistered).toHaveBeenCalled();
            expect(events.registerNotificationReceivedBackground).toHaveBeenCalled();
            expect(events.registerNotificationReceivedForeground).toHaveBeenCalled();
            expect(events.registerRemoteNotificationsRegistrationFailed).toHaveBeenCalled();
            expect(events.registerRemoteNotificationsRegistrationDenied).toHaveBeenCalled();
        });

        it('should register for notifications when register is true', (done) => {
            pushNotifications.init(true);

            setTimeout(() => {
                expect(mockNotifications.registerRemoteNotifications).toHaveBeenCalled();
                done();
            }, 0);
        });
    });

    describe('onRemoteNotificationsRegistered', () => {
        it('should store device token with correct prefix for iOS', async () => {
            Platform.OS = 'ios';
            const deviceToken = 'test-token';

            await pushNotifications.onRemoteNotificationsRegistered({deviceToken});

            expect(storeDeviceToken).toHaveBeenCalledWith(
                `apple_rnbeta-v2:${deviceToken}`,
            );
        });

        it('should store device token with correct prefix for Android', async () => {
            pushNotifications.configured = false;
            pushNotifications.activeAndroidProvider = undefined;
            pushNotifications.lastRegisteredToken = undefined;
            Platform.OS = 'android';
            const deviceToken = 'test-token';

            await pushNotifications.onRemoteNotificationsRegistered({deviceToken});

            expect(storeDeviceToken).toHaveBeenCalledWith(
                `${Device.PUSH_NOTIFY_ANDROID_REACT_NATIVE}-v2:${deviceToken}`,
            );
        });

        it('should register RuStore channel via AndroidPushProvider without calling FCM registerRemoteNotifications', async () => {
            pushNotifications.configured = false;
            pushNotifications.activeAndroidProvider = undefined;
            pushNotifications.lastRegisteredToken = undefined;
            Platform.OS = 'android';
            DatabaseManager.serverDatabases = {'https://server-a.example': {database: {}}} as any;

            jest.mocked(isAndroidPushProviderAvailable).mockReturnValue(true);
            jest.mocked(registerAndroidPushChannel).mockResolvedValue({
                provider: Device.PUSH_NOTIFY_RUSTORE_REACT_NATIVE,
                deviceToken: 'rustore-token-1',
            });

            await pushNotifications.registerIfNeeded();

            expect(mockNotifications.registerRemoteNotifications).not.toHaveBeenCalled();
            expect(storeDeviceToken).toHaveBeenCalledWith(
                `${Device.PUSH_NOTIFY_RUSTORE_REACT_NATIVE}-v2:rustore-token-1`,
            );
            expect(setExtraSessionProps).toHaveBeenCalledWith('https://server-a.example');
            DatabaseManager.serverDatabases = {} as any;
        });

        it('should update stored token and sync connected servers on RuStore token rotation and provider switch', async () => {
            pushNotifications.configured = false;
            pushNotifications.activeAndroidProvider = undefined;
            pushNotifications.lastRegisteredToken = undefined;
            Platform.OS = 'android';
            DatabaseManager.serverDatabases = {
                'https://server-a.example': {database: {}},
                'https://server-b.example': {database: {}},
            } as any;

            // Initial FCM registration
            await pushNotifications.onRemoteNotificationsRegistered({deviceToken: 'fcm-token-1'});
            expect(storeDeviceToken).toHaveBeenLastCalledWith('android_rn-v2:fcm-token-1');
            expect(setExtraSessionProps).toHaveBeenCalledTimes(2);

            // Switch to RuStore provider
            await pushNotifications.onAndroidPushTokenUpdated({
                provider: Device.PUSH_NOTIFY_RUSTORE_REACT_NATIVE,
                deviceToken: 'rustore-token-1',
            });
            expect(storeDeviceToken).toHaveBeenLastCalledWith('rustore_rn-v2:rustore-token-1');
            expect(setExtraSessionProps).toHaveBeenCalledTimes(4);

            // Duplicate RuStore token is ignored
            await pushNotifications.onAndroidPushTokenUpdated({
                provider: Device.PUSH_NOTIFY_RUSTORE_REACT_NATIVE,
                deviceToken: 'rustore-token-1',
            });
            expect(storeDeviceToken).toHaveBeenCalledTimes(2);
            expect(setExtraSessionProps).toHaveBeenCalledTimes(4);

            // RuStore token rotation updates storage and re-syncs all servers
            await pushNotifications.onAndroidPushTokenUpdated({
                provider: Device.PUSH_NOTIFY_RUSTORE_REACT_NATIVE,
                deviceToken: 'rustore-token-2',
            });
            expect(storeDeviceToken).toHaveBeenLastCalledWith('rustore_rn-v2:rustore-token-2');
            expect(setExtraSessionProps).toHaveBeenCalledTimes(6);

            // Stray FCM token event while RuStore is active must be ignored
            await pushNotifications.onRemoteNotificationsRegistered({deviceToken: 'fcm-stray-token'});
            expect(storeDeviceToken).toHaveBeenCalledTimes(3);
            expect(setExtraSessionProps).toHaveBeenCalledTimes(6);

            // Explicit switch back to FCM via AndroidPushProvider updates storage and syncs
            await pushNotifications.onAndroidPushTokenUpdated({
                provider: Device.PUSH_NOTIFY_ANDROID_REACT_NATIVE,
                deviceToken: 'fcm-token-2',
            });
            expect(storeDeviceToken).toHaveBeenLastCalledWith('android_rn-v2:fcm-token-2');
            expect(setExtraSessionProps).toHaveBeenCalledTimes(8);

            DatabaseManager.serverDatabases = {} as any;
        });

        it('should subscribe to AndroidPushProvider token updates on init and remove on cleanup', () => {
            const androidSub = {remove: jest.fn()};
            jest.mocked(subscribeAndroidPushTokenUpdates).mockReturnValueOnce(androidSub as any);

            pushNotifications.init(false);
            expect(subscribeAndroidPushTokenUpdates).toHaveBeenCalledWith(pushNotifications.onAndroidPushTokenUpdated);

            pushNotifications.cleanup();
            expect(androidSub.remove).toHaveBeenCalledTimes(1);
        });

        it('should not let a cold-start legacy FCM event overwrite RuStore while channel selection is in flight', async () => {
            pushNotifications.configured = false;
            pushNotifications.activeAndroidProvider = undefined;
            pushNotifications.lastRegisteredToken = undefined;
            pushNotifications.registrationPromise = undefined;
            Platform.OS = 'android';

            jest.mocked(isAndroidPushProviderAvailable).mockReturnValue(true);
            jest.mocked(getActiveAndroidPushProvider).mockResolvedValue(null);

            let resolveChannel!: (value: {provider: string; deviceToken: string}) => void;
            jest.mocked(registerAndroidPushChannel).mockReturnValue(new Promise((resolve) => {
                resolveChannel = resolve;
            }));

            const registerRun = pushNotifications.registerIfNeeded();
            await Promise.resolve();

            // Legacy FCM fires before RuStore channel selection completes
            const fcmRace = pushNotifications.onRemoteNotificationsRegistered({deviceToken: 'legacy-fcm-race'});

            resolveChannel({
                provider: Device.PUSH_NOTIFY_RUSTORE_REACT_NATIVE,
                deviceToken: 'rustore-token-selected',
            });
            await Promise.all([registerRun, fcmRace]);

            expect(storeDeviceToken).toHaveBeenCalledTimes(1);
            expect(storeDeviceToken).toHaveBeenCalledWith('rustore_rn-v2:rustore-token-selected');
        });

        it('should keep persisted RuStore provider protected from legacy FCM if channel registration fails', async () => {
            pushNotifications.configured = false;
            pushNotifications.activeAndroidProvider = undefined;
            pushNotifications.lastRegisteredToken = undefined;
            pushNotifications.registrationPromise = undefined;
            Platform.OS = 'android';

            jest.mocked(isAndroidPushProviderAvailable).mockReturnValue(true);
            jest.mocked(getActiveAndroidPushProvider).mockResolvedValue(Device.PUSH_NOTIFY_RUSTORE_REACT_NATIVE);
            jest.mocked(registerAndroidPushChannel).mockRejectedValue(new Error('timeout'));

            await pushNotifications.registerIfNeeded();
            await pushNotifications.onRemoteNotificationsRegistered({deviceToken: 'legacy-fcm-after-timeout'});

            expect(storeDeviceToken).not.toHaveBeenCalled();
        });

        it('should accept FCM token rotation when native persisted provider is android_rn', async () => {
            pushNotifications.configured = false;
            pushNotifications.activeAndroidProvider = undefined;
            pushNotifications.lastRegisteredToken = undefined;
            pushNotifications.registrationPromise = undefined;
            Platform.OS = 'android';

            jest.mocked(isAndroidPushProviderAvailable).mockReturnValue(true);
            jest.mocked(getActiveAndroidPushProvider).mockResolvedValue(Device.PUSH_NOTIFY_ANDROID_REACT_NATIVE);

            await pushNotifications.onRemoteNotificationsRegistered({deviceToken: 'fcm-rotated-token'});

            expect(storeDeviceToken).toHaveBeenCalledWith('android_rn-v2:fcm-rotated-token');
        });

        it('should not mark token configured or suppress retry when storeDeviceToken returns an error', async () => {
            pushNotifications.configured = false;
            pushNotifications.activeAndroidProvider = undefined;
            pushNotifications.lastRegisteredToken = undefined;
            Platform.OS = 'android';

            jest.mocked(storeDeviceToken).mockResolvedValueOnce({error: new Error('db write failed')});
            await pushNotifications.onAndroidPushTokenUpdated({
                provider: Device.PUSH_NOTIFY_RUSTORE_REACT_NATIVE,
                deviceToken: 'rustore-retry-tok',
            });

            expect(pushNotifications.configured).toBe(false);
            expect(pushNotifications.lastRegisteredToken).toBeUndefined();

            jest.mocked(storeDeviceToken).mockResolvedValueOnce([] as any);
            await pushNotifications.onAndroidPushTokenUpdated({
                provider: Device.PUSH_NOTIFY_RUSTORE_REACT_NATIVE,
                deviceToken: 'rustore-retry-tok',
            });

            expect(storeDeviceToken).toHaveBeenCalledTimes(2);
            expect(pushNotifications.configured).toBe(true);
            expect(pushNotifications.lastRegisteredToken).toBe('rustore_rn-v2:rustore-retry-tok');
        });

        it('should defer handover cleanup and retry pending servers on AppState active when setExtraSessionProps returns an error', async () => {
            pushNotifications.configured = false;
            pushNotifications.activeAndroidProvider = undefined;
            pushNotifications.lastRegisteredToken = undefined;
            Platform.OS = 'android';
            DatabaseManager.serverDatabases = {
                'https://server-ok.example': {database: {}},
                'https://server-offline.example': {database: {}},
            } as any;

            jest.mocked(isAndroidPushProviderAvailable).mockReturnValue(true);
            jest.mocked(setExtraSessionProps).mockImplementation(async (url: string) => {
                if (url === 'https://server-offline.example') {
                    return {error: new Error('network down')};
                }
                return {};
            });

            await pushNotifications.onAndroidPushTokenUpdated({
                provider: Device.PUSH_NOTIFY_RUSTORE_REACT_NATIVE,
                deviceToken: 'rustore-handover-tok',
            });

            // Handover must NOT be closed while server-offline failed; background sync is scheduled instead.
            expect(confirmAndroidPushTokenSynced).not.toHaveBeenCalled();
            expect(scheduleAndroidBackgroundTokenSync).toHaveBeenCalledTimes(1);
            expect(pushNotifications.pendingSyncServers.has('https://server-offline.example')).toBe(true);
            expect(pushNotifications.pendingSyncServers.has('https://server-ok.example')).toBe(false);

            // Once server-offline recovers and app returns to active, retry succeeds and confirms handover cleanup.
            AppState.currentState = 'active';
            jest.mocked(setExtraSessionProps).mockResolvedValue({});
            await pushNotifications.onAppStateChange('active');

            expect(clearAndroidDeferredPushSync).toHaveBeenCalled();
            expect(setExtraSessionProps).toHaveBeenLastCalledWith('https://server-offline.example', undefined, true);
            expect(confirmAndroidPushTokenSynced).toHaveBeenCalledWith('rustore_rn-v2:rustore-handover-tok');
            expect(pushNotifications.pendingSyncServers.size).toBe(0);

            DatabaseManager.serverDatabases = {} as any;
        });

        it('should flag preauth-secret servers for client sync and drain native pending sync on AppState active', async () => {
            pushNotifications.configured = false;
            pushNotifications.activeAndroidProvider = undefined;
            pushNotifications.lastRegisteredToken = undefined;
            Platform.OS = 'android';
            AppState.currentState = 'active';
            DatabaseManager.serverDatabases = {
                'https://preauth-srv.example': {database: {}},
            } as any;

            jest.mocked(isAndroidPushProviderAvailable).mockReturnValue(true);
            jest.mocked(hasPendingAndroidPushSync).mockResolvedValue(true);
            jest.mocked(getDeviceToken).mockResolvedValue('rustore_rn-v2:bg-rotated-tok');
            jest.mocked(syncAndroidBackgroundEligibility).mockResolvedValue(true);
            jest.mocked(setExtraSessionProps).mockResolvedValue({});

            await pushNotifications.onAppStateChange('active');

            expect(clearAndroidDeferredPushSync).toHaveBeenCalled();
            expect(syncAndroidBackgroundEligibility).toHaveBeenCalledWith('https://preauth-srv.example');
            expect(setExtraSessionProps).toHaveBeenCalledWith('https://preauth-srv.example', undefined, true);
            expect(confirmAndroidPushTokenSynced).toHaveBeenCalledWith('rustore_rn-v2:bg-rotated-tok');

            DatabaseManager.serverDatabases = {} as any;
        });

        it('should postpone AppState resume sync and retain pending state if AppState leaves active during awaits', async () => {
            pushNotifications.configured = false;
            pushNotifications.activeAndroidProvider = undefined;
            pushNotifications.lastRegisteredToken = 'rustore_rn-v2:resume-tok';
            Platform.OS = 'android';
            AppState.currentState = 'active';
            DatabaseManager.serverDatabases = {
                'https://preauth-srv.example': {database: {}},
            } as any;
            pushNotifications.pendingSyncServers.add('https://preauth-srv.example');

            jest.mocked(isAndroidPushProviderAvailable).mockReturnValue(true);
            jest.mocked(syncAndroidBackgroundEligibility).mockImplementationOnce(async () => {
                // App leaves foreground while preauth classification awaits during AppState resume.
                AppState.currentState = 'background';
                return true;
            });

            await pushNotifications.onAppStateChange('active');

            expect(setExtraSessionProps).not.toHaveBeenCalled();
            expect(confirmAndroidPushTokenSynced).not.toHaveBeenCalled();
            expect(scheduleAndroidBackgroundTokenSync).not.toHaveBeenCalled();
            expect(pushNotifications.pendingSyncServers.has('https://preauth-srv.example')).toBe(true);

            // Subsequent active resume retries with foregroundOnly=true and completes cleanly.
            AppState.currentState = 'active';
            jest.mocked(syncAndroidBackgroundEligibility).mockResolvedValueOnce(true);
            jest.mocked(setExtraSessionProps).mockResolvedValueOnce({});
            await pushNotifications.onAppStateChange('active');

            expect(setExtraSessionProps).toHaveBeenCalledWith('https://preauth-srv.example', undefined, true);
            expect(confirmAndroidPushTokenSynced).toHaveBeenCalledWith('rustore_rn-v2:resume-tok');
            expect(pushNotifications.pendingSyncServers.size).toBe(0);

            DatabaseManager.serverDatabases = {} as any;
        });

        it('should also drain native-only pending servers after targeted JS pendingSyncServers resume', async () => {
            pushNotifications.configured = false;
            pushNotifications.activeAndroidProvider = undefined;
            pushNotifications.lastRegisteredToken = 'rustore_rn-v2:resume-tok';
            Platform.OS = 'android';
            AppState.currentState = 'active';
            DatabaseManager.serverDatabases = {
                'https://server-a.example': {database: {}},
                'https://server-b.example': {database: {}},
            } as any;

            // Only server-a is in JS pendingSyncServers, while native still reports pending work (for server-b).
            pushNotifications.pendingSyncServers.add('https://server-a.example');

            jest.mocked(isAndroidPushProviderAvailable).mockReturnValue(true);
            jest.mocked(hasPendingAndroidPushSync).mockResolvedValueOnce(true);
            jest.mocked(setExtraSessionProps).mockResolvedValue({});

            await pushNotifications.onAppStateChange('active');

            expect(setExtraSessionProps).toHaveBeenCalledWith('https://server-a.example', undefined, true);
            expect(setExtraSessionProps).toHaveBeenCalledWith('https://server-b.example', undefined, true);
            expect(setExtraSessionProps).toHaveBeenCalledTimes(2);
            expect(confirmAndroidPushTokenSynced).toHaveBeenCalledWith('rustore_rn-v2:resume-tok');

            DatabaseManager.serverDatabases = {} as any;
        });

        it('should keep requiresClientSync=true conservatively when background eligibility classification rejects', async () => {
            pushNotifications.configured = false;
            pushNotifications.activeAndroidProvider = undefined;
            pushNotifications.lastRegisteredToken = undefined;
            Platform.OS = 'android';
            AppState.currentState = 'active';
            DatabaseManager.serverDatabases = {
                'https://keychain-err.example': {database: {}},
            } as any;

            jest.mocked(isAndroidPushProviderAvailable).mockReturnValue(true);
            jest.mocked(syncAndroidBackgroundEligibility).mockRejectedValueOnce(new Error('keychain locked'));
            jest.mocked(setExtraSessionProps).mockResolvedValue({});

            await pushNotifications.onAndroidPushTokenUpdated({
                provider: Device.PUSH_NOTIFY_RUSTORE_REACT_NATIVE,
                deviceToken: 'rustore-tok-1',
            });

            expect(syncAndroidBackgroundEligibility).toHaveBeenCalledWith('https://keychain-err.example');
            expect(setExtraSessionProps).toHaveBeenCalledWith('https://keychain-err.example', undefined, true);
            DatabaseManager.serverDatabases = {} as any;
        });

        it('should prevent stale Android token registration from overwriting a newer generation in local storage while still allowing current-generation retry', async () => {
            pushNotifications.configured = false;
            pushNotifications.activeAndroidProvider = undefined;
            pushNotifications.lastRegisteredToken = undefined;
            Platform.OS = 'android';
            jest.mocked(isAndroidPushProviderAvailable).mockReturnValue(true);

            let resolveStalePending!: (val: boolean) => void;
            let pendingCalls = 0;
            jest.mocked(hasPendingAndroidPushSync).mockImplementation(() => {
                pendingCalls++;
                if (pendingCalls === 1) {
                    return new Promise<boolean>((resolve) => {
                        resolveStalePending = resolve;
                    });
                }
                return Promise.resolve(true);
            });

            let latestSnapshot = {
                provider: Device.PUSH_NOTIFY_RUSTORE_REACT_NATIVE,
                prefixedToken: 'rustore_rn-v2:tok-A',
                generation: 1,
            };
            jest.mocked(getLatestAndroidPushTokenSnapshot).mockImplementation(async () => latestSnapshot);

            // Start older gen-1 registration A; it pauses before persisting.
            const regA = pushNotifications.onAndroidPushTokenUpdated({
                provider: Device.PUSH_NOTIFY_RUSTORE_REACT_NATIVE,
                deviceToken: 'tok-A',
                generation: 1,
            });
            await Promise.resolve();

            // Newer gen-2 rotation B arrives and persists first (fails once, then retries cleanly).
            latestSnapshot = {
                provider: Device.PUSH_NOTIFY_RUSTORE_REACT_NATIVE,
                prefixedToken: 'rustore_rn-v2:tok-B',
                generation: 2,
            };
            jest.mocked(storeDeviceToken).mockResolvedValueOnce({error: new Error('transient db lock')});
            await pushNotifications.onAndroidPushTokenUpdated({
                provider: Device.PUSH_NOTIFY_RUSTORE_REACT_NATIVE,
                deviceToken: 'tok-B',
                generation: 2,
            });
            expect(pushNotifications.lastRegisteredToken).toBeUndefined();

            jest.mocked(storeDeviceToken).mockResolvedValueOnce([] as any);
            await pushNotifications.onAndroidPushTokenUpdated({
                provider: Device.PUSH_NOTIFY_RUSTORE_REACT_NATIVE,
                deviceToken: 'tok-B',
                generation: 2,
            });
            expect(pushNotifications.lastRegisteredToken).toBe('rustore_rn-v2:tok-B');

            // Now older gen-1 registration A resumes; it must be skipped and never overwrite tok-B.
            resolveStalePending(true);
            await regA;

            expect(storeDeviceToken).toHaveBeenCalledTimes(2);
            expect(storeDeviceToken).not.toHaveBeenCalledWith('rustore_rn-v2:tok-A');
            expect(pushNotifications.lastRegisteredToken).toBe('rustore_rn-v2:tok-B');
        });
    });

    describe('handleMessageNotification', () => {
        it('should handle foreground notification', async () => {
            const notification = {
                payload: {
                    channel_id: 'channel1',
                    server_url: 'http://test.com',
                },
                foreground: true,
            };
            const handleInAppSpy = jest.spyOn(pushNotifications, 'handleInAppNotification');

            await pushNotifications.handleMessageNotification(notification as any);

            expect(handleInAppSpy).toHaveBeenCalledWith('http://test.com', notification);
        });

        it('should handle background notification with user interaction', async () => {
            const notification = {
                payload: {
                    channel_id: 'channel1',
                    server_url: 'http://test.com',
                    userInfo: {},
                },
                foreground: false,
                userInteraction: true,
            };

            await pushNotifications.handleMessageNotification(notification as any);

            expect(openNotification).toHaveBeenCalledWith('http://test.com', notification);
        });
    });

    describe('handleInAppNotification', () => {
        const mockGetCurrentChannelId = jest.mocked(getCurrentChannelId);
        const mockGetIsCRTEnabled = jest.mocked(getIsCRTEnabled);
        const mockDatabase = {};
        const mockServerDatabases = {
            'http://test.com': {
                database: mockDatabase,
            },
        };

        beforeEach(() => {
            DatabaseManager.serverDatabases = mockServerDatabases as any;
            (isMainActivity as jest.Mock).mockReturnValue(true);
            (NavigationStore.getVisibleScreen as jest.Mock).mockReturnValue(Screens.CHANNEL);
            AppState.currentState = 'active';
            mockGetCurrentChannelId.mockResolvedValue('channel1');
            mockGetIsCRTEnabled.mockResolvedValue(false);
        });

        afterEach(() => {
            jest.clearAllMocks();
        });

        it('should not show notification for same channel when in channel screen', async () => {
            const serverUrl = 'http://test.com';
            const notification = {
                payload: {
                    channel_id: 'channel1',
                },
            };

            await pushNotifications.handleInAppNotification(serverUrl, notification as any);

            expect(InAppNotificationStore.show).not.toHaveBeenCalled();
        });

        it('should show notification for different channel when in channel screen', async () => {
            const serverUrl = 'http://test.com';
            const notification = {
                payload: {
                    channel_id: 'channel2',
                },
            };

            await pushNotifications.handleInAppNotification(serverUrl, notification as any);

            expect(InAppNotificationStore.show).toHaveBeenCalled();
        });

        it('should show notification when not in channel screen', async () => {
            const serverUrl = 'http://test.com';
            const notification = {
                payload: {
                    channel_id: 'channel1',
                },
            };
            jest.mocked(NavigationStore.getVisibleScreen).mockReturnValue(Screens.SETTINGS);

            await pushNotifications.handleInAppNotification(serverUrl, notification as any);

            expect(InAppNotificationStore.show).toHaveBeenCalled();
        });

        it('should show notification for thread in CRT mode', async () => {
            const serverUrl = 'http://test.com';
            const notification = {
                payload: {
                    channel_id: 'channel1',
                    root_id: 'thread1',
                },
            };
            mockGetIsCRTEnabled.mockResolvedValue(true);

            await pushNotifications.handleInAppNotification(serverUrl, notification as any);

            expect(InAppNotificationStore.show).toHaveBeenCalled();
        });

        it('should not show notification for same thread in thread screen', async () => {
            const serverUrl = 'http://test.com';
            const notification = {
                payload: {
                    channel_id: 'channel1',
                    root_id: 'thread1',
                },
            };
            jest.mocked(NavigationStore.getVisibleScreen).mockReturnValue(Screens.THREAD);
            mockGetIsCRTEnabled.mockResolvedValue(true);
            jest.spyOn(EphemeralStore, 'getCurrentThreadId').mockReturnValue('thread1');

            await pushNotifications.handleInAppNotification(serverUrl, notification as any);

            expect(InAppNotificationStore.show).not.toHaveBeenCalled();
        });
    });

    describe('handleClearNotification', () => {
        const mockDatabase = {};
        const mockServerDatabases = {
            'http://test.com': {
                database: mockDatabase,
            },
        };
        const mockGetIsCRTEnabled = jest.mocked(getIsCRTEnabled);
        const mockGetThreadById = jest.mocked(getThreadById);

        beforeEach(() => {
            DatabaseManager.serverDatabases = mockServerDatabases as any;
            mockGetIsCRTEnabled.mockResolvedValue(false);
        });

        it('should mark channel as viewed for non-CRT notification', async () => {
            const notification = {
                payload: {
                    channel_id: 'channel1',
                    server_url: 'http://test.com',
                },
            };

            await pushNotifications.handleClearNotification(notification as any);

            expect(markChannelAsViewed).toHaveBeenCalledWith('http://test.com', 'channel1');
        });

        it('should update thread for CRT notification', async () => {
            const notification = {
                payload: {
                    channel_id: 'channel1',
                    root_id: 'thread1',
                    server_url: 'http://test.com',
                },
            };
            mockGetIsCRTEnabled.mockResolvedValue(true);
            mockGetThreadById.mockResolvedValue({isFollowing: true} as ThreadModel);

            await pushNotifications.handleClearNotification(notification as any);

            expect(updateThread).toHaveBeenCalledWith('http://test.com', 'thread1', expect.any(Object));
        });
    });

    describe('onNotificationOpened', () => {
        it('should process notification with user interaction', () => {
            const notification = {
                payload: {
                    channel_id: 'channel1',
                },
            };
            const completion = jest.fn();
            const processSpy = jest.spyOn(pushNotifications, 'processNotification');

            pushNotifications.onNotificationOpened(notification as any, completion);

            expect(processSpy).toHaveBeenCalledWith(expect.objectContaining({
                userInteraction: true,
            }));
            expect(completion).toHaveBeenCalled();
        });
    });

    describe('onNotificationReceivedBackground', () => {
        it('emits server logout for silent session notification received in background', async () => {
            jest.spyOn(DeviceEventEmitter, 'emit');
            const notification = {
                payload: {
                    type: PushNotification.NOTIFICATION_TYPE.SESSION,
                    server_url: 'http://test.com',
                },
            };
            const completion = jest.fn();

            await pushNotifications.onNotificationReceivedBackground(notification as any, completion);
            await new Promise((resolve) => setImmediate(resolve));

            expect(DeviceEventEmitter.emit).toHaveBeenCalledTimes(1);
            expect(DeviceEventEmitter.emit).toHaveBeenCalledWith(Events.SERVER_LOGOUT, {serverUrl: 'http://test.com'});
            expect(completion).toHaveBeenCalledWith(NotificationBackgroundFetchResult.NEW_DATA);
        });

        it('should not process unverified notification', async () => {
            const notification = {
                payload: {
                    verified: 'false',
                    ackId: '123',
                },
            };
            const completion = jest.fn();
            const processSpy = jest.spyOn(pushNotifications, 'processNotification');

            await pushNotifications.onNotificationReceivedBackground(notification as any, completion);

            expect(processSpy).not.toHaveBeenCalled();
            expect(completion).toHaveBeenCalledWith('no-data');
        });

        it('should process verified notification', async () => {
            const notification = {
                payload: {
                    verified: 'true',
                    channel_id: 'channel1',
                },
            };
            const completion = jest.fn();
            const processSpy = jest.spyOn(pushNotifications, 'processNotification');

            await pushNotifications.onNotificationReceivedBackground(notification as any, completion);

            expect(processSpy).toHaveBeenCalled();
            expect(completion).toHaveBeenCalledWith('new-data');
        });

        it('should not signal completion until processing (and its DB write) has finished', async () => {
            const notification = {
                payload: {
                    verified: 'true',
                    channel_id: 'channel1',
                },
            };
            const completion = jest.fn();

            // Control when processing resolves so we can assert the ordering:
            // completion must not be called while the DB write is still in
            // flight, or iOS can re-suspend the app while the App Group SQLite
            // lock is held (RUNNINGBOARD 0xdead10cc).
            let resolveProcessing: () => void = () => {};
            const processing = new Promise<void>((resolve) => {
                resolveProcessing = resolve;
            });
            jest.spyOn(pushNotifications, 'processNotification').mockReturnValueOnce(processing);

            const handled = pushNotifications.onNotificationReceivedBackground(notification as any, completion);

            await Promise.resolve();
            expect(completion).not.toHaveBeenCalled();

            resolveProcessing();
            await handled;

            expect(completion).toHaveBeenCalledWith('new-data');
        });

        it('should still signal completion (FAILED) when processing rejects', async () => {
            const notification = {
                payload: {
                    verified: 'true',
                    channel_id: 'channel1',
                },
            };
            const completion = jest.fn();
            jest.spyOn(pushNotifications, 'processNotification').mockRejectedValueOnce(new Error('boom'));

            await pushNotifications.onNotificationReceivedBackground(notification as any, completion);

            expect(completion).toHaveBeenCalledWith('failed');
        });
    });

    describe('onNotificationReceivedForeground', () => {
        beforeEach(() => {
            (isMainActivity as jest.Mock).mockReturnValue(true);
            AppState.currentState = 'active';
        });

        it('should not process unverified notification', () => {
            const notification = {
                payload: {
                    verified: 'false',
                    ackId: '123',
                },
            };
            const completion = jest.fn();
            const processSpy = jest.spyOn(pushNotifications, 'processNotification');

            pushNotifications.onNotificationReceivedForeground(notification as any, completion);

            expect(processSpy).not.toHaveBeenCalled();
        });

        it('should process verified notification with sound', () => {
            const notification = {
                payload: {
                    verified: 'true',
                    channel_id: 'channel1',
                },
            };
            const completion = jest.fn();
            const processSpy = jest.spyOn(pushNotifications, 'processNotification');

            pushNotifications.onNotificationReceivedForeground(notification as any, completion);

            expect(processSpy).toHaveBeenCalled();
            expect(completion).toHaveBeenCalledWith({
                alert: false,
                sound: true,
                badge: true,
            });
        });
    });

    describe('handleSessionNotification', () => {
        const SERVER_URL = 'http://test.com';
        const NOW = 5_000;

        beforeEach(() => {
            jest.spyOn(DeviceEventEmitter, 'emit');
            jest.spyOn(Date, 'now').mockReturnValue(NOW);
            jest.mocked(EphemeralModeManager.isEphemeralModeEnabled).mockReturnValue(false);
            jest.mocked(enqueueAuditEvent).mockResolvedValue('audit-evt-1');
        });

        afterEach(() => {
            jest.mocked(Date.now).mockRestore();
        });

        it('should emit session expired event on user interaction without enqueueing an audit event', async () => {
            jest.mocked(EphemeralModeManager.isEphemeralModeEnabled).mockReturnValue(true);
            const notification = {
                payload: {
                    server_url: SERVER_URL,
                    signature: 'sig1',
                },
                userInteraction: true,
            };

            await pushNotifications.handleSessionNotification(notification as any);

            expect(DeviceEventEmitter.emit).toHaveBeenCalledWith(Events.SESSION_EXPIRED, SERVER_URL);
            expect(enqueueAuditEvent).not.toHaveBeenCalled();
        });

        it('should enqueue a sessionWipe audit event and emit server logout event on an ephemeral-mode server without user interaction', async () => {
            jest.mocked(EphemeralModeManager.isEphemeralModeEnabled).mockReturnValue(true);
            const notification = {
                payload: {
                    server_url: SERVER_URL,
                    signature: 'sig1',
                },
                userInteraction: false,
            };

            await pushNotifications.handleSessionNotification(notification as any);

            expect(enqueueAuditEvent).toHaveBeenCalledWith(SERVER_URL, {
                kind: EphemeralModeAuditEventKind.SessionWipe,
                signature: 'sig1',
                occurredAt: NOW,
            });
            expect(DeviceEventEmitter.emit).toHaveBeenCalledWith(Events.SERVER_LOGOUT, {serverUrl: SERVER_URL, auditEventId: 'audit-evt-1'});
        });

        it('should emit server logout event without enqueueing on a non-ephemeral-mode server', async () => {
            jest.mocked(EphemeralModeManager.isEphemeralModeEnabled).mockReturnValue(false);
            const notification = {
                payload: {
                    server_url: SERVER_URL,
                    signature: 'sig1',
                },
                userInteraction: false,
            };

            await pushNotifications.handleSessionNotification(notification as any);

            expect(enqueueAuditEvent).not.toHaveBeenCalled();
            expect(DeviceEventEmitter.emit).toHaveBeenCalledWith(Events.SERVER_LOGOUT, {serverUrl: SERVER_URL, auditEventId: undefined});
        });

        it('should emit server logout event without enqueueing when the notification payload has no signature', async () => {
            jest.mocked(EphemeralModeManager.isEphemeralModeEnabled).mockReturnValue(true);
            const notification = {
                payload: {
                    server_url: SERVER_URL,
                },
                userInteraction: false,
            };

            await pushNotifications.handleSessionNotification(notification as any);

            expect(enqueueAuditEvent).not.toHaveBeenCalled();
            expect(DeviceEventEmitter.emit).toHaveBeenCalledWith(Events.SERVER_LOGOUT, {serverUrl: SERVER_URL, auditEventId: undefined});
        });

        it('should still emit server logout event when enqueueing the audit event rejects', async () => {
            jest.mocked(EphemeralModeManager.isEphemeralModeEnabled).mockReturnValue(true);
            jest.mocked(enqueueAuditEvent).mockRejectedValue(new Error('queue write failed'));
            const notification = {
                payload: {
                    server_url: SERVER_URL,
                    signature: 'sig1',
                },
                userInteraction: false,
            };

            await pushNotifications.handleSessionNotification(notification as any);

            expect(DeviceEventEmitter.emit).toHaveBeenCalledWith(Events.SERVER_LOGOUT, {serverUrl: SERVER_URL, auditEventId: undefined});
        });
    });

    describe('processNotification', () => {
        beforeEach(() => {
            jest.spyOn(pushNotifications, 'handleClearNotification');
            jest.spyOn(pushNotifications, 'handleMessageNotification');
            jest.spyOn(pushNotifications, 'handleSessionNotification');
        });

        it('should handle clear notification', async () => {
            const notification = {
                payload: {
                    type: PushNotification.NOTIFICATION_TYPE.CLEAR,
                },
            };

            await pushNotifications.processNotification(notification as any);

            expect(pushNotifications.handleClearNotification).toHaveBeenCalledWith(notification);
        });

        it('should handle message notification', async () => {
            const notification = {
                payload: {
                    type: PushNotification.NOTIFICATION_TYPE.MESSAGE,
                },
            };

            await pushNotifications.processNotification(notification as any);

            expect(pushNotifications.handleMessageNotification).toHaveBeenCalledWith(notification);
        });

        it('should handle session notification', async () => {
            const notification = {
                payload: {
                    type: PushNotification.NOTIFICATION_TYPE.SESSION,
                },
            };

            await pushNotifications.processNotification(notification as any);

            expect(pushNotifications.handleSessionNotification).toHaveBeenCalledWith(notification);
        });

        it('should not process notification without payload', async () => {
            const notification = {} as any;

            await pushNotifications.processNotification(notification);

            expect(pushNotifications.handleClearNotification).not.toHaveBeenCalled();
            expect(pushNotifications.handleMessageNotification).not.toHaveBeenCalled();
            expect(pushNotifications.handleSessionNotification).not.toHaveBeenCalled();
        });
    });

    describe('notification management', () => {
        it('should schedule notification with correct date format', () => {
            const notification = {
                fireDate: new Date('2025-01-01').getTime(),
            };
            Platform.OS = 'ios';

            pushNotifications.scheduleNotification(notification as any);

            expect(mockNotifications.postLocalNotification).toHaveBeenCalledWith(
                expect.objectContaining({
                    fireDate: new Date('2025-01-01').toISOString(),
                }),
            );
        });

        it('should cancel scheduled notification', () => {
            pushNotifications.cancelScheduleNotification(123);

            expect(mockNotifications.cancelLocalNotification).toHaveBeenCalledWith(123);
        });
    });
});
