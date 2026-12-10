// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import CookieManager from '@preeternal/react-native-cookie-manager';
import {AppState, DeviceEventEmitter, Platform} from 'react-native';

import {attachAuditEventErrorReason} from '@actions/local/ephemeral_mode/audit_queue';
import {cancelAllSessionNotifications} from '@actions/local/session';
import {flushAuditQueue} from '@actions/remote/ephemeral_mode';
import {logout, scheduleSessionNotification} from '@actions/remote/session';
import {Events} from '@constants';
import DatabaseManager from '@database/manager';
import {getAllServerCredentials, getServerCredentialEpoch, getServerCredentials, removeServerCredentials} from '@init/credentials';
import {determineRouteFromLaunchProps} from '@init/launch';
import PushNotifications from '@init/push_notifications';
import EphemeralModeManager from '@managers/ephemeral_mode_manager';
import IntuneManager from '@managers/intune_manager';
import NetworkManager from '@managers/network_manager';
import SecurityManager from '@managers/security_manager';
import SessionAttributesManager from '@managers/session_attributes_manager';
import WebsocketManager from '@managers/websocket_manager';
import {queryGlobalValue} from '@queries/app/global';
import {getAllServers, getServerDisplayName} from '@queries/app/servers';
import {getCurrentUserId, getExpiredSession} from '@queries/servers/system';
import TestHelper from '@test/test_helper';
import {deleteFileCache, deleteFileCacheByDir} from '@utils/file';
import {isMainActivity} from '@utils/helpers';

import {SessionManagerSingleton as SessionManagerClass} from './session_manager';

import type {Query} from '@nozbe/watermelondb';
import type GlobalModel from '@typings/database/models/app/global';

jest.mock('@react-native-community/netinfo', () => {
    const actual = jest.requireActual('@react-native-community/netinfo');
    return {
        ...actual,
        __esModule: true,
        default: {
            ...actual.default,
            fetch: jest.fn().mockResolvedValue({isInternetReachable: false}),
            addEventListener: jest.fn(() => jest.fn()),
        },
        fetch: jest.fn().mockResolvedValue({isInternetReachable: false}),
    };
});
jest.mock('@preeternal/react-native-cookie-manager', () => ({
    get: jest.fn(),
    clearByName: jest.fn(),
    flush: jest.fn(),
}));
jest.mock('expo-image');
jest.mock('@actions/app/global');
jest.mock('@actions/remote/session');
jest.mock('@database/manager', () => ({
    getActiveServerUrl: jest.fn(),
    getActiveServerDisplayName: jest.fn(),
    getServerDatabaseAndOperator: jest.fn(),
    getServerLifecycleEpoch: jest.fn(() => 0),
    destroyServerDatabase: jest.fn(),
    deleteServerDatabase: jest.fn(),
    serverDatabases: {},
}));
jest.mock('@i18n');
jest.mock('@actions/local/session', () => {
    const actual = jest.requireActual('@actions/local/session');
    return {
        ...actual,
        cancelAllSessionNotifications: jest.fn(),
    };
});
jest.mock('@actions/local/ephemeral_mode/audit_queue', () => ({
    attachAuditEventErrorReason: jest.fn(),
}));
jest.mock('@actions/remote/ephemeral_mode', () => ({
    flushAuditQueue: jest.fn(),
}));
jest.mock('@init/credentials');
jest.mock('@init/launch');
jest.mock('@init/push_notifications');
jest.mock('@managers/intune_manager', () => ({
    __esModule: true,
    default: {
        unenrollServer: jest.fn().mockResolvedValue(undefined),
        subscribeToPolicyChanges: jest.fn().mockReturnValue({remove: jest.fn()}),
        subscribeToEnrollmentChanges: jest.fn().mockReturnValue({remove: jest.fn()}),
        subscribeToWipeRequests: jest.fn().mockReturnValue({remove: jest.fn()}),
        subscribeToAuthRequired: jest.fn().mockReturnValue({remove: jest.fn()}),
        subscribeToConditionalLaunchBlocked: jest.fn().mockReturnValue({remove: jest.fn()}),
        subscribeToIdentitySwitchRequired: jest.fn().mockReturnValue({remove: jest.fn()}),
        subscribeToComplianceFailed: jest.fn().mockReturnValue({remove: jest.fn()}),
    },
}));
jest.mock('@managers/network_manager');
jest.mock('@managers/ephemeral_mode_manager');
jest.mock('@managers/security_manager');
jest.mock('@managers/session_attributes_manager');
jest.mock('@managers/websocket_manager');
jest.mock('@queries/app/global', () => ({
    queryGlobalValue: jest.fn(),
    storeGlobal: jest.fn(),
}));
jest.mock('@queries/app/servers');
jest.mock('@queries/servers/system', () => ({
    getCurrentUserId: jest.fn(),
    getExpiredSession: jest.fn(),
}));
jest.mock('@queries/servers/user');
jest.mock('@screens/navigation');
jest.mock('@store/ephemeral_store');
jest.mock('@utils/file');
jest.mock('@utils/helpers');

describe('SessionManager', () => {
    const mockServerUrl = 'https://example.com';
    const mockServerDisplayName = 'Example Server';
    let appStateCallback: ((state: string) => void) | undefined;
    let SessionManager: SessionManagerClass;

    jest.mocked(isMainActivity).mockReturnValue(true);

    jest.mocked(DatabaseManager.getActiveServerUrl).mockResolvedValue(mockServerUrl);
    jest.mocked(DatabaseManager.getActiveServerDisplayName).mockResolvedValue(mockServerDisplayName);

    (CookieManager.get as jest.Mock).mockResolvedValue({
        cookie1: {name: 'cookie1'},
        cookie2: {name: 'cookie2'},
    });

    jest.mocked(getAllServerCredentials).mockResolvedValue([{serverUrl: mockServerUrl, userId: 'user_id', token: 'token'}]);
    jest.mocked(getAllServers).mockResolvedValue([]);
    jest.mocked(getServerDisplayName).mockResolvedValue(mockServerDisplayName);

    // Mock queryGlobalValue to return a resolved promise for cache migration check
    jest.mocked(queryGlobalValue).mockReturnValue({
        fetch: jest.fn().mockResolvedValue([{value: true}]),
    } as unknown as Query<GlobalModel>);

    beforeEach(() => {
        jest.clearAllMocks();

        // Remove any listeners registered at module import time by the default
        // SessionManager singleton so isolated `jest -t` runs only hit the test instance.
        DeviceEventEmitter.removeAllListeners(Events.SERVER_LOGOUT);
        DeviceEventEmitter.removeAllListeners(Events.SESSION_EXPIRED);

        AppState.currentState = 'active';
        Platform.OS = 'ios';

        jest.mocked(DatabaseManager.getServerLifecycleEpoch).mockReturnValue(0);
        jest.mocked(getServerCredentialEpoch).mockReturnValue(0);
        jest.mocked(getServerCredentials).mockResolvedValue(null);
        jest.mocked(determineRouteFromLaunchProps).mockResolvedValue({route: '/', params: {}});

        // Reset queryGlobalValue mock to return cache migration as done
        jest.mocked(queryGlobalValue).mockReturnValue({
            fetch: jest.fn().mockResolvedValue([{value: true}]),
        } as unknown as Query<GlobalModel>);

        (AppState.addEventListener as jest.Mock).mockImplementation((event, callback) => {
            if (event === 'change' || event === 'focus' || event === 'blur') {
                appStateCallback = callback;
            }
            return {remove: jest.fn()};
        });

        SessionManager = new SessionManagerClass();
    });

    afterEach(() => {
        // Clear all timers to prevent Jest from hanging
        jest.clearAllTimers();

        // Remove all event listeners
        DeviceEventEmitter.removeAllListeners(Events.SERVER_LOGOUT);
        DeviceEventEmitter.removeAllListeners(Events.SESSION_EXPIRED);
    });

    describe('constructor', () => {
        it('should construct with Android correctly', async () => {
            Platform.OS = 'android';
            const manager = new SessionManagerClass();
            expect(manager).toBeDefined();
            expect(AppState.addEventListener).toHaveBeenCalledWith('blur', expect.any(Function));
            expect(AppState.addEventListener).toHaveBeenCalledWith('focus', expect.any(Function));
        });
    });

    describe('initialization', () => {
        it('should initialize correctly', async () => {
            SessionManager.init();
            expect(cancelAllSessionNotifications).toHaveBeenCalled();
        });

        it('should delete legacy cache on first init', async () => {
            // Mock cache migration as not done
            jest.mocked(queryGlobalValue).mockReturnValueOnce({
                fetch: jest.fn().mockResolvedValue([]),
            } as unknown as Query<GlobalModel>);

            SessionManager.init();

            // Wait for the async promise chain to complete
            await new Promise((resolve) => setImmediate(resolve));

            expect(deleteFileCacheByDir).toHaveBeenCalledWith('com.hackemist.SDImageCache');
        });

        it('should not delete legacy cache if migration already done', async () => {
            // Mock cache migration as already done
            jest.mocked(queryGlobalValue).mockReturnValueOnce({
                fetch: jest.fn().mockResolvedValue([{value: true}]),
            } as unknown as Query<GlobalModel>);

            SessionManager.init();

            // Wait for the async promise chain to complete
            await new Promise((resolve) => setImmediate(resolve));
            await new Promise((resolve) => setImmediate(resolve));

            expect(deleteFileCacheByDir).not.toHaveBeenCalledWith('com.hackemist.SDImageCache');
        });
    });

    describe('session termination', () => {
        it('should handle logout correctly', async () => {
            const event = {serverUrl: mockServerUrl, removeServer: true};
            DeviceEventEmitter.emit(Events.SERVER_LOGOUT, event);

            await TestHelper.wait(50);

            expect(removeServerCredentials).toHaveBeenCalledWith(mockServerUrl);
            expect(PushNotifications.removeServerNotifications).toHaveBeenCalledWith(mockServerUrl);
            expect(NetworkManager.invalidateClient).toHaveBeenCalledWith(mockServerUrl);
            expect(WebsocketManager.invalidateClient).toHaveBeenCalledWith(mockServerUrl);
            expect(SecurityManager.removeServer).toHaveBeenCalledWith(mockServerUrl);
            expect(EphemeralModeManager.removeServer).toHaveBeenCalledWith(mockServerUrl);
            expect(SessionAttributesManager.removeServer).toHaveBeenCalledWith(mockServerUrl);
            expect(IntuneManager.unenrollServer).toHaveBeenCalledWith(mockServerUrl, false);

            // No auditEventId on this event (a non-push-triggered logout) — still
            // flushes opportunistically, but has nothing to attach a reason to.
            expect(flushAuditQueue).toHaveBeenCalledWith(mockServerUrl);
            expect(attachAuditEventErrorReason).not.toHaveBeenCalled();
        });

        it('should handle session expiration', async () => {
            DeviceEventEmitter.emit(Events.SESSION_EXPIRED, mockServerUrl);

            await TestHelper.wait(50);

            expect(logout).toHaveBeenCalledWith(mockServerUrl, undefined, {skipEvents: true, skipServerLogout: true});
            expect(SecurityManager.removeServer).toHaveBeenCalledWith(mockServerUrl);
            expect(EphemeralModeManager.removeServer).toHaveBeenCalledWith(mockServerUrl);
            expect(SessionAttributesManager.removeServer).toHaveBeenCalledWith(mockServerUrl);
            expect(IntuneManager.unenrollServer).toHaveBeenCalledWith(mockServerUrl, true);
            expect(determineRouteFromLaunchProps).toHaveBeenCalled();
        });

        it('should flush the audit queue without attaching a reason when a push-triggered logout succeeds', async () => {
            const event = {serverUrl: mockServerUrl, auditEventId: 'audit-evt-1'};
            DeviceEventEmitter.emit(Events.SERVER_LOGOUT, event);

            await TestHelper.wait(50);

            expect(flushAuditQueue).toHaveBeenCalledWith(mockServerUrl);
            expect(attachAuditEventErrorReason).not.toHaveBeenCalled();
        });

        it('should attach a reason naming the failed operation before flushing when a push-triggered logout fails', async () => {
            jest.mocked(DatabaseManager.deleteServerDatabase).mockRejectedValueOnce(new Error('database is locked'));

            const event = {serverUrl: mockServerUrl, auditEventId: 'audit-evt-1'};
            DeviceEventEmitter.emit(Events.SERVER_LOGOUT, event);

            await TestHelper.wait(50);

            expect(attachAuditEventErrorReason).toHaveBeenCalledWith(mockServerUrl, 'audit-evt-1', 'terminateSession failed: databaseOperation');
            expect(flushAuditQueue).toHaveBeenCalledWith(mockServerUrl);
        });
    });

    describe('app state changes', () => {
        beforeEach(() => {
            SessionManager.init();
        });

        it('should handle active state', async () => {
            expect(appStateCallback).toBeDefined();
            if (appStateCallback) {
                jest.useFakeTimers();
                appStateCallback('active');
                expect(cancelAllSessionNotifications).toHaveBeenCalled();
                jest.useRealTimers();
            }
        });

        it('should handle inactive state', async () => {
            expect(appStateCallback).toBeDefined();
            if (appStateCallback) {
                appStateCallback('inactive');
                await TestHelper.wait(50);
                expect(scheduleSessionNotification).toHaveBeenCalled();
            }
        });
    });

    describe('cleanup operations', () => {
        beforeEach(() => {
            const mockCookies = {
                cookie1: {name: 'cookie1'},
                cookie2: {name: 'cookie2'},
            };
            (CookieManager.get as jest.Mock).mockResolvedValue(mockCookies);
            SessionManager.init();
        });

        it('should clear cookies correctly - iOS', async () => {
            Platform.OS = 'ios';
            DeviceEventEmitter.emit(Events.SERVER_LOGOUT, {
                serverUrl: mockServerUrl,
                removeServer: true,
            });

            await TestHelper.wait(450);

            expect(CookieManager.clearByName).toHaveBeenCalledWith(mockServerUrl, 'cookie1', false);
            expect(CookieManager.clearByName).toHaveBeenCalledWith(mockServerUrl, 'cookie2', false);
        });

        it('should clear cookies correctly - Android', async () => {
            Platform.OS = 'android';
            DeviceEventEmitter.emit(Events.SERVER_LOGOUT, {
                serverUrl: mockServerUrl,
                removeServer: true,
            });

            await TestHelper.wait(50);

            expect(CookieManager.flush).toHaveBeenCalled();
        });

        it('should clear file caches', async () => {
            DeviceEventEmitter.emit(Events.SERVER_LOGOUT, {
                serverUrl: mockServerUrl,
                removeServer: true,
            });

            await TestHelper.wait(50);

            expect(deleteFileCache).toHaveBeenCalledWith(mockServerUrl);
            expect(deleteFileCacheByDir).toHaveBeenCalledWith('mmPasteInput');
            expect(deleteFileCacheByDir).toHaveBeenCalledWith('thumbnails');
        });

        it('should abort logout when active account switches A -> B while unenrollServer is pending', async () => {
            const originalServerDatabases = DatabaseManager.serverDatabases;
            DatabaseManager.serverDatabases = {
                [mockServerUrl]: {database: {}} as any,
            };

            let activeUserId = 'user-A';
            jest.mocked(getCurrentUserId).mockImplementation(async () => activeUserId);

            let resolveUnenroll!: () => void;
            const deferredUnenroll = new Promise<void>((resolve) => {
                resolveUnenroll = resolve;
            });
            jest.mocked(IntuneManager.unenrollServer).mockReturnValueOnce(deferredUnenroll);

            DeviceEventEmitter.emit(Events.SERVER_LOGOUT, {
                serverUrl: mockServerUrl,
                removeServer: false,
                expectedUserId: 'user-A',
            });

            await TestHelper.wait(20);
            expect(IntuneManager.unenrollServer).toHaveBeenCalledWith(mockServerUrl, false);

            // Account switches from user-A to user-B on the same URL before terminateSession executes.
            activeUserId = 'user-B';
            resolveUnenroll();
            await TestHelper.wait(50);

            expect(DatabaseManager.deleteServerDatabase).not.toHaveBeenCalled();
            expect(DatabaseManager.destroyServerDatabase).not.toHaveBeenCalled();
            expect(SecurityManager.removeServer).not.toHaveBeenCalled();

            DatabaseManager.serverDatabases = originalServerDatabases;
        });

        it('should abort inside terminateSession teardown when account B signs in after removeServerCredentials', async () => {
            const originalServerDatabases = DatabaseManager.serverDatabases;
            const dbA = {id: 'db-A'} as any;
            const dbB = {id: 'db-B'} as any;
            DatabaseManager.serverDatabases = {
                [mockServerUrl]: {database: dbA} as any,
            };
            jest.mocked(DatabaseManager.getServerDatabaseAndOperator).mockImplementation((url) => DatabaseManager.serverDatabases[url] as any);

            let activeUserId = 'user-A';
            let activeToken: string | null = 'token-A';
            let lifecycleEpoch = 1;
            let credentialEpoch = 1;

            jest.mocked(getCurrentUserId).mockImplementation(async () => activeUserId);
            jest.mocked(DatabaseManager.getServerLifecycleEpoch).mockImplementation(() => lifecycleEpoch);
            jest.mocked(getServerCredentialEpoch).mockImplementation(() => credentialEpoch);
            jest.mocked(getServerCredentials).mockImplementation(async () => (activeToken ? {serverUrl: mockServerUrl, userId: activeToken, token: activeToken} : null));
            jest.mocked(removeServerCredentials).mockImplementation(async () => {
                activeToken = null;
                return true;
            });

            let resolveWebsocketClose!: () => void;
            const deferredWebsocketClose = new Promise<void>((resolve) => {
                resolveWebsocketClose = resolve;
            });
            jest.mocked(WebsocketManager.invalidateClient).mockReturnValueOnce(deferredWebsocketClose);

            DeviceEventEmitter.emit(Events.SERVER_LOGOUT, {
                serverUrl: mockServerUrl,
                removeServer: false,
                auditEventId: 'audit-aborted-1',
                expectedUserId: 'user-A',
            });

            await TestHelper.wait(30);
            expect(removeServerCredentials).toHaveBeenCalledWith(mockServerUrl, 1);
            expect(WebsocketManager.invalidateClient).toHaveBeenCalledWith(mockServerUrl);

            // Simulate concurrent sign-in as user-B on the same URL (e.g. Add Server or magic link)
            // after removeServerCredentials cleared A's credentials while teardown is still awaiting websocket close.
            credentialEpoch = 2;
            activeToken = 'token-B';
            lifecycleEpoch = 2;
            DatabaseManager.serverDatabases[mockServerUrl] = {database: dbB} as any;
            activeUserId = 'user-B';

            resolveWebsocketClose();
            await TestHelper.wait(50);

            expect(DatabaseManager.deleteServerDatabase).not.toHaveBeenCalled();
            expect(DatabaseManager.destroyServerDatabase).not.toHaveBeenCalled();
            expect(CookieManager.clearByName).not.toHaveBeenCalled();
            expect(CookieManager.flush).not.toHaveBeenCalled();
            expect(deleteFileCache).not.toHaveBeenCalled();
            expect(SecurityManager.removeServer).not.toHaveBeenCalled();
            expect(EphemeralModeManager.removeServer).not.toHaveBeenCalled();
            expect(SessionAttributesManager.removeServer).not.toHaveBeenCalled();
            expect(attachAuditEventErrorReason).toHaveBeenCalledWith(
                mockServerUrl,
                'audit-aborted-1',
                'session wipe aborted: active account changed',
            );

            DatabaseManager.serverDatabases = originalServerDatabases;
        });

        it('should abort before removeServerCredentials when account B signs in during cancelSessionNotification', async () => {
            const originalServerDatabases = DatabaseManager.serverDatabases;
            const dbA = {id: 'db-A'} as any;
            const dbB = {id: 'db-B'} as any;
            DatabaseManager.serverDatabases = {
                [mockServerUrl]: {database: dbA} as any,
            };
            jest.mocked(DatabaseManager.getServerDatabaseAndOperator).mockImplementation((url) => DatabaseManager.serverDatabases[url] as any);

            let activeUserId = 'user-A';
            let activeToken = 'token-A';
            let credentialEpoch = 1;
            let lifecycleEpoch = 1;

            jest.mocked(getCurrentUserId).mockImplementation(async () => activeUserId);
            jest.mocked(DatabaseManager.getServerLifecycleEpoch).mockImplementation(() => lifecycleEpoch);
            jest.mocked(getServerCredentialEpoch).mockImplementation(() => credentialEpoch);
            jest.mocked(getServerCredentials).mockImplementation(async () => ({serverUrl: mockServerUrl, userId: activeToken, token: activeToken}));

            let resolveExpiredSession!: () => void;
            const deferredExpiredSession = new Promise<undefined>((resolve) => {
                resolveExpiredSession = () => resolve(undefined);
            });
            jest.mocked(getExpiredSession).mockReturnValueOnce(deferredExpiredSession as any);

            DeviceEventEmitter.emit(Events.SERVER_LOGOUT, {
                serverUrl: mockServerUrl,
                removeServer: false,
                expectedUserId: 'user-A',
            });

            await TestHelper.wait(30);
            expect(getExpiredSession).toHaveBeenCalledWith(dbA);

            // Concurrent guest magic-link sign-in replaces credentials and DB while cancelSessionNotification is pending.
            credentialEpoch = 2;
            activeToken = 'token-B';
            lifecycleEpoch = 2;
            DatabaseManager.serverDatabases[mockServerUrl] = {database: dbB} as any;
            activeUserId = '';

            resolveExpiredSession();
            await TestHelper.wait(50);

            expect(removeServerCredentials).not.toHaveBeenCalled();
            expect(DatabaseManager.deleteServerDatabase).not.toHaveBeenCalled();
            expect(SecurityManager.removeServer).not.toHaveBeenCalled();

            DatabaseManager.serverDatabases = originalServerDatabases;
        });

        it('should fail closed and skip wipe when getCurrentUserId returns empty string during transition', async () => {
            const originalServerDatabases = DatabaseManager.serverDatabases;
            DatabaseManager.serverDatabases = {
                [mockServerUrl]: {database: {id: 'db-transition'}} as any,
            };
            jest.mocked(getCurrentUserId).mockResolvedValue('');

            DeviceEventEmitter.emit(Events.SERVER_LOGOUT, {
                serverUrl: mockServerUrl,
                removeServer: false,
                expectedUserId: 'user-A',
            });

            await TestHelper.wait(50);

            expect(removeServerCredentials).not.toHaveBeenCalled();
            expect(DatabaseManager.deleteServerDatabase).not.toHaveBeenCalled();
            expect(SecurityManager.removeServer).not.toHaveBeenCalled();

            DatabaseManager.serverDatabases = originalServerDatabases;
        });

        it('should still terminate session when verified expectedUserId matches the active user', async () => {
            const originalServerDatabases = DatabaseManager.serverDatabases;
            const dbA = {id: 'db-A'} as any;
            DatabaseManager.serverDatabases = {
                [mockServerUrl]: {database: dbA} as any,
            };

            jest.mocked(getCurrentUserId).mockResolvedValue('user-A');

            DeviceEventEmitter.emit(Events.SERVER_LOGOUT, {
                serverUrl: mockServerUrl,
                removeServer: false,
                expectedUserId: 'user-A',
            });

            await TestHelper.wait(50);

            expect(DatabaseManager.deleteServerDatabase).toHaveBeenCalledWith(mockServerUrl, {
                expectedDatabase: dbA,
                expectedLifecycleEpoch: 0,
            });
            expect(SecurityManager.removeServer).toHaveBeenCalledWith(mockServerUrl);

            DatabaseManager.serverDatabases = originalServerDatabases;
        });

        it('should abort signed SESSION_EXPIRED when active account switches A -> B while logout is pending', async () => {
            const originalServerDatabases = DatabaseManager.serverDatabases;
            const dbA = {id: 'db-A'} as any;
            const dbB = {id: 'db-B'} as any;
            DatabaseManager.serverDatabases = {
                [mockServerUrl]: {database: dbA} as any,
            };

            let activeUserId = 'user-A';
            let lifecycleEpoch = 1;
            let credentialEpoch = 1;
            jest.mocked(getCurrentUserId).mockImplementation(async () => activeUserId);
            jest.mocked(DatabaseManager.getServerLifecycleEpoch).mockImplementation(() => lifecycleEpoch);
            jest.mocked(getServerCredentialEpoch).mockImplementation(() => credentialEpoch);

            let resolveLogout!: () => void;
            const deferredLogout = new Promise<void>((resolve) => {
                resolveLogout = resolve;
            });
            jest.mocked(logout).mockReturnValueOnce(deferredLogout as any);

            DeviceEventEmitter.emit(Events.SESSION_EXPIRED, {
                serverUrl: mockServerUrl,
                expectedUserId: 'user-A',
                expectedLifecycleEpoch: 1,
                expectedCredentialEpoch: 1,
            });

            await TestHelper.wait(20);
            expect(logout).toHaveBeenCalledWith(mockServerUrl, undefined, {skipEvents: true, skipServerLogout: true});

            // Account switches A -> B while onSessionExpired is awaiting logout().
            lifecycleEpoch = 2;
            credentialEpoch = 2;
            DatabaseManager.serverDatabases[mockServerUrl] = {database: dbB} as any;
            activeUserId = 'user-B';

            resolveLogout();
            await TestHelper.wait(50);

            expect(removeServerCredentials).not.toHaveBeenCalled();
            expect(DatabaseManager.deleteServerDatabase).not.toHaveBeenCalled();
            expect(SecurityManager.removeServer).not.toHaveBeenCalled();
            expect(IntuneManager.unenrollServer).not.toHaveBeenCalled();

            DatabaseManager.serverDatabases = originalServerDatabases;
        });

        it('should queue a verified replacement-account wipe while prior teardown is busy, abort A, and execute valid B wipe', async () => {
            const originalServerDatabases = DatabaseManager.serverDatabases;
            const dbA = {id: 'db-A'} as any;
            const dbB = {id: 'db-B'} as any;
            DatabaseManager.serverDatabases = {
                [mockServerUrl]: {database: dbA} as any,
            };
            jest.mocked(DatabaseManager.getServerDatabaseAndOperator).mockImplementation((url) => DatabaseManager.serverDatabases[url] as any);

            let activeUserId = 'user-A';
            let activeToken: string | null = 'token-A';
            let lifecycleEpoch = 1;
            let credentialEpoch = 1;

            jest.mocked(getCurrentUserId).mockImplementation(async () => activeUserId);
            jest.mocked(DatabaseManager.getServerLifecycleEpoch).mockImplementation(() => lifecycleEpoch);
            jest.mocked(getServerCredentialEpoch).mockImplementation(() => credentialEpoch);
            jest.mocked(getServerCredentials).mockImplementation(async () => (activeToken ? {serverUrl: mockServerUrl, userId: activeToken, token: activeToken} : null));
            jest.mocked(removeServerCredentials).mockImplementation(async () => {
                activeToken = null;
                return true;
            });

            let resolveWebsocketCloseA!: () => void;
            const deferredWebsocketCloseA = new Promise<void>((resolve) => {
                resolveWebsocketCloseA = resolve;
            });
            jest.mocked(WebsocketManager.invalidateClient).
                mockReturnValueOnce(deferredWebsocketCloseA).
                mockResolvedValueOnce(undefined);

            // 1. Start verified wipe for user-A; pauses on websocket close.
            DeviceEventEmitter.emit(Events.SERVER_LOGOUT, {
                serverUrl: mockServerUrl,
                removeServer: false,
                auditEventId: 'audit-A',
                expectedUserId: 'user-A',
                expectedLifecycleEpoch: 1,
                expectedCredentialEpoch: 1,
            });
            await TestHelper.wait(30);
            expect(WebsocketManager.invalidateClient).toHaveBeenCalledTimes(1);

            // 2. User-B logs in on the same URL while A's teardown is still busy.
            lifecycleEpoch = 2;
            credentialEpoch = 2;
            activeToken = 'token-B';
            DatabaseManager.serverDatabases[mockServerUrl] = {database: dbB} as any;
            activeUserId = 'user-B';

            // 3. Verified wipe for user-B arrives while terminatingSessionUrl still holds mockServerUrl -> MUST be queued, not dropped!
            DeviceEventEmitter.emit(Events.SERVER_LOGOUT, {
                serverUrl: mockServerUrl,
                removeServer: false,
                auditEventId: 'audit-B',
                expectedUserId: 'user-B',
                expectedLifecycleEpoch: 2,
                expectedCredentialEpoch: 2,
            });

            // 4. Release A's websocket close -> A aborts, then queued B drains and executes cleanly against dbB.
            resolveWebsocketCloseA();
            await TestHelper.wait(80);

            expect(attachAuditEventErrorReason).toHaveBeenCalledWith(
                mockServerUrl,
                'audit-A',
                'session wipe aborted: active account changed',
            );
            expect(DatabaseManager.deleteServerDatabase).toHaveBeenCalledTimes(1);
            expect(DatabaseManager.deleteServerDatabase).toHaveBeenCalledWith(mockServerUrl, {
                expectedDatabase: dbB,
                expectedLifecycleEpoch: 2,
            });
            expect(SecurityManager.removeServer).toHaveBeenCalledTimes(1);

            DatabaseManager.serverDatabases = originalServerDatabases;
        });
    });
});
