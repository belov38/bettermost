// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {Screens} from '@constants';
import DatabaseManager from '@database/manager';
import {queryMyTeams} from '@queries/servers/team';

export type AuthenticatedEntryScreen = typeof Screens.HOME | typeof Screens.SELECT_TEAM;

export async function getAuthenticatedEntryScreen(
    serverUrl: string,
    fallbackScreen: AuthenticatedEntryScreen = Screens.SELECT_TEAM,
): Promise<AuthenticatedEntryScreen> {
    try {
        const {database} = DatabaseManager.getServerDatabaseAndOperator(serverUrl);
        const myTeams = await queryMyTeams(database).fetch();
        return myTeams.length === 0 ? Screens.SELECT_TEAM : Screens.HOME;
    } catch {
        return fallbackScreen;
    }
}
