// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import React from 'react';

import type {AgentEnvironment, AgentProviderInstance, AgentThread} from '@mattermost/types/agent_harness';

import {Client4} from 'mattermost-redux/client';

import {loadIfNecessaryAndSwitchToChannelById} from 'actions/views/channel';
import {selectPostById} from 'actions/views/rhs';

import NewAgentThreadModal from 'components/agent_harness/new_thread_modal/new_agent_thread_modal';

import {renderWithContext, screen, userEvent, waitFor} from 'tests/react_testing_utils';

jest.mock('actions/views/channel', () => ({
    loadIfNecessaryAndSwitchToChannelById: jest.fn(() => () => Promise.resolve({data: true})),
}));

jest.mock('actions/views/rhs', () => ({
    selectPostById: jest.fn(() => () => Promise.resolve({data: true})),
}));

describe('components/agent_harness/new_thread_modal/NewAgentThreadModal', () => {
    const providers: AgentProviderInstance[] = [
        {
            id: 'prov_codex',
            environment_id: 'env_1',
            driver_kind: 'codex',
            instance_key: 'default',
            display_name: 'Codex CLI',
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
                runtime_modes: ['approval-required', 'auto-accept-edits', 'auto', 'full-access'],
            },
            models: [
                {id: 'claude-sonnet-4-5', display_name: 'Claude Sonnet 4.5', is_default: true},
            ],
            update_at: 100,
        },
    ];

    const env: AgentEnvironment = {
        id: 'env_1',
        owner_user_id: 'u1',
        name: 'Default Sandbox',
        provisioner_kind: 'k8s',
        status: 'ready',
        workspace_root: '/workspace/repo',
        idle_suspend_minutes: 30,
        last_activity_at: 100,
        last_heartbeat_at: 100,
        create_at: 1,
        update_at: 1,
        delete_at: 0,
    };

    beforeEach(() => {
        jest.restoreAllMocks();
        jest.mocked(loadIfNecessaryAndSwitchToChannelById).mockClear();
        jest.mocked(selectPostById).mockClear();
    });

    test('renders nothing and makes zero API calls when EnableAgentHarness is false', () => {
        const provSpy = jest.spyOn(Client4, 'listHarnessProviders').mockResolvedValue([]);
        const envSpy = jest.spyOn(Client4, 'getHarnessEnvironment').mockResolvedValue(env);

        const {container} = renderWithContext(
            <NewAgentThreadModal onExited={jest.fn()}/>,
            {
                entities: {
                    general: {
                        config: {EnableAgentHarness: 'false'},
                    },
                },
            },
        );

        expect(container).toBeEmptyDOMElement();
        expect(provSpy).not.toHaveBeenCalled();
        expect(envSpy).not.toHaveBeenCalled();
    });

    test('creates a new agent thread with selected provider, model, runtime mode, default workspace (cwd undefined), and initial prompt, then opens it', async () => {
        const createdThread: AgentThread = {
            id: 'th_created',
            owner_user_id: 'u1',
            environment_id: 'env_1',
            channel_id: 'ch_dm_agent',
            root_post_id: 'rp_created',
            bot_user_id: 'bot_1',
            title: 'Fix login bug',
            title_source: 'user',
            driver_kind: 'claude',
            provider_instance_id: 'prov_claude',
            model: 'claude-sonnet-4-5',
            runtime_mode: 'approval-required',
            cwd: '/workspace/repo',
            archived_at: 0,
            create_at: 100,
            update_at: 100,
            delete_at: 0,
        };

        jest.spyOn(Client4, 'listHarnessProviders').mockResolvedValue(providers);
        jest.spyOn(Client4, 'getHarnessEnvironment').mockResolvedValue(env);
        jest.spyOn(Client4, 'getAgents').mockResolvedValue([{
            id: 'bot_1',
            displayName: 'Bettermost Agent',
            username: 'agent',
            service_id: 'svc1',
            service_type: 'harness',
            is_default: true,
        }]);
        const createSpy = jest.spyOn(Client4, 'createHarnessThread').mockResolvedValue(createdThread);
        const onExited = jest.fn();

        renderWithContext(
            <NewAgentThreadModal onExited={onExited}/>,
            {
                entities: {
                    general: {
                        config: {EnableAgentHarness: 'true'},
                    },
                },
            },
        );

        await waitFor(() => {
            expect(screen.getByTestId('new-agent-thread-provider-select')).toHaveValue('prov_codex');
        });

        // Dead Agent selector is removed; Advanced options start collapsed
        expect(screen.queryByTestId('new-agent-thread-bot-select')).not.toBeInTheDocument();
        expect(screen.queryByTestId('new-agent-thread-advanced-panel')).not.toBeInTheDocument();

        // Enter initial prompt directly in the primary composer
        await userEvent.type(screen.getByTestId('new-agent-thread-prompt-input'), 'Investigate failing OAuth callback');

        // Switch provider to Claude, open Advanced options, verify Provider default model & Server default runtime mode
        await userEvent.selectOptions(screen.getByTestId('new-agent-thread-provider-select'), 'prov_claude');
        await userEvent.click(screen.getByTestId('new-agent-thread-advanced-toggle'));
        expect(screen.getByTestId('new-agent-thread-model-select')).toHaveValue('');
        expect(screen.getByTestId('new-agent-thread-runtime-mode-select')).toHaveValue('');

        // Working directory folder picker is removed so default workspace is always used
        expect(screen.queryByTestId('new-agent-thread-cwd-input')).not.toBeInTheDocument();

        // Override model, runtime mode, and title inside Advanced options
        await userEvent.selectOptions(screen.getByTestId('new-agent-thread-model-select'), 'claude-sonnet-4-5');
        await userEvent.selectOptions(screen.getByTestId('new-agent-thread-runtime-mode-select'), 'approval-required');
        await userEvent.type(screen.getByTestId('new-agent-thread-title-input'), 'Fix login bug');

        await userEvent.click(screen.getByTestId('new-agent-thread-submit-btn'));

        await waitFor(() => {
            expect(createSpy).toHaveBeenCalledWith({
                driver_kind: 'claude',
                provider_instance_id: 'prov_claude',
                model: 'claude-sonnet-4-5',
                runtime_mode: 'approval-required',
                cwd: undefined,
                title: 'Fix login bug',
                initial_prompt: 'Investigate failing OAuth callback',
            });
        });

        await waitFor(() => {
            expect(loadIfNecessaryAndSwitchToChannelById).toHaveBeenCalledWith('ch_dm_agent');
            expect(selectPostById).toHaveBeenCalledWith('rp_created');
            expect(onExited).toHaveBeenCalledTimes(1);
        });
    });

    test('displays an error alert if thread creation fails', async () => {
        jest.spyOn(Client4, 'listHarnessProviders').mockResolvedValue(providers);
        jest.spyOn(Client4, 'getHarnessEnvironment').mockResolvedValue(env);
        jest.spyOn(Client4, 'getAgents').mockResolvedValue([]);
        jest.spyOn(Client4, 'createHarnessThread').mockRejectedValue(new Error('Sandbox unavailable'));
        const onExited = jest.fn();

        renderWithContext(
            <NewAgentThreadModal onExited={onExited}/>,
            {
                entities: {
                    general: {
                        config: {EnableAgentHarness: 'true'},
                    },
                },
            },
        );

        await waitFor(() => {
            expect(screen.getByTestId('new-agent-thread-provider-select')).toHaveValue('prov_codex');
        });

        await userEvent.click(screen.getByTestId('new-agent-thread-submit-btn'));

        expect(await screen.findByTestId('new-agent-thread-error')).toHaveTextContent('Sandbox unavailable');
        expect(onExited).not.toHaveBeenCalled();
    });
});
