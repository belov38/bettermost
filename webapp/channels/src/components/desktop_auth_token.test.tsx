// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {createMemoryHistory} from 'history';
import React from 'react';

import {isDesktopApp} from '@mattermost/shared/utils/user_agent';

import {redirectUserToDefaultTeam} from 'actions/global_actions';

import DesktopAuthToken from 'components/desktop_auth_token';

import TestHelper from 'packages/mattermost-redux/test/test_helper';
import {renderWithContext, screen} from 'tests/react_testing_utils';

jest.unmock('react-intl');
jest.unmock('react-router-dom');

jest.mock('actions/global_actions', () => ({
    redirectUserToDefaultTeam: jest.fn(),
}));

jest.mock('utils/desktop_api', () => ({
    isDev: jest.fn(() => false),
}));

jest.mock('@mattermost/shared/utils/user_agent', () => ({
    isDesktopApp: jest.fn(),
}));

describe('components/DesktopAuthToken', () => {
    const user = TestHelper.getUserMock({id: 'user1'});
    const loggedInState = {
        entities: {
            users: {
                currentUserId: user.id,
                profiles: {[user.id]: user},
            },
        },
    };

    beforeEach(() => {
        jest.clearAllMocks();
        sessionStorage.clear();
        window.open = jest.fn();
    });

    test('browser with an existing web session forwards the token to the desktop app instead of opening the web app', () => {
        jest.mocked(isDesktopApp).mockReturnValue(false);
        const history = createMemoryHistory({initialEntries: ['/login/desktop?client_token=abc&server_token=def']});

        renderWithContext(
            <DesktopAuthToken
                href=''
                onLogin={jest.fn()}
            />,
            loggedInState,
            {history},
        );

        expect(redirectUserToDefaultTeam).not.toHaveBeenCalled();
        expect(screen.getByText('You are now logged in')).toBeInTheDocument();
    });

    test('desktop app that is already logged in is sent to its default team', () => {
        jest.mocked(isDesktopApp).mockReturnValue(true);
        const history = createMemoryHistory({initialEntries: ['/login/desktop']});

        renderWithContext(
            <DesktopAuthToken
                href='https://chat.example.com/oauth/openid/login'
                onLogin={jest.fn()}
            />,
            loggedInState,
            {history},
        );

        expect(redirectUserToDefaultTeam).toHaveBeenCalled();
    });
});
