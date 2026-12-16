// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {act, waitFor} from '@testing-library/react-native';
import React from 'react';
import {Alert} from 'react-native';

import {
    deleteHarnessEnvironment,
    fetchHarnessEnvironment,
    fetchHarnessProviders,
    fetchHarnessSecretKeys,
    isSecureSecretTransport,
    probeHarnessProviders,
    recreateHarnessEnvironment,
    suspendHarnessEnvironment,
    syncHarnessSecrets,
    wakeHarnessEnvironment,
} from '@agents/actions/remote/harness';
import AgentScreens from '@agents/constants/screens';
import {goToAgentEnvironment} from '@agents/screens/navigation';
import harnessStore from '@agents/store/harness_store';
import {navigateToScreen} from '@screens/navigation';
import {fireEvent, renderWithIntlAndTheme} from '@test/intl-test-helper';

import AgentEnvironmentScreen from './agent_environment';

import type {AgentEnvironment, AgentProviderInstance} from '@agents/types';

const SERVER_URL = 'https://test.mattermost.com';

jest.mock('@context/server', () => ({
    useServerUrl: () => SERVER_URL,
}));

jest.mock('@hooks/android_back_handler', () => jest.fn());

jest.mock('@screens/navigation', () => ({
    navigateBack: jest.fn(),
    navigateToScreen: jest.fn(),
}));

jest.mock('@agents/actions/remote/harness', () => ({
    fetchHarnessEnvironment: jest.fn(),
    fetchHarnessProviders: jest.fn(),
    fetchHarnessSecretKeys: jest.fn(),
    wakeHarnessEnvironment: jest.fn(),
    suspendHarnessEnvironment: jest.fn(),
    recreateHarnessEnvironment: jest.fn(),
    deleteHarnessEnvironment: jest.fn(),
    syncHarnessSecrets: jest.fn(),
    probeHarnessProviders: jest.fn(),
    isSecureSecretTransport: jest.fn(() => true),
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
        jest.mocked(wakeHarnessEnvironment).mockResolvedValue({data: {...sampleEnv, status: 'ready'}});
        jest.mocked(suspendHarnessEnvironment).mockResolvedValue({data: {...sampleEnv, status: 'suspended'}});
        jest.mocked(recreateHarnessEnvironment).mockResolvedValue({data: {...sampleEnv, status: 'provisioning'}});
        jest.mocked(deleteHarnessEnvironment).mockResolvedValue({data: true});
        jest.mocked(syncHarnessSecrets).mockResolvedValue({data: ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY']});
        jest.mocked(probeHarnessProviders).mockResolvedValue({data: true});
    });

    it('renders disabled message and skips fetching when EnableAgentHarness is false', () => {
        const {getByTestId} = renderWithIntlAndTheme(
            <AgentEnvironmentScreen isHarnessEnabled={false}/>,
        );

        expect(getByTestId('agent_environment.disabled')).toBeTruthy();
        expect(fetchHarnessEnvironment).not.toHaveBeenCalled();
    });

    it.each([
        ['Personal Workspace', 'Личная рабочая среда'],
        ['Personal Sandbox', 'Personal Sandbox'],
    ])('should translate only the server default for workspace %s', async (name, displayedName) => {
        const environment: AgentEnvironment = {...sampleEnv, name, provisioner_kind: 'external', workspace_root: '/my-project'};
        jest.mocked(fetchHarnessEnvironment).mockImplementation(async () => {
            harnessStore.setEnvironment(SERVER_URL, environment);
            return {data: environment};
        });
        const {findByTestId, getByText} = renderWithIntlAndTheme(
            <AgentEnvironmentScreen isHarnessEnabled={true}/>,
            {locale: 'ru'},
        );

        fireEvent.press(await findByTestId('agent_environment.tab.environment'));
        await findByTestId('agent_environment.status_badge');
        expect(getByText(displayedName)).toBeTruthy();
        expect(getByText('Внешняя · /my-project')).toBeTruthy();
        expect(getByText('Приостановлена')).toBeTruthy();
    });

    it('renders status badge and supports Wake, Recreate, and Delete flows', async () => {
        const {getByTestId, getByText} = renderWithIntlAndTheme(
            <AgentEnvironmentScreen isHarnessEnabled={true}/>,
        );

        await waitFor(() => {
            expect(getByTestId('agent_environment.tab.environment')).toBeTruthy();
        });
        fireEvent.press(getByTestId('agent_environment.tab.environment'));
        await waitFor(() => {
            expect(getByTestId('agent_environment.status_badge')).toBeTruthy();
        });
        expect(getByText('Paused')).toBeTruthy();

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
        await waitFor(() => expect(getByText('OPENAI_API_KEY')).toBeTruthy());

        fireEvent.changeText(getByTestId('agent_environment.secrets.key_input'), 'ANTHROPIC_API_KEY');
        fireEvent.changeText(getByTestId('agent_environment.secrets.value_input'), 'sk-ant-123');
        await act(async () => {
            fireEvent.press(getByTestId('agent_environment.secrets.save_button'));
        });
        expect(syncHarnessSecrets).toHaveBeenCalledWith(SERVER_URL, {ANTHROPIC_API_KEY: 'sk-ant-123'}, []);

        const confirm = jest.spyOn(Alert, 'alert').mockImplementation(() => undefined);
        fireEvent.press(getByTestId('agent_environment.secrets.delete.OPENAI_API_KEY'));
        expect(syncHarnessSecrets).toHaveBeenCalledTimes(1);
        await act(async () => {
            confirm.mock.calls[0][2]?.[1]?.onPress?.();
        });
        confirm.mockRestore();
        expect(syncHarnessSecrets).toHaveBeenCalledWith(SERVER_URL, {}, ['OPENAI_API_KEY']);

        // Simulate 501 external runner
        await act(async () => {
            harnessStore.setSecretsUnsupported(SERVER_URL);
        });
        expect(getByTestId('agent_environment.secrets.unsupported')).toBeTruthy();
        expect(queryByTestId('agent_environment.secrets.key_input')).toBeNull();
    });

    it('hides access key inputs on servers that cannot receive secrets securely', async () => {
        jest.mocked(isSecureSecretTransport).mockReturnValue(false);
        const {findByTestId, queryByTestId} = renderWithIntlAndTheme(
            <AgentEnvironmentScreen isHarnessEnabled={true}/>,
        );
        fireEvent.press(await findByTestId('agent_environment.tab.secrets'));
        expect(await findByTestId('agent_environment.secrets.insecure')).toBeVisible();
        expect(queryByTestId('agent_environment.secrets.value_input')).toBeNull();
        expect(fetchHarnessSecretKeys).not.toHaveBeenCalled();
        jest.mocked(isSecureSecretTransport).mockReturnValue(true);
    });

    it('should tell Russian users when checking accounts requires an online workspace', async () => {
        jest.mocked(probeHarnessProviders).mockResolvedValue({
            error: 'Runner not connected',
            errorId: 'api.agent_harness.runner_not_connected.app_error',
        });
        const {findByTestId, findByText} = renderWithIntlAndTheme(
            <AgentEnvironmentScreen isHarnessEnabled={true}/>,
            {locale: 'ru'},
        );

        fireEvent.press(await findByTestId('agent_environment.providers.probe_button'));
        expect(await findByText('Рабочая среда агента не в сети. Подключите её и повторите попытку.')).toBeTruthy();
    });

    it('lists providers/models and triggers Re-probe', async () => {
        const {getByTestId, getByText} = renderWithIntlAndTheme(
            <AgentEnvironmentScreen isHarnessEnabled={true}/>,
        );

        await waitFor(() => {
            expect(getByTestId('agent_environment.tab.providers')).toBeTruthy();
        });

        expect(getByText('Codex CLI')).toBeTruthy();
        fireEvent.press(getByTestId('agent_environment.account.prov1'));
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

        fireEvent.press(getByTestId('agent_environment.account.prov-agy'));
        fireEvent.press(getByTestId('agent_environment.account.prov-oc'));
        expect(getByTestId('agent_environment.provider.antigravity.usage_limits')).toBeTruthy();
        expect(getByText('Gemini')).toBeTruthy();
        expect(getByText('Claude and GPT')).toBeTruthy();
        expect(getByText('75% left')).toBeTruthy();
        expect(getByText('40% left')).toBeTruthy();
        expect(getByTestId('agent_environment.provider.opencode.usage_notice')).toBeTruthy();
        expect(getByText('OpenCode does not report usage limits for this connection.')).toBeTruthy();
    });

    it('opens accounts first and links to the shared inbox and schedules without provisioning or reading keys', async () => {
        const {findByTestId, getByTestId, queryByTestId, getByText} = renderWithIntlAndTheme(
            <AgentEnvironmentScreen isHarnessEnabled={true}/>,
        );
        await findByTestId('agent_environment.tab.providers');
        expect(fetchHarnessEnvironment).not.toHaveBeenCalled();
        expect(fetchHarnessSecretKeys).not.toHaveBeenCalled();
        expect(getByText('AI accounts')).toBeOnTheScreen();
        expect(getByText('Work apps')).toBeOnTheScreen();
        expect(queryByTestId('agent_environment.threads.prompt_input')).toBeNull();
        fireEvent.press(getByTestId('agent_environment.tab.threads'));
        expect(navigateToScreen).toHaveBeenCalledWith(AgentScreens.AGENT_THREADS_LIST, undefined);
        fireEvent.press(getByTestId('agent_environment.tab.schedules'));
        expect(navigateToScreen).toHaveBeenCalledWith(AgentScreens.AGENT_SCHEDULES);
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

    it('explains where to sign in without suggesting the app has connected any work tools', async () => {
        const unauthProvider: AgentProviderInstance = {
            ...sampleProvider,
            id: 'prov-unauth',
            auth_status: 'unauthenticated',
        };
        jest.mocked(fetchHarnessProviders).mockImplementation(async () => {
            harnessStore.setProviders(SERVER_URL, [unauthProvider]);
            return {data: [unauthProvider]};
        });

        const {findByText, getByText, queryByText} = renderWithIntlAndTheme(
            <AgentEnvironmentScreen isHarnessEnabled={true}/>,
        );
        expect(await findByText('Sign in required')).toBeOnTheScreen();
        expect(getByText(/on the web or desktop/)).toBeOnTheScreen();
        expect(queryByText('unauthenticated')).toBeNull();
    });
});
