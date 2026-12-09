// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

// Use the real DatabaseManager (not the mock) to test ZPM wiring.
jest.unmock('@database/manager');

// Replace SQLiteAdapter with LokiJS so the real manager works in Jest.
jest.mock('@nozbe/watermelondb/adapters/sqlite', () => {
    const LokiJSAdapter = require('@nozbe/watermelondb/adapters/lokijs').default;
    return {
        __esModule: true,
        default: LokiJSAdapter,
    };
});

// Mock @queries/app/servers to break the circular dependency with @database/manager.
jest.mock('@queries/app/servers', () => ({
    getServer: jest.fn(),
    getServerStrict: jest.fn(),
}));

jest.mock('@utils/mattermost_managed', () => ({
    getIOSAppGroupDetails: jest.fn(() => ({
        appGroupIdentifier: 'group.test',
        appGroupSharedDirectory: '/tmp/test',
        appGroupDatabase: '/tmp/test/databases',
    })),
    deleteIOSDatabase: jest.fn(),
    renameIOSDatabase: jest.fn(),
}));

jest.mock('@helpers/database/upgrade', () => ({
    beforeUpgrade: jest.fn(),
}));

jest.mock('@init/credentials', () => ({
    removePreauthSecret: jest.fn(),
}));

import {NativeModules, Platform} from 'react-native';

import DatabaseManager from '@database/manager';
import {getServer, getServerStrict} from '@queries/app/servers';

import type ServersModel from '@typings/database/models/app/servers';

const serverUrl = 'https://zpm-test.example.com';

describe('DatabaseManager ZPM wiring', () => {
    beforeEach(() => {
        jest.clearAllMocks();
    });

    afterEach(() => {
        jest.restoreAllMocks();
    });

    it('createServerDatabase deletes stale SQLite files when persistenceFlag is zero-persistence', async () => {
        jest.mocked(getServer).mockResolvedValue({persistenceFlag: 'zero-persistence'} as unknown as ServersModel);
        const deleteDbSpy = jest.spyOn(DatabaseManager as any, 'deleteServerDatabaseFiles').mockResolvedValue(undefined);

        await DatabaseManager.createServerDatabase({
            config: {dbName: serverUrl, serverUrl},
        });

        expect(deleteDbSpy).toHaveBeenCalledWith(serverUrl);
    });

    it('createServerDatabase does not delete SQLite files when persistenceFlag is not set', async () => {
        jest.mocked(getServer).mockResolvedValue({persistenceFlag: ''} as unknown as ServersModel);
        const deleteDbSpy = jest.spyOn(DatabaseManager as any, 'deleteServerDatabaseFiles').mockResolvedValue(undefined);

        await DatabaseManager.createServerDatabase({
            config: {dbName: serverUrl, serverUrl},
        });

        expect(deleteDbSpy).not.toHaveBeenCalled();
    });

    it('createServerDatabase does not delete SQLite files when persistenceFlag is wiped', async () => {
        jest.mocked(getServer).mockResolvedValue({persistenceFlag: 'wiped'} as unknown as ServersModel);
        const deleteDbSpy = jest.spyOn(DatabaseManager as any, 'deleteServerDatabaseFiles').mockResolvedValue(undefined);

        await DatabaseManager.createServerDatabase({
            config: {dbName: serverUrl, serverUrl},
        });

        expect(deleteDbSpy).not.toHaveBeenCalled();
    });

    it('deleteServerDatabase clears native confirmed push registration and advances epoch even before push_provider subscribes', async () => {
        const originalOS = Platform.OS;
        const originalNative = NativeModules.BettermostPushProvider;
        const originalAppDb = DatabaseManager.appDatabase;
        try {
            Platform.OS = 'android';
            const clearMock = jest.fn();
            NativeModules.BettermostPushProvider = {
                clearConfirmedServerDeviceToken: clearMock,
            };
            const updateMock = jest.fn(async (fn: (record: {lastActiveAt: number; identifier: string}) => void) => {
                fn({lastActiveAt: 100, identifier: 'id-1'});
            });
            DatabaseManager.appDatabase = {
                database: {
                    write: jest.fn(async (fn: () => Promise<void>) => fn()),
                    collections: {
                        get: jest.fn(() => ({
                            create: jest.fn(async () => undefined),
                        })),
                    },
                },
            } as any;
            jest.mocked(getServer).mockResolvedValue({update: updateMock} as unknown as ServersModel);
            jest.spyOn(DatabaseManager as any, 'deleteServerDatabaseFiles').mockResolvedValue(undefined);

            const beforeEpoch = DatabaseManager.getServerLifecycleEpoch(serverUrl);
            await DatabaseManager.deleteServerDatabase(serverUrl);

            const afterEpoch = DatabaseManager.getServerLifecycleEpoch(serverUrl);
            expect(afterEpoch).toBe(beforeEpoch + 1);
            expect(clearMock).toHaveBeenCalledWith(serverUrl, afterEpoch);
        } finally {
            Platform.OS = originalOS;
            NativeModules.BettermostPushProvider = originalNative;
            DatabaseManager.appDatabase = originalAppDb;
        }
    });

    it('deleteServerDatabase aborts without deleting files when a concurrent createServerDatabase replaces the session during await', async () => {
        const originalAppDb = DatabaseManager.appDatabase;
        const originalServerDatabases = DatabaseManager.serverDatabases;
        const targetServerUrl = 'https://concurrent-wipe.example.com';
        const dbA = {id: 'db-A'} as any;
        const dbB = {id: 'db-B'} as any;
        try {
            DatabaseManager.serverDatabases = {
                [targetServerUrl]: {database: dbA} as any,
            };
            const expectedEpoch = DatabaseManager.getServerLifecycleEpoch(targetServerUrl);
            const updateMock = jest.fn();
            const deleteFilesSpy = jest.spyOn(DatabaseManager as any, 'deleteServerDatabaseFiles').mockResolvedValue(undefined);
            DatabaseManager.appDatabase = {
                database: {
                    write: jest.fn(async (fn: () => Promise<void>) => fn()),
                    collections: {
                        get: jest.fn(() => ({
                            create: jest.fn(async () => undefined),
                        })),
                    },
                },
            } as any;

            let resolveGetServer!: (s: ServersModel) => void;
            const deferredServer = new Promise<ServersModel>((resolve) => {
                resolveGetServer = resolve;
            });
            jest.mocked(getServerStrict).mockReturnValueOnce(deferredServer);

            const deletePromise = DatabaseManager.deleteServerDatabase(targetServerUrl, {
                expectedDatabase: dbA,
                expectedLifecycleEpoch: expectedEpoch,
            });

            // Simulate concurrent sign-in replacing DB for user B while getServerStrict is pending.
            DatabaseManager.serverDatabases[targetServerUrl] = {database: dbB} as any;
            resolveGetServer({update: updateMock} as unknown as ServersModel);

            const deleted = await deletePromise;
            expect(deleted).toBe(false);
            expect(updateMock).not.toHaveBeenCalled();
            expect(deleteFilesSpy).not.toHaveBeenCalled();
            expect(DatabaseManager.serverDatabases[targetServerUrl]?.database).toBe(dbB);
        } finally {
            DatabaseManager.appDatabase = originalAppDb;
            DatabaseManager.serverDatabases = originalServerDatabases;
        }
    });

    it('deleteServerDatabase surfaces strict lookup failure instead of reporting false success', async () => {
        const originalAppDb = DatabaseManager.appDatabase;
        const originalServerDatabases = DatabaseManager.serverDatabases;
        const targetServerUrl = 'https://strict-lookup-fail.example.com';
        const dbA = {id: 'db-A'} as any;
        try {
            DatabaseManager.serverDatabases = {
                [targetServerUrl]: {database: dbA} as any,
            };
            DatabaseManager.appDatabase = {
                database: {write: jest.fn()},
            } as any;
            const expectedEpoch = DatabaseManager.getServerLifecycleEpoch(targetServerUrl);
            jest.mocked(getServerStrict).mockRejectedValueOnce(new Error('sqlite io error'));

            await expect(DatabaseManager.deleteServerDatabase(targetServerUrl, {
                expectedDatabase: dbA,
                expectedLifecycleEpoch: expectedEpoch,
            })).rejects.toThrow('sqlite io error');
        } finally {
            DatabaseManager.appDatabase = originalAppDb;
            DatabaseManager.serverDatabases = originalServerDatabases;
        }
    });

    it('fences createServerDatabase until committed guarded deletion finishes handle and file cleanup', async () => {
        const originalAppDb = DatabaseManager.appDatabase;
        const originalServerDatabases = DatabaseManager.serverDatabases;
        const targetServerUrl = 'https://fenced-cleanup.example.com';
        const dbA = {id: 'db-A'} as any;
        try {
            DatabaseManager.serverDatabases = {
                [targetServerUrl]: {database: dbA} as any,
            };
            const expectedEpoch = DatabaseManager.getServerLifecycleEpoch(targetServerUrl);
            const events: string[] = [];

            let resolveFileDelete!: () => void;
            const deferredFileDelete = new Promise<void>((resolve) => {
                resolveFileDelete = () => {
                    events.push('delete-files-done');
                    resolve();
                };
            });

            let createPromise: Promise<unknown> | undefined;
            const updateMock = jest.fn(async (fn: (record: {lastActiveAt: number; identifier: string}) => void) => {
                fn({lastActiveAt: 100, identifier: 'id-1'});
                events.push('row-updated');

                // Start a concurrent createServerDatabase right after the row write commits,
                // before handle/file cleanup finishes.
                createPromise = DatabaseManager.createServerDatabase({
                    config: {
                        dbName: targetServerUrl,
                        displayName: 'B',
                        identifier: 'id-b',
                        serverUrl: targetServerUrl,
                    },
                }).then((res) => {
                    events.push('create-finished');
                    return res;
                });
            });

            DatabaseManager.appDatabase = {
                database: {
                    write: jest.fn(async (fn: () => Promise<void>) => fn()),
                    collections: {
                        get: jest.fn(() => ({
                            create: jest.fn(async () => undefined),
                        })),
                    },
                },
            } as any;
            jest.mocked(getServerStrict).mockResolvedValueOnce({update: updateMock} as unknown as ServersModel);
            jest.mocked(getServer).mockImplementation(async () => {
                events.push('create-getServer');
                return undefined;
            });
            jest.spyOn(DatabaseManager as any, 'deleteServerDatabaseFiles').mockImplementationOnce(async () => {
                events.push('delete-files-start');
                await deferredFileDelete;
            });

            const deletePromise = DatabaseManager.deleteServerDatabase(targetServerUrl, {
                expectedDatabase: dbA,
                expectedLifecycleEpoch: expectedEpoch,
            });

            await new Promise((resolve) => setImmediate(resolve));
            await new Promise((resolve) => setImmediate(resolve));

            // File deletion has started, and createServerDatabase MUST be fenced before getServer/open.
            expect(events).toEqual(['row-updated', 'delete-files-start']);
            expect(DatabaseManager.serverDatabases[targetServerUrl]).toBeUndefined();

            resolveFileDelete();
            const deleted = await deletePromise;
            await createPromise;

            // Cleanup completed before createServerDatabase proceeded to getServer/open,
            // and deleteServerDatabase reported false so terminateSession skips post-DB cookie/cache wipes for B.
            expect(deleted).toBe(false);
            expect(events).toEqual([
                'row-updated',
                'delete-files-start',
                'delete-files-done',
                'create-getServer',
                'create-finished',
            ]);
        } finally {
            DatabaseManager.appDatabase = originalAppDb;
            DatabaseManager.serverDatabases = originalServerDatabases;
        }
    });

    it('awaits ordinary destroyServerDatabase row destroy and chains concurrent removals before same-URL createServerDatabase', async () => {
        const originalAppDb = DatabaseManager.appDatabase;
        const originalServerDatabases = DatabaseManager.serverDatabases;
        const targetServerUrl = 'https://ordinary-remove-reopen.example.com';
        try {
            DatabaseManager.serverDatabases = {
                [targetServerUrl]: {database: {id: 'db-1'}} as any,
            };
            const events: string[] = [];

            let resolveDestroyWrite!: () => void;
            const deferredDestroyWrite = new Promise<void>((resolve) => {
                resolveDestroyWrite = () => {
                    events.push('destroy-row-done');
                    resolve();
                };
            });

            DatabaseManager.appDatabase = {
                database: {
                    write: jest.fn(async (fn: () => Promise<void>) => fn()),
                    collections: {
                        get: jest.fn(() => ({
                            create: jest.fn(async () => undefined),
                        })),
                    },
                },
            } as any;

            const serverRecord = {
                destroyPermanently: jest.fn(async () => {
                    events.push('destroy-row-start');
                    await deferredDestroyWrite;
                }),
                update: jest.fn(async () => {
                    events.push('second-removal-update');
                }),
            } as unknown as ServersModel;

            jest.mocked(getServer).
                mockResolvedValueOnce(serverRecord). // 1st ordinary destroyServerDatabase
                mockResolvedValueOnce(undefined). // 2nd queued removal sees row already gone
                mockImplementation(async () => {
                    events.push('create-getServer');
                    return undefined;
                });

            jest.spyOn(DatabaseManager as any, 'deleteServerDatabaseFiles').mockImplementation(async () => {
                events.push('delete-files');
            });

            // 1. Ordinary Remove Server (unguarded destroyServerDatabase) pauses inside row destroy write.
            const destroyPromise = DatabaseManager.destroyServerDatabase(targetServerUrl);
            await new Promise((resolve) => setImmediate(resolve));
            await new Promise((resolve) => setImmediate(resolve));
            expect(events).toEqual(['destroy-row-start']);

            // 2. Second concurrent removal + immediate same-URL reopen arrive while first is in flight.
            const secondRemovalPromise = DatabaseManager.deleteServerDatabase(targetServerUrl);
            const reopenPromise = DatabaseManager.createServerDatabase({
                config: {
                    dbName: targetServerUrl,
                    displayName: 'Reopened',
                    identifier: 'id-reopen',
                    serverUrl: targetServerUrl,
                },
            });

            await new Promise((resolve) => setImmediate(resolve));
            expect(events).toEqual(['destroy-row-start']);

            // Release first destroy write -> finishes destroy + deleteFiles -> second removal drains -> reopen runs LAST.
            resolveDestroyWrite();
            await Promise.all([destroyPromise, secondRemovalPromise, reopenPromise]);

            expect(events).toEqual([
                'destroy-row-start',
                'destroy-row-done',
                'delete-files',
                'create-getServer',
            ]);
        } finally {
            DatabaseManager.appDatabase = originalAppDb;
            DatabaseManager.serverDatabases = originalServerDatabases;
        }
    });

    it('serializes A (remove) -> C (create) -> B (remove) per URL so C and B never overlap after A completes', async () => {
        const originalAppDb = DatabaseManager.appDatabase;
        const originalServerDatabases = DatabaseManager.serverDatabases;
        const targetServerUrl = 'https://acb-order.example.com';
        try {
            DatabaseManager.serverDatabases = {
                [targetServerUrl]: {database: {id: 'db-A'}} as any,
            };
            const events: string[] = [];

            let resolveADeleteFiles!: () => void;
            const deferredADeleteFiles = new Promise<void>((resolve) => {
                resolveADeleteFiles = () => {
                    events.push('A-delete-files-done');
                    resolve();
                };
            });

            let resolveCCreateGetServer!: () => void;
            const deferredCCreateGetServer = new Promise<undefined>((resolve) => {
                resolveCCreateGetServer = () => {
                    events.push('C-create-done');
                    resolve(undefined);
                };
            });

            DatabaseManager.appDatabase = {
                database: {
                    write: jest.fn(async (fn: () => Promise<void>) => fn()),
                    collections: {
                        get: jest.fn(() => ({
                            create: jest.fn(async () => undefined),
                        })),
                    },
                },
            } as any;

            const serverRecordA = {
                update: jest.fn(async () => {
                    events.push('A-row-updated');
                }),
            } as unknown as ServersModel;

            const serverRecordB = {
                update: jest.fn(async () => {
                    events.push('B-row-updated');
                }),
            } as unknown as ServersModel;

            jest.mocked(getServer).
                mockResolvedValueOnce(serverRecordA). // A lookup
                mockImplementationOnce(async () => { // C lookup (inside createServerDatabase)
                    events.push('C-create-start');
                    return deferredCCreateGetServer;
                }).
                mockImplementationOnce(async () => { // B lookup (must NOT start until C completes)
                    events.push('B-lookup-start');
                    return serverRecordB;
                });

            jest.spyOn(DatabaseManager as any, 'deleteServerDatabaseFiles').
                mockImplementationOnce(async () => {
                    events.push('A-delete-files-start');
                    await deferredADeleteFiles;
                }).
                mockImplementationOnce(async () => {
                    events.push('B-delete-files');
                });

            // 1. Removal A starts and blocks in deleteServerDatabaseFiles.
            const removeAPromise = DatabaseManager.deleteServerDatabase(targetServerUrl);
            await new Promise((resolve) => setImmediate(resolve));
            await new Promise((resolve) => setImmediate(resolve));
            expect(events).toEqual(['A-row-updated', 'A-delete-files-start']);

            // 2. Create C arrives while A is in flight, followed by Removal B BEFORE A completes.
            const createCPromise = DatabaseManager.createServerDatabase({
                config: {
                    dbName: targetServerUrl,
                    displayName: 'C',
                    identifier: 'id-c',
                    serverUrl: targetServerUrl,
                },
            });
            const removeBPromise = DatabaseManager.deleteServerDatabase(targetServerUrl);

            // 3. Release A -> ONLY C must resume; B MUST stay blocked behind C!
            resolveADeleteFiles();
            await removeAPromise;
            await new Promise((resolve) => setImmediate(resolve));
            await new Promise((resolve) => setImmediate(resolve));
            expect(events).toEqual(['A-row-updated', 'A-delete-files-start', 'A-delete-files-done', 'C-create-start']);

            // 4. Release C -> C completes BEFORE B starts lookup/row-update/unlink!
            resolveCCreateGetServer();
            await Promise.all([createCPromise, removeBPromise]);

            expect(events).toEqual([
                'A-row-updated',
                'A-delete-files-start',
                'A-delete-files-done',
                'C-create-start',
                'C-create-done',
                'B-lookup-start',
                'B-row-updated',
                'B-delete-files',
            ]);
        } finally {
            DatabaseManager.appDatabase = originalAppDb;
            DatabaseManager.serverDatabases = originalServerDatabases;
        }
    });
});
