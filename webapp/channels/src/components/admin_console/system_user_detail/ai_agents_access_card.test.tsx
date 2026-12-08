// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import React from 'react';
import {MemoryRouter} from 'react-router-dom';

import type {UserProfile} from '@mattermost/types/users';

import {Client4} from 'mattermost-redux/client';

import {fireEvent, renderWithContext, screen, waitFor} from 'tests/react_testing_utils';
import {TestHelper} from 'utils/test_helper';

import AiAgentsAccessCard from './ai_agents_access_card';

const baseUser: UserProfile = TestHelper.getUserMock({
    id: 'user-1',
    username: 'alice',
    email: 'alice@example.com',
    first_name: 'Alice',
    last_name: 'Smith',
    delete_at: 0,
    props: {},
    is_bot: false,
});

describe('AiAgentsAccessCard', () => {
    beforeEach(() => {
        jest.restoreAllMocks();
    });

    test('loads user access state and updates override with onUserPropsUpdated callback', async () => {
        jest.spyOn(Client4, 'getAdminUserHarnessAccess').mockResolvedValue({
            user_id: 'user-1',
            access: 'inherit',
            access_mode: 'allowlist',
            server_enabled: true,
            effective_enabled: false,
        });
        const setSpy = jest.spyOn(Client4, 'setAdminUserHarnessAccess').mockResolvedValue({
            user_id: 'user-1',
            access: 'enabled',
            access_mode: 'allowlist',
            server_enabled: true,
            effective_enabled: true,
        });
        const onPropsUpdated = jest.fn();

        renderWithContext(
            <MemoryRouter>
                <AiAgentsAccessCard
                    user={baseUser}
                    onUserPropsUpdated={onPropsUpdated}
                />
            </MemoryRouter>,
        );

        await waitFor(() => {
            expect(screen.getByTestId('user-detail-ai-agents-effective')).toHaveTextContent('Disabled');
        });

        const select = screen.getByLabelText('AI Agents access override');
        fireEvent.change(select, {target: {value: 'enabled'}});

        await waitFor(() => {
            expect(setSpy).toHaveBeenCalledWith('user-1', 'enabled');
            expect(screen.getByTestId('user-detail-ai-agents-effective')).toHaveTextContent('Enabled');
            expect(onPropsUpdated).toHaveBeenCalledWith({agent_harness_access: 'enabled'});
        });
    });
});
