// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {useEffect, useMemo, useState} from 'react';
import {BehaviorSubject, type Observable} from 'rxjs';

import type {
    AgentEnvironment,
    AgentEnvironmentStatusUpdatedEventData,
    AgentProviderInstance,
    AgentRunDetail,
    AgentRuntimeRequest,
    AgentThread,
    AgentThreadUpdatedEventData,
} from '@agents/types';

export type AgentHarnessServerState = {
    environment: AgentEnvironment | null;
    providers: AgentProviderInstance[];
    secretKeys: string[];
    secretsSupported: boolean;
    threadsById: Record<string, AgentThread>;
    runDetailsByRunId: Record<string, AgentRunDetail>;
    runtimeRequestsById: Record<string, AgentRuntimeRequest>;
};

export const INITIAL_AGENT_HARNESS_STATE: AgentHarnessServerState = {
    environment: null,
    providers: [],
    secretKeys: [],
    secretsSupported: true,
    threadsById: {},
    runDetailsByRunId: {},
    runtimeRequestsById: {},
};

class HarnessStoreSingleton {
    private subjects: Record<string, BehaviorSubject<AgentHarnessServerState>> = {};

    private getSubject = (serverUrl: string): BehaviorSubject<AgentHarnessServerState> => {
        let subject = this.subjects[serverUrl];
        if (!subject) {
            subject = new BehaviorSubject<AgentHarnessServerState>(INITIAL_AGENT_HARNESS_STATE);
            this.subjects[serverUrl] = subject;
        }
        return subject;
    };

    getState = (serverUrl: string): AgentHarnessServerState => {
        return this.subjects[serverUrl]?.value ?? INITIAL_AGENT_HARNESS_STATE;
    };

    observeState = (serverUrl: string): Observable<AgentHarnessServerState> => {
        return this.getSubject(serverUrl).asObservable();
    };

    setEnvironment = (serverUrl: string, environment: AgentEnvironment | null): void => {
        const subject = this.getSubject(serverUrl);
        subject.next({
            ...subject.value,
            environment,
        });
    };

    clearEnvironment = (serverUrl: string): void => {
        const subject = this.getSubject(serverUrl);
        subject.next({
            ...subject.value,
            environment: null,
            providers: [],
            secretKeys: [],
        });
    };

    handleEnvironmentStatusUpdated = (
        serverUrl: string,
        data: AgentEnvironmentStatusUpdatedEventData,
    ): void => {
        const subject = this.getSubject(serverUrl);
        const current = subject.value;
        const nextEnv =
            current.environment && (!data.environment_id || current.environment.id === data.environment_id) ?{
                ...current.environment,
                status: data.status ?? current.environment.status,
                last_heartbeat_at: data.last_heartbeat_at ?? current.environment.last_heartbeat_at,
                workspace_root: data.workspace_root || current.environment.workspace_root,
            } :current.environment;

        subject.next({
            ...current,
            environment: nextEnv,
            providers: Array.isArray(data.providers) ? data.providers : current.providers,
        });
    };

    setProviders = (serverUrl: string, providers: AgentProviderInstance[]): void => {
        const subject = this.getSubject(serverUrl);
        subject.next({
            ...subject.value,
            providers: Array.isArray(providers) ? providers : [],
        });
    };

    setSecretKeys = (serverUrl: string, keys: string[]): void => {
        const subject = this.getSubject(serverUrl);
        subject.next({
            ...subject.value,
            secretKeys: Array.isArray(keys) ? keys : [],
            secretsSupported: true,
        });
    };

    setSecretsUnsupported = (serverUrl: string): void => {
        const subject = this.getSubject(serverUrl);
        subject.next({
            ...subject.value,
            secretKeys: [],
            secretsSupported: false,
        });
    };

    setThreads = (serverUrl: string, threads: AgentThread[]): void => {
        const subject = this.getSubject(serverUrl);
        const current = subject.value;
        const nextThreads = {...current.threadsById};
        for (const thread of threads) {
            if (thread?.id) {
                nextThreads[thread.id] = thread;
            }
        }
        subject.next({
            ...current,
            threadsById: nextThreads,
        });
    };

    upsertThread = (serverUrl: string, thread: AgentThread): void => {
        if (!thread?.id) {
            return;
        }
        const subject = this.getSubject(serverUrl);
        const current = subject.value;
        subject.next({
            ...current,
            threadsById: {
                ...current.threadsById,
                [thread.id]: thread,
            },
        });
    };

    removeThread = (serverUrl: string, threadId: string): void => {
        if (!threadId) {
            return;
        }
        const subject = this.getSubject(serverUrl);
        const current = subject.value;
        if (!(threadId in current.threadsById)) {
            return;
        }
        const nextThreads = {...current.threadsById};
        delete nextThreads[threadId];
        subject.next({
            ...current,
            threadsById: nextThreads,
        });
    };

    handleThreadUpdated = (serverUrl: string, data: AgentThreadUpdatedEventData): void => {
        const thread = data?.thread;
        if (!thread?.id) {
            return;
        }
        if (data.action === 'deleted') {
            this.removeThread(serverUrl, thread.id);
            return;
        }
        this.upsertThread(serverUrl, thread);
    };

    setRunDetail = (serverUrl: string, detail: AgentRunDetail): void => {
        if (!detail?.run?.id) {
            return;
        }
        const subject = this.getSubject(serverUrl);
        const current = subject.value;
        const nextRequests = {...current.runtimeRequestsById};
        for (const req of detail.requests ?? []) {
            if (req?.id) {
                nextRequests[req.id] = req;
            }
        }
        subject.next({
            ...current,
            runtimeRequestsById: nextRequests,
            runDetailsByRunId: {
                ...current.runDetailsByRunId,
                [detail.run.id]: detail,
            },
        });
    };

    upsertRuntimeRequest = (serverUrl: string, request: AgentRuntimeRequest): void => {
        if (!request?.id) {
            return;
        }
        const subject = this.getSubject(serverUrl);
        const current = subject.value;
        const nextRequests = {
            ...current.runtimeRequestsById,
            [request.id]: request,
        };

        const existingRun = current.runDetailsByRunId[request.run_id];
        if (!existingRun) {
            subject.next({
                ...current,
                runtimeRequestsById: nextRequests,
            });
            return;
        }

        const existingIdx = existingRun.requests.findIndex((r) => r.id === request.id);
        const updatedRunRequests = existingIdx >= 0 ?existingRun.requests.map((r, i) => (i === existingIdx ? request : r)) :[...existingRun.requests, request];

        subject.next({
            ...current,
            runtimeRequestsById: nextRequests,
            runDetailsByRunId: {
                ...current.runDetailsByRunId,
                [request.run_id]: {
                    ...existingRun,
                    requests: updatedRunRequests,
                },
            },
        });
    };

    removeServer = (serverUrl: string): void => {
        const subject = this.subjects[serverUrl];
        if (!subject) {
            return;
        }
        subject.next(INITIAL_AGENT_HARNESS_STATE);
        subject.complete();
        delete this.subjects[serverUrl];
    };
}

const harnessStore = new HarnessStoreSingleton();

export function useHarnessState(serverUrl: string): AgentHarnessServerState {
    const [state, setState] = useState<AgentHarnessServerState>(
        () => harnessStore.getState(serverUrl),
    );

    useEffect(() => {
        const subscription = harnessStore.observeState(serverUrl).subscribe(setState);
        return () => subscription.unsubscribe();
    }, [serverUrl]);

    return state;
}

export function useHarnessRunDetail(serverUrl: string, runId?: string): AgentRunDetail | undefined {
    const state = useHarnessState(serverUrl);
    return runId ? state.runDetailsByRunId[runId] : undefined;
}

export function useHarnessRuntimeRequests(serverUrl: string, runId?: string): AgentRuntimeRequest[] {
    const state = useHarnessState(serverUrl);
    return useMemo(() => {
        if (!runId) {
            return [];
        }
        const byId = new Map<string, AgentRuntimeRequest>();
        const runDetail = state.runDetailsByRunId[runId];
        for (const req of runDetail?.requests ?? []) {
            byId.set(req.id, req);
        }
        for (const req of Object.values(state.runtimeRequestsById)) {
            if (req.run_id === runId) {
                byId.set(req.id, req);
            }
        }
        return Array.from(byId.values()).sort((a, b) => a.create_at - b.create_at);
    }, [state.runDetailsByRunId, state.runtimeRequestsById, runId]);
}

export default harnessStore;
