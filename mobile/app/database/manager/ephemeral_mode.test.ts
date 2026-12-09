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
import {getServer} from '@queries/app/servers';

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
                },
            } as any;

            let resolveGetServer!: (s: ServersModel) => void;
            const deferredServer = new Promise<ServersModel>((resolve) => {
                resolveGetServer = resolve;
            });
            jest.mocked(getServer).mockReturnValueOnce(deferredServer);

            const deletePromise = DatabaseManager.deleteServerDatabase(targetServerUrl, {
                expectedDatabase: dbA,
                expectedLifecycleEpoch: expectedEpoch,
            });

            // Simulate concurrent sign-in replacing DB for user B while getServer is pending.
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
});
