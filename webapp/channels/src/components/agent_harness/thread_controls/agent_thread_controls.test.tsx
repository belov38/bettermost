// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import React from 'react';

import type {AgentProviderInstance, AgentThread, AgentThreadDetail} from '@mattermost/types/agent_harness';

import {Client4} from 'mattermost-redux/client';

import AgentThreadControls from 'components/agent_harness/thread_controls/agent_thread_controls';

import {renderWithContext, screen, userEvent, waitFor} from 'tests/react_testing_utils';

describe('components/agent_harness/thread_controls/AgentThreadControls', () => {
    const baseThread: AgentThread = {
        id: 'th_1',
        owner_user_id: 'u1',
        environment_id: 'env_1',
        channel_id: 'ch_dm_1',
        root_post_id: 'rp_1',
        bot_user_id: 'bot_1',
        title: 'API Refactor',
        title_source: 'user',
        driver_kind: 'codex',
        provider_instance_id: 'prov_codex',
        model: 'gpt-5-codex',
        runtime_mode: 'auto',
        cwd: '/workspace/api',
        archived_at: 0,
        create_at: 100,
        update_at: 200,
        delete_at: 0,
    };

    const providers: AgentProviderInstance[] = [
        {
            id: 'prov_codex',
            environment_id: 'env_1',
            driver_kind: 'codex',
            instance_key: 'default',
            display_name: 'Codex',
            enabled: true,
            status: 'ready',
            auth_status: 'authenticated',
            capabilities: {
                supports_steer: true,
                supports_interrupt: true,
                supports_plan_mode: true,
                supports_approvals: true,
                supports_user_input: true,
                supports_reasoning: true,
                supports_resume: true,
                supports_attachments: true,
                runtime_modes: ['approval-required', 'auto-accept-edits', 'auto', 'full-access'],
            },
            models: [
                {id: 'gpt-5-codex', display_name: 'GPT-5 Codex', is_default: true},
                {id: 'o4-mini', display_name: 'o4-mini'},
            ],
            update_at: 100,
        },
        {
            id: 'prov_claude',
            environment_id: 'env_1',
            driver_kind: 'claude',
            instance_key: 'default',
            display_name: 'Claude Code',
            enabled: true,
            status: 'ready',
            auth_status: 'authenticated',
            capabilities: {
                supports_steer: false,
                supports_interrupt: true,
                supports_plan_mode: true,
                supports_approvals: true,
                supports_user_input: true,
                supports_reasoning: true,
                supports_resume: true,
                supports_attachments: true,
            },
            models: [
                {id: 'claude-sonnet-4-5', display_name: 'Claude Sonnet 4.5', is_default: true},
            ],
            update_at: 100,
        },
    ];

    beforeEach(() => {
        jest.restoreAllMocks();
    });

    test('renders nothing and makes zero API calls when EnableAgentHarness is false', () => {
        const getThreadSpy = jest.spyOn(Client4, 'getHarnessThread').mockResolvedValue({
            thread: baseThread,
            runs: [],
            pending_requests: [],
        });

        const {container} = renderWithContext(
            <AgentThreadControls channelId='ch_dm_1'/>,
            {
                entities: {
                    general: {
                        config: {EnableAgentHarness: 'false'},
                    },
                },
                views: {
                    agentHarness: {
                        streamsByPostId: {},
                        runDetailsByRunId: {},
                        runtimeRequestsById: {},
                        environment: null,
                        providers,
                        secretKeys: [],
                        secretsSupported: true,
                        threadsById: {th_1: baseThread},
                        threadDetailsById: {},
                    },
                },
            },
        );

        expect(container).toBeEmptyDOMElement();
        expect(getThreadSpy).not.toHaveBeenCalled();
    });

    test('renders nothing on non-agent channels even when enabled', () => {
        const {container} = renderWithContext(
            <AgentThreadControls channelId='ch_regular'/>,
            {
                entities: {
                    general: {
                        config: {EnableAgentHarness: 'true'},
                    },
                },
                views: {
                    agentHarness: {
                        streamsByPostId: {},
                        runDetailsByRunId: {},
                        runtimeRequestsById: {},
                        environment: null,
                        providers,
                        secretKeys: [],
                        secretsSupported: true,
                        threadsById: {th_1: baseThread},
                        threadDetailsById: {},
                    },
                },
            },
        );

        expect(container).toBeEmptyDOMElement();
    });

    test('updates provider, model, runtime mode, and cwd via PATCH and sends mid-turn steer & stop when running', async () => {
        const runningDetail: AgentThreadDetail = {
            thread: baseThread,
            runs: [{
                id: 'run_active',
                agent_thread_id: 'th_1',
                driver_kind: 'codex',
                status: 'running',
                started_at: 100,
                completed_at: 0,
                create_at: 100,
            }],
            pending_requests: [],
        };

        jest.spyOn(Client4, 'getHarnessThread').mockResolvedValue(runningDetail);
        const updateSpy = jest.spyOn(Client4, 'updateHarnessThread').mockImplementation(async (_id, patch) => ({
            ...baseThread,
            ...patch,
        }));
        const steerSpy = jest.spyOn(Client4, 'steerHarnessThread').mockResolvedValue(undefined);
        const interruptSpy = jest.spyOn(Client4, 'interruptHarnessThread').mockResolvedValue(undefined);

        renderWithContext(
            <AgentThreadControls
                channelId='ch_dm_1'
                rootPostId='rp_1'
            />,
            {
                entities: {
                    general: {
                        config: {EnableAgentHarness: 'true'},
                    },
                },
                views: {
                    agentHarness: {
                        streamsByPostId: {},
                        runDetailsByRunId: {},
                        runtimeRequestsById: {},
                        environment: null,
                        providers,
                        secretKeys: [],
                        secretsSupported: true,
                        threadsById: {th_1: baseThread},
                        threadDetailsById: {th_1: runningDetail},
                    },
                },
            },
        );

        expect(screen.getByTestId('agent-thread-controls-th_1')).toBeInTheDocument();
        expect(screen.getByTestId('agent-thread-controls-status')).toHaveTextContent('running');

        // Change model
        await userEvent.selectOptions(screen.getByTestId('agent-thread-controls-model'), 'o4-mini');
        await waitFor(() => {
            expect(updateSpy).toHaveBeenCalledWith('th_1', {model: 'o4-mini'});
        });

        // Runtime mode uses friendly Cowork labels ("Autonomous" / "Ask first") with exact wire values and no plan toggle
        const runtimeSelect = screen.getByTestId('agent-thread-controls-runtime-mode');
        expect(runtimeSelect).toHaveTextContent('Autonomous');
        expect(runtimeSelect).toHaveTextContent('Ask first');
        expect(runtimeSelect).not.toHaveTextContent('auto-accept-edits');
        expect(screen.queryByTestId('agent-thread-controls-plan-toggle')).not.toBeInTheDocument();

        // Switch to Ask first -> sends approval-required, then back to Autonomous -> sends full-access
        await userEvent.selectOptions(runtimeSelect, 'approval-required');
        await waitFor(() => {
            expect(updateSpy).toHaveBeenCalledWith('th_1', {runtime_mode: 'approval-required'});
        });
        await userEvent.selectOptions(runtimeSelect, 'full-access');
        await waitFor(() => {
            expect(updateSpy).toHaveBeenCalledWith('th_1', {runtime_mode: 'full-access'});
        });

        // Working directory is read-only after thread creation (immutable project binding)
        expect(screen.getByTestId('agent-thread-controls-cwd-badge')).toHaveTextContent('/workspace/api');
        expect(screen.queryByTestId('agent-thread-controls-cwd-btn')).not.toBeInTheDocument();

        // Mid-turn steer while running
        await userEvent.type(screen.getByTestId('agent-thread-controls-steer-input'), 'Add error handling tests');
        await userEvent.click(screen.getByTestId('agent-thread-controls-steer-submit'));
        await waitFor(() => {
            expect(steerSpy).toHaveBeenCalledWith('th_1', 'Add error handling tests');
        });
        expect(screen.getByTestId('agent-thread-controls-feedback')).toBeInTheDocument();

        // Stop button interrupts active run
        await userEvent.click(screen.getByTestId('agent-thread-controls-stop'));
        await waitFor(() => {
            expect(interruptSpy).toHaveBeenCalledWith('th_1');
        });

        // Change provider to Claude -> resets model to provider default ('') and clears reasoning effort
        await userEvent.selectOptions(screen.getByTestId('agent-thread-controls-provider'), 'prov_claude');
        await waitFor(() => {
            expect(updateSpy).toHaveBeenCalledWith('th_1', {
                driver_kind: 'claude',
                provider_instance_id: 'prov_claude',
                model: '',
                reasoning_effort: '',
            });
        });
    });

    test('renders nothing in a non-DM shared channel header without rootPostId, but renders in RHS with rootPostId', () => {
        const sharedThread: AgentThread = {
            ...baseThread,
            id: 'th_shared',
            channel_id: 'ch_pub_1',
            root_post_id: 'rp_shared',
        };
        const getThreadSpy = jest.spyOn(Client4, 'getHarnessThread').mockResolvedValue({
            thread: sharedThread,
            runs: [],
            pending_requests: [],
        });

        const sharedState = {
            entities: {
                general: {
                    config: {EnableAgentHarness: 'true'},
                },
                channels: {
                    channels: {
                        ch_pub_1: {id: 'ch_pub_1', type: 'O', name: 'engineering'},
                    },
                },
            },
            views: {
                agentHarness: {
                    streamsByPostId: {},
                    runDetailsByRunId: {},
                    runtimeRequestsById: {},
                    environment: null,
                    providers,
                    secretKeys: [],
                    secretsSupported: true,
                    threadsById: {th_shared: sharedThread},
                    threadDetailsById: {},
                },
            },
        };

        const {container} = renderWithContext(
            <AgentThreadControls channelId='ch_pub_1'/>,
            sharedState as any,
        );
        expect(container.firstChild).toBeNull();
        expect(getThreadSpy).not.toHaveBeenCalled();

        renderWithContext(
            <AgentThreadControls
                channelId='ch_pub_1'
                rootPostId='rp_shared'
                compact={true}
            />,
            sharedState as any,
        );
        expect(screen.getByTestId('agent-thread-controls-th_shared')).toBeInTheDocument();
    });
});
