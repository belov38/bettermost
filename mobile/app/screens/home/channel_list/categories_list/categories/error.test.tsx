// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {act, fireEvent, waitFor} from '@testing-library/react-native';
import React from 'react';

import {retryInitialTeamAndChannel} from '@actions/remote/retry';
import {Screens} from '@constants';
import DatabaseManager from '@database/manager';
import {navigateToScreen} from '@screens/navigation';
import {renderWithIntlAndTheme} from '@test/intl-test-helper';

import LoadCategoriesError from './error';

jest.mock('@actions/remote/retry', () => ({retryInitialTeamAndChannel: jest.fn()}));
jest.mock('@context/server', () => ({
    useServerDisplayName: () => 'TestServer',
    useServerUrl: () => 'https://example.com',
}));
jest.mock('@screens/navigation', () => ({navigateToScreen: jest.fn(() => true)}));
jest.mock('@store/team_load_store', () => ({setTeamLoading: jest.fn()}));

describe('LoadCategoriesError', () => {
    beforeEach(() => {
        jest.clearAllMocks();
        jest.spyOn(DatabaseManager, 'getActiveServerUrl').mockResolvedValue('https://example.com');
    });

    it('navigates to SELECT_TEAM when retry confirms the user belongs to zero teams', async () => {
        jest.mocked(retryInitialTeamAndChannel).mockResolvedValueOnce({error: false, noTeams: true});

        const {getByText} = renderWithIntlAndTheme(<LoadCategoriesError/>);
        await act(async () => {
            fireEvent.press(getByText('Retry'));
        });

        await waitFor(() => {
            expect(navigateToScreen).toHaveBeenCalledWith(Screens.SELECT_TEAM, undefined, true);
        });
    });

    it('does not navigate when another server became active while retry was in flight', async () => {
        jest.mocked(retryInitialTeamAndChannel).mockResolvedValueOnce({error: false, noTeams: true});
        jest.spyOn(DatabaseManager, 'getActiveServerUrl').mockResolvedValueOnce('https://other-server.com');

        const {getByText} = renderWithIntlAndTheme(<LoadCategoriesError/>);
        await act(async () => {
            fireEvent.press(getByText('Retry'));
        });

        await waitFor(() => {
            expect(retryInitialTeamAndChannel).toHaveBeenCalledWith('https://example.com');
        });
        expect(navigateToScreen).not.toHaveBeenCalled();
    });

    it('stays on the error screen when retry fails', async () => {
        jest.mocked(retryInitialTeamAndChannel).mockResolvedValueOnce({error: true});

        const {getByText} = renderWithIntlAndTheme(<LoadCategoriesError/>);
        await act(async () => {
            fireEvent.press(getByText('Retry'));
        });

        await waitFor(() => {
            expect(retryInitialTeamAndChannel).toHaveBeenCalledWith('https://example.com');
        });
        expect(navigateToScreen).not.toHaveBeenCalled();
    });
});
