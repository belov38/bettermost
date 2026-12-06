// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import type {
    AgentEnvironment,
    AgentProviderInstance,
    AgentRun,
    AgentRunDetail,
    AgentRuntimeMode,
    AgentRuntimeRequest,
    AgentThread,
    AgentThreadDetail,
    AgentThreadStatus,
} from '@mattermost/types/agent_harness';
import type {Channel} from '@mattermost/types/channels';

import {createSelector} from 'mattermost-redux/selectors/create_selector';
import {getConfig} from 'mattermost-redux/selectors/entities/general';

import type {GlobalState} from 'types/store';
import type {AgentPostStreamState} from 'types/store/agent_harness';

const SYSTEM_AGENT_BOT_USERNAME = 'bettermost-agent';
const EMPTY_STRING_SET = new Set<string>();

const getAllChannelsSafe = (state: GlobalState) => state.entities?.channels?.channels;
const getUsersSafe = (state: GlobalState) => state.entities?.users?.profiles;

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
    return state.entities?.general?.config?.EnableAgentHarness === 'true';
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

function isPrivateAgentThread(
    thread: AgentThread,
    channelsById: Record<string, Channel> | undefined,
): boolean {
    if (!thread.channel_id || !channelsById) {
        return true;
    }
    const ch = channelsById[thread.channel_id];
    if (!ch) {
        return true;
    }
    return ch.type === 'D';
}

export const getPrivateAgentThreads = createSelector(
    'getPrivateAgentThreads',
    getAgentThreads,
    getAllChannelsSafe,
    (threads, channelsById): AgentThread[] => {
        if (threads.length === 0) {
            return EMPTY_THREADS;
        }
        const matched = threads.filter((t) => isPrivateAgentThread(t, channelsById));
        return matched.length > 0 ? matched : EMPTY_THREADS;
    },
);

export const getActivePrivateAgentThreads = createSelector(
    'getActivePrivateAgentThreads',
    getPrivateAgentThreads,
    (threads): AgentThread[] => {
        const active = threads.filter((t) => !t.archived_at && !t.delete_at);
        return active.length > 0 ? active : EMPTY_THREADS;
    },
);

export const getArchivedPrivateAgentThreads = createSelector(
    'getArchivedPrivateAgentThreads',
    getPrivateAgentThreads,
    (threads): AgentThread[] => {
        const archived = threads.filter((t) => t.archived_at > 0 && !t.delete_at);
        return archived.length > 0 ? archived : EMPTY_THREADS;
    },
);

export const getSystemAgentBotUserId = createSelector(
    'getSystemAgentBotUserId',
    getUsersSafe,
    getAgentThreads,
    (users, threads): string => {
        if (users) {
            for (const user of Object.values(users)) {
                if (user?.is_bot && user.username === SYSTEM_AGENT_BOT_USERNAME) {
                    return user.id;
                }
            }
        }
        for (const thread of threads) {
            if (thread.bot_user_id) {
                return thread.bot_user_id;
            }
        }
        return '';
    },
);

export const getHiddenAgentDmChannelIds = createSelector(
    'getHiddenAgentDmChannelIds',
    isAgentHarnessEnabled,
    getAllChannelsSafe,
    getSystemAgentBotUserId,
    getAgentThreads,
    (enabled, channelsById, botUserId, threads): Set<string> => {
        if (!enabled || !channelsById) {
            return EMPTY_STRING_SET;
        }
        const botIds = new Set<string>();
        if (botUserId) {
            botIds.add(botUserId);
        }
        for (const thread of threads) {
            if (thread.bot_user_id) {
                botIds.add(thread.bot_user_id);
            }
        }
        if (botIds.size === 0) {
            return EMPTY_STRING_SET;
        }
        const hidden = new Set<string>();
        for (const channel of Object.values(channelsById)) {
            if (!channel || channel.type !== 'D') {
                continue;
            }
            const parts = channel.name.split('__');
            if (parts.length === 2 && (botIds.has(parts[0]) || botIds.has(parts[1]))) {
                hidden.add(channel.id);
            }
        }
        return hidden.size > 0 ? hidden : EMPTY_STRING_SET;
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
        return threads.find((t) =>
            t.root_post_id === rootPostId &&
            (!channelId || t.channel_id === channelId) &&
            !t.delete_at,
        );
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

export function getAgentThreadActiveRun(state: GlobalState, threadId: string): AgentRun | undefined {
    if (!threadId) {
        return undefined;
    }
    const harness = state.views?.agentHarness;
    if (!harness) {
        return undefined;
    }
    const candidates: AgentRun[] = [];
    const seen = new Set<string>();
    const threadDetail = harness.threadDetailsById?.[threadId];
    for (const run of threadDetail?.runs ?? []) {
        if (run?.id && !seen.has(run.id)) {
            seen.add(run.id);
            candidates.push(run);
        }
    }
    for (const detail of Object.values(harness.runDetailsByRunId ?? {})) {
        const run = detail?.run;
        if (run?.id && run.agent_thread_id === threadId && !seen.has(run.id)) {
            seen.add(run.id);
            candidates.push(run);
        }
    }
    candidates.sort((a, b) => (b.create_at ?? 0) - (a.create_at ?? 0));

    const streams = harness.streamsByPostId ?? {};
    const streamingRun = candidates.find((r) => Boolean(r.response_post_id && streams[r.response_post_id]?.isStreaming));
    if (streamingRun) {
        return streamingRun;
    }
    return candidates.find((r) => ACTIVE_RUN_STATUSES.has(r.status));
}

export function getAgentThreadActiveStreamPostId(state: GlobalState, threadId: string): string {
    if (!threadId) {
        return '';
    }
    const activeRun = getAgentThreadActiveRun(state, threadId);
    if (activeRun?.response_post_id) {
        return activeRun.response_post_id;
    }
    const harness = state.views?.agentHarness;
    const streams = harness?.streamsByPostId ?? {};
    const postsById = state.entities?.posts?.posts ?? {};
    for (const [postId, stream] of Object.entries(streams)) {
        if (!stream?.isStreaming) {
            continue;
        }
        const post = postsById[postId];
        const postThreadId = (post?.props as Record<string, unknown> | undefined)?.harness_thread_id ||
            (post?.props as Record<string, unknown> | undefined)?.conversation_id;
        if (postThreadId === threadId) {
            return postId;
        }
    }
    return '';
}

export function getAgentHarnessDefaultRuntimeMode(state: GlobalState): AgentRuntimeMode {
    const raw = (getConfig(state) as Record<string, string | undefined>)?.AgentHarnessDefaultRuntimeMode;
    if (raw === 'approval-required' || raw === 'auto-accept-edits' || raw === 'auto' || raw === 'full-access') {
        return raw;
    }
    return 'full-access';
}

export function makeGetAgentThreadPendingRequests() {
    return createSelector(
        'makeGetAgentThreadPendingRequests',
        (state: GlobalState) => state.views?.agentHarness?.runtimeRequestsById,
        (state: GlobalState, threadId: string) => (threadId ? state.views?.agentHarness?.threadDetailsById?.[threadId]?.pending_requests : undefined),
        (_state: GlobalState, threadId: string) => threadId,
        (runtimeRequestsById, detailPending, threadId): AgentRuntimeRequest[] => {
            if (!threadId) {
                return EMPTY_REQUESTS;
            }
            const merged = new Map<string, AgentRuntimeRequest>();
            for (const req of detailPending ?? []) {
                if (req.status === 'pending') {
                    merged.set(req.id, req);
                }
            }
            for (const req of Object.values(runtimeRequestsById ?? {})) {
                if (req.agent_thread_id === threadId) {
                    if (req.status === 'pending') {
                        merged.set(req.id, req);
                    } else {
                        merged.delete(req.id);
                    }
                }
            }
            if (merged.size === 0) {
                return EMPTY_REQUESTS;
            }
            return Array.from(merged.values()).sort((a, b) => a.create_at - b.create_at);
        },
    );
}

export function getAgentThreadPendingRequests(state: GlobalState, threadId: string): AgentRuntimeRequest[] {
    if (!threadId) {
        return EMPTY_REQUESTS;
    }
    const harness = state.views?.agentHarness;
    if (!harness) {
        return EMPTY_REQUESTS;
    }
    const merged = new Map<string, AgentRuntimeRequest>();
    for (const req of harness.threadDetailsById?.[threadId]?.pending_requests ?? []) {
        if (req.status === 'pending') {
            merged.set(req.id, req);
        }
    }
    for (const req of Object.values(harness.runtimeRequestsById ?? {})) {
        if (req.agent_thread_id === threadId) {
            if (req.status === 'pending') {
                merged.set(req.id, req);
            } else {
                merged.delete(req.id);
            }
        }
    }
    if (merged.size === 0) {
        return EMPTY_REQUESTS;
    }
    return Array.from(merged.values()).sort((a, b) => a.create_at - b.create_at);
}

export function getAgentThreadPendingRequest(state: GlobalState, threadId: string): AgentRuntimeRequest | undefined {
    return getAgentThreadPendingRequests(state, threadId)[0];
}
