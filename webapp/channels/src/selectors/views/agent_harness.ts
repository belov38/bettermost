// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import type {
    AgentEnvironment,
    AgentHarnessAccessMode,
    AgentHarnessUserAccessOverride,
    AgentProviderInstance,
    AgentRun,
    AgentRunDetail,
    AgentRuntimeMode,
    AgentRuntimeRequest,
    AgentSchedule,
    AgentSecretTemplate,
    AgentThread,
    AgentThreadDetail,
    AgentThreadStatus,
} from '@mattermost/types/agent_harness';
import type {Channel} from '@mattermost/types/channels';
import type {UserProfile} from '@mattermost/types/users';

import {createSelector} from 'mattermost-redux/selectors/create_selector';
import {getConfig} from 'mattermost-redux/selectors/entities/general';
import {getCurrentUserId} from 'mattermost-redux/selectors/entities/users';

import {
    filterEligibleProviders,
    resolveThreadProviderExact,
} from 'components/agent_harness/provider_eligibility';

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
const EMPTY_SCHEDULES: AgentSchedule[] = [];
const EMPTY_THREADS: AgentThread[] = [];

export const AGENT_HARNESS_USER_ACCESS_PROP_KEY = 'agent_harness_access';

export function isAgentHarnessServerEnabled(state: GlobalState): boolean {
    return state.entities?.general?.config?.EnableAgentHarness === 'true';
}

export function getAgentHarnessAccessMode(state: GlobalState): AgentHarnessAccessMode {
    const raw = (state.entities?.general?.config?.AgentHarnessAccessMode || '').trim().toLowerCase();
    return raw === 'allowlist' ? 'allowlist' : 'all';
}

export function getUserAgentHarnessAccessOverride(user?: Pick<UserProfile, 'props'> | null): AgentHarnessUserAccessOverride {
    const raw = (user?.props?.[AGENT_HARNESS_USER_ACCESS_PROP_KEY] || '').trim().toLowerCase();
    if (raw === 'enabled' || raw === 'disabled') {
        return raw;
    }
    return 'inherit';
}

export function resolveAgentHarnessAccess(
    serverEnabled: boolean,
    accessMode: AgentHarnessAccessMode,
    override: AgentHarnessUserAccessOverride,
): boolean {
    if (!serverEnabled) {
        return false;
    }
    if (override === 'enabled') {
        return true;
    }
    if (override === 'disabled') {
        return false;
    }
    return accessMode !== 'allowlist';
}

export function isAgentHarnessEnabled(state: GlobalState): boolean {
    if (!isAgentHarnessServerEnabled(state)) {
        return false;
    }
    const currentUserId = state.entities?.users?.currentUserId;
    const currentUser = currentUserId ? state.entities?.users?.profiles?.[currentUserId] : undefined;
    if (currentUser?.is_bot || (currentUser?.delete_at ?? 0) !== 0) {
        return false;
    }
    return resolveAgentHarnessAccess(
        true,
        getAgentHarnessAccessMode(state),
        getUserAgentHarnessAccessOverride(currentUser),
    );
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

export const getEligibleAgentProviders = createSelector(
    'getEligibleAgentProviders',
    getAgentProviders,
    (providers): AgentProviderInstance[] => {
        const eligible = filterEligibleProviders(providers);
        return eligible.length > 0 ? eligible : EMPTY_PROVIDERS;
    },
);

export function areAgentProvidersLoaded(state: GlobalState): boolean {
    return Boolean(state.views?.agentHarness?.providersLoaded);
}

export function areAgentProvidersLoading(state: GlobalState): boolean {
    return Boolean(state.views?.agentHarness?.providersLoading);
}

export function getAgentProvidersError(state: GlobalState): string | null {
    return state.views?.agentHarness?.providersError ?? null;
}

export function getAgentProvidersUpdatedAt(state: GlobalState): number {
    return state.views?.agentHarness?.providersUpdatedAt ?? 0;
}

export function getAgentProvidersProbedAt(state: GlobalState): number {
    return state.views?.agentHarness?.providersProbedAt ?? 0;
}

export function getAgentSecretKeys(state: GlobalState): string[] {
    return state.views?.agentHarness?.secretKeys ?? EMPTY_KEYS;
}

const EMPTY_TEMPLATES: AgentSecretTemplate[] = [];

export function getAgentSecretTemplates(state: GlobalState): AgentSecretTemplate[] {
    return state.views?.agentHarness?.secretTemplates ?? EMPTY_TEMPLATES;
}

export function getAgentSharedEnvKeys(state: GlobalState): string[] {
    return state.views?.agentHarness?.sharedEnvKeys ?? EMPTY_KEYS;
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
        const active = threads.
            filter((t) => !t.archived_at && !t.delete_at).
            sort((a, b) => {
                const diff = (b.update_at || b.create_at) - (a.update_at || a.create_at);
                if (diff !== 0) {
                    return diff;
                }
                return b.id.localeCompare(a.id);
            });
        return active.length > 0 ? active : EMPTY_THREADS;
    },
);

export const getArchivedPrivateAgentThreads = createSelector(
    'getArchivedPrivateAgentThreads',
    getPrivateAgentThreads,
    (threads): AgentThread[] => {
        const archived = threads.
            filter((t) => t.archived_at > 0 && !t.delete_at).
            sort((a, b) => {
                const diff = b.archived_at - a.archived_at;
                if (diff !== 0) {
                    return diff;
                }
                return b.id.localeCompare(a.id);
            });
        return archived.length > 0 ? archived : EMPTY_THREADS;
    },
);

export function isAgentActiveThreadsLoaded(state: GlobalState): boolean {
    return Boolean(state.views?.agentHarness?.activeThreadsLoaded);
}

export function isAgentArchivedThreadsLoaded(state: GlobalState): boolean {
    return Boolean(state.views?.agentHarness?.archivedThreadsLoaded);
}

export function isAgentArchivedThreadsLoading(state: GlobalState): boolean {
    return Boolean(state.views?.agentHarness?.archivedThreadsLoading);
}

export function getAgentArchivedThreadsError(state: GlobalState): string | null {
    return state.views?.agentHarness?.archivedThreadsError ?? null;
}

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
    return resolveThreadProviderExact(getAgentProviders(state), thread);
}

const EMPTY_STATUS_MAP: Record<string, AgentThreadStatus> = {};
const EMPTY_UNREAD_MAP: Record<string, true> = {};
const EMPTY_OUTCOME_MAP: Record<string, 'completed' | 'interrupted' | 'failed'> = {};

export function getUnreadAgentThreadIds(state: GlobalState): Record<string, true> {
    return state.views?.agentHarness?.unreadThreadIds ?? EMPTY_UNREAD_MAP;
}

export function getAgentLastRunOutcomeByThreadId(state: GlobalState): Record<string, 'completed' | 'interrupted' | 'failed'> {
    return state.views?.agentHarness?.lastRunOutcomeByThreadId ?? EMPTY_OUTCOME_MAP;
}

// Queued requests wait behind the run that is executing, so a newer one never represents the thread
// while an older run is active, also when it was cancelled before it started. Between runs, the
// oldest queued request is next.
function pickCurrentRun(runsNewestFirst: AgentRun[]): AgentRun | undefined {
    const latest = runsNewestFirst[0];
    const waitedOnly = (r: AgentRun) => r.status === 'queued' || (!r.started_at && !ACTIVE_RUN_STATUSES.has(r.status));
    if (!latest || !waitedOnly(latest)) {
        return latest;
    }
    const newestStarted = runsNewestFirst.findIndex((r) => !waitedOnly(r));
    const candidates = newestStarted === -1 ? runsNewestFirst : runsNewestFirst.slice(0, newestStarted + 1);
    const active = candidates.filter((r) => ACTIVE_RUN_STATUSES.has(r.status));
    return active.find((r) => r.status !== 'queued') ?? active[active.length - 1] ?? latest;
}

export const getActiveAgentThreadStatuses = createSelector(
    'getActiveAgentThreadStatuses',
    getActivePrivateAgentThreads,
    (state: GlobalState) => state.views?.agentHarness?.runtimeRequestsById,
    (state: GlobalState) => state.views?.agentHarness?.streamsByPostId,
    (state: GlobalState) => state.views?.agentHarness?.runDetailsByRunId,
    (state: GlobalState) => state.views?.agentHarness?.threadDetailsById,
    (state: GlobalState) => state.entities?.posts?.posts,
    (activeThreads, runtimeRequestsById, streamsByPostId, runDetailsByRunId, threadDetailsById, postsById): Record<string, AgentThreadStatus> => {
        if (activeThreads.length === 0) {
            return EMPTY_STATUS_MAP;
        }

        // Pre-index live caches by threadId once in O(R + S + P) so status resolution stays O(1) per thread
        // even with thousands of threads during high-frequency streaming updates.
        const pendingStatusByThreadId = new Map<string, AgentThreadStatus>();
        for (const req of Object.values(runtimeRequestsById ?? {})) {
            if (req?.agent_thread_id && req.status === 'pending' && !pendingStatusByThreadId.has(req.agent_thread_id)) {
                pendingStatusByThreadId.set(
                    req.agent_thread_id,
                    req.kind === 'user_input' ? 'waiting_input' : 'waiting_approval',
                );
            }
        }

        const runDetailsByThreadId = new Map<string, AgentRun[]>();
        for (const detail of Object.values(runDetailsByRunId ?? {})) {
            const r = detail?.run;
            if (!r?.id || !r.agent_thread_id) {
                continue;
            }
            const bucket = runDetailsByThreadId.get(r.agent_thread_id);
            if (bucket) {
                bucket.push(r);
            } else {
                runDetailsByThreadId.set(r.agent_thread_id, [r]);
            }
        }

        const streams = streamsByPostId ?? {};
        const posts = postsById ?? {};
        const activeStreamPostIdsByThreadId = new Map<string, string[]>();
        for (const [postId, stream] of Object.entries(streams)) {
            if (!stream?.isStreaming || stream.terminalStatus) {
                continue;
            }
            const post = posts[postId];
            const postThreadId = stream.threadId ||
                (post?.props as Record<string, unknown> | undefined)?.harness_thread_id ||
                (post?.props as Record<string, unknown> | undefined)?.conversation_id;
            if (typeof postThreadId !== 'string' || !postThreadId) {
                continue;
            }
            const bucket = activeStreamPostIdsByThreadId.get(postThreadId);
            if (bucket) {
                bucket.push(postId);
            } else {
                activeStreamPostIdsByThreadId.set(postThreadId, [postId]);
            }
        }

        const detailsById = threadDetailsById ?? {};
        const map: Record<string, AgentThreadStatus> = {};

        for (const thread of activeThreads) {
            const threadId = thread.id;

            // 1. Pending runtime requests
            const pendingStatus = pendingStatusByThreadId.get(threadId);
            if (pendingStatus) {
                map[threadId] = pendingStatus;
                continue;
            }

            const threadDetail = detailsById[threadId];
            const cachedRunList = runDetailsByThreadId.get(threadId);
            const activeStreamPostIds = activeStreamPostIdsByThreadId.get(threadId);

            // Fast path: no cached details, runs, or active streams for this thread
            if (!threadDetail && !cachedRunList && !activeStreamPostIds) {
                const listStatus = thread.status;
                if (
                    listStatus === 'running' ||
                    listStatus === 'waiting_approval' ||
                    listStatus === 'waiting_input' ||
                    listStatus === 'error'
                ) {
                    map[threadId] = listStatus;
                } else {
                    map[threadId] = 'idle';
                }
                continue;
            }

            // 2. Merge cached runs for this thread
            const runsById = new Map<string, AgentRun>();
            for (const r of threadDetail?.runs ?? []) {
                if (r?.id) {
                    runsById.set(r.id, r);
                }
            }
            if (cachedRunList) {
                for (const r of cachedRunList) {
                    const existing = runsById.get(r.id);
                    if (!existing) {
                        runsById.set(r.id, r);
                        continue;
                    }
                    const existingTerminal = !ACTIVE_RUN_STATUSES.has(existing.status);
                    const incomingTerminal = !ACTIVE_RUN_STATUSES.has(r.status);
                    if (incomingTerminal && !existingTerminal) {
                        runsById.set(r.id, r);
                    } else if (incomingTerminal === existingTerminal && (r.completed_at ?? 0) > (existing.completed_at ?? 0)) {
                        runsById.set(r.id, r);
                    }
                }
            }

            // 3. Active streams not already backed by a terminal run
            if (activeStreamPostIds) {
                const terminalPostIds = new Set<string>();
                for (const r of runsById.values()) {
                    if (r.response_post_id && !ACTIVE_RUN_STATUSES.has(r.status)) {
                        terminalPostIds.add(r.response_post_id);
                    }
                }
                if (activeStreamPostIds.some((pid) => !terminalPostIds.has(pid))) {
                    map[threadId] = 'running';
                    continue;
                }
            }

            // 4. Thread detail pending requests
            if (threadDetail?.pending_requests?.some((r) => r.status === 'pending')) {
                const firstPending = threadDetail.pending_requests.find((r) => r.status === 'pending');
                map[threadId] = firstPending?.kind === 'user_input' ? 'waiting_input' : 'waiting_approval';
                continue;
            }

            // 5. Latest run status
            if (runsById.size > 0) {
                const latestRun = pickCurrentRun(Array.from(runsById.values()).sort((a, b) => (b.create_at ?? 0) - (a.create_at ?? 0)));
                if (latestRun) {
                    const latestIsActive = ACTIVE_RUN_STATUSES.has(latestRun.status);
                    if (
                        latestIsActive &&
                        latestRun.response_post_id &&
                        streams[latestRun.response_post_id]?.isStreaming &&
                        !streams[latestRun.response_post_id]?.terminalStatus
                    ) {
                        map[threadId] = 'running';
                    } else if (latestRun.status === 'waiting_approval') {
                        map[threadId] = 'waiting_approval';
                    } else if (latestRun.status === 'waiting_input') {
                        map[threadId] = 'waiting_input';
                    } else if (latestIsActive) {
                        map[threadId] = 'running';
                    } else if (latestRun.status === 'failed') {
                        map[threadId] = 'error';
                    } else {
                        map[threadId] = 'idle';
                    }
                    continue;
                }
            }

            const listStatus = thread.status;
            if (
                listStatus === 'running' ||
                listStatus === 'waiting_approval' ||
                listStatus === 'waiting_input' ||
                listStatus === 'error'
            ) {
                map[threadId] = listStatus;
            } else {
                map[threadId] = 'idle';
            }
        }

        return map;
    },
);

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

    // 2. Merge cached runDetails + threadDetail runs by run ID, preferring terminal/fresher status
    // so a stale runDetailsByRunId entry can never shadow a completed threadDetail run.
    const runsById = new Map<string, AgentRun>();
    const threadDetail = harness.threadDetailsById?.[threadId];
    for (const r of threadDetail?.runs ?? []) {
        if (r?.id) {
            runsById.set(r.id, r);
        }
    }
    for (const d of Object.values(harness.runDetailsByRunId ?? {})) {
        const r = d?.run;
        if (!r?.id || r.agent_thread_id !== threadId) {
            continue;
        }
        const existing = runsById.get(r.id);
        if (!existing) {
            runsById.set(r.id, r);
            continue;
        }
        const existingTerminal = !ACTIVE_RUN_STATUSES.has(existing.status);
        const incomingTerminal = !ACTIVE_RUN_STATUSES.has(r.status);
        if (incomingTerminal && !existingTerminal) {
            runsById.set(r.id, r);
        } else if (incomingTerminal === existingTerminal && (r.completed_at ?? 0) > (existing.completed_at ?? 0)) {
            runsById.set(r.id, r);
        }
    }

    const terminalResponsePostIds = new Set<string>();
    for (const r of runsById.values()) {
        if (r.response_post_id && !ACTIVE_RUN_STATUSES.has(r.status)) {
            terminalResponsePostIds.add(r.response_post_id);
        }
    }

    // 3. Active streams linked to posts belonging to this thread (ignoring any post whose run is already terminal)
    const streams = harness.streamsByPostId ?? {};
    const postsById = state.entities?.posts?.posts ?? {};
    for (const [postId, stream] of Object.entries(streams)) {
        if (!stream?.isStreaming || stream.terminalStatus || terminalResponsePostIds.has(postId)) {
            continue;
        }
        const post = postsById[postId];
        const postThreadId = stream.threadId ||
            (post?.props as Record<string, unknown> | undefined)?.harness_thread_id ||
            (post?.props as Record<string, unknown> | undefined)?.conversation_id;
        if (postThreadId === threadId) {
            return 'running';
        }
    }

    // 4. Thread detail pending requests
    if (threadDetail?.pending_requests?.some((r) => r.status === 'pending')) {
        const firstPending = threadDetail.pending_requests.find((r) => r.status === 'pending');
        return firstPending?.kind === 'user_input' ? 'waiting_input' : 'waiting_approval';
    }

    const sortedRuns = Array.from(runsById.values()).sort((a, b) => (b.create_at ?? 0) - (a.create_at ?? 0));
    const latestRun = pickCurrentRun(sortedRuns);
    if (latestRun) {
        const latestIsActive = ACTIVE_RUN_STATUSES.has(latestRun.status);
        if (
            latestIsActive &&
            latestRun.response_post_id &&
            streams[latestRun.response_post_id]?.isStreaming &&
            !streams[latestRun.response_post_id]?.terminalStatus
        ) {
            return 'running';
        }
        if (latestRun.status === 'waiting_approval') {
            return 'waiting_approval';
        }
        if (latestRun.status === 'waiting_input') {
            return 'waiting_input';
        }
        if (latestIsActive) {
            return 'running';
        }
        if (latestRun.status === 'failed') {
            return 'error';
        }
        return 'idle';
    }

    // 5. Cold-load fallback: use server-computed status returned with the thread list row
    // when neither threadDetail nor runDetails has been fetched yet for this thread.
    const listStatus = harness.threadsById?.[threadId]?.status;
    if (
        !threadDetail &&
        listStatus &&
        (listStatus === 'running' || listStatus === 'waiting_approval' || listStatus === 'waiting_input' || listStatus === 'error')
    ) {
        return listStatus;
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
    return pickCurrentRun(candidates.filter((r) => ACTIVE_RUN_STATUSES.has(r.status)));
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
    const raw = getConfig(state)?.AgentHarnessDefaultRuntimeMode;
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

function getScheduleSortBucket(schedule: AgentSchedule): number {
    if (schedule.enabled && Boolean(schedule.last_error?.trim())) {
        return 0; // Needs attention
    }
    if (schedule.enabled) {
        return 1; // Active
    }
    return 2; // Paused
}

function getScheduleSortLabel(schedule: AgentSchedule): string {
    return (schedule.title || schedule.prompt || '').trim().toLocaleLowerCase();
}

export const getAgentSchedules = createSelector(
    'getAgentSchedules',
    (state: GlobalState) => state.views?.agentHarness?.schedulesById,
    (state: GlobalState) => state.views?.agentHarness?.schedulesUserId,
    getCurrentUserId,
    (byId, schedulesUserId, currentUserId): AgentSchedule[] => {
        if (!byId) {
            return EMPTY_SCHEDULES;
        }
        if (currentUserId && schedulesUserId && schedulesUserId !== currentUserId) {
            return EMPTY_SCHEDULES;
        }
        const items = Object.values(byId).filter((s) => s && !s.delete_at && (!currentUserId || !s.user_id || s.user_id === currentUserId));
        if (items.length === 0) {
            return EMPTY_SCHEDULES;
        }
        return items.sort((a, b) => {
            const bucketDiff = getScheduleSortBucket(a) - getScheduleSortBucket(b);
            if (bucketDiff !== 0) {
                return bucketDiff;
            }
            const labelDiff = getScheduleSortLabel(a).localeCompare(getScheduleSortLabel(b));
            if (labelDiff !== 0) {
                return labelDiff;
            }
            return (a.id || '').localeCompare(b.id || '');
        });
    },
);

export function areAgentSchedulesLoaded(state: GlobalState): boolean {
    const harness = state.views?.agentHarness;
    if (!harness?.schedulesLoaded) {
        return false;
    }
    const currentUserId = getCurrentUserId(state);
    if (currentUserId && harness.schedulesUserId && harness.schedulesUserId !== currentUserId) {
        return false;
    }
    return true;
}

export function areAgentSchedulesLoading(state: GlobalState): boolean {
    return Boolean(state.views?.agentHarness?.schedulesLoading);
}

export function getAgentSchedulesError(state: GlobalState): string | null {
    return state.views?.agentHarness?.schedulesError ?? null;
}

export type AgentSchedulesSummary = {
    total: number;
    active: number;
    paused: number;
    needsAttentionCount: number;
    loaded: boolean;
};

export const getAgentSchedulesSummary = createSelector(
    'getAgentSchedulesSummary',
    getAgentSchedules,
    areAgentSchedulesLoaded,
    (schedules, loaded): AgentSchedulesSummary => {
        let active = 0;
        let paused = 0;
        let needsAttentionCount = 0;
        for (const s of schedules) {
            if (s.enabled) {
                active += 1;
                if (s.last_error?.trim()) {
                    needsAttentionCount += 1;
                }
            } else {
                paused += 1;
            }
        }
        return {
            total: schedules.length,
            active,
            paused,
            needsAttentionCount,
            loaded,
        };
    },
);
