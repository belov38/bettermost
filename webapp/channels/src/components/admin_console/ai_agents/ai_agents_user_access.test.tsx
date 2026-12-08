// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import React from 'react';
import {MemoryRouter} from 'react-router-dom';

import type {AdminUserHarnessAccessEntry} from '@mattermost/types/agent_harness';

import {Client4} from 'mattermost-redux/client';

import {fireEvent, renderWithContext, screen, waitFor} from 'tests/react_testing_utils';

import AiAgentsUserAccess from './ai_agents_user_access';

const makeEntry = (
    userId: string,
    username: string,
    access: 'inherit' | 'enabled' | 'disabled' = 'inherit',
    effectiveEnabled = true,
): AdminUserHarnessAccessEntry => ({
    user_id: userId,
    username,
    email: `${username}@example.com`,
    first_name: username,
    last_name: 'User',
    nickname: '',
    access,
    effective_enabled: effectiveEnabled,
});

describe('AiAgentsUserAccess', () => {
    beforeEach(() => {
        jest.restoreAllMocks();
    });

    test('loads server-filtered users, paginates with Load more, and updates user access via Client4', async () => {
        const alice = makeEntry('u1', 'alice', 'inherit', true);
        const bob = makeEntry('u2', 'bob', 'disabled', false);
        const carol = makeEntry('u3', 'carol', 'inherit', true);

        const listSpy = jest.spyOn(Client4, 'getAdminUsersHarnessAccess').
            mockResolvedValueOnce({
                users: [alice, bob],
                access_mode: 'all',
                server_enabled: true,
                page: 0,
                per_page: 50,
                has_more: true,
            }).
            mockResolvedValueOnce({
                users: [carol],
                access_mode: 'all',
                server_enabled: true,
                page: 1,
                per_page: 50,
                has_more: false,
            });
        const setSpy = jest.spyOn(Client4, 'setAdminUserHarnessAccess').mockResolvedValue({
            user_id: 'u1',
            access: 'disabled',
            access_mode: 'all',
            server_enabled: true,
            effective_enabled: false,
        });

        renderWithContext(
            <MemoryRouter>
                <AiAgentsUserAccess
                    config={{
                        HarnessSettings: {
                            Enable: true,
                            AccessMode: 'all',
                        },
                    }}
                />
            </MemoryRouter>,
        );

        await waitFor(() => {
            expect(screen.getByTestId('ai-agents-user-row-u1')).toBeInTheDocument();
        });
        expect(screen.getByTestId('ai-agents-user-row-u2')).toBeInTheDocument();
        expect(screen.getByTestId('ai-agents-user-effective-u1')).toHaveTextContent('Enabled');
        expect(screen.getByTestId('ai-agents-user-effective-u2')).toHaveTextContent('Disabled');

        fireEvent.click(screen.getByRole('button', {name: 'Load more users'}));
        await waitFor(() => {
            expect(screen.getByTestId('ai-agents-user-row-u3')).toBeInTheDocument();
        });
        expect(listSpy).toHaveBeenNthCalledWith(2, {
            filter: 'all',
            search: undefined,
            page: 1,
            perPage: 50,
        });

        const aliceSelect = screen.getByLabelText('AI Agents access for alice');
        fireEvent.change(aliceSelect, {target: {value: 'disabled'}});

        await waitFor(() => {
            expect(setSpy).toHaveBeenCalledWith('u1', 'disabled');
            expect(screen.getByTestId('ai-agents-user-effective-u1')).toHaveTextContent('Disabled');
        });
    });

    test('delegates filter tab selection to server-side admin access endpoint', async () => {
        const alice = makeEntry('u1', 'alice', 'enabled', true);
        const bob = makeEntry('u2', 'bob', 'inherit', false);

        const listSpy = jest.spyOn(Client4, 'getAdminUsersHarnessAccess').
            mockResolvedValueOnce({
                users: [alice, bob],
                access_mode: 'allowlist',
                server_enabled: true,
                page: 0,
                per_page: 50,
                has_more: false,
            }).
            mockResolvedValueOnce({
                users: [alice],
                access_mode: 'allowlist',
                server_enabled: true,
                page: 0,
                per_page: 50,
                has_more: false,
            });

        renderWithContext(
            <MemoryRouter>
                <AiAgentsUserAccess
                    config={{
                        HarnessSettings: {
                            Enable: true,
                            AccessMode: 'allowlist',
                        },
                    }}
                />
            </MemoryRouter>,
        );

        await waitFor(() => {
            expect(screen.getByTestId('ai-agents-user-row-u1')).toBeInTheDocument();
        });

        fireEvent.click(screen.getByRole('tab', {name: 'Explicitly enabled'}));
        await waitFor(() => {
            expect(listSpy).toHaveBeenLastCalledWith({
                filter: 'enabled',
                search: undefined,
                page: 0,
                perPage: 50,
            });
            expect(screen.queryByTestId('ai-agents-user-row-u2')).not.toBeInTheDocument();
        });
    });
});
