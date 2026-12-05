// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import DatabaseManager from '@database/manager';
import {getConfigValue, observeConfigBooleanValue} from '@queries/servers/system';

import type {Database} from '@nozbe/watermelondb';
import type {Observable} from 'rxjs';

export function observeIsAgentHarnessEnabled(database: Database): Observable<boolean> {
    return observeConfigBooleanValue(database, 'EnableAgentHarness', false);
}

export async function fetchIsAgentHarnessEnabled(database: Database): Promise<boolean> {
    const value = await getConfigValue(database, 'EnableAgentHarness');
    return value === 'true';
}

export async function isAgentHarnessEnabledForServer(serverUrl: string): Promise<boolean> {
    try {
        const database = DatabaseManager.serverDatabases[serverUrl]?.database;
        if (!database) {
            return false;
        }
        return await fetchIsAgentHarnessEnabled(database);
    } catch {
        return false;
    }
}
