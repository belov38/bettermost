// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {within} from '@testing-library/react';
import React from 'react';

import type {AgentEnvironment, AgentProviderInstance} from '@mattermost/types/agent_harness';

import {Client4} from 'mattermost-redux/client';

import AgentEnvironmentModal from 'components/agent_harness/environment_modal/agent_environment_modal';

import {renderWithContext, screen, userEvent, waitFor} from 'tests/react_testing_utils';

describe('components/agent_harness/AgentEnvironmentModal (Agent Settings)', () => {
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
            auth_status: 'unauthenticated',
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

    beforeEach(() => {
        jest.restoreAllMocks();
    });

    test('opens on Providers tab by default, loads independently of workspace errors, and supports Workspace lifecycle & write-only secrets', async () => {
        jest.spyOn(Client4, 'getHarnessEnvironment').mockResolvedValue(sampleEnv);
        jest.spyOn(Client4, 'listHarnessProviders').mockResolvedValue(sampleProviders);
        const listThreadsSpy = jest.spyOn(Client4, 'listHarnessThreads').mockResolvedValue([]);
        jest.spyOn(Client4, 'getHarnessEnvironmentSecrets').mockResolvedValue({keys: ['OPENAI_API_KEY'], templates: [], shared_env_keys: []});
        const syncSecretsSpy = jest.spyOn(Client4, 'syncHarnessEnvironmentSecrets').
            mockResolvedValueOnce({keys: ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY']}).
            mockResolvedValueOnce({keys: ['ANTHROPIC_API_KEY']});
        const wakeSpy = jest.spyOn(Client4, 'wakeHarnessEnvironment').mockResolvedValue({...sampleEnv, status: 'waking'});

        renderWithContext(<AgentEnvironmentModal onExited={jest.fn()}/>);

        // Opens on Providers tab with both providers visible; never fetches threads
        await waitFor(() => {
            expect(screen.getByTestId('agent-provider-codex')).toBeInTheDocument();
            expect(screen.getByTestId('agent-provider-claude')).toBeInTheDocument();
        });
        expect(listThreadsSpy).not.toHaveBeenCalled();
        expect(screen.getByTestId('agent-provider-badge-codex')).toHaveTextContent('Not signed in');
        expect(screen.getByTestId('agent-provider-badge-claude')).toHaveTextContent('Connected');

        expect(screen.getByTestId('agent-env-tab-providers')).toHaveTextContent('AI accounts');
        expect(screen.getByTestId('agent-services-help')).toHaveTextContent('Business services');
        expect(screen.getByTestId('agent-services-help')).toHaveTextContent('administrator');

        // Old workspaces still allow terminal setup, kept behind a disclosure for administrators.
        await userEvent.click(screen.getByTestId('agent-provider-action-codex'));
        expect(screen.getByTestId('agent-provider-panel-codex')).toBeInTheDocument();
        expect(screen.getByTestId('agent-provider-panel-codex')).not.toHaveTextContent('codex login --device-auth');
        await userEvent.click(screen.getByRole('button', {name: 'Instructions for administrators'}));
        expect(screen.getByTestId('agent-provider-panel-codex')).toHaveTextContent('codex login --device-auth');

        // Switch to Workspace tab
        await userEvent.click(screen.getByTestId('agent-env-tab-workspace'));
        await waitFor(() => {
            expect(screen.getByTestId('agent-env-status-badge')).toHaveTextContent('Suspended');
        });

        expect(screen.getByRole('tabpanel')).not.toHaveTextContent('/workspace');
        await userEvent.click(screen.getByTestId('agent-workspace-technical-toggle'));
        expect(screen.getByRole('tabpanel')).toHaveTextContent('/workspace');

        // Wake workspace
        await userEvent.click(screen.getByTestId('agent-env-wake-btn'));
        await waitFor(() => {
            expect(wakeSpy).toHaveBeenCalledTimes(1);
            expect(screen.getByTestId('agent-env-status-badge')).toHaveTextContent('Waking…');
        });

        // Expand Workspace secrets disclosure: write-only add & delete
        await userEvent.click(screen.getByTestId('agent-workspace-secrets-toggle'));
        expect(screen.getByTestId('agent-secret-row-OPENAI_API_KEY')).toBeInTheDocument();

        await userEvent.type(screen.getByTestId('agent-secret-key-input'), 'ANTHROPIC_API_KEY');
        await userEvent.type(screen.getByTestId('agent-secret-value-input'), 'sk-ant-super-secret');
        await userEvent.click(screen.getByTestId('agent-secret-save-btn'));

        await waitFor(() => {
            expect(syncSecretsSpy).toHaveBeenCalledWith({ANTHROPIC_API_KEY: 'sk-ant-super-secret'}, []);
            expect(screen.getByTestId('agent-secret-row-ANTHROPIC_API_KEY')).toBeInTheDocument();
        });
        expect(screen.getByTestId('agent-secret-value-input')).toHaveValue('');
        expect(screen.queryByText('sk-ant-super-secret')).not.toBeInTheDocument();

        await userEvent.click(screen.getByTestId('agent-secret-delete-OPENAI_API_KEY'));
        expect(syncSecretsSpy).not.toHaveBeenCalledWith({}, ['OPENAI_API_KEY']);
        const dialog = await screen.findByRole('dialog', {name: 'Remove OPENAI_API_KEY?'});
        await userEvent.click(within(dialog).getByRole('button', {name: 'Remove'}));
        await waitFor(() => {
            expect(syncSecretsSpy).toHaveBeenCalledWith({}, ['OPENAI_API_KEY']);
        });
    });

    test('guides someone without an interactive sign-in method and does not present a terminal command as a normal login', async () => {
        jest.spyOn(Client4, 'getHarnessEnvironment').mockResolvedValue({...sampleEnv, provisioner_kind: 'external', status: 'ready'});
        jest.spyOn(Client4, 'listHarnessProviders').mockResolvedValue([sampleProviders[0]]);
        jest.spyOn(Client4, 'syncHarnessEnvironmentSecrets').mockResolvedValue({keys: []});
        renderWithContext(<AgentEnvironmentModal onExited={jest.fn()}/>);
        const action = await screen.findByTestId('agent-provider-action-codex');
        expect(action).toHaveTextContent('How to connect');
        await userEvent.click(action);
        const panel = screen.getByTestId('agent-provider-panel-codex');
        expect(panel).toHaveTextContent('administrator');
        expect(panel).not.toHaveTextContent('codex login');
        expect(screen.queryByTestId('agent-provider-key-input-codex')).not.toBeInTheDocument();
        expect(screen.getByText(/Connect one AI account/)).toBeVisible();
    });

    test('renders Providers inventory even when workspace fetch fails and handles missing deep-linked provider', async () => {
        jest.spyOn(Client4, 'getHarnessEnvironment').mockRejectedValue(new Error('Workspace unavailable'));
        jest.spyOn(Client4, 'getHarnessEnvironmentSecrets').mockRejectedValue({status_code: 501});
        jest.spyOn(Client4, 'listHarnessProviders').mockResolvedValue(sampleProviders);

        renderWithContext(
            <AgentEnvironmentModal
                onExited={jest.fn()}
                initialTab='providers'
                focusProviderId='prov_deleted'
                intent='connect'
            />,
        );

        await waitFor(() => {
            expect(screen.getByTestId('agent-provider-missing-notice')).toHaveTextContent(
                'This provider is no longer in your workspace.',
            );
        });
        expect(screen.getByTestId('agent-provider-claude')).toBeInTheDocument();
    });

    test('surfaces secret-list failures, shows PVC loss on k8s Recreate, and supports Arrow-key tab navigation', async () => {
        jest.spyOn(Client4, 'getHarnessEnvironment').mockResolvedValue(sampleEnv);
        jest.spyOn(Client4, 'listHarnessProviders').mockResolvedValue(sampleProviders);
        jest.spyOn(Client4, 'getHarnessEnvironmentSecrets').mockRejectedValue(new Error('Secrets store timeout'));

        renderWithContext(<AgentEnvironmentModal onExited={jest.fn()}/>);

        const providersTab = await screen.findByTestId('agent-env-tab-providers');
        const workspaceTab = screen.getByTestId('agent-env-tab-workspace');
        providersTab.focus();
        await userEvent.keyboard('{ArrowRight}');
        expect(document.activeElement).toBe(workspaceTab);
        expect(workspaceTab).toHaveAttribute('aria-selected', 'true');

        // Failed secrets fetch shows error + Retry rather than "No workspace secrets configured yet."
        await userEvent.click(screen.getByTestId('agent-workspace-secrets-toggle'));
        await waitFor(() => {
            expect(screen.getByTestId('agent-secrets-error')).toHaveTextContent('Secrets store timeout');
        });

        // Recreate confirmation names PVC & secrets destruction on k8s
        await userEvent.click(screen.getByTestId('agent-workspace-technical-toggle'));
        await userEvent.click(screen.getByTestId('agent-env-recreate-btn'));
        expect(screen.getByTestId('agent-env-confirm-box')).toHaveTextContent('persistent volume claim (PVC)');
    });

    test('renders Antigravity provider with icon and Installing status badge when status is installing', async () => {
        const antigravityProvider: AgentProviderInstance = {
            id: 'prov_agy',
            environment_id: 'env_1',
            driver_kind: 'antigravity',
            instance_key: 'default',
            display_name: '',
            enabled: true,
            status: 'installing',
            auth_status: 'unknown',
            capabilities: {
                supports_steer: true,
                supports_interrupt: true,
                supports_plan_mode: false,
                supports_approvals: true,
                supports_user_input: false,
                supports_reasoning: true,
                supports_resume: true,
                supports_attachments: false,
                auth_methods: ['browser_callback', 'upstream_api_key', 'sign_out'],
            },
            models: [],
            update_at: 1700000000000,
        };
        jest.spyOn(Client4, 'getHarnessEnvironment').mockResolvedValue({...sampleEnv, status: 'ready'});
        jest.spyOn(Client4, 'listHarnessProviders').mockResolvedValue([...sampleProviders, antigravityProvider]);
        jest.spyOn(Client4, 'getHarnessEnvironmentSecrets').mockResolvedValue({keys: [], templates: [], shared_env_keys: []});

        renderWithContext(<AgentEnvironmentModal onExited={jest.fn()}/>);

        await waitFor(() => {
            expect(screen.getByTestId('agent-provider-antigravity')).toBeInTheDocument();
        });
        const card = screen.getByTestId('agent-provider-antigravity');
        expect(card).toHaveTextContent('Antigravity');
        expect(card.querySelector('[data-provider-icon="antigravity"]')).toBeInTheDocument();
        expect(screen.getByTestId('agent-provider-badge-antigravity')).toHaveTextContent('Installing…');
        expect(screen.getByTestId('agent-provider-badge-antigravity')).not.toHaveTextContent('Error');
    });

    test('renders provider usage limits in collapsed summary and expanded details panel', async () => {
        const claudeWithLimits: AgentProviderInstance = {
            ...sampleProviders[1],
            usage_limits: {
                checked_at: '2026-12-15T10:00:00.000Z',
                windows: [
                    {
                        id: 'five_hour',
                        kind: 'session',
                        label: 'Session',
                        used_percent: 30,
                        remaining_percent: 70,
                        window_duration_mins: 300,
                    },
                ],
            },
        };
        jest.spyOn(Client4, 'getHarnessEnvironment').mockResolvedValue({...sampleEnv, status: 'ready'});
        jest.spyOn(Client4, 'listHarnessProviders').mockResolvedValue([claudeWithLimits]);
        jest.spyOn(Client4, 'getHarnessEnvironmentSecrets').mockResolvedValue({keys: [], templates: [], shared_env_keys: []});

        renderWithContext(<AgentEnvironmentModal onExited={jest.fn()}/>);

        await waitFor(() => {
            expect(screen.getByTestId('agent-provider-usage-summary-claude')).toBeInTheDocument();
        });
        expect(screen.getByTestId('agent-provider-usage-summary-claude')).toHaveTextContent('Session');
        expect(screen.getByTestId('agent-provider-usage-summary-claude')).toHaveTextContent('70% left');

        await userEvent.click(screen.getByTestId('agent-provider-action-claude'));
        expect(screen.getByTestId('agent-provider-usage-details-claude')).toBeInTheDocument();
        expect(screen.getByTestId('agent-provider-usage-details-claude')).toHaveTextContent('Usage limits');
        expect(screen.getByTestId('agent-provider-usage-details-claude')).toHaveTextContent('70% left');
    });
    test('shows admin secret templates as Integrations, saves them in one request, and keeps them out of the custom list', async () => {
        jest.spyOn(Client4, 'getHarnessEnvironment').mockResolvedValue({...sampleEnv, status: 'ready'});
        jest.spyOn(Client4, 'listHarnessProviders').mockResolvedValue(sampleProviders);
        jest.spyOn(Client4, 'getHarnessEnvironmentSecrets').mockResolvedValue({
            keys: ['TOOL_SERVER_A_USER', 'MY_TOKEN'],
            templates: [
                {group: 'Server A', key: 'TOOL_SERVER_A_USER', label: 'Login', required: true, sensitive: false},
                {group: 'Server A', key: 'TOOL_SERVER_A_PASSWORD', label: 'Password', description: 'Your Server A password', required: true, sensitive: true},
                {group: 'Server A', key: 'TOOL_SERVER_A_PIN', label: 'PIN', pattern: '[0-9]{4}', required: false, sensitive: true},
            ],
            shared_env_keys: ['TOOL_SERVER_A_URL'],
        });
        const syncSpy = jest.spyOn(Client4, 'syncHarnessEnvironmentSecrets').
            mockResolvedValueOnce({keys: ['MY_TOKEN', 'TOOL_SERVER_A_PASSWORD', 'TOOL_SERVER_A_PIN', 'TOOL_SERVER_A_USER']});

        renderWithContext(
            <AgentEnvironmentModal
                onExited={jest.fn()}
                initialTab='workspace'
            />,
        );

        await screen.findByTestId('agent-secret-templates');
        expect(screen.getByText('Server A')).toBeInTheDocument();
        expect(screen.getByTestId('agent-secret-template-status-TOOL_SERVER_A_USER')).toHaveTextContent('Saved');
        expect(screen.getByTestId('agent-secret-template-status-TOOL_SERVER_A_PASSWORD')).toHaveTextContent('Not set');
        expect(screen.getByTestId('agent-secret-templates')).toHaveTextContent('1 required value is missing');
        expect(screen.getByLabelText(/Password/, {selector: 'input'})).toHaveAttribute('type', 'password');
        expect(screen.getByLabelText(/Login/, {selector: 'input'})).toHaveAttribute('type', 'text');
        expect(screen.getByLabelText(/Password/, {selector: 'input'})).toHaveAccessibleDescription('Your Server A password');

        // Pattern is checked before anything is sent.
        await userEvent.type(screen.getByTestId('agent-secret-template-input-TOOL_SERVER_A_PIN'), '12345');
        await userEvent.click(screen.getByTestId('agent-secret-templates-save'));
        expect(await screen.findByText('This value is not in the expected format.')).toBeInTheDocument();
        expect(syncSpy).not.toHaveBeenCalled();

        await userEvent.clear(screen.getByTestId('agent-secret-template-input-TOOL_SERVER_A_PIN'));
        await userEvent.type(screen.getByTestId('agent-secret-template-input-TOOL_SERVER_A_PIN'), '1234');
        await userEvent.type(screen.getByTestId('agent-secret-template-input-TOOL_SERVER_A_PASSWORD'), 'hunter2-secret');
        await userEvent.click(screen.getByTestId('agent-secret-templates-save'));

        await waitFor(() => {
            expect(syncSpy).toHaveBeenCalledWith({TOOL_SERVER_A_PIN: '1234', TOOL_SERVER_A_PASSWORD: 'hunter2-secret'}, []);
            expect(screen.getByTestId('agent-secret-template-status-TOOL_SERVER_A_PASSWORD')).toHaveTextContent('Saved');
        });
        expect(screen.getByTestId('agent-secret-template-input-TOOL_SERVER_A_PASSWORD')).toHaveValue('');
        expect(screen.getByTestId('agent-secret-templates')).not.toHaveTextContent('required value');

        // Templated keys stay out of the free-form list, and shared keys cannot be set there.
        await userEvent.click(screen.getByTestId('agent-workspace-secrets-toggle'));
        expect(screen.getByTestId('agent-secret-row-MY_TOKEN')).toBeInTheDocument();
        expect(screen.queryByTestId('agent-secret-row-TOOL_SERVER_A_USER')).not.toBeInTheDocument();
        await userEvent.type(screen.getByTestId('agent-secret-key-input'), 'TOOL_SERVER_A_URL');
        await userEvent.type(screen.getByTestId('agent-secret-value-input'), 'x');
        await userEvent.click(screen.getByTestId('agent-secret-save-btn'));
        expect(await screen.findByText(/manages TOOL_SERVER_A_URL for every workspace/)).toBeInTheDocument();
        expect(syncSpy).toHaveBeenCalledTimes(1);
    });
});
