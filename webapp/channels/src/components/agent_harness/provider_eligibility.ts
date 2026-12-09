// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import type {
    AgentDriverKind,
    AgentEnvironment,
    AgentProviderInstance,
    AgentThread,
} from '@mattermost/types/agent_harness';

export type ProviderEligibilityReason =
    'eligible' |
    'disabled' |
    'installing' |
    'unavailable' |
    'error' |
    'unauthenticated' |
    'auth_error' |
    'no_models' |
    'unknown' |
    'missing';

export type ProviderEligibilityResult = {
    eligible: boolean;
    reason: ProviderEligibilityReason;
};

export type ThreadRecoveryKind =
    'workspace_offline' |
    'providers_loading' |
    'providers_error' |
    'installing' |
    'unauthenticated' |
    'no_models' |
    'unavailable' |
    'unknown';

export type ThreadRecoveryState = {
    blocked: boolean;
    kind: ThreadRecoveryKind | null;
    provider?: AgentProviderInstance;
    reason?: ProviderEligibilityReason;
};

export function isManagedProvisioner(kind?: string): boolean {
    return kind === 'k8s' || kind === 'docker';
}

export function isEnvironmentOffline(environment: AgentEnvironment | null | undefined): boolean {
    if (!environment) {
        return false;
    }
    return (
        environment.status === 'suspended' ||
        environment.status === 'degraded' ||
        environment.status === 'error'
    );
}

/**
 * A managed (k8s/docker) workspace that idled into `suspended` is woken
 * transparently by the server on the next turn (~2s on k3s), so it is a normal
 * resting state, not something the user has to act on.
 */
export function isEnvironmentAutoWakeable(environment: AgentEnvironment | null | undefined): boolean {
    return Boolean(environment && isManagedProvisioner(environment.provisioner_kind) && environment.status === 'suspended');
}

/**
 * Offline in a way that needs the user's attention: excludes auto-wakeable
 * suspended managed workspaces.
 */
export function isEnvironmentOfflineBlocking(environment: AgentEnvironment | null | undefined): boolean {
    return isEnvironmentOffline(environment) && !isEnvironmentAutoWakeable(environment);
}

/**
 * Shared eligibility contract used across Composer, New Thread, Center Thread,
 * RHS Thread Controls, and Agent Settings so every surface agrees on which
 * provider instances can start a turn right now.
 */
export function getProviderEligibility(
    provider: AgentProviderInstance | undefined,
): ProviderEligibilityResult {
    if (!provider) {
        return {eligible: false, reason: 'missing'};
    }
    if (!provider.enabled) {
        return {eligible: false, reason: 'disabled'};
    }
    if (provider.status === 'installing') {
        return {eligible: false, reason: 'installing'};
    }
    if (provider.status === 'unavailable') {
        return {eligible: false, reason: 'unavailable'};
    }
    if (provider.status === 'error') {
        return {eligible: false, reason: 'error'};
    }
    if (provider.auth_status === 'error') {
        return {eligible: false, reason: 'auth_error'};
    }
    if (provider.auth_status === 'unknown') {
        if (provider.capabilities?.auth_required === false) {
            if (provider.driver_kind === 'opencode' && !(Array.isArray(provider.models) && provider.models.length > 0)) {
                return {eligible: false, reason: 'no_models'};
            }
            return {eligible: true, reason: 'eligible'};
        }
        return {eligible: false, reason: 'unknown'};
    }
    if (provider.driver_kind === 'opencode') {
        const hasModels = Array.isArray(provider.models) && provider.models.length > 0;
        if (!hasModels) {
            return {eligible: false, reason: 'no_models'};
        }
        if (provider.auth_status === 'authenticated' || provider.capabilities?.auth_required === false) {
            return {eligible: true, reason: 'eligible'};
        }
        return {eligible: false, reason: 'unknown'};
    }
    if (provider.auth_status === 'unauthenticated') {
        return {eligible: false, reason: 'unauthenticated'};
    }
    return {eligible: true, reason: 'eligible'};
}

export function isProviderEligible(provider: AgentProviderInstance | undefined): boolean {
    return getProviderEligibility(provider).eligible;
}

export function filterEligibleProviders(
    providers: AgentProviderInstance[],
): AgentProviderInstance[] {
    return providers.filter((prov) => getProviderEligibility(prov).eligible);
}

/**
 * Resolves a thread's bound provider instance strictly:
 * - When `thread.provider_instance_id` is stored, matches ONLY that exact ID
 *   (even if currently ineligible), never silently substituting another instance.
 * - Legacy threads without `provider_instance_id` resolve by `driver_kind` only
 *   when unambiguous (exactly one instance of that driver kind).
 */
export function resolveThreadProviderExact(
    providers: AgentProviderInstance[],
    thread?: Pick<AgentThread, 'driver_kind' | 'provider_instance_id'>,
): AgentProviderInstance | undefined {
    if (!thread || providers.length === 0) {
        return undefined;
    }
    if (thread.provider_instance_id) {
        return providers.find((p) => p.id === thread.provider_instance_id);
    }
    const matches = providers.filter((p) => p.driver_kind === thread.driver_kind);
    return matches.length === 1 ? matches[0] : undefined;
}

/**
 * Evaluates whether an existing thread needs recovery before starting a new turn.
 * Workspace offline status always takes precedence over provider-specific issues.
 * An auto-wakeable (managed, suspended) workspace is not treated as offline.
 */
export function getThreadRecoveryState(
    environment: AgentEnvironment | null | undefined,
    providers: AgentProviderInstance[],
    thread: Pick<AgentThread, 'driver_kind' | 'provider_instance_id'> | undefined,
    providersLoaded = true,
    providersError: string | null = null,
): ThreadRecoveryState {
    if (isEnvironmentOfflineBlocking(environment)) {
        return {
            blocked: true,
            kind: 'workspace_offline',
            provider: resolveThreadProviderExact(providers, thread),
        };
    }
    if (!thread) {
        return {blocked: false, kind: null};
    }
    if (!providersLoaded && providers.length === 0) {
        if (providersError) {
            return {blocked: true, kind: 'providers_error'};
        }
        return {blocked: true, kind: 'providers_loading'};
    }
    if (providers.length === 0) {
        return {
            blocked: true,
            kind: 'unavailable',
            reason: 'missing',
        };
    }

    const matched = resolveThreadProviderExact(providers, thread);
    const eligibility = getProviderEligibility(matched);
    if (eligibility.eligible) {
        return {
            blocked: false,
            kind: null,
            provider: matched,
            reason: 'eligible',
        };
    }

    switch (eligibility.reason) {
    case 'installing':
        return {blocked: true, kind: 'installing', provider: matched, reason: eligibility.reason};
    case 'unauthenticated':
        return {blocked: true, kind: 'unauthenticated', provider: matched, reason: eligibility.reason};
    case 'no_models':
        return {blocked: true, kind: 'no_models', provider: matched, reason: eligibility.reason};
    case 'unknown':
    case 'auth_error':
        return {blocked: true, kind: 'unknown', provider: matched, reason: eligibility.reason};
    default:
        return {blocked: true, kind: 'unavailable', provider: matched, reason: eligibility.reason};
    }
}

function shellQuote(val: string): string {
    if ((/^[A-Za-z0-9_./:-]+$/).test(val)) {
        return val;
    }
    return `'${val.replace(/'/g, '\'\\\'\'')}'`;
}

export function getProviderSetupCommand(
    driverKind: AgentDriverKind,
    authEnv?: Record<string, string>,
): string {
    let baseCmd = '';
    switch (driverKind) {
    case 'codex':
        baseCmd = 'codex login --device-auth';
        break;
    case 'claude':
        baseCmd = 'claude auth login';
        break;
    case 'opencode':
        baseCmd = 'opencode auth login';
        break;
    case 'antigravity':
        return '';
    default:
        return '';
    }

    if (!authEnv) {
        return baseCmd;
    }
    const envPairs = Object.entries(authEnv).
        filter(([k, v]) => (/^[A-Z][A-Z0-9_]*$/).test(k) && Boolean(v)).
        map(([k, v]) => `${k}=${shellQuote(v)}`);
    if (envPairs.length === 0) {
        return baseCmd;
    }
    return `${envPairs.join(' ')} ${baseCmd}`;
}

export function getProviderPrimarySecretKey(driverKind: AgentDriverKind): string {
    switch (driverKind) {
    case 'codex':
        return 'OPENAI_API_KEY';
    case 'claude':
        return 'ANTHROPIC_API_KEY';
    case 'opencode':
        return 'OPENROUTER_API_KEY';
    case 'antigravity':
        return 'GEMINI_API_KEY';
    default:
        return '';
    }
}

export function hasSingleConfigurableProvider(
    providers: AgentProviderInstance[],
): AgentProviderInstance | undefined {
    const configurable = providers.filter((p) => {
        const res = getProviderEligibility(p);
        return !res.eligible && (res.reason === 'unauthenticated' || res.reason === 'no_models' || res.reason === 'unknown');
    });
    return configurable.length === 1 ? configurable[0] : undefined;
}
