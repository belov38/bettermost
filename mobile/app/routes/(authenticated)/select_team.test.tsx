// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import React from 'react';

import {DeepLink, Launch, Screens} from '@constants';
import {usePropsFromParams} from '@hooks/props_from_params';
import {renderWithIntl, waitFor} from '@test/intl-test-helper';
import {alertInvalidDeepLink, parseAndHandleDeepLink} from '@utils/deep_link';

import SelectTeamRoute from './select_team';

jest.mock('@hooks/navigation_header', () => ({
    useNavigationHeader: jest.fn(),
}));

jest.mock('@hooks/props_from_params', () => ({
    usePropsFromParams: jest.fn(),
}));

jest.mock('@screens/select_team', () => {
    const ReactLib = require('react');
    const {View} = require('react-native');
    return () => ReactLib.createElement(View, {testID: 'select_team.screen'});
});

jest.mock('@utils/deep_link', () => ({
    alertInvalidDeepLink: jest.fn(),
    parseAndHandleDeepLink: jest.fn(),
}));

describe('SelectTeamRoute', () => {
    beforeEach(() => {
        jest.clearAllMocks();
        jest.mocked(parseAndHandleDeepLink).mockResolvedValue({error: false});
    });

    it('consumes cold-start DeepLink.Server launch props when active account has zero teams', async () => {
        const url = 'bettermost://new.example.com/landing';
        jest.mocked(usePropsFromParams).mockReturnValue({
            launchType: Launch.DeepLink,
            extra: {
                type: DeepLink.Server,
                url,
                data: {serverUrl: 'new.example.com'},
            },
        });

        renderWithIntl(<SelectTeamRoute/>);

        await waitFor(() => {
            expect(parseAndHandleDeepLink).toHaveBeenCalledWith(url, expect.any(Object), Screens.SELECT_TEAM, true);
        });
        expect(alertInvalidDeepLink).not.toHaveBeenCalled();
    });

    it('does not show duplicate invalid-link alert when deep link handler already showed an alert', async () => {
        jest.mocked(usePropsFromParams).mockReturnValue({
            launchType: Launch.DeepLink,
            extra: {
                type: DeepLink.Server,
                url: 'bettermost://disallowed.example.com/landing',
                data: {serverUrl: 'disallowed.example.com'},
            },
        });
        jest.mocked(parseAndHandleDeepLink).mockResolvedValue({error: true, alertShown: true});

        renderWithIntl(<SelectTeamRoute/>);

        await waitFor(() => {
            expect(parseAndHandleDeepLink).toHaveBeenCalledTimes(1);
        });
        expect(alertInvalidDeepLink).not.toHaveBeenCalled();
    });

    it('does not replay non-Server deep links such as MagicLink on SelectTeamRoute', async () => {
        jest.mocked(usePropsFromParams).mockReturnValue({
            launchType: Launch.DeepLink,
            extra: {
                type: DeepLink.MagicLink,
                url: 'bettermost://chat.example.com/login/one_time_link?t=abc',
                data: {serverUrl: 'chat.example.com', token: 'abc'},
            },
        });

        renderWithIntl(<SelectTeamRoute/>);

        await waitFor(() => {
            expect(parseAndHandleDeepLink).not.toHaveBeenCalled();
        });
        expect(alertInvalidDeepLink).not.toHaveBeenCalled();
    });
});
