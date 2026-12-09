// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import type {AgentEnvironment, AgentProviderInstance} from '@mattermost/types/agent_harness';

import {
    filterEligibleProviders,
    getProviderEligibility,
    getProviderPrimarySecretKey,
    getProviderSetupCommand,
    getThreadRecoveryState,
    isEnvironmentAutoWakeable,
    isEnvironmentOfflineBlocking,
    resolveThreadProviderExact,
} from './provider_eligibility';

const baseCapabilities = {
    supports_steer: true,
    supports_interrupt: true,
    supports_plan_mode: false,
    supports_approvals: true,
    supports_user_input: true,
    supports_reasoning: true,
    supports_resume: true,
    supports_attachments: true,
};

function makeProvider(overrides: Partial<AgentProviderInstance> = {}): AgentProviderInstance {
    return {
        id: 'prov_1',
        environment_id: 'env_1',
        driver_kind: 'claude',
        instance_key: 'default',
        display_name: 'Claude',
        enabled: true,
        status: 'ready',
        auth_status: 'authenticated',
        capabilities: baseCapabilities,
        models: [{id: 'opus', display_name: 'Opus', is_default: true}],
        update_at: 1000,
        ...overrides,
    };
}

const readyEnv: AgentEnvironment = {
    id: 'env_1',
    owner_user_id: 'u_1',
    name: 'Sandbox',
    provisioner_kind: 'external',
    status: 'ready',
    workspace_root: '/workspace',
    idle_suspend_minutes: 30,
    last_activity_at: 1000,
    last_heartbeat_at: 1000,
    create_at: 1000,
    update_at: 1000,
    delete_at: 0,
};

describe('components/agent_harness/provider_eligibility', () => {
    test('evaluates eligibility across auth, status, disabled, OpenCode models, and auth_required: false', () => {
        expect(getProviderEligibility(makeProvider())).toEqual({eligible: true, reason: 'eligible'});
        expect(getProviderEligibility(makeProvider({models: []}))).toEqual({eligible: true, reason: 'eligible'});
        expect(getProviderEligibility(makeProvider({enabled: false}))).toEqual({eligible: false, reason: 'disabled'});
        expect(getProviderEligibility(makeProvider({status: 'installing'}))).toEqual({eligible: false, reason: 'installing'});
        expect(getProviderEligibility(makeProvider({status: 'unavailable'}))).toEqual({eligible: false, reason: 'unavailable'});
        expect(getProviderEligibility(makeProvider({status: 'error'}))).toEqual({eligible: false, reason: 'error'});
        expect(getProviderEligibility(makeProvider({auth_status: 'unauthenticated'}))).toEqual({eligible: false, reason: 'unauthenticated'});
        expect(getProviderEligibility(makeProvider({auth_status: 'error'}))).toEqual({eligible: false, reason: 'auth_error'});
        expect(getProviderEligibility(makeProvider({auth_status: 'unknown'}))).toEqual({eligible: false, reason: 'unknown'});
        expect(getProviderEligibility(makeProvider({
            auth_status: 'unknown',
            capabilities: {...baseCapabilities, auth_required: false},
        }))).toEqual({eligible: true, reason: 'eligible'});

        // OpenCode distinguishes confirmed empty connected catalog (no_models) from failed probe (unknown)
        expect(getProviderEligibility(makeProvider({
            driver_kind: 'opencode',
            auth_status: 'authenticated',
            models: [],
        }))).toEqual({eligible: false, reason: 'no_models'});
        expect(getProviderEligibility(makeProvider({
            driver_kind: 'opencode',
            auth_status: 'unauthenticated',
            models: [],
        }))).toEqual({eligible: false, reason: 'no_models'});
        expect(getProviderEligibility(makeProvider({
            driver_kind: 'opencode',
            auth_status: 'unknown',
            models: [],
        }))).toEqual({eligible: false, reason: 'unknown'});
        expect(getProviderEligibility(makeProvider({
            driver_kind: 'opencode',
            auth_status: 'authenticated',
            models: [{id: 'openrouter/auto', display_name: 'OpenRouter Auto'}],
        }))).toEqual({eligible: true, reason: 'eligible'});
    });

    test('getProviderSetupCommand prepends configured runner auth_env paths', () => {
        expect(getProviderSetupCommand('claude', {CLAUDE_CONFIG_DIR: '/var/runner/claude'})).toBe(
            'CLAUDE_CONFIG_DIR=/var/runner/claude claude auth login',
        );
        expect(getProviderSetupCommand('opencode', {
            XDG_DATA_HOME: '/tmp/my dir/data',
            XDG_CONFIG_HOME: '/tmp/my dir/config',
        })).toBe(
            'XDG_DATA_HOME=\'/tmp/my dir/data\' XDG_CONFIG_HOME=\'/tmp/my dir/config\' opencode auth login',
        );
        expect(getProviderSetupCommand('antigravity')).toBe('');
        expect(getProviderSetupCommand('antigravity', {GEMINI_HOME: '/var/runner/gemini'})).toBe('');
    });

    test('getProviderPrimarySecretKey maps Antigravity to GEMINI_API_KEY', () => {
        expect(getProviderPrimarySecretKey('antigravity')).toBe('GEMINI_API_KEY');
        expect(getProviderPrimarySecretKey('codex')).toBe('OPENAI_API_KEY');
        expect(getProviderPrimarySecretKey('claude')).toBe('ANTHROPIC_API_KEY');
        expect(getProviderPrimarySecretKey('opencode')).toBe('OPENROUTER_API_KEY');
    });

    test('filterEligibleProviders preserves stable inventory order', () => {
        const claude = makeProvider({id: 'p1', driver_kind: 'claude'});
        const codexUnauth = makeProvider({id: 'p2', driver_kind: 'codex', auth_status: 'unauthenticated'});
        const opencodeReady = makeProvider({
            id: 'p3',
            driver_kind: 'opencode',
            models: [{id: 'openai/gpt-5', display_name: 'GPT-5'}],
        });
        expect(filterEligibleProviders([claude, codexUnauth, opencodeReady]).map((p) => p.id)).toEqual(['p1', 'p3']);
    });

    test('resolveThreadProviderExact matches exact ID only and falls back to driver_kind only when legacy & unambiguous', () => {
        const c1 = makeProvider({id: 'c1', driver_kind: 'claude'});
        const c2 = makeProvider({id: 'c2', driver_kind: 'claude', instance_key: 'secondary'});
        const x1 = makeProvider({id: 'x1', driver_kind: 'codex', auth_status: 'unauthenticated'});

        // Exact stored ID never substitutes another instance of the same driver
        expect(resolveThreadProviderExact([c1, c2], {driver_kind: 'claude', provider_instance_id: 'c_missing'})).toBeUndefined();
        expect(resolveThreadProviderExact([c1, x1], {driver_kind: 'codex', provider_instance_id: 'x1'})?.id).toBe('x1');

        // Legacy empty ID resolves only when unambiguous
        expect(resolveThreadProviderExact([c1, c2], {driver_kind: 'claude', provider_instance_id: ''})).toBeUndefined();
        expect(resolveThreadProviderExact([c1, x1], {driver_kind: 'codex', provider_instance_id: ''})?.id).toBe('x1');
    });

    test('getThreadRecoveryState gives workspace offline precedence over provider errors', () => {
        const unauthCodex = makeProvider({id: 'x1', driver_kind: 'codex', auth_status: 'unauthenticated'});
        const offlineEnv: AgentEnvironment = {...readyEnv, status: 'degraded'};

        expect(getThreadRecoveryState(
            offlineEnv,
            [unauthCodex],
            {driver_kind: 'codex', provider_instance_id: 'x1'},
            true,
        )).toMatchObject({blocked: true, kind: 'workspace_offline'});

        expect(getThreadRecoveryState(
            readyEnv,
            [unauthCodex],
            {driver_kind: 'codex', provider_instance_id: 'x1'},
            true,
        )).toMatchObject({blocked: true, kind: 'unauthenticated'});

        // Pending or failed initial provider fetch must block send rather than silently allowing it
        expect(getThreadRecoveryState(
            readyEnv,
            [],
            {driver_kind: 'codex', provider_instance_id: 'x1'},
            false,
            null,
        )).toMatchObject({blocked: true, kind: 'providers_loading'});

        expect(getThreadRecoveryState(
            readyEnv,
            [],
            {driver_kind: 'codex', provider_instance_id: 'x1'},
            false,
            'Network error',
        )).toMatchObject({blocked: true, kind: 'providers_error'});
    });

    test('suspended managed workspaces auto-wake and are not treated as blocking offline', () => {
        const k8sSuspended: AgentEnvironment = {...readyEnv, provisioner_kind: 'k8s', status: 'suspended'};
        const dockerSuspended: AgentEnvironment = {...readyEnv, provisioner_kind: 'docker', status: 'suspended'};
        const externalSuspended: AgentEnvironment = {...readyEnv, provisioner_kind: 'external', status: 'suspended'};
        const k8sError: AgentEnvironment = {...readyEnv, provisioner_kind: 'k8s', status: 'error'};

        expect(isEnvironmentAutoWakeable(k8sSuspended)).toBe(true);
        expect(isEnvironmentAutoWakeable(dockerSuspended)).toBe(true);
        expect(isEnvironmentAutoWakeable(externalSuspended)).toBe(false);
        expect(isEnvironmentAutoWakeable(k8sError)).toBe(false);
        expect(isEnvironmentAutoWakeable(null)).toBe(false);

        expect(isEnvironmentOfflineBlocking(k8sSuspended)).toBe(false);
        expect(isEnvironmentOfflineBlocking(externalSuspended)).toBe(true);
        expect(isEnvironmentOfflineBlocking(k8sError)).toBe(true);
        expect(isEnvironmentOfflineBlocking({...readyEnv, provisioner_kind: 'k8s', status: 'degraded'})).toBe(true);

        const codex = makeProvider({id: 'x1', driver_kind: 'codex'});
        const thread = {driver_kind: 'codex' as const, provider_instance_id: 'x1'};
        expect(getThreadRecoveryState(k8sSuspended, [codex], thread, true)).toMatchObject({blocked: false, kind: null});
        expect(getThreadRecoveryState(externalSuspended, [codex], thread, true)).toMatchObject({blocked: true, kind: 'workspace_offline'});

        // Provider problems still surface while the managed workspace sleeps
        const unauthCodex = makeProvider({id: 'x1', driver_kind: 'codex', auth_status: 'unauthenticated'});
        expect(getThreadRecoveryState(k8sSuspended, [unauthCodex], thread, true)).toMatchObject({blocked: true, kind: 'unauthenticated'});

        // Installing provider returns installing recovery kind rather than unavailable error
        const installingAgy = makeProvider({id: 'a1', driver_kind: 'antigravity', status: 'installing', auth_status: 'unknown'});
        expect(getThreadRecoveryState(
            readyEnv,
            [installingAgy],
            {driver_kind: 'antigravity', provider_instance_id: 'a1'},
            true,
        )).toMatchObject({blocked: true, kind: 'installing', reason: 'installing'});
    });
});
