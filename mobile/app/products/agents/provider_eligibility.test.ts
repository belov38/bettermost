// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {
    filterEligibleProviders,
    getProviderEligibility,
    isProviderEligible,
} from './provider_eligibility';

import type {AgentProviderInstance} from '@agents/types';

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

describe('agents/provider_eligibility', () => {
    test('evaluates eligibility across auth, status, disabled, OpenCode models, and auth_required: false', () => {
        expect(getProviderEligibility(undefined)).toEqual({eligible: false, reason: 'missing'});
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
            driver_kind: 'codex',
            auth_status: 'unknown',
            capabilities: {...baseCapabilities, auth_required: false},
        }))).toEqual({eligible: true, reason: 'eligible'});
        expect(isProviderEligible(makeProvider({
            driver_kind: 'codex',
            auth_status: 'unknown',
            capabilities: {...baseCapabilities, auth_required: false},
        }))).toBe(true);

        // OpenCode requires models even when auth_required is false or authenticated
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
            auth_status: 'unknown',
            capabilities: {...baseCapabilities, auth_required: false},
            models: [],
        }))).toEqual({eligible: false, reason: 'no_models'});
        expect(getProviderEligibility(makeProvider({
            driver_kind: 'opencode',
            auth_status: 'unknown',
            capabilities: {...baseCapabilities, auth_required: false},
            models: [{id: 'openrouter/auto', display_name: 'OpenRouter Auto'}],
        }))).toEqual({eligible: true, reason: 'eligible'});
        expect(getProviderEligibility(makeProvider({
            driver_kind: 'opencode',
            auth_status: 'authenticated',
            models: [{id: 'openrouter/auto', display_name: 'OpenRouter Auto'}],
        }))).toEqual({eligible: true, reason: 'eligible'});
    });

    test('filterEligibleProviders preserves stable inventory order', () => {
        const claude = makeProvider({id: 'p1', driver_kind: 'claude'});
        const codexUnauth = makeProvider({id: 'p2', driver_kind: 'codex', auth_status: 'unauthenticated'});
        const codexCustom = makeProvider({
            id: 'p3',
            driver_kind: 'codex',
            auth_status: 'unknown',
            capabilities: {...baseCapabilities, auth_required: false},
        });
        const opencodeReady = makeProvider({
            id: 'p4',
            driver_kind: 'opencode',
            models: [{id: 'openai/gpt-5', display_name: 'GPT-5'}],
        });
        const opencodeEmpty = makeProvider({
            id: 'p5',
            driver_kind: 'opencode',
            models: [],
        });

        expect(
            filterEligibleProviders([claude, codexUnauth, codexCustom, opencodeReady, opencodeEmpty]).map((p) => p.id),
        ).toEqual(['p1', 'p3', 'p4']);
    });
});
