// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {screen} from '@testing-library/react';
import {createMemoryHistory} from 'history';
import nock from 'nock';
import React from 'react';
import {Route} from 'react-router-dom';

import {Client4} from 'mattermost-redux/client';

import {act, renderWithContext} from 'tests/react_testing_utils';
import {TestHelper} from 'utils/test_helper';

import CenterChannel from './center_channel';

import ConnectedCenterChannel from './index';
import type {OwnProps} from './index';

jest.mock('components/channel_layout/channel_identifier_router', () => ({
    __esModule: true,
    default: () => <div data-testid='channel-identifier-router'/>,
}));

describe('components/channel_layout/CenterChannel', () => {
    const props = {
        location: {
            pathname: '/some',
        } as OwnProps['location'],
        match: {
            url: '/url',
        } as OwnProps['match'],
        history: {} as OwnProps['history'],
        lastChannelPath: '',
        lhsOpen: true,
        rhsOpen: true,
        rhsMenuOpen: true,
        isCollapsedThreadsEnabled: true,
        currentUserId: 'testUserId',
        isMobileView: false,
        dispatch: jest.fn(),
    };
    test('should call update returnTo on props change', () => {
        let state = {returnTo: '', lastReturnTo: ''};

        // Simulate initial render with pathname '/some'
        let derived = CenterChannel.getDerivedStateFromProps(props as any, state);
        state = {...state, ...derived};
        expect(state.returnTo).toBe('');

        // Simulate props change to '/pl/path'
        derived = CenterChannel.getDerivedStateFromProps(
            {...props, location: {pathname: '/pl/path'}} as any,
            state,
        );
        state = {...state, ...derived};
        expect(state.returnTo).toBe('/some');

        // Simulate props change to '/pl/path1'
        derived = CenterChannel.getDerivedStateFromProps(
            {...props, location: {pathname: '/pl/path1'}} as any,
            state,
        );
        state = {...state, ...derived};
        expect(state.returnTo).toBe('/pl/path');
    });

    describe('on mount', () => {
        beforeAll(() => {
            Client4.setUrl('http://localhost:8065');
            nock.disableNetConnect();
        });

        afterEach(() => {
            nock.cleanAll();
        });

        afterAll(() => {
            nock.enableNetConnect();
        });

        test('should not request a page of users', async () => {
            const getUsers = nock(Client4.getUsersRoute()).
                get('').
                query(true).
                reply(200, []);

            const team = TestHelper.getTeamMock({id: 'team_id', name: 'team'});
            const user = TestHelper.getUserMock({id: 'user_id'});
            renderWithContext(
                <Route
                    path='/:team'
                    component={ConnectedCenterChannel}
                />,
                {
                    entities: {
                        users: {
                            currentUserId: user.id,
                            profiles: {[user.id]: user},
                        },
                        teams: {
                            currentTeamId: team.id,
                            teams: {[team.id]: team},
                        },
                    },
                },
                {history: createMemoryHistory({initialEntries: ['/team/channels/town-square']})},
            );

            expect(screen.getByTestId('channel-identifier-router')).toBeInTheDocument();
            await act(async () => {
                await new Promise((resolve) => setTimeout(resolve, 100));
            });

            expect(getUsers.isDone()).toBe(false);
        });
    });
});
