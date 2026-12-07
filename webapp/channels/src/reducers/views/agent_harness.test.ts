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

        // Stuck-spinner regression: stream control 'end' settles active cached run immediately
        state = agentHarnessReducer(state, {
            type: ActionTypes.AGENT_HARNESS_RUN_DETAIL_RECEIVED,
            data: {
                run: {
                    id: 'run_spin',
                    agent_thread_id: 'th1',
                    response_post_id: 'post_spin',
                    driver_kind: 'claude',
                    status: 'running',
                    started_at: 100,
                    completed_at: 0,
                    create_at: 100,
                },
                items: [],
                requests: [],
            },
        });
        state = agentHarnessReducer(state, {
            type: ActionTypes.AGENT_HARNESS_POST_UPDATE,
            data: {post_id: 'post_spin', next: 'Done', control: 'end'},
        });
        expect(state.streamsByPostId.post_spin.isStreaming).toBe(false);
        expect(state.runDetailsByRunId.run_spin.run.status).toBe('completed');

        // Delayed list response arriving after an archive mutation cannot resurrect stale active state
        const archivedVersion = {...thread, archived_at: 5000};
        state = agentHarnessReducer(state, {
            type: ActionTypes.AGENT_HARNESS_THREAD_UPDATED,
            data: {thread: archivedVersion, action: 'updated'},
        });
        state = agentHarnessReducer(state, {
            type: ActionTypes.AGENT_HARNESS_THREADS_RECEIVED,
            data: [{...thread, archived_at: 0}],
            archived: false,
            reconcileBucketIds: ['th1'],
            reconcileBucketGenById: {th1: 0},
            fetchSeq: 1,
            complete: true,
        });
        expect(state.threadsById.th1.archived_at).toBe(5000);

        state = agentHarnessReducer(state, {
            type: ActionTypes.AGENT_HARNESS_THREAD_UPDATED,
            data: {thread, action: 'deleted'},
        });
        expect(state.threadsById.th1).toBeUndefined();
        expect(state.threadDetailsById.th1).toBeUndefined();

        // Delayed list fetch started before deletion must not resurrect a deleted thread
        state = agentHarnessReducer(state, {
            type: ActionTypes.AGENT_HARNESS_THREADS_RECEIVED,
            data: [thread],
            archived: false,
            reconcileBucketIds: ['th1'],
            reconcileBucketGenById: {th1: 0},
            fetchSeq: 2,
            complete: true,
        });
        expect(state.threadsById.th1).toBeUndefined();

        state = agentHarnessReducer(state, {
            type: UserTypes.LOGOUT_SUCCESS,
        });
        expect(state).toEqual(initialAgentHarnessState);
    });

    test('settles list-only running rows, reconciles streaming posts on completed detail, and ignores late running detail after end', () => {
        const listRunningThread: AgentThread = {
            id: 'th_live',
            owner_user_id: 'u1',
            environment_id: 'env1',
            channel_id: 'ch1',
            root_post_id: 'root1',
            bot_user_id: 'bot1',
            title: 'Live thread',
            title_source: 'user',
            driver_kind: 'claude',
            provider_instance_id: 'prov1',
            model: 'sonnet',
            runtime_mode: 'full-access',
            interaction_mode: 'default',
            cwd: '/workspace',
            archived_at: 0,
            status: 'running',
            create_at: 100,
            update_at: 100,
            delete_at: 0,
        };

        // 1. List-only running thread (no threadDetail / runDetail cached) settles on end WS with thread_id
        let state = agentHarnessReducer(initialAgentHarnessState, {
            type: ActionTypes.AGENT_HARNESS_THREADS_RECEIVED,
            data: [listRunningThread],
            archived: false,
            fetchSeq: 1,
            complete: true,
        });
        expect(state.threadsById.th_live.status).toBe('running');

        state = agentHarnessReducer(state, {
            type: ActionTypes.AGENT_HARNESS_POST_UPDATE,
            data: {post_id: 'post_live', thread_id: 'th_live', run_id: 'run_live', control: 'end', next: 'Done'},
        });
        expect(state.threadsById.th_live.status).toBe('idle');
        expect(state.streamsByPostId.post_live.isStreaming).toBe(false);
        expect(state.streamsByPostId.post_live.terminalStatus).toBe('completed');

        // 2. Late 'running' thread detail arriving after 'end' cannot restart the spinner
        state = agentHarnessReducer(state, {
            type: ActionTypes.AGENT_HARNESS_THREAD_DETAIL_RECEIVED,
            fetchSeq: 1,
            data: {
                thread: {...listRunningThread, status: 'running'},
                runs: [{
                    id: 'run_live',
                    agent_thread_id: 'th_live',
                    environment_id: 'env1',
                    driver_kind: 'claude',
                    trigger_post_id: 'root1',
                    response_post_id: 'post_live',
                    status: 'running',
                    started_at: 100,
                    completed_at: 0,
                    create_at: 100,
                }],
                pending_requests: [],
            },
        });
        expect(state.threadsById.th_live.status).toBe('idle');
        expect(state.threadDetailsById.th_live.runs[0].status).toBe('completed');

        // 3. Cached streaming post settles when thread detail reports completed run
        let s2 = agentHarnessReducer(initialAgentHarnessState, {
            type: ActionTypes.AGENT_HARNESS_POST_UPDATE,
            data: {post_id: 'post_stream2', thread_id: 'th_live', control: 'start'},
        });
        expect(s2.streamsByPostId.post_stream2.isStreaming).toBe(true);
        s2 = agentHarnessReducer(s2, {
            type: ActionTypes.AGENT_HARNESS_THREAD_DETAIL_RECEIVED,
            fetchSeq: 2,
            data: {
                thread: {...listRunningThread, status: 'idle'},
                runs: [{
                    id: 'run_stream2',
                    agent_thread_id: 'th_live',
                    environment_id: 'env1',
                    driver_kind: 'claude',
                    trigger_post_id: 'root1',
                    response_post_id: 'post_stream2',
                    status: 'completed',
                    started_at: 100,
                    completed_at: 200,
                    create_at: 100,
                }],
                pending_requests: [],
            },
        });
        expect(s2.streamsByPostId.post_stream2.isStreaming).toBe(false);
        expect(s2.streamsByPostId.post_stream2.terminalStatus).toBe('completed');

        // 4. Late run-detail response with status='running' cannot downgrade a run already completed in threadDetailsById
        let s3 = agentHarnessReducer(initialAgentHarnessState, {
            type: ActionTypes.AGENT_HARNESS_THREAD_DETAIL_RECEIVED,
            fetchSeq: 3,
            data: {
                thread: {...listRunningThread, status: 'idle'},
                runs: [{
                    id: 'run_rd_race',
                    agent_thread_id: 'th_live',
                    environment_id: 'env1',
                    driver_kind: 'claude',
                    trigger_post_id: 'root1',
                    response_post_id: 'post_rd_race',
                    status: 'completed',
                    started_at: 100,
                    completed_at: 200,
                    create_at: 100,
                }],
                pending_requests: [],
            },
        });
        s3 = agentHarnessReducer(s3, {
            type: ActionTypes.AGENT_HARNESS_RUN_DETAIL_RECEIVED,
            data: {
                run: {
                    id: 'run_rd_race',
                    agent_thread_id: 'th_live',
                    environment_id: 'env1',
                    driver_kind: 'claude',
                    trigger_post_id: 'root1',
                    response_post_id: 'post_rd_race',
                    status: 'running',
                    started_at: 100,
                    completed_at: 0,
                    create_at: 100,
                },
                items: [],
                requests: [{
                    id: 'req_stale_approval',
                    run_id: 'run_rd_race',
                    agent_thread_id: 'th_live',
                    kind: 'approval',
                    status: 'pending',
                    payload: {},
                    create_at: 100,
                    resolved_at: 0,
                }],
            },
        });
        expect(s3.runDetailsByRunId.run_rd_race.run.status).toBe('completed');
        expect(s3.threadDetailsById.th_live.runs[0].status).toBe('completed');
        expect(s3.runtimeRequestsById.req_stale_approval).toBeUndefined();
        expect(s3.runDetailsByRunId.run_rd_race.requests).toHaveLength(0);

        // 5. Terminal end event arriving BEFORE initial list fetch starts (even when fetch snapshots the bumped gen)
        // preserves idle status while keeping list metadata
        let s4 = agentHarnessReducer(initialAgentHarnessState, {
            type: ActionTypes.AGENT_HARNESS_POST_UPDATE,
            data: {post_id: 'post_early', thread_id: 'th_early', run_id: 'run_early', control: 'end', next: 'Done'},
        });
        const snapshottedGen = s4.threadUpdatedGenById?.th_early ?? 0;
        s4 = agentHarnessReducer(s4, {
            type: ActionTypes.AGENT_HARNESS_THREADS_RECEIVED,
            data: [{...listRunningThread, id: 'th_early', title: 'Early Thread', status: 'running'}],
            archived: false,
            reconcileBucketIds: [],
            reconcileBucketGenById: {th_early: snapshottedGen},
            fetchSeq: 1,
            complete: true,
        });
        expect(s4.threadsById.th_early).toBeDefined();
        expect(s4.threadsById.th_early.title).toBe('Early Thread');
        expect(s4.threadsById.th_early.status).toBe('idle');

        // 6. In-flight thread detail AND in-flight PATCH update cannot restore a deleted thread
        let s5 = agentHarnessReducer(s4, {
            type: ActionTypes.AGENT_HARNESS_THREAD_UPDATED,
            data: {thread: s4.threadsById.th_early, action: 'deleted'},
        });
        expect(s5.threadsById.th_early).toBeUndefined();
        s5 = agentHarnessReducer(s5, {
            type: ActionTypes.AGENT_HARNESS_THREAD_DETAIL_RECEIVED,
            fetchSeq: 99,
            data: {
                thread: {...listRunningThread, id: 'th_early', title: 'Early Thread', status: 'idle'},
                runs: [],
                pending_requests: [],
            },
        });
        expect(s5.threadsById.th_early).toBeUndefined();
        expect(s5.threadDetailsById.th_early).toBeUndefined();

        s5 = agentHarnessReducer(s5, {
            type: ActionTypes.AGENT_HARNESS_THREAD_UPDATED,
            data: {thread: {...listRunningThread, id: 'th_early', title: 'Renamed after delete'}, action: 'updated'},
        });
        expect(s5.threadsById.th_early).toBeUndefined();

        // 7. Pending approval -> terminal 'end' -> late run-detail response clears stale pending approval
        // from BOTH runtimeRequestsById and threadDetailsById[tid].pending_requests
        const pendingApproval: AgentRuntimeRequest = {
            id: 'req_pending_live',
            run_id: 'run_apr',
            agent_thread_id: 'th_live',
            kind: 'approval',
            status: 'pending',
            payload: {},
            create_at: 100,
            resolved_at: 0,
        };
        let s6 = agentHarnessReducer(initialAgentHarnessState, {
            type: ActionTypes.AGENT_HARNESS_THREAD_DETAIL_RECEIVED,
            fetchSeq: 1,
            data: {
                thread: {...listRunningThread, status: 'waiting_approval'},
                runs: [{
                    id: 'run_apr',
                    agent_thread_id: 'th_live',
                    environment_id: 'env1',
                    driver_kind: 'claude',
                    trigger_post_id: 'root1',
                    response_post_id: 'post_apr',
                    status: 'waiting_approval',
                    started_at: 100,
                    completed_at: 0,
                    create_at: 100,
                }],
                pending_requests: [pendingApproval],
            },
        });
        expect(s6.runtimeRequestsById.req_pending_live?.status).toBe('pending');
        expect(s6.threadDetailsById.th_live.pending_requests).toHaveLength(1);

        // Terminal 'end' without run_id (only post_id) followed by late run-detail carrying the stale pending approval
        s6 = agentHarnessReducer(s6, {
            type: ActionTypes.AGENT_HARNESS_POST_UPDATE,
            data: {post_id: 'post_apr', thread_id: 'th_live', control: 'end', next: 'Finished'},
        });
        expect(s6.runtimeRequestsById.req_pending_live).toBeUndefined();
        expect(s6.threadDetailsById.th_live.pending_requests).toHaveLength(0);
        expect(s6.threadsById.th_live.status).toBe('idle');

        s6 = agentHarnessReducer(s6, {
            type: ActionTypes.AGENT_HARNESS_RUN_DETAIL_RECEIVED,
            data: {
                run: {
                    id: 'run_apr',
                    agent_thread_id: 'th_live',
                    environment_id: 'env1',
                    driver_kind: 'claude',
                    trigger_post_id: 'root1',
                    response_post_id: 'post_apr',
                    status: 'waiting_approval',
                    started_at: 100,
                    completed_at: 0,
                    create_at: 100,
                },
                items: [],
                requests: [pendingApproval],
            },
        });
        expect(s6.runDetailsByRunId.run_apr.run.status).toBe('completed');
        expect(s6.runDetailsByRunId.run_apr.requests).toHaveLength(0);
        expect(s6.runtimeRequestsById.req_pending_live).toBeUndefined();
        expect(s6.threadDetailsById.th_live.pending_requests).toHaveLength(0);

        // 8. Run detail with pending approval -> terminal thread detail clears pending approval
        // from runDetailsByRunId[id].requests as well as runtimeRequestsById and pending_requests
        let s7 = agentHarnessReducer(initialAgentHarnessState, {
            type: ActionTypes.AGENT_HARNESS_RUN_DETAIL_RECEIVED,
            data: {
                run: {
                    id: 'run_apr2',
                    agent_thread_id: 'th_live',
                    environment_id: 'env1',
                    driver_kind: 'claude',
                    trigger_post_id: 'root1',
                    response_post_id: 'post_apr2',
                    status: 'waiting_approval',
                    started_at: 100,
                    completed_at: 0,
                    create_at: 100,
                },
                items: [],
                requests: [{
                    ...pendingApproval,
                    id: 'req_pending_run_cache',
                    run_id: 'run_apr2',
                }],
            },
        });
        expect(s7.runDetailsByRunId.run_apr2.requests).toHaveLength(1);
        s7 = agentHarnessReducer(s7, {
            type: ActionTypes.AGENT_HARNESS_THREAD_DETAIL_RECEIVED,
            fetchSeq: 5,
            data: {
                thread: {...listRunningThread, status: 'idle'},
                runs: [{
                    id: 'run_apr2',
                    agent_thread_id: 'th_live',
                    environment_id: 'env1',
                    driver_kind: 'claude',
                    trigger_post_id: 'root1',
                    response_post_id: 'post_apr2',
                    status: 'completed',
                    started_at: 100,
                    completed_at: 200,
                    create_at: 100,
                }],
                pending_requests: [],
            },
        });
        expect(s7.runDetailsByRunId.run_apr2.run.status).toBe('completed');
        expect(s7.runDetailsByRunId.run_apr2.requests).toHaveLength(0);
        expect(s7.runtimeRequestsById.req_pending_run_cache).toBeUndefined();
        expect(s7.threadDetailsById.th_live.pending_requests).toHaveLength(0);

        // 9. Background completion marks thread unread; mark-read or a new start clears it
        let s8 = agentHarnessReducer(initialAgentHarnessState, {
            type: ActionTypes.AGENT_HARNESS_POST_UPDATE,
            data: {post_id: 'post_bg', thread_id: 'th_bg', run_id: 'run_bg', control: 'end', next: 'Done'},
            markUnread: true,
        });
        expect(s8.unreadThreadIds?.th_bg).toBe(true);

        s8 = agentHarnessReducer(s8, {
            type: ActionTypes.AGENT_HARNESS_THREAD_MARK_READ,
            data: {threadId: 'th_bg'},
        });
        expect(s8.unreadThreadIds?.th_bg).toBeUndefined();

        s8 = agentHarnessReducer(s8, {
            type: ActionTypes.AGENT_HARNESS_THREAD_MARK_UNREAD,
            data: {threadId: 'th_bg'},
        });
        expect(s8.unreadThreadIds?.th_bg).toBe(true);

        s8 = agentHarnessReducer(s8, {
            type: ActionTypes.AGENT_HARNESS_POST_UPDATE,
            data: {post_id: 'post_bg2', thread_id: 'th_bg', run_id: 'run_bg2', control: 'start'},
        });
        expect(s8.unreadThreadIds?.th_bg).toBeUndefined();
    });

    test('ignores stale provider GET snapshot older than a newer WS providers.probed update', () => {
        const freshProvider = {
            id: 'p1',
            environment_id: 'env_1',
            driver_kind: 'codex' as const,
            instance_key: 'default',
            display_name: 'Codex',
            enabled: true,
            status: 'ready' as const,
            auth_status: 'authenticated' as const,
            capabilities: {
                supports_steer: true,
                supports_interrupt: true,
                supports_plan_mode: false,
                supports_approvals: true,
                supports_user_input: true,
                supports_reasoning: true,
                supports_resume: true,
                supports_attachments: true,
            },
            models: [],
            update_at: 200,
        };
        const staleProvider = {
            ...freshProvider,
            auth_status: 'unauthenticated' as const,
            update_at: 100,
        };

        let s = agentHarnessReducer(initialAgentHarnessState, {
            type: ActionTypes.AGENT_HARNESS_ENVIRONMENT_STATUS_UPDATED,
            data: {
                environment_id: 'env_1',
                status: 'ready',
                providers: [freshProvider],
            },
        });
        const wsProbedAt = s.providersProbedAt;
        expect(s.providers[0].auth_status).toBe('authenticated');

        // Late GET with older server update_at must NOT revert authenticated -> unauthenticated
        s = agentHarnessReducer(s, {
            type: ActionTypes.AGENT_HARNESS_PROVIDERS_RECEIVED,
            data: [staleProvider],
            startedAt: (wsProbedAt || 0) - 50,
        });
        expect(s.providers[0].auth_status).toBe('authenticated');
        expect(s.providersProbedAt).toBe(wsProbedAt);

        // Empty WS inventory must NOT be overwritten by a late GET that started earlier with a removed provider
        s = agentHarnessReducer(s, {
            type: ActionTypes.AGENT_HARNESS_ENVIRONMENT_STATUS_UPDATED,
            data: {
                environment_id: 'env_1',
                status: 'ready',
                providers: [],
            },
        });
        const emptyWsTs = s.providersWsReceivedAt;
        expect(s.providers).toEqual([]);

        s = agentHarnessReducer(s, {
            type: ActionTypes.AGENT_HARNESS_PROVIDERS_RECEIVED,
            data: [freshProvider],
            startedAt: (emptyWsTs || 0) - 10,
        });
        expect(s.providers).toEqual([]);
    });
});
