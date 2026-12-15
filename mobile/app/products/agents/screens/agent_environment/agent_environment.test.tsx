// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {act, waitFor} from '@testing-library/react-native';
import React from 'react';

import {
    archiveHarnessThread,
    createHarnessThread,
    deleteHarnessEnvironment,
    fetchHarnessEnvironment,
    fetchHarnessProviders,
    fetchHarnessSecretKeys,
    fetchHarnessThreads,
    probeHarnessProviders,
    recreateHarnessEnvironment,
    suspendHarnessEnvironment,
    syncHarnessSecrets,
    unarchiveHarnessThread,
    wakeHarnessEnvironment,
} from '@agents/actions/remote/harness';
import {goToAgentEnvironment} from '@agents/screens/navigation';
import harnessStore from '@agents/store/harness_store';
import {fireEvent, renderWithIntlAndTheme} from '@test/intl-test-helper';

import AgentEnvironmentScreen from './agent_environment';

import type {AgentEnvironment, AgentProviderInstance, AgentThread} from '@agents/types';

const SERVER_URL = 'https://test.mattermost.com';

jest.mock('@context/server', () => ({
    useServerUrl: () => SERVER_URL,
}));

jest.mock('@hooks/android_back_handler', () => jest.fn());

jest.mock('@screens/navigation', () => ({
    navigateBack: jest.fn(),
    navigateToScreen: jest.fn(),
}));

jest.mock('@actions/remote/thread', () => ({
    fetchAndSwitchToThread: jest.fn(),
}));

jest.mock('@agents/actions/remote/harness', () => ({
    fetchHarnessEnvironment: jest.fn(),
    fetchHarnessProviders: jest.fn(),
    fetchHarnessSecretKeys: jest.fn(),
    fetchHarnessThreads: jest.fn(),
    wakeHarnessEnvironment: jest.fn(),
    suspendHarnessEnvironment: jest.fn(),
    recreateHarnessEnvironment: jest.fn(),
    deleteHarnessEnvironment: jest.fn(),
    syncHarnessSecrets: jest.fn(),
    probeHarnessProviders: jest.fn(),
    createHarnessThread: jest.fn(),
    archiveHarnessThread: jest.fn(),
    unarchiveHarnessThread: jest.fn(),
}));

const sampleEnv: AgentEnvironment = {
    id: 'env1',
    owner_user_id: 'user1',
    name: 'Personal Sandbox',
    provisioner_kind: 'k8s',
    status: 'suspended',
    workspace_root: '/workspace',
    idle_suspend_minutes: 30,
    last_activity_at: 1700000000000,
    last_heartbeat_at: 1700000000000,
    create_at: 1700000000000,
    update_at: 1700000000000,
    delete_at: 0,
};

const sampleProvider: AgentProviderInstance = {
    id: 'prov1',
    environment_id: 'env1',
    driver_kind: 'codex',
    instance_key: 'default',
    display_name: 'Codex CLI',
    enabled: true,
    status: 'ready',
    version: '1.2.3',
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
    models: [
        {id: 'gpt-5-codex', display_name: 'GPT-5 Codex', is_default: true},
    ],
    update_at: 1700000000000,
};

const activeThread: AgentThread = {
    id: 'th-active',
    owner_user_id: 'user1',
    environment_id: 'env1',
    channel_id: 'dm1',
    root_post_id: 'post-active',
    bot_user_id: 'bot1',
    title: 'Active Harness Thread',
    title_source: 'user',
    driver_kind: 'codex',
    model: 'gpt-5-codex',
    archived_at: 0,
    create_at: 1000,
    update_at: 2000,
    delete_at: 0,
};

const archivedThread: AgentThread = {
    ...activeThread,
    id: 'th-archived',
    root_post_id: 'post-archived',
    title: 'Archived Harness Thread',
    archived_at: 3000,
};

describe('AgentEnvironmentScreen', () => {
    beforeEach(() => {
        jest.clearAllMocks();
        harnessStore.removeServer(SERVER_URL);

        jest.mocked(fetchHarnessEnvironment).mockImplementation(async () => {
            harnessStore.setEnvironment(SERVER_URL, sampleEnv);
            return {data: sampleEnv};
        });
        jest.mocked(fetchHarnessProviders).mockImplementation(async () => {
            const claudeProvider: AgentProviderInstance = {
                ...sampleProvider,
                id: 'prov2',
                driver_kind: 'claude',
                display_name: 'Claude Code',
                models: [{id: 'opus', display_name: 'Opus 5.5'}],
            };
            harnessStore.setProviders(SERVER_URL, [sampleProvider, claudeProvider]);
            return {data: [sampleProvider, claudeProvider]};
        });
        jest.mocked(fetchHarnessSecretKeys).mockImplementation(async () => {
            harnessStore.setSecretKeys(SERVER_URL, ['OPENAI_API_KEY']);
            return {data: ['OPENAI_API_KEY']};
        });
        jest.mocked(fetchHarnessThreads).mockImplementation(async (_url, archived) => {
            const list = archived ? [archivedThread] : [activeThread];
            harnessStore.setThreads(SERVER_URL, list);
            return {data: list};
        });
        jest.mocked(wakeHarnessEnvironment).mockResolvedValue({data: {...sampleEnv, status: 'ready'}});
        jest.mocked(suspendHarnessEnvironment).mockResolvedValue({data: {...sampleEnv, status: 'suspended'}});
        jest.mocked(recreateHarnessEnvironment).mockResolvedValue({data: {...sampleEnv, status: 'provisioning'}});
        jest.mocked(deleteHarnessEnvironment).mockResolvedValue({data: true});
        jest.mocked(syncHarnessSecrets).mockResolvedValue({data: ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY']});
        jest.mocked(probeHarnessProviders).mockResolvedValue({data: true});
        jest.mocked(createHarnessThread).mockResolvedValue({data: {...activeThread, id: 'th-new', title: 'New Task'}});
        jest.mocked(archiveHarnessThread).mockResolvedValue({data: {...activeThread, archived_at: 9999}});
        jest.mocked(unarchiveHarnessThread).mockResolvedValue({data: {...archivedThread, archived_at: 0}});
    });

    it('renders disabled message and skips fetching when EnableAgentHarness is false', () => {
        const {getByTestId} = renderWithIntlAndTheme(
            <AgentEnvironmentScreen isHarnessEnabled={false}/>,
        );

        expect(getByTestId('agent_environment.disabled')).toBeTruthy();
        expect(fetchHarnessEnvironment).not.toHaveBeenCalled();
    });

    it('renders status badge and supports Wake, Recreate, and Delete flows', async () => {
        const {getByTestId, getByText} = renderWithIntlAndTheme(
            <AgentEnvironmentScreen isHarnessEnabled={true}/>,
        );

        await waitFor(() => {
            expect(getByTestId('agent_environment.status_badge')).toBeTruthy();
        });
        expect(getByText('suspended')).toBeTruthy();

        await act(async () => {
            fireEvent.press(getByTestId('agent_environment.wake_button'));
        });
        expect(wakeHarnessEnvironment).toHaveBeenCalledWith(SERVER_URL);

        // Recreate requires confirmation
        fireEvent.press(getByTestId('agent_environment.recreate_button'));
        expect(getByTestId('agent_environment.confirm_box')).toBeTruthy();
        await act(async () => {
            fireEvent.press(getByTestId('agent_environment.confirm_yes'));
        });
        expect(recreateHarnessEnvironment).toHaveBeenCalledWith(SERVER_URL);

        // Delete requires confirmation
        fireEvent.press(getByTestId('agent_environment.delete_button'));
        await act(async () => {
            fireEvent.press(getByTestId('agent_environment.confirm_yes'));
        });
        expect(deleteHarnessEnvironment).toHaveBeenCalledWith(SERVER_URL);
    });

    it('manages write-only secrets and handles 501 external runner gracefully', async () => {
        const {getByTestId, getByText, queryByTestId} = renderWithIntlAndTheme(
            <AgentEnvironmentScreen isHarnessEnabled={true}/>,
        );

        await waitFor(() => {
            expect(getByTestId('agent_environment.tab.secrets')).toBeTruthy();
        });

        fireEvent.press(getByTestId('agent_environment.tab.secrets'));
        expect(getByText('OPENAI_API_KEY')).toBeTruthy();

        fireEvent.changeText(getByTestId('agent_environment.secrets.key_input'), 'ANTHROPIC_API_KEY');
        fireEvent.changeText(getByTestId('agent_environment.secrets.value_input'), 'sk-ant-123');
        await act(async () => {
            fireEvent.press(getByTestId('agent_environment.secrets.save_button'));
        });
        expect(syncHarnessSecrets).toHaveBeenCalledWith(SERVER_URL, {ANTHROPIC_API_KEY: 'sk-ant-123'}, []);

        // Remove key
        await act(async () => {
            fireEvent.press(getByTestId('agent_environment.secrets.delete.OPENAI_API_KEY'));
        });
        expect(syncHarnessSecrets).toHaveBeenCalledWith(SERVER_URL, {}, ['OPENAI_API_KEY']);

        // Simulate 501 external runner
        await act(async () => {
            harnessStore.setSecretsUnsupported(SERVER_URL);
        });
        expect(getByTestId('agent_environment.secrets.unsupported')).toBeTruthy();
        expect(queryByTestId('agent_environment.secrets.key_input')).toBeNull();
    });

    it('lists providers/models and triggers Re-probe', async () => {
        const {getByTestId, getByText} = renderWithIntlAndTheme(
            <AgentEnvironmentScreen isHarnessEnabled={true}/>,
        );

        await waitFor(() => {
            expect(getByTestId('agent_environment.tab.providers')).toBeTruthy();
        });

        fireEvent.press(getByTestId('agent_environment.tab.providers'));
        expect(getByText('Codex CLI')).toBeTruthy();
        expect(getByText('GPT-5 Codex')).toBeTruthy();

        await act(async () => {
            fireEvent.press(getByTestId('agent_environment.providers.probe_button'));
        });
        expect(probeHarnessProviders).toHaveBeenCalledWith(SERVER_URL);
    });

    it('renders Antigravity provider name and Installing… status for installing providers', async () => {
        const installingAntigravity: AgentProviderInstance = {
            ...sampleProvider,
            id: 'prov3',
            driver_kind: 'antigravity',
            display_name: '',
            status: 'installing',
            auth_status: 'unknown',
            models: [],
        };
        jest.mocked(fetchHarnessProviders).mockImplementation(async () => {
            harnessStore.setProviders(SERVER_URL, [sampleProvider, installingAntigravity]);
            return {data: [sampleProvider, installingAntigravity]};
        });

        const {getByTestId, getByText} = renderWithIntlAndTheme(
            <AgentEnvironmentScreen isHarnessEnabled={true}/>,
        );

        await waitFor(() => {
            expect(getByTestId('agent_environment.tab.providers')).toBeTruthy();
        });

        fireEvent.press(getByTestId('agent_environment.tab.providers'));
        expect(getByTestId('agent_environment.provider.antigravity')).toBeTruthy();
        expect(getByText('Antigravity')).toBeTruthy();
        expect(getByText('Installing…')).toBeTruthy();
    });

    it('renders provider usage limits grouped by model family and unavailable notices', async () => {
        const antigravityWithLimits: AgentProviderInstance = {
            ...sampleProvider,
            id: 'prov-agy',
            driver_kind: 'antigravity',
            display_name: 'Antigravity',
            usage_limits: {
                checked_at: '2026-12-15T10:00:00.000Z',
                windows: [
                    {
                        id: 'gemini-5h',
                        kind: 'session',
                        label: 'Session',
                        model_family: 'Gemini',
                        used_percent: 25,
                        remaining_percent: 75,
                        window_duration_mins: 300,
                    },
                    {
                        id: '3p-weekly',
                        kind: 'weekly',
                        label: 'Claude and GPT weekly',
                        model_family: 'Claude and GPT',
                        used_percent: 60,
                        remaining_percent: 40,
                        window_duration_mins: 10080,
                    },
                ],
            },
        };
        const opencodeUnsupported: AgentProviderInstance = {
            ...sampleProvider,
            id: 'prov-oc',
            driver_kind: 'opencode',
            display_name: 'OpenCode',
            usage_limits: {
                checked_at: '2026-12-15T10:00:00.000Z',
                windows: [],
                unavailable: {
                    reason: 'unsupported',
                    message: 'OpenCode does not report usage limits for this connection.',
                },
            },
        };
        jest.mocked(fetchHarnessProviders).mockImplementation(async () => {
            harnessStore.setProviders(SERVER_URL, [antigravityWithLimits, opencodeUnsupported]);
            return {data: [antigravityWithLimits, opencodeUnsupported]};
        });

        const {getByTestId, getByText} = renderWithIntlAndTheme(
            <AgentEnvironmentScreen isHarnessEnabled={true}/>,
        );

        await waitFor(() => {
            expect(getByTestId('agent_environment.tab.providers')).toBeTruthy();
        });

        fireEvent.press(getByTestId('agent_environment.tab.providers'));
        expect(getByTestId('agent_environment.provider.antigravity.usage_limits')).toBeTruthy();
        expect(getByText('Gemini')).toBeTruthy();
        expect(getByText('Claude and GPT')).toBeTruthy();
        expect(getByText('75% left')).toBeTruthy();
        expect(getByText('40% left')).toBeTruthy();
        expect(getByTestId('agent_environment.provider.opencode.usage_notice')).toBeTruthy();
        expect(getByText('OpenCode does not report usage limits for this connection.')).toBeTruthy();
    });

    it('lists active/archived threads, creates a new thread, and archives/restores', async () => {
        const {getByTestId, getByText, queryByText} = renderWithIntlAndTheme(
            <AgentEnvironmentScreen isHarnessEnabled={true}/>,
        );

        await waitFor(() => {
            expect(getByTestId('agent_environment.tab.threads')).toBeTruthy();
        });

        fireEvent.press(getByTestId('agent_environment.tab.threads'));
        expect(getByText('Active Harness Thread')).toBeTruthy();
        expect(queryByText('Archived Harness Thread')).toBeNull();

        // Create new thread
        fireEvent.press(getByTestId('agent_environment.threads.driver.claude'));
        fireEvent.changeText(getByTestId('agent_environment.threads.title_input'), 'Ship Stage 3');
        fireEvent.changeText(getByTestId('agent_environment.threads.prompt_input'), 'Verify mobile tests');
        await act(async () => {
            fireEvent.press(getByTestId('agent_environment.threads.create_button'));
        });
        expect(createHarnessThread).toHaveBeenCalledWith(SERVER_URL, {
            title: 'Ship Stage 3',
            driver_kind: 'claude',
            initial_prompt: 'Verify mobile tests',
        });

        // Archive active thread
        await act(async () => {
            fireEvent.press(getByTestId('agent_environment.thread.th-active.archive_toggle'));
        });
        expect(archiveHarnessThread).toHaveBeenCalledWith(SERVER_URL, 'th-active');

        // Switch to archived filter & restore
        fireEvent.press(getByTestId('agent_environment.threads.filter.archived'));
        expect(getByText('Archived Harness Thread')).toBeTruthy();
        await act(async () => {
            fireEvent.press(getByTestId('agent_environment.thread.th-archived.archive_toggle'));
        });
        expect(unarchiveHarnessThread).toHaveBeenCalledWith(SERVER_URL, 'th-archived');
    });

    it('opens directly on the Providers tab when navigated with tab=providers', async () => {
        goToAgentEnvironment({tab: 'providers'});

        const {getByText} = renderWithIntlAndTheme(
            <AgentEnvironmentScreen isHarnessEnabled={true}/>,
        );

        await waitFor(() => {
            expect(getByText('Codex CLI')).toBeTruthy();
        });
    });

    it('shows Connect a provider CTA on Threads tab when no providers are eligible', async () => {
        const unauthProvider: AgentProviderInstance = {
            ...sampleProvider,
            id: 'prov-unauth',
            auth_status: 'unauthenticated',
        };
        jest.mocked(fetchHarnessProviders).mockImplementation(async () => {
            harnessStore.setProviders(SERVER_URL, [unauthProvider]);
            return {data: [unauthProvider]};
        });

        const {getByTestId, queryByTestId, getByText} = renderWithIntlAndTheme(
            <AgentEnvironmentScreen isHarnessEnabled={true}/>,
        );

        await waitFor(() => {
            expect(getByTestId('agent_environment.tab.threads')).toBeTruthy();
        });

        fireEvent.press(getByTestId('agent_environment.tab.threads'));
        expect(getByTestId('agent_environment.threads.connect_provider_cta')).toBeTruthy();
        expect(queryByTestId('agent_environment.threads.driver.codex')).toBeNull();

        fireEvent.press(getByTestId('agent_environment.threads.connect_provider_button'));
        expect(getByText('Codex CLI')).toBeTruthy();
    });
});
