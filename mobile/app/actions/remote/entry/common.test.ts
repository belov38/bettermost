// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {nativeApplicationVersion} from 'expo-application';
import {RESULTS} from 'react-native-permissions';

import {handleKickFromChannel, fetchChannelById, fetchMyChannelsForTeam} from '@actions/remote/channel';
import {fetchMyPreferences} from '@actions/remote/preference';
import {fetchRoles} from '@actions/remote/role';
import {fetchConfigAndLicense} from '@actions/remote/systems';
import {fetchMyTeams, handleKickFromTeam} from '@actions/remote/team';
import {fetchMe} from '@actions/remote/user';
import {Events, Screens, ServerErrors} from '@constants';
import {SYSTEM_IDENTIFIERS} from '@constants/database';
import {PUSH_PROXY_STATUS_NOT_AVAILABLE, PUSH_PROXY_STATUS_VERIFIED} from '@constants/push_proxy';
import DatabaseManager from '@database/manager';
import NetworkManager from '@managers/network_manager';
import {getDeviceToken} from '@queries/app/global';
import {getChannelById} from '@queries/servers/channel';
import {prepareEntryModels} from '@queries/servers/entry';
import {isChannelAccessEnforced} from '@queries/servers/render_permissions';
import {getCurrentChannelId, getCurrentTeamId, setCurrentTeamAndChannelId} from '@queries/servers/system';
import {NavigationStore} from '@store/navigation_store';
import TestHelper from '@test/test_helper';
import {logDebug} from '@utils/log';

import {entry, setExtraSessionProps, verifyPushProxy, entryInitialChannelId, handleEntryAfterLoadNavigation} from './common';

jest.mock('@actions/remote/channel');
jest.mock('@actions/remote/scheduled_post');
jest.mock('@actions/remote/preference');
jest.mock('@actions/remote/role');
jest.mock('@actions/remote/systems');
jest.mock('@actions/remote/team');
jest.mock('@actions/remote/user');
jest.mock('@actions/remote/post');
jest.mock('@actions/remote/groups');
jest.mock('@actions/remote/thread');
jest.mock('@queries/app/global');
jest.mock('@queries/servers/system');
jest.mock('@queries/servers/entry');
jest.mock('@queries/servers/render_permissions');
jest.mock('@queries/servers/channel', () => ({
    ...jest.requireActual('@queries/servers/channel'),
    getChannelById: jest.fn(),
}));
jest.mock('@queries/servers/system', () => {
    const original = jest.requireActual('@queries/servers/system');
    return {
        ...original,
        getCurrentTeamId: jest.fn(),
        getCurrentChannelId: jest.fn(),
        setCurrentTeamAndChannelId: jest.fn(original.setCurrentTeamAndChannelId),
    };
});
jest.mock('react-native-permissions');
jest.mock('expo-application');

describe('actions/remote/entry/common', () => {
    const serverUrl = 'https://server.example.com';

    let mockClient: any;
    const mockOperator = {
        handleSystem: jest.fn(),
        handleUsers: jest.fn(),
        handlePreferences: jest.fn(),
        handleTeams: jest.fn(),
        handleChannels: jest.fn(),
        handlePosts: jest.fn(),
        handleCategories: jest.fn(),
        handleGroups: jest.fn(),
        handleRoles: jest.fn(),
    };
    const mockQuery = {
        fetch: jest.fn().mockReturnValue(['true']),
    };
    const mockCollection = {
        find: jest.fn(),
        query: jest.fn().mockReturnValue(mockQuery),
    };
    const mockDatabase = {
        get: jest.fn().mockReturnValue(mockCollection),
        collections: {
            get: jest.fn().mockReturnValue(mockCollection),
        },
    };

    beforeEach(async () => {
        jest.clearAllMocks();
        mockClient = {
            setExtraSessionProps: jest.fn(),
            ping: jest.fn().mockResolvedValue({
                data: {
                    CanReceiveNotifications: true,
                },
            }),
        };
        NetworkManager.init([{serverUrl} as ServerCredential]);
        NetworkManager.getClient = jest.fn().mockReturnValue(mockClient);

        DatabaseManager.init = jest.fn().mockResolvedValue(undefined);
        DatabaseManager.getServerDatabaseAndOperator = jest.fn().mockReturnValue({
            database: mockDatabase,
            operator: mockOperator,
        });

        // Reset mock implementations
        (RESULTS as any).GRANTED = 'granted';
        require('react-native-permissions').checkNotifications = jest.fn().mockResolvedValue({status: RESULTS.GRANTED});
        require('expo-application').nativeApplicationVersion = '0.0.0';
    });

    describe('entry', () => {
        it('should fetch initial data successfully', async () => {
            const mockConfig = {Version: '7.8.0'};
            const mockLicense = {};
            (fetchConfigAndLicense as jest.Mock).mockResolvedValue({error: false, config: mockConfig, license: mockLicense});

            const mockPreferences = {preferences: []};
            (fetchMyPreferences as jest.Mock).mockResolvedValue(mockPreferences);

            const mockTeams = {teams: [], memberships: []};
            (fetchMyTeams as jest.Mock).mockResolvedValue(mockTeams);

            const mockUser = {user: {id: 'user1', roles: '', username: 'user1'}};
            (fetchMe as jest.Mock).mockResolvedValueOnce(mockUser);

            const mockChannels = {channels: [], memberships: [], categories: []};
            (fetchMyChannelsForTeam as jest.Mock).mockResolvedValue(mockChannels);

            (prepareEntryModels as jest.Mock).mockResolvedValue([]);
            jest.mocked(fetchRoles).mockResolvedValue({roles: []});

            const result = await entry(serverUrl, 'team1');

            expect(prepareEntryModels).toHaveBeenCalledWith({
                operator: mockOperator,
                teamData: mockTeams,
                chData: mockChannels,
                prefData: mockPreferences,
                meData: mockUser,
                isCRTEnabled: false,
            });
            expect(fetchRoles).toHaveBeenCalled();

            expect(result).toEqual(expect.objectContaining({
                initialChannelId: '',
                initialTeamId: '',
                models: expect.any(Array),
                prefData: mockPreferences,
                teamData: mockTeams,
                chData: mockChannels,
                meData: mockUser,
                gmConverted: false,
            }));
        });

        it('should complete the entry when fetching roles fails', async () => {
            (fetchConfigAndLicense as jest.Mock).mockResolvedValue({error: false, config: {Version: '7.8.0'}, license: {}});
            (fetchMyPreferences as jest.Mock).mockResolvedValue({preferences: []});
            (fetchMyTeams as jest.Mock).mockResolvedValue({teams: [], memberships: []});
            (fetchMe as jest.Mock).mockResolvedValueOnce({user: {id: 'user1', roles: '', username: 'user1'}});
            (fetchMyChannelsForTeam as jest.Mock).mockResolvedValue({channels: [], memberships: [], categories: []});
            const preparedModel = {id: 'model1'};
            (prepareEntryModels as jest.Mock).mockResolvedValue([Promise.resolve([preparedModel])]);
            jest.mocked(fetchRoles).mockResolvedValue({error: new Error('Roles error')});

            const result = await entry(serverUrl, 'team1');

            expect(result).toEqual(expect.objectContaining({models: [preparedModel]}));
            expect(logDebug).toHaveBeenCalledWith('entryRest: failed to fetch roles', undefined, 'Roles error');
        });

        it('should handle errors in data fetching', async () => {
            const mockError = new Error('Network error');
            (fetchConfigAndLicense as jest.Mock).mockResolvedValue({error: mockError});

            const result = await entry(serverUrl);

            expect(result).toEqual({
                error: mockError,
            });
        });
    });

    describe('entryInitialChannelId', () => {
        it('should return requested channel id for DM/GM channels', async () => {
            const channels = [
                {id: 'dm1', type: 'D', name: 'dm-channel'},
            ] as Channel[];
            const memberships = [{channel_id: 'dm1'}] as ChannelMembership[];

            const result = await entryInitialChannelId(
                mockDatabase as any,
                'dm1',
                '',
                '',
                'en',
                channels,
                memberships,
            );

            expect(result).toBe('dm1');
        });

        it('should return default channel when available', async () => {
            const channels = [
                {id: 'town-square', name: 'town-square', team_id: 'team1', type: 'O'},
            ] as Channel[];
            const memberships = [{channel_id: 'town-square'}] as ChannelMembership[];

            const result = await entryInitialChannelId(
                mockDatabase as any,
                '',
                'team1',
                'team1',
                'en',
                channels,
                memberships,
            );

            expect(result).toBe('town-square');
        });
    });

    describe('setExtraSessionProps', () => {
        it('should set extra session properties when notifications are granted', async () => {
            (RESULTS as any).GRANTED = 'granted';
            const mockCheckNotifications = jest.fn().mockResolvedValue({status: RESULTS.GRANTED});
            require('react-native-permissions').checkNotifications = mockCheckNotifications;
            jest.mocked(getDeviceToken).mockResolvedValueOnce('deviceToken');

            const result = await setExtraSessionProps(serverUrl);

            expect(result).toEqual({});
            expect(mockClient.setExtraSessionProps).toHaveBeenCalledWith(
                expect.any(String),
                false,
                nativeApplicationVersion,
                undefined,
                undefined,
            );
        });

        it('should set extra session properties when notifications are limited', async () => {
            (RESULTS as any).LIMITED = 'limited';
            const mockCheckNotifications = jest.fn().mockResolvedValue({status: RESULTS.LIMITED});
            require('react-native-permissions').checkNotifications = mockCheckNotifications;
            jest.mocked(getDeviceToken).mockResolvedValueOnce('deviceToken');

            const result = await setExtraSessionProps(serverUrl);

            expect(result).toEqual({});
            expect(mockClient.setExtraSessionProps).toHaveBeenCalledWith(
                expect.any(String),
                false,
                nativeApplicationVersion,
                undefined,
                undefined,
            );
        });

        it('should handle errors gracefully', async () => {
            const mockError = new Error('Failed to set props');
            const mockCheckNotifications = jest.fn().mockRejectedValue(mockError);
            require('react-native-permissions').checkNotifications = mockCheckNotifications;
            jest.mocked(getDeviceToken).mockResolvedValueOnce('deviceToken');

            const result = await setExtraSessionProps(serverUrl);

            expect(result).toEqual({error: mockError});
        });

        it('should serialize Android setExtraSessionProps across deferred checkNotifications overlapping rotation without stale overwrite', async () => {
            const {NativeModules, Platform} = require('react-native');
            const originalPlatform = Platform.OS;
            const originalModule = NativeModules.AndroidPushProvider;

            try {
                Platform.OS = 'android';
                (RESULTS as any).GRANTED = 'granted';

                let latestGen = 1;
                let latestToken = 'rustore_rn-v2:tok-A';
                let confirmedGen = 0;
                let leaseCounter = 0;
                let activeLeaseHolder: string | null = null;
                const waiters: Array<() => void> = [];
                const serverObservedTokens: string[] = [];
                const confirmCalls: string[] = [];

                const acquireLease = async (url: string) => {
                    if (activeLeaseHolder) {
                        await new Promise<void>((resolve) => {
                            waiters.push(resolve);
                        });
                    }
                    const leaseId = `lease-${++leaseCounter}`;
                    activeLeaseHolder = leaseId;
                    return {
                        serverUrl: url,
                        leaseId,
                        prefixedToken: latestToken,
                        generation: latestGen,
                        sessionEpoch: 1,
                    };
                };

                const completeLease = async (_url: string, leaseId: string, sentGen: number, _sentSessionEpoch: number, succeeded: boolean) => {
                    if (activeLeaseHolder === leaseId) {
                        if (succeeded && sentGen > confirmedGen) {
                            confirmedGen = sentGen;
                        }
                        activeLeaseHolder = null;
                        const next = waiters.shift();
                        next?.();
                    }
                    return {
                        superseded: latestGen > sentGen,
                        latestPrefixedToken: latestToken,
                        latestGeneration: latestGen,
                        confirmedUpToLatest: confirmedGen >= latestGen,
                    };
                };

                NativeModules.AndroidPushProvider = {
                    register: jest.fn(),
                    getActiveProvider: jest.fn(),
                    acquireServerSyncLease: jest.fn(acquireLease),
                    completeServerSyncLease: jest.fn(completeLease),
                    confirmTokenSynced: jest.fn(async (tok: string) => {
                        confirmCalls.push(tok);
                        return confirmedGen >= latestGen && !activeLeaseHolder;
                    }),
                    addListener: jest.fn(),
                    removeListeners: jest.fn(),
                };

                let resolveDeferredPermissions!: (value: {status: string}) => void;
                let permissionsStartedResolve!: () => void;
                const permissionsStarted = new Promise<void>((resolve) => {
                    permissionsStartedResolve = resolve;
                });
                let permCalls = 0;
                require('react-native-permissions').checkNotifications = jest.fn(() => {
                    permCalls++;
                    if (permCalls === 1) {
                        permissionsStartedResolve();
                        return new Promise((resolve) => {
                            resolveDeferredPermissions = resolve;
                        });
                    }
                    return Promise.resolve({status: RESULTS.GRANTED});
                });

                mockClient.setExtraSessionProps.mockImplementation(async (deviceId: string) => {
                    serverObservedTokens.push(deviceId);
                    return {};
                });

                // 1. First WebSocket connect calls setExtraSessionProps while permissions check is deferred.
                const wsFirstConnectCall = setExtraSessionProps(serverUrl, 'WebSocket Reconnect');
                await permissionsStarted;

                // 2. Token rotates to tok-B (gen 2) and another writer (e.g. PushNotifications) calls setExtraSessionProps.
                latestGen = 2;
                latestToken = 'rustore_rn-v2:tok-B';
                const rotationSyncCall = setExtraSessionProps(serverUrl);
                await Promise.resolve();
                await Promise.resolve();

                // Second writer MUST be blocked on the shared per-server lease; nothing sent yet!
                expect(serverObservedTokens).toEqual([]);
                expect(confirmCalls).toEqual([]);

                // 3. Deferred permissions check finally resolves; tok-A finishes and tok-B is written strictly after.
                resolveDeferredPermissions({status: RESULTS.GRANTED});
                const [wsRes, rotRes] = await Promise.all([wsFirstConnectCall, rotationSyncCall]);

                expect(wsRes).toEqual({});
                expect(rotRes).toEqual({});
                expect(serverObservedTokens[0]).toBe('rustore_rn-v2:tok-A');
                expect(serverObservedTokens[serverObservedTokens.length - 1]).toBe('rustore_rn-v2:tok-B');
                expect(confirmedGen).toBe(2);
                expect(confirmCalls.every((t) => t === 'rustore_rn-v2:tok-B')).toBe(true);
            } finally {
                mockQuery.fetch.mockReturnValue(['true']);
                Platform.OS = originalPlatform;
                NativeModules.AndroidPushProvider = originalModule;
            }
        });

        it('should preserve non-Android setExtraSessionProps without acquiring Android lease', async () => {
            const {NativeModules, Platform} = require('react-native');
            const originalPlatform = Platform.OS;
            const originalModule = NativeModules.AndroidPushProvider;

            try {
                Platform.OS = 'ios';
                const acquireMock = jest.fn();
                NativeModules.AndroidPushProvider = {
                    register: jest.fn(),
                    getActiveProvider: jest.fn(),
                    acquireServerSyncLease: acquireMock,
                    completeServerSyncLease: jest.fn(),
                    addListener: jest.fn(),
                    removeListeners: jest.fn(),
                };
                (RESULTS as any).GRANTED = 'granted';
                require('react-native-permissions').checkNotifications = jest.fn().mockResolvedValue({status: RESULTS.GRANTED});
                jest.mocked(getDeviceToken).mockResolvedValueOnce('apple_rn-v2:ios-tok');
                mockClient.setExtraSessionProps.mockResolvedValueOnce({});

                const result = await setExtraSessionProps(serverUrl);

                expect(result).toEqual({});
                expect(acquireMock).not.toHaveBeenCalled();
                expect(mockClient.setExtraSessionProps).toHaveBeenCalledWith(
                    'apple_rn-v2:ios-tok',
                    false,
                    nativeApplicationVersion,
                    undefined,
                    undefined,
                );
            } finally {
                mockQuery.fetch.mockReturnValue(['true']);
                Platform.OS = originalPlatform;
                NativeModules.AndroidPushProvider = originalModule;
            }
        });

        it('should never write legacy app.db FCM token outside lease when native snapshot is null and new RuStore registration completes mid-checkNotifications', async () => {
            const {NativeModules, Platform} = require('react-native');
            const originalPlatform = Platform.OS;
            const originalModule = NativeModules.AndroidPushProvider;

            try {
                Platform.OS = 'android';
                (RESULTS as any).GRANTED = 'granted';

                // Legacy FCM token still lives in app.db Global.deviceToken on upgrade,
                // while native channel snapshot is initially null (before register()).
                jest.mocked(getDeviceToken).mockResolvedValue('android_rn-v2:legacy-fcm-old');
                mockQuery.fetch.mockResolvedValue([{value: '10.2.0'}]);

                let snapshot: {prefixedToken: string; generation: number} | null = null;
                let confirmedGen = 0;
                let leaseCounter = 0;
                let activeLeaseHolder: string | null = null;
                const serverDeviceIdsWritten: string[] = [];
                const confirmedTokens: string[] = [];

                NativeModules.AndroidPushProvider = {
                    register: jest.fn(),
                    getActiveProvider: jest.fn(),
                    acquireServerSyncLease: jest.fn(async (url: string) => {
                        if (!snapshot) {
                            return null;
                        }
                        const leaseId = `lease-${++leaseCounter}`;
                        activeLeaseHolder = leaseId;
                        return {
                            serverUrl: url,
                            leaseId,
                            prefixedToken: snapshot.prefixedToken,
                            generation: snapshot.generation,
                            sessionEpoch: 1,
                        };
                    }),
                    completeServerSyncLease: jest.fn(async (_url: string, leaseId: string, sentGen: number, _sentSessionEpoch: number, succeeded: boolean) => {
                        if (activeLeaseHolder === leaseId) {
                            if (succeeded && sentGen > confirmedGen) {
                                confirmedGen = sentGen;
                            }
                            activeLeaseHolder = null;
                        }
                        return {
                            superseded: Boolean(snapshot && snapshot.generation > sentGen),
                            latestPrefixedToken: snapshot?.prefixedToken ?? null,
                            latestGeneration: snapshot?.generation ?? 0,
                            confirmedUpToLatest: Boolean(snapshot && confirmedGen >= snapshot.generation),
                        };
                    }),
                    confirmTokenSynced: jest.fn(async (tok: string) => {
                        confirmedTokens.push(tok);
                        return true;
                    }),
                    addListener: jest.fn(),
                    removeListeners: jest.fn(),
                };

                let resolveDeferredPermissions!: (value: {status: string}) => void;
                let permissionsStartedResolve!: () => void;
                const permissionsStarted = new Promise<void>((resolve) => {
                    permissionsStartedResolve = resolve;
                });
                let permCalls = 0;
                require('react-native-permissions').checkNotifications = jest.fn(() => {
                    permCalls++;
                    if (permCalls === 1) {
                        permissionsStartedResolve();
                        return new Promise((resolve) => {
                            resolveDeferredPermissions = resolve;
                        });
                    }
                    return Promise.resolve({status: RESULTS.GRANTED});
                });

                mockClient.setExtraSessionProps.mockImplementation(async (deviceId: string) => {
                    serverDeviceIdsWritten.push(deviceId);
                    return {};
                });

                // 1. First connect runs while native snapshot is null and pauses in checkNotifications.
                const firstConnectCall = setExtraSessionProps(serverUrl, 'WebSocket Reconnect');
                await permissionsStarted;

                // 2. Initial RuStore registration creates snapshot (gen 1) and syncs/confirms new token.
                snapshot = {prefixedToken: 'rustore_rn-v2:new-rustore-tok', generation: 1};
                const newRegSyncRes = await setExtraSessionProps(serverUrl);
                expect(newRegSyncRes).toEqual({});
                expect(confirmedTokens).toEqual(['rustore_rn-v2:new-rustore-tok']);

                // 3. Deferred checkNotifications from step 1 finally resolves.
                resolveDeferredPermissions({status: RESULTS.GRANTED});
                const firstConnectRes = await firstConnectCall;
                expect(firstConnectRes).toEqual({});

                // Old legacy FCM token from app.db MUST NEVER be written outside a lease;
                // only the leased RuStore token and an explicit tokenless ('') metadata update occur.
                const nonEmptyTokenWrites = serverDeviceIdsWritten.filter((id) => id !== '');
                expect(nonEmptyTokenWrites).toEqual(['rustore_rn-v2:new-rustore-tok']);
                expect(serverDeviceIdsWritten).not.toContain('android_rn-v2:legacy-fcm-old');
                expect(confirmedGen).toBe(1);
            } finally {
                mockQuery.fetch.mockReturnValue(['true']);
                Platform.OS = originalPlatform;
                NativeModules.AndroidPushProvider = originalModule;
            }
        });

        it('should serialize concurrent iOS setExtraSessionProps across APNs token rotation so the newest token always lands last', async () => {
            const {Platform} = require('react-native');
            const originalPlatform = Platform.OS;

            try {
                Platform.OS = 'ios';
                (RESULTS as any).GRANTED = 'granted';

                let currentToken = 'apple_rn-v2:ios-A';
                jest.mocked(getDeviceToken).mockImplementation(async () => currentToken);

                let resolveFirstPermissions!: (val: {status: string}) => void;
                let firstStartedResolve!: () => void;
                const firstStarted = new Promise<void>((resolve) => {
                    firstStartedResolve = resolve;
                });
                let permCall = 0;
                require('react-native-permissions').checkNotifications = jest.fn(() => {
                    permCall++;
                    if (permCall === 1) {
                        firstStartedResolve();
                        return new Promise((resolve) => {
                            resolveFirstPermissions = resolve;
                        });
                    }
                    return Promise.resolve({status: RESULTS.GRANTED});
                });

                const writtenTokens: string[] = [];
                mockClient.setExtraSessionProps.mockImplementation(async (deviceId: string) => {
                    writtenTokens.push(deviceId);
                    return {};
                });

                // 1. Initial sync reads ios-A and pauses inside checkNotifications.
                const firstSync = setExtraSessionProps(serverUrl);
                await firstStarted;

                // 2. APNs rotates token to ios-B and triggers a second sync while firstSync is still in flight.
                currentToken = 'apple_rn-v2:ios-B';
                const rotatedSync = setExtraSessionProps(serverUrl);
                await Promise.resolve();
                await Promise.resolve();

                // Second sync MUST wait behind the per-server queue until firstSync finishes.
                expect(writtenTokens).toEqual([]);

                // 3. First sync completes; serialized replay + queued sync finish with ios-B last.
                resolveFirstPermissions({status: RESULTS.GRANTED});
                const [firstRes, rotatedRes] = await Promise.all([firstSync, rotatedSync]);

                expect(firstRes).toEqual({});
                expect(rotatedRes).toEqual({});
                expect(writtenTokens[0]).toBe('apple_rn-v2:ios-A');
                expect(writtenTokens[writtenTokens.length - 1]).toBe('apple_rn-v2:ios-B');
            } finally {
                mockQuery.fetch.mockReturnValue(['true']);
                Platform.OS = originalPlatform;
            }
        });

        it('should schedule single bounded foreground reconciliation for preauth/HTTP servers without closing handover early or enqueueing background sync', async () => {
            const {AppState, NativeModules, Platform} = require('react-native');
            const originalPlatform = Platform.OS;
            const originalAppState = AppState.currentState;
            const originalModule = NativeModules.AndroidPushProvider;
            const originalServerDatabases = DatabaseManager.serverDatabases;

            try {
                Platform.OS = 'android';
                AppState.currentState = 'active';
                (RESULTS as any).GRANTED = 'granted';
                require('react-native-permissions').checkNotifications = jest.fn().mockResolvedValue({status: RESULTS.GRANTED});
                DatabaseManager.serverDatabases = {[serverUrl]: {database: mockDatabase}} as any;

                let completeCalls = 0;
                const scheduleBgMock = jest.fn();
                const confirmMock = jest.fn().mockResolvedValue(true);
                const sentTokens: string[] = [];

                NativeModules.AndroidPushProvider = {
                    register: jest.fn(),
                    getActiveProvider: jest.fn(),
                    acquireServerSyncLease: jest.fn(async (url: string) => ({
                        serverUrl: url,
                        leaseId: `lease-${completeCalls + 1}`,
                        prefixedToken: 'rustore_rn-v2:tok-B',
                        generation: 2,
                        sessionEpoch: 1,
                    })),
                    completeServerSyncLease: jest.fn(async () => {
                        completeCalls++;
                        if (completeCalls === 1) {
                            return {
                                superseded: false,
                                latestPrefixedToken: 'rustore_rn-v2:tok-B',
                                latestGeneration: 2,
                                confirmedUpToLatest: false,
                                needsDelayedReconciliation: true,
                                reconcileDelayMs: 25,
                                foregroundReconciliationOnly: true,
                            };
                        }
                        return {
                            superseded: false,
                            latestPrefixedToken: 'rustore_rn-v2:tok-B',
                            latestGeneration: 2,
                            confirmedUpToLatest: true,
                            needsDelayedReconciliation: false,
                            reconcileDelayMs: 0,
                            foregroundReconciliationOnly: false,
                        };
                    }),
                    confirmTokenSynced: confirmMock,
                    scheduleBackgroundTokenSync: scheduleBgMock,
                    addListener: jest.fn(),
                    removeListeners: jest.fn(),
                };

                mockClient.setExtraSessionProps.mockImplementation(async (deviceId: string) => {
                    sentTokens.push(deviceId);
                    return {};
                });

                // 1. First foreground PUT succeeds before durable deadline: handover stays open, no bg worker scheduled.
                const firstRes = await setExtraSessionProps(serverUrl);
                expect(firstRes).toEqual({});
                expect(sentTokens).toEqual(['rustore_rn-v2:tok-B']);
                expect(confirmMock).not.toHaveBeenCalled();
                expect(scheduleBgMock).not.toHaveBeenCalled();

                // 2. After bounded foreground deadline elapses while active, single foreground reconciliation PUT runs and closes handover.
                await new Promise((resolve) => setTimeout(resolve, 60));

                expect(sentTokens).toEqual(['rustore_rn-v2:tok-B', 'rustore_rn-v2:tok-B']);
                expect(confirmMock).toHaveBeenCalledTimes(1);
                expect(confirmMock).toHaveBeenCalledWith('rustore_rn-v2:tok-B');
                expect(scheduleBgMock).not.toHaveBeenCalled();
            } finally {
                AppState.currentState = originalAppState;
                DatabaseManager.serverDatabases = originalServerDatabases;
                mockQuery.fetch.mockReturnValue(['true']);
                Platform.OS = originalPlatform;
                NativeModules.AndroidPushProvider = originalModule;
            }
        });

        it('should postpone foreground-only delayed reconciliation if AppState leaves active while awaiting checkNotifications', async () => {
            const {AppState, NativeModules, Platform} = require('react-native');
            const originalPlatform = Platform.OS;
            const originalAppState = AppState.currentState;
            const originalModule = NativeModules.AndroidPushProvider;
            const originalServerDatabases = DatabaseManager.serverDatabases;

            try {
                Platform.OS = 'android';
                AppState.currentState = 'active';
                (RESULTS as any).GRANTED = 'granted';
                DatabaseManager.serverDatabases = {[serverUrl]: {database: mockDatabase}} as any;

                const completeCalls: Array<{succeeded: boolean; ambiguous: boolean}> = [];
                const confirmMock = jest.fn().mockResolvedValue(true);
                const sentTokens: string[] = [];

                NativeModules.AndroidPushProvider = {
                    register: jest.fn(),
                    getActiveProvider: jest.fn(),
                    acquireServerSyncLease: jest.fn(async (url: string) => ({
                        serverUrl: url,
                        leaseId: `lease-${completeCalls.length + 1}`,
                        prefixedToken: 'rustore_rn-v2:tok-B',
                        generation: 2,
                        sessionEpoch: 1,
                    })),
                    completeServerSyncLease: jest.fn(async (_u: string, _l: string, _g: number, _e: number, succeeded: boolean, ambiguous: boolean) => {
                        completeCalls.push({succeeded, ambiguous});
                        return {
                            superseded: false,
                            latestPrefixedToken: 'rustore_rn-v2:tok-B',
                            latestGeneration: 2,
                            confirmedUpToLatest: false,
                            needsDelayedReconciliation: true,
                            reconcileDelayMs: 25,
                            foregroundReconciliationOnly: true,
                        };
                    }),
                    confirmTokenSynced: confirmMock,
                    addListener: jest.fn(),
                    removeListeners: jest.fn(),
                };

                // Simulate AppState leaving 'active' while checkNotifications() is awaiting during foreground-only pass.
                require('react-native-permissions').checkNotifications = jest.fn(async () => {
                    AppState.currentState = 'background';
                    return {status: RESULTS.GRANTED};
                });

                mockClient.setExtraSessionProps.mockImplementation(async (deviceId: string) => {
                    sentTokens.push(deviceId);
                    return {};
                });

                const res = await setExtraSessionProps(serverUrl, undefined, true);
                expect(res.error).toBeDefined();
                expect(sentTokens).toEqual([]);
                expect(completeCalls).toEqual([{succeeded: false, ambiguous: false}]);
                expect(confirmMock).not.toHaveBeenCalled();
            } finally {
                AppState.currentState = originalAppState;
                DatabaseManager.serverDatabases = originalServerDatabases;
                mockQuery.fetch.mockReturnValue(['true']);
                Platform.OS = originalPlatform;
                NativeModules.AndroidPushProvider = originalModule;
            }
        });

        it('should arm foreground reconciliation on ambiguous failure at due time and retry bounded transient misses while active', async () => {
            const {AppState, NativeModules, Platform} = require('react-native');
            const originalPlatform = Platform.OS;
            const originalAppState = AppState.currentState;
            const originalModule = NativeModules.AndroidPushProvider;
            const originalServerDatabases = DatabaseManager.serverDatabases;

            try {
                Platform.OS = 'android';
                AppState.currentState = 'active';
                (RESULTS as any).GRANTED = 'granted';
                require('react-native-permissions').checkNotifications = jest.fn().mockResolvedValue({status: RESULTS.GRANTED});
                DatabaseManager.serverDatabases = {[serverUrl]: {database: mockDatabase}} as any;

                let attempt = 0;
                const confirmMock = jest.fn().mockResolvedValue(true);
                const sentTokens: string[] = [];

                NativeModules.AndroidPushProvider = {
                    register: jest.fn(),
                    getActiveProvider: jest.fn(),
                    acquireServerSyncLease: jest.fn(async (url: string) => ({
                        serverUrl: url,
                        leaseId: `lease-${attempt + 1}`,
                        prefixedToken: 'rustore_rn-v2:tok-B',
                        generation: 2,
                        sessionEpoch: 1,
                    })),
                    completeServerSyncLease: jest.fn(async () => {
                        attempt++;
                        if (attempt === 1) {
                            // 1. Ambiguous failure before due time -> arms due-time reconciliation (30ms).
                            return {
                                superseded: false,
                                latestPrefixedToken: 'rustore_rn-v2:tok-B',
                                latestGeneration: 2,
                                confirmedUpToLatest: false,
                                needsDelayedReconciliation: true,
                                reconcileDelayMs: 30,
                                foregroundReconciliationOnly: true,
                            };
                        }
                        if (attempt === 2) {
                            // 2. Due-time attempt hits a transient miss -> bounded retry armed (25ms).
                            return {
                                superseded: false,
                                latestPrefixedToken: 'rustore_rn-v2:tok-B',
                                latestGeneration: 2,
                                confirmedUpToLatest: false,
                                needsDelayedReconciliation: true,
                                reconcileDelayMs: 25,
                                foregroundReconciliationOnly: true,
                            };
                        }

                        // 3. Bounded retry succeeds and clears watermark.
                        return {
                            superseded: false,
                            latestPrefixedToken: 'rustore_rn-v2:tok-B',
                            latestGeneration: 2,
                            confirmedUpToLatest: true,
                            needsDelayedReconciliation: false,
                            reconcileDelayMs: 0,
                            foregroundReconciliationOnly: false,
                        };
                    }),
                    confirmTokenSynced: confirmMock,
                    addListener: jest.fn(),
                    removeListeners: jest.fn(),
                };

                let httpCalls = 0;
                mockClient.setExtraSessionProps.mockImplementation(async (deviceId: string) => {
                    httpCalls++;
                    sentTokens.push(deviceId);
                    if (httpCalls === 1) {
                        throw new Error('socket timeout after write');
                    }
                    if (httpCalls === 2) {
                        throw Object.assign(new Error('temporary outage'), {status_code: 503});
                    }
                    return {};
                });

                const initialRes = await setExtraSessionProps(serverUrl);
                expect(initialRes.error).toBeDefined();
                expect(sentTokens).toEqual(['rustore_rn-v2:tok-B']);
                expect(confirmMock).not.toHaveBeenCalled();

                // Wait past due time (30ms) + bounded transient retry (25ms).
                await new Promise((resolve) => setTimeout(resolve, 120));

                expect(sentTokens).toEqual(['rustore_rn-v2:tok-B', 'rustore_rn-v2:tok-B', 'rustore_rn-v2:tok-B']);
                expect(confirmMock).toHaveBeenCalledTimes(1);
                expect(confirmMock).toHaveBeenCalledWith('rustore_rn-v2:tok-B');
            } finally {
                AppState.currentState = originalAppState;
                DatabaseManager.serverDatabases = originalServerDatabases;
                mockQuery.fetch.mockReturnValue(['true']);
                Platform.OS = originalPlatform;
                NativeModules.AndroidPushProvider = originalModule;
            }
        });

        it('should handle rejected client.setExtraSessionProps (e.g. old server HTTP 400) without unhandled rejection', async () => {
            const http400 = Object.assign(new Error('invalid device id'), {status_code: 400});
            mockClient.setExtraSessionProps.mockRejectedValueOnce(http400);
            jest.mocked(getDeviceToken).mockResolvedValueOnce('huawei_rn-v2:hms-token');

            const result = await setExtraSessionProps(serverUrl);

            expect(result).toEqual({error: http400});
        });
    });

    describe('verifyPushProxy', () => {
        it('skips the device ping for a previously verified server', async () => {
            jest.mocked(getDeviceToken).mockResolvedValueOnce('deviceToken');
            mockCollection.find.mockResolvedValueOnce({value: PUSH_PROXY_STATUS_VERIFIED});

            await verifyPushProxy(serverUrl);

            expect(mockClient.ping).not.toHaveBeenCalled();
            expect(mockOperator.handleSystem).not.toHaveBeenCalled();
        });

        it('should handle error gracefully', async () => {
            jest.mocked(getDeviceToken).mockResolvedValueOnce('deviceToken');
            mockClient.ping.mockRejectedValueOnce(new Error('Network error'));

            await verifyPushProxy(serverUrl);

            expect(mockOperator.handleSystem).not.toHaveBeenCalled();
        });

        it.each(['true', true])('recovers a previously unavailable server when it accepts the current device (%p)', async (reply) => {
            jest.mocked(getDeviceToken).mockResolvedValueOnce('deviceToken');
            mockCollection.find.mockResolvedValueOnce({value: PUSH_PROXY_STATUS_NOT_AVAILABLE});
            mockClient.ping.mockResolvedValueOnce({
                data: {
                    CanReceiveNotifications: reply,
                },
            });

            await verifyPushProxy(serverUrl);

            expect(mockClient.ping).toHaveBeenCalledWith('deviceToken', undefined, undefined);
            expect(mockOperator.handleSystem).toHaveBeenCalledWith({
                systems: [{
                    id: SYSTEM_IDENTIFIERS.PUSH_VERIFICATION_STATUS,
                    value: PUSH_PROXY_STATUS_VERIFIED,
                }],
                prepareRecordsOnly: false,
            });
        });

        it('should handle missing device token', async () => {
            jest.mocked(getDeviceToken).mockResolvedValueOnce('');

            await verifyPushProxy(serverUrl);

            expect(mockClient.ping).not.toHaveBeenCalled();
        });

        it.each(['false', false])('stores an unavailable push status when the server rejects the device (%p)', async (reply) => {
            jest.mocked(getDeviceToken).mockResolvedValueOnce('deviceToken');
            mockClient.ping.mockResolvedValueOnce({
                data: {
                    CanReceiveNotifications: reply,
                },
            });

            await verifyPushProxy(serverUrl);

            expect(mockOperator.handleSystem).toHaveBeenCalledWith({
                systems: [{
                    id: SYSTEM_IDENTIFIERS.PUSH_VERIFICATION_STATUS,
                    value: 'not_available',
                }],
                prepareRecordsOnly: false,
            });
        });

        it.each(['unknown', undefined])('does not mark an inconclusive push reply (%s) as verified', async (reply) => {
            jest.mocked(getDeviceToken).mockResolvedValueOnce('deviceToken');
            mockClient.ping.mockResolvedValueOnce({
                data: {
                    CanReceiveNotifications: reply,
                },
            });

            await verifyPushProxy(serverUrl);

            expect(mockOperator.handleSystem).not.toHaveBeenCalled();
        });

        it('should handle network error', async () => {
            jest.mocked(getDeviceToken).mockResolvedValueOnce('deviceToken');
            mockClient.ping.mockRejectedValueOnce(new Error('Network error'));

            await verifyPushProxy(serverUrl);

            expect(mockOperator.handleSystem).not.toHaveBeenCalled();
        });
    });

    describe('handleEntryAfterLoadNavigation', () => {

        const teamMembers = [{team_id: 'team1', delete_at: 0} as TeamMembership];
        const channelMembers = [{channel_id: 'channel1'} as ChannelMembership];

        it('should handle first load or no team scenario', async () => {
            await handleEntryAfterLoadNavigation(
                serverUrl,
                teamMembers,
                channelMembers,
                'team1',
                'channel1',
                'initialTeam1',
                'initialChannel1',
                false,
            );

            expect(mockOperator.handleSystem).toHaveBeenCalled();
        });

        it('should handle current team switch during loading', async () => {
            jest.mocked(getCurrentTeamId).mockResolvedValueOnce('team2');
            await handleEntryAfterLoadNavigation(
                serverUrl,
                teamMembers,
                channelMembers,
                'team1',
                'channel1',
                'initialTeam1',
                'initialChannel1',
                false,
            );

            expect(handleKickFromTeam).toHaveBeenCalled();
        });

        it('should handle initial team switch during loading', async () => {
            jest.mocked(getCurrentTeamId).mockResolvedValueOnce('team1');
            await handleEntryAfterLoadNavigation(
                serverUrl,
                teamMembers,
                channelMembers,
                'team1',
                'channel1',
                'initialTeam1',
                'initialChannel1',
                false,
            );

            expect(handleKickFromTeam).toHaveBeenCalled();
        });

        it('should handle initial team switch during loading', async () => {
            jest.mocked(getCurrentTeamId).mockResolvedValueOnce('team1');
            await handleEntryAfterLoadNavigation(
                serverUrl,
                teamMembers,
                channelMembers,
                'team1',
                'channel1',
                'initialTeam1',
                'initialChannel1',
                true,
            );

            expect(setCurrentTeamAndChannelId).toHaveBeenCalled();
        });

        it('should handle current channel switch during loading', async () => {
            jest.mocked(getCurrentTeamId).mockResolvedValueOnce('team1');
            jest.mocked(getCurrentChannelId).mockResolvedValueOnce('channel2');
            await handleEntryAfterLoadNavigation(
                serverUrl,
                teamMembers,
                channelMembers,
                'team1',
                'channel1',
                'team1',
                'initialChannel1',
                true,
            );

            expect(setCurrentTeamAndChannelId).toHaveBeenCalled();
        });

        it('should handle initial channel switch during loading', async () => {
            jest.mocked(getCurrentTeamId).mockResolvedValueOnce('team1');
            jest.mocked(getCurrentChannelId).mockResolvedValueOnce('channel1');
            await handleEntryAfterLoadNavigation(
                serverUrl,
                teamMembers,
                channelMembers,
                'team1',
                'channel1',
                'team1',
                'initialChannel1',
                true,
            );

            expect(setCurrentTeamAndChannelId).toHaveBeenCalled();
        });

        it('should handle current channel switch during loading - thread mounted', async () => {
            jest.spyOn(NavigationStore, 'getScreensInStack').mockReturnValue([Screens.THREAD]);
            jest.mocked(getCurrentTeamId).mockResolvedValueOnce('team1');
            jest.mocked(getCurrentChannelId).mockResolvedValueOnce('channel2');
            await handleEntryAfterLoadNavigation(
                serverUrl,
                teamMembers,
                channelMembers,
                'team1',
                'channel1',
                'team1',
                'initialChannel1',
                true,
            );

            expect(handleKickFromChannel).toHaveBeenCalled();
        });

        it('should handle initial channel switch during loading - thread mounted', async () => {
            jest.spyOn(NavigationStore, 'getScreensInStack').mockReturnValue([Screens.THREAD]);
            jest.mocked(getCurrentTeamId).mockResolvedValueOnce('team1');
            jest.mocked(getCurrentChannelId).mockResolvedValueOnce('channel1');
            await handleEntryAfterLoadNavigation(
                serverUrl,
                teamMembers,
                channelMembers,
                'team1',
                'channel1',
                'team1',
                'initialChannel1',
                true,
            );

            expect(handleKickFromChannel).toHaveBeenCalled();
        });

        describe('when the open channel is missing after the sync', () => {
            const kickOpenChannel = () => handleEntryAfterLoadNavigation(serverUrl, teamMembers, channelMembers, 'team1', 'channel1', 'team1', 'initialChannel1', true);

            beforeEach(() => {
                jest.spyOn(NavigationStore, 'getScreensInStack').mockReturnValue([Screens.CHANNEL]);
                jest.mocked(getCurrentTeamId).mockResolvedValueOnce('team1');
                jest.mocked(getCurrentChannelId).mockResolvedValueOnce('channel1');
                jest.mocked(getChannelById).mockResolvedValue(TestHelper.fakeChannelModel({id: 'channel1', type: 'O'}));
                jest.mocked(isChannelAccessEnforced).mockResolvedValue(true);
            });

            it('should report a read access denial as revoked access', async () => {
                jest.mocked(fetchChannelById).mockResolvedValue({error: {server_error_id: ServerErrors.CHANNEL_ACCESS_DENIED, status_code: 403}});

                await kickOpenChannel();

                expect(handleKickFromChannel).toHaveBeenCalledWith(serverUrl, 'channel1', Events.CHANNEL_ACCESS_REVOKED);
            });

            it('should report any other cause as a removal without asking the server while access is not enforced', async () => {
                jest.mocked(isChannelAccessEnforced).mockResolvedValue(false);

                await kickOpenChannel();

                expect(fetchChannelById).not.toHaveBeenCalled();
                expect(handleKickFromChannel).toHaveBeenCalledWith(serverUrl, 'channel1', undefined);
            });
        });

        it('should handle error gracefully', async () => {
            (DatabaseManager.getServerDatabaseAndOperator as jest.Mock).mockImplementation(() => {
                throw new Error('Test error');
            });

            await handleEntryAfterLoadNavigation(
                serverUrl,
                teamMembers,
                channelMembers,
                'team1',
                'channel1',
                'initialTeam1',
                'initialChannel1',
                false,
            );

            expect(logDebug).toHaveBeenCalled();
        });

        it('should handle tablet device scenario', async () => {
            jest.spyOn(NavigationStore, 'getScreensInStack').mockReturnValue([]);
            jest.spyOn(require('@utils/helpers'), 'isTablet').mockReturnValue(true);

            await handleEntryAfterLoadNavigation(
                serverUrl,
                teamMembers,
                channelMembers,
                'team1',
                'channel1',
                'initialTeam1',
                'initialChannel1',
                false,
            );

            expect(mockOperator.handleSystem).toHaveBeenCalled();
        });

        it('should handle channel screen mounted scenario', async () => {
            jest.spyOn(NavigationStore, 'getScreensInStack').mockReturnValue([Screens.CHANNEL]);
            jest.spyOn(require('@utils/helpers'), 'isTablet').mockReturnValue(false);

            await handleEntryAfterLoadNavigation(
                serverUrl,
                teamMembers,
                channelMembers,
                'team1',
                'differentChannel',
                'team1',
                'initialChannel1',
                false,
            );

            expect(mockOperator.handleSystem).toHaveBeenCalled();
        });

        it('should handle threads screen mounted scenario', async () => {
            jest.spyOn(NavigationStore, 'getScreensInStack').mockReturnValue([Screens.THREAD]);
            jest.spyOn(require('@utils/helpers'), 'isTablet').mockReturnValue(false);

            await handleEntryAfterLoadNavigation(
                serverUrl,
                teamMembers,
                channelMembers,
                'team1',
                'differentChannel',
                'team1',
                'initialChannel1',
                false,
            );

            expect(mockOperator.handleSystem).toHaveBeenCalled();
        });

        it('should handle kick from team scenario', async () => {
            jest.spyOn(NavigationStore, 'getScreensInStack').mockReturnValue([]);

            await handleEntryAfterLoadNavigation(
                serverUrl,
                teamMembers,
                channelMembers,
                'differentTeam',
                'channel1',
                'initialTeam1',
                'initialChannel1',
                false,
            );

            expect(mockOperator.handleSystem).toHaveBeenCalled();
        });
    });
});
