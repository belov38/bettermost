// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {act, fireEvent, screen, waitFor} from '@testing-library/react';
import React from 'react';

import type {AgentProviderAuthAttempt, AgentProviderInstance} from '@mattermost/types/agent_harness';

import {Client4} from 'mattermost-redux/client';

import ru from 'i18n/ru.json';
import {renderWithContext} from 'tests/react_testing_utils';

import ProviderAuthPanel from './provider_auth_panel';

jest.unmock('react-intl');

function makeProvider(overrides: Partial<AgentProviderInstance> = {}): AgentProviderInstance {
    return {
        id: 'prov_codex',
        environment_id: 'env1',
        driver_kind: 'codex',
        instance_key: 'default',
        display_name: 'Codex',
        enabled: true,
        status: 'ready',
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
            auth_methods: ['device_code', 'browser_callback', 'api_key'],
            auth_source: 'none',
        },
        models: [],
        update_at: 1000,
        ...overrides,
    };
}

describe('ProviderAuthPanel', () => {
    beforeEach(() => {
        jest.useFakeTimers();
        jest.spyOn(Client4, 'getActiveHarnessProviderAuth').mockResolvedValue(null);
    });

    afterEach(() => {
        jest.useRealTimers();
        jest.restoreAllMocks();
    });

    test.each([false, true])('localizes Antigravity key labels with advertised upstreams: %s', (advertised) => {
        const provider = makeProvider({driver_kind: 'antigravity'});
        provider.capabilities = {
            ...provider.capabilities!,
            auth_methods: ['upstream_api_key'],
            auth_upstreams: advertised ? [
                {id: 'gemini', display_name: 'Gemini API key'},
                {id: 'vertex', display_name: 'Vertex AI API key'},
                {id: 'custom', display_name: 'Local service'},
            ] : undefined,
        };
        renderWithContext(
            <ProviderAuthPanel
                provider={provider}
                displayName='Antigravity'
                isConnected={false}
                runnerOnline={true}
                setupCommand=''
                probing={false}
                copiedKey={null}
                isHttps={true}
                onCopyText={jest.fn()}
                onProbeProviders={jest.fn()}
                onRefreshProviders={jest.fn()}
                onAnnounce={jest.fn()}
            />,
            {},
            {locale: 'ru', intlMessages: ru},
        );

        const select = screen.getByTestId('agent-provider-antigravity-upstream-select');
        expect(select).toHaveTextContent('Ключ API для Gemini');
        if (advertised) {
            expect(select).toHaveTextContent('Local service');
        }
        fireEvent.change(select, {target: {value: 'vertex'}});
        expect(screen.getByTestId('agent-provider-antigravity-key-input')).toHaveAccessibleName('Ключ API для Vertex AI');
    });

    test('gates interactive credential collection over plain HTTP (P1-6)', () => {
        renderWithContext(
            <ProviderAuthPanel
                provider={makeProvider()}
                displayName='Codex'
                isConnected={false}
                runnerOnline={true}
                setupCommand='codex login --device-auth'
                probing={false}
                copiedKey={null}
                isHttps={false}
                onCopyText={jest.fn()}
                onProbeProviders={jest.fn()}
                onRefreshProviders={jest.fn()}
                onAnnounce={jest.fn()}
            />,
        );

        expect(screen.getByTestId('agent-provider-https-gate-codex')).toBeInTheDocument();
        expect(screen.queryByTestId('agent-provider-codex-device-start')).not.toBeInTheDocument();
        expect(screen.queryByText('codex login --device-auth')).not.toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', {name: 'Instructions for administrators'}));
        expect(screen.getByText('codex login --device-auth')).toBeVisible();
    });

    test('runs Codex device_code sign-in, supports cancel, and preserves signing-in badge on collapse (P2-5)', async () => {
        const started: AgentProviderAuthAttempt = {
            attempt_id: 'auth_dev_1',
            provider_instance_id: 'prov_codex',
            driver_kind: 'codex',
            instance_key: 'default',
            method: 'device_code',
            state: 'awaiting_device_code',
            verification_uri: 'https://auth.openai.com/codex/device',
            user_code: 'NJ3D-5WV0P',
            expires_at: Date.now() + 600_000,
            updated_at: Date.now(),
        };
        const canceled: AgentProviderAuthAttempt = {
            ...started,
            state: 'canceled',
            verification_uri: undefined,
            user_code: undefined,
        };

        const startSpy = jest.spyOn(Client4, 'startHarnessProviderAuth').mockResolvedValue(started);
        const cancelSpy = jest.spyOn(Client4, 'cancelHarnessProviderAuthAttempt').mockResolvedValue(canceled);
        jest.spyOn(Client4, 'getHarnessProviderAuthAttempt').mockResolvedValue(started);
        const onSigningInChange = jest.fn();

        const {unmount} = renderWithContext(
            <ProviderAuthPanel
                provider={makeProvider()}
                displayName='Codex'
                isConnected={false}
                runnerOnline={true}
                setupCommand='codex login --device-auth'
                probing={false}
                copiedKey={null}
                isHttps={true}
                onCopyText={jest.fn()}
                onProbeProviders={jest.fn()}
                onRefreshProviders={jest.fn()}
                onAnnounce={jest.fn()}
                onSigningInChange={onSigningInChange}
            />,
        );

        await act(async () => {
            fireEvent.click(screen.getByTestId('agent-provider-codex-device-start'));
        });

        expect(startSpy).toHaveBeenCalledWith('prov_codex', {method: 'device_code'});
        expect(screen.getByTestId('agent-provider-device-code')).toHaveTextContent('NJ3D-5WV0P');
        expect(onSigningInChange).toHaveBeenLastCalledWith('prov_codex', true);

        // Collapsing (unmounting) MUST NOT clear the parent signing-in badge while attempt is active
        onSigningInChange.mockClear();
        unmount();
        expect(onSigningInChange).not.toHaveBeenCalledWith('prov_codex', false);

        // Re-render and explicitly cancel -> clears badge
        renderWithContext(
            <ProviderAuthPanel
                provider={makeProvider()}
                displayName='Codex'
                isConnected={false}
                runnerOnline={true}
                setupCommand='codex login --device-auth'
                probing={false}
                copiedKey={null}
                isHttps={true}
                onCopyText={jest.fn()}
                onProbeProviders={jest.fn()}
                onRefreshProviders={jest.fn()}
                onAnnounce={jest.fn()}
                onSigningInChange={onSigningInChange}
            />,
        );
        await act(async () => {
            fireEvent.click(screen.getByTestId('agent-provider-codex-device-start'));
        });
        await act(async () => {
            fireEvent.click(screen.getByTestId('agent-provider-auth-cancel'));
        });
        expect(cancelSpy).toHaveBeenCalledWith('prov_codex', 'auth_dev_1');
        expect(onSigningInChange).toHaveBeenLastCalledWith('prov_codex', false);
    });

    test('stops polling and clears challenge on permanent 404 poll error (P2-5)', async () => {
        const started: AgentProviderAuthAttempt = {
            attempt_id: 'auth_dev_404',
            provider_instance_id: 'prov_codex',
            driver_kind: 'codex',
            instance_key: 'default',
            method: 'device_code',
            state: 'awaiting_device_code',
            verification_uri: 'https://auth.openai.com/codex/device',
            user_code: 'NJ3D-5WV0P',
            expires_at: Date.now() + 600_000,
            updated_at: Date.now(),
        };
        jest.spyOn(Client4, 'startHarnessProviderAuth').mockResolvedValue(started);
        const pollSpy = jest.spyOn(Client4, 'getHarnessProviderAuthAttempt').mockRejectedValue({status_code: 404, message: 'Not found'});
        const onSigningInChange = jest.fn();

        renderWithContext(
            <ProviderAuthPanel
                provider={makeProvider()}
                displayName='Codex'
                isConnected={false}
                runnerOnline={true}
                setupCommand='codex login --device-auth'
                probing={false}
                copiedKey={null}
                isHttps={true}
                onCopyText={jest.fn()}
                onProbeProviders={jest.fn()}
                onRefreshProviders={jest.fn()}
                onAnnounce={jest.fn()}
                onSigningInChange={onSigningInChange}
            />,
        );

        await act(async () => {
            fireEvent.click(screen.getByTestId('agent-provider-codex-device-start'));
        });
        expect(screen.getByTestId('agent-provider-device-code')).toBeInTheDocument();

        await act(async () => {
            jest.advanceTimersByTime(1300);
        });

        await waitFor(() => {
            expect(screen.getByTestId('agent-provider-auth-expired-codex')).toBeInTheDocument();
        });
        expect(screen.queryByTestId('agent-provider-device-code')).not.toBeInTheDocument();
        expect(onSigningInChange).toHaveBeenLastCalledWith('prov_codex', false);

        // Advancing timers further must NOT continue polling
        const countAfterStop = pollSpy.mock.calls.length;
        await act(async () => {
            jest.advanceTimersByTime(5000);
        });
        expect(pollSpy.mock.calls.length).toBe(countAfterStop);
    });

    test('supports full WAI-ARIA tablist keyboard navigation (P2-7) and browser_callback flow', async () => {
        const awaiting: AgentProviderAuthAttempt = {
            attempt_id: 'auth_cb_1',
            provider_instance_id: 'prov_codex',
            driver_kind: 'codex',
            instance_key: 'default',
            method: 'browser_callback',
            state: 'awaiting_callback',
            authorize_url: 'https://auth.openai.com/oauth/authorize?state=abc',
            callback_prefix: 'http://127.0.0.1:1455/auth/callback',
            expires_at: Date.now() + 600_000,
            updated_at: Date.now(),
        };
        const verifying: AgentProviderAuthAttempt = {...awaiting, state: 'verifying'};
        const succeeded: AgentProviderAuthAttempt = {...awaiting, state: 'succeeded', authorize_url: undefined, callback_prefix: undefined};

        jest.spyOn(Client4, 'startHarnessProviderAuth').mockResolvedValue(awaiting);
        const submitSpy = jest.spyOn(Client4, 'submitHarnessProviderAuthCallback').mockResolvedValue(verifying);
        jest.spyOn(Client4, 'getHarnessProviderAuthAttempt').mockResolvedValue(succeeded);
        const onRefreshProviders = jest.fn();

        renderWithContext(
            <ProviderAuthPanel
                provider={makeProvider()}
                displayName='Codex'
                isConnected={false}
                runnerOnline={true}
                setupCommand='codex login --device-auth'
                probing={false}
                copiedKey={null}
                isHttps={true}
                onCopyText={jest.fn()}
                onProbeProviders={jest.fn()}
                onRefreshProviders={onRefreshProviders}
                onAnnounce={jest.fn()}
            />,
        );

        const deviceTab = screen.getByTestId('agent-provider-auth-tab-device_code');
        const cbTab = screen.getByTestId('agent-provider-auth-tab-browser_callback');
        expect(deviceTab).toHaveAttribute('tabindex', '0');
        expect(cbTab).toHaveAttribute('tabindex', '-1');

        // ArrowRight moves selection and focus to browser_callback tab
        fireEvent.keyDown(deviceTab, {key: 'ArrowRight'});
        expect(cbTab).toHaveAttribute('aria-selected', 'true');
        expect(cbTab).toHaveAttribute('tabindex', '0');
        expect(screen.getByRole('tabpanel')).toHaveAttribute('aria-labelledby', cbTab.id);

        await act(async () => {
            fireEvent.click(screen.getByTestId('agent-provider-codex-callback-start'));
        });

        const input = screen.getByTestId('agent-provider-callback-input') as HTMLInputElement;
        input.value = 'http://localhost:1455/auth/callback?code=c1&state=abc';

        await act(async () => {
            fireEvent.click(screen.getByTestId('agent-provider-callback-submit'));
        });

        expect(submitSpy).toHaveBeenCalledWith('prov_codex', 'auth_cb_1', {
            callback_url: 'http://localhost:1455/auth/callback?code=c1&state=abc',
        });

        // Uncontrolled input is scrubbed immediately upon submit
        expect(input.value).toBe('');

        await act(async () => {
            jest.advanceTimersByTime(1300);
        });

        await waitFor(() => {
            expect(onRefreshProviders).toHaveBeenCalled();
            expect(screen.getByTestId('agent-provider-auth-success-codex')).toBeInTheDocument();
        });
    });

    test('clears uncontrolled API key on failed submit and distinguishes saved_unverified (P1-2, P2-6)', async () => {
        jest.spyOn(Client4, 'startHarnessProviderAuth').mockRejectedValueOnce(new Error('Network error')).mockResolvedValueOnce({
            attempt_id: 'auth_codex_key',
            provider_instance_id: 'prov_codex',
            driver_kind: 'codex',
            instance_key: 'default',
            method: 'api_key',
            state: 'succeeded',
            verification_status: 'saved_unverified',
            updated_at: Date.now(),
        });

        renderWithContext(
            <ProviderAuthPanel
                provider={makeProvider()}
                displayName='Codex'
                isConnected={false}
                runnerOnline={true}
                setupCommand='codex login --device-auth'
                probing={false}
                copiedKey={null}
                isHttps={true}
                onCopyText={jest.fn()}
                onProbeProviders={jest.fn()}
                onRefreshProviders={jest.fn()}
                onAnnounce={jest.fn()}
            />,
        );

        const more = screen.getByRole('button', {name: 'Other sign-in methods'});
        expect(more).toHaveAttribute('aria-expanded', 'false');
        expect(screen.queryByTestId('agent-provider-auth-tab-terminal')).not.toBeInTheDocument();
        expect(screen.queryByTestId('agent-provider-auth-tab-api_key')).not.toBeInTheDocument();
        fireEvent.click(more);
        expect(more).toHaveAttribute('aria-expanded', 'true');
        fireEvent.click(screen.getByTestId('agent-provider-auth-tab-api_key'));
        const previous = screen.getByTestId('agent-provider-key-input-codex') as HTMLInputElement;
        previous.value = 'discard-on-collapse';
        fireEvent.click(more);
        expect(previous.value).toBe('');
        expect(screen.getByTestId('agent-provider-auth-tab-device_code')).toHaveAttribute('aria-selected', 'true');
        fireEvent.click(more);
        fireEvent.click(screen.getByTestId('agent-provider-auth-tab-api_key'));
        const input = screen.getByTestId('agent-provider-key-input-codex') as HTMLInputElement;
        input.value = 'sk-failed-attempt';

        await act(async () => {
            fireEvent.click(screen.getByTestId('agent-provider-key-save-codex'));
        });
        expect(input.value).toBe('');
        expect(screen.getByText('Network error')).toBeInTheDocument();

        input.value = 'sk-valid-key';
        await act(async () => {
            fireEvent.click(screen.getByTestId('agent-provider-key-save-codex'));
        });
        expect(input.value).toBe('');
        expect(screen.getByText(/API key saved\. Codex will verify it on your next request\./i)).toBeInTheDocument();
    });

    test('prompts to wake workspace instead of dropping straight to terminal when runner is offline', () => {
        const onWakeWorkspace = jest.fn();
        renderWithContext(
            <ProviderAuthPanel
                provider={makeProvider()}
                displayName='Codex'
                isConnected={false}
                runnerOnline={false}
                setupCommand='codex login --device-auth'
                probing={false}
                copiedKey={null}
                isHttps={true}
                onCopyText={jest.fn()}
                onProbeProviders={jest.fn()}
                onRefreshProviders={jest.fn()}
                onAnnounce={jest.fn()}
                onWakeWorkspace={onWakeWorkspace}
                waking={false}
            />,
        );

        expect(screen.getByTestId('agent-provider-runner-offline-codex')).toBeInTheDocument();
        expect(screen.queryByText('codex login --device-auth')).not.toBeInTheDocument();
        fireEvent.click(screen.getByTestId('agent-provider-wake-btn-codex'));
        expect(onWakeWorkspace).toHaveBeenCalledTimes(1);
    });

    test('only offers Remove with upstream accessible name for managed OpenCode upstreams (P1-1, P2-7)', () => {
        const oc = makeProvider({
            id: 'prov_oc',
            driver_kind: 'opencode',
            display_name: 'OpenCode',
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
                auth_methods: ['upstream_api_key', 'sign_out'],
                auth_source: 'managed_store',
                auth_upstreams: [
                    {id: 'openrouter', display_name: 'OpenRouter', configured: true, managed: true},
                    {id: 'openai', display_name: 'OpenAI', configured: true, managed: false},
                ],
            },
        });

        renderWithContext(
            <ProviderAuthPanel
                provider={oc}
                displayName='OpenCode'
                isConnected={true}
                runnerOnline={true}
                setupCommand='opencode auth login'
                probing={false}
                copiedKey={null}
                isHttps={true}
                onCopyText={jest.fn()}
                onProbeProviders={jest.fn()}
                onRefreshProviders={jest.fn()}
                onAnnounce={jest.fn()}
            />,
        );

        const removeOr = screen.getByTestId('agent-provider-opencode-remove-openrouter');
        expect(removeOr).toHaveAttribute('aria-label', 'Remove OpenRouter');
        expect(screen.queryByTestId('agent-provider-opencode-remove-openai')).not.toBeInTheDocument();
        expect(screen.getByText('Managed by your workspace')).toBeInTheDocument();
    });

    test('renders Antigravity Google sign-in link and submits bare code without callback_prefix error', async () => {
        const agy = makeProvider({
            id: 'prov_agy',
            driver_kind: 'antigravity',
            display_name: 'Antigravity',
            auth_status: 'unauthenticated',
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
                auth_source: 'none',
                auth_upstreams: [
                    {id: 'gemini', display_name: 'Gemini API key'},
                    {id: 'vertex', display_name: 'Vertex AI API key'},
                ],
            },
        });
        const awaiting: AgentProviderAuthAttempt = {
            attempt_id: 'auth_agy_1',
            provider_instance_id: 'prov_agy',
            driver_kind: 'antigravity',
            instance_key: 'default',
            method: 'browser_callback',
            state: 'awaiting_callback',
            authorize_url: 'https://accounts.google.com/o/oauth2/auth?client_id=test&state=xyz&response_type=code&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback',
            callback_prefix: 'https://antigravity.google/oauth-callback',
            expires_at: Date.now() + 600_000,
            updated_at: Date.now(),
        };
        const verifying: AgentProviderAuthAttempt = {...awaiting, state: 'verifying'};
        const succeeded: AgentProviderAuthAttempt = {...awaiting, state: 'succeeded', authorize_url: undefined, callback_prefix: undefined};

        jest.spyOn(Client4, 'startHarnessProviderAuth').mockResolvedValue(awaiting);
        const submitSpy = jest.spyOn(Client4, 'submitHarnessProviderAuthCallback').mockResolvedValue(verifying);
        jest.spyOn(Client4, 'getHarnessProviderAuthAttempt').mockResolvedValue(succeeded);
        const onRefreshProviders = jest.fn();

        renderWithContext(
            <ProviderAuthPanel
                provider={agy}
                displayName='Antigravity'
                isConnected={false}
                runnerOnline={true}
                setupCommand=''
                probing={false}
                copiedKey={null}
                isHttps={true}
                onCopyText={jest.fn()}
                onProbeProviders={jest.fn()}
                onRefreshProviders={onRefreshProviders}
                onAnnounce={jest.fn()}
            />,
        );

        await act(async () => {
            fireEvent.click(screen.getByTestId('agent-provider-antigravity-callback-start'));
        });

        const openLink = screen.getByTestId('agent-provider-callback-open-link');
        expect(openLink).toHaveAttribute('href', awaiting.authorize_url);
        expect(screen.getByLabelText('Paste the code or the full URL from the Antigravity page')).toBeInTheDocument();

        const input = screen.getByTestId('agent-provider-callback-input') as HTMLInputElement;
        expect(input).toHaveAttribute('placeholder', '4/0A…');
        input.value = '4/0Abc';

        await act(async () => {
            fireEvent.click(screen.getByTestId('agent-provider-callback-submit'));
        });

        expect(submitSpy).toHaveBeenCalledWith('prov_agy', 'auth_agy_1', {
            callback_url: '4/0Abc',
        });
        expect(input.value).toBe('');

        await act(async () => {
            jest.advanceTimersByTime(1300);
        });

        await waitFor(() => {
            expect(onRefreshProviders).toHaveBeenCalled();
            expect(screen.getByTestId('agent-provider-auth-success-antigravity')).toBeInTheDocument();
        });
    });

    test('supports Antigravity upstream API key (Gemini / Vertex) and Sign out when connected', async () => {
        const agy = makeProvider({
            id: 'prov_agy',
            driver_kind: 'antigravity',
            display_name: 'Antigravity',
            auth_status: 'unauthenticated',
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
                auth_source: 'none',
                auth_upstreams: [
                    {id: 'gemini', display_name: 'Gemini API key'},
                    {id: 'vertex', display_name: 'Vertex AI API key'},
                ],
            },
        });
        const startSpy = jest.spyOn(Client4, 'startHarnessProviderAuth').mockResolvedValue({
            attempt_id: 'auth_agy_key',
            provider_instance_id: 'prov_agy',
            driver_kind: 'antigravity',
            instance_key: 'default',
            method: 'upstream_api_key',
            state: 'succeeded',
            updated_at: Date.now(),
        });

        const {rerender} = renderWithContext(
            <ProviderAuthPanel
                provider={agy}
                displayName='Antigravity'
                isConnected={false}
                runnerOnline={true}
                setupCommand=''
                probing={false}
                copiedKey={null}
                isHttps={true}
                onCopyText={jest.fn()}
                onProbeProviders={jest.fn()}
                onRefreshProviders={jest.fn()}
                onAnnounce={jest.fn()}
            />,
        );

        expect(screen.queryByTestId('agent-provider-auth-tab-upstream_api_key')).not.toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', {name: 'Other sign-in methods'}));
        fireEvent.click(screen.getByTestId('agent-provider-auth-tab-upstream_api_key'));
        fireEvent.change(screen.getByTestId('agent-provider-antigravity-upstream-select'), {target: {value: 'vertex'}});
        const keyInput = screen.getByTestId('agent-provider-antigravity-key-input') as HTMLInputElement;
        keyInput.value = 'AIzaSyVertexKey123';

        await act(async () => {
            fireEvent.click(screen.getByTestId('agent-provider-antigravity-save'));
        });

        expect(startSpy).toHaveBeenCalledWith('prov_agy', {
            method: 'upstream_api_key',
            upstream_id: 'vertex',
            api_key: 'AIzaSyVertexKey123',
        });

        // Connected view shows Sign out for managed_store
        rerender(
            <ProviderAuthPanel
                provider={{
                    ...agy,
                    auth_status: 'authenticated',
                    capabilities: {...agy.capabilities, auth_source: 'managed_store'},
                }}
                displayName='Antigravity'
                isConnected={true}
                runnerOnline={true}
                setupCommand=''
                probing={false}
                copiedKey={null}
                isHttps={true}
                onCopyText={jest.fn()}
                onProbeProviders={jest.fn()}
                onRefreshProviders={jest.fn()}
                onAnnounce={jest.fn()}
            />,
        );
        expect(screen.getByTestId('agent-provider-signout-antigravity')).toBeInTheDocument();
    });

    test('exposes Sign out retry when Antigravity probe reports error/unknown with retained managed_store ownership, and hides it when unauthenticated', async () => {
        const baseAgy = makeProvider({
            id: 'prov_agy_retry',
            driver_kind: 'antigravity',
            display_name: 'Antigravity',
            status: 'error',
            auth_status: 'error',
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
                auth_source: 'managed_store',
            },
        });
        const signOutSpy = jest.spyOn(Client4, 'startHarnessProviderAuth').mockResolvedValue({
            attempt_id: 'auth_agy_signout_retry',
            provider_instance_id: 'prov_agy_retry',
            driver_kind: 'antigravity',
            instance_key: 'default',
            method: 'sign_out',
            state: 'succeeded',
            updated_at: Date.now(),
        });

        const {rerender} = renderWithContext(
            <ProviderAuthPanel
                provider={baseAgy}
                displayName='Antigravity'
                isConnected={false}
                runnerOnline={true}
                setupCommand=''
                probing={false}
                copiedKey={null}
                isHttps={true}
                onCopyText={jest.fn()}
                onProbeProviders={jest.fn()}
                onRefreshProviders={jest.fn()}
                onAnnounce={jest.fn()}
            />,
        );

        const retryBtn = screen.getByRole('button', {name: 'Sign out'});
        expect(retryBtn).toBeInTheDocument();

        await act(async () => {
            fireEvent.click(retryBtn);
        });
        expect(signOutSpy).not.toHaveBeenCalled();
        expect(screen.getByRole('dialog')).toHaveTextContent('scheduled tasks');
        await act(async () => {
            fireEvent.click(screen.getByRole('button', {name: 'Disconnect'}));
        });
        expect(signOutSpy).toHaveBeenCalledWith('prov_agy_retry', {method: 'sign_out'});

        // Unknown auth_status with retained managed_store still shows Sign out
        rerender(
            <ProviderAuthPanel
                provider={{
                    ...baseAgy,
                    status: 'error',
                    auth_status: 'unknown',
                    capabilities: {...baseAgy.capabilities, auth_source: 'managed_store'},
                }}
                displayName='Antigravity'
                isConnected={false}
                runnerOnline={true}
                setupCommand=''
                probing={false}
                copiedKey={null}
                isHttps={true}
                onCopyText={jest.fn()}
                onProbeProviders={jest.fn()}
                onRefreshProviders={jest.fn()}
                onAnnounce={jest.fn()}
            />,
        );
        expect(screen.getByRole('button', {name: 'Sign out'})).toBeInTheDocument();

        // Once unauthenticated probe clears auth_source to 'none', Sign out disappears
        rerender(
            <ProviderAuthPanel
                provider={{
                    ...baseAgy,
                    status: 'ready',
                    auth_status: 'unauthenticated',
                    capabilities: {...baseAgy.capabilities, auth_source: 'none'},
                }}
                displayName='Antigravity'
                isConnected={false}
                runnerOnline={true}
                setupCommand=''
                probing={false}
                copiedKey={null}
                isHttps={true}
                onCopyText={jest.fn()}
                onProbeProviders={jest.fn()}
                onRefreshProviders={jest.fn()}
                onAnnounce={jest.fn()}
            />,
        );
        expect(screen.queryByRole('button', {name: 'Sign out'})).not.toBeInTheDocument();
    });
});
