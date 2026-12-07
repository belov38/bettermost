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
        expect(screen.getByTestId('new-agent-composer-model')).toHaveAttribute('data-value', 'opus');
        expect(screen.getByTestId('new-agent-composer-model')).toHaveTextContent('Opus 5.5');
        expect(screen.getByTestId('new-agent-composer-runtime-mode')).toHaveAttribute('data-value', 'full-access');
        expect(screen.getByTestId('new-agent-composer-effort')).toBeInTheDocument();
        expect(screen.queryByTestId('new-agent-composer-plan-toggle')).not.toBeInTheDocument();

        fireEvent.click(screen.getByTestId('new-agent-composer-effort'));
        fireEvent.click(screen.getByTestId('new-agent-composer-effort-option-high'));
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
        expect(await screen.findByTestId('agent-composer-model')).toHaveTextContent('Opus 5.5');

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

        const modelTrigger = await screen.findByTestId('agent-composer-model');
        fireEvent.change(screen.getByTestId('agent-composer-input'), {target: {value: 'Draft during pending patch'}});

        // Select Sonnet 5.5 -> starts pending PATCH and preserves focus on modelTrigger while saving
        fireEvent.click(modelTrigger);
        fireEvent.click(screen.getByTestId('agent-composer-model-option-sonnet'));
        expect(document.activeElement).toBe(modelTrigger);
        expect(modelTrigger).toHaveAttribute('aria-disabled', 'true');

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
        expect(banner).toHaveTextContent('Connect a provider to start a thread.');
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
});
