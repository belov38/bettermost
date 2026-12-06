// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import type {AgentEnvironment, AgentRuntimeRequest, AgentThread} from '@mattermost/types/agent_harness';

import {UserTypes} from 'mattermost-redux/action_types';

import agentHarnessReducer, {initialAgentHarnessState} from 'reducers/views/agent_harness';

import {ActionTypes} from 'utils/constants';

describe('reducers/views/agent_harness', () => {
    test('handles post streaming lifecycle (start -> reasoning -> text -> tool_call -> end -> cancel)', () => {
        let state = agentHarnessReducer(undefined, {type: '@@INIT'});
        expect(state).toEqual(initialAgentHarnessState);

        state = agentHarnessReducer(state, {
            type: ActionTypes.AGENT_HARNESS_POST_UPDATE,
            data: {post_id: 'post1', control: 'start', next: ''},
        });
        expect(state.streamsByPostId.post1.isStreaming).toBe(true);
        expect(state.streamsByPostId.post1.text).toBe('');

        state = agentHarnessReducer(state, {
            type: ActionTypes.AGENT_HARNESS_POST_UPDATE,
            data: {post_id: 'post1', control: 'reasoning_summary', reasoning: 'Thinking through steps...'},
        });
        expect(state.streamsByPostId.post1.reasoning).toBe('Thinking through steps...');
        expect(state.streamsByPostId.post1.isReasoningDone).toBe(false);

        state = agentHarnessReducer(state, {
            type: ActionTypes.AGENT_HARNESS_POST_UPDATE,
            data: {post_id: 'post1', control: 'reasoning_summary_done'},
        });
        expect(state.streamsByPostId.post1.isReasoningDone).toBe(true);

        state = agentHarnessReducer(state, {
            type: ActionTypes.AGENT_HARNESS_POST_UPDATE,
            data: {
                post_id: 'post1',
                next: 'Hello **world**',
                tool_call: JSON.stringify([{id: 'tc1', name: 'bash', status: 5}]),
            },
        });
        expect(state.streamsByPostId.post1.text).toBe('Hello **world**');
        expect(state.streamsByPostId.post1.toolCalls).toEqual([{id: 'tc1', name: 'bash', status: 5}]);

        state = agentHarnessReducer(state, {
            type: ActionTypes.AGENT_HARNESS_TOOL_CALL_UPDATE,
            data: {
                post_id: 'post1',
                tool_call: JSON.stringify([{id: 'tc1', name: 'bash', status: 4, result: 'ok'}]),
            },
        });
        expect(state.streamsByPostId.post1.toolCalls).toEqual([{id: 'tc1', name: 'bash', status: 4, result: 'ok'}]);

        state = agentHarnessReducer(state, {
            type: ActionTypes.AGENT_HARNESS_POST_UPDATE,
            data: {post_id: 'post1', control: 'end', next: 'Final answer'},
        });
        expect(state.streamsByPostId.post1.isStreaming).toBe(false);
        expect(state.streamsByPostId.post1.cancelled).toBe(false);
        expect(state.streamsByPostId.post1.text).toBe('Final answer');

        state = agentHarnessReducer(state, {
            type: ActionTypes.AGENT_HARNESS_POST_UPDATE,
            data: {post_id: 'post2', control: 'cancel', next: 'Partial'},
        });
        expect(state.streamsByPostId.post2.isStreaming).toBe(false);
        expect(state.streamsByPostId.post2.cancelled).toBe(true);
    });

    test('tracks runtime requests and merges updates into run details', () => {
        const reqPending: AgentRuntimeRequest = {
            id: 'req1',
            run_id: 'run1',
            agent_thread_id: 'th1',
            kind: 'approval',
            status: 'pending',
            payload: {command: 'rm -rf tmp'},
            create_at: 100,
            resolved_at: 0,
        };

        let state = agentHarnessReducer(initialAgentHarnessState, {
            type: ActionTypes.AGENT_HARNESS_RUN_DETAIL_RECEIVED,
            data: {
                run: {id: 'run1', agent_thread_id: 'th1', driver_kind: 'codex', status: 'running', started_at: 1, completed_at: 0, create_at: 1},
                items: [],
                requests: [reqPending],
            },
        });
        expect(state.runtimeRequestsById.req1.status).toBe('pending');

        const reqApproved: AgentRuntimeRequest = {...reqPending, status: 'approved', resolved_at: 200};
        state = agentHarnessReducer(state, {
            type: ActionTypes.AGENT_HARNESS_RUNTIME_REQUEST_RECEIVED,
            data: reqApproved,
        });
        expect(state.runtimeRequestsById.req1.status).toBe('approved');
        expect(state.runDetailsByRunId.run1.requests[0].status).toBe('approved');
    });

    test('handles environment lifecycle, secrets, threads, and logout reset', () => {
        const env: AgentEnvironment = {
            id: 'env1',
            owner_user_id: 'u1',
            name: 'Sandbox',
            provisioner_kind: 'k8s',
            status: 'suspended',
            workspace_root: '/workspace',
            idle_suspend_minutes: 30,
            last_activity_at: 10,
            last_heartbeat_at: 20,
            create_at: 1,
            update_at: 1,
            delete_at: 0,
        };
        const thread: AgentThread = {
            id: 'th1',
            owner_user_id: 'u1',
            environment_id: 'env1',
            channel_id: 'ch1',
            root_post_id: 'rp1',
            bot_user_id: 'bot1',
            title: 'Test Thread',
            title_source: 'user',
            driver_kind: 'codex',
            archived_at: 0,
            create_at: 1,
            update_at: 2,
            delete_at: 0,
        };

        let state = agentHarnessReducer(initialAgentHarnessState, {
            type: ActionTypes.AGENT_HARNESS_ENVIRONMENT_RECEIVED,
            data: env,
        });
        state = agentHarnessReducer(state, {
            type: ActionTypes.AGENT_HARNESS_ENVIRONMENT_STATUS_UPDATED,
            data: {environment_id: 'env1', status: 'ready', last_heartbeat_at: 999},
        });
        expect(state.environment?.status).toBe('ready');
        expect(state.environment?.last_heartbeat_at).toBe(999);

        state = agentHarnessReducer(state, {
            type: ActionTypes.AGENT_HARNESS_SECRET_KEYS_RECEIVED,
            data: ['OPENAI_API_KEY'],
        });
        expect(state.secretKeys).toEqual(['OPENAI_API_KEY']);
        expect(state.secretsSupported).toBe(true);

        state = agentHarnessReducer(state, {
            type: ActionTypes.AGENT_HARNESS_SECRETS_UNSUPPORTED,
        });
        expect(state.secretsSupported).toBe(false);

        state = agentHarnessReducer(state, {
            type: ActionTypes.AGENT_HARNESS_THREAD_UPDATED,
            data: {thread, action: 'updated'},
        });
        expect(state.threadsById.th1.title).toBe('Test Thread');

        state = agentHarnessReducer(state, {
            type: ActionTypes.AGENT_HARNESS_THREAD_DETAIL_RECEIVED,
            data: {
                thread,
                runs: [{id: 'run_t1', agent_thread_id: 'th1', driver_kind: 'codex', status: 'running', started_at: 1, completed_at: 0, create_at: 1}],
                pending_requests: [{
                    id: 'req_t1',
                    run_id: 'run_t1',
                    agent_thread_id: 'th1',
                    kind: 'approval',
                    status: 'pending',
                    create_at: 10,
                    resolved_at: 0,
                }],
            },
        });
        expect(state.threadDetailsById.th1.runs).toHaveLength(1);
        expect(state.threadDetailsById.th1.pending_requests).toHaveLength(1);
        expect(state.runtimeRequestsById.req_t1.status).toBe('pending');

        // Resolving request removes it from threadDetailsById.pending_requests
        state = agentHarnessReducer(state, {
            type: ActionTypes.AGENT_HARNESS_RUNTIME_REQUEST_RECEIVED,
            data: {
                id: 'req_t1',
                run_id: 'run_t1',
                agent_thread_id: 'th1',
                kind: 'approval',
                status: 'approved',
                create_at: 10,
                resolved_at: 20,
            },
        });
        expect(state.threadDetailsById.th1.pending_requests).toHaveLength(0);

        // Reconciles stale pending request known before fetch began while preserving
        // a newly opened WS request, another thread's request, and a mid-fetch WS resolution.
        state = agentHarnessReducer(state, {
            type: ActionTypes.AGENT_HARNESS_RUNTIME_REQUEST_RECEIVED,
            data: {
                id: 'req_stale',
                run_id: 'run_t1',
                agent_thread_id: 'th1',
                kind: 'approval',
                status: 'pending',
                create_at: 30,
                resolved_at: 0,
            },
        });
        state = agentHarnessReducer(state, {
            type: ActionTypes.AGENT_HARNESS_RUNTIME_REQUEST_RECEIVED,
            data: {
                id: 'req_other_thread',
                run_id: 'run_other',
                agent_thread_id: 'th2',
                kind: 'approval',
                status: 'pending',
                create_at: 31,
                resolved_at: 0,
            },
        });

        // Opened via WebSocket AFTER fetch started (not present in reconcilePendingIds)
        state = agentHarnessReducer(state, {
            type: ActionTypes.AGENT_HARNESS_RUNTIME_REQUEST_RECEIVED,
            data: {
                id: 'req_opened_during_fetch',
                run_id: 'run_t1',
                agent_thread_id: 'th1',
                kind: 'approval',
                status: 'pending',
                create_at: 35,
                resolved_at: 0,
            },
        });

        // Resolved via WebSocket during fetch while server snapshot still reports it pending
        state = agentHarnessReducer(state, {
            type: ActionTypes.AGENT_HARNESS_RUNTIME_REQUEST_RECEIVED,
            data: {
                id: 'req_resolved_during_fetch',
                run_id: 'run_t1',
                agent_thread_id: 'th1',
                kind: 'approval',
                status: 'approved',
                create_at: 32,
                resolved_at: 36,
            },
        });
        state = agentHarnessReducer(state, {
            type: ActionTypes.AGENT_HARNESS_THREAD_DETAIL_RECEIVED,
            reconcilePendingIds: ['req_stale'],
            data: {
                thread,
                runs: [],
                pending_requests: [
                    {
                        id: 'req_live',
                        run_id: 'run_t1',
                        agent_thread_id: 'th1',
                        kind: 'approval',
                        status: 'pending',
                        create_at: 40,
                        resolved_at: 0,
                    },
                    {
                        id: 'req_resolved_during_fetch',
                        run_id: 'run_t1',
                        agent_thread_id: 'th1',
                        kind: 'approval',
                        status: 'pending',
                        create_at: 32,
                        resolved_at: 0,
                    },
                ],
            },
        });
        expect(state.runtimeRequestsById.req_stale).toBeUndefined();
        expect(state.runtimeRequestsById.req_live.status).toBe('pending');
        expect(state.runtimeRequestsById.req_opened_during_fetch.status).toBe('pending');
        expect(state.runtimeRequestsById.req_resolved_during_fetch.status).toBe('approved');
        expect(state.threadDetailsById.th1.pending_requests.map((r) => r.id)).toEqual(['req_live']);
        expect(state.runtimeRequestsById.req_other_thread.status).toBe('pending');

        // Overlapping refreshes delivered in reverse order: newer fetchSeq=2 removes req_live,
        // then older fetchSeq=1 (still listing req_live as pending) is ignored and cannot reopen it.
        state = agentHarnessReducer(state, {
            type: ActionTypes.AGENT_HARNESS_THREAD_DETAIL_RECEIVED,
            fetchSeq: 2,
            reconcilePendingIds: ['req_live'],
            data: {
                thread,
                runs: [],
                pending_requests: [],
            },
        });
        expect(state.runtimeRequestsById.req_live).toBeUndefined();
        expect(state.threadDetailsById.th1.pending_requests).toHaveLength(0);

        state = agentHarnessReducer(state, {
            type: ActionTypes.AGENT_HARNESS_THREAD_DETAIL_RECEIVED,
            fetchSeq: 1,
            reconcilePendingIds: ['req_live'],
            data: {
                thread,
                runs: [],
                pending_requests: [
                    {
                        id: 'req_live',
                        run_id: 'run_t1',
                        agent_thread_id: 'th1',
                        kind: 'approval',
                        status: 'pending',
                        create_at: 40,
                        resolved_at: 0,
                    },
                ],
            },
        });
        expect(state.runtimeRequestsById.req_live).toBeUndefined();
        expect(state.threadDetailsById.th1.pending_requests).toHaveLength(0);

        state = agentHarnessReducer(state, {
            type: ActionTypes.AGENT_HARNESS_THREAD_UPDATED,
            data: {thread, action: 'deleted'},
        });
        expect(state.threadsById.th1).toBeUndefined();
        expect(state.threadDetailsById.th1).toBeUndefined();

        state = agentHarnessReducer(state, {
            type: UserTypes.LOGOUT_SUCCESS,
        });
        expect(state).toEqual(initialAgentHarnessState);
    });
});
