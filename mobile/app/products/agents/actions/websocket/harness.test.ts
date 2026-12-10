// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {refetchConversation} from '@agents/actions/remote/conversation';
import {fetchHarnessRunDetail} from '@agents/actions/remote/harness';
import {isAgentHarnessEnabledForServer} from '@agents/queries/harness';
import harnessStore from '@agents/store/harness_store';
import NetworkManager from '@managers/network_manager';

import {
    handleAgentEnvironmentStatusUpdated,
    handleAgentRuntimeRequestEvent,
    handleAgentThreadUpdated,
    reconcileHarnessConversation,
} from './harness';

import {handleAgentConversationUpdated} from './index';

import type {
    AgentEnvironment,
    AgentEnvironmentStatusUpdatedEventData,
    AgentRunDetail,
    AgentRuntimeRequestEventData,
    AgentThreadDetail,
    AgentThreadUpdatedEventData,
} from '@agents/types';

jest.mock('@agents/actions/remote/conversation', () => ({
    refetchConversation: jest.fn(),
}));

jest.mock('@agents/queries/harness', () => ({
    isAgentHarnessEnabledForServer: jest.fn(),
}));

jest.mock('@managers/network_manager', () => ({
    __esModule: true,
    default: {
        getClient: jest.fn(),
    },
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

    it('reconciles harness run detail and runtime request approval cache on agent_conversation_updated', async () => {
        jest.mocked(isAgentHarnessEnabledForServer).mockResolvedValue(true);

        // Seed stale waiting_approval + pending runtime request cached from before approval resync.
        harnessStore.setRunDetail(SERVER_URL, {
            run: {
                id: 'run1',
                agent_thread_id: 'th1',
                driver_kind: 'codex',
                status: 'waiting_approval',
                started_at: 10,
                completed_at: 0,
                create_at: 10,
            },
            items: [],
            requests: [
                {
                    id: 'req1',
                    run_id: 'run1',
                    agent_thread_id: 'th1',
                    kind: 'approval',
                    status: 'pending',
                    create_at: 11,
                    resolved_at: 0,
                },
                {
                    id: 'req-stale',
                    run_id: 'run1',
                    agent_thread_id: 'th1',
                    kind: 'approval',
                    status: 'pending',
                    create_at: 12,
                    resolved_at: 0,
                },
            ],
        });

        const updatedThreadDetail: AgentThreadDetail = {
            thread: {
                id: 'th1',
                owner_user_id: 'u1',
                environment_id: 'env1',
                channel_id: 'ch1',
                root_post_id: 'p1',
                bot_user_id: 'bot1',
                title: 'Reconciled Thread',
                title_source: 'auto',
                driver_kind: 'codex',
                archived_at: 0,
                create_at: 1,
                update_at: 20,
                delete_at: 0,
            },
            runs: [
                {
                    id: 'run1',
                    agent_thread_id: 'th1',
                    driver_kind: 'codex',
                    status: 'running',
                    started_at: 10,
                    completed_at: 0,
                    create_at: 10,
                },
            ],
            pending_requests: [],
        };

        const updatedRunDetail: AgentRunDetail = {
            run: updatedThreadDetail.runs[0],
            thread: updatedThreadDetail.thread,
            items: [],
            requests: [
                {
                    id: 'req1',
                    run_id: 'run1',
                    agent_thread_id: 'th1',
                    kind: 'approval',
                    status: 'approved',
                    create_at: 11,
                    resolved_at: 25,
                },
            ],
        };

        const mockClient = {
            getHarnessThread: jest.fn().mockResolvedValue(updatedThreadDetail),
            getHarnessRun: jest.fn().mockResolvedValue(updatedRunDetail),
        };
        jest.mocked(NetworkManager.getClient).mockReturnValue(mockClient as any);

        handleAgentConversationUpdated(SERVER_URL, {
            event: 'custom_mattermost-ai_conversation_updated',
            data: {conversation_id: 'th1'},
        } as WebSocketMessage<{conversation_id?: string}>);

        // Flush the async reconcile triggered by handleAgentConversationUpdated (and also verify direct await).
        await reconcileHarnessConversation(SERVER_URL, 'th1');

        expect(refetchConversation).toHaveBeenCalledWith(SERVER_URL, 'th1');
        expect(mockClient.getHarnessThread).toHaveBeenCalledWith('th1');
        expect(mockClient.getHarnessRun).toHaveBeenCalledWith('run1');

        const state = harnessStore.getState(SERVER_URL);
        expect(state.runDetailsByRunId.run1?.run.status).toBe('running');
        expect(state.runDetailsByRunId.run1?.requests[0]?.status).toBe('approved');
        expect(state.runtimeRequestsById.req1?.status).toBe('approved');
        expect(state.runtimeRequestsById['req-stale']).toBeUndefined();
    });

    it('preserves newer WS approval updates and newly opened requests when a delayed resync GET resolves later (Round 20 Major #6)', async () => {
        jest.mocked(isAgentHarnessEnabledForServer).mockResolvedValue(true);

        const initialReq = {
            id: 'req1',
            run_id: 'run1',
            agent_thread_id: 'th1',
            kind: 'approval' as const,
            status: 'pending' as const,
            create_at: 11,
            resolved_at: 0,
        };
        const baseThread: AgentThreadDetail['thread'] = {
            id: 'th1',
            owner_user_id: 'u1',
            environment_id: 'env1',
            channel_id: 'ch1',
            root_post_id: 'p1',
            bot_user_id: 'bot1',
            title: 'Live Thread',
            title_source: 'auto',
            driver_kind: 'codex',
            archived_at: 0,
            create_at: 1,
            update_at: 20,
            delete_at: 0,
        };
        const baseRun: AgentRunDetail['run'] = {
            id: 'run1',
            agent_thread_id: 'th1',
            driver_kind: 'codex',
            status: 'running',
            started_at: 10,
            completed_at: 0,
            create_at: 10,
        };

        harnessStore.setRunDetail(SERVER_URL, {
            run: baseRun,
            thread: baseThread,
            items: [],
            requests: [initialReq],
        });

        let resolveDelayedGet!: (detail: AgentRunDetail) => void;
        const delayedGetPromise = new Promise<AgentRunDetail>((resolve) => {
            resolveDelayedGet = resolve;
        });
        const mockClient = {
            getHarnessRun: jest.fn().mockReturnValue(delayedGetPromise),
        };
        jest.mocked(NetworkManager.getClient).mockReturnValue(mockClient as any);

        // Start fetchHarnessRunDetail BEFORE newer WS events arrive.
        const fetchPromise = fetchHarnessRunDetail(SERVER_URL, 'run1');

        // While GET is in flight:
        // 1) WS delivers approval resolution for req1
        await handleAgentRuntimeRequestEvent(SERVER_URL, {
            event: 'agent_runtime_request_resolved',
            data: {
                request: {
                    ...initialReq,
                    status: 'approved',
                    resolved_at: 25,
                },
            },
        } as WebSocketMessage<AgentRuntimeRequestEventData>);

        // 2) WS opens a brand new request req2 for the same run
        await handleAgentRuntimeRequestEvent(SERVER_URL, {
            event: 'agent_runtime_request_opened',
            data: {
                request: {
                    id: 'req2',
                    run_id: 'run1',
                    agent_thread_id: 'th1',
                    kind: 'approval',
                    status: 'pending',
                    create_at: 30,
                    resolved_at: 0,
                },
            },
        } as WebSocketMessage<AgentRuntimeRequestEventData>);

        // Now resolve the stale GET containing only req1: pending (and missing req2).
        resolveDelayedGet({
            run: baseRun,
            thread: baseThread,
            items: [],
            requests: [initialReq],
        });
        await fetchPromise;

        const state = harnessStore.getState(SERVER_URL);
        expect(state.runtimeRequestsById.req1?.status).toBe('approved');
        expect(state.runtimeRequestsById.req2?.status).toBe('pending');
        const detailRequests = state.runDetailsByRunId.run1?.requests ?? [];
        expect(detailRequests.find((r) => r.id === 'req1')?.status).toBe('approved');
        expect(detailRequests.find((r) => r.id === 'req2')?.status).toBe('pending');
    });
});
