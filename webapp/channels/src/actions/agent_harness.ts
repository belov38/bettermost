// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import type {
    AgentEnvironment,
    AgentProviderInstance,
    AgentRunDetail,
    AgentRuntimeRequest,
    AgentRuntimeRequestStatus,
    AgentThread,
    AgentThreadCreateRequest,
    AgentThreadDetail,
    AgentThreadPatch,
} from '@mattermost/types/agent_harness';

import {Client4} from 'mattermost-redux/client';
import {getCurrentTeam} from 'mattermost-redux/selectors/entities/teams';

import {loadIfNecessaryAndSwitchToChannelById} from 'actions/views/channel';
import {closeRightHandSide, selectPostById} from 'actions/views/rhs';
import {getSelectedPostId} from 'selectors/rhs';
import {isAgentHarnessEnabled} from 'selectors/views/agent_harness';

import {getHistory} from 'utils/browser_history';
import {ActionTypes} from 'utils/constants';

import type {ActionFuncAsync, ThunkActionFunc} from 'types/store';

export function handleAgentPostUpdateEvent(data: {
    post_id?: string;
    next?: string;
    control?: string;
    reasoning?: string;
    tool_call?: string;
    annotations?: string;
}): ThunkActionFunc<void> {
    return (dispatch, getState) => {
        if (!isAgentHarnessEnabled(getState())) {
            return;
        }
        dispatch({
            type: ActionTypes.AGENT_HARNESS_POST_UPDATE,
            data,
        });
    };
}

export function handleAgentToolCallStatusUpdatedEvent(data: {
    post_id?: string;
    control?: string;
    tool_call?: string;
}): ThunkActionFunc<void> {
    return (dispatch, getState) => {
        if (!isAgentHarnessEnabled(getState())) {
            return;
        }
        dispatch({
            type: ActionTypes.AGENT_HARNESS_TOOL_CALL_UPDATE,
            data,
        });
    };
}

export function handleAgentRuntimeRequestEvent(data: {request?: AgentRuntimeRequest}): ThunkActionFunc<void> {
    return (dispatch, getState) => {
        if (!isAgentHarnessEnabled(getState()) || !data?.request) {
            return;
        }
        dispatch({
            type: ActionTypes.AGENT_HARNESS_RUNTIME_REQUEST_RECEIVED,
            data: data.request,
        });
    };
}

export function handleAgentEnvironmentStatusUpdatedEvent(data: {
    environment_id?: string;
    status?: string;
    last_heartbeat_at?: number;
    providers?: AgentProviderInstance[];
}): ThunkActionFunc<void> {
    return (dispatch, getState) => {
        if (!isAgentHarnessEnabled(getState())) {
            return;
        }
        dispatch({
            type: ActionTypes.AGENT_HARNESS_ENVIRONMENT_STATUS_UPDATED,
            data,
        });
    };
}

export function handleAgentThreadUpdatedEvent(data: {thread?: AgentThread; action?: string}): ThunkActionFunc<void> {
    return (dispatch, getState) => {
        if (!isAgentHarnessEnabled(getState()) || !data?.thread) {
            return;
        }
        dispatch({
            type: ActionTypes.AGENT_HARNESS_THREAD_UPDATED,
            data,
        });
    };
}

export function handleAgentConversationUpdatedEvent(data: {conversation_id?: string}): ThunkActionFunc<void> {
    return (dispatch, getState) => {
        if (!isAgentHarnessEnabled(getState()) || !data?.conversation_id) {
            return;
        }
        dispatch(fetchHarnessThreadDetail(data.conversation_id));
    };
}

export function fetchHarnessEnvironment(): ActionFuncAsync<AgentEnvironment> {
    return async (dispatch) => {
        try {
            const env = await Client4.getHarnessEnvironment();
            dispatch({
                type: ActionTypes.AGENT_HARNESS_ENVIRONMENT_RECEIVED,
                data: env,
            });
            return {data: env};
        } catch (error) {
            return {error};
        }
    };
}

export function wakeHarnessEnvironment(): ActionFuncAsync<AgentEnvironment> {
    return async (dispatch) => {
        try {
            const env = await Client4.wakeHarnessEnvironment();
            dispatch({
                type: ActionTypes.AGENT_HARNESS_ENVIRONMENT_RECEIVED,
                data: env,
            });
            return {data: env};
        } catch (error) {
            return {error};
        }
    };
}

export function suspendHarnessEnvironment(force = false): ActionFuncAsync<AgentEnvironment> {
    return async (dispatch) => {
        try {
            const env = await Client4.suspendHarnessEnvironment(force);
            dispatch({
                type: ActionTypes.AGENT_HARNESS_ENVIRONMENT_RECEIVED,
                data: env,
            });
            return {data: env};
        } catch (error) {
            return {error};
        }
    };
}

export function deleteHarnessEnvironment(): ActionFuncAsync<boolean> {
    return async (dispatch) => {
        try {
            await Client4.deleteHarnessEnvironment();
            dispatch({
                type: ActionTypes.AGENT_HARNESS_ENVIRONMENT_DELETED,
            });
            return {data: true};
        } catch (error) {
            return {error};
        }
    };
}

export function recreateHarnessEnvironment(): ActionFuncAsync<AgentEnvironment> {
    return async (dispatch) => {
        try {
            await Client4.deleteHarnessEnvironment();
            dispatch({
                type: ActionTypes.AGENT_HARNESS_ENVIRONMENT_DELETED,
            });
            const freshEnv = await Client4.getHarnessEnvironment();
            dispatch({
                type: ActionTypes.AGENT_HARNESS_ENVIRONMENT_RECEIVED,
                data: freshEnv,
            });
            return {data: freshEnv};
        } catch (error) {
            return {error};
        }
    };
}

export function fetchHarnessSecretKeys(): ActionFuncAsync<string[]> {
    return async (dispatch) => {
        try {
            const res = await Client4.syncHarnessEnvironmentSecrets({}, []);
            const keys = res?.keys ?? [];
            dispatch({
                type: ActionTypes.AGENT_HARNESS_SECRET_KEYS_RECEIVED,
                data: keys,
            });
            return {data: keys};
        } catch (error: any) {
            if (error?.status_code === 501) {
                dispatch({type: ActionTypes.AGENT_HARNESS_SECRETS_UNSUPPORTED});
                return {data: []};
            }
            return {error};
        }
    };
}

export function syncHarnessSecrets(
    set: Record<string, string> = {},
    del: string[] = [],
): ActionFuncAsync<string[]> {
    return async (dispatch) => {
        try {
            const res = await Client4.syncHarnessEnvironmentSecrets(set, del);
            const keys = res?.keys ?? [];
            dispatch({
                type: ActionTypes.AGENT_HARNESS_SECRET_KEYS_RECEIVED,
                data: keys,
            });
            return {data: keys};
        } catch (error: any) {
            if (error?.status_code === 501) {
                dispatch({type: ActionTypes.AGENT_HARNESS_SECRETS_UNSUPPORTED});
            }
            return {error};
        }
    };
}

export function fetchHarnessProviders(): ActionFuncAsync<AgentProviderInstance[]> {
    return async (dispatch) => {
        try {
            const providers = await Client4.listHarnessProviders();
            dispatch({
                type: ActionTypes.AGENT_HARNESS_PROVIDERS_RECEIVED,
                data: providers ?? [],
            });
            return {data: providers ?? []};
        } catch (error) {
            return {error};
        }
    };
}

export function probeHarnessProviders(drivers?: string[]): ActionFuncAsync<boolean> {
    return async () => {
        try {
            await Client4.probeHarnessProviders(drivers);
            return {data: true};
        } catch (error) {
            return {error};
        }
    };
}

export function fetchHarnessThreads(archived = false): ActionFuncAsync<AgentThread[]> {
    return async (dispatch) => {
        try {
            const threads = await Client4.listHarnessThreads(archived);
            dispatch({
                type: ActionTypes.AGENT_HARNESS_THREADS_RECEIVED,
                data: threads ?? [],
            });
            return {data: threads ?? []};
        } catch (error) {
            return {error};
        }
    };
}

export function updateHarnessThread(threadId: string, patch: AgentThreadPatch): ActionFuncAsync<AgentThread> {
    return async (dispatch) => {
        try {
            const updated = await Client4.updateHarnessThread(threadId, patch);
            dispatch({
                type: ActionTypes.AGENT_HARNESS_THREAD_UPDATED,
                data: {thread: updated, action: 'updated'},
            });
            return {data: updated};
        } catch (error) {
            return {error};
        }
    };
}

let threadDetailFetchSeq = 0;

export function fetchHarnessThreadDetail(threadId: string): ActionFuncAsync<AgentThreadDetail> {
    return async (dispatch, getState) => {
        const fetchSeq = ++threadDetailFetchSeq;

        // Snapshot pending request IDs known for this thread before the fetch starts so
        // reconciliation only drops requests that were already cached before this refresh
        // and preserves any new requests opened via WebSocket while the fetch is in flight.
        const runtimeRequestsById = getState?.()?.views?.agentHarness?.runtimeRequestsById ?? {};
        const reconcilePendingIds = Object.values(runtimeRequestsById).
            filter((req) => req?.agent_thread_id === threadId && req.status === 'pending').
            map((req) => req.id);
        try {
            const detail = await Client4.getHarnessThread(threadId);
            dispatch({
                type: ActionTypes.AGENT_HARNESS_THREAD_DETAIL_RECEIVED,
                data: detail,
                reconcilePendingIds,
                fetchSeq,
            });
            return {data: detail};
        } catch (error) {
            return {error};
        }
    };
}

export function createHarnessThread(req: AgentThreadCreateRequest): ActionFuncAsync<AgentThread> {
    return async (dispatch) => {
        try {
            const created = await Client4.createHarnessThread(req);
            dispatch({
                type: ActionTypes.AGENT_HARNESS_THREAD_UPDATED,
                data: {thread: created, action: 'created'},
            });
            return {data: created};
        } catch (error) {
            return {error};
        }
    };
}

export function archiveHarnessThread(threadId: string): ActionFuncAsync<AgentThread> {
    return async (dispatch) => {
        try {
            const archived = await Client4.archiveHarnessThread(threadId);
            dispatch({
                type: ActionTypes.AGENT_HARNESS_THREAD_UPDATED,
                data: {thread: archived, action: 'archived'},
            });
            return {data: archived};
        } catch (error) {
            return {error};
        }
    };
}

export function unarchiveHarnessThread(threadId: string): ActionFuncAsync<AgentThread> {
    return async (dispatch) => {
        try {
            const unarchived = await Client4.unarchiveHarnessThread(threadId);
            dispatch({
                type: ActionTypes.AGENT_HARNESS_THREAD_UPDATED,
                data: {thread: unarchived, action: 'unarchived'},
            });
            return {data: unarchived};
        } catch (error) {
            return {error};
        }
    };
}

export function steerAgentThread(threadId: string, message: string): ActionFuncAsync<boolean> {
    return async () => {
        try {
            await Client4.steerHarnessThread(threadId, message);
            return {data: true};
        } catch (error) {
            return {error};
        }
    };
}

export function getAgentThreadRoute(teamName: string, threadId: string): string {
    return `/${teamName}/agents/${threadId}`;
}

export function getNewAgentThreadRoute(teamName: string): string {
    return `/${teamName}/agents/new`;
}

export function openAgentThread(thread: AgentThread): ActionFuncAsync<boolean> {
    return async (dispatch, getState) => {
        try {
            const state = getState?.();
            const teamName = state ? getCurrentTeam(state)?.name : undefined;
            if (teamName && thread.id) {
                if (thread.root_post_id && state && getSelectedPostId(state) === thread.root_post_id) {
                    dispatch(closeRightHandSide());
                }
                getHistory().push(getAgentThreadRoute(teamName, thread.id));
                return {data: true};
            }
            if (thread.channel_id) {
                await dispatch(loadIfNecessaryAndSwitchToChannelById(thread.channel_id));
            }
            if (thread.root_post_id) {
                await dispatch(selectPostById(thread.root_post_id));
            }
            return {data: true};
        } catch (error) {
            return {error};
        }
    };
}

export function fetchHarnessRunDetail(runId: string): ActionFuncAsync<AgentRunDetail> {
    return async (dispatch) => {
        try {
            const detail = await Client4.getHarnessRun(runId);
            dispatch({
                type: ActionTypes.AGENT_HARNESS_RUN_DETAIL_RECEIVED,
                data: detail,
            });
            return {data: detail};
        } catch (error) {
            return {error};
        }
    };
}

export function respondHarnessRuntimeRequest(
    requestId: string,
    status: Extract<AgentRuntimeRequestStatus, 'approved' | 'rejected' | 'answered'>,
    response?: Record<string, unknown>,
): ActionFuncAsync<AgentRuntimeRequest> {
    return async (dispatch) => {
        try {
            const resolved = await Client4.respondHarnessRuntimeRequest(requestId, status, response);
            dispatch({
                type: ActionTypes.AGENT_HARNESS_RUNTIME_REQUEST_RECEIVED,
                data: resolved,
            });
            return {data: resolved};
        } catch (error) {
            return {error};
        }
    };
}

export function cancelAgentTurn(postId: string, threadId?: string): ActionFuncAsync<boolean> {
    return async () => {
        try {
            if (postId) {
                await Client4.stopAgentPost(postId);
            } else if (threadId) {
                await Client4.interruptHarnessThread(threadId);
            } else {
                return {data: false};
            }
            return {data: true};
        } catch (error) {
            if (postId && threadId) {
                try {
                    await Client4.interruptHarnessThread(threadId);
                    return {data: true};
                } catch (fallbackErr) {
                    return {error: fallbackErr};
                }
            }
            return {error};
        }
    };
}
