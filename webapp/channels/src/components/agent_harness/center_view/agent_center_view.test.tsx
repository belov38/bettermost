// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {fireEvent, screen, waitFor} from '@testing-library/react';
import React from 'react';
import {MemoryRouter, Route} from 'react-router-dom';

import type {AgentEnvironment, AgentProviderInstance, AgentThread} from '@mattermost/types/agent_harness';

import {Client4} from 'mattermost-redux/client';

import {renderWithContext} from 'tests/react_testing_utils';
import {getHistory} from 'utils/browser_history';

import AgentThreadView from './agent_thread_view';
import NewAgentThreadView from './new_agent_thread_view';

const mockEnvironment: AgentEnvironment = {
    id: 'env_1',
    owner_user_id: 'user_1',
    name: 'Personal workspace',
    provisioner_kind: 'external',
    status: 'ready',
    workspace_root: '/home/user/workspace',
    idle_suspend_minutes: 30,
    last_activity_at: 2000,
    last_heartbeat_at: 2000,
    create_at: 1000,
    update_at: 2000,
    delete_at: 0,
};

const mockProvider: AgentProviderInstance = {
    id: 'prov_claude',
    environment_id: 'env_1',
    driver_kind: 'claude',
    instance_key: 'default',
    display_name: 'Claude',
    enabled: true,
    status: 'ready',
    version: '2.1.337',
    auth_status: 'authenticated',
    capabilities: {
        supports_steer: true,
        supports_interrupt: true,
        supports_plan_mode: true,
        supports_approvals: true,
        supports_user_input: true,
        supports_reasoning: true,
        supports_resume: true,
        supports_attachments: false,
        runtime_modes: ['approval-required', 'auto-accept-edits', 'auto', 'full-access'],
        interaction_modes: ['default', 'plan'],
    },
    models: [
        {id: 'opus', display_name: 'Opus 5.5', supports_reasoning: true, supported_efforts: ['low', 'medium', 'high', 'max'], is_default: true},
        {id: 'sonnet', display_name: 'Sonnet 5.5', supports_reasoning: true, supported_efforts: ['low', 'medium', 'high']},
    ],
    update_at: 2000,
};

const baseThread: AgentThread = {
    id: 'th_1',
    owner_user_id: 'user_1',
    environment_id: 'env_1',
    channel_id: 'ch_dm_1',
    root_post_id: 'rp_1',
    bot_user_id: 'bot_1',
    title: 'Audit OAuth token refresh',
    title_source: 'user',
    driver_kind: 'claude',
    provider_instance_id: 'prov_claude',
    model: 'opus',
    runtime_mode: 'auto',
    interaction_mode: 'default',
    cwd: '/home/user/workspace',
    token_usage: {input_tokens: 4000, output_tokens: 1500},
    archived_at: 0,
    create_at: 1000,
    update_at: 2000,
    delete_at: 0,
};

describe('components/agent_harness/center_view', () => {
    afterEach(() => {
        jest.restoreAllMocks();
    });

    test('NewAgentThreadView creates a private thread with default workspace omitted and replaces route', async () => {
        jest.spyOn(Client4, 'listHarnessProviders').mockResolvedValue([mockProvider]);
        jest.spyOn(Client4, 'getHarnessEnvironment').mockResolvedValue(mockEnvironment);
        const createSpy = jest.spyOn(Client4, 'createHarnessThread').mockResolvedValue(baseThread);
        const replaceSpy = jest.spyOn(getHistory(), 'replace').mockImplementation(() => {});

        renderWithContext(
            <MemoryRouter initialEntries={['/bettermost/agents/new']}>
                <Route
                    path='/:team/agents/new'
                    component={NewAgentThreadView}
                />
            </MemoryRouter>,
            {
                entities: {
                    general: {config: {EnableAgentHarness: 'true'}},
                    users: {currentUserId: 'user_1', profiles: {}},
                    preferences: {myPreferences: {}},
                },
                views: {
                    agentHarness: {
                        environment: mockEnvironment,
                        providers: [mockProvider],
                        threadsById: {},
                        threadDetailsById: {},
                        runDetailsByRunId: {},
                        runtimeRequestsById: {},
                        streamsByPostId: {},
                        secretKeys: [],
                        secretsSupported: true,
                    },
                },
            } as any,
        );

        expect(screen.getByTestId('new-agent-thread-view')).toBeInTheDocument();
        expect(screen.getByTestId('new-agent-thread-cwd-mode')).toHaveValue('default');
        expect(screen.getByTestId('new-agent-composer-runtime-mode')).toHaveValue('full-access');
        expect(screen.getByTestId('new-agent-composer-effort')).toBeInTheDocument();
        expect(screen.queryByTestId('new-agent-composer-plan-toggle')).not.toBeInTheDocument();

        fireEvent.change(screen.getByTestId('new-agent-composer-effort'), {
            target: {value: 'high'},
        });
        fireEvent.change(screen.getByTestId('new-agent-composer-input'), {
            target: {value: 'Check runner_gateway.go'},
        });
        fireEvent.click(screen.getByTestId('new-agent-composer-send-btn'));

        await waitFor(() => {
            expect(createSpy).toHaveBeenCalledWith(expect.objectContaining({
                driver_kind: 'claude',
                provider_instance_id: 'prov_claude',
                reasoning_effort: 'high',
                runtime_mode: 'full-access',
                initial_prompt: 'Check runner_gateway.go',
                cwd: undefined,
            }));
        });
        expect(replaceSpy).toHaveBeenCalledWith('/bettermost/agents/th_1');
    });

    test('NewAgentThreadView explicitly sends server default runtime_mode even when untouched', async () => {
        jest.spyOn(Client4, 'listHarnessProviders').mockResolvedValue([mockProvider]);
        jest.spyOn(Client4, 'getHarnessEnvironment').mockResolvedValue(mockEnvironment);
        const createSpy = jest.spyOn(Client4, 'createHarnessThread').mockResolvedValue(baseThread);
        jest.spyOn(getHistory(), 'replace').mockImplementation(() => {});

        renderWithContext(
            <MemoryRouter initialEntries={['/bettermost/agents/new']}>
                <Route
                    path='/:team/agents/new'
                    component={NewAgentThreadView}
                />
            </MemoryRouter>,
            {
                entities: {
                    general: {config: {EnableAgentHarness: 'true', AgentHarnessDefaultRuntimeMode: 'approval-required'}},
                    users: {currentUserId: 'user_1', profiles: {}},
                    preferences: {myPreferences: {}},
                },
                views: {
                    agentHarness: {
                        environment: mockEnvironment,
                        providers: [mockProvider],
                        threadsById: {},
                        threadDetailsById: {},
                        runDetailsByRunId: {},
                        runtimeRequestsById: {},
                        streamsByPostId: {},
                        secretKeys: [],
                        secretsSupported: true,
                    },
                },
            } as any,
        );

        expect(screen.getByTestId('new-agent-composer-runtime-mode')).toHaveValue('approval-required');
        fireEvent.change(screen.getByTestId('new-agent-composer-input'), {
            target: {value: 'Run supervised check'},
        });
        fireEvent.click(screen.getByTestId('new-agent-composer-send-btn'));

        await waitFor(() => {
            expect(createSpy).toHaveBeenCalledWith(expect.objectContaining({
                runtime_mode: 'approval-required',
                initial_prompt: 'Run supervised check',
            }));
        });
    });

    test('NewAgentThreadView sends supported fallback runtime_mode when provider lacks server default', async () => {
        const supervisedOnlyProvider: AgentProviderInstance = {
            ...mockProvider,
            id: 'prov_restricted',
            capabilities: {
                ...mockProvider.capabilities,
                runtime_modes: ['approval-required', 'auto'],
            },
        };
        jest.spyOn(Client4, 'listHarnessProviders').mockResolvedValue([supervisedOnlyProvider]);
        jest.spyOn(Client4, 'getHarnessEnvironment').mockResolvedValue(mockEnvironment);
        const createSpy = jest.spyOn(Client4, 'createHarnessThread').mockResolvedValue(baseThread);
        jest.spyOn(getHistory(), 'replace').mockImplementation(() => {});

        renderWithContext(
            <MemoryRouter initialEntries={['/bettermost/agents/new']}>
                <Route
                    path='/:team/agents/new'
                    component={NewAgentThreadView}
                />
            </MemoryRouter>,
            {
                entities: {
                    general: {config: {EnableAgentHarness: 'true', AgentHarnessDefaultRuntimeMode: 'full-access'}},
                    users: {currentUserId: 'user_1', profiles: {}},
                    preferences: {myPreferences: {}},
                },
                views: {
                    agentHarness: {
                        environment: mockEnvironment,
                        providers: [supervisedOnlyProvider],
                        threadsById: {},
                        threadDetailsById: {},
                        runDetailsByRunId: {},
                        runtimeRequestsById: {},
                        streamsByPostId: {},
                        secretKeys: [],
                        secretsSupported: true,
                    },
                },
            } as any,
        );

        expect(screen.getByTestId('new-agent-composer-runtime-mode')).toHaveValue('approval-required');
        fireEvent.change(screen.getByTestId('new-agent-composer-input'), {
            target: {value: 'Run check'},
        });
        fireEvent.click(screen.getByTestId('new-agent-composer-send-btn'));

        await waitFor(() => {
            expect(createSpy).toHaveBeenCalledWith(expect.objectContaining({
                runtime_mode: 'approval-required',
                initial_prompt: 'Run check',
            }));
        });
    });

    test('AgentThreadView renders header with read-only cwd chip, archived footer, and overflow menu', async () => {
        const archivedThread: AgentThread = {...baseThread, archived_at: 3000};
        jest.spyOn(Client4, 'listHarnessProviders').mockResolvedValue([mockProvider]);
        jest.spyOn(Client4, 'getHarnessEnvironment').mockResolvedValue(mockEnvironment);
        jest.spyOn(Client4, 'getHarnessThread').mockResolvedValue({
            thread: archivedThread,
            runs: [],
            pending_requests: [],
        });

        renderWithContext(
            <MemoryRouter initialEntries={['/bettermost/agents/th_1']}>
                <Route
                    path='/:team/agents/:threadId'
                    component={AgentThreadView}
                />
            </MemoryRouter>,
            {
                entities: {
                    general: {config: {EnableAgentHarness: 'true'}},
                    users: {currentUserId: 'user_1', profiles: {}},
                    preferences: {myPreferences: {}},
                    channels: {channels: {}},
                    posts: {posts: {}},
                },
                views: {
                    rhs: {selectedPostId: ''},
                    agentHarness: {
                        environment: mockEnvironment,
                        providers: [mockProvider],
                        threadsById: {th_1: archivedThread},
                        threadDetailsById: {},
                        runDetailsByRunId: {},
                        runtimeRequestsById: {},
                        streamsByPostId: {},
                        secretKeys: [],
                        secretsSupported: true,
                    },
                },
            } as any,
        );

        expect(screen.getByTestId('agent-thread-view-th_1')).toBeInTheDocument();
        expect(screen.getByTestId('agent-center-cwd-chip')).toHaveAttribute('title', '/home/user/workspace');
        expect(screen.getByTestId('agent-center-archived-footer')).toBeInTheDocument();
        expect(screen.queryByTestId('agent-composer')).not.toBeInTheDocument();

        fireEvent.click(screen.getByTestId('agent-center-more-btn'));
        expect(screen.getByTestId('agent-center-menu')).toBeInTheDocument();
    });
});
