// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import type {
    AgentEnvironment,
    AgentProviderInstance,
    AgentRunDetail,
    AgentRuntimeRequest,
    AgentThread,
} from '@mattermost/types/agent_harness';

import {createSelector} from 'mattermost-redux/selectors/create_selector';
import {getConfig} from 'mattermost-redux/selectors/entities/general';

import type {GlobalState} from 'types/store';
import type {AgentPostStreamState} from 'types/store/agent_harness';

const EMPTY_PROVIDERS: AgentProviderInstance[] = [];
const EMPTY_KEYS: string[] = [];
const EMPTY_REQUESTS: AgentRuntimeRequest[] = [];
const EMPTY_THREADS: AgentThread[] = [];

export function isAgentHarnessEnabled(state: GlobalState): boolean {
    return getConfig(state)?.EnableAgentHarness === 'true';
}

export function getAgentPostStream(state: GlobalState, postId: string): AgentPostStreamState | undefined {
    return state.views?.agentHarness?.streamsByPostId?.[postId];
}

export function getAgentRunDetail(state: GlobalState, runId: string): AgentRunDetail | undefined {
    if (!runId) {
        return undefined;
    }
    return state.views?.agentHarness?.runDetailsByRunId?.[runId];
}

function getRuntimeRequestsById(state: GlobalState) {
    return state.views?.agentHarness?.runtimeRequestsById;
}

export function makeGetRuntimeRequestsForRun() {
    return createSelector(
        'getRuntimeRequestsForRun',
        getRuntimeRequestsById,
        (_state: GlobalState, runId: string) => runId,
        (byId, runId): AgentRuntimeRequest[] => {
            if (!runId || !byId) {
                return EMPTY_REQUESTS;
            }
            const matched = Object.values(byId).
                filter((req) => req.run_id === runId).
                sort((a, b) => a.create_at - b.create_at);
            return matched.length > 0 ? matched : EMPTY_REQUESTS;
        },
    );
}

export const getRuntimeRequestsForRun = makeGetRuntimeRequestsForRun();

export function getAgentEnvironment(state: GlobalState): AgentEnvironment | null {
    return state.views?.agentHarness?.environment ?? null;
}

export function getAgentProviders(state: GlobalState): AgentProviderInstance[] {
    return state.views?.agentHarness?.providers ?? EMPTY_PROVIDERS;
}

export function getAgentSecretKeys(state: GlobalState): string[] {
    return state.views?.agentHarness?.secretKeys ?? EMPTY_KEYS;
}

export function isAgentSecretsSupported(state: GlobalState): boolean {
    return state.views?.agentHarness?.secretsSupported ?? true;
}

function getAgentThreadsById(state: GlobalState) {
    return state.views?.agentHarness?.threadsById;
}

export const getAgentThreads = createSelector(
    'getAgentThreads',
    getAgentThreadsById,
    (byId): AgentThread[] => {
        if (!byId) {
            return EMPTY_THREADS;
        }
        const list = Object.values(byId);
        if (list.length === 0) {
            return EMPTY_THREADS;
        }
        return list.sort((a, b) => b.update_at - a.update_at);
    },
);
