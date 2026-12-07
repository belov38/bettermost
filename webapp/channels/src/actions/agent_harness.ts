// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import type {
    AgentEnvironment,
    AgentProviderInstance,
    AgentRun,
    AgentRunDetail,
    AgentRuntimeRequest,
    AgentRuntimeRequestStatus,
    AgentThread,
    AgentThreadCreateRequest,
    AgentThreadDetail,
    AgentThreadPatch,
    AgentTurnStartRequest,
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
    thread_id?: string;
    run_id?: string;
    run_status?: string;
    next?: string;
    control?: string;
    reasoning?: string;
    tool_call?: string;
    annotations?: string;
}): ThunkActionFunc<void> {
    return (dispatch, getState) => {
        const state = getState();
        if (!isAgentHarnessEnabled(state)) {
            return;
        }
        let threadId = data?.thread_id;
        if (!threadId && data?.post_id) {
            const post = state?.entities?.posts?.posts?.[data.post_id];
            const props = post?.props as Record<string, unknown> | undefined;
            const resolved = props?.harness_thread_id || props?.conversation_id;
            if (typeof resolved === 'string' && resolved) {
                threadId = resolved;
            }
        }
        let markUnread = false;
        if (data?.control === 'end' && data?.run_status !== 'failed' && threadId) {
            const pathname = typeof window === 'undefined' ? '' : window.location?.pathname || '';
            const viewingThisThread = pathname.endsWith(`/agents/${threadId}`);
            if (!viewingThisThread) {
                markUnread = true;
            }
        }
        dispatch({
            type: ActionTypes.AGENT_HARNESS_POST_UPDATE,
            data: threadId && threadId !== data?.thread_id ? {...data, thread_id: threadId} : data,
            ...(markUnread ? {markUnread: true} : {}),
        });
    };
}

export function markAgentThreadUnread(threadId: string) {
    return {
        type: ActionTypes.AGENT_HARNESS_THREAD_MARK_UNREAD,
        data: {threadId},
    };
}

export function markAgentThreadRead(threadId: string) {
    return {
        type: ActionTypes.AGENT_HARNESS_THREAD_MARK_READ,
        data: {threadId},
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
        const prevStatus = getState().views?.agentHarness?.environment?.status;
        dispatch({
            type: ActionTypes.AGENT_HARNESS_ENVIRONMENT_STATUS_UPDATED,
            data,
        });
        if (data?.status === 'ready' && prevStatus && prevStatus !== 'ready') {
            dispatch(fetchHarnessThreads(false));
            if (getState().views?.agentHarness?.archivedThreadsLoaded) {
                dispatch(fetchHarnessThreads(true));
            }
        }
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
        const startedAt = Date.now();
        dispatch({type: ActionTypes.AGENT_HARNESS_PROVIDERS_LOADING});
        try {
            const providers = await Client4.listHarnessProviders();
            dispatch({
                type: ActionTypes.AGENT_HARNESS_PROVIDERS_RECEIVED,
                data: providers ?? [],
                startedAt,
            });
            return {data: providers ?? []};
        } catch (error) {
            dispatch({
                type: ActionTypes.AGENT_HARNESS_PROVIDERS_ERROR,
                data: {error: (error as {message?: string})?.message || 'Failed to load providers.'},
            });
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

const THREAD_LIST_PAGE_SIZE = 200;

let threadListFetchSeq = 0;
const inFlightThreadListByBucket: Partial<Record<'active' | 'archived', Promise<{data?: AgentThread[]; error?: unknown}>>> = {};

export function fetchHarnessThreads(archived = false): ActionFuncAsync<AgentThread[]> {
    return async (dispatch, getState) => {
        const bucket: 'active' | 'archived' = archived ? 'archived' : 'active';
        const existingInFlight = inFlightThreadListByBucket[bucket];
        if (existingInFlight) {
            return existingInFlight;
        }

        const fetchSeq = ++threadListFetchSeq;
        const harnessState = getState?.()?.views?.agentHarness;
        const threadsById = harnessState?.threadsById ?? {};
        const mutationGenById = harnessState?.threadUpdatedGenById ?? {};
        const reconcileBucketIds: string[] = [];
        const reconcileBucketGenById: Record<string, number> = {...mutationGenById};
        for (const thread of Object.values(threadsById)) {
            if (!thread?.id || thread.delete_at) {
                continue;
            }
            const isArchivedThread = thread.archived_at > 0;
            if (isArchivedThread === archived) {
                reconcileBucketIds.push(thread.id);
            }
        }

        dispatch({
            type: ActionTypes.AGENT_HARNESS_THREADS_LOADING,
            data: {archived},
        });

        const task = (async (): Promise<{data?: AgentThread[]; error?: unknown}> => {
            try {
                const allThreads: AgentThread[] = [];
                const seenIds = new Set<string>();
                let complete = false;

                for (let page = 0; ; page++) {
                    // eslint-disable-next-line no-await-in-loop
                    const batch = await Client4.listHarnessThreads(archived, page, THREAD_LIST_PAGE_SIZE);
                    const rows = Array.isArray(batch) ? batch : [];
                    let addedThisPage = 0;
                    for (const row of rows) {
                        if (row?.id && !seenIds.has(row.id)) {
                            seenIds.add(row.id);
                            allThreads.push(row);
                            addedThisPage += 1;
                        }
                    }
                    if (rows.length < THREAD_LIST_PAGE_SIZE) {
                        complete = true;
                        break;
                    }
                    if (addedThisPage === 0) {
                        break;
                    }
                }

                dispatch({
                    type: ActionTypes.AGENT_HARNESS_THREADS_RECEIVED,
                    data: allThreads,
                    archived,
                    reconcileBucketIds,
                    reconcileBucketGenById,
                    fetchSeq,
                    complete,
                });
                return {data: allThreads};
            } catch (error) {
                dispatch({
                    type: ActionTypes.AGENT_HARNESS_THREADS_ERROR,
                    data: {
                        archived,
                        error: (error as {message?: string})?.message || 'Failed to load agent threads.',
                    },
                });
                return {error};
            }
        })();

        inFlightThreadListByBucket[bucket] = task;
        task.finally(() => {
            if (inFlightThreadListByBucket[bucket] === task) {
                delete inFlightThreadListByBucket[bucket];
            }
        });
        return task;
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

export function startAgentTurn(threadId: string, req: AgentTurnStartRequest): ActionFuncAsync<AgentRun> {
    return async () => {
        try {
            const run = await Client4.startHarnessTurn(threadId, req);
            return {data: run};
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
