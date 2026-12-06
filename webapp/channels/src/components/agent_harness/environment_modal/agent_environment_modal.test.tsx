// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import React from 'react';

import type {AgentEnvironment, AgentProviderInstance, AgentThread} from '@mattermost/types/agent_harness';

import {Client4} from 'mattermost-redux/client';

import AgentEnvironmentModal from 'components/agent_harness/environment_modal/agent_environment_modal';
import AgentEnvironmentButton from 'components/agent_harness/header_button/agent_environment_button';

import {renderWithContext, screen, userEvent, waitFor} from 'tests/react_testing_utils';

describe('components/agent_harness/AgentEnvironmentModal & HeaderButton', () => {
    const sampleEnv: AgentEnvironment = {
        id: 'env_1',
        owner_user_id: 'u_1',
        name: 'My Sandbox',
        provisioner_kind: 'k8s',
        status: 'suspended',
        workspace_root: '/workspace',
        idle_suspend_minutes: 30,
        last_activity_at: 1700000000000,
        last_heartbeat_at: 1700000001000,
        create_at: 1700000000000,
        update_at: 1700000000000,
        delete_at: 0,
    };

    const sampleProviders: AgentProviderInstance[] = [
        {
            id: 'prov_1',
            environment_id: 'env_1',
            driver_kind: 'codex',
            instance_key: 'default',
            display_name: 'Codex',
            enabled: true,
            status: 'ready',
            version: '0.99.0',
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
            },
            models: [{id: 'gpt-5-codex', display_name: 'GPT-5 Codex', is_default: true}],
            update_at: 1700000000000,
        },
        {
            id: 'prov_2',
            environment_id: 'env_1',
            driver_kind: 'claude',
            instance_key: 'default',
            display_name: 'Claude',
            enabled: true,
            status: 'ready',
            version: '2.0.0',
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
            },
            models: [{id: 'claude-sonnet-4-5', display_name: 'Claude Sonnet 4.5', is_default: true}],
            update_at: 1700000000000,
        },
    ];

    const sampleThread: AgentThread = {
        id: 'th_1',
        owner_user_id: 'u_1',
        environment_id: 'env_1',
        channel_id: 'ch_1',
        root_post_id: 'rp_1',
        bot_user_id: 'bot_1',
        title: 'Refactor auth',
        title_source: 'user',
        driver_kind: 'codex',
        model: 'gpt-5-codex',
        runtime_mode: 'auto',
        archived_at: 0,
        create_at: 1,
        update_at: 10,
        delete_at: 0,
    };

    beforeEach(() => {
        jest.restoreAllMocks();
    });

    test('AgentEnvironmentButton renders only when EnableAgentHarness is true', () => {
        const {rerender} = renderWithContext(
            <AgentEnvironmentButton/>,
            {entities: {general: {config: {EnableAgentHarness: 'false'}}}},
        );
        expect(screen.queryByTestId('agent-environment-header-button')).not.toBeInTheDocument();

        rerender(<AgentEnvironmentButton/>);
        renderWithContext(
            <AgentEnvironmentButton/>,
            {entities: {general: {config: {EnableAgentHarness: 'true'}}}},
        );
        expect(screen.getByTestId('agent-environment-header-button')).toBeInTheDocument();
    });

    test('manages environment lifecycle, write-only secrets, and providers/models', async () => {
        jest.spyOn(Client4, 'getHarnessEnvironment').mockResolvedValue(sampleEnv);
        jest.spyOn(Client4, 'listHarnessProviders').mockResolvedValue(sampleProviders);
        jest.spyOn(Client4, 'listHarnessThreads').mockResolvedValue([sampleThread]);
        jest.spyOn(Client4, 'getAgents').mockResolvedValue([]);
        const syncSecretsSpy = jest.spyOn(Client4, 'syncHarnessEnvironmentSecrets').
            mockResolvedValueOnce({keys: ['OPENAI_API_KEY']}).
            mockResolvedValueOnce({keys: ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY']}).
            mockResolvedValueOnce({keys: ['ANTHROPIC_API_KEY']});
        const wakeSpy = jest.spyOn(Client4, 'wakeHarnessEnvironment').mockResolvedValue({...sampleEnv, status: 'waking'});
        const probeSpy = jest.spyOn(Client4, 'probeHarnessProviders').mockResolvedValue(undefined);
        const updateThreadSpy = jest.spyOn(Client4, 'updateHarnessThread').mockResolvedValue({
            ...sampleThread,
            driver_kind: 'claude',
            model: 'claude-sonnet-4-5',
        });

        renderWithContext(<AgentEnvironmentModal onExited={jest.fn()}/>);

        await waitFor(() => {
            expect(screen.getByTestId('agent-env-status-badge')).toHaveTextContent('suspended');
        });

        // Wake environment
        await userEvent.click(screen.getByTestId('agent-env-wake-btn'));
        await waitFor(() => {
            expect(wakeSpy).toHaveBeenCalledTimes(1);
            expect(screen.getByTestId('agent-env-status-badge')).toHaveTextContent('waking');
        });

        // Secrets tab: lists key names only, adds new secret, deletes existing secret
        await userEvent.click(screen.getByTestId('agent-env-tab-secrets'));
        expect(screen.getByTestId('agent-secret-row-OPENAI_API_KEY')).toBeInTheDocument();

        await userEvent.type(screen.getByTestId('agent-secret-key-input'), 'ANTHROPIC_API_KEY');
        await userEvent.type(screen.getByTestId('agent-secret-value-input'), 'sk-ant-super-secret');
        await userEvent.click(screen.getByTestId('agent-secret-save-btn'));

        await waitFor(() => {
            expect(syncSecretsSpy).toHaveBeenCalledWith({ANTHROPIC_API_KEY: 'sk-ant-super-secret'}, []);
            expect(screen.getByTestId('agent-secret-row-ANTHROPIC_API_KEY')).toBeInTheDocument();
        });

        // Secret value input is cleared and value is never displayed in DOM
        expect(screen.getByTestId('agent-secret-value-input')).toHaveValue('');
        expect(screen.queryByText('sk-ant-super-secret')).not.toBeInTheDocument();

        await userEvent.click(screen.getByTestId('agent-secret-delete-OPENAI_API_KEY'));
        await waitFor(() => {
            expect(syncSecretsSpy).toHaveBeenCalledWith({}, ['OPENAI_API_KEY']);
        });

        // Providers tab: displays providers, re-probes, and switches thread driver/model
        await userEvent.click(screen.getByTestId('agent-env-tab-providers'));
        expect(screen.getByTestId('agent-provider-codex')).toBeInTheDocument();
        expect(screen.getByTestId('agent-provider-claude')).toBeInTheDocument();

        await userEvent.click(screen.getByTestId('agent-providers-probe-btn'));
        await waitFor(() => {
            expect(probeSpy).toHaveBeenCalledTimes(1);
        });

        await userEvent.selectOptions(screen.getByTestId('agent-thread-driver-select'), 'claude');
        await userEvent.click(screen.getByTestId('agent-thread-apply-btn'));
        await waitFor(() => {
            expect(updateThreadSpy).toHaveBeenCalledWith('th_1', {
                driver_kind: 'claude',
                provider_instance_id: 'prov_2',
                model: 'claude-sonnet-4-5',
                runtime_mode: 'auto',
            });
        });
    });
});
