// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import type {AgentProviderInstance, AgentThread} from '@mattermost/types/agent_harness';

import {
    AGENT_HARNESS_USER_ACCESS_PROP_KEY,
    getActiveAgentThreads,
    getActiveAgentThreadStatuses,
    getActivePrivateAgentThreads,
    getAgentHarnessAccessMode,
    getAgentProviderForThread,
    getAgentThreadActiveRun,
    getAgentThreadForContext,
    getAgentThreadStatus,
    getArchivedAgentThreads,
    getHiddenAgentDmChannelIds,
    getUserAgentHarnessAccessOverride,
    isAgentHarnessEnabled,
    isAgentHarnessServerEnabled,
    isAgentThreadRunning,
    resolveAgentHarnessAccess,
} from 'selectors/views/agent_harness';

import type {GlobalState} from 'types/store';

function makeThread(overrides: Partial<AgentThread> = {}): AgentThread {
    return {
        id: 'th_1',
        owner_user_id: 'u1',
        environment_id: 'env1',
        channel_id: 'ch_dm_1',
        root_post_id: 'rp_1',
        bot_user_id: 'bot_1',
        title: 'Thread 1',
        title_source: 'user',
        driver_kind: 'codex',
        archived_at: 0,
        create_at: 100,
        update_at: 200,
        delete_at: 0,
        ...overrides,
    };
}

describe('selectors/views/agent_harness', () => {
    test('isAgentHarnessEnabled strictly requires EnableAgentHarness === "true"', () => {
        expect(isAgentHarnessEnabled({entities: {general: {config: {EnableAgentHarness: 'true'}}}} as unknown as GlobalState)).toBe(true);
        expect(isAgentHarnessEnabled({entities: {general: {config: {EnableAgentHarness: 'false'}}}} as unknown as GlobalState)).toBe(false);
        expect(isAgentHarnessEnabled({entities: {general: {config: {}}}} as unknown as GlobalState)).toBe(false);
    });

    test('isAgentHarnessEnabled resolves per-user access across all and allowlist modes', () => {
        const mkState = (config: Record<string, string>, user?: Record<string, unknown>) => ({
            entities: {
                general: {config},
                users: user ? {
                    currentUserId: 'u1',
                    profiles: {u1: user},
                } : undefined,
            },
        }) as unknown as GlobalState;

        // Mode: all
        expect(isAgentHarnessEnabled(mkState({EnableAgentHarness: 'true', AgentHarnessAccessMode: 'all'}, {id: 'u1', props: {}}))).toBe(true);
        expect(isAgentHarnessEnabled(mkState({EnableAgentHarness: 'true', AgentHarnessAccessMode: 'all'}, {id: 'u1', props: {[AGENT_HARNESS_USER_ACCESS_PROP_KEY]: 'disabled'}}))).toBe(false);
        expect(isAgentHarnessEnabled(mkState({EnableAgentHarness: 'true', AgentHarnessAccessMode: 'all'}, {id: 'u1', props: {[AGENT_HARNESS_USER_ACCESS_PROP_KEY]: 'enabled'}}))).toBe(true);

        // Mode: allowlist
        expect(isAgentHarnessEnabled(mkState({EnableAgentHarness: 'true', AgentHarnessAccessMode: 'allowlist'}, {id: 'u1', props: {}}))).toBe(false);
        expect(isAgentHarnessEnabled(mkState({EnableAgentHarness: 'true', AgentHarnessAccessMode: 'allowlist'}, {id: 'u1', props: {[AGENT_HARNESS_USER_ACCESS_PROP_KEY]: 'enabled'}}))).toBe(true);
        expect(isAgentHarnessEnabled(mkState({EnableAgentHarness: 'true', AgentHarnessAccessMode: 'allowlist'}, {id: 'u1', props: {[AGENT_HARNESS_USER_ACCESS_PROP_KEY]: 'disabled'}}))).toBe(false);

        // Server disabled overrides per-user enabled
        expect(isAgentHarnessEnabled(mkState({EnableAgentHarness: 'false', AgentHarnessAccessMode: 'all'}, {id: 'u1', props: {[AGENT_HARNESS_USER_ACCESS_PROP_KEY]: 'enabled'}}))).toBe(false);
        expect(isAgentHarnessServerEnabled(mkState({EnableAgentHarness: 'true'}))).toBe(true);
        expect(getAgentHarnessAccessMode(mkState({AgentHarnessAccessMode: 'allowlist'}))).toBe('allowlist');
        expect(getAgentHarnessAccessMode(mkState({}))).toBe('all');

        // Bot and deactivated users are always denied
        expect(isAgentHarnessEnabled(mkState({EnableAgentHarness: 'true', AgentHarnessAccessMode: 'all'}, {id: 'u1', is_bot: true, props: {[AGENT_HARNESS_USER_ACCESS_PROP_KEY]: 'enabled'}}))).toBe(false);
        expect(isAgentHarnessEnabled(mkState({EnableAgentHarness: 'true', AgentHarnessAccessMode: 'all'}, {id: 'u1', delete_at: 123, props: {[AGENT_HARNESS_USER_ACCESS_PROP_KEY]: 'enabled'}}))).toBe(false);

        // Pure helper checks
        expect(getUserAgentHarnessAccessOverride({props: {[AGENT_HARNESS_USER_ACCESS_PROP_KEY]: ' ENABLED '}})).toBe('enabled');
        expect(getUserAgentHarnessAccessOverride({props: {[AGENT_HARNESS_USER_ACCESS_PROP_KEY]: 'unknown'}})).toBe('inherit');
        expect(resolveAgentHarnessAccess(true, 'allowlist', 'inherit')).toBe(false);
        expect(resolveAgentHarnessAccess(true, 'allowlist', 'enabled')).toBe(true);
    });

    test('separates active and archived threads and resolves context by rootPostId then channelId', () => {
        const active1 = makeThread({id: 'th_1', root_post_id: 'rp_1', channel_id: 'ch_1', update_at: 100});
        const active2 = makeThread({id: 'th_2', root_post_id: 'rp_2', channel_id: 'ch_1', update_at: 300});
        const archived = makeThread({id: 'th_3', root_post_id: 'rp_3', channel_id: 'ch_2', archived_at: 500, update_at: 400});

        const state = {
            views: {
                agentHarness: {
                    streamsByPostId: {},
                    runDetailsByRunId: {},
                    runtimeRequestsById: {},
                    environment: null,
                    providers: [],
                    secretKeys: [],
                    secretsSupported: true,
                    threadsById: {
                        th_1: active1,
                        th_2: active2,
                        th_3: archived,
                    },
                    threadDetailsById: {},
                },
            },
        } as unknown as GlobalState;

        expect(getActiveAgentThreads(state).map((t) => t.id)).toEqual(['th_2', 'th_1']);
        expect(getArchivedAgentThreads(state).map((t) => t.id)).toEqual(['th_3']);

        expect(getAgentThreadForContext(state, 'ch_1', 'rp_1')?.id).toBe('th_1');
        expect(getAgentThreadForContext(state, 'ch_1', 'rp_unrelated')).toBeUndefined();
        expect(getAgentThreadForContext(state, 'ch_1')?.id).toBe('th_2');
        expect(getAgentThreadForContext(state, 'ch_2')?.id).toBe('th_3');
        expect(getAgentThreadForContext(state, 'ch_other')).toBeUndefined();
    });

    test('derives thread statuses (running, waiting_approval, waiting_input, error, idle) and provider lookup', () => {
        const codexProvider: AgentProviderInstance = {
            id: 'prov_codex',
            environment_id: 'env1',
            driver_kind: 'codex',
            instance_key: 'default',
            display_name: 'Codex',
            enabled: true,
            status: 'ready',
            auth_status: 'authenticated',
            capabilities: {
                supports_steer: true,
                supports_interrupt: true,
                supports_plan_mode: true,
                supports_approvals: true,
                supports_user_input: true,
                supports_reasoning: true,
                supports_resume: true,
                supports_attachments: true,
            },
            models: [],
            update_at: 100,
        };

        const state = {
            entities: {
                posts: {
                    posts: {
                        post_stream: {id: 'post_stream', props: {harness_thread_id: 'th_streaming'}},
                    },
                },
            },
            views: {
                agentHarness: {
                    streamsByPostId: {
                        post_stream: {
                            postId: 'post_stream',
                            isReasoningDone: false,
                            isStreaming: true,
                            cancelled: false,
                            updatedAt: 1000,
                        },
                    },
                    runDetailsByRunId: {},
                    runtimeRequestsById: {
                        req_approve: {
                            id: 'req_approve',
                            run_id: 'run_w',
                            agent_thread_id: 'th_waiting',
                            kind: 'approval',
                            status: 'pending',
                            create_at: 1,
                            resolved_at: 0,
                        },
                        req_input: {
                            id: 'req_input',
                            run_id: 'run_i',
                            agent_thread_id: 'th_input',
                            kind: 'user_input',
                            status: 'pending',
                            create_at: 1,
                            resolved_at: 0,
                        },
                    },
                    environment: null,
                    providers: [codexProvider],
                    secretKeys: [],
                    secretsSupported: true,
                    threadsById: {},
                    threadDetailsById: {
                        th_error: {
                            thread: makeThread({id: 'th_error'}),
                            runs: [{
                                id: 'run_err',
                                agent_thread_id: 'th_error',
                                driver_kind: 'codex',
                                status: 'failed',
                                started_at: 1,
                                completed_at: 2,
                                create_at: 1,
                            }],
                            pending_requests: [],
                        },
                    },
                },
            },
        } as unknown as GlobalState;

        expect(getAgentThreadStatus(state, 'th_streaming')).toBe('running');
        expect(isAgentThreadRunning(state, 'th_streaming')).toBe(true);
        expect(getAgentThreadStatus(state, 'th_waiting')).toBe('waiting_approval');
        expect(isAgentThreadRunning(state, 'th_waiting')).toBe(true);
        expect(getAgentThreadStatus(state, 'th_input')).toBe('waiting_input');
        expect(getAgentThreadStatus(state, 'th_error')).toBe('error');
        expect(isAgentThreadRunning(state, 'th_error')).toBe(false);
        expect(getAgentThreadStatus(state, 'th_idle')).toBe('idle');

        expect(getAgentProviderForThread(state, {driver_kind: 'codex'})?.id).toBe('prov_codex');
        expect(getAgentProviderForThread(state, {driver_kind: 'claude'})).toBeUndefined();
    });

    test('filters private-only agent threads and hides @bettermost-agent DM in sidebar when enabled', () => {
        const dmThread = makeThread({id: 'th_dm', channel_id: 'ch_dm', bot_user_id: 'bot_agent', update_at: 200});
        const pubThread = makeThread({id: 'th_pub', channel_id: 'ch_pub', bot_user_id: 'bot_agent', update_at: 300});

        const state = {
            entities: {
                general: {config: {EnableAgentHarness: 'true'}},
                users: {
                    profiles: {
                        bot_agent: {id: 'bot_agent', username: 'bettermost-agent', is_bot: true},
                        user_bob: {id: 'user_bob', username: 'bob', is_bot: false},
                    },
                },
                channels: {
                    channels: {
                        ch_dm: {id: 'ch_dm', type: 'D', name: 'bot_agent__user_1'},
                        ch_bob: {id: 'ch_bob', type: 'D', name: 'user_1__user_bob'},
                        ch_pub: {id: 'ch_pub', type: 'O', name: 'build'},
                    },
                },
            },
            views: {
                agentHarness: {
                    threadsById: {th_dm: dmThread, th_pub: pubThread},
                },
            },
        } as unknown as GlobalState;

        expect(getActivePrivateAgentThreads(state).map((t) => t.id)).toEqual(['th_dm']);
        const hidden = getHiddenAgentDmChannelIds(state);
        expect(hidden.has('ch_dm')).toBe(true);
        expect(hidden.has('ch_bob')).toBe(false);
        expect(hidden.has('ch_pub')).toBe(false);
    });

    test('a queued request never hides the task that is running ahead of it', () => {
        const thread = makeThread({id: 'th_q'});
        const run = (id: string, status: string, createAt: number) => ({id, agent_thread_id: 'th_q', driver_kind: 'codex', status, create_at: createAt, started_at: 0, completed_at: 0});
        const stateWith = (runs: unknown[]) => ({
            entities: {
                general: {config: {EnableAgentHarness: 'true'}},
                users: {profiles: {}},
                channels: {channels: {ch_dm_1: {id: 'ch_dm_1', type: 'D', name: 'bot_1__u1'}}},
            },
            views: {agentHarness: {threadsById: {th_q: thread}, threadDetailsById: {th_q: {thread, runs, pending_requests: []}}}},
        } as unknown as GlobalState);

        const waiting = stateWith([run('r1', 'waiting_input', 1), run('r2', 'queued', 2), run('r3', 'queued', 3)]);
        expect(getAgentThreadActiveRun(waiting, 'th_q')?.id).toBe('r1');
        expect(getAgentThreadStatus(waiting, 'th_q')).toBe('waiting_input');
        expect(getActiveAgentThreadStatuses(waiting).th_q).toBe('waiting_input');

        // Between tasks the oldest queued request runs next.
        const between = stateWith([run('r1', 'completed', 1), run('r2', 'queued', 2), run('r3', 'queued', 3)]);
        expect(getAgentThreadActiveRun(between, 'th_q')?.id).toBe('r2');
        expect(getAgentThreadStatus(between, 'th_q')).toBe('running');

        // Cancelling a queued request does not end the task ahead of it.
        const cancelled = stateWith([run('r1', 'running', 1), run('r2', 'interrupted', 2)]);
        expect(getAgentThreadStatus(cancelled, 'th_q')).toBe('running');
        expect(getActiveAgentThreadStatuses(cancelled).th_q).toBe('running');
    });

    test('getAgentThreadStatus uses server cold-load status fallback and prefers terminal threadDetail run over stale runDetailsByRunId', () => {
        const coldBusyThread = makeThread({id: 'th_cold', status: 'waiting_approval'});
        const settledThread = makeThread({id: 'th_done', status: 'idle'});
        const state = {
            views: {
                agentHarness: {
                    threadsById: {
                        th_cold: coldBusyThread,
                        th_done: settledThread,
                    },
                    runDetailsByRunId: {
                        run_1: {
                            run: {
                                id: 'run_1',
                                agent_thread_id: 'th_done',
                                driver_kind: 'claude',
                                status: 'running',
                                started_at: 100,
                                completed_at: 0,
                                create_at: 100,
                            },
                            items: [],
                            requests: [],
                        },
                    },
                    threadDetailsById: {
                        th_done: {
                            thread: settledThread,
                            runs: [{
                                id: 'run_1',
                                agent_thread_id: 'th_done',
                                driver_kind: 'claude',
                                status: 'completed',
                                started_at: 100,
                                completed_at: 200,
                                create_at: 100,
                            }],
                            pending_requests: [],
                        },
                    },
                    runtimeRequestsById: {},
                    streamsByPostId: {},
                },
            },
        } as unknown as GlobalState;

        expect(getAgentThreadStatus(state, 'th_cold')).toBe('waiting_approval');
        expect(getAgentThreadStatus(state, 'th_done')).toBe('idle');
    });
});
