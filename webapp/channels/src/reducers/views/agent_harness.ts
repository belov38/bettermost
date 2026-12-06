// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import type {
    AgentAnnotation,
    AgentEnvironment,
    AgentEnvironmentStatus,
    AgentProviderInstance,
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
    secretKeys: [],
    secretsSupported: true,
    threadsById: {},
    threadDetailsById: {},
};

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
        let isStreaming = prev.isStreaming;
        let cancelled = prev.cancelled;
        let isReasoningDone = prev.isReasoningDone;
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
            text = typeof data.next === 'string' ? data.next : '';
            reasoning = '';
            toolCalls = [];
            annotations = [];
            break;
        case 'continue':
            isStreaming = true;
            cancelled = false;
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
            break;
        case 'cancel':
            isStreaming = false;
            cancelled = true;
            isReasoningDone = true;
            break;
        default:
            break;
        }

        return {
            ...state,
            streamsByPostId: {
                ...state.streamsByPostId,
                [postId]: {
                    ...prev,
                    postId,
                    text,
                    reasoning,
                    isReasoningDone,
                    isStreaming,
                    cancelled,
                    toolCalls,
                    annotations,
                    updatedAt: Date.now(),
                },
            },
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
        const prev: AgentPostStreamState = state.streamsByPostId[postId] ?? {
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

        return {
            ...state,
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
        const nextRequests = {...state.runtimeRequestsById};
        for (const req of detail.requests ?? []) {
            if (req?.id) {
                nextRequests[req.id] = req;
            }
        }
        let nextThreadDetails = state.threadDetailsById;
        const threadId = detail.run.agent_thread_id;
        const existingThreadDetail = threadId ? state.threadDetailsById[threadId] : undefined;
        if (existingThreadDetail) {
            const runIdx = existingThreadDetail.runs.findIndex((r) => r.id === detail.run.id);
            const updatedRuns = runIdx >= 0 ?
                existingThreadDetail.runs.map((r, i) => (i === runIdx ? detail.run : r)) :
                [detail.run, ...existingThreadDetail.runs];
            nextThreadDetails = {
                ...state.threadDetailsById,
                [threadId]: {
                    ...existingThreadDetail,
                    runs: updatedRuns,
                },
            };
        }
        return {
            ...state,
            runtimeRequestsById: nextRequests,
            runDetailsByRunId: {
                ...state.runDetailsByRunId,
                [detail.run.id]: detail,
            },
            threadDetailsById: nextThreadDetails,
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
        return {
            ...state,
            environment: nextEnv,
            providers: Array.isArray(data.providers) ? data.providers : state.providers,
        };
    }

    case ActionTypes.AGENT_HARNESS_ENVIRONMENT_DELETED: {
        return {
            ...state,
            environment: null,
            providers: [],
            secretKeys: [],
        };
    }

    case ActionTypes.AGENT_HARNESS_PROVIDERS_RECEIVED: {
        const providers = Array.isArray(action.data) ? (action.data as AgentProviderInstance[]) : [];
        return {
            ...state,
            providers,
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

    case ActionTypes.AGENT_HARNESS_THREADS_RECEIVED: {
        const threads = Array.isArray(action.data) ? (action.data as AgentThread[]) : [];
        const threadsById = {...state.threadsById};
        for (const thread of threads) {
            if (thread?.id) {
                threadsById[thread.id] = thread;
            }
        }
        return {
            ...state,
            threadsById,
        };
    }

    case ActionTypes.AGENT_HARNESS_THREAD_UPDATED: {
        const payload = action.data as {thread?: AgentThread; action?: string} | undefined;
        const thread = payload?.thread;
        if (!thread?.id) {
            return state;
        }
        if (payload?.action === 'deleted') {
            const nextThreads = {...state.threadsById};
            delete nextThreads[thread.id];
            const nextDetails = {...state.threadDetailsById};
            delete nextDetails[thread.id];
            return {
                ...state,
                threadsById: nextThreads,
                threadDetailsById: nextDetails,
            };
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
        };
    }

    case ActionTypes.AGENT_HARNESS_THREAD_DETAIL_RECEIVED: {
        const detail = action.data as AgentThreadDetail | undefined;
        if (!detail?.thread?.id) {
            return state;
        }
        const nextRequests = {...state.runtimeRequestsById};
        for (const req of detail.pending_requests ?? []) {
            if (req?.id) {
                nextRequests[req.id] = req;
            }
        }
        return {
            ...state,
            threadsById: {
                ...state.threadsById,
                [detail.thread.id]: detail.thread,
            },
            threadDetailsById: {
                ...state.threadDetailsById,
                [detail.thread.id]: detail,
            },
            runtimeRequestsById: nextRequests,
        };
    }

    default:
        return state;
    }
}
