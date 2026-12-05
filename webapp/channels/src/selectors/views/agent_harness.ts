// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import type {
    AgentEnvironment,
    AgentProviderInstance,
    AgentRunDetail,
    AgentRuntimeRequest,
    AgentThread,
    AgentThreadDetail,
    AgentThreadStatus,
} from '@mattermost/types/agent_harness';

import {createSelector} from 'mattermost-redux/selectors/create_selector';
import {getConfig} from 'mattermost-redux/selectors/entities/general';

import type {GlobalState} from 'types/store';
import type {AgentPostStreamState} from 'types/store/agent_harness';

const ACTIVE_RUN_STATUSES = new Set<string>([
    'queued',
    'provisioning_environment',
    'running',
    'waiting_approval',
    'waiting_input',
]);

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

export const getActiveAgentThreads = createSelector(
    'getActiveAgentThreads',
    getAgentThreads,
    (threads): AgentThread[] => {
        const active = threads.filter((t) => !t.archived_at && !t.delete_at);
        return active.length > 0 ? active : EMPTY_THREADS;
    },
);

export const getArchivedAgentThreads = createSelector(
    'getArchivedAgentThreads',
    getAgentThreads,
    (threads): AgentThread[] => {
        const archived = threads.filter((t) => t.archived_at > 0 && !t.delete_at);
        return archived.length > 0 ? archived : EMPTY_THREADS;
    },
);

export function getAgentThreadById(state: GlobalState, threadId: string): AgentThread | undefined {
    if (!threadId) {
        return undefined;
    }
    return state.views?.agentHarness?.threadsById?.[threadId];
}

export function getAgentThreadDetail(state: GlobalState, threadId: string): AgentThreadDetail | undefined {
    if (!threadId) {
        return undefined;
    }
    return state.views?.agentHarness?.threadDetailsById?.[threadId];
}

export function getAgentThreadForContext(
    state: GlobalState,
    channelId: string,
    rootPostId?: string,
): AgentThread | undefined {
    const threads = getAgentThreads(state);
    if (threads.length === 0) {
        return undefined;
    }
    if (rootPostId) {
        const byRoot = threads.find((t) => t.root_post_id === rootPostId && !t.delete_at);
        if (byRoot) {
            return byRoot;
        }
    }
    if (!channelId) {
        return undefined;
    }
    const activeInChannel = threads.find((t) => t.channel_id === channelId && !t.archived_at && !t.delete_at);
    if (activeInChannel) {
        return activeInChannel;
    }
    return threads.find((t) => t.channel_id === channelId && !t.delete_at);
}

export function getAgentProviderForThread(
    state: GlobalState,
    thread?: Pick<AgentThread, 'driver_kind' | 'provider_instance_id'>,
): AgentProviderInstance | undefined {
    if (!thread) {
        return undefined;
    }
    const providers = getAgentProviders(state);
    if (providers.length === 0) {
        return undefined;
    }
    if (thread.provider_instance_id) {
        const exact = providers.find((p) => p.id === thread.provider_instance_id);
        if (exact) {
            return exact;
        }
    }
    return providers.find((p) => p.driver_kind === thread.driver_kind);
}

export function getAgentThreadStatus(state: GlobalState, threadId: string): AgentThreadStatus {
    if (!threadId) {
        return 'idle';
    }
    const harness = state.views?.agentHarness;
    if (!harness) {
        return 'idle';
    }

    // 1. Live pending runtime requests take highest priority
    const requests = Object.values(harness.runtimeRequestsById ?? {});
    for (const req of requests) {
        if (req.agent_thread_id === threadId && req.status === 'pending') {
            return req.kind === 'user_input' ? 'waiting_input' : 'waiting_approval';
        }
    }

    // 2. Active streams linked to posts belonging to this thread
    const streams = harness.streamsByPostId ?? {};
    const postsById = state.entities?.posts?.posts ?? {};
    for (const [postId, stream] of Object.entries(streams)) {
        if (!stream?.isStreaming) {
            continue;
        }
        const post = postsById[postId];
        const postThreadId = (post?.props as Record<string, unknown> | undefined)?.harness_thread_id ||
            (post?.props as Record<string, unknown> | undefined)?.conversation_id;
        if (postThreadId === threadId) {
            return 'running';
        }
    }

    // 3. Cached run details for this thread
    const runDetails = Object.values(harness.runDetailsByRunId ?? {}).
        filter((d) => d?.run?.agent_thread_id === threadId).
        sort((a, b) => (b.run.create_at ?? 0) - (a.run.create_at ?? 0));

    // 4. Thread detail (runs + pending_requests)
    const threadDetail = harness.threadDetailsById?.[threadId];
    if (threadDetail?.pending_requests?.some((r) => r.status === 'pending')) {
        const firstPending = threadDetail.pending_requests.find((r) => r.status === 'pending');
        return firstPending?.kind === 'user_input' ? 'waiting_input' : 'waiting_approval';
    }

    const latestRun = runDetails[0]?.run ?? threadDetail?.runs?.[0];
    if (latestRun) {
        if (latestRun.response_post_id && streams[latestRun.response_post_id]?.isStreaming) {
            return 'running';
        }
        if (latestRun.status === 'waiting_approval') {
            return 'waiting_approval';
        }
        if (latestRun.status === 'waiting_input') {
            return 'waiting_input';
        }
        if (ACTIVE_RUN_STATUSES.has(latestRun.status)) {
            return 'running';
        }
        if (latestRun.status === 'failed') {
            return 'error';
        }
    }

    return 'idle';
}

export function isAgentThreadRunning(state: GlobalState, threadId: string): boolean {
    const status = getAgentThreadStatus(state, threadId);
    return status === 'running' || status === 'waiting_approval' || status === 'waiting_input';
}
