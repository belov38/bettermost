// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import type {AgentProviderInstance} from '@agents/types';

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

/**
 * Shared eligibility contract aligned with webapp's
 * `webapp/channels/src/components/agent_harness/provider_eligibility.ts`
 * so mobile and web agree on which provider instances can start a turn.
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
    const status = (provider.status || '').toLowerCase();
    if (status === 'installing') {
        return {eligible: false, reason: 'installing'};
    }
    if (status === 'unavailable') {
        return {eligible: false, reason: 'unavailable'};
    }
    if (status === 'error') {
        return {eligible: false, reason: 'error'};
    }
    const authStatus = (provider.auth_status || '').toLowerCase();
    if (authStatus === 'error') {
        return {eligible: false, reason: 'auth_error'};
    }
    const driverKind = (provider.driver_kind || '').toLowerCase();
    const hasModels = Array.isArray(provider.models) && provider.models.length > 0;
    if (authStatus === 'unknown') {
        if (provider.capabilities?.auth_required === false) {
            if (driverKind === 'opencode' && !hasModels) {
                return {eligible: false, reason: 'no_models'};
            }
            return {eligible: true, reason: 'eligible'};
        }
        return {eligible: false, reason: 'unknown'};
    }
    if (driverKind === 'opencode') {
        if (!hasModels) {
            return {eligible: false, reason: 'no_models'};
        }
        if (authStatus === 'authenticated' || provider.capabilities?.auth_required === false) {
            return {eligible: true, reason: 'eligible'};
        }
        return {eligible: false, reason: 'unknown'};
    }
    if (authStatus === 'unauthenticated') {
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
