// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {AppState, DeviceEventEmitter, NativeModules, Platform} from 'react-native';

import {storeDeviceToken} from '@actions/app/global';
import {markChannelAsViewed} from '@actions/local/channel';
import {attachAuditEventErrorReason, enqueueAuditEvent} from '@actions/local/ephemeral_mode/audit_queue';
import {updateThread} from '@actions/local/thread';
import {setExtraSessionProps} from '@actions/remote/entry/common';
import {openNotification} from '@actions/remote/notifications';
import {Device, Events, PushNotification, Screens} from '@constants';
import {EphemeralModeAuditEventKind} from '@constants/ephemeral_mode';
import DatabaseManager from '@database/manager';
import {syncAndroidBackgroundEligibility} from '@init/credentials';
import EphemeralModeManager from '@managers/ephemeral_mode_manager';
import {getDeviceToken, getDeviceTokenStrict, getVoIPDeviceToken} from '@queries/app/global';
import {getCurrentChannelId, getExpiredSession} from '@queries/servers/system';
import {getIsCRTEnabled, getThreadById} from '@queries/servers/thread';
import EphemeralStore from '@store/ephemeral_store';
import InAppNotificationStore from '@store/in_app_notification_store';
import {NavigationStore} from '@store/navigation_store';
import {isMainActivity} from '@utils/helpers';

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
jest.mock('@init/credentials', () => ({
    ...jest.requireActual('@init/credentials'),
    syncAndroidBackgroundEligibility: jest.fn().mockResolvedValue(false),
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
    getCurrentUserId: jest.fn(),
    getExpiredSession: jest.fn(),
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
    attachAuditEventErrorReason: jest.fn(),
    enqueueAuditEvent: jest.fn(),
}));
jest.mock('@queries/app/global', () => ({
    getDeviceToken: jest.fn().mockResolvedValue(''),
    getDeviceTokenStrict: jest.fn().mockResolvedValue(''),
    getVoIPDeviceToken: jest.fn().mockResolvedValue(''),
}));
describe('PushNotifications', () => {
    let pushNotifications: typeof PushNotifications;

    beforeEach(() => {
        jest.clearAllMocks();
        Platform.OS = 'ios';
        NativeModules.BettermostPushProvider = undefined;
        NativeModules.AndroidPushProvider = undefined;
        DatabaseManager.serverDatabases = {};
        jest.mocked(syncAndroidBackgroundEligibility).mockResolvedValue(false);
        jest.mocked(getDeviceToken).mockResolvedValue('');
        jest.mocked(getDeviceTokenStrict).mockResolvedValue('');
        jest.mocked(getVoIPDeviceToken).mockResolvedValue('');
        pushNotifications = require('./push_notifications').default;
        pushNotifications.cleanup();
        pushNotifications.configured = false;
        pushNotifications.activeAndroidProvider = undefined;
        pushNotifications.lastRegisteredToken = undefined;
        pushNotifications.registrationPromise = undefined;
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

        it('should register RuStore channel via BettermostPushProvider without calling FCM registerRemoteNotifications', async () => {
            Platform.OS = 'android';
            const pushProvider: typeof import('./push_provider') = require('./push_provider');
            const syncSpy = jest.spyOn(pushProvider, 'syncDeviceTokenWithServers').mockResolvedValue();
            NativeModules.BettermostPushProvider = {
                getActiveProvider: jest.fn().mockResolvedValue(Device.PUSH_NOTIFY_RUSTORE_REACT_NATIVE),
                register: jest.fn().mockResolvedValue({
                    provider: Device.PUSH_NOTIFY_RUSTORE_REACT_NATIVE,
                    deviceToken: 'rustore-token-1',
                    generation: 1,
                    sequence: 1,
                }),
                getLastRegisteredToken: jest.fn().mockResolvedValue(null),
            };
            mockNotifications.isRegisteredForRemoteNotifications.mockResolvedValueOnce(true);

            await pushNotifications.registerIfNeeded();

            expect(mockNotifications.registerRemoteNotifications).not.toHaveBeenCalled();
            expect(storeDeviceToken).toHaveBeenCalledWith(
                `${Device.PUSH_NOTIFY_RUSTORE_REACT_NATIVE}-v2:rustore-token-1`,
            );
            expect(syncSpy).toHaveBeenCalledWith('rustore_rn-v2:rustore-token-1');
            syncSpy.mockRestore();
        });

        it('should register Huawei Push Kit instead of FCM when huawei_rn is the active Android provider', async () => {
            Platform.OS = 'android';
            NativeModules.BettermostPushProvider = {
                getActiveProvider: jest.fn().mockResolvedValue(Device.PUSH_NOTIFY_HUAWEI_REACT_NATIVE),
                register: jest.fn().mockResolvedValue({
                    provider: Device.PUSH_NOTIFY_HUAWEI_REACT_NATIVE,
                    deviceToken: 'hms-token-123',
                }),
                getLastRegisteredToken: jest.fn().mockResolvedValue(null),
            };
            mockNotifications.isRegisteredForRemoteNotifications.mockResolvedValueOnce(true);

            await pushNotifications.registerIfNeeded();

            expect(mockNotifications.registerRemoteNotifications).not.toHaveBeenCalled();
            expect(storeDeviceToken).toHaveBeenCalledWith('huawei_rn-v2:hms-token-123');
        });

        it('should not let a cold-start legacy FCM event overwrite RuStore while channel selection is in flight', async () => {
            Platform.OS = 'android';
            let resolveChannel!: (value: {provider: string; deviceToken: string; generation: number; sequence: number}) => void;
            let markRegisterStarted!: () => void;
            const registerStarted = new Promise<void>((resolve) => {
                markRegisterStarted = resolve;
            });
            NativeModules.BettermostPushProvider = {
                getActiveProvider: jest.fn().mockResolvedValue(null),
                register: jest.fn(() => {
                    markRegisterStarted();
                    return new Promise((resolve) => {
                        resolveChannel = resolve;
                    });
                }),
                getLastRegisteredToken: jest.fn().mockResolvedValue(null),
            };
            mockNotifications.isRegisteredForRemoteNotifications.mockResolvedValueOnce(true);

            const registerRun = pushNotifications.registerIfNeeded();
            await registerStarted;

            // Legacy FCM fires before RuStore channel selection completes
            const fcmRace = pushNotifications.onRemoteNotificationsRegistered({deviceToken: 'legacy-fcm-race'});

            resolveChannel({
                provider: Device.PUSH_NOTIFY_RUSTORE_REACT_NATIVE,
                deviceToken: 'rustore-token-selected',
                generation: 1,
                sequence: 1,
            });
            await Promise.all([registerRun, fcmRace]);

            expect(storeDeviceToken).toHaveBeenCalledTimes(1);
            expect(storeDeviceToken).toHaveBeenCalledWith('rustore_rn-v2:rustore-token-selected');
        });

        it('should keep persisted RuStore provider protected from legacy FCM if channel registration fails', async () => {
            Platform.OS = 'android';
            NativeModules.BettermostPushProvider = {
                getActiveProvider: jest.fn().mockResolvedValue(Device.PUSH_NOTIFY_RUSTORE_REACT_NATIVE),
                register: jest.fn().mockRejectedValue(new Error('timeout')),
                getLastRegisteredToken: jest.fn().mockResolvedValue(null),
            };
            mockNotifications.isRegisteredForRemoteNotifications.mockResolvedValueOnce(true);

            await pushNotifications.registerIfNeeded();
            await pushNotifications.onRemoteNotificationsRegistered({deviceToken: 'legacy-fcm-after-timeout'});

            expect(storeDeviceToken).not.toHaveBeenCalled();
        });

        it('should ignore FCM token registration while huawei_rn is active on Android', async () => {
            Platform.OS = 'android';
            NativeModules.BettermostPushProvider = {
                getActiveProvider: jest.fn().mockResolvedValue(Device.PUSH_NOTIFY_HUAWEI_REACT_NATIVE),
            };

            await pushNotifications.onRemoteNotificationsRegistered({deviceToken: 'fcm-token'});

            expect(storeDeviceToken).not.toHaveBeenCalled();
        });

        it('should accept FCM token rotation when native persisted provider is android_rn', async () => {
            Platform.OS = 'android';
            NativeModules.BettermostPushProvider = {
                getActiveProvider: jest.fn().mockResolvedValue(Device.PUSH_NOTIFY_ANDROID_REACT_NATIVE),
                register: jest.fn(),
            };

            await pushNotifications.onRemoteNotificationsRegistered({deviceToken: 'fcm-rotated-token'});

            expect(storeDeviceToken).toHaveBeenCalledWith('android_rn-v2:fcm-rotated-token');
        });

        it('should postpone AppState resume sync and retain pending state if AppState leaves active during awaits', async () => {
            Platform.OS = 'android';
            AppState.currentState = 'active';
            pushNotifications.lastRegisteredToken = 'rustore_rn-v2:resume-tok';
            DatabaseManager.serverDatabases = {
                'https://preauth-srv.example': {database: {}},
            } as any;
            pushNotifications.pendingSyncServers.add('https://preauth-srv.example');

            const confirmMock = jest.fn().mockResolvedValue(true);
            const scheduleMock = jest.fn().mockResolvedValue(true);
            NativeModules.BettermostPushProvider = {
                register: jest.fn(),
                clearDeferredSyncForServer: jest.fn().mockResolvedValue(true),
                confirmTokenSynced: confirmMock,
                hasPendingTokenSync: jest.fn().mockResolvedValue(false),
                scheduleBackgroundTokenSync: scheduleMock,
            };

            jest.mocked(syncAndroidBackgroundEligibility).mockImplementationOnce(async () => {
                AppState.currentState = 'background';
                return true;
            });

            await pushNotifications.onAppStateChange('active');

            expect(setExtraSessionProps).not.toHaveBeenCalled();
            expect(confirmMock).not.toHaveBeenCalled();
            expect(scheduleMock).not.toHaveBeenCalled();
            expect(pushNotifications.pendingSyncServers.has('https://preauth-srv.example')).toBe(true);

            // Subsequent active resume retries with foregroundOnly=true and completes cleanly.
            AppState.currentState = 'active';
            jest.mocked(syncAndroidBackgroundEligibility).mockResolvedValueOnce(true);
            jest.mocked(setExtraSessionProps).mockResolvedValueOnce({});
            await pushNotifications.onAppStateChange('active');

            expect(setExtraSessionProps).toHaveBeenCalledWith('https://preauth-srv.example', undefined, true);
            expect(confirmMock).toHaveBeenCalledWith('rustore_rn-v2:resume-tok');
            expect(pushNotifications.pendingSyncServers.size).toBe(0);
        });

        it('should also drain native-only pending servers after targeted JS pendingSyncServers resume', async () => {
            Platform.OS = 'android';
            AppState.currentState = 'active';
            pushNotifications.lastRegisteredToken = 'rustore_rn-v2:resume-tok';
            DatabaseManager.serverDatabases = {
                'https://server-a.example': {database: {}},
                'https://server-b.example': {database: {}},
            } as any;
            pushNotifications.pendingSyncServers.add('https://server-a.example');

            const confirmMock = jest.fn().mockResolvedValue(true);
            NativeModules.BettermostPushProvider = {
                register: jest.fn(),
                clearDeferredSyncForServer: jest.fn().mockResolvedValue(true),
                confirmTokenSynced: confirmMock,
                hasPendingTokenSync: jest.fn().mockResolvedValueOnce(true),
            };
            jest.mocked(setExtraSessionProps).mockResolvedValue({});

            await pushNotifications.onAppStateChange('active');

            expect(setExtraSessionProps).toHaveBeenCalledWith('https://server-a.example', undefined, true);
            expect(setExtraSessionProps).toHaveBeenCalledWith('https://server-b.example', undefined, true);
            expect(setExtraSessionProps).toHaveBeenCalledTimes(2);
            expect(confirmMock).toHaveBeenCalledWith('rustore_rn-v2:resume-tok');
        });

        it('should prevent stale native generation from overwriting a newer generation in local storage', async () => {
            Platform.OS = 'android';
            let latestSnapshot = {
                prefixedToken: 'rustore_rn-v2:tok-B',
                generation: 2,
            };
            NativeModules.BettermostPushProvider = {
                register: jest.fn(),
                getActiveProvider: jest.fn().mockResolvedValue(Device.PUSH_NOTIFY_RUSTORE_REACT_NATIVE),
                getLatestTokenSnapshot: jest.fn(async () => latestSnapshot),
                hasPendingTokenSync: jest.fn().mockResolvedValue(false),
            };

            // Stale gen-1 event while native snapshot is already gen-2 tok-B must be skipped.
            await pushNotifications.onAndroidProviderTokenRegistered({
                provider: Device.PUSH_NOTIFY_RUSTORE_REACT_NATIVE,
                deviceToken: 'tok-A',
                generation: 1,
            });
            expect(storeDeviceToken).not.toHaveBeenCalled();

            // Current gen-2 tok-B succeeds.
            jest.mocked(storeDeviceToken).mockResolvedValueOnce([] as any);
            await pushNotifications.onAndroidProviderTokenRegistered({
                provider: Device.PUSH_NOTIFY_RUSTORE_REACT_NATIVE,
                deviceToken: 'tok-B',
                generation: 2,
            });
            expect(storeDeviceToken).toHaveBeenCalledWith('rustore_rn-v2:tok-B');
            expect(pushNotifications.lastRegisteredToken).toBe('rustore_rn-v2:tok-B');
            latestSnapshot = {prefixedToken: 'rustore_rn-v2:tok-B', generation: 2};
        });

        it('should update stored token and resync connected servers on Huawei token rotation and provider switch', async () => {
            Platform.OS = 'android';
            const pushProvider: typeof import('./push_provider') = require('./push_provider');
            const seedSpy = jest.spyOn(pushProvider, 'seedLegacyServerDeviceTokens').mockResolvedValue(true);
            const syncSpy = jest.spyOn(pushProvider, 'syncDeviceTokenWithServers').mockResolvedValue();
            NativeModules.BettermostPushProvider = {
                getActiveProvider: jest.fn().mockResolvedValue(Device.PUSH_NOTIFY_HUAWEI_REACT_NATIVE),
            };

            // Simulate provider switch from FCM to Huawei
            jest.mocked(getDeviceTokenStrict).mockResolvedValueOnce('android_rn-v2:old-fcm-token');
            pushNotifications.init(false);

            DeviceEventEmitter.emit(pushProvider.ANDROID_PUSH_TOKEN_EVENT, {
                provider: Device.PUSH_NOTIFY_HUAWEI_REACT_NATIVE,
                deviceToken: 'hms-token-v1',
            });
            await new Promise((resolve) => setImmediate(resolve));

            expect(storeDeviceToken).toHaveBeenCalledWith('huawei_rn-v2:hms-token-v1');
            expect(syncSpy).toHaveBeenCalledWith('huawei_rn-v2:hms-token-v1');

            // Simulate identical token (no-op, no redundant server sync)
            jest.clearAllMocks();
            jest.mocked(getDeviceTokenStrict).mockResolvedValueOnce('huawei_rn-v2:hms-token-v1');
            await pushNotifications.onAndroidProviderTokenRegistered({
                provider: Device.PUSH_NOTIFY_HUAWEI_REACT_NATIVE,
                deviceToken: 'hms-token-v1',
            });
            expect(storeDeviceToken).not.toHaveBeenCalled();
            expect(syncSpy).not.toHaveBeenCalled();

            // Simulate Huawei token rotation
            jest.mocked(getDeviceTokenStrict).mockResolvedValueOnce('huawei_rn-v2:hms-token-v1');
            await pushNotifications.onAndroidProviderTokenRegistered({
                provider: Device.PUSH_NOTIFY_HUAWEI_REACT_NATIVE,
                deviceToken: 'hms-token-v2',
            });
            expect(storeDeviceToken).toHaveBeenCalledWith('huawei_rn-v2:hms-token-v2');
            expect(syncSpy).toHaveBeenCalledWith('huawei_rn-v2:hms-token-v2');

            pushNotifications.cleanup();
            seedSpy.mockRestore();
            syncSpy.mockRestore();
        });

        it('should serialize parallel registration events and retry pending sync when same token arrives again', async () => {
            Platform.OS = 'android';
            const pushProvider: typeof import('./push_provider') = require('./push_provider');
            pushProvider.resetDeviceTokenSyncState();

            let storedToken = '';
            jest.mocked(getDeviceTokenStrict).mockImplementation(async () => storedToken);
            jest.mocked(storeDeviceToken).mockImplementation(async (nextToken: string) => {
                // Delay first write to expose concurrency races if serialization is missing.
                await new Promise((resolve) => setTimeout(resolve, 10));
                storedToken = nextToken;
                return [];
            });

            const syncSpy = jest.spyOn(pushProvider, 'syncDeviceTokenWithServers').mockResolvedValue();
            const pendingSpy = jest.spyOn(pushProvider, 'hasPendingDeviceTokenSync').mockReturnValue(false);
            NativeModules.BettermostPushProvider = {
                getActiveProvider: jest.fn().mockResolvedValue(Device.PUSH_NOTIFY_HUAWEI_REACT_NATIVE),
            };

            // Fire two concurrent registrations (e.g. register() + onNewToken race: A then B).
            const p1 = pushNotifications.registerDeviceToken(Device.PUSH_NOTIFY_HUAWEI_REACT_NATIVE, 'hms-token-A', 1);
            const p2 = pushNotifications.registerDeviceToken(Device.PUSH_NOTIFY_HUAWEI_REACT_NATIVE, 'hms-token-B', 2);
            await Promise.all([p1, p2]);

            expect(storedToken).toBe('huawei_rn-v2:hms-token-B');
            expect(syncSpy).toHaveBeenLastCalledWith('huawei_rn-v2:hms-token-B');

            // If a server still has pending sync for B (e.g. previous offline failure),
            // receiving B again must retry sync rather than short-circuiting.
            syncSpy.mockClear();
            pendingSpy.mockReturnValueOnce(true);
            await pushNotifications.registerDeviceToken(Device.PUSH_NOTIFY_HUAWEI_REACT_NATIVE, 'hms-token-B', 2);
            expect(syncSpy).toHaveBeenCalledWith('huawei_rn-v2:hms-token-B');

            syncSpy.mockRestore();
            pendingSpy.mockRestore();
        });

        it('should drop stale register() promise resolution A when newer onNewToken(B) arrived first', async () => {
            Platform.OS = 'android';
            const pushProvider: typeof import('./push_provider') = require('./push_provider');
            pushProvider.resetDeviceTokenSyncState();
            pushNotifications.cleanup();

            const persisted: string[] = [];
            let storedToken = '';
            jest.mocked(getDeviceTokenStrict).mockImplementation(async () => storedToken);
            jest.mocked(storeDeviceToken).mockImplementation(async (nextToken: string) => {
                persisted.push(nextToken);
                storedToken = nextToken;
                return [];
            });

            const synced: string[] = [];
            const syncSpy = jest.spyOn(pushProvider, 'syncDeviceTokenWithServers').mockImplementation(async (tok: string) => {
                synced.push(tok);
            });

            let resolveRegister!: (val: {provider: string; deviceToken: string; sequence: number}) => void;
            const deferredRegister = new Promise<{provider: string; deviceToken: string; sequence: number}>((resolve) => {
                resolveRegister = resolve;
            });

            NativeModules.BettermostPushProvider = {
                getActiveProvider: jest.fn().mockResolvedValue(Device.PUSH_NOTIFY_HUAWEI_REACT_NATIVE),
                register: jest.fn().mockReturnValue(deferredRegister),
                getLastRegisteredToken: jest.fn().mockResolvedValue(null),
            };
            mockNotifications.isRegisteredForRemoteNotifications.mockResolvedValueOnce(true);

            // 1. Start registerIfNeeded() while native register() is still unresolved.
            const registerFlow = pushNotifications.registerIfNeeded();
            await new Promise((resolve) => setImmediate(resolve));

            // 2. Native emits newer onNewToken(B, seq=2) before register() promise resolves.
            await pushNotifications.onAndroidProviderTokenRegistered({
                provider: Device.PUSH_NOTIFY_HUAWEI_REACT_NATIVE,
                deviceToken: 'token-B',
                sequence: 2,
            });

            // 3. Stale register() promise resolves late with older token A (seq=1).
            resolveRegister({
                provider: Device.PUSH_NOTIFY_HUAWEI_REACT_NATIVE,
                deviceToken: 'token-A',
                sequence: 1,
            });
            await registerFlow;

            // JS must persist and sync strictly [huawei_rn-v2:token-B], never [B, A].
            expect(persisted).toEqual(['huawei_rn-v2:token-B']);
            expect(synced).toEqual(['huawei_rn-v2:token-B']);
            expect(storedToken).toBe('huawei_rn-v2:token-B');

            pushNotifications.cleanup();
            syncSpy.mockRestore();
        });

        it('should seed legacy pre-existing servers before overwriting old global token', async () => {
            Platform.OS = 'android';
            const pushProvider: typeof import('./push_provider') = require('./push_provider');
            pushProvider.resetDeviceTokenSyncState();
            pushNotifications.cleanup();

            const callOrder: string[] = [];
            jest.mocked(getDeviceTokenStrict).mockResolvedValueOnce('android_rn-v2:legacy-old-fcm');
            const seedSpy = jest.spyOn(pushProvider, 'seedLegacyServerDeviceTokens').mockImplementation(async (prev: string) => {
                callOrder.push(`seed:${prev}`);
                return true;
            });
            jest.mocked(storeDeviceToken).mockImplementationOnce(async (next: string) => {
                callOrder.push(`store:${next}`);
                return [];
            });
            const syncSpy = jest.spyOn(pushProvider, 'syncDeviceTokenWithServers').mockImplementation(async (next: string) => {
                callOrder.push(`sync:${next}`);
            });

            await pushNotifications.registerDeviceToken(Device.PUSH_NOTIFY_HUAWEI_REACT_NATIVE, 'hms-new-token', 1);

            expect(callOrder).toEqual([
                'seed:android_rn-v2:legacy-old-fcm',
                'store:huawei_rn-v2:hms-new-token',
                'sync:huawei_rn-v2:hms-new-token',
            ]);

            seedSpy.mockRestore();
            syncSpy.mockRestore();
            pushNotifications.cleanup();
        });

        it('should abort global token overwrite and allow retry when legacy seeding fails', async () => {
            Platform.OS = 'android';
            const pushProvider: typeof import('./push_provider') = require('./push_provider');
            pushProvider.resetDeviceTokenSyncState();
            pushNotifications.cleanup();

            jest.mocked(getDeviceTokenStrict).mockResolvedValue('android_rn-v2:legacy-old-fcm');
            const seedSpy = jest.spyOn(pushProvider, 'seedLegacyServerDeviceTokens').
                mockResolvedValueOnce(false).
                mockResolvedValueOnce(true);
            const syncSpy = jest.spyOn(pushProvider, 'syncDeviceTokenWithServers').mockResolvedValue();

            // First attempt: seeding fails -> must NOT overwrite global token or sync servers.
            await pushNotifications.registerDeviceToken(Device.PUSH_NOTIFY_HUAWEI_REACT_NATIVE, 'hms-new-token', 1);
            expect(storeDeviceToken).not.toHaveBeenCalled();
            expect(syncSpy).not.toHaveBeenCalled();

            // Retry with same sequence: seeding succeeds -> persists and syncs.
            await pushNotifications.registerDeviceToken(Device.PUSH_NOTIFY_HUAWEI_REACT_NATIVE, 'hms-new-token', 1);
            expect(storeDeviceToken).toHaveBeenCalledWith('huawei_rn-v2:hms-new-token');
            expect(syncSpy).toHaveBeenCalledWith('huawei_rn-v2:hms-new-token');

            seedSpy.mockRestore();
            syncSpy.mockRestore();
            pushNotifications.cleanup();
        });

        it('should abort server token sync and allow retry when local storeDeviceToken commit returns an error', async () => {
            Platform.OS = 'android';
            const pushProvider: typeof import('./push_provider') = require('./push_provider');
            pushProvider.resetDeviceTokenSyncState();
            pushNotifications.cleanup();

            jest.mocked(getDeviceTokenStrict).mockResolvedValue('android_rn-v2:old-token');
            const seedSpy = jest.spyOn(pushProvider, 'seedLegacyServerDeviceTokens').mockResolvedValue(true);
            const syncSpy = jest.spyOn(pushProvider, 'syncDeviceTokenWithServers').mockResolvedValue();
            jest.mocked(storeDeviceToken).
                mockResolvedValueOnce({error: new Error('db write failed')}).
                mockResolvedValueOnce([]);

            // Commit failure must stop before syncing servers.
            await pushNotifications.registerDeviceToken(Device.PUSH_NOTIFY_HUAWEI_REACT_NATIVE, 'hms-new-token', 2);
            expect(storeDeviceToken).toHaveBeenCalledTimes(1);
            expect(syncSpy).not.toHaveBeenCalled();

            // Retry with same sequence succeeds once local commit succeeds.
            await pushNotifications.registerDeviceToken(Device.PUSH_NOTIFY_HUAWEI_REACT_NATIVE, 'hms-new-token', 2);
            expect(storeDeviceToken).toHaveBeenCalledTimes(2);
            expect(syncSpy).toHaveBeenCalledWith('huawei_rn-v2:hms-new-token');

            seedSpy.mockRestore();
            syncSpy.mockRestore();
            pushNotifications.cleanup();
        });

        it('should abort global token overwrite and allow retry when getDeviceTokenStrict fails with a database error', async () => {
            Platform.OS = 'android';
            const pushProvider: typeof import('./push_provider') = require('./push_provider');
            pushProvider.resetDeviceTokenSyncState();
            pushNotifications.cleanup();

            jest.mocked(getDeviceTokenStrict).
                mockRejectedValueOnce(new Error('app db locked')).
                mockResolvedValueOnce('android_rn-v2:old-token');
            const seedSpy = jest.spyOn(pushProvider, 'seedLegacyServerDeviceTokens').mockResolvedValue(true);
            const syncSpy = jest.spyOn(pushProvider, 'syncDeviceTokenWithServers').mockResolvedValue();

            // First attempt: strict read fails -> MUST NOT assume empty or overwrite global token.
            await pushNotifications.registerDeviceToken(Device.PUSH_NOTIFY_HUAWEI_REACT_NATIVE, 'hms-new-token', 3);
            expect(seedSpy).not.toHaveBeenCalled();
            expect(storeDeviceToken).not.toHaveBeenCalled();
            expect(syncSpy).not.toHaveBeenCalled();

            // Retry with same sequence once DB read recovers -> seeds old token, stores new token, syncs.
            await pushNotifications.registerDeviceToken(Device.PUSH_NOTIFY_HUAWEI_REACT_NATIVE, 'hms-new-token', 3);
            expect(seedSpy).toHaveBeenCalledWith('android_rn-v2:old-token');
            expect(storeDeviceToken).toHaveBeenCalledWith('huawei_rn-v2:hms-new-token');
            expect(syncSpy).toHaveBeenCalledWith('huawei_rn-v2:hms-new-token');

            seedSpy.mockRestore();
            syncSpy.mockRestore();
            pushNotifications.cleanup();
        });

        it('should keep a transiently failed registration pending and retry it on reconnect without letting stale sequences overwrite newer ones', async () => {
            Platform.OS = 'android';
            const pushProvider: typeof import('./push_provider') = require('./push_provider');
            pushProvider.resetDeviceTokenSyncState();
            pushNotifications.cleanup();

            jest.mocked(getDeviceTokenStrict).
                mockRejectedValueOnce(new Error('transient app db lock')).
                mockResolvedValue('android_rn-v2:old-token');
            const seedSpy = jest.spyOn(pushProvider, 'seedLegacyServerDeviceTokens').mockResolvedValue(true);
            const syncSpy = jest.spyOn(pushProvider, 'syncDeviceTokenWithServers').mockResolvedValue();
            jest.mocked(storeDeviceToken).mockResolvedValue([]);

            // 1. Sequence 2 fails strict read -> kept pending, global token not overwritten.
            await pushNotifications.registerDeviceToken(Device.PUSH_NOTIFY_HUAWEI_REACT_NATIVE, 'hms-token-2', 2);
            expect(storeDeviceToken).not.toHaveBeenCalled();
            expect(syncSpy).not.toHaveBeenCalled();

            // 2. Reconnect trigger (flushPendingDeviceTokenSync) retries pending sequence 2 once DB recovers.
            await pushProvider.flushPendingDeviceTokenSync('https://chat.example.com');
            expect(seedSpy).toHaveBeenCalledWith('android_rn-v2:old-token');
            expect(storeDeviceToken).toHaveBeenCalledWith('huawei_rn-v2:hms-token-2');
            expect(syncSpy).toHaveBeenCalledWith('huawei_rn-v2:hms-token-2');

            // 3. After succeeding, a subsequent reconnect does NOT re-run registration (no busy loop).
            jest.mocked(storeDeviceToken).mockClear();
            syncSpy.mockClear();
            await pushProvider.flushPendingDeviceTokenSync('https://chat.example.com');
            expect(storeDeviceToken).not.toHaveBeenCalled();

            // 4. If seq 3 fails and then newer seq 4 succeeds, reconnect MUST NOT replay stale seq 3.
            jest.mocked(getDeviceTokenStrict).mockResolvedValue('huawei_rn-v2:hms-token-2');
            jest.mocked(storeDeviceToken).
                mockResolvedValueOnce({error: new Error('disk full')}).
                mockResolvedValueOnce([]);
            await pushNotifications.registerDeviceToken(Device.PUSH_NOTIFY_HUAWEI_REACT_NATIVE, 'hms-token-3', 3);
            expect(syncSpy).not.toHaveBeenCalled();

            await pushNotifications.registerDeviceToken(Device.PUSH_NOTIFY_HUAWEI_REACT_NATIVE, 'hms-token-4', 4);
            expect(syncSpy).toHaveBeenLastCalledWith('huawei_rn-v2:hms-token-4');

            syncSpy.mockClear();
            jest.mocked(storeDeviceToken).mockClear();
            await pushProvider.flushPendingDeviceTokenSync('https://chat.example.com');
            expect(storeDeviceToken).not.toHaveBeenCalled();
            expect(syncSpy).not.toHaveBeenCalled();

            seedSpy.mockRestore();
            syncSpy.mockRestore();
            pushNotifications.cleanup();
        });

        it('should not let a queued unsequenced retry of failed A overwrite live unsequenced B awaiting storage', async () => {
            Platform.OS = 'ios';
            const pushProvider: typeof import('./push_provider') = require('./push_provider');
            pushProvider.resetDeviceTokenSyncState();
            pushNotifications.cleanup();

            const persisted: string[] = [];
            const synced: string[] = [];
            let storedToken = '';
            jest.mocked(getDeviceTokenStrict).mockImplementation(async () => storedToken);
            const syncSpy = jest.spyOn(pushProvider, 'syncDeviceTokenWithServers').mockImplementation(async (tok: string) => {
                synced.push(tok);
            });

            // 1. Unsequenced APNs registration A fails storage -> stored as pending.
            jest.mocked(storeDeviceToken).mockResolvedValueOnce({error: new Error('transient write failure')});
            await pushNotifications.registerDeviceToken(Device.PUSH_NOTIFY_APPLE_REACT_NATIVE, 'apns-token-A');
            expect(persisted).toEqual([]);
            expect(synced).toEqual([]);

            // 2. Live unsequenced registration B begins and suspends awaiting storeDeviceToken.
            let resolveStoreB!: () => void;
            const deferredStoreB = new Promise<void>((resolve) => {
                resolveStoreB = resolve;
            });
            jest.mocked(storeDeviceToken).mockImplementation(async (nextToken: string) => {
                if (nextToken === 'apple_rn-v2:apns-token-B') {
                    await deferredStoreB;
                }
                persisted.push(nextToken);
                storedToken = nextToken;
                return [];
            });

            const liveBPromise = pushNotifications.registerDeviceToken(Device.PUSH_NOTIFY_APPLE_REACT_NATIVE, 'apns-token-B');
            await new Promise((resolve) => setImmediate(resolve));

            // 3. Reconnect/foreground trigger fires while B is still awaiting storage.
            const retryPromise = pushProvider.flushPendingDeviceTokenSync('https://chat.example.com');

            resolveStoreB();
            await Promise.all([liveBPromise, retryPromise]);

            // B must persist and sync exactly once; stale pending A must never execute after B.
            expect(persisted).toEqual(['apple_rn-v2:apns-token-B']);
            expect(synced).toEqual(['apple_rn-v2:apns-token-B']);
            expect(storedToken).toBe('apple_rn-v2:apns-token-B');

            syncSpy.mockRestore();
            pushNotifications.cleanup();
        });

        it('should keep lastAndroidTokenSequence monotonic after seq2 fails so delayed seq1 never persists or syncs before seq2 retry', async () => {
            Platform.OS = 'android';
            const pushProvider: typeof import('./push_provider') = require('./push_provider');
            pushProvider.resetDeviceTokenSyncState();
            pushNotifications.cleanup();

            const persisted: string[] = [];
            const synced: string[] = [];
            let storedToken = 'android_rn-v2:old-token';
            jest.mocked(getDeviceTokenStrict).mockImplementation(async () => storedToken);
            const seedSpy = jest.spyOn(pushProvider, 'seedLegacyServerDeviceTokens').mockResolvedValue(true);
            const syncSpy = jest.spyOn(pushProvider, 'syncDeviceTokenWithServers').mockImplementation(async (tok: string) => {
                synced.push(tok);
            });
            jest.mocked(storeDeviceToken).
                mockResolvedValueOnce({error: new Error('transient sqlite error')}).
                mockImplementation(async (nextToken: string) => {
                    persisted.push(nextToken);
                    storedToken = nextToken;
                    return [];
                });

            // 1. Newer seq2 (token-B) fails transiently -> remains pending; monotonic sequence stays 2.
            await pushNotifications.registerDeviceToken(Device.PUSH_NOTIFY_HUAWEI_REACT_NATIVE, 'hms-token-B', 2);
            expect(persisted).toEqual([]);
            expect(synced).toEqual([]);

            // 2. Delayed native register() resolution seq1 (token-A) arrives before retry -> MUST be rejected.
            await pushNotifications.registerDeviceToken(Device.PUSH_NOTIFY_HUAWEI_REACT_NATIVE, 'hms-token-A', 1);
            expect(persisted).toEqual([]);
            expect(synced).toEqual([]);
            expect(storedToken).toBe('android_rn-v2:old-token');

            // 3. Reconnect retries pending seq2 (token-B) -> succeeds once and never replays seq1.
            await pushProvider.flushPendingDeviceTokenSync('https://chat.example.com');
            expect(persisted).toEqual(['huawei_rn-v2:hms-token-B']);
            expect(synced).toEqual(['huawei_rn-v2:hms-token-B']);
            expect(storedToken).toBe('huawei_rn-v2:hms-token-B');

            seedSpy.mockRestore();
            syncSpy.mockRestore();
            pushNotifications.cleanup();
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

        it('should abort SERVER_LOGOUT when active account switches A -> B while audit enqueue is pending', async () => {
            const {getCurrentUserId} = require('@queries/servers/system');
            const originalServerDatabases = DatabaseManager.serverDatabases;
            DatabaseManager.serverDatabases = {
                [SERVER_URL]: {database: {}} as any,
            };

            let activeUserId = 'user-A';
            jest.mocked(getCurrentUserId).mockImplementation(async () => activeUserId);
            jest.mocked(EphemeralModeManager.isEphemeralModeEnabled).mockReturnValue(true);

            let resolveAudit!: (id: string) => void;
            const deferredAudit = new Promise<string>((resolve) => {
                resolveAudit = resolve;
            });
            jest.mocked(enqueueAuditEvent).mockReturnValueOnce(deferredAudit);

            const notification = {
                payload: {
                    server_url: SERVER_URL,
                    signature: 'sig-wipe-userA',
                    verified_session_user_id: 'user-A',
                },
                userInteraction: false,
            };

            const pendingHandler = pushNotifications.handleSessionNotification(notification as any);
            await new Promise((resolve) => setImmediate(resolve));
            expect(enqueueAuditEvent).toHaveBeenCalledTimes(1);

            // Account switches from user-A to user-B on the SAME serverUrl while audit enqueue is pending.
            activeUserId = 'user-B';
            resolveAudit('audit-evt-stale');
            await pendingHandler;

            expect(DeviceEventEmitter.emit).not.toHaveBeenCalledWith(Events.SERVER_LOGOUT, expect.anything());
            expect(attachAuditEventErrorReason).toHaveBeenCalledWith(
                SERVER_URL,
                'audit-evt-stale',
                'session wipe aborted: active account changed',
            );
            DatabaseManager.serverDatabases = originalServerDatabases;
        });

        it('should emit SERVER_LOGOUT with verified expectedUserId when current user still matches', async () => {
            const {getCurrentUserId} = require('@queries/servers/system');
            const originalServerDatabases = DatabaseManager.serverDatabases;
            DatabaseManager.serverDatabases = {
                [SERVER_URL]: {database: {}} as any,
            };

            jest.mocked(getCurrentUserId).mockResolvedValue('user-A');
            jest.mocked(EphemeralModeManager.isEphemeralModeEnabled).mockReturnValue(true);
            jest.mocked(enqueueAuditEvent).mockResolvedValueOnce('audit-evt-valid');

            const notification = {
                payload: {
                    server_url: SERVER_URL,
                    signature: 'sig-wipe-userA',
                    verified_session_user_id: 'user-A',
                },
                userInteraction: false,
            };

            await pushNotifications.handleSessionNotification(notification as any);

            expect(DeviceEventEmitter.emit).toHaveBeenCalledWith(Events.SERVER_LOGOUT, {
                serverUrl: SERVER_URL,
                auditEventId: 'audit-evt-valid',
                expectedUserId: 'user-A',
                expectedLifecycleEpoch: 0,
                expectedCredentialEpoch: 0,
            });
            DatabaseManager.serverDatabases = originalServerDatabases;
        });

        it('should fail closed and skip SERVER_LOGOUT when getCurrentUserId returns empty string during transition', async () => {
            const {getCurrentUserId} = require('@queries/servers/system');
            const originalServerDatabases = DatabaseManager.serverDatabases;
            DatabaseManager.serverDatabases = {
                [SERVER_URL]: {database: {id: 'db-transition'}} as any,
            };

            jest.mocked(getCurrentUserId).mockResolvedValue('');

            const notification = {
                payload: {
                    server_url: SERVER_URL,
                    signature: 'sig-wipe-userA',
                    verified_session_user_id: 'user-A',
                },
                userInteraction: false,
            };

            await pushNotifications.handleSessionNotification(notification as any);

            expect(DeviceEventEmitter.emit).not.toHaveBeenCalledWith(Events.SERVER_LOGOUT, expect.anything());
            expect(enqueueAuditEvent).not.toHaveBeenCalled();
            expect(attachAuditEventErrorReason).not.toHaveBeenCalled();
            DatabaseManager.serverDatabases = originalServerDatabases;
        });

        it('should bind Android signed remote SESSION_EXPIRED interaction to recipient/epochs, reject unverified remote interaction, and preserve confirmed local expiry', async () => {
            Platform.OS = 'android';
            const {getCurrentUserId} = require('@queries/servers/system');
            const originalServerDatabases = DatabaseManager.serverDatabases;
            const dbA = {id: 'db-A'} as any;
            DatabaseManager.serverDatabases = {
                [SERVER_URL]: {database: dbA} as any,
            };
            jest.mocked(EphemeralModeManager.isEphemeralModeEnabled).mockReturnValue(true);

            // 1. Silent Android session notification without native-verified signed recipient -> MUST NOT wipe or enqueue audit.
            await pushNotifications.handleSessionNotification({
                payload: {
                    server_url: SERVER_URL,
                    signature: 'ordinary-push-sig-without-user-id',
                },
                userInteraction: false,
            } as any);
            expect(DeviceEventEmitter.emit).not.toHaveBeenCalledWith(Events.SERVER_LOGOUT, expect.anything());
            expect(enqueueAuditEvent).not.toHaveBeenCalled();

            // 2. Unverified Android remote/compatibility interaction (no verified_session_user_id, has server_id) -> REJECTED.
            await pushNotifications.handleSessionNotification({
                payload: {
                    server_url: SERVER_URL,
                    server_id: 'srv-1',
                },
                userInteraction: true,
            } as any);
            expect(DeviceEventEmitter.emit).not.toHaveBeenCalledWith(Events.SESSION_EXPIRED, expect.anything());

            // 3. Signed remote Android interaction carries verified recipient + epochs on SESSION_EXPIRED.
            jest.mocked(getCurrentUserId).mockResolvedValue('user-A');
            await pushNotifications.handleSessionNotification({
                payload: {
                    server_url: SERVER_URL,
                    verified_session_user_id: 'user-A',
                },
                userInteraction: true,
            } as any);
            expect(DeviceEventEmitter.emit).toHaveBeenCalledWith(Events.SESSION_EXPIRED, {
                serverUrl: SERVER_URL,
                expectedUserId: 'user-A',
                expectedLifecycleEpoch: 0,
                expectedCredentialEpoch: 0,
            });

            // 4. Confirmed local scheduled expiry (ack_id === serverUrl, no signature/server_id, matching local DB record) still works.
            jest.mocked(DeviceEventEmitter.emit).mockClear();
            jest.mocked(getExpiredSession).mockResolvedValueOnce({id: 'sess-1', notificationId: '42', expiresAt: 1000} as any);
            await pushNotifications.handleSessionNotification({
                payload: {
                    server_url: SERVER_URL,
                    ack_id: SERVER_URL,
                },
                userInteraction: true,
            } as any);
            expect(DeviceEventEmitter.emit).toHaveBeenCalledWith(Events.SESSION_EXPIRED, SERVER_URL);

            DatabaseManager.serverDatabases = originalServerDatabases;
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
