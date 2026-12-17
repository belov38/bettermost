// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {Screens} from '@constants';
import DatabaseManager from '@database/manager';
import {queryMyTeams} from '@queries/servers/team';

import {getAuthenticatedEntryScreen} from './authenticated_route';

jest.mock('@queries/servers/team');

describe('getAuthenticatedEntryScreen', () => {
    const serverUrl = 'https://example.com';

    beforeEach(() => {
        jest.clearAllMocks();
        DatabaseManager.getServerDatabaseAndOperator = jest.fn().mockReturnValue({database: {}, operator: {}});
    });

    it('returns SELECT_TEAM when the user belongs to zero teams', async () => {
        jest.mocked(queryMyTeams).mockReturnValue({fetch: jest.fn().mockResolvedValue([])} as unknown as ReturnType<typeof queryMyTeams>);

        await expect(getAuthenticatedEntryScreen(serverUrl)).resolves.toBe(Screens.SELECT_TEAM);
    });

    it('returns HOME when the user belongs to at least one team', async () => {
        jest.mocked(queryMyTeams).mockReturnValue({fetch: jest.fn().mockResolvedValue([{id: 'team-1'}])} as unknown as ReturnType<typeof queryMyTeams>);

        await expect(getAuthenticatedEntryScreen(serverUrl)).resolves.toBe(Screens.HOME);
    });

    it('returns the default fallback (SELECT_TEAM) when the database lookup fails', async () => {
        DatabaseManager.getServerDatabaseAndOperator = jest.fn(() => {
            throw new Error('database not found');
        });

        await expect(getAuthenticatedEntryScreen(serverUrl)).resolves.toBe(Screens.SELECT_TEAM);
    });

    it('returns the requested fallback screen when the database lookup fails', async () => {
        DatabaseManager.getServerDatabaseAndOperator = jest.fn(() => {
            throw new Error('database not found');
        });

        await expect(getAuthenticatedEntryScreen(serverUrl, Screens.HOME)).resolves.toBe(Screens.HOME);
    });
});
