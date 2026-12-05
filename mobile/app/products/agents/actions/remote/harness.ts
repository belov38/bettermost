// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import harnessStore from '@agents/store/harness_store';
import NetworkManager from '@managers/network_manager';
import {getFullErrorMessage} from '@utils/errors';
import {logError} from '@utils/log';

import type {
    AgentCreateThreadRequest,
    AgentEnvironment,
    AgentEnvironmentPatch,
    AgentProviderInstance,
    AgentRun,
    AgentRunDetail,
    AgentRuntimeRequest,
    AgentRuntimeRequestDecisionStatus,
    AgentStartTurnRequest,
    AgentThread,
    AgentThreadDetail,
    AgentThreadPatch,
} from '@agents/types';

function isSecretsUnsupportedError(error: unknown): boolean {
    if (!error || typeof error !== 'object') {
        return false;
    }
    const err = error as {status_code?: number; server_error_id?: string};
    return (
        err.status_code === 501 ||
        err.server_error_id === 'api.agent_harness.secrets_not_supported.app_error'
    );
}

export async function fetchHarnessEnvironment(
    serverUrl: string,
): Promise<{data?: AgentEnvironment; error?: string}> {
    try {
        const client = NetworkManager.getClient(serverUrl);
        const env = await client.getHarnessEnvironment();
        harnessStore.setEnvironment(serverUrl, env);
        return {data: env};
    } catch (error) {
        logError('[fetchHarnessEnvironment]', error);
        return {error: getFullErrorMessage(error)};
    }
}

export async function updateHarnessEnvironment(
    serverUrl: string,
    patch: AgentEnvironmentPatch,
): Promise<{data?: AgentEnvironment; error?: string}> {
    try {
        const client = NetworkManager.getClient(serverUrl);
        const env = await client.updateHarnessEnvironment(patch);
        harnessStore.setEnvironment(serverUrl, env);
        return {data: env};
    } catch (error) {
        logError('[updateHarnessEnvironment]', error);
        return {error: getFullErrorMessage(error)};
    }
}

export async function wakeHarnessEnvironment(
    serverUrl: string,
): Promise<{data?: AgentEnvironment; error?: string}> {
    try {
        const client = NetworkManager.getClient(serverUrl);
        const env = await client.wakeHarnessEnvironment();
        harnessStore.setEnvironment(serverUrl, env);
        return {data: env};
    } catch (error) {
        logError('[wakeHarnessEnvironment]', error);
        return {error: getFullErrorMessage(error)};
    }
}

export async function suspendHarnessEnvironment(
    serverUrl: string,
    force = false,
): Promise<{data?: AgentEnvironment; error?: string}> {
    try {
        const client = NetworkManager.getClient(serverUrl);
        const env = await client.suspendHarnessEnvironment(force);
        harnessStore.setEnvironment(serverUrl, env);
        return {data: env};
    } catch (error) {
        logError('[suspendHarnessEnvironment]', error);
        return {error: getFullErrorMessage(error)};
    }
}

export async function deleteHarnessEnvironment(
    serverUrl: string,
): Promise<{data?: boolean; error?: string}> {
    try {
        const client = NetworkManager.getClient(serverUrl);
        await client.deleteHarnessEnvironment();
        harnessStore.clearEnvironment(serverUrl);
        return {data: true};
    } catch (error) {
        logError('[deleteHarnessEnvironment]', error);
        return {error: getFullErrorMessage(error)};
    }
}

export async function recreateHarnessEnvironment(
    serverUrl: string,
): Promise<{data?: AgentEnvironment; error?: string}> {
    try {
        const client = NetworkManager.getClient(serverUrl);
        await client.deleteHarnessEnvironment();
        harnessStore.clearEnvironment(serverUrl);
        const freshEnv = await client.getHarnessEnvironment();
        harnessStore.setEnvironment(serverUrl, freshEnv);
        return {data: freshEnv};
    } catch (error) {
        logError('[recreateHarnessEnvironment]', error);
        return {error: getFullErrorMessage(error)};
    }
}

export async function fetchHarnessSecretKeys(
    serverUrl: string,
): Promise<{data?: string[]; unsupported?: boolean; error?: string}> {
    try {
        const client = NetworkManager.getClient(serverUrl);
        const res = await client.syncHarnessEnvironmentSecrets({}, []);
        const keys = res?.keys ?? [];
        harnessStore.setSecretKeys(serverUrl, keys);
        return {data: keys};
    } catch (error) {
        if (isSecretsUnsupportedError(error)) {
            harnessStore.setSecretsUnsupported(serverUrl);
            return {data: [], unsupported: true};
        }
        logError('[fetchHarnessSecretKeys]', error);
        return {error: getFullErrorMessage(error)};
    }
}

export async function syncHarnessSecrets(
    serverUrl: string,
    set: Record<string, string> = {},
    del: string[] = [],
): Promise<{data?: string[]; unsupported?: boolean; error?: string}> {
    try {
        const client = NetworkManager.getClient(serverUrl);
        const res = await client.syncHarnessEnvironmentSecrets(set, del);
        const keys = res?.keys ?? [];
        harnessStore.setSecretKeys(serverUrl, keys);
        return {data: keys};
    } catch (error) {
        if (isSecretsUnsupportedError(error)) {
            harnessStore.setSecretsUnsupported(serverUrl);
            return {unsupported: true, error: getFullErrorMessage(error)};
        }
        logError('[syncHarnessSecrets]', error);
        return {error: getFullErrorMessage(error)};
    }
}

export async function fetchHarnessProviders(
    serverUrl: string,
): Promise<{data?: AgentProviderInstance[]; error?: string}> {
    try {
        const client = NetworkManager.getClient(serverUrl);
        const providers = await client.listHarnessProviders();
        const list = providers ?? [];
        harnessStore.setProviders(serverUrl, list);
        return {data: list};
    } catch (error) {
        logError('[fetchHarnessProviders]', error);
        return {error: getFullErrorMessage(error)};
    }
}

export async function probeHarnessProviders(
    serverUrl: string,
    drivers?: string[],
): Promise<{data?: boolean; error?: string}> {
    try {
        const client = NetworkManager.getClient(serverUrl);
        await client.probeHarnessProviders(drivers);
        return {data: true};
    } catch (error) {
        logError('[probeHarnessProviders]', error);
        return {error: getFullErrorMessage(error)};
    }
}

export async function fetchHarnessThreads(
    serverUrl: string,
    archived = false,
    page = 0,
    perPage = 60,
): Promise<{data?: AgentThread[]; error?: string}> {
    try {
        const client = NetworkManager.getClient(serverUrl);
        const threads = await client.listHarnessThreads(archived, page, perPage);
        const list = threads ?? [];
        harnessStore.setThreads(serverUrl, list);
        return {data: list};
    } catch (error) {
        logError('[fetchHarnessThreads]', error);
        return {error: getFullErrorMessage(error)};
    }
}

export async function createHarnessThread(
    serverUrl: string,
    request: AgentCreateThreadRequest = {},
): Promise<{data?: AgentThread; error?: string}> {
    try {
        const client = NetworkManager.getClient(serverUrl);
        const thread = await client.createHarnessThread(request);
        harnessStore.upsertThread(serverUrl, thread);
        return {data: thread};
    } catch (error) {
        logError('[createHarnessThread]', error);
        return {error: getFullErrorMessage(error)};
    }
}

export async function fetchHarnessThread(
    serverUrl: string,
    threadId: string,
): Promise<{data?: AgentThreadDetail; error?: string}> {
    try {
        const client = NetworkManager.getClient(serverUrl);
        const detail = await client.getHarnessThread(threadId);
        if (detail?.thread) {
            harnessStore.upsertThread(serverUrl, detail.thread);
        }
        for (const req of detail?.pending_requests ?? []) {
            harnessStore.upsertRuntimeRequest(serverUrl, req);
        }
        return {data: detail};
    } catch (error) {
        logError('[fetchHarnessThread]', error);
        return {error: getFullErrorMessage(error)};
    }
}

export async function updateHarnessThread(
    serverUrl: string,
    threadId: string,
    patch: AgentThreadPatch,
): Promise<{data?: AgentThread; error?: string}> {
    try {
        const client = NetworkManager.getClient(serverUrl);
        const updated = await client.updateHarnessThread(threadId, patch);
        harnessStore.upsertThread(serverUrl, updated);
        return {data: updated};
    } catch (error) {
        logError('[updateHarnessThread]', error);
        return {error: getFullErrorMessage(error)};
    }
}

export async function archiveHarnessThread(
    serverUrl: string,
    threadId: string,
): Promise<{data?: AgentThread; error?: string}> {
    try {
        const client = NetworkManager.getClient(serverUrl);
        const updated = await client.archiveHarnessThread(threadId);
        harnessStore.upsertThread(serverUrl, updated);
        return {data: updated};
    } catch (error) {
        logError('[archiveHarnessThread]', error);
        return {error: getFullErrorMessage(error)};
    }
}

export async function unarchiveHarnessThread(
    serverUrl: string,
    threadId: string,
): Promise<{data?: AgentThread; error?: string}> {
    try {
        const client = NetworkManager.getClient(serverUrl);
        const updated = await client.unarchiveHarnessThread(threadId);
        harnessStore.upsertThread(serverUrl, updated);
        return {data: updated};
    } catch (error) {
        logError('[unarchiveHarnessThread]', error);
        return {error: getFullErrorMessage(error)};
    }
}

export async function deleteHarnessThread(
    serverUrl: string,
    threadId: string,
): Promise<{data?: boolean; error?: string}> {
    try {
        const client = NetworkManager.getClient(serverUrl);
        await client.deleteHarnessThread(threadId);
        harnessStore.removeThread(serverUrl, threadId);
        return {data: true};
    } catch (error) {
        logError('[deleteHarnessThread]', error);
        return {error: getFullErrorMessage(error)};
    }
}

export async function startHarnessTurn(
    serverUrl: string,
    threadId: string,
    request: AgentStartTurnRequest,
): Promise<{data?: AgentRun; error?: string}> {
    try {
        const client = NetworkManager.getClient(serverUrl);
        const run = await client.startHarnessTurn(threadId, request);
        return {data: run};
    } catch (error) {
        logError('[startHarnessTurn]', error);
        return {error: getFullErrorMessage(error)};
    }
}

export async function interruptHarnessThread(
    serverUrl: string,
    threadId: string,
): Promise<{data?: boolean; error?: string}> {
    try {
        const client = NetworkManager.getClient(serverUrl);
        await client.interruptHarnessThread(threadId);
        return {data: true};
    } catch (error) {
        logError('[interruptHarnessThread]', error);
        return {error: getFullErrorMessage(error)};
    }
}

export async function steerHarnessThread(
    serverUrl: string,
    threadId: string,
    message: string,
): Promise<{data?: boolean; error?: string}> {
    try {
        const client = NetworkManager.getClient(serverUrl);
        await client.steerHarnessThread(threadId, message);
        return {data: true};
    } catch (error) {
        logError('[steerHarnessThread]', error);
        return {error: getFullErrorMessage(error)};
    }
}

export async function fetchHarnessRunDetail(
    serverUrl: string,
    runId: string,
): Promise<{data?: AgentRunDetail; error?: string}> {
    try {
        const client = NetworkManager.getClient(serverUrl);
        const detail = await client.getHarnessRun(runId);
        harnessStore.setRunDetail(serverUrl, detail);
        return {data: detail};
    } catch (error) {
        logError('[fetchHarnessRunDetail]', error);
        return {error: getFullErrorMessage(error)};
    }
}

export async function respondHarnessRuntimeRequest(
    serverUrl: string,
    requestId: string,
    status: AgentRuntimeRequestDecisionStatus,
    response?: Record<string, unknown>,
): Promise<{data?: AgentRuntimeRequest; error?: string}> {
    try {
        const client = NetworkManager.getClient(serverUrl);
        const resolved = await client.respondHarnessRuntimeRequest(requestId, status, response);
        harnessStore.upsertRuntimeRequest(serverUrl, resolved);
        return {data: resolved};
    } catch (error) {
        logError('[respondHarnessRuntimeRequest]', error);
        return {error: getFullErrorMessage(error)};
    }
}

export async function cancelHarnessTurn(
    serverUrl: string,
    postId: string,
    threadId?: string,
): Promise<{data?: boolean; error?: string}> {
    try {
        const client = NetworkManager.getClient(serverUrl);
        if (threadId) {
            await client.interruptHarnessThread(threadId);
        } else {
            await client.stopGeneration(postId);
        }
        return {data: true};
    } catch (error) {
        if (threadId) {
            try {
                const client = NetworkManager.getClient(serverUrl);
                await client.stopGeneration(postId);
                return {data: true};
            } catch (fallbackErr) {
                logError('[cancelHarnessTurn.fallback]', fallbackErr);
                return {error: getFullErrorMessage(fallbackErr)};
            }
        }
        logError('[cancelHarnessTurn]', error);
        return {error: getFullErrorMessage(error)};
    }
}
