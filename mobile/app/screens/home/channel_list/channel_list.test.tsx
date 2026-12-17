// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import React, {act, type ComponentProps} from 'react';

import {Screens} from '@constants';
import {useTeamsLoading} from '@hooks/teams_loading';
import PerformanceMetricsManager from '@managers/performance_metrics_manager';
import {navigateToScreen} from '@screens/navigation';
import {renderWithEverything, waitFor} from '@test/intl-test-helper';
import TestHelper from '@test/test_helper';

import ChannelListScreen from './channel_list';

import type {Database} from '@nozbe/watermelondb';

const mockUseIsFocused = jest.fn(() => true);

jest.mock('@hooks/teams_loading', () => ({
    useTeamsLoading: jest.fn(() => false),
}));
jest.mock('@managers/performance_metrics_manager');
jest.mock('@screens/navigation', () => ({
    ...jest.requireActual('@screens/navigation'),
    navigateToScreen: jest.fn(),
}));
jest.mock('@react-navigation/native', () => ({
    useIsFocused: () => mockUseIsFocused(),
    useNavigation: () => ({isFocused: () => mockUseIsFocused()}),
    useRoute: () => ({}),
}));

jest.mock('@react-native-camera-roll/camera-roll', () => ({
    CameraRoll: {
        save: jest.fn().mockResolvedValue('path'),
    },
}));

function getBaseProps(): ComponentProps<typeof ChannelListScreen> {
    return {
        hasChannels: true,
        hasCurrentUser: true,
        hasMoreThanOneTeam: true,
        hasTeams: true,
        isCRTEnabled: true,
        isLicensed: true,
        launchType: 'normal',
        showIncomingCalls: true,
        showToS: false,
        currentUserId: 'someId',
        currentTeamId: 'someTeamId',
    };
}

describe('performance metrics', () => {
    let database: Database;
    const serverUrl = 'http://www.someserverurl.com';
    beforeAll(async () => {
        const server = await TestHelper.setupServerDatabase(serverUrl);
        database = server.database;
    });

    afterAll(async () => {
        await TestHelper.tearDown(serverUrl);
    });

    it('finish load on load', async () => {
        const props = getBaseProps();
        renderWithEverything(<ChannelListScreen {...props}/>, {database, serverUrl});
        await act(async () => {
            expect(PerformanceMetricsManager.finishLoad).toHaveBeenCalledWith('HOME', serverUrl);
        });
    });
});

describe('team sidebar visibility', () => {
    let database: Database;
    const serverUrl = 'http://www.someserverurl.com';

    beforeAll(async () => {
        const server = await TestHelper.setupServerDatabase(serverUrl);
        database = server.database;
    });

    beforeEach(() => {
        jest.clearAllMocks();
    });

    it('should render when canJoinOtherTeams is true and user has only one team', async () => {
        const props = getBaseProps();
        props.hasMoreThanOneTeam = false;
        const {getByTestId} = renderWithEverything(<ChannelListScreen {...props}/>, {database, serverUrl});
        await waitFor(() => {
            expect(getByTestId('channel_list.screen')).toBeTruthy();
        });
    });

    it('should render when canJoinOtherTeams is false and user has only one team', async () => {
        const props = getBaseProps();
        props.hasMoreThanOneTeam = false;
        const {getByTestId} = renderWithEverything(<ChannelListScreen {...props}/>, {database, serverUrl});
        await waitFor(() => {
            expect(getByTestId('channel_list.screen')).toBeTruthy();
        });
    });
});

describe('no-teams redirection', () => {
    let database: Database;
    const serverUrl = 'http://www.no-teams-server.com';

    beforeAll(async () => {
        const server = await TestHelper.setupServerDatabase(serverUrl);
        database = server.database;
    });

    afterAll(async () => {
        await TestHelper.tearDown(serverUrl);
    });

    beforeEach(() => {
        jest.clearAllMocks();
        mockUseIsFocused.mockReturnValue(true);
        jest.mocked(useTeamsLoading).mockReturnValue(false);
    });

    it('redirects to SELECT_TEAM on mount when focused, synced, and the user has zero teams', async () => {
        const props = {
            ...getBaseProps(),
            hasTeams: false,
            hasChannels: false,
            hasCompletedSync: true,
            currentTeamId: '',
        };
        renderWithEverything(<ChannelListScreen {...props}/>, {database, serverUrl});

        await waitFor(() => {
            expect(navigateToScreen).toHaveBeenCalledTimes(1);
            expect(navigateToScreen).toHaveBeenCalledWith(Screens.SELECT_TEAM, undefined, true);
        });
    });

    it('does not redirect on mount when initial sync has not completed yet', async () => {
        const props = {
            ...getBaseProps(),
            hasTeams: false,
            hasChannels: false,
            hasCompletedSync: false,
            currentTeamId: '',
        };
        renderWithEverything(<ChannelListScreen {...props}/>, {database, serverUrl});

        await waitFor(() => {
            expect(PerformanceMetricsManager.finishLoad).toHaveBeenCalledWith('HOME', serverUrl);
        });
        expect(navigateToScreen).not.toHaveBeenCalled();
    });

    it('does not redirect while the screen is unfocused (e.g. under an add-server modal)', async () => {
        mockUseIsFocused.mockReturnValue(false);
        const props = {
            ...getBaseProps(),
            hasTeams: false,
            hasChannels: false,
            hasCompletedSync: true,
            currentTeamId: '',
        };
        renderWithEverything(<ChannelListScreen {...props}/>, {database, serverUrl});

        await waitFor(() => {
            expect(PerformanceMetricsManager.finishLoad).toHaveBeenCalledWith('HOME', serverUrl);
        });
        expect(navigateToScreen).not.toHaveBeenCalled();
    });

    it('redirects to SELECT_TEAM once when hasTeams drops from true to false', async () => {
        const props = {
            ...getBaseProps(),
            hasTeams: true,
            hasCompletedSync: true,
        };
        const {rerender} = renderWithEverything(<ChannelListScreen {...props}/>, {database, serverUrl});
        expect(navigateToScreen).not.toHaveBeenCalled();

        rerender(
            <ChannelListScreen
                {...props}
                hasTeams={false}
            />,
        );

        await waitFor(() => {
            expect(navigateToScreen).toHaveBeenCalledTimes(1);
            expect(navigateToScreen).toHaveBeenCalledWith(Screens.SELECT_TEAM, undefined, true);
        });
    });
});
