// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import type {AgentEnvironment, AgentRuntimeRequest, AgentSchedule, AgentThread} from '@mattermost/types/agent_harness';

import {UserTypes} from 'mattermost-redux/action_types';

import {createAgentScheduleAction, fetchAgentSchedules} from 'actions/agent_harness';
import agentHarnessReducer, {
    AGENT_HARNESS_STREAM_SNAPSHOT_RECEIVED,
    AGENT_HARNESS_STREAM_SNAPSHOT_UNAVAILABLE,
    type AgentPostStreamStateWithSeq,
    initialAgentHarnessState,
} from 'reducers/views/agent_harness';
import {getVisibleStaticPages} from 'selectors/lhs';
import {getAgentSchedules, getAgentSchedulesSummary} from 'selectors/views/agent_harness';

import * as scheduleApi from 'components/agent_harness/automations/schedule_api';

import {ActionTypes} from 'utils/constants';

import type {GlobalState} from 'types/store';
import {LhsPage} from 'types/store/lhs';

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
            data: {environment_id: 'env1', status: 'ready', last_heartbeat_at: 999, status_revision: 3},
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

    test('tracks lastSeq, appends incremental deltas strictly when seq > lastSeq, and handles snapshot resync', () => {
        let state = agentHarnessReducer(initialAgentHarnessState, {
            type: ActionTypes.AGENT_HARNESS_POST_UPDATE,
            data: {post_id: 'post_seq', run_id: 'run_seq', thread_id: 'th_seq', control: 'start', seq: 1},
        });
        expect((state.streamsByPostId.post_seq as AgentPostStreamStateWithSeq).lastSeq).toBe(1);
        expect(state.streamsByPostId.post_seq.text).toBe('');

        state = agentHarnessReducer(state, {
            type: ActionTypes.AGENT_HARNESS_POST_UPDATE,
            data: {post_id: 'post_seq', control: 'reasoning_summary', reasoning_delta: 'Checking ', seq: 2},
        });
        state = agentHarnessReducer(state, {
            type: ActionTypes.AGENT_HARNESS_POST_UPDATE,
            data: {post_id: 'post_seq', control: 'reasoning_summary', reasoning_delta: 'files.', seq: 3},
        });
        expect(state.streamsByPostId.post_seq.reasoning).toBe('Checking files.');
        expect((state.streamsByPostId.post_seq as AgentPostStreamStateWithSeq).lastSeq).toBe(3);

        state = agentHarnessReducer(state, {
            type: ActionTypes.AGENT_HARNESS_POST_UPDATE,
            data: {post_id: 'post_seq', delta: 'Hello ', seq: 4},
        });
        state = agentHarnessReducer(state, {
            type: ActionTypes.AGENT_HARNESS_POST_UPDATE,
            data: {post_id: 'post_seq', delta: 'world', seq: 5},
        });
        expect(state.streamsByPostId.post_seq.text).toBe('Hello world');
        expect((state.streamsByPostId.post_seq as AgentPostStreamStateWithSeq).lastSeq).toBe(5);

        // Duplicate (seq === lastSeq) and out-of-order (seq < lastSeq) deltas are ignored
        const beforeDup = state;
        state = agentHarnessReducer(state, {
            type: ActionTypes.AGENT_HARNESS_POST_UPDATE,
            data: {post_id: 'post_seq', delta: 'world', seq: 5},
        });
        expect(state).toBe(beforeDup);

        state = agentHarnessReducer(state, {
            type: ActionTypes.AGENT_HARNESS_POST_UPDATE,
            data: {post_id: 'post_seq', delta: 'stale', seq: 3},
        });
        expect(state).toBe(beforeDup);
        expect(state.streamsByPostId.post_seq.text).toBe('Hello world');

        // Full snapshot replacement advances lastSeq and replaces text/reasoning/workLogEntries
        state = agentHarnessReducer(state, {
            type: AGENT_HARNESS_STREAM_SNAPSHOT_RECEIVED,
            data: {
                run_id: 'run_seq',
                thread_id: 'th_seq',
                post_id: 'post_seq',
                seq: 10,
                full_text: 'Hello world from resync',
                reasoning_text: 'Resynced thought',
                work_log_entries: [{id: 'w1', kind: 'tool_call', name: 'read_file', status: 'completed'}],
                status: 'running',
                is_streaming: true,
            },
        });
        const snapStream = state.streamsByPostId.post_seq as AgentPostStreamStateWithSeq;
        expect(snapStream.text).toBe('Hello world from resync');
        expect(snapStream.reasoning).toBe('Resynced thought');
        expect(snapStream.lastSeq).toBe(10);
        expect(snapStream.isStreaming).toBe(true);
        expect(snapStream.workLogEntries).toHaveLength(1);

        // Subsequent delta with seq > 10 appends cleanly; stale snapshot with seq < 10 is ignored
        state = agentHarnessReducer(state, {
            type: ActionTypes.AGENT_HARNESS_POST_UPDATE,
            data: {post_id: 'post_seq', delta: '!', seq: 11},
        });
        expect(state.streamsByPostId.post_seq.text).toBe('Hello world from resync!');

        state = agentHarnessReducer(state, {
            type: AGENT_HARNESS_STREAM_SNAPSHOT_RECEIVED,
            data: {
                run_id: 'run_seq',
                post_id: 'post_seq',
                seq: 8,
                full_text: 'Older snapshot',
                status: 'running',
                is_streaming: true,
            },
        });
        expect(state.streamsByPostId.post_seq.text).toBe('Hello world from resync!');
        expect((state.streamsByPostId.post_seq as AgentPostStreamStateWithSeq).lastSeq).toBe(11);
    });

    test('clears stuck streaming spinners on terminal run/thread detail across completed, failed, canceled, and interrupted', () => {
        // 1. Run detail matched via runId even without response_post_id settles canceled -> interrupted
        let state = agentHarnessReducer(initialAgentHarnessState, {
            type: ActionTypes.AGENT_HARNESS_POST_UPDATE,
            data: {post_id: 'post_sleep_1', run_id: 'run_sleep_1', thread_id: 'th_sleep', control: 'start', seq: 1},
        });
        expect(state.streamsByPostId.post_sleep_1.isStreaming).toBe(true);

        state = agentHarnessReducer(state, {
            type: ActionTypes.AGENT_HARNESS_RUN_DETAIL_RECEIVED,
            data: {
                run: {
                    id: 'run_sleep_1',
                    agent_thread_id: 'th_sleep',
                    driver_kind: 'claude',
                    status: 'canceled',
                    started_at: 100,
                    completed_at: 200,
                    create_at: 100,
                },
                items: [],
                requests: [],
            },
        });
        expect(state.streamsByPostId.post_sleep_1.isStreaming).toBe(false);
        expect(state.streamsByPostId.post_sleep_1.cancelled).toBe(true);
        expect(state.streamsByPostId.post_sleep_1.terminalStatus).toBe('interrupted');

        // 2. Thread detail with settled thread clears stuck threadId stream even if run has different/missing post id
        let s2 = agentHarnessReducer(initialAgentHarnessState, {
            type: ActionTypes.AGENT_HARNESS_POST_UPDATE,
            data: {post_id: 'post_sleep_2', thread_id: 'th_sleep_2', control: 'start', seq: 1},
        });
        expect(s2.streamsByPostId.post_sleep_2.isStreaming).toBe(true);

        s2 = agentHarnessReducer(s2, {
            type: ActionTypes.AGENT_HARNESS_THREAD_DETAIL_RECEIVED,
            fetchSeq: 1,
            data: {
                thread: {
                    id: 'th_sleep_2',
                    owner_user_id: 'u1',
                    environment_id: 'env1',
                    channel_id: 'ch1',
                    root_post_id: 'rp1',
                    bot_user_id: 'bot1',
                    title: 'Sleep Test',
                    title_source: 'user',
                    driver_kind: 'codex',
                    status: 'error',
                    archived_at: 0,
                    create_at: 10,
                    update_at: 20,
                    delete_at: 0,
                },
                runs: [{
                    id: 'run_sleep_2',
                    agent_thread_id: 'th_sleep_2',
                    driver_kind: 'codex',
                    status: 'failed',
                    started_at: 10,
                    completed_at: 20,
                    create_at: 10,
                }],
                pending_requests: [],
            },
        });
        expect(s2.streamsByPostId.post_sleep_2.isStreaming).toBe(false);
        expect(s2.streamsByPostId.post_sleep_2.terminalStatus).toBe('failed');
    });

    test('detects sequence gaps (10 -> 12 -> snapshot -> 13) without dropping deltas, tracks tool_call seq, and keeps unsequenced next safe', () => {
        // Seed stream at seq=10 via snapshot
        let state = agentHarnessReducer(initialAgentHarnessState, {
            type: AGENT_HARNESS_STREAM_SNAPSHOT_RECEIVED,
            data: {
                run_id: 'run_gap',
                thread_id: 'th_gap',
                post_id: 'post_gap',
                seq: 10,
                full_text: 'Part 10',
                reasoning_text: 'Reason 10',
                status: 'running',
                is_streaming: true,
            },
        });
        expect((state.streamsByPostId.post_gap as AgentPostStreamStateWithSeq).lastSeq).toBe(10);
        expect((state.streamsByPostId.post_gap as AgentPostStreamStateWithSeq).needsResync).toBe(false);

        // Gap: seq=12 arrives (missing seq=11) -> must NOT advance lastSeq past 10 or silently apply delta
        state = agentHarnessReducer(state, {
            type: ActionTypes.AGENT_HARNESS_POST_UPDATE,
            data: {post_id: 'post_gap', run_id: 'run_gap', delta: ' Part 12', seq: 12},
        });
        let stream = state.streamsByPostId.post_gap as AgentPostStreamStateWithSeq;
        expect(stream.lastSeq).toBe(10);
        expect(stream.needsResync).toBe(true);
        expect(stream.text).toBe('Part 10');

        // Even if cumulative `next` is also attached on a gapped frame, gap detection still fires and does not advance lastSeq
        state = agentHarnessReducer(state, {
            type: ActionTypes.AGENT_HARNESS_POST_UPDATE,
            data: {post_id: 'post_gap', run_id: 'run_gap', next: 'Part 10 Part 11 Part 12', delta: ' Part 12', seq: 12},
        });
        stream = state.streamsByPostId.post_gap as AgentPostStreamStateWithSeq;
        expect(stream.lastSeq).toBe(10);
        expect(stream.needsResync).toBe(true);

        // Authoritative snapshot arrives at seq=12 -> replaces text/reasoning/lastSeq cleanly and clears needsResync
        state = agentHarnessReducer(state, {
            type: AGENT_HARNESS_STREAM_SNAPSHOT_RECEIVED,
            data: {
                run_id: 'run_gap',
                thread_id: 'th_gap',
                post_id: 'post_gap',
                seq: 12,
                full_text: 'Part 10 Part 11 Part 12',
                reasoning_text: 'Reason 12',
                status: 'running',
                is_streaming: true,
            },
        });
        stream = state.streamsByPostId.post_gap as AgentPostStreamStateWithSeq;
        expect(stream.text).toBe('Part 10 Part 11 Part 12');
        expect(stream.reasoning).toBe('Reason 12');
        expect(stream.lastSeq).toBe(12);
        expect(stream.needsResync).toBe(false);

        // Contiguous seq=13 applies cleanly
        state = agentHarnessReducer(state, {
            type: ActionTypes.AGENT_HARNESS_POST_UPDATE,
            data: {post_id: 'post_gap', delta: ' Part 13', seq: 13},
        });
        stream = state.streamsByPostId.post_gap as AgentPostStreamStateWithSeq;
        expect(stream.text).toBe('Part 10 Part 11 Part 12 Part 13');
        expect(stream.lastSeq).toBe(13);
        expect(stream.needsResync).toBe(false);

        // Sequenced tool_call_status_updated advances lastSeq (14) and paired `continue` with same seq=14 stays valid
        state = agentHarnessReducer(state, {
            type: ActionTypes.AGENT_HARNESS_TOOL_CALL_UPDATE,
            data: {
                post_id: 'post_gap',
                run_id: 'run_gap',
                seq: 14,
                tool_call: JSON.stringify([{id: 'tc_14', name: 'read_file', status: 4}]),
            },
        });
        stream = state.streamsByPostId.post_gap as AgentPostStreamStateWithSeq;
        expect(stream.lastSeq).toBe(14);
        expect(stream.needsResync).toBe(false);
        expect(stream.toolCalls).toHaveLength(1);

        state = agentHarnessReducer(state, {
            type: ActionTypes.AGENT_HARNESS_POST_UPDATE,
            data: {post_id: 'post_gap', control: 'continue', seq: 14},
        });
        stream = state.streamsByPostId.post_gap as AgentPostStreamStateWithSeq;
        expect(stream.isStreaming).toBe(true);
        expect(stream.lastSeq).toBe(14);

        // Gap on tool_call_status_updated (14 -> 16) sets needsResync without advancing lastSeq
        state = agentHarnessReducer(state, {
            type: ActionTypes.AGENT_HARNESS_TOOL_CALL_UPDATE,
            data: {
                post_id: 'post_gap',
                run_id: 'run_gap',
                seq: 16,
                tool_call: JSON.stringify([{id: 'tc_16', name: 'write_file', status: 4}]),
            },
        });
        stream = state.streamsByPostId.post_gap as AgentPostStreamStateWithSeq;
        expect(stream.lastSeq).toBe(14);
        expect(stream.needsResync).toBe(true);

        // Unsequenced cumulative `next` fallback continues to work safely without seq
        let legacyState = agentHarnessReducer(initialAgentHarnessState, {
            type: ActionTypes.AGENT_HARNESS_POST_UPDATE,
            data: {post_id: 'post_legacy', next: 'Hello'},
        });
        legacyState = agentHarnessReducer(legacyState, {
            type: ActionTypes.AGENT_HARNESS_POST_UPDATE,
            data: {post_id: 'post_legacy', next: 'Hello world'},
        });
        expect(legacyState.streamsByPostId.post_legacy.text).toBe('Hello world');
        expect((legacyState.streamsByPostId.post_legacy as AgentPostStreamStateWithSeq).needsResync).toBe(false);
    });

    test('filters out legacy plan_review requests across runtime request, run detail, and thread detail actions', () => {
        const planReq: AgentRuntimeRequest = {
            id: 'req_plan_legacy',
            run_id: 'run_p1',
            agent_thread_id: 'th_p1',
            kind: 'plan_review',
            status: 'pending',
            payload: {plan: 'Legacy plan'},
            create_at: 100,
            resolved_at: 0,
        };
        const approvalReq: AgentRuntimeRequest = {
            id: 'req_approval_real',
            run_id: 'run_p1',
            agent_thread_id: 'th_p1',
            kind: 'approval',
            status: 'pending',
            payload: {tool_name: 'shell', command: 'ls'},
            create_at: 101,
            resolved_at: 0,
        };

        let state = agentHarnessReducer(initialAgentHarnessState, {
            type: ActionTypes.AGENT_HARNESS_RUNTIME_REQUEST_RECEIVED,
            data: planReq,
        });
        expect(state.runtimeRequestsById.req_plan_legacy).toBeUndefined();

        state = agentHarnessReducer(state, {
            type: ActionTypes.AGENT_HARNESS_RUN_DETAIL_RECEIVED,
            data: {
                run: {id: 'run_p1', agent_thread_id: 'th_p1', driver_kind: 'claude', status: 'running', started_at: 10, completed_at: 0, create_at: 10},
                items: [],
                requests: [planReq, approvalReq],
            },
        });
        expect(state.runtimeRequestsById.req_plan_legacy).toBeUndefined();
        expect(state.runtimeRequestsById.req_approval_real).toBeDefined();
        expect(state.runDetailsByRunId.run_p1.requests.map((r) => r.id)).toEqual(['req_approval_real']);

        state = agentHarnessReducer(state, {
            type: ActionTypes.AGENT_HARNESS_THREAD_DETAIL_RECEIVED,
            fetchSeq: 1,
            data: {
                thread: {
                    id: 'th_p1',
                    owner_user_id: 'u1',
                    environment_id: 'env1',
                    channel_id: 'ch1',
                    root_post_id: 'rp1',
                    bot_user_id: 'bot1',
                    title: 'Plan filter test',
                    title_source: 'user',
                    driver_kind: 'claude',
                    archived_at: 0,
                    create_at: 10,
                    update_at: 20,
                    delete_at: 0,
                },
                runs: [],
                pending_requests: [planReq, approvalReq],
            },
        });
        expect(state.runtimeRequestsById.req_plan_legacy).toBeUndefined();
        expect(state.threadDetailsById.th_p1.pending_requests.map((r) => r.id)).toEqual(['req_approval_real']);
    });

    test('keeps needsResync true when snapshot 12 arrives after higher observed seq 13 and flags mid-stream tool gaps', () => {
        let state = initialAgentHarnessState;

        // Mid-stream tool call arriving at seq 5 with prevSeq=0 must trigger needsResync without advancing lastSeq.
        state = agentHarnessReducer(state, {
            type: ActionTypes.AGENT_HARNESS_TOOL_CALL_UPDATE,
            data: {
                post_id: 'post_tool_gap',
                run_id: 'run_tool_gap',
                thread_id: 'th_tool_gap',
                seq: 5,
                tool_call: JSON.stringify([{id: 'tc1', name: 'search', status: 'running'}]),
            },
        });
        const toolStream = state.streamsByPostId.post_tool_gap as AgentPostStreamStateWithSeq;
        expect(toolStream.lastSeq).toBe(0);
        expect(toolStream.highestObservedSeq).toBe(5);
        expect(toolStream.needsResync).toBe(true);

        // Start contiguous stream up to seq 10, then observe seq 12 and seq 13 while snapshot 12 is in flight.
        state = agentHarnessReducer(state, {
            type: AGENT_HARNESS_STREAM_SNAPSHOT_RECEIVED,
            data: {
                run_id: 'run_gap2',
                post_id: 'post_gap2',
                thread_id: 'th_gap2',
                seq: 10,
                full_text: 'At 10',
                is_streaming: true,
            },
        });
        state = agentHarnessReducer(state, {
            type: ActionTypes.AGENT_HARNESS_POST_UPDATE,
            data: {post_id: 'post_gap2', run_id: 'run_gap2', seq: 12, delta: ' 12'},
        });
        state = agentHarnessReducer(state, {
            type: ActionTypes.AGENT_HARNESS_POST_UPDATE,
            data: {post_id: 'post_gap2', run_id: 'run_gap2', seq: 13, delta: ' 13'},
        });

        // Snapshot 12 arrives, but seq 13 was already observed -> needsResync MUST stay true!
        state = agentHarnessReducer(state, {
            type: AGENT_HARNESS_STREAM_SNAPSHOT_RECEIVED,
            data: {
                run_id: 'run_gap2',
                post_id: 'post_gap2',
                thread_id: 'th_gap2',
                seq: 12,
                full_text: 'At 12',
                is_streaming: true,
            },
        });
        const afterSnap12 = state.streamsByPostId.post_gap2 as AgentPostStreamStateWithSeq;
        expect(afterSnap12.lastSeq).toBe(12);
        expect(afterSnap12.highestObservedSeq).toBe(13);
        expect(afterSnap12.needsResync).toBe(true);

        // Follow-up snapshot 13 covers highestObservedSeq -> clears needsResync!
        state = agentHarnessReducer(state, {
            type: AGENT_HARNESS_STREAM_SNAPSHOT_RECEIVED,
            data: {
                run_id: 'run_gap2',
                post_id: 'post_gap2',
                thread_id: 'th_gap2',
                seq: 13,
                full_text: 'At 13',
                is_streaming: true,
            },
        });
        const afterSnap13 = state.streamsByPostId.post_gap2 as AgentPostStreamStateWithSeq;
        expect(afterSnap13.lastSeq).toBe(13);
        expect(afterSnap13.needsResync).toBe(false);
    });

    test('cumulative text across a gap renders immediately and 204 snapshot-unavailable unfreezes delta flow', () => {
        let state = agentHarnessReducer(undefined, {
            type: ActionTypes.AGENT_HARNESS_POST_UPDATE,
            data: {post_id: 'post_ha', run_id: 'run_ha', thread_id: 'th_ha', control: 'start', seq: 1, next: 'Hello'},
        });

        // Delta-only gap (seq 1 -> seq 4) stalls delta application and flags needsResync.
        state = agentHarnessReducer(state, {
            type: ActionTypes.AGENT_HARNESS_POST_UPDATE,
            data: {post_id: 'post_ha', run_id: 'run_ha', seq: 4, delta: ' missed'},
        });
        expect((state.streamsByPostId.post_ha as AgentPostStreamStateWithSeq).needsResync).toBe(true);
        expect(state.streamsByPostId.post_ha.text).toBe('Hello');

        // A cumulative `next` update at seq 6 MUST self-heal text immediately rather than freezing,
        // while keeping lastSeq at 1 and needsResync=true so a valid snapshot can still reconcile tool calls.
        state = agentHarnessReducer(state, {
            type: ActionTypes.AGENT_HARNESS_POST_UPDATE,
            data: {post_id: 'post_ha', run_id: 'run_ha', seq: 6, next: 'Hello recovered world'},
        });
        expect(state.streamsByPostId.post_ha.text).toBe('Hello recovered world');
        expect((state.streamsByPostId.post_ha as AgentPostStreamStateWithSeq).lastSeq).toBe(1);
        expect((state.streamsByPostId.post_ha as AgentPostStreamStateWithSeq).needsResync).toBe(true);

        // Now simulate another delta-only gap (seq 6 -> seq 9) followed by 204 snapshot-unavailable on a different HA node.
        state = agentHarnessReducer(state, {
            type: ActionTypes.AGENT_HARNESS_POST_UPDATE,
            data: {post_id: 'post_ha', run_id: 'run_ha', seq: 9, delta: ' gap'},
        });
        expect((state.streamsByPostId.post_ha as AgentPostStreamStateWithSeq).needsResync).toBe(true);

        state = agentHarnessReducer(state, {
            type: AGENT_HARNESS_STREAM_SNAPSHOT_UNAVAILABLE,
            data: {run_id: 'run_ha'},
        });
        const unfrozen = state.streamsByPostId.post_ha as AgentPostStreamStateWithSeq;
        expect(unfrozen.needsResync).toBe(false);
        expect(unfrozen.lastSeq).toBe(9);

        // Subsequent delta at seq 10 now flows cleanly without stalling until terminal event!
        state = agentHarnessReducer(state, {
            type: ActionTypes.AGENT_HARNESS_POST_UPDATE,
            data: {post_id: 'post_ha', run_id: 'run_ha', seq: 10, delta: '!'},
        });
        expect(state.streamsByPostId.post_ha.text).toBe('Hello recovered world!');
        expect((state.streamsByPostId.post_ha as AgentPostStreamStateWithSeq).lastSeq).toBe(10);

        // Older in-flight snapshot (seq 11) MUST reconcile tool calls without rolling back newer cumulative text (seq 13),
        // AND a delayed delta at seq 12 MUST NOT corrupt seq 13's text or reasoning!
        state = agentHarnessReducer(state, {
            type: ActionTypes.AGENT_HARNESS_POST_UPDATE,
            data: {post_id: 'post_ha', run_id: 'run_ha', seq: 13, next: 'ABCD', reasoning: 'WXYZ'},
        });
        state = agentHarnessReducer(state, {
            type: AGENT_HARNESS_STREAM_SNAPSHOT_RECEIVED,
            data: {
                run_id: 'run_ha',
                post_id: 'post_ha',
                thread_id: 'th_ha',
                seq: 11,
                full_text: 'AB',
                reasoning_text: 'WX',
                tool_calls: [{id: 'tc_11', name: 'read_file', description: 'Read', status: 2}],
                is_streaming: true,
            },
        });
        const afterOlderSnap = state.streamsByPostId.post_ha as AgentPostStreamStateWithSeq;
        expect(afterOlderSnap.text).toBe('ABCD');
        expect(afterOlderSnap.reasoning).toBe('WXYZ');
        expect(afterOlderSnap.toolCalls?.map((t) => t.id)).toEqual(['tc_11']);
        expect(afterOlderSnap.lastSeq).toBe(11);
        expect(afterOlderSnap.needsResync).toBe(true);

        // Delayed delta at seq 12 (between snapshot seq 11 and displayed cumulative seq 13) must NOT append onto ABCD/WXYZ.
        state = agentHarnessReducer(state, {
            type: ActionTypes.AGENT_HARNESS_POST_UPDATE,
            data: {post_id: 'post_ha', run_id: 'run_ha', seq: 12, delta: 'C', reasoning_delta: 'Y'},
        });
        const afterDelayedDelta = state.streamsByPostId.post_ha as AgentPostStreamStateWithSeq;
        expect(afterDelayedDelta.text).toBe('ABCD');
        expect(afterDelayedDelta.reasoning).toBe('WXYZ');
        expect(afterDelayedDelta.lastSeq).toBe(12);
    });

    test('schedules store guards against stale fetchSeq, mutationGen races, and account switches, and sorts Needs attention -> Active -> Paused', () => {
        const makeSched = (id: string, title: string, enabled: boolean, lastError = ''): AgentSchedule => ({
            id,
            user_id: 'u1',
            bot_user_id: 'bot_1',
            channel_id: '',
            title,
            prompt: 'Run check',
            cron_expr: '0 9 * * *',
            interval_seconds: 0,
            next_run_at: enabled ? 1770022800000 : 0,
            last_run_at: 1769936400000,
            last_run_id: 'run_1',
            last_error: lastError,
            driver: 'claude',
            model: '',
            cwd: '',
            runtime_mode: 'full-access',
            enabled,
            create_at: 100,
            update_at: 200,
            delete_at: 0,
        });

        let state = agentHarnessReducer(undefined, {type: '@@INIT'});
        state = agentHarnessReducer(state, {
            type: ActionTypes.AGENT_HARNESS_SCHEDULES_RECEIVED,
            data: {
                userId: 'u1',
                fetchSeq: 2,
                mutationGen: 0,
                schedules: [
                    makeSched('s_paused', 'Alpha Paused', false, 'old err'),
                    makeSched('s_active_b', 'Bravo Active', true),
                    makeSched('s_active_a', 'Alpha Active', true),
                    makeSched('s_err', 'Zeta Broken', true, 'runner offline'),
                ],
            },
        });

        // Selector sorting: Needs attention -> Active -> Paused, alphabetical within tier
        const wrappedState = {
            entities: {users: {currentUserId: 'u1'}},
            views: {agentHarness: state},
        } as unknown as GlobalState;
        expect(getAgentSchedules(wrappedState).map((s) => s.id)).toEqual([
            's_err',
            's_active_a',
            's_active_b',
            's_paused',
        ]);
        expect(getAgentSchedulesSummary(wrappedState)).toEqual({
            loaded: true,
            total: 4,
            active: 3,
            paused: 1,
            needsAttentionCount: 1,
        });

        // Stale fetchSeq=1 is discarded
        state = agentHarnessReducer(state, {
            type: ActionTypes.AGENT_HARNESS_SCHEDULES_RECEIVED,
            data: {
                userId: 'u1',
                fetchSeq: 1,
                mutationGen: 0,
                schedules: [],
            },
        });
        expect(Object.keys(state.schedulesById ?? {})).toHaveLength(4);

        // Local delete bumps mutationGen -> in-flight fetch started at mutationGen=0 cannot resurrect deleted schedule
        state = agentHarnessReducer(state, {
            type: ActionTypes.AGENT_HARNESS_SCHEDULE_DELETED,
            data: {userId: 'u1', scheduleId: 's_err'},
        });
        expect(state.schedulesById?.s_err).toBeUndefined();
        expect(state.schedulesMutationGen).toBe(1);

        state = agentHarnessReducer(state, {
            type: ActionTypes.AGENT_HARNESS_SCHEDULES_RECEIVED,
            data: {
                userId: 'u1',
                fetchSeq: 3,
                mutationGen: 0,
                schedules: [makeSched('s_err', 'Zeta Broken', true, 'runner offline')],
            },
        });
        expect(state.schedulesById?.s_err).toBeUndefined();

        // Account switch to u2 resets cached schedules and rejects stale u1 responses
        state = agentHarnessReducer(state, {
            type: ActionTypes.AGENT_HARNESS_SCHEDULES_LOADING,
            data: {userId: 'u2'},
        });
        expect(state.schedulesUserId).toBe('u2');
        expect(state.schedulesLoaded).toBe(false);
        expect(state.schedulesById).toEqual({});

        state = agentHarnessReducer(state, {
            type: ActionTypes.AGENT_HARNESS_SCHEDULES_RECEIVED,
            data: {
                userId: 'u1',
                fetchSeq: 4,
                mutationGen: 0,
                schedules: [makeSched('s_u1', 'Leaked from u1', true)],
            },
        });
        expect(state.schedulesById).toEqual({});

        // Older fetch (fetchSeq=1) succeeding after newer refresh (fetchSeq=2) failed MUST NOT clear newer error or install stale data
        let errState = agentHarnessReducer(undefined, {type: '@@INIT'});
        errState = agentHarnessReducer(errState, {
            type: ActionTypes.AGENT_HARNESS_SCHEDULES_LOADING,
            data: {userId: 'u1', fetchSeq: 1},
        });
        errState = agentHarnessReducer(errState, {
            type: ActionTypes.AGENT_HARNESS_SCHEDULES_LOADING,
            data: {userId: 'u1', fetchSeq: 2},
        });
        errState = agentHarnessReducer(errState, {
            type: ActionTypes.AGENT_HARNESS_SCHEDULES_ERROR,
            data: {userId: 'u1', fetchSeq: 2, error: 'Refresh failed'},
        });
        expect(errState.schedulesError).toBe('Refresh failed');

        errState = agentHarnessReducer(errState, {
            type: ActionTypes.AGENT_HARNESS_SCHEDULES_RECEIVED,
            data: {
                userId: 'u1',
                fetchSeq: 1,
                mutationGen: 0,
                schedules: [makeSched('s_stale', 'Stale', true)],
            },
        });
        expect(errState.schedulesError).toBe('Refresh failed');
        expect(errState.schedulesById ?? {}).toEqual({});
    });

    test('schedules thunks refetch after create-during-initial-fetch and discard late responses after logout', async () => {
        const makeSched = (id: string, title: string): AgentSchedule => ({
            id,
            user_id: 'u1',
            bot_user_id: 'bot_1',
            channel_id: '',
            title,
            prompt: 'Private prompt',
            cron_expr: '0 9 * * *',
            interval_seconds: 0,
            next_run_at: 1770022800000,
            last_run_at: 0,
            last_error: '',
            driver: 'claude',
            model: '',
            cwd: '',
            runtime_mode: 'full-access',
            enabled: true,
            create_at: 100,
            update_at: 200,
            delete_at: 0,
        });

        // 1. Create during initial fetch triggers a post-mutation refetch so BOTH existing & new schedules are present
        let currentUserId = 'u1';
        let agentHarnessState = agentHarnessReducer(undefined, {type: '@@INIT'});
        const dispatch: any = (action: any) => {
            if (typeof action === 'function') {
                return action(dispatch, getState);
            }
            agentHarnessState = agentHarnessReducer(agentHarnessState, action);
            return action;
        };
        const getState = () => ({
            entities: {users: {currentUserId}},
            views: {agentHarness: agentHarnessState},
        }) as unknown as GlobalState;

        let resolveInitialList!: (items: AgentSchedule[]) => void;
        const initialListPromise = new Promise<AgentSchedule[]>((resolve) => {
            resolveInitialList = resolve;
        });
        const existingSched = makeSched('s_existing', 'Existing schedule');
        const createdSched = makeSched('s_new', 'Created during load');

        const listSpy = jest.spyOn(scheduleApi, 'listAgentSchedules').
            mockReturnValueOnce(initialListPromise).
            mockResolvedValueOnce([existingSched, createdSched]);
        jest.spyOn(scheduleApi, 'createAgentSchedule').mockResolvedValue(createdSched);

        const fetchPromise = dispatch(fetchAgentSchedules({force: true}));
        await dispatch(createAgentScheduleAction({
            title: createdSched.title,
            prompt: createdSched.prompt,
            cron_expr: createdSched.cron_expr,
            enabled: true,
        }));
        expect(Boolean(agentHarnessState.schedulesLoaded)).toBe(false);
        expect(agentHarnessState.schedulesById?.s_new).toBeDefined();

        resolveInitialList([existingSched]);
        await fetchPromise;

        expect(listSpy).toHaveBeenCalledTimes(2);
        expect(agentHarnessState.schedulesLoaded).toBe(true);
        expect(Object.keys(agentHarnessState.schedulesById ?? {}).sort()).toEqual(['s_existing', 's_new']);

        // 2. Late response resolving after LOGOUT_SUCCESS must NOT restore private schedule data
        let resolvePostLogout!: (items: AgentSchedule[]) => void;
        const postLogoutPromise = new Promise<AgentSchedule[]>((resolve) => {
            resolvePostLogout = resolve;
        });
        listSpy.mockReturnValueOnce(postLogoutPromise);

        const pendingFetch = dispatch(fetchAgentSchedules({force: true}));
        currentUserId = '';
        dispatch({type: UserTypes.LOGOUT_SUCCESS});
        expect(agentHarnessState).toEqual(initialAgentHarnessState);

        resolvePostLogout([makeSched('s_secret', 'Secret after logout')]);
        await pendingFetch;

        expect(agentHarnessState.schedulesById ?? {}).toEqual({});
        expect(Boolean(agentHarnessState.schedulesLoaded)).toBe(false);

        // 3. Stale fetch resolving after mutation + failed newer refresh MUST NOT retry or clear the newer error
        currentUserId = 'u1';
        let resolveStaleFetch!: (items: AgentSchedule[]) => void;
        const staleFetchPromise = new Promise<AgentSchedule[]>((resolve) => {
            resolveStaleFetch = resolve;
        });
        listSpy.mockReturnValueOnce(staleFetchPromise);
        const firstFetch = dispatch(fetchAgentSchedules({force: true}));

        jest.spyOn(scheduleApi, 'createAgentSchedule').mockResolvedValueOnce(makeSched('s_mut', 'Mutated'));
        await dispatch(createAgentScheduleAction({
            title: 'Mutated',
            prompt: 'Mutated prompt',
            cron_expr: '0 9 * * *',
            enabled: true,
        }));

        listSpy.mockRejectedValueOnce(new Error('Network down'));
        await dispatch(fetchAgentSchedules({force: true}));
        expect(agentHarnessState.schedulesError).toBe('Network down');
        const callsBeforeStaleResolve = listSpy.mock.calls.length;

        resolveStaleFetch([existingSched]);
        await firstFetch;
        expect(listSpy.mock.calls.length).toBe(callsBeforeStaleResolve);
        expect(agentHarnessState.schedulesError).toBe('Network down');

        // 4. Exhausting mutation retries surfaces a retryable error instead of silently leaving partial state
        agentHarnessState = agentHarnessReducer(undefined, {type: '@@INIT'});
        let attempt = 0;
        listSpy.mockImplementation(async () => {
            attempt += 1;

            // Mutate during every single fetch attempt (initial + 2 retries = 3 attempts)
            dispatch({
                type: ActionTypes.AGENT_HARNESS_SCHEDULE_UPSERTED,
                data: {userId: 'u1', schedule: makeSched(`s_race_${attempt}`, `Race ${attempt}`)},
            });
            return [existingSched];
        });
        const exhaustedRes = await dispatch(fetchAgentSchedules({force: true}));
        expect(exhaustedRes.error).toBeDefined();
        expect(agentHarnessState.schedulesError).toMatch(/refresh/i);
        expect(agentHarnessState.schedulesLoading).toBe(false);

        jest.restoreAllMocks();
    });

    test('registers Schedules static page in LHS keyboard navigation order only when EnableAgentHarness is true', () => {
        const makeLhsState = (enableHarness: string) => ({
            entities: {
                general: {config: {EnableAgentHarness: enableHarness}},
                preferences: {myPreferences: {}},
                teams: {currentTeamId: 't1', teams: {t1: {id: 't1', name: 'team1'}}},
                channels: {channels: {}, myMembers: {}},
                users: {currentUserId: 'u1', profiles: {}},
                posts: {posts: {}},
            },
            storage: {storage: {}},
        }) as unknown as GlobalState;
        expect(getVisibleStaticPages(makeLhsState('false')).map((p) => p.id)).not.toContain(LhsPage.AgentSchedules);
        expect(getVisibleStaticPages(makeLhsState('true')).map((p) => p.id)).toContain(LhsPage.AgentSchedules);
    });

    test('terminal stream state is strictly absorbing against delayed cross-pod continue for the same run_id', () => {
        let state = agentHarnessReducer(undefined, {type: '@@INIT'});

        // Stream starts and then receives local cancel from Pod B (even with seq=1 or lower seq than delayed Pod A continue).
        state = agentHarnessReducer(state, {
            type: ActionTypes.AGENT_HARNESS_POST_UPDATE,
            data: {
                post_id: 'post_abs_1',
                thread_id: 'th_abs_1',
                run_id: 'run_abs_1',
                control: 'start',
                seq: 1,
            },
        });
        state = agentHarnessReducer(state, {
            type: ActionTypes.AGENT_HARNESS_POST_UPDATE,
            data: {
                post_id: 'post_abs_1',
                thread_id: 'th_abs_1',
                run_id: 'run_abs_1',
                control: 'cancel',
                run_status: 'interrupted',
                next: 'partial',
                seq: 2,
            },
        });
        expect(state.streamsByPostId.post_abs_1.cancelled).toBe(true);
        expect(state.streamsByPostId.post_abs_1.isStreaming).toBe(false);
        expect(state.streamsByPostId.post_abs_1.terminalStatus).toBe('interrupted');

        // Delayed cross-pod "continue" (even carrying a higher seq!) for the SAME run_id MUST NOT clear terminal state!
        state = agentHarnessReducer(state, {
            type: ActionTypes.AGENT_HARNESS_POST_UPDATE,
            data: {
                post_id: 'post_abs_1',
                thread_id: 'th_abs_1',
                run_id: 'run_abs_1',
                control: 'continue',
                seq: 5,
            },
        });
        expect(state.streamsByPostId.post_abs_1.cancelled).toBe(true);
        expect(state.streamsByPostId.post_abs_1.isStreaming).toBe(false);
        expect(state.streamsByPostId.post_abs_1.terminalStatus).toBe('interrupted');

        // Also verify delayed "continue" after "end" (completed) is ignored for the same run_id.
        state = agentHarnessReducer(state, {
            type: ActionTypes.AGENT_HARNESS_POST_UPDATE,
            data: {
                post_id: 'post_abs_2',
                thread_id: 'th_abs_1',
                run_id: 'run_abs_2',
                control: 'end',
                run_status: 'completed',
                next: 'done',
                seq: 1,
            },
        });
        state = agentHarnessReducer(state, {
            type: ActionTypes.AGENT_HARNESS_POST_UPDATE,
            data: {
                post_id: 'post_abs_2',
                thread_id: 'th_abs_1',
                run_id: 'run_abs_2',
                control: 'continue',
                seq: 3,
            },
        });
        expect(state.streamsByPostId.post_abs_2.isStreaming).toBe(false);
        expect(state.streamsByPostId.post_abs_2.terminalStatus).toBe('completed');
    });

    test('rejects stale cross-pod environment status broadcasts with older status_revision', () => {
        let state = agentHarnessReducer(undefined, {type: '@@INIT'});
        state = agentHarnessReducer(state, {
            type: ActionTypes.AGENT_HARNESS_ENVIRONMENT_RECEIVED,
            data: {
                id: 'env_rev_1',
                owner_user_id: 'u1',
                name: 'WS',
                provisioner_kind: 'external',
                status: 'ready',
                workspace_root: '/workspace',
                idle_suspend_minutes: 30,
                last_activity_at: 1000,
                last_heartbeat_at: 1000,
                create_at: 1000,
                update_at: 2000,
                delete_at: 0,
            },
        });

        // Pod B broadcasts ready at status_revision=2500.
        state = agentHarnessReducer(state, {
            type: ActionTypes.AGENT_HARNESS_ENVIRONMENT_STATUS_UPDATED,
            data: {
                environment_id: 'env_rev_1',
                status: 'ready',
                status_revision: 2500,
                last_heartbeat_at: 2500,
            },
        });
        expect(state.environment?.status).toBe('ready');
        expect(state.environment?.update_at).toBe(2500);

        // Delayed Pod A degraded broadcast carrying older status_revision=2200 MUST be ignored!
        state = agentHarnessReducer(state, {
            type: ActionTypes.AGENT_HARNESS_ENVIRONMENT_STATUS_UPDATED,
            data: {
                environment_id: 'env_rev_1',
                status: 'degraded',
                status_revision: 2200,
                last_heartbeat_at: 0,
            },
        });
        expect(state.environment?.status).toBe('ready');
        expect(state.environment?.update_at).toBe(2500);

        // Equal-revision conflicting WS transition (status_revision=2500 degraded vs ready) MUST be rejected!
        state = agentHarnessReducer(state, {
            type: ActionTypes.AGENT_HARNESS_ENVIRONMENT_STATUS_UPDATED,
            data: {
                environment_id: 'env_rev_1',
                status: 'degraded',
                status_revision: 2500,
            },
        });
        expect(state.environment?.status).toBe('ready');
        expect(state.environment?.update_at).toBe(2500);

        // Stale or equal-revision conflicting REST environment snapshot MUST also be rejected!
        state = agentHarnessReducer(state, {
            type: ActionTypes.AGENT_HARNESS_ENVIRONMENT_RECEIVED,
            data: {
                id: 'env_rev_1',
                owner_user_id: 'u1',
                name: 'Rev Env',
                provisioner_kind: 'external',
                status: 'degraded',
                workspace_root: '/workspace',
                idle_suspend_minutes: 30,
                last_activity_at: 2400,
                last_heartbeat_at: 2400,
                create_at: 1000,
                update_at: 2400,
                delete_at: 0,
            },
        });
        expect(state.environment?.status).toBe('ready');
        expect(state.environment?.update_at).toBe(2500);

        state = agentHarnessReducer(state, {
            type: ActionTypes.AGENT_HARNESS_ENVIRONMENT_RECEIVED,
            data: {
                id: 'env_rev_1',
                owner_user_id: 'u1',
                name: 'Rev Env',
                provisioner_kind: 'external',
                status: 'degraded',
                workspace_root: '/workspace',
                idle_suspend_minutes: 30,
                last_activity_at: 2500,
                last_heartbeat_at: 2500,
                create_at: 1000,
                update_at: 2500,
                delete_at: 0,
            },
        });
        expect(state.environment?.status).toBe('ready');
        expect(state.environment?.update_at).toBe(2500);

        // Unversioned (missing or 0 status_revision) conflicting WS transition MUST be rejected once a positive revision is stored!
        state = agentHarnessReducer(state, {
            type: ActionTypes.AGENT_HARNESS_ENVIRONMENT_STATUS_UPDATED,
            data: {
                environment_id: 'env_rev_1',
                status: 'degraded',
            },
        });
        expect(state.environment?.status).toBe('ready');
        expect(state.environment?.update_at).toBe(2500);

        state = agentHarnessReducer(state, {
            type: ActionTypes.AGENT_HARNESS_ENVIRONMENT_STATUS_UPDATED,
            data: {
                environment_id: 'env_rev_1',
                status: 'degraded',
                status_revision: 0,
            },
        });
        expect(state.environment?.status).toBe('ready');
        expect(state.environment?.update_at).toBe(2500);

        // Unversioned (update_at=0) conflicting REST environment snapshot MUST also be rejected!
        state = agentHarnessReducer(state, {
            type: ActionTypes.AGENT_HARNESS_ENVIRONMENT_RECEIVED,
            data: {
                id: 'env_rev_1',
                owner_user_id: 'u1',
                name: 'Rev Env',
                provisioner_kind: 'external',
                status: 'degraded',
                workspace_root: '/workspace',
                idle_suspend_minutes: 30,
                last_activity_at: 2500,
                last_heartbeat_at: 2500,
                create_at: 1000,
                update_at: 0,
                delete_at: 0,
            },
        });
        expect(state.environment?.status).toBe('ready');
        expect(state.environment?.update_at).toBe(2500);

        // Newer status_revision=2600 IS accepted.
        state = agentHarnessReducer(state, {
            type: ActionTypes.AGENT_HARNESS_ENVIRONMENT_STATUS_UPDATED,
            data: {
                environment_id: 'env_rev_1',
                status: 'degraded',
                status_revision: 2600,
            },
        });
        expect(state.environment?.status).toBe('degraded');
        expect(state.environment?.update_at).toBe(2600);
    });

    test('accepts cold terminal end text even when cold seq is lower than prior streamed seq', () => {
        let state = agentHarnessReducer(initialAgentHarnessState, {
            type: ActionTypes.AGENT_HARNESS_POST_UPDATE,
            data: {
                post_id: 'post_cold_end_1',
                thread_id: 'th_cold_end_1',
                run_id: 'run_cold_end_1',
                control: 'start',
                seq: 1,
            },
        });

        // Streamed draft reaches seq=8 with longer draft text.
        state = agentHarnessReducer(state, {
            type: ActionTypes.AGENT_HARNESS_POST_UPDATE,
            data: {
                post_id: 'post_cold_end_1',
                thread_id: 'th_cold_end_1',
                run_id: 'run_cold_end_1',
                next: 'Longer preliminary streamed draft text',
                seq: 8,
            },
        });
        expect(state.streamsByPostId.post_cold_end_1.text).toBe('Longer preliminary streamed draft text');

        // Cold Pod B emits authoritative terminal end at seq=1 with shorter corrected final_text.
        state = agentHarnessReducer(state, {
            type: ActionTypes.AGENT_HARNESS_POST_UPDATE,
            data: {
                post_id: 'post_cold_end_1',
                thread_id: 'th_cold_end_1',
                run_id: 'run_cold_end_1',
                control: 'end',
                run_status: 'completed',
                next: 'Short final',
                seq: 1,
            },
        });
        expect(state.streamsByPostId.post_cold_end_1.isStreaming).toBe(false);
        expect(state.streamsByPostId.post_cold_end_1.terminalStatus).toBe('completed');
        expect(state.streamsByPostId.post_cold_end_1.text).toBe('Short final');
    });

    test('accepts cold terminal cancel text even when cold seq is lower than prior streamed seq', () => {
        let state = agentHarnessReducer(initialAgentHarnessState, {
            type: ActionTypes.AGENT_HARNESS_POST_UPDATE,
            data: {
                post_id: 'post_cold_cancel_1',
                thread_id: 'th_cold_cancel_1',
                run_id: 'run_cold_cancel_1',
                control: 'start',
                seq: 1,
            },
        });

        // Streamed draft reaches seq=20 on Pod A.
        state = agentHarnessReducer(state, {
            type: ActionTypes.AGENT_HARNESS_POST_UPDATE,
            data: {
                post_id: 'post_cold_cancel_1',
                thread_id: 'th_cold_cancel_1',
                run_id: 'run_cold_cancel_1',
                next: 'Preliminary draft at seq 20',
                seq: 20,
            },
        });
        expect(state.streamsByPostId.post_cold_cancel_1.text).toBe('Preliminary draft at seq 20');

        // Cold Pod B emits authoritative terminal cancel at seq=1 with authoritative persisted text.
        state = agentHarnessReducer(state, {
            type: ActionTypes.AGENT_HARNESS_POST_UPDATE,
            data: {
                post_id: 'post_cold_cancel_1',
                thread_id: 'th_cold_cancel_1',
                run_id: 'run_cold_cancel_1',
                control: 'cancel',
                run_status: 'interrupted',
                next: 'Authoritative cancelled text',
                seq: 1,
            },
        });
        expect(state.streamsByPostId.post_cold_cancel_1.isStreaming).toBe(false);
        expect(state.streamsByPostId.post_cold_cancel_1.cancelled).toBe(true);
        expect(state.streamsByPostId.post_cold_cancel_1.terminalStatus).toBe('interrupted');
        expect(state.streamsByPostId.post_cold_cancel_1.text).toBe('Authoritative cancelled text');
    });
});
