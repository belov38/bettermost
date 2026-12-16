// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {SCHEDULE_LOAD_ERROR} from '@agents/constants';
import harnessStore from '@agents/store/harness_store';
import NetworkManager from '@managers/network_manager';
import {getFullErrorMessage, getServerError} from '@utils/errors';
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
    AgentSchedule,
    AgentSecretRequest,
    AgentSecretTemplate,
    AgentStartTurnRequest,
    AgentThread,
    AgentThreadDetail,
    AgentThreadPatch,
    CreateAgentScheduleInput,
    UpdateAgentScheduleInput,
} from '@agents/types';

let schedulesFetchSeqCounter = 0;

// A server URL can be reused by a different account immediately after logout.
// Neither a previous response nor its in-flight promise belongs to that account.
type SchedulesRequest = {
    fetchSeq: number;
    isCurrent: () => boolean;
    promise: Promise<{data?: AgentSchedule[]; error?: string}>;
};
const inFlightSchedulesByServer = new Map<string, SchedulesRequest>();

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
    const isCurrent = harnessStore.captureSession(serverUrl);
    try {
        const client = NetworkManager.getClient(serverUrl);
        const env = await client.getHarnessEnvironment();
        if (!isCurrent()) {
            return {};
        }
        harnessStore.setEnvironment(serverUrl, env);
        return {data: env};
    } catch (error) {
        logError('[fetchHarnessEnvironment]', getFullErrorMessage(error));
        return {error: getFullErrorMessage(error)};
    }
}

export async function updateHarnessEnvironment(
    serverUrl: string,
    patch: AgentEnvironmentPatch,
): Promise<{data?: AgentEnvironment; error?: string}> {
    const isCurrent = harnessStore.captureSession(serverUrl);
    try {
        const client = NetworkManager.getClient(serverUrl);
        const env = await client.updateHarnessEnvironment(patch);
        if (!isCurrent()) {
            return {};
        }
        harnessStore.setEnvironment(serverUrl, env);
        return {data: env};
    } catch (error) {
        logError('[updateHarnessEnvironment]', getFullErrorMessage(error));
        return {error: getFullErrorMessage(error)};
    }
}

export async function wakeHarnessEnvironment(
    serverUrl: string,
): Promise<{data?: AgentEnvironment; error?: string}> {
    const isCurrent = harnessStore.captureSession(serverUrl);
    try {
        const client = NetworkManager.getClient(serverUrl);
        const env = await client.wakeHarnessEnvironment();
        if (!isCurrent()) {
            return {};
        }
        harnessStore.setEnvironment(serverUrl, env);
        return {data: env};
    } catch (error) {
        logError('[wakeHarnessEnvironment]', getFullErrorMessage(error));
        return {error: getFullErrorMessage(error)};
    }
}

export async function suspendHarnessEnvironment(
    serverUrl: string,
    force = false,
): Promise<{data?: AgentEnvironment; error?: string}> {
    const isCurrent = harnessStore.captureSession(serverUrl);
    try {
        const client = NetworkManager.getClient(serverUrl);
        const env = await client.suspendHarnessEnvironment(force);
        if (!isCurrent()) {
            return {};
        }
        harnessStore.setEnvironment(serverUrl, env);
        return {data: env};
    } catch (error) {
        logError('[suspendHarnessEnvironment]', getFullErrorMessage(error));
        return {error: getFullErrorMessage(error)};
    }
}

export async function deleteHarnessEnvironment(
    serverUrl: string,
): Promise<{data?: boolean; error?: string}> {
    const isCurrent = harnessStore.captureSession(serverUrl);
    try {
        const client = NetworkManager.getClient(serverUrl);
        await client.deleteHarnessEnvironment();
        if (!isCurrent()) {
            return {};
        }
        harnessStore.clearEnvironment(serverUrl);
        return {data: true};
    } catch (error) {
        logError('[deleteHarnessEnvironment]', getFullErrorMessage(error));
        return {error: getFullErrorMessage(error)};
    }
}

export async function recreateHarnessEnvironment(
    serverUrl: string,
): Promise<{data?: AgentEnvironment; error?: string}> {
    const isCurrent = harnessStore.captureSession(serverUrl);
    try {
        const client = NetworkManager.getClient(serverUrl);
        await client.deleteHarnessEnvironment();
        if (!isCurrent()) {
            return {};
        }
        harnessStore.clearEnvironment(serverUrl);
        const freshEnv = await client.getHarnessEnvironment();
        if (!isCurrent()) {
            return {};
        }
        harnessStore.setEnvironment(serverUrl, freshEnv);
        return {data: freshEnv};
    } catch (error) {
        logError('[recreateHarnessEnvironment]', getFullErrorMessage(error));
        return {error: getFullErrorMessage(error)};
    }
}

// Servers released before secret templates have no GET on this route.
function isMissingRouteError(error: unknown): boolean {
    const status = (error as {status_code?: number} | undefined)?.status_code;
    return status === 404 || status === 405;
}

export async function fetchHarnessSecretKeys(
    serverUrl: string,
): Promise<{data?: string[]; unsupported?: boolean; error?: string}> {
    const isCurrent = harnessStore.captureSession(serverUrl);
    try {
        const client = NetworkManager.getClient(serverUrl);
        let keys: string[];
        let templates: AgentSecretTemplate[] = [];
        let sharedEnvKeys: string[] = [];
        try {
            const res = await client.getHarnessEnvironmentSecrets();
            keys = res?.keys ?? [];
            templates = res?.templates ?? [];
            sharedEnvKeys = res?.shared_env_keys ?? [];
        } catch (error) {
            if (!isMissingRouteError(error)) {
                throw error;
            }
            const res = await client.syncHarnessEnvironmentSecrets({}, []);
            keys = res?.keys ?? [];
        }
        if (!isCurrent()) {
            return {};
        }
        harnessStore.setSecretTemplates(serverUrl, templates, sharedEnvKeys);
        harnessStore.setSecretKeys(serverUrl, keys);
        return {data: keys};
    } catch (error) {
        if (!isCurrent()) {
            return {};
        }
        if (isSecretsUnsupportedError(error)) {
            harnessStore.setSecretsUnsupported(serverUrl);
            return {data: [], unsupported: true};
        }
        logError('[fetchHarnessSecretKeys]', getFullErrorMessage(error));
        return {error: getFullErrorMessage(error)};
    }
}

export async function syncHarnessSecrets(
    serverUrl: string,
    set: Record<string, string> = {},
    del: string[] = [],
): Promise<{data?: string[]; unsupported?: boolean; error?: string}> {
    const isCurrent = harnessStore.captureSession(serverUrl);
    try {
        const client = NetworkManager.getClient(serverUrl);
        const res = await client.syncHarnessEnvironmentSecrets(set, del);
        if (!isCurrent()) {
            return {};
        }
        const keys = res?.keys ?? [];
        harnessStore.setSecretKeys(serverUrl, keys);
        return {data: keys};
    } catch (error) {
        if (!isCurrent()) {
            return {};
        }
        if (isSecretsUnsupportedError(error)) {
            harnessStore.setSecretsUnsupported(serverUrl);
            return {unsupported: true, error: getFullErrorMessage(error)};
        }
        logError('[syncHarnessSecrets]', getFullErrorMessage(error));
        return {error: getFullErrorMessage(error)};
    }
}

export async function fetchHarnessProviders(
    serverUrl: string,
): Promise<{data?: AgentProviderInstance[]; error?: string}> {
    const isCurrent = harnessStore.captureSession(serverUrl);
    try {
        const client = NetworkManager.getClient(serverUrl);
        const providers = await client.listHarnessProviders();
        if (!isCurrent()) {
            return {};
        }
        const list = providers ?? [];
        harnessStore.setProviders(serverUrl, list);
        return {data: list};
    } catch (error) {
        logError('[fetchHarnessProviders]', getFullErrorMessage(error));
        return {error: getFullErrorMessage(error)};
    }
}

export async function probeHarnessProviders(
    serverUrl: string,
    drivers?: string[],
): Promise<{data?: boolean; error?: string; errorId?: string}> {
    try {
        const client = NetworkManager.getClient(serverUrl);
        await client.probeHarnessProviders(drivers);
        return {data: true};
    } catch (error) {
        logError('[probeHarnessProviders]', getFullErrorMessage(error));
        return {error: getFullErrorMessage(error), errorId: getServerError(error)};
    }
}

export async function fetchHarnessThreads(
    serverUrl: string,
    archived = false,
    page = 0,
    perPage = 60,
): Promise<{data?: AgentThread[]; error?: string}> {
    const isCurrent = harnessStore.captureSession(serverUrl);
    try {
        const client = NetworkManager.getClient(serverUrl);
        const beforeRefresh = harnessStore.getState(serverUrl).threadsById;
        const threads = await client.listHarnessThreads(archived, page, perPage);
        if (!isCurrent()) {
            return {};
        }
        const list = threads ?? [];
        harnessStore.setThreads(serverUrl, list, beforeRefresh);
        return {data: list};
    } catch (error) {
        logError('[fetchHarnessThreads]', getFullErrorMessage(error));
        return {error: getFullErrorMessage(error)};
    }
}

export async function createHarnessThread(
    serverUrl: string,
    request: AgentCreateThreadRequest = {},
): Promise<{data?: AgentThread; error?: string}> {
    const isCurrent = harnessStore.captureSession(serverUrl);
    try {
        const client = NetworkManager.getClient(serverUrl);
        const thread = await client.createHarnessThread(request);
        if (!isCurrent()) {
            return {};
        }
        harnessStore.upsertThread(serverUrl, thread);
        return {data: thread};
    } catch (error) {
        logError('[createHarnessThread]', getFullErrorMessage(error));
        return {error: getFullErrorMessage(error)};
    }
}

// The routing observer verifies ownership before using a notification lookup.
export async function lookupHarnessThread(serverUrl: string, threadId: string): Promise<AgentThreadDetail | undefined> {
    try {
        const isCurrent = harnessStore.captureSession(serverUrl);
        const detail = await NetworkManager.getClient(serverUrl).getHarnessThread(threadId);
        return isCurrent() ? detail : undefined;
    } catch (error) {
        logError('[lookupHarnessThread]', getFullErrorMessage(error));
        return undefined;
    }
}

export async function fetchHarnessThread(
    serverUrl: string,
    threadId: string,
): Promise<{data?: AgentThreadDetail; error?: string}> {
    const isCurrent = harnessStore.captureSession(serverUrl);
    try {
        const client = NetworkManager.getClient(serverUrl);
        const beforeRefresh = harnessStore.getState(serverUrl).threadsById;
        const detail = await client.getHarnessThread(threadId);
        if (!isCurrent()) {
            return {};
        }
        if (detail?.thread) {
            harnessStore.setThreads(serverUrl, [detail.thread], beforeRefresh);
        }
        for (const req of detail?.pending_requests ?? []) {
            harnessStore.upsertRuntimeRequest(serverUrl, req);
        }
        return {data: detail};
    } catch (error) {
        logError('[fetchHarnessThread]', getFullErrorMessage(error));
        return {error: getFullErrorMessage(error)};
    }
}

export async function updateHarnessThread(
    serverUrl: string,
    threadId: string,
    patch: AgentThreadPatch,
): Promise<{data?: AgentThread; error?: string}> {
    const isCurrent = harnessStore.captureSession(serverUrl);
    try {
        const client = NetworkManager.getClient(serverUrl);
        const updated = await client.updateHarnessThread(threadId, patch);
        if (!isCurrent()) {
            return {};
        }
        harnessStore.upsertThread(serverUrl, updated);
        return {data: updated};
    } catch (error) {
        logError('[updateHarnessThread]', getFullErrorMessage(error));
        return {error: getFullErrorMessage(error)};
    }
}

// The archive flag can commit before run cleanup fails, with no thread event.
// Read back the state without replaying the mutation or hiding the original error.
async function reconcileThreadArchive(serverUrl: string, threadId: string, archived: boolean) {
    const isCurrent = harnessStore.captureSession(serverUrl);
    const {data} = await fetchHarnessThread(serverUrl, threadId);
    if (isCurrent() && !data?.thread) {
        // Unlike thread detail, the destination list does not require loading runs.
        await fetchHarnessThreads(serverUrl, archived);
    }
}

export async function archiveHarnessThread(
    serverUrl: string,
    threadId: string,
): Promise<{data?: AgentThread; error?: string}> {
    const isCurrent = harnessStore.captureSession(serverUrl);
    try {
        const client = NetworkManager.getClient(serverUrl);
        const updated = await client.archiveHarnessThread(threadId);
        if (!isCurrent()) {
            return {};
        }
        harnessStore.upsertThread(serverUrl, updated);
        return {data: updated};
    } catch (error) {
        if (!isCurrent()) {
            return {};
        }
        logError('[archiveHarnessThread]', getFullErrorMessage(error));
        await reconcileThreadArchive(serverUrl, threadId, true);
        return {error: getFullErrorMessage(error)};
    }
}

export async function unarchiveHarnessThread(
    serverUrl: string,
    threadId: string,
): Promise<{data?: AgentThread; error?: string}> {
    const isCurrent = harnessStore.captureSession(serverUrl);
    try {
        const client = NetworkManager.getClient(serverUrl);
        const updated = await client.unarchiveHarnessThread(threadId);
        if (!isCurrent()) {
            return {};
        }
        harnessStore.upsertThread(serverUrl, updated);
        return {data: updated};
    } catch (error) {
        if (!isCurrent()) {
            return {};
        }
        logError('[unarchiveHarnessThread]', getFullErrorMessage(error));
        await reconcileThreadArchive(serverUrl, threadId, false);
        return {error: getFullErrorMessage(error)};
    }
}

export async function deleteHarnessThread(
    serverUrl: string,
    threadId: string,
): Promise<{data?: boolean; error?: string}> {
    const isCurrent = harnessStore.captureSession(serverUrl);
    try {
        const client = NetworkManager.getClient(serverUrl);
        await client.deleteHarnessThread(threadId);
        if (!isCurrent()) {
            return {};
        }
        harnessStore.removeThread(serverUrl, threadId);
        return {data: true};
    } catch (error) {
        logError('[deleteHarnessThread]', getFullErrorMessage(error));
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
        logError('[startHarnessTurn]', getFullErrorMessage(error));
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
        logError('[interruptHarnessThread]', getFullErrorMessage(error));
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
        logError('[steerHarnessThread]', getFullErrorMessage(error));
        return {error: getFullErrorMessage(error)};
    }
}

export async function fetchHarnessRunDetail(
    serverUrl: string,
    runId: string,
): Promise<{data?: AgentRunDetail; error?: string}> {
    try {
        const client = NetworkManager.getClient(serverUrl);
        const isCurrentSession = harnessStore.captureSession(serverUrl);
        const detail = await client.getHarnessRun(runId);
        if (!isCurrentSession()) {
            return {};
        }
        harnessStore.setRunDetail(serverUrl, detail);
        return {data: detail};
    } catch (error) {
        logError('[fetchHarnessRunDetail]', getFullErrorMessage(error));
        return {error: getFullErrorMessage(error)};
    }
}

export async function respondHarnessRuntimeRequest(
    serverUrl: string,
    requestId: string,
    status: AgentRuntimeRequestDecisionStatus,
    response?: Record<string, unknown>,
): Promise<{data?: AgentRuntimeRequest; error?: string}> {
    const isCurrent = harnessStore.captureSession(serverUrl);
    try {
        const client = NetworkManager.getClient(serverUrl);
        const resolved = await client.respondHarnessRuntimeRequest(requestId, status, response);
        if (!isCurrent()) {
            return {};
        }
        harnessStore.upsertRuntimeRequest(serverUrl, resolved);
        return {data: resolved};
    } catch (error) {
        logError('[respondHarnessRuntimeRequest]', getFullErrorMessage(error));
        return {error: getFullErrorMessage(error)};
    }
}

export async function cancelHarnessTurn(
    serverUrl: string,
    postId: string,
    threadId?: string,
): Promise<{data?: boolean; error?: string}> {
    const isCurrent = harnessStore.captureSession(serverUrl);
    try {
        const client = NetworkManager.getClient(serverUrl);
        if (threadId) {
            await client.interruptHarnessThread(threadId);
        } else {
            await client.stopGeneration(postId);
        }
        return {data: true};
    } catch (error) {
        if (!isCurrent()) {
            return {};
        }
        if (threadId) {
            try {
                const client = NetworkManager.getClient(serverUrl);
                await client.stopGeneration(postId);
                return {data: true};
            } catch (fallbackErr) {
                logError('[cancelHarnessTurn.fallback]', getFullErrorMessage(fallbackErr));
                return {error: getFullErrorMessage(fallbackErr)};
            }
        }
        logError('[cancelHarnessTurn]', getFullErrorMessage(error));
        return {error: getFullErrorMessage(error)};
    }
}

export async function fetchHarnessSchedules(
    serverUrl: string,
    options: {force?: boolean; mutationRetries?: number} = {},
): Promise<{data?: AgentSchedule[]; error?: string}> {
    if (!serverUrl) {
        return {data: []};
    }
    const existing = inFlightSchedulesByServer.get(serverUrl);
    if (!options.force && existing?.isCurrent()) {
        return existing.promise;
    }

    const isCurrent = harnessStore.captureSession(serverUrl);
    const fetchSeq = ++schedulesFetchSeqCounter;
    const mutationGenAtStart = harnessStore.getState(serverUrl).schedulesMutationGen;
    harnessStore.setSchedulesLoading(serverUrl, fetchSeq);

    const promise = (async (): Promise<{data?: AgentSchedule[]; error?: string}> => {
        try {
            const client = NetworkManager.getClient(serverUrl);
            const schedules = await client.listHarnessSchedules();
            if (!isCurrent()) {
                return {};
            }
            const latestState = harnessStore.getState(serverUrl);
            if (fetchSeq < latestState.schedulesFetchSeq) {
                return {data: []};
            }
            if (latestState.schedulesMutationGen !== mutationGenAtStart) {
                if (inFlightSchedulesByServer.get(serverUrl)?.fetchSeq === fetchSeq) {
                    inFlightSchedulesByServer.delete(serverUrl);
                }
                const retries = options.mutationRetries ?? 0;
                if (retries < 2) {
                    return fetchHarnessSchedules(serverUrl, {force: true, mutationRetries: retries + 1});
                }
                harnessStore.setSchedulesError(serverUrl, SCHEDULE_LOAD_ERROR.CHANGED, fetchSeq);
                return {error: SCHEDULE_LOAD_ERROR.CHANGED};
            }
            harnessStore.setSchedules(serverUrl, schedules, fetchSeq, mutationGenAtStart);
            return {data: schedules};
        } catch (error) {
            if (!isCurrent()) {
                return {};
            }
            const message = getFullErrorMessage(error);
            harnessStore.setSchedulesError(serverUrl, message, fetchSeq);
            logError('[fetchHarnessSchedules]', getFullErrorMessage(error));
            return {error: message};
        } finally {
            if (inFlightSchedulesByServer.get(serverUrl)?.fetchSeq === fetchSeq) {
                inFlightSchedulesByServer.delete(serverUrl);
            }
        }
    })();

    inFlightSchedulesByServer.set(serverUrl, {fetchSeq, isCurrent, promise});
    return promise;
}

export async function createHarnessSchedule(
    serverUrl: string,
    input: CreateAgentScheduleInput,
): Promise<{data?: AgentSchedule; error?: string}> {
    const isCurrent = harnessStore.captureSession(serverUrl);
    try {
        const client = NetworkManager.getClient(serverUrl);
        const created = await client.createHarnessSchedule(input);
        if (!isCurrent()) {
            return {};
        }
        harnessStore.upsertSchedule(serverUrl, created);
        return {data: created};
    } catch (error) {
        logError('[createHarnessSchedule]', getFullErrorMessage(error));
        return {error: getFullErrorMessage(error)};
    }
}

export async function updateHarnessSchedule(
    serverUrl: string,
    scheduleId: string,
    patch: UpdateAgentScheduleInput,
): Promise<{data?: AgentSchedule; error?: string}> {
    const isCurrent = harnessStore.captureSession(serverUrl);
    try {
        const client = NetworkManager.getClient(serverUrl);
        const updated = await client.updateHarnessSchedule(scheduleId, patch);
        if (!isCurrent()) {
            return {};
        }
        harnessStore.upsertSchedule(serverUrl, updated);
        return {data: updated};
    } catch (error) {
        logError('[updateHarnessSchedule]', getFullErrorMessage(error));
        return {error: getFullErrorMessage(error)};
    }
}

export async function deleteHarnessSchedule(
    serverUrl: string,
    scheduleId: string,
): Promise<{data?: boolean; error?: string}> {
    const isCurrent = harnessStore.captureSession(serverUrl);
    try {
        const client = NetworkManager.getClient(serverUrl);
        await client.deleteHarnessSchedule(scheduleId);
        if (!isCurrent()) {
            return {};
        }
        harnessStore.removeSchedule(serverUrl, scheduleId);
        return {data: true};
    } catch (error) {
        logError('[deleteHarnessSchedule]', getFullErrorMessage(error));
        return {error: getFullErrorMessage(error)};
    }
}

export async function runHarnessScheduleNow(
    serverUrl: string,
    scheduleId: string,
): Promise<{data?: AgentRun; error?: string}> {
    const isCurrent = harnessStore.captureSession(serverUrl);
    try {
        const client = NetworkManager.getClient(serverUrl);
        const run = await client.runHarnessScheduleNow(scheduleId);
        if (!isCurrent()) {
            return {};
        }
        await fetchHarnessSchedules(serverUrl, {force: true});
        return {data: run};
    } catch (error) {
        logError('[runHarnessScheduleNow]', getFullErrorMessage(error));
        return {error: getFullErrorMessage(error)};
    }
}

export async function fetchHarnessArtifactHtml(
    serverUrl: string,
    artifactId: string,
    theme: 'light' | 'dark' = 'light',
): Promise<{data?: string; error?: string}> {
    try {
        const client = NetworkManager.getClient(serverUrl);
        const html = await client.getHarnessArtifactHtml(artifactId, theme);
        return {data: html};
    } catch (error) {
        logError('[fetchHarnessArtifactHtml]', getFullErrorMessage(error));
        return {error: getFullErrorMessage(error)};
    }
}

export function isSecureSecretTransport(serverUrl: string): boolean {
    const trimmed = (serverUrl || '').trim().toLowerCase();
    if (trimmed.startsWith('https://')) {
        return true;
    }
    return (/^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?:\/|$)/).test(trimmed);
}

export async function fetchHarnessSecretRequests(
    serverUrl: string,
    threadId: string,
): Promise<{data?: AgentSecretRequest[]; error?: string}> {
    if (!serverUrl || !threadId) {
        return {data: []};
    }
    if (!isSecureSecretTransport(serverUrl)) {
        return {error: 'HTTPS connection required to handle secrets.'};
    }
    try {
        const client = NetworkManager.getClient(serverUrl);
        const list = await client.listHarnessSecretRequests(threadId);
        return {data: list};
    } catch (error) {
        logError('[fetchHarnessSecretRequests]', getFullErrorMessage(error));
        return {error: getFullErrorMessage(error)};
    }
}

export async function submitHarnessSecretRequest(
    serverUrl: string,
    requestId: string,
    value: string,
): Promise<{data?: {status: string}; error?: string}> {
    if (!isSecureSecretTransport(serverUrl)) {
        return {error: 'HTTPS connection required to submit secrets.'};
    }
    try {
        const client = NetworkManager.getClient(serverUrl);
        const res = await client.submitHarnessSecretRequest(requestId, value);
        return {data: res};
    } catch (error) {
        logError('[submitHarnessSecretRequest]', getFullErrorMessage(error));
        return {error: getFullErrorMessage(error)};
    }
}

export async function declineHarnessSecretRequest(
    serverUrl: string,
    requestId: string,
): Promise<{data?: {status: string}; error?: string}> {
    if (!isSecureSecretTransport(serverUrl)) {
        return {error: 'HTTPS connection required to decline secrets.'};
    }
    try {
        const client = NetworkManager.getClient(serverUrl);
        const res = await client.declineHarnessSecretRequest(requestId);
        return {data: res};
    } catch (error) {
        logError('[declineHarnessSecretRequest]', getFullErrorMessage(error));
        return {error: getFullErrorMessage(error)};
    }
}
