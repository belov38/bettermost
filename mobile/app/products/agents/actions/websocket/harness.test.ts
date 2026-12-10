// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {isAgentHarnessEnabledForServer} from '@agents/queries/harness';
import harnessStore from '@agents/store/harness_store';

import {
    handleAgentEnvironmentStatusUpdated,
    handleAgentRuntimeRequestEvent,
    handleAgentThreadUpdated,
} from './harness';

import type {
    AgentEnvironment,
    AgentEnvironmentStatusUpdatedEventData,
    AgentRuntimeRequestEventData,
    AgentThreadUpdatedEventData,
} from '@agents/types';

jest.mock('@agents/queries/harness', () => ({
    isAgentHarnessEnabledForServer: jest.fn(),
}));

const SERVER_URL = 'https://test.mattermost.com';

const baseEnv: AgentEnvironment = {
    id: 'env1',
    owner_user_id: 'u1',
    name: 'Sandbox',
    provisioner_kind: 'k8s',
    status: 'suspended',
    workspace_root: '/workspace',
    idle_suspend_minutes: 30,
    last_activity_at: 100,
    last_heartbeat_at: 100,
    create_at: 100,
    update_at: 100,
    delete_at: 0,
};

describe('harness websocket event handlers', () => {
    beforeEach(() => {
        jest.clearAllMocks();
        harnessStore.removeServer(SERVER_URL);
        harnessStore.setEnvironment(SERVER_URL, baseEnv);
    });

    it('ignores all harness websocket events when EnableAgentHarness is false', async () => {
        jest.mocked(isAgentHarnessEnabledForServer).mockResolvedValue(false);

        await handleAgentEnvironmentStatusUpdated(SERVER_URL, {
            event: 'agent_environment_status_updated',
            data: {environment_id: 'env1', status: 'ready', status_revision: baseEnv.update_at + 1, last_heartbeat_at: 500},
        } as WebSocketMessage<AgentEnvironmentStatusUpdatedEventData>);

        await handleAgentThreadUpdated(SERVER_URL, {
            event: 'agent_thread_updated',
            data: {
                action: 'created',
                thread: {
                    id: 'th1',
                    owner_user_id: 'u1',
                    environment_id: 'env1',
                    channel_id: 'ch1',
                    root_post_id: 'p1',
                    bot_user_id: 'b1',
                    title: 'Test',
                    title_source: 'user',
                    driver_kind: 'codex',
                    archived_at: 0,
                    create_at: 1,
                    update_at: 1,
                    delete_at: 0,
                },
            },
        } as WebSocketMessage<AgentThreadUpdatedEventData>);

        await handleAgentRuntimeRequestEvent(SERVER_URL, {
            event: 'agent_runtime_request_opened',
            data: {
                request: {
                    id: 'req1',
                    run_id: 'run1',
                    agent_thread_id: 'th1',
                    kind: 'approval',
                    status: 'pending',
                    create_at: 1,
                    resolved_at: 0,
                },
            },
        } as WebSocketMessage<AgentRuntimeRequestEventData>);

        const state = harnessStore.getState(SERVER_URL);
        expect(state.environment?.status).toBe('suspended');
        expect(Object.keys(state.threadsById)).toHaveLength(0);
        expect(Object.keys(state.runtimeRequestsById)).toHaveLength(0);
    });

    it('updates harnessStore when EnableAgentHarness is true', async () => {
        jest.mocked(isAgentHarnessEnabledForServer).mockResolvedValue(true);

        await handleAgentEnvironmentStatusUpdated(SERVER_URL, {
            event: 'agent_environment_status_updated',
            data: {environment_id: 'env1', status: 'ready', status_revision: baseEnv.update_at + 1, last_heartbeat_at: 500},
        } as WebSocketMessage<AgentEnvironmentStatusUpdatedEventData>);

        await handleAgentThreadUpdated(SERVER_URL, {
            event: 'agent_thread_updated',
            data: {
                action: 'created',
                thread: {
                    id: 'th1',
                    owner_user_id: 'u1',
                    environment_id: 'env1',
                    channel_id: 'ch1',
                    root_post_id: 'p1',
                    bot_user_id: 'b1',
                    title: 'Test',
                    title_source: 'user',
                    driver_kind: 'codex',
                    archived_at: 0,
                    create_at: 1,
                    update_at: 1,
                    delete_at: 0,
                },
            },
        } as WebSocketMessage<AgentThreadUpdatedEventData>);

        await handleAgentRuntimeRequestEvent(SERVER_URL, {
            event: 'agent_runtime_request_opened',
            data: {
                request: {
                    id: 'req1',
                    run_id: 'run1',
                    agent_thread_id: 'th1',
                    kind: 'approval',
                    status: 'pending',
                    create_at: 1,
                    resolved_at: 0,
                },
            },
        } as WebSocketMessage<AgentRuntimeRequestEventData>);

        const state = harnessStore.getState(SERVER_URL);
        expect(state.environment?.status).toBe('ready');
        expect(state.threadsById.th1?.title).toBe('Test');
        expect(state.runtimeRequestsById.req1?.status).toBe('pending');
    });
});
