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
    AgentSchedule,
    AgentThread,
    AgentThreadUpdatedEventData,
} from '@agents/types';

export type AgentSchedulesSummary = {
    loaded: boolean;
    total: number;
    active: number;
    paused: number;
    needsAttentionCount: number;
};

export type AgentHarnessServerState = {
    environment: AgentEnvironment | null;
    providers: AgentProviderInstance[];
    secretKeys: string[];
    secretsSupported: boolean;
    threadsById: Record<string, AgentThread>;
    runDetailsByRunId: Record<string, AgentRunDetail>;
    runtimeRequestsById: Record<string, AgentRuntimeRequest>;
    schedulesById: Record<string, AgentSchedule>;
    schedulesLoaded: boolean;
    schedulesLoading: boolean;
    schedulesError: string | null;
    schedulesFetchSeq: number;
    schedulesMutationGen: number;
};

export const INITIAL_AGENT_HARNESS_STATE: AgentHarnessServerState = {
    environment: null,
    providers: [],
    secretKeys: [],
    secretsSupported: true,
    threadsById: {},
    runDetailsByRunId: {},
    runtimeRequestsById: {},
    schedulesById: {},
    schedulesLoaded: false,
    schedulesLoading: false,
    schedulesError: null,
    schedulesFetchSeq: 0,
    schedulesMutationGen: 0,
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
        const currentEnv = subject.value.environment;
        if (environment && currentEnv && environment.id === currentEnv.id) {
            const currentRev = typeof currentEnv.update_at === 'number' && Number.isFinite(currentEnv.update_at) ? currentEnv.update_at : 0;
            const incomingRev = typeof environment.update_at === 'number' && Number.isFinite(environment.update_at) ? environment.update_at : 0;
            if (currentRev > 0) {
                // Once a positive revision is stored, reject unversioned (<= 0) conflicting updates,
                // older revisions, and equal-revision conflicting transitions (Major #2).
                if (incomingRev <= 0) {
                    if (environment.status !== currentEnv.status) {
                        return;
                    }
                    subject.next({
                        ...subject.value,
                        environment: {
                            ...environment,
                            update_at: currentRev,
                        },
                    });
                    return;
                }
                if (incomingRev < currentRev) {
                    return;
                }
                if (incomingRev === currentRev && environment.status !== currentEnv.status) {
                    return;
                }
            }
        }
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
        const matchesEnv = Boolean(current.environment && (!data.environment_id || current.environment.id === data.environment_id));
        const incomingRevision = typeof data.status_revision === 'number' && Number.isFinite(data.status_revision) && data.status_revision > 0 ? data.status_revision : undefined;
        const currentRevision = matchesEnv && typeof current.environment?.update_at === 'number' && Number.isFinite(current.environment.update_at) ? current.environment.update_at : 0;
        if (matchesEnv && currentRevision > 0) {
            const hasConflictingStatus = data.status !== undefined && data.status !== current.environment?.status;
            const hasProviders = Array.isArray(data.providers);
            if (incomingRevision === undefined) {
                // Once a positive revision is stored, reject unversioned conflicting updates
                // (and unversioned status-only updates) matching webapp (Major #2).
                if (hasConflictingStatus || !hasProviders) {
                    return;
                }
            } else {
                // Strict revision fencing matching webapp: reject older revisions and equal-revision
                // conflicting status transitions so cross-pod degraded broadcasts never regress ready.
                if (incomingRevision < currentRevision) {
                    return;
                }
                if (incomingRevision === currentRevision && (hasConflictingStatus || !hasProviders)) {
                    return;
                }
            }
        }
        const nextEnv =
            matchesEnv && current.environment ? {
                ...current.environment,
                status: data.status ?? current.environment.status,
                last_heartbeat_at: data.last_heartbeat_at ?? current.environment.last_heartbeat_at,
                workspace_root: data.workspace_root || current.environment.workspace_root,
                update_at: incomingRevision === undefined ? current.environment.update_at : Math.max(currentRevision, incomingRevision),
            } : current.environment;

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
        const freshIds = new Set((detail.requests ?? []).map((req) => req?.id).filter(Boolean));
        for (const [reqId, existing] of Object.entries(nextRequests)) {
            if (existing.run_id === detail.run.id && !freshIds.has(reqId)) {
                delete nextRequests[reqId];
            }
        }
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

    setSchedulesLoading = (serverUrl: string, fetchSeq: number): void => {
        const subject = this.getSubject(serverUrl);
        const current = subject.value;
        subject.next({
            ...current,
            schedulesFetchSeq: Math.max(current.schedulesFetchSeq, fetchSeq),
            schedulesLoading: true,
            schedulesError: null,
        });
    };

    setSchedulesError = (serverUrl: string, error: string, fetchSeq: number): void => {
        const subject = this.getSubject(serverUrl);
        const current = subject.value;
        if (fetchSeq < current.schedulesFetchSeq) {
            return;
        }
        subject.next({
            ...current,
            schedulesLoading: false,
            schedulesError: error || 'Failed to load schedules.',
        });
    };

    setSchedules = (
        serverUrl: string,
        schedules: AgentSchedule[],
        fetchSeq: number,
        mutationGenAtStart: number,
    ): void => {
        const subject = this.getSubject(serverUrl);
        const current = subject.value;
        if (fetchSeq < current.schedulesFetchSeq) {
            return;
        }
        if (mutationGenAtStart < current.schedulesMutationGen) {
            subject.next({
                ...current,
                schedulesLoading: false,
            });
            return;
        }
        const nextById: Record<string, AgentSchedule> = {};
        for (const item of schedules) {
            if (item?.id && !item.delete_at) {
                nextById[item.id] = item;
            }
        }
        subject.next({
            ...current,
            schedulesById: nextById,
            schedulesLoaded: true,
            schedulesLoading: false,
            schedulesError: null,
            schedulesFetchSeq: Math.max(current.schedulesFetchSeq, fetchSeq),
        });
    };

    upsertSchedule = (serverUrl: string, schedule: AgentSchedule): void => {
        if (!schedule?.id) {
            return;
        }
        const subject = this.getSubject(serverUrl);
        const current = subject.value;
        const nextById = {...current.schedulesById};
        if (schedule.delete_at) {
            delete nextById[schedule.id];
        } else {
            nextById[schedule.id] = schedule;
        }
        subject.next({
            ...current,
            schedulesById: nextById,
            schedulesError: null,
            schedulesMutationGen: current.schedulesMutationGen + 1,
        });
    };

    removeSchedule = (serverUrl: string, scheduleId: string): void => {
        if (!scheduleId) {
            return;
        }
        const subject = this.getSubject(serverUrl);
        const current = subject.value;
        const nextById = {...current.schedulesById};
        delete nextById[scheduleId];
        subject.next({
            ...current,
            schedulesById: nextById,
            schedulesError: null,
            schedulesMutationGen: current.schedulesMutationGen + 1,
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

export function sortAgentSchedules(schedules: AgentSchedule[]): AgentSchedule[] {
    const tier = (s: AgentSchedule): number => {
        if (s.enabled && Boolean(s.last_error?.trim())) {
            return 0; // Needs attention
        }
        if (s.enabled) {
            return 1; // Active
        }
        return 2; // Paused
    };
    return [...schedules].sort((a, b) => {
        const diff = tier(a) - tier(b);
        if (diff !== 0) {
            return diff;
        }
        return (a.title || '').localeCompare(b.title || '');
    });
}

export function useHarnessSchedules(serverUrl: string): AgentSchedule[] {
    const state = useHarnessState(serverUrl);
    return useMemo(() => {
        const list = Object.values(state.schedulesById).filter((s) => s && !s.delete_at);
        return sortAgentSchedules(list);
    }, [state.schedulesById]);
}

export function useHarnessSchedulesSummary(serverUrl: string): AgentSchedulesSummary {
    const state = useHarnessState(serverUrl);
    const schedules = useHarnessSchedules(serverUrl);
    return useMemo(() => {
        let active = 0;
        let paused = 0;
        let needsAttentionCount = 0;
        for (const s of schedules) {
            if (s.enabled) {
                active += 1;
                if (s.last_error?.trim()) {
                    needsAttentionCount += 1;
                }
            } else {
                paused += 1;
            }
        }
        return {
            loaded: state.schedulesLoaded,
            total: schedules.length,
            active,
            paused,
            needsAttentionCount,
        };
    }, [schedules, state.schedulesLoaded]);
}

export default harnessStore;
