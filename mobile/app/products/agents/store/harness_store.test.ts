// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import harnessStore, {INITIAL_AGENT_HARNESS_STATE} from './harness_store';

import type {AgentEnvironment, AgentRunDetail, AgentRuntimeRequest, AgentThread} from '@agents/types';

const SERVER_A = 'https://server-a.example.com';
const SERVER_B = 'https://server-b.example.com';

const sampleEnv: AgentEnvironment = {
    id: 'env1',
    owner_user_id: 'user1',
    name: 'Personal Sandbox',
    provisioner_kind: 'k8s',
    status: 'suspended',
    workspace_root: '/workspace',
    idle_suspend_minutes: 30,
    last_activity_at: 1000,
    last_heartbeat_at: 1000,
    create_at: 1000,
    update_at: 1000,
    delete_at: 0,
};

const sampleThread: AgentThread = {
    id: 'th1',
    owner_user_id: 'user1',
    environment_id: 'env1',
    channel_id: 'ch1',
    root_post_id: 'post1',
    bot_user_id: 'bot1',
    title: 'Debug CI',
    title_source: 'user',
    driver_kind: 'codex',
    archived_at: 0,
    create_at: 1000,
    update_at: 2000,
    delete_at: 0,
};

const sampleRequest: AgentRuntimeRequest = {
    id: 'req1',
    run_id: 'run1',
    agent_thread_id: 'th1',
    kind: 'approval',
    status: 'pending',
    payload: {tool_name: 'shell', command: 'npm test'},
    create_at: 3000,
    resolved_at: 0,
};

const sampleRunDetail: AgentRunDetail = {
    run: {
        id: 'run1',
        agent_thread_id: 'th1',
        driver_kind: 'codex',
        status: 'waiting_approval',
        started_at: 2500,
        completed_at: 0,
        create_at: 2500,
    },
    items: [
        {
            id: 'item1',
            run_id: 'run1',
            ordinal: 1,
            kind: 'command',
            status: 'running',
            title: 'npm test',
            create_at: 2600,
            update_at: 2600,
        },
    ],
    requests: [sampleRequest],
};

describe('harnessStore', () => {
    beforeEach(() => {
        harnessStore.removeServer(SERVER_A);
        harnessStore.removeServer(SERVER_B);
    });

    it('returns initial state for unknown servers', () => {
        expect(harnessStore.getState(SERVER_A)).toEqual(INITIAL_AGENT_HARNESS_STATE);
    });

    it('isolates state across servers and cleans up only the removed server', () => {
        harnessStore.setEnvironment(SERVER_A, sampleEnv);
        harnessStore.setEnvironment(SERVER_B, {...sampleEnv, id: 'env2'});

        expect(harnessStore.getState(SERVER_A).environment?.id).toBe('env1');
        expect(harnessStore.getState(SERVER_B).environment?.id).toBe('env2');

        harnessStore.removeServer(SERVER_A);

        expect(harnessStore.getState(SERVER_A).environment).toBeNull();
        expect(harnessStore.getState(SERVER_B).environment?.id).toBe('env2');
    });

    it('updates environment status and providers on status event', () => {
        harnessStore.setEnvironment(SERVER_A, sampleEnv);
        harnessStore.handleEnvironmentStatusUpdated(SERVER_A, {
            environment_id: 'env1',
            status: 'ready',
            last_heartbeat_at: 9999,
            providers: [{
                id: 'prov1',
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
                update_at: 9999,
            }],
        });

        const state = harnessStore.getState(SERVER_A);
        expect(state.environment?.status).toBe('ready');
        expect(state.environment?.last_heartbeat_at).toBe(9999);
        expect(state.providers).toHaveLength(1);
    });

    it('handles secrets keys and unsupported flag', () => {
        harnessStore.setSecretKeys(SERVER_A, ['OPENAI_API_KEY']);
        expect(harnessStore.getState(SERVER_A).secretKeys).toEqual(['OPENAI_API_KEY']);
        expect(harnessStore.getState(SERVER_A).secretsSupported).toBe(true);

        harnessStore.setSecretsUnsupported(SERVER_A);
        expect(harnessStore.getState(SERVER_A).secretKeys).toEqual([]);
        expect(harnessStore.getState(SERVER_A).secretsSupported).toBe(false);
    });

    it('preserves concurrent changes on a timestamp tie and accepts a newer snapshot', () => {
        harnessStore.setThreads(SERVER_A, [sampleThread]);
        const beforeRefresh = harnessStore.getState(SERVER_A).threadsById;
        const archived = {...sampleThread, archived_at: sampleThread.update_at};
        harnessStore.upsertThread(SERVER_A, archived);
        harnessStore.setThreads(SERVER_A, [sampleThread], beforeRefresh);
        expect(harnessStore.getState(SERVER_A).threadsById.th1).toEqual(archived);

        const restored = {...sampleThread, update_at: sampleThread.update_at + 1};
        harnessStore.setThreads(SERVER_A, [restored], beforeRefresh);
        expect(harnessStore.getState(SERVER_A).threadsById.th1).toEqual(restored);
    });

    it('upserts and deletes threads via handleThreadUpdated', () => {
        harnessStore.handleThreadUpdated(SERVER_A, {thread: sampleThread, action: 'created'});
        expect(harnessStore.getState(SERVER_A).threadsById.th1?.title).toBe('Debug CI');

        harnessStore.handleThreadUpdated(SERVER_A, {
            thread: {...sampleThread, title: 'Renamed', archived_at: 5000},
            action: 'archived',
        });
        expect(harnessStore.getState(SERVER_A).threadsById.th1?.archived_at).toBe(5000);

        harnessStore.handleThreadUpdated(SERVER_A, {thread: sampleThread, action: 'deleted'});
        expect(harnessStore.getState(SERVER_A).threadsById.th1).toBeUndefined();
    });

    it('rejects late snapshots of an uncached deleted chat only for its server session', () => {
        harnessStore.removeThread(SERVER_A, sampleThread.id);
        harnessStore.setThreads(SERVER_A, [sampleThread]);
        harnessStore.upsertThread(SERVER_A, sampleThread);
        expect(harnessStore.getState(SERVER_A).threadsById.th1).toBeUndefined();

        harnessStore.upsertThread(SERVER_B, sampleThread);
        expect(harnessStore.getState(SERVER_B).threadsById.th1).toBe(sampleThread);
        harnessStore.removeServer(SERVER_A);
        harnessStore.setThreads(SERVER_A, [sampleThread]);
        expect(harnessStore.getState(SERVER_A).threadsById.th1).toBe(sampleThread);
    });

    it('keeps a resolved decision when a stale run or request arrives late', () => {
        const approved = {...sampleRequest, status: 'approved' as const, resolved_at: 4000};
        harnessStore.upsertRuntimeRequest(SERVER_A, approved);
        harnessStore.setRunDetail(SERVER_A, sampleRunDetail);
        expect(harnessStore.getState(SERVER_A).runtimeRequestsById.req1).toEqual(approved);
        expect(harnessStore.getState(SERVER_A).runDetailsByRunId.run1.requests).toEqual([approved]);

        harnessStore.upsertRuntimeRequest(SERVER_A, sampleRequest);
        expect(harnessStore.getState(SERVER_A).runtimeRequestsById.req1).toEqual(approved);
        expect(harnessStore.getState(SERVER_A).runDetailsByRunId.run1.requests).toEqual([approved]);
    });

    it.each(['completed', 'failed', 'interrupted'] as const)('keeps the %s status when an earlier approval read arrives', (status) => {
        const finished = {
            ...sampleRunDetail,
            run: {...sampleRunDetail.run, status, completed_at: 5000},
            items: [],
            requests: [],
        };
        harnessStore.setRunDetail(SERVER_A, finished);
        harnessStore.setRunDetail(SERVER_A, sampleRunDetail);
        harnessStore.upsertRuntimeRequest(SERVER_A, sampleRequest);

        expect(harnessStore.getState(SERVER_A).runDetailsByRunId.run1).toEqual(finished);
        expect(harnessStore.getState(SERVER_A).runtimeRequestsById.req1).toBeUndefined();
    });

    it('syncs runtime requests between runDetailsByRunId and runtimeRequestsById', () => {
        harnessStore.setRunDetail(SERVER_A, sampleRunDetail);
        expect(harnessStore.getState(SERVER_A).runtimeRequestsById.req1?.status).toBe('pending');

        const resolved: AgentRuntimeRequest = {
            ...sampleRequest,
            status: 'approved',
            resolved_at: 4000,
        };
        harnessStore.upsertRuntimeRequest(SERVER_A, resolved);

        const state = harnessStore.getState(SERVER_A);
        expect(state.runtimeRequestsById.req1?.status).toBe('approved');
        expect(state.runDetailsByRunId.run1?.requests[0].status).toBe('approved');
    });
});
