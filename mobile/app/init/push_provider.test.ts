// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {DeviceEventEmitter, NativeModules, Platform} from 'react-native';
import {RESULTS, checkNotifications} from 'react-native-permissions';

import {Device} from '@constants';
import DatabaseManager from '@database/manager';
import NetworkManager from '@managers/network_manager';
import {getDeviceToken, getVoIPDeviceToken} from '@queries/app/global';
import {getAllServersStrict} from '@queries/app/servers';
import {getConfigValue, getCurrentUserId} from '@queries/servers/system';

import {
    ANDROID_PUSH_TOKEN_EVENT,
    clearServerDeviceTokenState,
    flushPendingDeviceTokenSync,
    formatDeviceToken,
    getActiveAndroidPushProvider,
    getDeviceTokenForLogin,
    getLastRegisteredAndroidPushToken,
    hasPendingDeviceTokenSync,
    isAlternativeAndroidPushToken,
    isSupportedAndroidPushPrefix,
    registerAndroidPushProvider,
    resetDeviceTokenSyncState,
    seedLegacyServerDeviceTokens,
    subscribeToAndroidPushTokenUpdates,
    syncDeviceTokenWithServers,
    syncSessionPropsForServer,
} from './push_provider';

import type {Client} from '@client/rest';
import type {ServerDatabase} from '@typings/database/database';
import type ServerModel from '@typings/database/models/app/servers';

jest.mock('@queries/app/global', () => ({
    getDeviceToken: jest.fn(),
    getVoIPDeviceToken: jest.fn(),
}));

jest.mock('@queries/app/servers', () => ({
    getAllServers: jest.fn(),
    getAllServersStrict: jest.fn(),
}));

jest.mock('@queries/servers/system', () => ({
    getConfigValue: jest.fn(),
    getCurrentUserId: jest.fn(),
}));

describe('push_provider', () => {
    const originalOS = Platform.OS;
    const originalNativeModule = NativeModules.BettermostPushProvider;
    const originalServerDatabases = DatabaseManager.serverDatabases;
    const originalGetServerDatabaseAndOperator = DatabaseManager.getServerDatabaseAndOperator;

    beforeEach(() => {
        jest.clearAllMocks();
        resetDeviceTokenSyncState();
        Platform.OS = 'android';
        NativeModules.BettermostPushProvider = {
            getActiveProvider: jest.fn(),
            register: jest.fn(),
            getLastRegisteredToken: jest.fn(),
            seedServerDeviceTokensIfAbsent: jest.fn().mockResolvedValue(undefined),
            getConfirmedServerDeviceTokens: jest.fn().mockResolvedValue({}),
            confirmServerDeviceToken: jest.fn(),
            clearConfirmedServerDeviceToken: jest.fn(),
        };
        DatabaseManager.serverDatabases = {};
        DatabaseManager.getServerDatabaseAndOperator = jest.fn().mockReturnValue({
            database: {},
            operator: {},
        }) as unknown as typeof DatabaseManager.getServerDatabaseAndOperator;
        jest.mocked(getAllServersStrict).mockResolvedValue([]);
        jest.mocked(getConfigValue).mockResolvedValue('10.2.0');
        jest.mocked(getCurrentUserId).mockResolvedValue('user-1');
        jest.mocked(checkNotifications).mockResolvedValue({status: RESULTS.GRANTED, settings: {}});
        jest.mocked(getDeviceToken).mockResolvedValue('');
        jest.mocked(getVoIPDeviceToken).mockResolvedValue('');
    });

    afterEach(() => {
        Platform.OS = originalOS;
        NativeModules.BettermostPushProvider = originalNativeModule;
        DatabaseManager.serverDatabases = originalServerDatabases;
        DatabaseManager.getServerDatabaseAndOperator = originalGetServerDatabaseAndOperator;
        resetDeviceTokenSyncState();
    });

    it('should recognize supported Android push prefixes and format v2 device tokens', () => {
        expect(isSupportedAndroidPushPrefix(Device.PUSH_NOTIFY_ANDROID_REACT_NATIVE)).toBe(true);
        expect(isSupportedAndroidPushPrefix(Device.PUSH_NOTIFY_HUAWEI_REACT_NATIVE)).toBe(true);
        expect(isSupportedAndroidPushPrefix('unknown_rn')).toBe(false);
        expect(formatDeviceToken(Device.PUSH_NOTIFY_HUAWEI_REACT_NATIVE, 'IQAAAACy0:tok')).toBe('huawei_rn-v2:IQAAAACy0:tok');
    });

    it('should omit alternative Android vendor prefixes during pre-auth login while preserving legacy FCM/APNs tokens', () => {
        expect(isAlternativeAndroidPushToken('huawei_rn-v2:hms-tok')).toBe(true);
        expect(isAlternativeAndroidPushToken('huawei_rn:hms-tok')).toBe(true);
        expect(isAlternativeAndroidPushToken('android_rn-v2:fcm-tok')).toBe(false);
        expect(isAlternativeAndroidPushToken('apple_rn-v2:apns-tok')).toBe(false);
        expect(isAlternativeAndroidPushToken('apple_rnbeta-v2:apns-tok')).toBe(false);

        expect(getDeviceTokenForLogin('huawei_rn-v2:hms-tok')).toBe('');
        expect(getDeviceTokenForLogin('huawei_rn:hms-tok')).toBe('');
        expect(getDeviceTokenForLogin('android_rn-v2:fcm-tok')).toBe('android_rn-v2:fcm-tok');
        expect(getDeviceTokenForLogin('apple_rn-v2:apns-tok')).toBe('apple_rn-v2:apns-tok');
        expect(getDeviceTokenForLogin('apple_rnbeta-v2:apns-tok')).toBe('apple_rnbeta-v2:apns-tok');
    });

    it('should return null on iOS without invoking native Android module', async () => {
        Platform.OS = 'ios';

        expect(await getActiveAndroidPushProvider()).toBeNull();
        expect(await registerAndroidPushProvider()).toBeNull();
        expect(await getLastRegisteredAndroidPushToken()).toBeNull();
        expect(subscribeToAndroidPushTokenUpdates(jest.fn())).toBeUndefined();
        expect(NativeModules.BettermostPushProvider.getActiveProvider).not.toHaveBeenCalled();
    });

    it('should return active provider only when supported on Android', async () => {
        NativeModules.BettermostPushProvider.getActiveProvider.mockResolvedValueOnce('huawei_rn');
        expect(await getActiveAndroidPushProvider()).toBe('huawei_rn');

        NativeModules.BettermostPushProvider.getActiveProvider.mockResolvedValueOnce('unsupported_rn');
        expect(await getActiveAndroidPushProvider()).toBeNull();
    });

    it('should return registration result including sequence from native register and last token methods', async () => {
        NativeModules.BettermostPushProvider.register.mockResolvedValueOnce({
            provider: 'huawei_rn',
            deviceToken: 'hms-token-1',
            sequence: 1,
        });
        expect(await registerAndroidPushProvider()).toEqual({
            provider: 'huawei_rn',
            deviceToken: 'hms-token-1',
            sequence: 1,
        });

        NativeModules.BettermostPushProvider.getLastRegisteredToken.mockResolvedValueOnce({
            provider: 'huawei_rn',
            deviceToken: 'hms-token-2',
            sequence: 2,
        });
        expect(await getLastRegisteredAndroidPushToken()).toEqual({
            provider: 'huawei_rn',
            deviceToken: 'hms-token-2',
            sequence: 2,
        });
    });

    it('should subscribe to native Android push token events', () => {
        const listener = jest.fn();
        const sub = subscribeToAndroidPushTokenUpdates(listener);
        expect(sub).toBeDefined();

        DeviceEventEmitter.emit(ANDROID_PUSH_TOKEN_EVENT, {
            provider: 'huawei_rn',
            deviceToken: 'rotated-token',
            sequence: 3,
        });

        expect(listener).toHaveBeenCalledWith({
            provider: 'huawei_rn',
            deviceToken: 'rotated-token',
            sequence: 3,
        });
        sub?.remove();
    });

    it('should confirm server tokens only after successful PUT and preserve offline server confirmation until reconnect', async () => {
        const serverA = 'https://server-a.example.com';
        const serverB = 'https://server-b.example.com';
        DatabaseManager.serverDatabases = {
            [serverA]: {database: {}} as ServerDatabase,
            [serverB]: {database: {}} as ServerDatabase,
        };

        const clientA = {
            setExtraSessionProps: jest.fn().
                mockRejectedValueOnce(new Error('offline')).
                mockResolvedValueOnce({}),
        };
        const clientB = {setExtraSessionProps: jest.fn().mockResolvedValueOnce({})};
        const getClientSpy = jest.spyOn(NetworkManager, 'getClient').mockImplementation((url) => {
            return (url === serverA ? clientA : clientB) as unknown as Client;
        });

        await syncDeviceTokenWithServers('huawei_rn-v2:hms-token-1');

        expect(clientA.setExtraSessionProps).toHaveBeenCalledTimes(1);
        expect(clientB.setExtraSessionProps).toHaveBeenCalledTimes(1);
        expect(hasPendingDeviceTokenSync(serverA)).toBe(true);
        expect(hasPendingDeviceTokenSync(serverB)).toBe(false);

        // Only Server B (whose PUT succeeded) is confirmed on native; offline Server A is NOT confirmed yet.
        expect(NativeModules.BettermostPushProvider.confirmServerDeviceToken).toHaveBeenCalledTimes(1);
        expect(NativeModules.BettermostPushProvider.confirmServerDeviceToken).toHaveBeenCalledWith(serverB, 'huawei_rn-v2:hms-token-1', 'user-1', 0);

        // On reconnect, server A retries and succeeds; server B is already synced (no-op).
        await flushPendingDeviceTokenSync(serverB);
        expect(clientB.setExtraSessionProps).toHaveBeenCalledTimes(1);

        await flushPendingDeviceTokenSync(serverA);
        expect(clientA.setExtraSessionProps).toHaveBeenCalledTimes(2);
        expect(clientA.setExtraSessionProps).toHaveBeenLastCalledWith('huawei_rn-v2:hms-token-1', false, '0.0.0', undefined, undefined);
        expect(NativeModules.BettermostPushProvider.confirmServerDeviceToken).toHaveBeenLastCalledWith(serverA, 'huawei_rn-v2:hms-token-1', 'user-1', 0);
        expect(hasPendingDeviceTokenSync(serverA)).toBe(false);
        expect(hasPendingDeviceTokenSync()).toBe(false);

        getClientSpy.mockRestore();
    });

    it('should seed legacy pre-existing servers (including unconnected offline servers), preserve state across restart, and retry on reconnect', async () => {
        const serverA = 'https://server-a.example.com';
        const serverB = 'https://server-b-unconnected.example.com';
        const persistedNativePrefs: Record<string, {token: string; userId: string}> = {};

        NativeModules.BettermostPushProvider = {
            ...NativeModules.BettermostPushProvider,
            seedServerDeviceTokensIfAbsent: jest.fn().mockImplementation(async (serverUserIds: Record<string, string>, token: string) => {
                for (const [url, userId] of Object.entries(serverUserIds)) {
                    if (!(url in persistedNativePrefs)) {
                        persistedNativePrefs[url] = {token, userId};
                    }
                }
            }),
            getConfirmedServerDeviceTokens: jest.fn().mockImplementation(async () => ({...persistedNativePrefs})),
            confirmServerDeviceToken: jest.fn().mockImplementation((url: string, token: string, userId = '') => {
                persistedNativePrefs[url] = {token, userId};
            }),
            clearConfirmedServerDeviceToken: jest.fn().mockImplementation((url: string) => {
                delete persistedNativePrefs[url];
            }),
        };

        // Only Server A is connected in DatabaseManager.serverDatabases; Server B is an existing
        // active server in app DB that has NOT connected yet.
        DatabaseManager.serverDatabases = {
            [serverA]: {database: {}} as ServerDatabase,
        };
        jest.mocked(getAllServersStrict).mockResolvedValue([
            {url: serverA, identifier: 'id-a', lastActiveAt: 100} as ServerModel,
            {url: serverB, identifier: 'id-b', lastActiveAt: 90} as ServerModel,
            {url: 'https://logged-out.example.com', identifier: '', lastActiveAt: 0} as ServerModel,
        ]);

        const clientA = {setExtraSessionProps: jest.fn().mockResolvedValue({})};
        const clientB = {setExtraSessionProps: jest.fn().mockResolvedValue({})};
        const getClientSpy = jest.spyOn(NetworkManager, 'getClient').mockImplementation((url) => {
            return (url === serverA ? clientA : clientB) as unknown as Client;
        });

        // 1. Seed legacy global FCM token before overwriting with Huawei token.
        await seedLegacyServerDeviceTokens('android_rn-v2:legacy-fcm-old');
        expect(persistedNativePrefs).toEqual({
            [serverA]: {token: 'android_rn-v2:legacy-fcm-old', userId: 'user-1'},
            [serverB]: {token: 'android_rn-v2:legacy-fcm-old', userId: ''},
        });

        // 2. Sync new Huawei token: Server A migrates; unconnected Server B is NOT pruned and retains old token.
        await syncDeviceTokenWithServers('huawei_rn-v2:hms-new');
        expect(persistedNativePrefs[serverA]).toEqual({token: 'huawei_rn-v2:hms-new', userId: 'user-1'});
        expect(persistedNativePrefs[serverB]).toEqual({token: 'android_rn-v2:legacy-fcm-old', userId: ''});
        expect(clientB.setExtraSessionProps).not.toHaveBeenCalled();

        // 3. Simulate full JS process restart (in-memory sync state wiped; native SharedPreferences survives).
        resetDeviceTokenSyncState();
        jest.mocked(getDeviceToken).mockResolvedValue('huawei_rn-v2:hms-new');
        DatabaseManager.serverDatabases = {
            [serverA]: {database: {}} as ServerDatabase,
            [serverB]: {database: {}} as ServerDatabase,
        };

        // 4. Server B reconnects after restart -> hydrates persisted prefs, detects mismatch, retries PUT.
        await flushPendingDeviceTokenSync(serverB);
        expect(clientB.setExtraSessionProps).toHaveBeenCalledTimes(1);
        expect(clientB.setExtraSessionProps).toHaveBeenCalledWith('huawei_rn-v2:hms-new', false, '0.0.0', undefined, undefined);
        expect(persistedNativePrefs[serverB]).toEqual({token: 'huawei_rn-v2:hms-new', userId: 'user-1'});

        // Server A was already migrated before restart -> reconnect flush is a no-op.
        await flushPendingDeviceTokenSync(serverA);
        expect(clientA.setExtraSessionProps).toHaveBeenCalledTimes(1);

        getClientSpy.mockRestore();
    });

    it('should clear server token state on logout and discard late in-flight PUT replay without affecting other servers', async () => {
        const sharedUrl = 'https://chat.example.com';
        const otherUrl = 'https://other.example.com';
        DatabaseManager.serverDatabases = {
            [sharedUrl]: {database: {}} as ServerDatabase,
            [otherUrl]: {database: {}} as ServerDatabase,
        };

        let resolveUser1Put!: () => void;
        const deferredUser1Put = new Promise<Record<string, never>>((resolve) => {
            resolveUser1Put = () => resolve({});
        });
        const sharedClient = {
            setExtraSessionProps: jest.fn().
                mockReturnValueOnce(deferredUser1Put).
                mockResolvedValueOnce({}),
        };
        const otherClient = {setExtraSessionProps: jest.fn().mockResolvedValue({})};
        const getClientSpy = jest.spyOn(NetworkManager, 'getClient').mockImplementation((url) => {
            return (url === sharedUrl ? sharedClient : otherClient) as unknown as Client;
        });

        // Confirm otherUrl first, and start an in-flight PUT for User 1 on sharedUrl.
        jest.mocked(getCurrentUserId).mockResolvedValue('user-1');
        const syncPromise = syncDeviceTokenWithServers('huawei_rn-v2:hms-user1');
        await new Promise((resolve) => setImmediate(resolve));

        // User 1 logs out on sharedUrl while PUT is still in flight -> clears ONLY sharedUrl.
        clearServerDeviceTokenState(sharedUrl);
        expect(NativeModules.BettermostPushProvider.clearConfirmedServerDeviceToken).toHaveBeenCalledWith(sharedUrl, 1);
        expect(NativeModules.BettermostPushProvider.clearConfirmedServerDeviceToken).not.toHaveBeenCalledWith(otherUrl, expect.any(Number));

        // User 2 logs in on the SAME URL, then User 1's stale PUT resolves late.
        jest.mocked(getCurrentUserId).mockResolvedValue('user-2');
        resolveUser1Put();
        await syncPromise;

        // Stale User 1 PUT must NOT confirm sharedUrl! Only otherUrl was confirmed.
        const confirmedCalls = (NativeModules.BettermostPushProvider.confirmServerDeviceToken as jest.Mock).mock.calls;
        expect(confirmedCalls.some((call) => call[0] === sharedUrl && call[2] === 'user-1')).toBe(false);
        expect(confirmedCalls.some((call) => call[0] === otherUrl)).toBe(true);

        // User 2's own session registration confirms sharedUrl under user-2 with epoch 1.
        await syncSessionPropsForServer(sharedUrl, {force: true});
        expect(NativeModules.BettermostPushProvider.confirmServerDeviceToken).toHaveBeenLastCalledWith(
            sharedUrl,
            'huawei_rn-v2:hms-user1',
            'user-2',
            1,
        );

        getClientSpy.mockRestore();
    });

    it.each([false, true])('should not emit confirm(old user) after logout when post-PUT getCurrentUserId is deferred (force=%s)', async (force) => {
        const serverUrl = 'https://chat.example.com';
        DatabaseManager.serverDatabases = {
            [serverUrl]: {database: {}} as ServerDatabase,
        };
        jest.mocked(getDeviceToken).mockResolvedValue('huawei_rn-v2:hms-old-user');

        const nativeWrites: string[] = [];
        NativeModules.BettermostPushProvider = {
            ...NativeModules.BettermostPushProvider,
            confirmServerDeviceToken: jest.fn().mockImplementation((_url: string, _tok: string, userId: string) => {
                nativeWrites.push(`confirm:${userId}`);
            }),
            clearConfirmedServerDeviceToken: jest.fn().mockImplementation(() => {
                nativeWrites.push('clear');
            }),
        };

        let resolveDeferredPostPutUserId!: (value: string) => void;
        const deferredPostPutUserId = new Promise<string>((resolve) => {
            resolveDeferredPostPutUserId = resolve;
        });

        // 1st call (pre-PUT startUserId) returns 'user-1'; 2nd call (post-PUT isSessionStillValid) defers.
        jest.mocked(getCurrentUserId).
            mockResolvedValueOnce('user-1').
            mockReturnValueOnce(deferredPostPutUserId);

        const mockClient = {setExtraSessionProps: jest.fn().mockResolvedValue({})};
        const getClientSpy = jest.spyOn(NetworkManager, 'getClient').mockReturnValue(mockClient as unknown as Client);

        const syncPromise = force ? syncSessionPropsForServer(serverUrl, {force: true}) : syncDeviceTokenWithServers('huawei_rn-v2:hms-old-user');

        // Wait until PUT has resolved and execution is suspended on deferred post-PUT getCurrentUserId.
        await new Promise((resolve) => setImmediate(resolve));
        await new Promise((resolve) => setImmediate(resolve));
        expect(mockClient.setExtraSessionProps).toHaveBeenCalledTimes(1);

        // Logout occurs while post-PUT getCurrentUserId is still pending: DB deleted + clearServerDeviceTokenState.
        delete DatabaseManager.serverDatabases[serverUrl];
        clearServerDeviceTokenState(serverUrl);

        // Now deferred old getCurrentUserId resolves with stale 'user-1'.
        resolveDeferredPostPutUserId('user-1');
        await syncPromise;

        // Native write order MUST be strictly ['clear'], NEVER ['clear', 'confirm:user-1'].
        expect(nativeWrites).toEqual(['clear']);

        getClientSpy.mockRestore();
    });

    it('should inherit DatabaseManager server lifecycle epoch after cold-start logout before first sync', async () => {
        const serverUrl = 'https://cold-restart.example.com';
        DatabaseManager.serverDatabases = {
            [serverUrl]: {database: {}} as ServerDatabase,
        };
        const originalGetEpoch = DatabaseManager.getServerLifecycleEpoch;
        DatabaseManager.getServerLifecycleEpoch = jest.fn().mockReturnValue(1);
        jest.mocked(getCurrentUserId).mockResolvedValue('user-2');

        const mockClient = {setExtraSessionProps: jest.fn().mockResolvedValue({})};
        const getClientSpy = jest.spyOn(NetworkManager, 'getClient').mockReturnValue(mockClient as unknown as Client);

        try {
            await syncDeviceTokenWithServers('huawei_rn-v2:hms-user2');
            expect(NativeModules.BettermostPushProvider.confirmServerDeviceToken).toHaveBeenCalledWith(
                serverUrl,
                'huawei_rn-v2:hms-user2',
                'user-2',
                1,
            );
        } finally {
            DatabaseManager.getServerLifecycleEpoch = originalGetEpoch;
            getClientSpy.mockRestore();
        }
    });

    it('should serialize per-server syncs so a newer token B always supersedes an in-flight token A', async () => {
        const serverUrl = 'https://chat.example.com';
        DatabaseManager.serverDatabases = {
            [serverUrl]: {database: {}} as ServerDatabase,
        };

        let resolveFirst!: () => void;
        const firstCallPromise = new Promise<Record<string, never>>((resolve) => {
            resolveFirst = () => resolve({});
        });
        const sentTokens: string[] = [];
        const mockClient = {
            setExtraSessionProps: jest.fn().mockImplementation((token: string) => {
                sentTokens.push(token);
                if (sentTokens.length === 1) {
                    return firstCallPromise;
                }
                return Promise.resolve({});
            }),
        };
        const getClientSpy = jest.spyOn(NetworkManager, 'getClient').mockReturnValue(mockClient as unknown as Client);

        // Start sync for token A, then while A is still in flight, rotate to token B.
        const syncA = syncDeviceTokenWithServers('huawei_rn-v2:token-A');
        await new Promise((resolve) => setImmediate(resolve));
        expect(sentTokens).toEqual(['huawei_rn-v2:token-A']);

        const syncB = syncDeviceTokenWithServers('huawei_rn-v2:token-B');

        // Second call must wait for in-flight A instead of racing out of order.
        expect(sentTokens).toEqual(['huawei_rn-v2:token-A']);

        resolveFirst();
        await Promise.all([syncA, syncB]);

        expect(sentTokens).toEqual(['huawei_rn-v2:token-A', 'huawei_rn-v2:token-B']);
        expect(NativeModules.BettermostPushProvider.confirmServerDeviceToken).toHaveBeenLastCalledWith(serverUrl, 'huawei_rn-v2:token-B', 'user-1', 0);
        expect(hasPendingDeviceTokenSync(serverUrl)).toBe(false);

        getClientSpy.mockRestore();
    });

    it('should prevent first-connect deferred VoIP query from overwriting a newer rotated token', async () => {
        const serverUrl = 'https://chat.example.com';
        DatabaseManager.serverDatabases = {
            [serverUrl]: {database: {}} as ServerDatabase,
        };

        // First-connect reads old token from global DB and suspends awaiting getVoIPDeviceToken.
        jest.mocked(getDeviceToken).mockResolvedValue('android_rn-v2:old');
        let resolveVoip!: (value: string) => void;
        const deferredVoip = new Promise<string>((resolve) => {
            resolveVoip = resolve;
        });
        jest.mocked(getVoIPDeviceToken).mockReturnValueOnce(deferredVoip);

        const serverWrites: string[] = [];
        const mockClient = {
            setExtraSessionProps: jest.fn().mockImplementation((token: string) => {
                serverWrites.push(token);
                return Promise.resolve({});
            }),
        };
        const getClientSpy = jest.spyOn(NetworkManager, 'getClient').mockReturnValue(mockClient as unknown as Client);

        // 1. First-connect starts setExtraSessionProps (force: true) and blocks on VoIP query.
        const firstConnectPromise = syncSessionPropsForServer(serverUrl, {force: true, groupLabel: 'WebSocket Reconnect'});
        await new Promise((resolve) => setImmediate(resolve));

        // 2. While first-connect is suspended, new Huawei token arrives and triggers syncDeviceTokenWithServers.
        const rotationPromise = syncDeviceTokenWithServers('huawei_rn-v2:new');
        await new Promise((resolve) => setImmediate(resolve));

        // 3. Deferred VoIP resolves: unified serialized writer MUST send huawei_rn-v2:new,
        // NEVER [huawei_rn-v2:new, android_rn-v2:old].
        resolveVoip('');
        await Promise.all([firstConnectPromise, rotationPromise]);

        expect(serverWrites).toEqual(['huawei_rn-v2:new']);
        expect(NativeModules.BettermostPushProvider.confirmServerDeviceToken).toHaveBeenCalledWith(serverUrl, 'huawei_rn-v2:new', 'user-1', 0);
        expect(hasPendingDeviceTokenSync(serverUrl)).toBe(false);

        // Reconnect flush after convergence is a clean no-op.
        await flushPendingDeviceTokenSync(serverUrl);
        expect(serverWrites).toEqual(['huawei_rn-v2:new']);

        getClientSpy.mockRestore();
    });

    it('should catch old-server HTTP 400 on first-connect without unhandled rejection or false confirmation', async () => {
        const serverUrl = 'https://legacy-server.example.com';
        DatabaseManager.serverDatabases = {
            [serverUrl]: {database: {}} as ServerDatabase,
        };
        jest.mocked(getDeviceToken).mockResolvedValue('huawei_rn-v2:hms-token');

        const http400 = Object.assign(new Error('invalid device platform'), {status_code: 400});
        const mockClient = {
            setExtraSessionProps: jest.fn().mockRejectedValueOnce(http400),
        };
        const getClientSpy = jest.spyOn(NetworkManager, 'getClient').mockReturnValue(mockClient as unknown as Client);

        const result = await syncSessionPropsForServer(serverUrl, {force: true});

        expect(result).toEqual({error: http400});
        expect(NativeModules.BettermostPushProvider.confirmServerDeviceToken).not.toHaveBeenCalled();
        expect(hasPendingDeviceTokenSync(serverUrl)).toBe(true);

        getClientSpy.mockRestore();
    });

    it('should preserve confirmed offline servers when getAllServersStrict fails during syncDeviceTokenWithServers', async () => {
        const onlineUrl = 'https://online.example.com';
        const offlineUrl = 'https://offline.example.com';
        DatabaseManager.serverDatabases = {
            [onlineUrl]: {database: {}} as ServerDatabase,
        };
        NativeModules.BettermostPushProvider = {
            getConfirmedServerDeviceTokens: jest.fn().mockResolvedValue({
                [onlineUrl]: {token: 'android_rn-v2:old', userId: 'user-1'},
                [offlineUrl]: {token: 'android_rn-v2:old', userId: 'user-2'},
            }),
            confirmServerDeviceToken: jest.fn(),
            clearConfirmedServerDeviceToken: jest.fn(),
        };

        jest.mocked(getAllServersStrict).mockRejectedValueOnce(new Error('app db locked'));

        const mockClient = {
            setExtraSessionProps: jest.fn().mockResolvedValue({}),
        };
        const getClientSpy = jest.spyOn(NetworkManager, 'getClient').mockReturnValue(mockClient as unknown as Client);

        await syncDeviceTokenWithServers('huawei_rn-v2:new');

        // Online server still syncs, but offline server confirmation MUST NOT be pruned on failed server-list read.
        expect(mockClient.setExtraSessionProps).toHaveBeenCalledTimes(1);
        expect(NativeModules.BettermostPushProvider.clearConfirmedServerDeviceToken).not.toHaveBeenCalled();

        getClientSpy.mockRestore();
    });

    it('should return false from seedLegacyServerDeviceTokens when native commit returns false or rejects', async () => {
        const serverUrl = 'https://offline.example.com';
        DatabaseManager.serverDatabases = {
            [serverUrl]: {database: {}} as ServerDatabase,
        };
        jest.mocked(getAllServersStrict).mockResolvedValue([]);

        const seedMock = jest.fn().mockResolvedValueOnce(false).mockRejectedValueOnce(new Error('commit failed')).mockResolvedValueOnce(true);
        NativeModules.BettermostPushProvider = {
            getConfirmedServerDeviceTokens: jest.fn().mockResolvedValue({}),
            seedServerDeviceTokensIfAbsent: seedMock,
        };

        await expect(seedLegacyServerDeviceTokens('android_rn-v2:old')).resolves.toBe(false);
        await expect(seedLegacyServerDeviceTokens('android_rn-v2:old')).resolves.toBe(false);
        await expect(seedLegacyServerDeviceTokens('android_rn-v2:old')).resolves.toBe(true);

        // Already-seeded entry counts as success without needing another native write.
        await expect(seedLegacyServerDeviceTokens('android_rn-v2:old')).resolves.toBe(true);
        expect(seedMock).toHaveBeenCalledTimes(3);
    });

    it('should retain prior confirmed token and pending sync across A -> B (commit false) -> C (commit true) and restart', async () => {
        const serverUrl = 'https://abc.example.com';
        DatabaseManager.serverDatabases = {
            [serverUrl]: {database: {}} as ServerDatabase,
        };
        jest.mocked(getCurrentUserId).mockResolvedValue('user-1');

        let persistedToken = 'android_rn-v2:tok-A';
        const confirmMock = jest.fn().
            mockResolvedValueOnce(false).
            mockImplementationOnce(async (_url: string, token: string) => {
                persistedToken = token;
                return true;
            });

        NativeModules.BettermostPushProvider = {
            getConfirmedServerDeviceTokens: jest.fn(async () => ({
                [serverUrl]: {token: persistedToken, userId: 'user-1'},
            })),
            confirmServerDeviceToken: confirmMock,
            clearConfirmedServerDeviceToken: jest.fn(),
        };

        const mockClient = {
            setExtraSessionProps: jest.fn().mockResolvedValue({}),
        };
        const getClientSpy = jest.spyOn(NetworkManager, 'getClient').mockReturnValue(mockClient as unknown as Client);

        // 1. Rotate A -> B: PUT succeeds, native commit returns false -> pending stays true, persisted stays A.
        await syncDeviceTokenWithServers('huawei_rn-v2:tok-B');
        expect(hasPendingDeviceTokenSync(serverUrl)).toBe(true);
        expect(persistedToken).toBe('android_rn-v2:tok-A');

        // 2. Simulate process restart before C: JS re-hydrates persisted A and detects mismatch with B.
        resetDeviceTokenSyncState();
        jest.mocked(getDeviceToken).mockResolvedValue('huawei_rn-v2:tok-B');
        await flushPendingDeviceTokenSync(serverUrl);
        expect(persistedToken).toBe('huawei_rn-v2:tok-B');
        expect(hasPendingDeviceTokenSync(serverUrl)).toBe(false);

        // 3. Rotate B -> C with commit succeeding: converges cleanly to C.
        confirmMock.mockImplementationOnce(async (_url: string, token: string) => {
            persistedToken = token;
            return true;
        });
        await syncDeviceTokenWithServers('huawei_rn-v2:tok-C');
        expect(persistedToken).toBe('huawei_rn-v2:tok-C');
        expect(hasPendingDeviceTokenSync(serverUrl)).toBe(false);

        getClientSpy.mockRestore();
    });

    it('should release Android lease without mutation and avoid replaying stale JS epoch when foreground callback skips', async () => {
        const serverUrl = 'https://stale-lease.example.com';
        DatabaseManager.serverDatabases = {
            [serverUrl]: {database: {}} as ServerDatabase,
        };
        DatabaseManager.getServerDatabaseAndOperator = jest.fn(() => ({
            database: {},
            operator: {},
        })) as any;
        jest.mocked(getConfigValue).mockResolvedValue('10.5.0');
        jest.mocked(getCurrentUserId).mockResolvedValue('user-old');

        let releaseLeaseWait!: () => void;
        const leaseAcquireStarted = new Promise<void>((resolve) => {
            let calls = 0;
            NativeModules.BettermostPushProvider = {
                setServerRequiresClientSync: jest.fn(async () => true),
                confirmServerDeviceToken: jest.fn(async () => true),
                clearConfirmedServerDeviceToken: jest.fn(),
                acquireServerSyncLease: jest.fn(async (url: string) => {
                    calls += 1;
                    if (calls === 1) {
                        resolve();
                        await new Promise<void>((r) => {
                            releaseLeaseWait = r;
                        });
                    }
                    return {
                        serverUrl: url,
                        leaseId: `lease-${calls}`,
                        prefixedToken: 'rustore_rn-v2:tok-1',
                        generation: 1,
                        sessionEpoch: calls,
                    };
                }),
                releaseServerSyncLeaseWithoutMutation: jest.fn(async () => true),
                completeServerSyncLease: jest.fn(async () => ({
                    superseded: true,
                    sessionSuperseded: true,
                    latestPrefixedToken: 'rustore_rn-v2:tok-1',
                    latestGeneration: 1,
                    confirmedUpToLatest: false,
                })),
                confirmTokenSynced: jest.fn(async () => false),
            };
        });

        const mockClient = {
            setExtraSessionProps: jest.fn().mockResolvedValue({}),
        };
        const getClientSpy = jest.spyOn(NetworkManager, 'getClient').mockReturnValue(mockClient as unknown as Client);

        // Start foreground sync under old JS session epoch 0 while lease acquisition is waiting.
        const staleSyncPromise = syncSessionPropsForServer(serverUrl, {force: true});
        await leaseAcquireStarted;

        // Logout / relogin rotates the JS server epoch BEFORE the stale callback executes.
        clearServerDeviceTokenState(serverUrl);
        releaseLeaseWait();

        await expect(staleSyncPromise).resolves.toEqual({});

        // Stale callback MUST release lease without mutation, MUST NOT call completeServerSyncLease
        // (no false SUCCESS), MUST NOT send a PUT, and MUST NOT replay under the new native epoch!
        expect(mockClient.setExtraSessionProps).not.toHaveBeenCalled();
        expect(NativeModules.BettermostPushProvider.acquireServerSyncLease).toHaveBeenCalledTimes(1);
        expect(NativeModules.BettermostPushProvider.releaseServerSyncLeaseWithoutMutation).toHaveBeenCalledWith(serverUrl, 'lease-1');
        expect(NativeModules.BettermostPushProvider.completeServerSyncLease).not.toHaveBeenCalled();
        expect(NativeModules.BettermostPushProvider.confirmTokenSynced).not.toHaveBeenCalled();

        getClientSpy.mockRestore();
    });

    it('should coalesce non-forced post-login Android leased sync with an already-confirmed first-connect PUT', async () => {
        const serverUrl = 'https://coalesce-login.example.com';
        DatabaseManager.serverDatabases = {
            [serverUrl]: {database: {}} as ServerDatabase,
        };
        DatabaseManager.getServerDatabaseAndOperator = jest.fn(() => ({
            database: {},
            operator: {},
        })) as any;
        jest.mocked(getConfigValue).mockResolvedValue('10.5.0');
        jest.mocked(getCurrentUserId).mockResolvedValue('user-1');

        let leaseSeq = 0;
        let activeLease = false;
        const waiters: Array<() => void> = [];
        NativeModules.BettermostPushProvider = {
            setServerRequiresClientSync: jest.fn(async () => true),
            confirmServerDeviceToken: jest.fn(async () => true),
            clearConfirmedServerDeviceToken: jest.fn(),
            acquireServerSyncLease: jest.fn(async (url: string) => {
                if (activeLease) {
                    await new Promise<void>((r) => waiters.push(r));
                }
                activeLease = true;
                leaseSeq += 1;
                return {
                    serverUrl: url,
                    leaseId: `lease-${leaseSeq}`,
                    prefixedToken: 'rustore_rn-v2:vendor-1',
                    generation: 1,
                    sessionEpoch: 1,
                };
            }),
            releaseServerSyncLeaseWithoutMutation: jest.fn(async () => {
                activeLease = false;
                waiters.shift()?.();
                return true;
            }),
            completeServerSyncLease: jest.fn(async () => {
                activeLease = false;
                waiters.shift()?.();
                return {
                    superseded: false,
                    latestPrefixedToken: 'rustore_rn-v2:vendor-1',
                    latestGeneration: 1,
                    confirmedUpToLatest: true,
                };
            }),
            confirmTokenSynced: jest.fn(async () => true),
        };

        const mockClient = {
            setExtraSessionProps: jest.fn().mockResolvedValue({}),
        };
        const getClientSpy = jest.spyOn(NetworkManager, 'getClient').mockReturnValue(mockClient as unknown as Client);

        // First-connect starts forced PUT; post-login vendor attach calls non-forced sync concurrently.
        const firstConnect = syncSessionPropsForServer(serverUrl, {force: true, groupLabel: 'Login'});
        const postLoginAttach = syncSessionPropsForServer(serverUrl, {force: false});
        await Promise.all([firstConnect, postLoginAttach]);

        // Only ONE identical PUT was sent; second caller saw confirmed token and released without mutation.
        expect(mockClient.setExtraSessionProps).toHaveBeenCalledTimes(1);
        expect(NativeModules.BettermostPushProvider.releaseServerSyncLeaseWithoutMutation).toHaveBeenCalledTimes(1);

        getClientSpy.mockRestore();
    });

    it('should return {error} when native lease acquisition rejects and avoid marking ambiguity on pre-dispatch errors', async () => {
        const serverUrl = 'https://bridge-err.example.com';
        DatabaseManager.serverDatabases = {
            [serverUrl]: {database: {}} as ServerDatabase,
        };
        DatabaseManager.getServerDatabaseAndOperator = jest.fn(() => ({
            database: {},
            operator: {},
        })) as any;

        // 1. Native acquireServerSyncLease rejects (e.g. lease timeout or detached bridge) -> resolves {error}, never throws.
        NativeModules.BettermostPushProvider = {
            setServerRequiresClientSync: jest.fn(async () => true),
            acquireServerSyncLease: jest.fn(async () => {
                throw new Error('PUSH_PROVIDER_ACQUIRE_LEASE_TIMEOUT');
            }),
            completeServerSyncLease: jest.fn(),
            releaseServerSyncLeaseWithoutMutation: jest.fn(),
        };
        const rejectRes = await syncSessionPropsForServer(serverUrl, {force: true});
        expect(rejectRes.error).toBeInstanceOf(Error);
        expect(hasPendingDeviceTokenSync(serverUrl)).toBe(true);

        // 2. Pre-dispatch DB read failure (getConfigValue throws before client.setExtraSessionProps) ->
        //    completeServerSyncLease receives ambiguousFailure=false so no spurious 35s reconciliation watermark is armed!
        const completeMock = jest.fn(async () => ({
            superseded: false,
            latestPrefixedToken: 'rustore_rn-v2:tok-1',
            latestGeneration: 1,
            confirmedUpToLatest: false,
        }));
        NativeModules.BettermostPushProvider = {
            setServerRequiresClientSync: jest.fn(async () => true),
            acquireServerSyncLease: jest.fn(async () => ({
                serverUrl,
                leaseId: 'lease-predispatch',
                prefixedToken: 'rustore_rn-v2:tok-1',
                generation: 1,
                sessionEpoch: 1,
            })),
            completeServerSyncLease: completeMock,
            releaseServerSyncLeaseWithoutMutation: jest.fn(),
        };
        jest.mocked(getConfigValue).mockRejectedValueOnce(new Error('sqlite busy'));

        const preDispatchRes = await syncSessionPropsForServer(serverUrl, {force: true});
        expect(preDispatchRes.error).toBeInstanceOf(Error);
        expect(completeMock).toHaveBeenCalledWith(serverUrl, 'lease-predispatch', 1, 1, false, false);
    });
});
