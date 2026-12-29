// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {act, fireEvent, screen, waitFor} from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import {createMemoryHistory} from 'history';
import React from 'react';
import {MemoryRouter, Route} from 'react-router-dom';

import type {AgentEnvironment, AgentProviderInstance, AgentThread} from '@mattermost/types/agent_harness';

import {GeneralTypes} from 'mattermost-redux/action_types';
import {Client4} from 'mattermost-redux/client';

import {
    buildComposerDraftKey,
    clearComposerDraftMemoryCache,
    loadComposerDraft,
    saveComposerDraft,
} from 'components/agent_harness/composer/composer_drafts';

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
    beforeEach(() => {
        window.localStorage.clear();
        clearComposerDraftMemoryCache();
    });

    afterEach(() => {
        jest.restoreAllMocks();
        window.localStorage.clear();
        clearComposerDraftMemoryCache();
    });

    describe('new task and returning to a draft', () => {
        const codex: AgentProviderInstance = {
            ...mockProvider,
            id: 'prov_codex',
            driver_kind: 'codex',
            display_name: 'Codex',
            models: [{id: 'gpt', display_name: 'GPT', is_default: true}],
        };

        function showNewTask(providers: AgentProviderInstance[], userId = 'user_1', policy = 'full-access') {
            jest.spyOn(Client4, 'listHarnessProviders').mockResolvedValue(providers);
            jest.spyOn(Client4, 'getHarnessEnvironment').mockResolvedValue(mockEnvironment);
            return renderWithContext(
                <MemoryRouter initialEntries={['/bettermost/agents/new']}>
                    <Route
                        path='/:team/agents/new'
                        component={NewAgentThreadView}
                    />
                </MemoryRouter>,
                {
                    entities: {
                        general: {config: {EnableAgentHarness: 'true', AgentHarnessDefaultRuntimeMode: policy}},
                        users: {currentUserId: userId, profiles: {}},
                        preferences: {myPreferences: {}},
                    },
                    views: {
                        agentHarness: {
                            environment: mockEnvironment,
                            providers,
                            providersLoaded: true,
                            threadsById: {},
                            threadDetailsById: {},
                            runDetailsByRunId: {},
                            runtimeRequestsById: {},
                            streamsByPostId: {},
                        },
                    },
                } as any,
            );
        }

        const control = (name: string) => screen.getByTestId('new-agent-composer-' + name);
        const choose = async (user: ReturnType<typeof userEvent.setup>, field: string, option: string) => {
            await user.click(control(field));
            await user.click(control(field + '-option-' + option));
        };

        test.each([
            ['Reconcile payments', 'invoices'],
            ['Summarize a meeting', 'deadlines'],
            ['Plan social posts', 'audience'],
        ])('starts %s as an editable task, never overwrites existing text or sends it', async (title, expected) => {
            const user = userEvent.setup();
            const create = jest.spyOn(Client4, 'createHarnessThread');
            showNewTask([mockProvider]);
            expect(screen.getByRole('heading', {name: 'How can I help?'})).toBeVisible();
            expect(screen.queryByText(/Runner/)).not.toBeInTheDocument();
            expect(control('provider-static')).toHaveTextContent('Claude');
            expect(screen.queryByTestId('new-agent-composer-model')).not.toBeInTheDocument();
            await user.click(screen.getByRole('button', {name: title}));
            expect(control('input')).toHaveFocus();
            expect((control('input') as HTMLTextAreaElement).value).toContain(expected);
            expect(screen.queryByRole('button', {name: title})).not.toBeInTheDocument();

            await user.keyboard('FY2026');
            expect((control('input') as HTMLTextAreaElement).value).toMatch(/FY2026$/);
            expect(create).not.toHaveBeenCalled();
        });

        test('an agent that cannot use the configured approval policy requires an explicit choice', async () => {
            const user = userEvent.setup();
            showNewTask([{...mockProvider, capabilities: {...mockProvider.capabilities, runtime_modes: ['full-access']}}], 'user_1', 'approval-required');
            await user.type(control('input'), 'Do the report');
            expect(control('send-btn')).toBeDisabled();
            await user.click(screen.getByRole('button', {name: 'Allow autonomous work'}));
            expect(control('send-btn')).toBeEnabled();
        });

        test('a restored draft uses the chosen agent, model, effort and approval policy in the first request', async () => {
            const user = userEvent.setup();
            const create = jest.spyOn(Client4, 'createHarnessThread').mockResolvedValue(baseThread);
            jest.spyOn(getHistory(), 'replace').mockImplementation(() => {});
            const first = showNewTask([codex, mockProvider]);
            await user.type(control('input'), 'Check the invoices');
            await choose(user, 'provider', 'prov_claude');
            await user.click(control('settings-trigger'));
            await choose(user, 'model', 'sonnet');
            await choose(user, 'effort', 'high');
            await user.click(screen.getByRole('button', {name: 'Done'}));
            await choose(user, 'runtime-mode', 'approval-required');
            first.unmount();
            clearComposerDraftMemoryCache();

            const second = showNewTask([codex, mockProvider]);
            expect(control('input')).toHaveValue('Check the invoices');
            await user.click(control('send-btn'));
            await waitFor(() => expect(create).toHaveBeenCalledWith(expect.objectContaining({
                initial_prompt: 'Check the invoices',
                provider_instance_id: 'prov_claude',
                model: 'sonnet',
                reasoning_effort: 'high',
                runtime_mode: 'approval-required',
            })));
            second.unmount();
            const next = showNewTask([codex, mockProvider]);
            expect(control('input')).toHaveValue('');
            expect(control('provider')).toHaveTextContent('Claude');
            expect(control('runtime-mode')).toHaveAttribute('data-value', 'full-access');
            next.unmount();
            showNewTask([codex, mockProvider], 'another_user');
            expect(control('provider')).toHaveTextContent('Codex');
        });

        test('a restored draft is not sent to a replacement agent when the selected account disappears', async () => {
            const user = userEvent.setup();
            const first = showNewTask([codex, mockProvider]);
            await choose(user, 'provider', 'prov_claude');
            await user.type(control('input'), 'Read my report');
            first.unmount();

            showNewTask([codex]);
            expect(control('input')).toHaveValue('Read my report');
            expect(control('send-btn')).toBeDisabled();
            await choose(user, 'provider', 'prov_codex');
            expect(control('send-btn')).toBeEnabled();
        });

        test('a restored approval policy cannot silently become autonomous if capabilities change', async () => {
            const user = userEvent.setup();
            const first = showNewTask([mockProvider]);
            await choose(user, 'runtime-mode', 'approval-required');
            await user.type(control('input'), 'Review the budget');
            first.unmount();
            showNewTask([{...mockProvider, capabilities: {...mockProvider.capabilities, runtime_modes: ['full-access']}}]);
            expect(control('input')).toHaveValue('Review the budget');
            expect(control('send-btn')).toBeDisabled();
        });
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
        expect(screen.queryByTestId('new-agent-thread-cwd-mode')).not.toBeInTheDocument();
        fireEvent.click(screen.getByTestId('new-agent-composer-settings-trigger'));
        expect(screen.getByTestId('new-agent-composer-model')).toHaveAttribute('data-value', 'opus');
        expect(screen.getByTestId('new-agent-composer-model')).toHaveTextContent('Opus 5.5');
        expect(screen.getByTestId('new-agent-composer-runtime-mode')).toHaveAttribute('data-value', 'full-access');
        expect(screen.getByTestId('new-agent-composer-effort')).toBeInTheDocument();
        expect(screen.queryByTestId('new-agent-composer-plan-toggle')).not.toBeInTheDocument();

        fireEvent.click(screen.getByTestId('new-agent-composer-effort'));
        fireEvent.click(screen.getByTestId('new-agent-composer-effort-option-high'));
        fireEvent.click(screen.getByRole('button', {name: 'Done'}));
        fireEvent.change(screen.getByTestId('new-agent-composer-input'), {
            target: {value: 'Check runner_gateway.go'},
        });
        fireEvent.click(screen.getByTestId('new-agent-composer-send-btn'));

        await waitFor(() => {
            expect(createSpy).toHaveBeenCalledWith(expect.objectContaining({
                driver_kind: 'claude',
                provider_instance_id: 'prov_claude',
                model: 'opus',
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

        expect(screen.getByTestId('new-agent-composer-runtime-mode')).toHaveAttribute('data-value', 'approval-required');
        fireEvent.change(screen.getByTestId('new-agent-composer-input'), {
            target: {value: 'Run supervised check'},
        });
        fireEvent.click(screen.getByTestId('new-agent-composer-send-btn'));

        await waitFor(() => {
            expect(createSpy).toHaveBeenCalledWith(expect.objectContaining({
                model: 'opus',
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

        expect(screen.getByTestId('new-agent-composer-runtime-mode')).toHaveAttribute('data-value', 'approval-required');
        fireEvent.change(screen.getByTestId('new-agent-composer-input'), {
            target: {value: 'Run check'},
        });
        fireEvent.click(screen.getByTestId('new-agent-composer-send-btn'));

        await waitFor(() => {
            expect(createSpy).toHaveBeenCalledWith(expect.objectContaining({
                model: 'opus',
                runtime_mode: 'approval-required',
                initial_prompt: 'Run check',
            }));
        });
    });

    test('AgentThreadView keeps the agent and model in the header and moves usage and folders into chat details', async () => {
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
        expect(screen.queryByText('/home/user/workspace')).not.toBeInTheDocument();
        expect(screen.getByTestId('agent-center-identity')).toHaveTextContent('Claude');
        expect(screen.getByTestId('agent-center-identity')).toHaveTextContent('Opus 5.5');
        expect(screen.queryByTestId('agent-center-archive-btn')).not.toBeInTheDocument();
        expect(screen.getByTestId('agent-center-archived-footer')).toBeInTheDocument();
        expect(screen.queryByTestId('agent-composer')).not.toBeInTheDocument();

        fireEvent.click(screen.getByTestId('agent-center-more-btn'));
        const user = userEvent.setup();
        const details = await screen.findByRole('menuitem', {name: 'Chat details'});
        await user.click(details);
        expect(await screen.findByText('/home/user/workspace')).toBeInTheDocument();
        expect(screen.getByText(/4,000/)).toBeVisible();
        await user.click(screen.getByRole('button', {name: 'Done'}));

        // Archived thread header still supports inline title rename with 256-code-point validation and Escape cancel
        const updateSpy = jest.spyOn(Client4, 'updateHarnessThread').mockResolvedValue({...archivedThread, title: 'Renamed archive'});
        fireEvent.click(screen.getByTestId('agent-center-title-btn'));
        const input = screen.getByTestId('agent-center-title-input');

        // Overlong title (>256 code points) retains draft and announces inline error without calling PATCH
        fireEvent.change(input, {target: {value: 'a'.repeat(257)}});
        fireEvent.keyDown(input, {key: 'Enter'});
        expect(screen.getByTestId('agent-center-title-error')).toBeInTheDocument();
        expect(updateSpy).not.toHaveBeenCalled();

        // Escape cancels and suppresses blur save
        fireEvent.keyDown(input, {key: 'Escape'});
        fireEvent.blur(input);
        expect(screen.queryByTestId('agent-center-title-input')).not.toBeInTheDocument();
        expect(updateSpy).not.toHaveBeenCalled();

        // Valid rename commits once via PATCH
        fireEvent.click(screen.getByTestId('agent-center-title-btn'));
        fireEvent.change(screen.getByTestId('agent-center-title-input'), {target: {value: 'Renamed archive'}});
        fireEvent.keyDown(screen.getByTestId('agent-center-title-input'), {key: 'Enter'});
        await waitFor(() => {
            expect(updateSpy).toHaveBeenCalledWith('th_1', {title: 'Renamed archive'});
        });
    });

    test('returns to an idle composer after Stop even if the live update is lost', async () => {
        const run = {
            id: 'run_active',
            agent_thread_id: baseThread.id,
            trigger_post_id: 'rp_1',
            response_post_id: 'answer_1',
            driver_kind: 'claude' as const,
            status: 'running' as const,
            started_at: 2100,
            completed_at: 0,
            create_at: 2100,
        };
        const detail = {thread: baseThread, runs: [run], pending_requests: []};
        const fetch = jest.spyOn(Client4, 'getHarnessThread').mockResolvedValue(detail);
        jest.spyOn(Client4, 'getChannel').mockResolvedValue({id: 'ch_dm_1', name: 'user_1__bot_1', type: 'D', delete_at: 0} as any);
        jest.spyOn(Client4, 'getPostThread').mockResolvedValue({order: ['rp_1'], posts: {rp_1: {id: 'rp_1', channel_id: 'ch_dm_1', message: 'hi'}}} as any);
        const stop = jest.spyOn(Client4, 'stopAgentPost').mockResolvedValue(undefined);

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
                    channels: {channels: {ch_dm_1: {id: 'ch_dm_1', name: 'user_1__bot_1', type: 'D', delete_at: 0}}},
                    posts: {posts: {rp_1: {id: 'rp_1', channel_id: 'ch_dm_1', message: 'hi'}}},
                },
                views: {
                    agentHarness: {
                        environment: mockEnvironment,
                        providers: [mockProvider],
                        threadsById: {th_1: baseThread},
                        threadDetailsById: {},
                        runDetailsByRunId: {},
                        runtimeRequestsById: {},
                        streamsByPostId: {},
                    },
                },
            } as any,
        );

        const stopButton = await screen.findByTestId('agent-composer-stop-btn');
        fetch.mockResolvedValue({...detail, runs: [{...run, status: 'interrupted', completed_at: 3000}]});
        fireEvent.click(stopButton);
        expect(stopButton).toBeDisabled();
        await waitFor(() => expect(screen.queryByTestId('agent-composer-stop-btn')).not.toBeInTheDocument(), {timeout: 2100});
        expect(screen.getByTestId('agent-composer-send-btn')).toBeInTheDocument();
        expect(stop).toHaveBeenCalledTimes(1);
        expect(stop).toHaveBeenCalledWith('answer_1');
    });

    test('AgentThreadView persists concrete model before sending on legacy empty-model thread and aborts send if PATCH fails', async () => {
        const legacyThread: AgentThread = {...baseThread, model: ''};
        jest.spyOn(Client4, 'listHarnessProviders').mockResolvedValue([mockProvider]);
        jest.spyOn(Client4, 'getHarnessEnvironment').mockResolvedValue(mockEnvironment);
        jest.spyOn(Client4, 'getHarnessThread').mockResolvedValue({
            thread: legacyThread,
            runs: [],
            pending_requests: [],
        });
        jest.spyOn(Client4, 'getChannel').mockResolvedValue({id: 'ch_dm_1', name: 'user_1__bot_1', type: 'D', delete_at: 0} as any);
        jest.spyOn(Client4, 'getPostThread').mockResolvedValue({order: ['rp_1'], posts: {rp_1: {id: 'rp_1', channel_id: 'ch_dm_1', message: 'hi'}}} as any);
        const updateSpy = jest.spyOn(Client4, 'updateHarnessThread').mockRejectedValue(new Error('Patch failed'));
        const startTurnSpy = jest.spyOn(Client4, 'startHarnessTurn').mockResolvedValue({id: 'run_1'} as any);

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
                    channels: {channels: {ch_dm_1: {id: 'ch_dm_1', name: 'user_1__bot_1', type: 'D', delete_at: 0}}},
                    posts: {posts: {rp_1: {id: 'rp_1', channel_id: 'ch_dm_1', message: 'hi'}}},
                },
                views: {
                    rhs: {selectedPostId: ''},
                    agentHarness: {
                        environment: mockEnvironment,
                        providers: [mockProvider],
                        threadsById: {th_1: legacyThread},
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

        // Displayed model resolves to concrete default 'opus'
        fireEvent.click(await screen.findByTestId('agent-composer-settings-trigger'));
        expect(await screen.findByTestId('agent-composer-model')).toHaveTextContent('Opus 5.5');
        fireEvent.click(screen.getByRole('button', {name: 'Done'}));

        // Opening thread causes no write
        expect(updateSpy).not.toHaveBeenCalled();

        fireEvent.change(screen.getByTestId('agent-composer-input'), {target: {value: 'Keep this draft'}});
        fireEvent.click(screen.getByTestId('agent-composer-send-btn'));

        await waitFor(() => {
            expect(updateSpy).toHaveBeenCalledWith('th_1', {model: 'opus'});
            expect(screen.getByTestId('agent-composer-error')).toBeInTheDocument();
        });
        expect(startTurnSpy).not.toHaveBeenCalled();
        expect(screen.getByTestId('agent-composer-input')).toHaveValue('Keep this draft');
    });

    test('AgentThreadView aborts send if an in-flight model PATCH fails and preserves focus on model trigger across save', async () => {
        const legacyThread: AgentThread = {...baseThread, model: ''};
        jest.spyOn(Client4, 'listHarnessProviders').mockResolvedValue([mockProvider]);
        jest.spyOn(Client4, 'getHarnessEnvironment').mockResolvedValue(mockEnvironment);
        jest.spyOn(Client4, 'getHarnessThread').mockResolvedValue({
            thread: legacyThread,
            runs: [],
            pending_requests: [],
        });
        jest.spyOn(Client4, 'getChannel').mockResolvedValue({id: 'ch_dm_1', name: 'user_1__bot_1', type: 'D', delete_at: 0} as any);
        jest.spyOn(Client4, 'getPostThread').mockResolvedValue({order: ['rp_1'], posts: {rp_1: {id: 'rp_1', channel_id: 'ch_dm_1', message: 'hi'}}} as any);

        let rejectPatch!: (err: Error) => void;
        const patchPromise = new Promise<AgentThread>((_, reject) => {
            rejectPatch = reject;
        });
        const updateSpy = jest.spyOn(Client4, 'updateHarnessThread').mockReturnValue(patchPromise);
        const startTurnSpy = jest.spyOn(Client4, 'startHarnessTurn').mockResolvedValue({id: 'run_1'} as any);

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
                    channels: {channels: {ch_dm_1: {id: 'ch_dm_1', name: 'user_1__bot_1', type: 'D', delete_at: 0}}},
                    posts: {posts: {rp_1: {id: 'rp_1', channel_id: 'ch_dm_1', message: 'hi'}}},
                },
                views: {
                    rhs: {selectedPostId: ''},
                    agentHarness: {
                        environment: mockEnvironment,
                        providers: [mockProvider],
                        threadsById: {th_1: legacyThread},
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

        fireEvent.click(await screen.findByTestId('agent-composer-settings-trigger'));
        const modelTrigger = await screen.findByTestId('agent-composer-model');
        fireEvent.change(screen.getByTestId('agent-composer-input'), {target: {value: 'Draft during pending patch'}});

        // Select Sonnet 5.5 -> starts pending PATCH and preserves focus on modelTrigger while saving
        fireEvent.click(modelTrigger);
        fireEvent.click(screen.getByTestId('agent-composer-model-option-sonnet'));
        expect(document.activeElement).toBe(modelTrigger);
        expect(modelTrigger).toHaveAttribute('aria-disabled', 'true');

        fireEvent.click(screen.getByRole('button', {name: 'Done'}));

        // Press Send while PATCH is still pending, then fail PATCH -> send must abort & keep draft
        fireEvent.click(screen.getByTestId('agent-composer-send-btn'));
        rejectPatch(new Error('Model patch rejected'));

        await waitFor(() => {
            expect(updateSpy).toHaveBeenCalledWith('th_1', {model: 'sonnet'});
            expect(screen.getByTestId('agent-composer-error')).toBeInTheDocument();
        });
        expect(startTurnSpy).not.toHaveBeenCalled();
        expect(screen.getByTestId('agent-composer-input')).toHaveValue('Draft during pending patch');
    });

    test('NewAgentThreadView with zero eligible providers shows onboarding CTA, preserves draft, and blocks send', async () => {
        const unauthCodex: AgentProviderInstance = {
            ...mockProvider,
            id: 'prov_codex',
            driver_kind: 'codex',
            display_name: 'Codex',
            auth_status: 'unauthenticated',
        };
        jest.spyOn(Client4, 'listHarnessProviders').mockResolvedValue([unauthCodex]);
        jest.spyOn(Client4, 'getHarnessEnvironment').mockResolvedValue(mockEnvironment);
        const createSpy = jest.spyOn(Client4, 'createHarnessThread').mockResolvedValue(baseThread);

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
                        providers: [unauthCodex],
                        providersLoaded: true,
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

        const banner = await screen.findByTestId('new-agent-no-providers-banner');
        expect(banner).toHaveTextContent('Connect an agent to send your first task. You can write a draft now.');
        expect(banner).toHaveTextContent('Connect Codex');

        const input = screen.getByTestId('new-agent-composer-input');
        fireEvent.change(input, {target: {value: 'Draft while unconfigured'}});
        expect(input).toHaveValue('Draft while unconfigured');
        expect(screen.getByTestId('new-agent-composer-send-btn')).toBeDisabled();
        fireEvent.keyDown(input, {key: 'Enter'});
        expect(createSpy).not.toHaveBeenCalled();
    });

    test('AgentThreadView shows Sign in recovery banner when bound provider disconnects while keeping draft editable', async () => {
        const unauthClaude: AgentProviderInstance = {
            ...mockProvider,
            id: 'prov_claude',
            auth_status: 'unauthenticated',
        };
        const readyCodex: AgentProviderInstance = {
            ...mockProvider,
            id: 'prov_codex',
            driver_kind: 'codex',
            display_name: 'Codex',
            capabilities: {...mockProvider.capabilities, runtime_modes: ['full-access']},
            auth_status: 'authenticated',
        };
        jest.spyOn(Client4, 'listHarnessProviders').mockResolvedValue([unauthClaude, readyCodex]);
        jest.spyOn(Client4, 'getHarnessEnvironment').mockResolvedValue(mockEnvironment);
        jest.spyOn(Client4, 'getHarnessThread').mockResolvedValue({
            thread: baseThread,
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
                    channels: {channels: {ch_dm_1: {id: 'ch_dm_1', name: 'user_1__bot_1', type: 'D', delete_at: 0}}},
                    posts: {posts: {rp_1: {id: 'rp_1', channel_id: 'ch_dm_1', message: 'hi'}}},
                },
                views: {
                    rhs: {selectedPostId: ''},
                    agentHarness: {
                        environment: mockEnvironment,
                        providers: [unauthClaude, readyCodex],
                        providersLoaded: true,
                        threadsById: {th_1: baseThread},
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

        const banner = await screen.findByTestId('agent-center-unauth-banner');
        expect(banner).toHaveTextContent('Sign in to Claude to continue this thread.');
        expect(banner).toHaveTextContent('Sign in');

        const input = screen.getByTestId('agent-composer-input');
        expect(input).not.toBeDisabled();
        fireEvent.change(input, {target: {value: 'Keep this draft safe'}});
        expect(screen.getByTestId('agent-composer-send-btn')).toBeDisabled();

        // Provider menu still lets the user switch to eligible Codex or open Manage providers…
        fireEvent.click(screen.getByTestId('agent-composer-provider'));
        expect(screen.getByRole('menuitemradio', {name: /Codex/i})).toBeInTheDocument();
        expect(screen.queryByRole('menuitemradio', {name: /Claude/i})).not.toBeInTheDocument();
        expect(screen.getByRole('menuitem', {name: /Manage providers/i})).toBeInTheDocument();

        const patch = jest.spyOn(Client4, 'updateHarnessThread').mockResolvedValue({...baseThread, provider_instance_id: 'prov_codex'});
        fireEvent.click(screen.getByRole('menuitemradio', {name: /Codex/i}));
        expect(patch).not.toHaveBeenCalled();
        expect(screen.getByRole('dialog')).toHaveTextContent('without your confirmation');
        fireEvent.click(screen.getByRole('button', {name: 'Cancel'}));
        expect(patch).not.toHaveBeenCalled();
        expect(input).toHaveValue('Keep this draft safe');

        fireEvent.click(screen.getByTestId('agent-composer-provider'));
        fireEvent.click(screen.getByRole('menuitemradio', {name: /Codex/i}));
        fireEvent.click(screen.getByRole('button', {name: 'Switch and allow'}));
        await waitFor(() => expect(patch).toHaveBeenCalledWith('th_1', expect.objectContaining({
            provider_instance_id: 'prov_codex',
            runtime_mode: 'full-access',
        })));
    });

    test.each([
        ['default', {}],
        ['plan', {interaction_mode: 'default'}],
    ] as const)('a message sent while the agent works is queued with its text (%s thread)', async (interactionMode, extraRequest) => {
        const thread = {...baseThread, interaction_mode: interactionMode};
        const update = jest.spyOn(Client4, 'updateHarnessThread');
        const run = {
            id: 'run_active',
            agent_thread_id: baseThread.id,
            trigger_post_id: 'rp_1',
            response_post_id: 'answer_1',
            driver_kind: 'claude' as const,
            status: 'running' as const,
            started_at: 2100,
            completed_at: 0,
            create_at: 2100,
        };
        const detail = {thread, runs: [run], pending_requests: []};
        jest.spyOn(Client4, 'getHarnessThread').mockResolvedValue(detail);
        jest.spyOn(Client4, 'getChannel').mockResolvedValue({id: 'ch_dm_1', name: 'user_1__bot_1', type: 'D', delete_at: 0} as any);
        jest.spyOn(Client4, 'getPostThread').mockResolvedValue({order: ['rp_1'], posts: {rp_1: {id: 'rp_1', channel_id: 'ch_dm_1', message: 'hi'}}} as any);
        const start = jest.spyOn(Client4, 'startHarnessTurn').mockResolvedValue({...run, id: 'run_next', status: 'queued'});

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
                    channels: {channels: {ch_dm_1: {id: 'ch_dm_1', name: 'user_1__bot_1', type: 'D', delete_at: 0}}},
                    posts: {posts: {rp_1: {id: 'rp_1', channel_id: 'ch_dm_1', message: 'hi'}}},
                },
                views: {
                    agentHarness: {
                        environment: mockEnvironment,
                        providers: [mockProvider],
                        threadsById: {th_1: thread},
                        threadDetailsById: {},
                        runDetailsByRunId: {},
                        runtimeRequestsById: {},
                        streamsByPostId: {},
                    },
                },
            } as any,
        );

        const input = await screen.findByTestId('agent-composer-input');
        await screen.findByTestId('agent-composer-queue-btn');
        fireEvent.change(input, {target: {value: 'Then write the summary'}});
        fireEvent.keyDown(input, {key: 'Enter'});
        await waitFor(() => expect(start).toHaveBeenCalledWith('th_1', {prompt: 'Then write the summary', file_ids: undefined, queue: true, ...extraRequest}));
        await waitFor(() => expect(input).toHaveValue(''));
        expect(update).not.toHaveBeenCalled();

        // Stopping the current task must not reach the queued message.
        const stop = jest.spyOn(Client4, 'stopAgentPost').mockRejectedValue(new Error('offline'));
        const interrupt = jest.spyOn(Client4, 'interruptHarnessThread').mockResolvedValue(undefined);
        await userEvent.click(screen.getByTestId('agent-composer-stop-btn'));
        await waitFor(() => expect(stop).toHaveBeenCalledWith('answer_1'));
        expect(await screen.findByText('Failed to stop active run.')).toBeInTheDocument();
        expect(interrupt).not.toHaveBeenCalled();
    });

    test('AgentThreadView preserves draft and shows server admission error when startHarnessTurn rejects', async () => {
        const listProvidersSpy = jest.spyOn(Client4, 'listHarnessProviders').mockResolvedValue([mockProvider]);
        jest.spyOn(Client4, 'getHarnessEnvironment').mockResolvedValue(mockEnvironment);
        jest.spyOn(Client4, 'getHarnessThread').mockResolvedValue({
            thread: baseThread,
            runs: [],
            pending_requests: [],
        });
        const startTurnSpy = jest.spyOn(Client4, 'startHarnessTurn').mockRejectedValue(
            new Error('Sign in to the selected provider to continue.'),
        );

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
                    channels: {channels: {ch_dm_1: {id: 'ch_dm_1', name: 'user_1__bot_1', type: 'D', delete_at: 0}}},
                    posts: {posts: {rp_1: {id: 'rp_1', channel_id: 'ch_dm_1', message: 'hi'}}},
                },
                views: {
                    rhs: {selectedPostId: ''},
                    agentHarness: {
                        environment: mockEnvironment,
                        providers: [mockProvider],
                        providersLoaded: true,
                        threadsById: {th_1: baseThread},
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

        const input = await screen.findByTestId('agent-composer-input');
        fireEvent.change(input, {target: {value: 'Message when auth expires mid-session'}});
        fireEvent.click(screen.getByTestId('agent-composer-send-btn'));

        await waitFor(() => {
            expect(startTurnSpy).toHaveBeenCalledWith('th_1', {
                prompt: 'Message when auth expires mid-session',
                file_ids: undefined,
            });
            expect(screen.getByTestId('agent-composer-error')).toHaveTextContent(
                'Sign in to the selected provider to continue.',
            );
        });
        expect(input).toHaveValue('Message when auth expires mid-session');
        expect(listProvidersSpy.mock.calls.length).toBeGreaterThanOrEqual(2);
    });

    test('NewAgentThreadView isolates drafts across users on same origin/new and preserves durable draft on failed submit', async () => {
        jest.spyOn(Client4, 'listHarnessProviders').mockResolvedValue([mockProvider]);
        jest.spyOn(Client4, 'getHarnessEnvironment').mockResolvedValue(mockEnvironment);
        const createSpy = jest.spyOn(Client4, 'createHarnessThread').mockRejectedValueOnce(
            new Error('Temporary gateway error'),
        ).mockResolvedValueOnce(baseThread);
        jest.spyOn(getHistory(), 'replace').mockImplementation(() => {});

        const makeState = (userId: string) => ({
            entities: {
                general: {config: {EnableAgentHarness: 'true'}},
                users: {currentUserId: userId, profiles: {}},
                preferences: {myPreferences: {}},
            },
            views: {
                agentHarness: {
                    environment: mockEnvironment,
                    providers: [mockProvider],
                    providersLoaded: true,
                    threadsById: {},
                    threadDetailsById: {},
                    runDetailsByRunId: {},
                    runtimeRequestsById: {},
                    streamsByPostId: {},
                    secretKeys: [],
                    secretsSupported: true,
                },
            },
        }) as any;

        const userAKey = buildComposerDraftKey('user_a', 'new');
        const userBKey = buildComposerDraftKey('user_b', 'new');
        saveComposerDraft(userAKey, 'User A private new-thread draft');

        // Mount as User A -> restores User A's draft; failed submit preserves durable draft
        const renderedA = renderWithContext(
            <MemoryRouter initialEntries={['/bettermost/agents/new']}>
                <Route
                    path='/:team/agents/new'
                    component={NewAgentThreadView}
                />
            </MemoryRouter>,
            makeState('user_a'),
        );

        const inputA = screen.getByTestId('new-agent-composer-input');
        expect(inputA).toHaveValue('User A private new-thread draft');

        fireEvent.click(screen.getByTestId('new-agent-composer-send-btn'));
        await waitFor(() => {
            expect(createSpy).toHaveBeenCalledTimes(1);
            expect(screen.getByTestId('new-agent-composer-error')).toHaveTextContent('Temporary gateway error');
        });
        expect(inputA).toHaveValue('User A private new-thread draft');
        expect(loadComposerDraft(userAKey)).toBe('User A private new-thread draft');

        renderedA.unmount();

        // Mount as User B on the same origin and 'new' threadKey -> MUST NOT see User A's draft
        const renderedB = renderWithContext(
            <MemoryRouter initialEntries={['/bettermost/agents/new']}>
                <Route
                    path='/:team/agents/new'
                    component={NewAgentThreadView}
                />
            </MemoryRouter>,
            makeState('user_b'),
        );

        const inputB = screen.getByTestId('new-agent-composer-input');
        expect(inputB).toHaveValue('');
        fireEvent.change(inputB, {target: {value: 'User B independent draft'}});
        expect(loadComposerDraft(userAKey)).toBe('User A private new-thread draft');
        expect(loadComposerDraft(userBKey)).toBe('User B independent draft');

        // Successful submit clears User B's draft while leaving User A's draft untouched
        fireEvent.click(screen.getByTestId('new-agent-composer-send-btn'));
        await waitFor(() => {
            expect(createSpy).toHaveBeenCalledTimes(2);
        });
        renderedB.unmount();
        expect(loadComposerDraft(userBKey)).toBe('');
        expect(loadComposerDraft(userAKey)).toBe('User A private new-thread draft');
    });

    test('AgentThreadView loads destination draft directly on thread switch and preserves durable draft when send fails', async () => {
        const thread2: AgentThread = {
            ...baseThread,
            id: 'th_2',
            channel_id: 'ch_dm_2',
            root_post_id: 'rp_2',
            title: 'Second thread',
        };
        jest.spyOn(Client4, 'listHarnessProviders').mockResolvedValue([mockProvider]);
        jest.spyOn(Client4, 'getHarnessEnvironment').mockResolvedValue(mockEnvironment);
        jest.spyOn(Client4, 'getHarnessThread').mockImplementation(async (id) => ({
            thread: id === 'th_2' ? thread2 : baseThread,
            runs: [],
            pending_requests: [],
        }));
        jest.spyOn(Client4, 'getChannel').mockImplementation(async (id) => ({
            id,
            name: id,
            type: 'D',
            delete_at: 0,
        }) as any);
        jest.spyOn(Client4, 'getPostThread').mockImplementation(async (rootId) => ({
            order: [rootId],
            posts: {[rootId]: {id: rootId, channel_id: rootId === 'rp_2' ? 'ch_dm_2' : 'ch_dm_1', message: 'hi'}},
        }) as any);
        const startTurnSpy = jest.spyOn(Client4, 'startHarnessTurn').
            mockRejectedValueOnce(new Error('Provider busy')).
            mockResolvedValueOnce({id: 'run_ok'} as any);

        const key1 = buildComposerDraftKey('user_1', 'th_1');
        const key2 = buildComposerDraftKey('user_1', 'th_2');
        saveComposerDraft(key1, 'Thread 1 saved draft');
        saveComposerDraft(key2, 'Thread 2 saved draft');

        const history = createMemoryHistory({initialEntries: ['/bettermost/agents/th_1']});

        renderWithContext(
            <Route
                path='/:team/agents/:threadId'
                component={AgentThreadView}
            />,
            {
                entities: {
                    general: {config: {EnableAgentHarness: 'true'}},
                    users: {currentUserId: 'user_1', profiles: {}},
                    preferences: {myPreferences: {}},
                    channels: {
                        channels: {
                            ch_dm_1: {id: 'ch_dm_1', name: 'user_1__bot_1', type: 'D', delete_at: 0},
                            ch_dm_2: {id: 'ch_dm_2', name: 'user_1__bot_2', type: 'D', delete_at: 0},
                        },
                    },
                    posts: {
                        posts: {
                            rp_1: {id: 'rp_1', channel_id: 'ch_dm_1', message: 'hi'},
                            rp_2: {id: 'rp_2', channel_id: 'ch_dm_2', message: 'hi 2'},
                        },
                    },
                },
                views: {
                    rhs: {selectedPostId: ''},
                    agentHarness: {
                        environment: mockEnvironment,
                        providers: [mockProvider],
                        providersLoaded: true,
                        threadsById: {th_1: baseThread, th_2: thread2},
                        threadDetailsById: {},
                        runDetailsByRunId: {},
                        runtimeRequestsById: {},
                        streamsByPostId: {},
                        secretKeys: [],
                        secretsSupported: true,
                    },
                },
            } as any,
            {history},
        );

        const input = await screen.findByTestId('agent-composer-input');
        expect(input).toHaveValue('Thread 1 saved draft');

        // Edit thread 1, then switch to thread 2 -> thread 2 loads its own draft directly without clobbering
        fireEvent.change(input, {target: {value: 'Thread 1 edited draft'}});
        act(() => {
            history.push('/bettermost/agents/th_2');
        });
        expect(screen.getByTestId('agent-thread-view-th_2')).toBeInTheDocument();
        expect(await screen.findByTestId('agent-composer-input')).toHaveValue('Thread 2 saved draft');
        expect(loadComposerDraft(key1)).toBe('Thread 1 edited draft');
        expect(loadComposerDraft(key2)).toBe('Thread 2 saved draft');

        // Failed send on thread 2 preserves both React state and durable localStorage draft
        fireEvent.click(screen.getByTestId('agent-composer-send-btn'));
        await waitFor(() => {
            expect(startTurnSpy).toHaveBeenCalledTimes(1);
            expect(screen.getByTestId('agent-composer-error')).toHaveTextContent('Provider busy');
        });
        expect(screen.getByTestId('agent-composer-input')).toHaveValue('Thread 2 saved draft');
        expect(loadComposerDraft(key2)).toBe('Thread 2 saved draft');

        // Successful retry clears thread 2 durable draft without affecting thread 1
        fireEvent.click(screen.getByTestId('agent-composer-send-btn'));
        await waitFor(() => {
            expect(startTurnSpy).toHaveBeenCalledTimes(2);
            expect(screen.getByTestId('agent-composer-input')).toHaveValue('');
        });
        expect(loadComposerDraft(key2)).toBe('');
        expect(loadComposerDraft(key1)).toBe('Thread 1 edited draft');

        // Switching back to thread 1 restores thread 1's edited draft
        act(() => {
            history.push('/bettermost/agents/th_1');
        });
        expect(await screen.findByTestId('agent-composer-input')).toHaveValue('Thread 1 edited draft');
    });

    describe('server connection status (offline/reconnecting indicator)', () => {
        function renderThreadView(websocket: {connected: boolean; lastConnectAt: number; lastDisconnectAt: number}, extra?: {
            running?: boolean;
            providers?: AgentProviderInstance[];
            environment?: AgentEnvironment;
        }) {
            const providers = extra?.providers ?? [mockProvider];
            const environment = extra?.environment ?? mockEnvironment;
            const runs = extra?.running ? [{
                id: 'run_active',
                agent_thread_id: baseThread.id,
                trigger_post_id: 'rp_1',
                response_post_id: 'answer_1',
                driver_kind: 'claude' as const,
                status: 'running' as const,
                started_at: 2100,
                completed_at: 0,
                create_at: 2100,
            }] : [];

            jest.spyOn(Client4, 'listHarnessProviders').mockResolvedValue(providers);
            jest.spyOn(Client4, 'getHarnessEnvironment').mockResolvedValue(environment);
            jest.spyOn(Client4, 'getHarnessThread').mockResolvedValue({
                thread: baseThread,
                runs,
                pending_requests: [],
            });
            jest.spyOn(Client4, 'getChannel').mockResolvedValue({id: 'ch_dm_1', name: 'user_1__bot_1', type: 'D', delete_at: 0} as any);
            jest.spyOn(Client4, 'getPostThread').mockResolvedValue({order: ['rp_1'], posts: {rp_1: {id: 'rp_1', channel_id: 'ch_dm_1', message: 'hi'}}} as any);

            return renderWithContext(
                <MemoryRouter initialEntries={['/bettermost/agents/th_1']}>
                    <Route
                        path='/:team/agents/:threadId'
                        component={AgentThreadView}
                    />
                </MemoryRouter>,
                {
                    websocket: {
                        ...websocket,
                        connectionId: 'conn_1',
                        serverHostname: 'localhost',
                    },
                    entities: {
                        general: {config: {EnableAgentHarness: 'true'}},
                        users: {currentUserId: 'user_1', profiles: {}},
                        preferences: {myPreferences: {}},
                        channels: {channels: {ch_dm_1: {id: 'ch_dm_1', name: 'user_1__bot_1', type: 'D', delete_at: 0}}},
                        posts: {posts: {rp_1: {id: 'rp_1', channel_id: 'ch_dm_1', message: 'hi'}}},
                    },
                    views: {
                        rhs: {selectedPostId: ''},
                        agentHarness: {
                            environment,
                            providers,
                            providersLoaded: true,
                            threadsById: {th_1: baseThread},
                            threadDetailsById: {},
                            runDetailsByRunId: {},
                            runtimeRequestsById: {},
                            streamsByPostId: {},
                        },
                    },
                } as any,
            );
        }

        function renderNewView(websocket: {connected: boolean; lastConnectAt: number; lastDisconnectAt: number}, extra?: {
            environment?: AgentEnvironment;
        }) {
            const environment = extra?.environment ?? mockEnvironment;
            jest.spyOn(Client4, 'listHarnessProviders').mockResolvedValue([mockProvider]);
            jest.spyOn(Client4, 'getHarnessEnvironment').mockResolvedValue(environment);
            return renderWithContext(
                <MemoryRouter initialEntries={['/bettermost/agents/new']}>
                    <Route
                        path='/:team/agents/new'
                        component={NewAgentThreadView}
                    />
                </MemoryRouter>,
                {
                    websocket: {
                        ...websocket,
                        connectionId: 'conn_1',
                        serverHostname: 'localhost',
                    },
                    entities: {
                        general: {config: {EnableAgentHarness: 'true'}},
                        users: {currentUserId: 'user_1', profiles: {}},
                        preferences: {myPreferences: {}},
                    },
                    views: {
                        agentHarness: {
                            environment,
                            providers: [mockProvider],
                            providersLoaded: true,
                            threadsById: {},
                            threadDetailsById: {},
                            runDetailsByRunId: {},
                            runtimeRequestsById: {},
                            streamsByPostId: {},
                        },
                    },
                } as any,
            );
        }

        test('does not show offline banner on initial page load (connected: false, lastDisconnectAt: 0)', async () => {
            const threadView = renderThreadView({connected: false, lastConnectAt: 0, lastDisconnectAt: 0});
            const input = await screen.findByTestId('agent-composer-input');
            expect(screen.queryByTestId('agent-center-server-offline-banner')).not.toBeInTheDocument();
            fireEvent.change(input, {target: {value: 'Ready on initial load'}});
            expect(screen.getByTestId('agent-composer-send-btn')).toBeEnabled();
            threadView.unmount();

            renderNewView({connected: false, lastConnectAt: 0, lastDisconnectAt: 0});
            expect(screen.queryByTestId('new-agent-server-offline-banner')).not.toBeInTheDocument();
            fireEvent.change(screen.getByTestId('new-agent-composer-input'), {target: {value: 'Initial new task'}});
            expect(screen.getByTestId('new-agent-composer-send-btn')).toBeEnabled();
        });

        test('shows reconnecting banner, blocks send with tooltip on WS disconnect, and restores on WS reconnect in AgentThreadView', async () => {
            const startTurnSpy = jest.spyOn(Client4, 'startHarnessTurn').mockResolvedValue({id: 'run_1'} as any);
            const {store} = renderThreadView(
                {connected: false, lastConnectAt: 1000, lastDisconnectAt: 2000},
                {environment: {...mockEnvironment, status: 'error'}},
            );

            // Server offline banner takes precedence over workspace disconnected banner
            const banner = await screen.findByTestId('agent-center-server-offline-banner');
            expect(banner).toHaveAttribute('role', 'status');
            expect(banner).toHaveTextContent('Connection lost, reconnecting…');
            expect(screen.queryByTestId('agent-center-runner-banner')).not.toBeInTheDocument();

            const input = screen.getByTestId('agent-composer-input');
            fireEvent.change(input, {target: {value: 'Message while offline'}});

            const sendBtn = screen.getByTestId('agent-composer-send-btn');
            expect(sendBtn).toBeDisabled();
            expect(sendBtn).toHaveAttribute('aria-label', 'Send message: Connection lost, reconnecting…');

            // Focusing the disabled wrapper shows the tooltip explaining why Send is disabled
            fireEvent.focus(screen.getByTestId('agent-composer-send-btn-tooltip-wrap'));
            expect(await screen.findByRole('tooltip')).toHaveTextContent('Connection lost, reconnecting…');

            fireEvent.keyDown(input, {key: 'Enter'});
            expect(startTurnSpy).not.toHaveBeenCalled();

            // Reconnecting clears the server offline banner and falls back to underlying workspace state
            act(() => {
                store.dispatch({type: GeneralTypes.WEBSOCKET_SUCCESS, timestamp: 3000} as any);
            });
            await waitFor(() => {
                expect(screen.queryByTestId('agent-center-server-offline-banner')).not.toBeInTheDocument();
            });
            expect(screen.getByTestId('agent-center-runner-banner')).toBeInTheDocument();
        });

        test('restores enabled send immediately on WS reconnect in AgentThreadView when workspace is healthy', async () => {
            const {store} = renderThreadView({connected: false, lastConnectAt: 1000, lastDisconnectAt: 2000});

            expect(await screen.findByTestId('agent-center-server-offline-banner')).toBeInTheDocument();
            fireEvent.change(screen.getByTestId('agent-composer-input'), {target: {value: 'Reconnect test'}});
            expect(screen.getByTestId('agent-composer-send-btn')).toBeDisabled();

            act(() => {
                store.dispatch({type: GeneralTypes.WEBSOCKET_SUCCESS, timestamp: 3000} as any);
            });

            await waitFor(() => {
                expect(screen.queryByTestId('agent-center-server-offline-banner')).not.toBeInTheDocument();
                expect(screen.getByTestId('agent-composer-send-btn')).toBeEnabled();
            });
        });

        test('blocks Queue and Guide with offline tooltip when WS drops mid-run in AgentThreadView', async () => {
            const startTurnSpy = jest.spyOn(Client4, 'startHarnessTurn');
            const steerSpy = jest.spyOn(Client4, 'steerHarnessThread');
            renderThreadView({connected: false, lastConnectAt: 1000, lastDisconnectAt: 2000}, {running: true});

            expect(await screen.findByTestId('agent-center-server-offline-banner')).toBeInTheDocument();
            const queueBtn = await screen.findByTestId('agent-composer-queue-btn');
            const steerBtn = screen.getByTestId('agent-composer-steer-btn');
            const input = screen.getByTestId('agent-composer-input');

            fireEvent.change(input, {target: {value: 'Follow-up while offline'}});
            expect(queueBtn).toBeDisabled();
            expect(steerBtn).toBeDisabled();

            fireEvent.focus(screen.getByTestId('agent-composer-queue-btn-tooltip-wrap'));
            expect(await screen.findByRole('tooltip')).toHaveTextContent('Connection lost, reconnecting…');

            fireEvent.keyDown(input, {key: 'Enter'});
            fireEvent.keyDown(input, {key: 'Enter', metaKey: true});
            expect(startTurnSpy).not.toHaveBeenCalled();
            expect(steerSpy).not.toHaveBeenCalled();
        });

        test('shows reconnecting banner and restores send on WS reconnect in NewAgentThreadView', async () => {
            const createSpy = jest.spyOn(Client4, 'createHarnessThread').mockResolvedValue(baseThread);
            const {store} = renderNewView({connected: false, lastConnectAt: 1000, lastDisconnectAt: 2000});

            const banner = screen.getByTestId('new-agent-server-offline-banner');
            expect(banner).toHaveAttribute('role', 'status');
            expect(banner).toHaveTextContent('Connection lost, reconnecting…');

            const input = screen.getByTestId('new-agent-composer-input');
            fireEvent.change(input, {target: {value: 'New task offline'}});
            expect(screen.getByTestId('new-agent-composer-send-btn')).toBeDisabled();

            fireEvent.focus(screen.getByTestId('new-agent-composer-send-btn-tooltip-wrap'));
            expect(await screen.findByRole('tooltip')).toHaveTextContent('Connection lost, reconnecting…');

            fireEvent.keyDown(input, {key: 'Enter'});
            expect(createSpy).not.toHaveBeenCalled();

            act(() => {
                store.dispatch({type: GeneralTypes.WEBSOCKET_SUCCESS, timestamp: 3000} as any);
            });

            await waitFor(() => {
                expect(screen.queryByTestId('new-agent-server-offline-banner')).not.toBeInTheDocument();
                expect(screen.getByTestId('new-agent-composer-send-btn')).toBeEnabled();
            });
        });

        test('toggles offline banner and send state on browser offline/online events', async () => {
            renderNewView({connected: true, lastConnectAt: 1000, lastDisconnectAt: 0});
            const input = screen.getByTestId('new-agent-composer-input');
            fireEvent.change(input, {target: {value: 'Browser network drop test'}});
            expect(screen.queryByTestId('new-agent-server-offline-banner')).not.toBeInTheDocument();
            expect(screen.getByTestId('new-agent-composer-send-btn')).toBeEnabled();

            try {
                act(() => {
                    window.dispatchEvent(new Event('offline'));
                });
                expect(screen.getByTestId('new-agent-server-offline-banner')).toHaveTextContent('Connection lost, reconnecting…');
                expect(screen.getByTestId('new-agent-composer-send-btn')).toBeDisabled();

                act(() => {
                    window.dispatchEvent(new Event('online'));
                });
                expect(screen.queryByTestId('new-agent-server-offline-banner')).not.toBeInTheDocument();
                expect(screen.getByTestId('new-agent-composer-send-btn')).toBeEnabled();
            } finally {
                act(() => {
                    window.dispatchEvent(new Event('online'));
                });
            }
        });
    });
});
