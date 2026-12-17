// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {act, fireEvent, waitFor} from '@testing-library/react-native';
import React from 'react';

import {retryInitialTeamAndChannel} from '@actions/remote/retry';
import {Screens} from '@constants';
import {navigateToScreen} from '@screens/navigation';
import {renderWithIntlAndTheme} from '@test/intl-test-helper';

import LoadCategoriesError from './error';

jest.mock('@actions/remote/retry', () => ({retryInitialTeamAndChannel: jest.fn()}));
jest.mock('@context/server', () => ({
    useServerDisplayName: () => 'TestServer',
    useServerUrl: () => 'https://example.com',
}));
jest.mock('@screens/navigation', () => ({navigateToScreen: jest.fn()}));
jest.mock('@store/team_load_store', () => ({setTeamLoading: jest.fn()}));

describe('LoadCategoriesError', () => {
    beforeEach(() => {
        jest.clearAllMocks();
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
