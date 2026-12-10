// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {fetchHarnessRunDetail} from '@agents/actions/remote/harness';
import {isAgentHarnessEnabledForServer} from '@agents/queries/harness';
import harnessStore from '@agents/store/harness_store';
import NetworkManager from '@managers/network_manager';

import type {
    AgentEnvironmentStatusUpdatedEventData,
    AgentRuntimeRequestEventData,
    AgentThreadUpdatedEventData,
} from '@agents/types';

export async function handleAgentThreadUpdated(
    serverUrl: string,
    msg: WebSocketMessage<AgentThreadUpdatedEventData>,
): Promise<void> {
    if (!msg.data?.thread) {
        return;
    }
    if (!(await isAgentHarnessEnabledForServer(serverUrl))) {
        return;
    }
    harnessStore.handleThreadUpdated(serverUrl, msg.data);
}

export async function handleAgentEnvironmentStatusUpdated(
    serverUrl: string,
    msg: WebSocketMessage<AgentEnvironmentStatusUpdatedEventData>,
): Promise<void> {
    if (!msg.data) {
        return;
    }
    if (!(await isAgentHarnessEnabledForServer(serverUrl))) {
        return;
    }
    harnessStore.handleEnvironmentStatusUpdated(serverUrl, msg.data);
}

export async function handleAgentRuntimeRequestEvent(
    serverUrl: string,
    msg: WebSocketMessage<AgentRuntimeRequestEventData>,
): Promise<void> {
    if (!msg.data?.request) {
        return;
    }
    if (!(await isAgentHarnessEnabledForServer(serverUrl))) {
        return;
    }
    harnessStore.upsertRuntimeRequest(serverUrl, msg.data.request);
}

/**
 * Reconcile harness thread, run-detail, and runtime-request caches when a
 * conversation-level resync event (agent_conversation_updated) arrives so the
 * approval UI (useHarnessRunDetail / useHarnessRuntimeRequests) converges even
 * when a fenced request/approval broadcast was skipped or saturated (Major #6).
 */
export async function reconcileHarnessConversation(
    serverUrl: string,
    conversationId: string,
): Promise<void> {
    if (!conversationId) {
        return;
    }
    if (!(await isAgentHarnessEnabledForServer(serverUrl))) {
        return;
    }

    const isTerminalRunStatus = (status?: string) =>
        status === 'completed' || status === 'failed' || status === 'interrupted';

    const state = harnessStore.getState(serverUrl);
    const runIds = new Set<string>();
    for (const detail of Object.values(state.runDetailsByRunId)) {
        if (detail?.run?.agent_thread_id !== conversationId || !detail.run.id) {
            continue;
        }

        // Exclude already-settled terminal runs with no pending requests so routine
        // conversation updates do not fan out GETs for historical completed runs (CR #4876232199).
        const hasPendingReq = (detail.requests ?? []).some((req) => req?.status === 'pending');
        if (!isTerminalRunStatus(detail.run.status) || hasPendingReq) {
            runIds.add(detail.run.id);
        }
    }
    for (const req of Object.values(state.runtimeRequestsById)) {
        if (req?.agent_thread_id === conversationId && req.run_id && req.status === 'pending') {
            runIds.add(req.run_id);
        }
    }

    try {
        const fetchStartedSeq = harnessStore.getMutationSeq(serverUrl);
        const client = NetworkManager.getClient(serverUrl);
        const threadDetail = await client.getHarnessThread(conversationId);
        if (threadDetail?.thread) {
            harnessStore.upsertThread(serverUrl, threadDetail.thread);
        }
        for (const req of threadDetail?.pending_requests ?? []) {
            if (req?.id) {
                harnessStore.upsertRuntimeRequest(serverUrl, req, fetchStartedSeq);
            }
            if (req?.run_id) {
                runIds.add(req.run_id);
            }
        }
        const runs = threadDetail?.runs ?? [];
        for (const run of runs) {
            if (!run?.id) {
                continue;
            }
            if (
                run.status === 'queued' ||
                run.status === 'provisioning_environment' ||
                run.status === 'running' ||
                run.status === 'waiting_approval' ||
                run.status === 'waiting_input'
            ) {
                runIds.add(run.id);
            }
        }
        if (runs.length > 0 && runIds.size === 0) {
            const latest = runs[runs.length - 1];
            if (latest?.id) {
                runIds.add(latest.id);
            }
        }
    } catch {
        // Non-harness plugin conversations return 404 from /agents/threads/{id};
        // still refresh any already-cached harness runs for this conversation.
    }

    if (runIds.size === 0) {
        return;
    }
    await Promise.allSettled(
        Array.from(runIds).map((runId) => fetchHarnessRunDetail(serverUrl, runId)),
    );
}
