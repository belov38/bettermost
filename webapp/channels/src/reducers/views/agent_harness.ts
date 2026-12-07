// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import type {
    AgentAnnotation,
    AgentEnvironment,
    AgentEnvironmentStatus,
    AgentProviderInstance,
    AgentRun,
    AgentRunDetail,
    AgentRuntimeRequest,
    AgentThread,
    AgentThreadDetail,
    AgentToolCall,
} from '@mattermost/types/agent_harness';

import type {MMReduxAction} from 'mattermost-redux/action_types';
import {UserTypes} from 'mattermost-redux/action_types';

import {ActionTypes} from 'utils/constants';

import type {AgentHarnessViewState, AgentPostStreamState} from 'types/store/agent_harness';

export const initialAgentHarnessState: AgentHarnessViewState = {
    streamsByPostId: {},
    runDetailsByRunId: {},
    runtimeRequestsById: {},
    environment: null,
    providers: [],
    providersLoaded: false,
    providersLoading: false,
    providersError: null,
    providersUpdatedAt: 0,
    providersProbedAt: 0,
    providersWsReceivedAt: 0,
    secretKeys: [],
    secretsSupported: true,
    threadsById: {},
    threadDetailsById: {},
    threadDetailFetchSeqById: {},
    activeThreadsLoaded: false,
    archivedThreadsLoaded: false,
    archivedThreadsLoading: false,
    archivedThreadsError: null,
    threadListFetchSeqByBucket: {active: 0, archived: 0},
    threadUpdatedGenById: {},
    deletedThreadIds: {},
    settledThreadStatusById: {},
    unreadThreadIds: {},
    lastRunOutcomeByThreadId: {},
};

const ACTIVE_RUN_STATUS_SET = new Set(['queued', 'provisioning_environment', 'running', 'waiting_approval', 'waiting_input']);

function toTerminalRunStatus(status: string): 'completed' | 'interrupted' | 'failed' {
    if (status === 'interrupted') {
        return 'interrupted';
    }
    if (status === 'failed') {
        return 'failed';
    }
    return 'completed';
}

function reconcileIncomingRun(
    incoming: AgentRun,
    existing: AgentRun | undefined,
    stream: AgentPostStreamState | undefined,
): AgentRun {
    if (!ACTIVE_RUN_STATUS_SET.has(incoming.status)) {
        return incoming;
    }
    if (stream?.terminalStatus) {
        return {
            ...incoming,
            status: stream.terminalStatus,
            completed_at: incoming.completed_at || stream.updatedAt || Date.now(),
        };
    }
    if (existing && !ACTIVE_RUN_STATUS_SET.has(existing.status)) {
        return {
            ...incoming,
            status: existing.status,
            completed_at: existing.completed_at || incoming.completed_at,
        };
    }
    return incoming;
}

function settleStreamForTerminalRun(
    baseStreams: Record<string, AgentPostStreamState>,
    nextStreams: Record<string, AgentPostStreamState>,
    run: AgentRun,
): Record<string, AgentPostStreamState> {
    if (ACTIVE_RUN_STATUS_SET.has(run.status) || !run.response_post_id) {
        return nextStreams;
    }
    const existingStream = nextStreams[run.response_post_id];
    if (!existingStream) {
        return nextStreams;
    }
    const terminalStatus = toTerminalRunStatus(run.status);
    if (!existingStream.isStreaming && existingStream.terminalStatus === terminalStatus) {
        return nextStreams;
    }
    const copy = nextStreams === baseStreams ? {...baseStreams} : nextStreams;
    copy[run.response_post_id] = {
        ...existingStream,
        isStreaming: false,
        isReasoningDone: true,
        cancelled: terminalStatus === 'interrupted' ? true : existingStream.cancelled,
        terminalStatus,
    };
    return copy;
}

function parseJsonArray<T>(raw: unknown): T[] | undefined {
    if (Array.isArray(raw)) {
        return raw as T[];
    }
    if (typeof raw !== 'string' || !raw.trim()) {
        return undefined;
    }
    try {
        const parsed = JSON.parse(raw);
        return Array.isArray(parsed) ? (parsed as T[]) : undefined;
    } catch {
        return undefined;
    }
}

export default function agentHarness(
    state: AgentHarnessViewState = initialAgentHarnessState,
    action: MMReduxAction,
): AgentHarnessViewState {
    switch (action.type) {
    case UserTypes.LOGOUT_SUCCESS:
        return initialAgentHarnessState;

    case ActionTypes.AGENT_HARNESS_POST_UPDATE: {
        const data = action.data as {
            post_id?: string;
            thread_id?: string;
            run_id?: string;
            run_status?: string;
            next?: string;
            control?: string;
            reasoning?: string;
            tool_call?: string;
            annotations?: string;
        } | undefined;
        const postId = data?.post_id;
        if (!postId) {
            return state;
        }

        const prev: AgentPostStreamState = state.streamsByPostId[postId] ?? {
            postId,
            isReasoningDone: false,
            isStreaming: true,
            cancelled: false,
            updatedAt: Date.now(),
        };

        const control = data.control;
        const threadId = data.thread_id || prev.threadId;
        const runId = data.run_id || prev.runId;
        let isStreaming = prev.isStreaming;
        let cancelled = prev.cancelled;
        let isReasoningDone = prev.isReasoningDone;
        let terminalStatus = prev.terminalStatus;
        let text = prev.text;
        let reasoning = prev.reasoning;
        let toolCalls = prev.toolCalls;
        let annotations = prev.annotations;

        if (typeof data.next === 'string') {
            text = data.next;
        }
        if (typeof data.reasoning === 'string') {
            reasoning = data.reasoning;
        }

        const parsedToolCalls = parseJsonArray<AgentToolCall>(data.tool_call);
        if (parsedToolCalls) {
            toolCalls = parsedToolCalls;
        }

        const parsedAnnotations = parseJsonArray<AgentAnnotation>(data.annotations);
        if (parsedAnnotations) {
            annotations = parsedAnnotations;
        }

        switch (control) {
        case 'start':
            isStreaming = true;
            cancelled = false;
            isReasoningDone = false;
            terminalStatus = undefined;
            text = typeof data.next === 'string' ? data.next : '';
            reasoning = '';
            toolCalls = [];
            annotations = [];
            break;
        case 'continue':
            isStreaming = true;
            cancelled = false;
            terminalStatus = undefined;
            break;
        case 'reasoning_summary':
            isStreaming = true;
            isReasoningDone = false;
            break;
        case 'reasoning_summary_done':
            isReasoningDone = true;
            break;
        case 'end':
            isStreaming = false;
            isReasoningDone = true;
            terminalStatus = data.run_status === 'failed' ? 'failed' : 'completed';
            break;
        case 'cancel':
            isStreaming = false;
            cancelled = true;
            isReasoningDone = true;
            terminalStatus = 'interrupted';
            break;
        default:
            break;
        }

        const nextStreams = {
            ...state.streamsByPostId,
            [postId]: {
                ...prev,
                postId,
                threadId,
                runId,
                terminalStatus,
                text,
                reasoning,
                isReasoningDone,
                isStreaming,
                cancelled,
                toolCalls,
                annotations,
                updatedAt: Date.now(),
            },
        };

        if (control === 'start' && threadId) {
            let nextSettled = state.settledThreadStatusById;
            if (nextSettled && nextSettled[threadId]) {
                nextSettled = {...nextSettled};
                delete nextSettled[threadId];
            }
            let nextUnread = state.unreadThreadIds;
            if (nextUnread && nextUnread[threadId]) {
                nextUnread = {...nextUnread};
                delete nextUnread[threadId];
            }
            let nextOutcomes = state.lastRunOutcomeByThreadId;
            if (nextOutcomes && nextOutcomes[threadId]) {
                nextOutcomes = {...nextOutcomes};
                delete nextOutcomes[threadId];
            }
            const existingThread = state.threadsById[threadId];
            return {
                ...state,
                streamsByPostId: nextStreams,
                settledThreadStatusById: nextSettled,
                unreadThreadIds: nextUnread,
                lastRunOutcomeByThreadId: nextOutcomes,
                threadsById: existingThread ? {
                    ...state.threadsById,
                    [threadId]: {
                        ...existingThread,
                        status: 'running',
                    },
                } : state.threadsById,
                threadUpdatedGenById: {
                    ...state.threadUpdatedGenById,
                    [threadId]: (state.threadUpdatedGenById?.[threadId] ?? 0) + 1,
                },
            };
        }

        // When a stream finishes or cancels, immediately settle any cached run or list-only
        // thread row linked to this response post so sidebar spinners always return to idle.
        if (control === 'end' || control === 'cancel') {
            const settledRunStatus = terminalStatus ?? (control === 'cancel' ? 'interrupted' : 'completed');
            let nextRunDetails = state.runDetailsByRunId;
            let nextThreadDetails = state.threadDetailsById;
            let nextThreads = state.threadsById;
            let nextRequests = state.runtimeRequestsById;
            let nextGenById = state.threadUpdatedGenById;
            let nextSettledById = state.settledThreadStatusById;
            const settledThreadIds = new Set<string>();
            const settledRunIds = new Set<string>();
            if (threadId) {
                settledThreadIds.add(threadId);
            }
            if (runId) {
                settledRunIds.add(runId);
            }

            const matchesRunIdentity = (r: AgentRun) => (
                r.response_post_id === postId || (Boolean(runId) && r.id === runId)
            );
            const matchesRun = (r: AgentRun) => (
                matchesRunIdentity(r) && ACTIVE_RUN_STATUS_SET.has(r.status)
            );

            for (const [cachedRunId, detail] of Object.entries(state.runDetailsByRunId)) {
                if (!detail?.run || !matchesRunIdentity(detail.run)) {
                    continue;
                }
                const isActive = ACTIVE_RUN_STATUS_SET.has(detail.run.status);
                const hasPending = (detail.requests ?? []).some((req) => req?.status === 'pending');
                if (!isActive && !hasPending) {
                    continue;
                }
                if (nextRunDetails === state.runDetailsByRunId) {
                    nextRunDetails = {...state.runDetailsByRunId};
                }
                nextRunDetails[cachedRunId] = {
                    ...detail,
                    run: isActive ? {
                        ...detail.run,
                        status: settledRunStatus,
                        completed_at: detail.run.completed_at || Date.now(),
                    } : detail.run,
                    requests: hasPending ?
                        (detail.requests ?? []).filter((req) => req?.status !== 'pending') :
                        detail.requests,
                };
                settledRunIds.add(cachedRunId);
                if (detail.run.agent_thread_id) {
                    settledThreadIds.add(detail.run.agent_thread_id);
                }
            }

            for (const [cachedThreadId, tDetail] of Object.entries(state.threadDetailsById)) {
                const matchedInDetail = tDetail?.runs?.filter(matchesRun) ?? [];
                for (const r of matchedInDetail) {
                    settledRunIds.add(r.id);
                }
                const hasStalePendingForSettledRun = (tDetail?.pending_requests ?? []).some(
                    (req) => req?.status === 'pending' && settledRunIds.has(req.run_id),
                );
                if (matchedInDetail.length === 0 && !hasStalePendingForSettledRun) {
                    continue;
                }
                if (nextThreadDetails === state.threadDetailsById) {
                    nextThreadDetails = {...state.threadDetailsById};
                }
                nextThreadDetails[cachedThreadId] = {
                    ...tDetail,
                    runs: tDetail.runs.map((r) => (
                        matchesRun(r) ? {
                            ...r,
                            status: settledRunStatus,
                            completed_at: r.completed_at || Date.now(),
                        } : r
                    )),
                    pending_requests: (tDetail.pending_requests ?? []).filter(
                        (req) => !(req?.status === 'pending' && settledRunIds.has(req.run_id)),
                    ),
                };
                settledThreadIds.add(cachedThreadId);
            }

            if (settledRunIds.size > 0) {
                for (const [reqId, req] of Object.entries(state.runtimeRequestsById)) {
                    if (req?.status === 'pending' && settledRunIds.has(req.run_id)) {
                        if (nextRequests === state.runtimeRequestsById) {
                            nextRequests = {...state.runtimeRequestsById};
                        }
                        delete nextRequests[reqId];
                    }
                }
            }

            for (const tid of settledThreadIds) {
                const existingThread = nextThreads[tid];
                const hasPendingReq = Object.values(nextRequests).some(
                    (req) => req.agent_thread_id === tid && req.status === 'pending',
                );
                const nextStatus: 'idle' | 'error' = settledRunStatus === 'failed' ? 'error' : 'idle';
                if (existingThread && !hasPendingReq && existingThread.status !== nextStatus) {
                    if (nextThreads === state.threadsById) {
                        nextThreads = {...state.threadsById};
                    }
                    nextThreads[tid] = {
                        ...existingThread,
                        status: nextStatus,
                    };
                }
                if (!hasPendingReq) {
                    if (nextSettledById === state.settledThreadStatusById) {
                        nextSettledById = {...state.settledThreadStatusById};
                    }
                    nextSettledById![tid] = nextStatus;
                }
                if (nextGenById === state.threadUpdatedGenById) {
                    nextGenById = {...state.threadUpdatedGenById};
                }
                nextGenById![tid] = (nextGenById![tid] ?? 0) + 1;
            }

            let nextUnread = state.unreadThreadIds;
            let nextOutcomes = state.lastRunOutcomeByThreadId;
            for (const tid of settledThreadIds) {
                if (nextOutcomes === state.lastRunOutcomeByThreadId) {
                    nextOutcomes = {...state.lastRunOutcomeByThreadId};
                }
                nextOutcomes![tid] = settledRunStatus;
            }
            if (action.markUnread === true && control === 'end' && settledRunStatus === 'completed') {
                for (const tid of settledThreadIds) {
                    if (!nextUnread?.[tid]) {
                        if (nextUnread === state.unreadThreadIds) {
                            nextUnread = {...state.unreadThreadIds};
                        }
                        nextUnread![tid] = true;
                    }
                }
            } else if (settledRunStatus === 'interrupted' || settledRunStatus === 'failed') {
                for (const tid of settledThreadIds) {
                    if (nextUnread?.[tid]) {
                        if (nextUnread === state.unreadThreadIds) {
                            nextUnread = {...state.unreadThreadIds};
                        }
                        delete nextUnread![tid];
                    }
                }
            }

            return {
                ...state,
                streamsByPostId: nextStreams,
                runtimeRequestsById: nextRequests,
                runDetailsByRunId: nextRunDetails,
                threadDetailsById: nextThreadDetails,
                threadsById: nextThreads,
                threadUpdatedGenById: nextGenById,
                settledThreadStatusById: nextSettledById,
                unreadThreadIds: nextUnread,
                lastRunOutcomeByThreadId: nextOutcomes,
            };
        }

        return {
            ...state,
            streamsByPostId: nextStreams,
        };
    }

    case ActionTypes.AGENT_HARNESS_TOOL_CALL_UPDATE: {
        const data = action.data as {
            post_id?: string;
            tool_call?: string;
        } | undefined;
        const postId = data?.post_id;
        if (!postId) {
            return state;
        }
        const parsedToolCalls = parseJsonArray<AgentToolCall>(data.tool_call);
        if (!parsedToolCalls) {
            return state;
        }
        const existingStream = state.streamsByPostId[postId];
        const prev: AgentPostStreamState = existingStream ?? {
            postId,
            isReasoningDone: false,
            isStreaming: true,
            cancelled: false,
            updatedAt: Date.now(),
        };
        return {
            ...state,
            streamsByPostId: {
                ...state.streamsByPostId,
                [postId]: {
                    ...prev,
                    isStreaming: existingStream ? existingStream.isStreaming : true,
                    toolCalls: parsedToolCalls,
                    updatedAt: Date.now(),
                },
            },
        };
    }

    case ActionTypes.AGENT_HARNESS_RUNTIME_REQUEST_RECEIVED: {
        const request = action.data as AgentRuntimeRequest | undefined;
        if (!request?.id) {
            return state;
        }
        const nextRequests = {
            ...state.runtimeRequestsById,
            [request.id]: request,
        };

        let nextRunDetails = state.runDetailsByRunId;
        const existingRun = state.runDetailsByRunId[request.run_id];
        if (existingRun) {
            const existingIdx = existingRun.requests.findIndex((r) => r.id === request.id);
            const updatedRunRequests = existingIdx >= 0 ?
                existingRun.requests.map((r, i) => (i === existingIdx ? request : r)) :
                [...existingRun.requests, request];
            nextRunDetails = {
                ...state.runDetailsByRunId,
                [request.run_id]: {
                    ...existingRun,
                    requests: updatedRunRequests,
                },
            };
        }

        let nextThreadDetails = state.threadDetailsById;
        const existingThreadDetail = request.agent_thread_id ? state.threadDetailsById[request.agent_thread_id] : undefined;
        if (existingThreadDetail) {
            const filtered = existingThreadDetail.pending_requests.filter((r) => r.id !== request.id);
            const updatedPending = request.status === 'pending' ? [...filtered, request] : filtered;
            nextThreadDetails = {
                ...state.threadDetailsById,
                [request.agent_thread_id]: {
                    ...existingThreadDetail,
                    pending_requests: updatedPending,
                },
            };
        }

        let nextThreads = state.threadsById;
        if (request.agent_thread_id && request.status !== 'pending') {
            const existingThread = state.threadsById[request.agent_thread_id];
            const hasOtherPending = Object.values(nextRequests).some((r) => r.agent_thread_id === request.agent_thread_id && r.status === 'pending');
            if (existingThread && !hasOtherPending && (existingThread.status === 'waiting_approval' || existingThread.status === 'waiting_input')) {
                nextThreads = {
                    ...state.threadsById,
                    [request.agent_thread_id]: {
                        ...existingThread,
                        status: 'running',
                    },
                };
            }
        }

        return {
            ...state,
            threadsById: nextThreads,
            runtimeRequestsById: nextRequests,
            runDetailsByRunId: nextRunDetails,
            threadDetailsById: nextThreadDetails,
        };
    }

    case ActionTypes.AGENT_HARNESS_RUN_DETAIL_RECEIVED: {
        const detail = action.data as AgentRunDetail | undefined;
        if (!detail?.run?.id) {
            return state;
        }
        const threadId = detail.run.agent_thread_id;
        const existingThreadDetail = threadId ? state.threadDetailsById[threadId] : undefined;
        const cachedRunDetailRun = state.runDetailsByRunId[detail.run.id]?.run;
        const cachedThreadDetailRun = existingThreadDetail?.runs?.find((r) => r.id === detail.run.id);
        let existingRun = cachedRunDetailRun ?? cachedThreadDetailRun;
        if (cachedRunDetailRun && !ACTIVE_RUN_STATUS_SET.has(cachedRunDetailRun.status)) {
            existingRun = cachedRunDetailRun;
        } else if (cachedThreadDetailRun && !ACTIVE_RUN_STATUS_SET.has(cachedThreadDetailRun.status)) {
            existingRun = cachedThreadDetailRun;
        }
        const stream = detail.run.response_post_id ? state.streamsByPostId[detail.run.response_post_id] : undefined;
        const reconciledRun = reconcileIncomingRun(detail.run, existingRun, stream);
        const reconciledIsTerminal = !ACTIVE_RUN_STATUS_SET.has(reconciledRun.status);
        const filteredRunRequests = reconciledIsTerminal ?
            (detail.requests ?? []).filter((req) => req?.status !== 'pending') :
            (detail.requests ?? []);
        const reconciledDetail: AgentRunDetail = (reconciledRun === detail.run && filteredRunRequests.length === (detail.requests ?? []).length) ? detail : {
            ...detail,
            run: reconciledRun,
            requests: filteredRunRequests,
        };
        const nextStreams = settleStreamForTerminalRun(state.streamsByPostId, state.streamsByPostId, reconciledRun);

        const nextRequests = {...state.runtimeRequestsById};
        if (reconciledIsTerminal) {
            for (const [reqId, existingReq] of Object.entries(nextRequests)) {
                if (existingReq?.run_id === reconciledRun.id && existingReq.status === 'pending') {
                    delete nextRequests[reqId];
                }
            }
        }
        for (const req of filteredRunRequests) {
            if (req?.id) {
                const existingReq = nextRequests[req.id];
                if (existingReq && existingReq.status !== 'pending' && req.status === 'pending') {
                    continue;
                }
                nextRequests[req.id] = req;
            }
        }
        let nextThreadDetails = state.threadDetailsById;
        if (existingThreadDetail) {
            const runIdx = existingThreadDetail.runs.findIndex((r) => r.id === reconciledRun.id);
            const updatedRuns = runIdx >= 0 ?
                existingThreadDetail.runs.map((r, i) => (i === runIdx ? reconciledRun : r)) :
                [reconciledRun, ...existingThreadDetail.runs];
            const updatedPending = reconciledIsTerminal ?
                (existingThreadDetail.pending_requests ?? []).filter((req) => !(req?.run_id === reconciledRun.id && req.status === 'pending')) :
                existingThreadDetail.pending_requests;
            nextThreadDetails = {
                ...state.threadDetailsById,
                [threadId]: {
                    ...existingThreadDetail,
                    runs: updatedRuns,
                    pending_requests: updatedPending,
                },
            };
        }

        // Per-post run detail fetches do not carry authoritative thread-wide run ordering, so
        // they must never set lastRunOutcomeByThreadId to a terminal outcome (only clear stale
        // outcomes when an active run is observed). Thread-level outcomes come strictly from
        // live WS end/cancel events or fresh AGENT_HARNESS_THREAD_DETAIL_RECEIVED snapshots.
        let nextOutcomesForRun = state.lastRunOutcomeByThreadId;
        if (threadId && !reconciledIsTerminal && nextOutcomesForRun?.[threadId]) {
            nextOutcomesForRun = {...nextOutcomesForRun};
            delete nextOutcomesForRun[threadId];
        }
        return {
            ...state,
            streamsByPostId: nextStreams,
            runtimeRequestsById: nextRequests,
            runDetailsByRunId: {
                ...state.runDetailsByRunId,
                [reconciledRun.id]: reconciledDetail,
            },
            threadDetailsById: nextThreadDetails,
            lastRunOutcomeByThreadId: nextOutcomesForRun,
        };
    }

    case ActionTypes.AGENT_HARNESS_ENVIRONMENT_RECEIVED: {
        const env = action.data as AgentEnvironment | null;
        return {
            ...state,
            environment: env,
        };
    }

    case ActionTypes.AGENT_HARNESS_ENVIRONMENT_STATUS_UPDATED: {
        const data = action.data as {
            environment_id?: string;
            status?: AgentEnvironmentStatus;
            last_heartbeat_at?: number;
            workspace_root?: string;
            providers?: AgentProviderInstance[];
        } | undefined;
        if (!data) {
            return state;
        }
        const nextEnv =
            state.environment && (!data.environment_id || state.environment.id === data.environment_id) ?
                {
                    ...state.environment,
                    status: data.status ?? state.environment.status,
                    last_heartbeat_at: data.last_heartbeat_at ?? state.environment.last_heartbeat_at,
                    workspace_root: data.workspace_root || state.environment.workspace_root,
                } :
                state.environment;
        const nextProviders = Array.isArray(data.providers) ? data.providers : null;
        const now = Date.now();
        return {
            ...state,
            environment: nextEnv,
            providers: nextProviders ?? state.providers,
            providersLoaded: nextProviders ? true : state.providersLoaded,
            providersError: nextProviders ? null : state.providersError,
            providersUpdatedAt: nextProviders ? now : state.providersUpdatedAt,
            providersProbedAt: nextProviders ? now : state.providersProbedAt,
            providersWsReceivedAt: nextProviders ? now : state.providersWsReceivedAt,
        };
    }

    case ActionTypes.AGENT_HARNESS_ENVIRONMENT_DELETED: {
        return {
            ...state,
            environment: null,
            providers: [],
            providersLoaded: false,
            providersLoading: false,
            providersError: null,
            providersUpdatedAt: 0,
            providersProbedAt: 0,
            providersWsReceivedAt: 0,
            secretKeys: [],
        };
    }

    case ActionTypes.AGENT_HARNESS_PROVIDERS_LOADING: {
        return {
            ...state,
            providersLoading: true,
            providersError: null,
        };
    }

    case ActionTypes.AGENT_HARNESS_PROVIDERS_ERROR: {
        const data = action.data as {error?: string} | undefined;
        return {
            ...state,
            providersLoading: false,
            providersError: data?.error || 'Failed to load providers.',
        };
    }

    case ActionTypes.AGENT_HARNESS_PROVIDERS_RECEIVED: {
        const providers = Array.isArray(action.data) ? (action.data as AgentProviderInstance[]) : [];
        const startedAt = typeof (action as {startedAt?: number}).startedAt === 'number' ?
            (action as {startedAt?: number}).startedAt! :
            0;
        const prevMaxUpdateAt = state.providers.reduce((max, p) => Math.max(max, p.update_at || 0), 0);
        const nextMaxUpdateAt = providers.reduce((max, p) => Math.max(max, p.update_at || 0), 0);

        // Ignore stale GET responses that started before a newer WS providers.probed event
        // (even if the WS update cleared the list to [] with max update_at === 0)
        // or carry strictly older server update_at timestamps than the current Redux snapshot.
        const supersededByNewerWs = Boolean(
            startedAt > 0 &&
            state.providersWsReceivedAt &&
            startedAt < state.providersWsReceivedAt,
        );
        const strictlyOlderSnapshot = state.providers.length > 0 && providers.length > 0 && nextMaxUpdateAt < prevMaxUpdateAt;
        if (supersededByNewerWs || strictlyOlderSnapshot) {
            return {
                ...state,
                providersLoaded: true,
                providersLoading: false,
                providersError: null,
            };
        }

        const prevSig = state.providers.map((p) => `${p.id}:${p.status}:${p.auth_status}:${p.models?.length ?? 0}`).join('|');
        const nextSig = providers.map((p) => `${p.id}:${p.status}:${p.auth_status}:${p.models?.length ?? 0}`).join('|');
        const serverInventoryChanged = nextMaxUpdateAt > prevMaxUpdateAt || (nextMaxUpdateAt >= prevMaxUpdateAt && prevSig !== nextSig);
        const now = Date.now();
        return {
            ...state,
            providers,
            providersLoaded: true,
            providersLoading: false,
            providersError: null,
            providersUpdatedAt: now,
            providersProbedAt: serverInventoryChanged ? now : state.providersProbedAt,
        };
    }

    case ActionTypes.AGENT_HARNESS_SECRET_KEYS_RECEIVED: {
        const keys = Array.isArray(action.data) ? (action.data as string[]) : [];
        return {
            ...state,
            secretKeys: keys,
            secretsSupported: true,
        };
    }

    case ActionTypes.AGENT_HARNESS_SECRETS_UNSUPPORTED: {
        return {
            ...state,
            secretKeys: [],
            secretsSupported: false,
        };
    }

    case ActionTypes.AGENT_HARNESS_THREADS_LOADING: {
        const data = action.data as {archived?: boolean} | undefined;
        if (data?.archived) {
            return {
                ...state,
                archivedThreadsLoading: true,
                archivedThreadsError: null,
            };
        }
        return state;
    }

    case ActionTypes.AGENT_HARNESS_THREADS_ERROR: {
        const data = action.data as {archived?: boolean; error?: string} | undefined;
        if (data?.archived) {
            return {
                ...state,
                archivedThreadsLoading: false,
                archivedThreadsError: data.error || 'Failed to load archived threads.',
            };
        }
        return state;
    }

    case ActionTypes.AGENT_HARNESS_THREADS_RECEIVED: {
        const threads = Array.isArray(action.data) ? (action.data as AgentThread[]) : [];
        const isArchivedBucket = action.archived === true;
        const bucketKey: 'active' | 'archived' = isArchivedBucket ? 'archived' : 'active';
        const incomingFetchSeq = typeof action.fetchSeq === 'number' ? action.fetchSeq : undefined;
        const currentSeqs = state.threadListFetchSeqByBucket ?? {active: 0, archived: 0};
        if (incomingFetchSeq !== undefined && incomingFetchSeq < currentSeqs[bucketKey]) {
            return state;
        }

        const reconcileBucketIds = Array.isArray(action.reconcileBucketIds) ?
            new Set<string>(action.reconcileBucketIds as string[]) :
            null;
        const reconcileBucketGenById = (action.reconcileBucketGenById && typeof action.reconcileBucketGenById === 'object') ?
            (action.reconcileBucketGenById as Record<string, number>) :
            {};
        const currentGenById = state.threadUpdatedGenById ?? {};
        const incomingIds = new Set<string>();
        for (const thread of threads) {
            if (thread?.id) {
                incomingIds.add(thread.id);
            }
        }

        const threadsById: Record<string, AgentThread> = {};
        for (const [id, existing] of Object.entries(state.threadsById)) {
            const mutatedDuringFetch = (currentGenById[id] ?? 0) > (reconcileBucketGenById[id] ?? 0);
            if (
                reconcileBucketIds &&
                action.complete === true &&
                reconcileBucketIds.has(id) &&
                !incomingIds.has(id) &&
                !mutatedDuringFetch
            ) {
                continue;
            }
            threadsById[id] = existing;
        }

        let nextSettledStatusById = state.settledThreadStatusById;
        let nextOutcomesForList = state.lastRunOutcomeByThreadId;
        let nextUnreadForList = state.unreadThreadIds;
        for (const thread of threads) {
            if (!thread?.id || state.deletedThreadIds?.[thread.id]) {
                continue;
            }
            const mutatedDuringFetch = (currentGenById[thread.id] ?? 0) > (reconcileBucketGenById[thread.id] ?? 0);
            const settledStatus = nextSettledStatusById?.[thread.id];
            if (mutatedDuringFetch) {
                if (threadsById[thread.id]) {
                    continue;
                }
                threadsById[thread.id] = {
                    ...thread,
                    status: settledStatus ?? 'running',
                };
                continue;
            }
            if (settledStatus) {
                if (thread.status === 'running') {
                    threadsById[thread.id] = {
                        ...thread,
                        status: settledStatus,
                    };
                    continue;
                }
                if (nextSettledStatusById === state.settledThreadStatusById) {
                    nextSettledStatusById = {...state.settledThreadStatusById};
                }
                delete nextSettledStatusById![thread.id];
            }
            threadsById[thread.id] = thread;
            if (thread.status === 'running' || thread.status === 'waiting_approval' || thread.status === 'waiting_input') {
                if (nextOutcomesForList?.[thread.id]) {
                    if (nextOutcomesForList === state.lastRunOutcomeByThreadId) {
                        nextOutcomesForList = {...state.lastRunOutcomeByThreadId};
                    }
                    delete nextOutcomesForList![thread.id];
                }
                if (nextUnreadForList?.[thread.id]) {
                    if (nextUnreadForList === state.unreadThreadIds) {
                        nextUnreadForList = {...state.unreadThreadIds};
                    }
                    delete nextUnreadForList![thread.id];
                }
            }
        }

        const nextSeqs = incomingFetchSeq === undefined ? currentSeqs : {
            ...currentSeqs,
            [bucketKey]: incomingFetchSeq,
        };

        return {
            ...state,
            threadsById,
            activeThreadsLoaded: !isArchivedBucket && action.complete === true ? true : state.activeThreadsLoaded,
            archivedThreadsLoaded: isArchivedBucket && action.complete === true ? true : state.archivedThreadsLoaded,
            archivedThreadsLoading: isArchivedBucket ? false : state.archivedThreadsLoading,
            archivedThreadsError: isArchivedBucket ? null : state.archivedThreadsError,
            threadListFetchSeqByBucket: nextSeqs,
            settledThreadStatusById: nextSettledStatusById,
            lastRunOutcomeByThreadId: nextOutcomesForList,
            unreadThreadIds: nextUnreadForList,
        };
    }

    case ActionTypes.AGENT_HARNESS_THREAD_UPDATED: {
        const payload = action.data as {thread?: AgentThread; action?: string} | undefined;
        const thread = payload?.thread;
        if (!thread?.id) {
            return state;
        }
        const nextGenById = {
            ...state.threadUpdatedGenById,
            [thread.id]: (state.threadUpdatedGenById?.[thread.id] ?? 0) + 1,
        };
        if (payload?.action === 'deleted') {
            const nextThreads = {...state.threadsById};
            delete nextThreads[thread.id];
            const nextDetails = {...state.threadDetailsById};
            delete nextDetails[thread.id];
            const nextSeqs = {...state.threadDetailFetchSeqById};
            delete nextSeqs[thread.id];
            const nextSettled = {...state.settledThreadStatusById};
            delete nextSettled[thread.id];
            const nextUnread = {...state.unreadThreadIds};
            delete nextUnread[thread.id];
            return {
                ...state,
                threadsById: nextThreads,
                threadDetailsById: nextDetails,
                threadDetailFetchSeqById: nextSeqs,
                threadUpdatedGenById: nextGenById,
                deletedThreadIds: {
                    ...state.deletedThreadIds,
                    [thread.id]: true,
                },
                settledThreadStatusById: nextSettled,
                unreadThreadIds: nextUnread,
            };
        }
        if (payload?.action !== 'created' && state.deletedThreadIds?.[thread.id]) {
            return state;
        }
        let nextDeletedIds = state.deletedThreadIds;
        if (payload?.action === 'created' && nextDeletedIds?.[thread.id]) {
            nextDeletedIds = {...nextDeletedIds};
            delete nextDeletedIds[thread.id];
        }
        let nextUnreadForUpdate = state.unreadThreadIds;
        if (thread.archived_at > 0 && nextUnreadForUpdate?.[thread.id]) {
            nextUnreadForUpdate = {...nextUnreadForUpdate};
            delete nextUnreadForUpdate[thread.id];
        }
        const existingDetail = state.threadDetailsById[thread.id];
        return {
            ...state,
            threadsById: {
                ...state.threadsById,
                [thread.id]: thread,
            },
            threadDetailsById: existingDetail ? {
                ...state.threadDetailsById,
                [thread.id]: {
                    ...existingDetail,
                    thread,
                },
            } : state.threadDetailsById,
            threadUpdatedGenById: nextGenById,
            deletedThreadIds: nextDeletedIds,
            unreadThreadIds: nextUnreadForUpdate,
        };
    }

    case ActionTypes.AGENT_HARNESS_THREAD_MARK_UNREAD: {
        const threadId = (action.data as {threadId?: string} | undefined)?.threadId;
        if (!threadId || state.deletedThreadIds?.[threadId] || state.unreadThreadIds?.[threadId]) {
            return state;
        }
        return {
            ...state,
            unreadThreadIds: {
                ...state.unreadThreadIds,
                [threadId]: true,
            },
        };
    }

    case ActionTypes.AGENT_HARNESS_THREAD_MARK_READ: {
        const threadId = (action.data as {threadId?: string} | undefined)?.threadId;
        if (!threadId || !state.unreadThreadIds?.[threadId]) {
            return state;
        }
        const nextUnread = {...state.unreadThreadIds};
        delete nextUnread[threadId];
        return {
            ...state,
            unreadThreadIds: nextUnread,
        };
    }

    case ActionTypes.AGENT_HARNESS_THREAD_DETAIL_RECEIVED: {
        const detail = action.data as AgentThreadDetail | undefined;
        if (!detail?.thread?.id) {
            return state;
        }
        const threadId = detail.thread.id;
        if (state.deletedThreadIds?.[threadId]) {
            return state;
        }
        const incomingFetchSeq = typeof action.fetchSeq === 'number' ? action.fetchSeq : undefined;
        const latestFetchSeq = state.threadDetailFetchSeqById?.[threadId] ?? 0;

        // Ignore out-of-order responses from earlier overlapping fetches so an older snapshot
        // cannot reopen a pending request, resurrect a running status, or overwrite outcomes
        // that a newer list refresh / WS event already reconciled.
        if (incomingFetchSeq !== undefined && incomingFetchSeq < latestFetchSeq) {
            return state;
        }
        const cachedThreadUpdateAt = state.threadsById[threadId]?.update_at ?? 0;
        const detailThreadUpdateAt = detail.thread.update_at ?? 0;
        if (cachedThreadUpdateAt > 0 && detailThreadUpdateAt > 0 && detailThreadUpdateAt < cachedThreadUpdateAt) {
            return state;
        }
        const reconcilePendingIds = Array.isArray(action.reconcilePendingIds) ?
            new Set<string>(action.reconcilePendingIds as string[]) :
            null;
        const authoritativePendingIds = new Set<string>();
        for (const req of detail.pending_requests ?? []) {
            if (req?.id && req.status === 'pending') {
                authoritativePendingIds.add(req.id);
            }
        }
        const nextRequests: Record<string, AgentRuntimeRequest> = {};
        for (const [id, existing] of Object.entries(state.runtimeRequestsById)) {
            // Only prune cached pending requests that were already known when this fetch started,
            // so WebSocket request-open events arriving during the fetch are never dropped.
            if (
                reconcilePendingIds &&
                existing.agent_thread_id === threadId &&
                existing.status === 'pending' &&
                reconcilePendingIds.has(id) &&
                !authoritativePendingIds.has(id)
            ) {
                continue;
            }
            nextRequests[id] = existing;
        }
        const filteredPending: AgentRuntimeRequest[] = [];
        for (const req of detail.pending_requests ?? []) {
            if (!req?.id) {
                continue;
            }
            const existing = nextRequests[req.id];

            // Do not revert a request already resolved via WebSocket back to pending from an older snapshot.
            if (existing && existing.status !== 'pending' && req.status === 'pending') {
                continue;
            }
            nextRequests[req.id] = req;
            if (req.status === 'pending') {
                filteredPending.push(req);
            }
        }
        let nextRunDetails = state.runDetailsByRunId;
        let nextStreams = state.streamsByPostId;
        const existingDetailRunsById = new Map<string, AgentRun>();
        for (const prevRun of state.threadDetailsById[threadId]?.runs ?? []) {
            if (prevRun?.id) {
                existingDetailRunsById.set(prevRun.id, prevRun);
            }
        }

        // Reconcile incoming runs against known terminal streams/cached runs so a late 'running'
        // detail response cannot restart a settled spinner, and settle any still-streaming posts
        // whose runs are already terminal.
        const reconciledRuns: AgentRun[] = (detail.runs ?? []).map((run) => {
            if (!run?.id) {
                return run;
            }
            const existingRun = state.runDetailsByRunId[run.id]?.run ?? existingDetailRunsById.get(run.id);
            const stream = run.response_post_id ? nextStreams[run.response_post_id] : undefined;
            const reconciled = reconcileIncomingRun(run, existingRun, stream);
            nextStreams = settleStreamForTerminalRun(state.streamsByPostId, nextStreams, reconciled);
            if (state.runDetailsByRunId[run.id]) {
                if (nextRunDetails === state.runDetailsByRunId) {
                    nextRunDetails = {...state.runDetailsByRunId};
                }
                const existingCachedRunDetail = state.runDetailsByRunId[run.id];
                const isTerminal = !ACTIVE_RUN_STATUS_SET.has(reconciled.status);
                nextRunDetails[run.id] = {
                    ...existingCachedRunDetail,
                    run: reconciled,
                    requests: isTerminal ?
                        (existingCachedRunDetail.requests ?? []).filter((req) => req?.status !== 'pending') :
                        existingCachedRunDetail.requests,
                };
            }
            return reconciled;
        });

        const terminalRunIds = new Set<string>();
        for (const r of reconciledRuns) {
            if (r?.id && !ACTIVE_RUN_STATUS_SET.has(r.status)) {
                terminalRunIds.add(r.id);
            }
        }
        if (terminalRunIds.size > 0) {
            for (const [reqId, existingReq] of Object.entries(nextRequests)) {
                if (existingReq?.status === 'pending' && terminalRunIds.has(existingReq.run_id)) {
                    delete nextRequests[reqId];
                }
            }
        }
        const finalPending = terminalRunIds.size > 0 ?
            filteredPending.filter((req) => !(req?.status === 'pending' && terminalRunIds.has(req.run_id))) :
            filteredPending;

        let resolvedThreadStatus = detail.thread.status;
        let nextOutcomesForDetail = state.lastRunOutcomeByThreadId;
        if (finalPending.length > 0) {
            resolvedThreadStatus = finalPending[0].kind === 'user_input' ? 'waiting_input' : 'waiting_approval';
            if (nextOutcomesForDetail?.[threadId]) {
                nextOutcomesForDetail = {...nextOutcomesForDetail};
                delete nextOutcomesForDetail[threadId];
            }
        } else if (reconciledRuns.length > 0) {
            const latestRun = [...reconciledRuns].sort((a, b) => (b.create_at ?? 0) - (a.create_at ?? 0))[0];
            if (latestRun) {
                if (ACTIVE_RUN_STATUS_SET.has(latestRun.status)) {
                    resolvedThreadStatus = 'running';
                    if (nextOutcomesForDetail?.[threadId]) {
                        nextOutcomesForDetail = {...nextOutcomesForDetail};
                        delete nextOutcomesForDetail[threadId];
                    }
                } else {
                    const outcome = toTerminalRunStatus(latestRun.status);
                    nextOutcomesForDetail = {
                        ...state.lastRunOutcomeByThreadId,
                        [threadId]: outcome,
                    };
                    resolvedThreadStatus = outcome === 'failed' ? 'error' : 'idle';
                }
            }
        }

        const reconciledThread: AgentThread = resolvedThreadStatus === detail.thread.status ?
            detail.thread :
            {...detail.thread, status: resolvedThreadStatus};

        return {
            ...state,
            streamsByPostId: nextStreams,
            threadsById: {
                ...state.threadsById,
                [threadId]: reconciledThread,
            },
            threadDetailsById: {
                ...state.threadDetailsById,
                [threadId]: {
                    ...detail,
                    thread: reconciledThread,
                    runs: reconciledRuns,
                    pending_requests: finalPending,
                },
            },
            threadDetailFetchSeqById: incomingFetchSeq === undefined ? state.threadDetailFetchSeqById : {
                ...state.threadDetailFetchSeqById,
                [threadId]: incomingFetchSeq,
            },
            runDetailsByRunId: nextRunDetails,
            runtimeRequestsById: nextRequests,
            lastRunOutcomeByThreadId: nextOutcomesForDetail,
        };
    }

    default:
        return state;
    }
}
