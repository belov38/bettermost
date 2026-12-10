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
            status_revision: 1001,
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

    it('enforces strict monotonic revision fencing on both WS and REST environment updates', () => {
        harnessStore.setEnvironment(SERVER_A, {
            ...sampleEnv,
            id: 'env_rev_mobile',
            status: 'ready',
            update_at: 2500,
        });

        // Older WS degraded revision MUST be ignored.
        harnessStore.handleEnvironmentStatusUpdated(SERVER_A, {
            environment_id: 'env_rev_mobile',
            status: 'degraded',
            status_revision: 2200,
        });
        expect(harnessStore.getState(SERVER_A).environment?.status).toBe('ready');
        expect(harnessStore.getState(SERVER_A).environment?.update_at).toBe(2500);

        // Equal-revision conflicting WS transition MUST be ignored.
        harnessStore.handleEnvironmentStatusUpdated(SERVER_A, {
            environment_id: 'env_rev_mobile',
            status: 'degraded',
            status_revision: 2500,
        });
        expect(harnessStore.getState(SERVER_A).environment?.status).toBe('ready');
        expect(harnessStore.getState(SERVER_A).environment?.update_at).toBe(2500);

        // Stale and equal-revision conflicting REST updates MUST be ignored.
        harnessStore.setEnvironment(SERVER_A, {
            ...sampleEnv,
            id: 'env_rev_mobile',
            status: 'degraded',
            update_at: 2400,
        });
        expect(harnessStore.getState(SERVER_A).environment?.status).toBe('ready');
        expect(harnessStore.getState(SERVER_A).environment?.update_at).toBe(2500);

        harnessStore.setEnvironment(SERVER_A, {
            ...sampleEnv,
            id: 'env_rev_mobile',
            status: 'degraded',
            update_at: 2500,
        });
        expect(harnessStore.getState(SERVER_A).environment?.status).toBe('ready');
        expect(harnessStore.getState(SERVER_A).environment?.update_at).toBe(2500);

        // Unversioned (missing or 0 status_revision) conflicting WS updates MUST be rejected once a positive revision is stored!
        harnessStore.handleEnvironmentStatusUpdated(SERVER_A, {
            environment_id: 'env_rev_mobile',
            status: 'degraded',
        });
        expect(harnessStore.getState(SERVER_A).environment?.status).toBe('ready');
        expect(harnessStore.getState(SERVER_A).environment?.update_at).toBe(2500);

        harnessStore.handleEnvironmentStatusUpdated(SERVER_A, {
            environment_id: 'env_rev_mobile',
            status: 'degraded',
            status_revision: 0,
        });
        expect(harnessStore.getState(SERVER_A).environment?.status).toBe('ready');
        expect(harnessStore.getState(SERVER_A).environment?.update_at).toBe(2500);

        // Unversioned (update_at=0) conflicting REST snapshot MUST also be rejected!
        harnessStore.setEnvironment(SERVER_A, {
            ...sampleEnv,
            id: 'env_rev_mobile',
            status: 'degraded',
            update_at: 0,
        });
        expect(harnessStore.getState(SERVER_A).environment?.status).toBe('ready');
        expect(harnessStore.getState(SERVER_A).environment?.update_at).toBe(2500);

        // Strictly newer WS revision IS accepted.
        harnessStore.handleEnvironmentStatusUpdated(SERVER_A, {
            environment_id: 'env_rev_mobile',
            status: 'degraded',
            status_revision: 2600,
        });
        expect(harnessStore.getState(SERVER_A).environment?.status).toBe('degraded');
        expect(harnessStore.getState(SERVER_A).environment?.update_at).toBe(2600);
    });
});
