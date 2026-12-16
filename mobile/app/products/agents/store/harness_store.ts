// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {useEffect, useMemo, useState} from 'react';
import {BehaviorSubject, type Observable} from 'rxjs';

import {SCHEDULE_LOAD_ERROR} from '@agents/constants';

import type {
    AgentEnvironment,
    AgentEnvironmentStatusUpdatedEventData,
    AgentProviderInstance,
    AgentRunDetail,
    AgentRunStatus,
    AgentRuntimeRequest,
    AgentSchedule,
    AgentSecretTemplate,
    AgentThread,
    AgentThreadUpdatedEventData,
} from '@agents/types';

export type AgentChatDraft = {
    prompt: string;
    files?: ExtractedFileInfo[];
    providerId?: string;
    runtimeMode?: string;
    title?: string;
    cwd?: string;
    sending?: boolean;
    error?: string;
};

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
    providersLoaded: boolean;
    secretKeys: string[];
    secretsSupported: boolean;
    secretTemplates: AgentSecretTemplate[];
    sharedEnvKeys: string[];
    threadsById: Record<string, AgentThread>;
    deletedThreadIds: ReadonlySet<string>;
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
    providersLoaded: false,
    secretKeys: [],
    secretsSupported: true,
    secretTemplates: [],
    sharedEnvKeys: [],
    threadsById: {},
    deletedThreadIds: new Set<string>(),
    runDetailsByRunId: {},
    runtimeRequestsById: {},
    schedulesById: {},
    schedulesLoaded: false,
    schedulesLoading: false,
    schedulesError: null,
    schedulesFetchSeq: 0,
    schedulesMutationGen: 0,
};

export function isTerminalRun(status: AgentRunStatus) {
    return status === 'completed' || status === 'failed' || status === 'interrupted';
}

// A resolved request cannot become pending again, even if an older read
// completes after the websocket event or the user's decision.
function isStaleRequest(existing: AgentRuntimeRequest | undefined, incoming: AgentRuntimeRequest) {
    return existing && existing.status !== 'pending' && incoming.status === 'pending';
}

class HarnessStoreSingleton {
    private subjects: Record<string, BehaviorSubject<AgentHarnessServerState>> = {};

    // Keep prompts in memory only. Typing must not redraw every subscriber to agent state.
    private chatDrafts: Record<string, BehaviorSubject<AgentChatDraft>> = {};

    getChatDraft = (serverUrl: string) => {
        if (!this.chatDrafts[serverUrl]) {
            this.chatDrafts[serverUrl] = new BehaviorSubject<AgentChatDraft>({prompt: ''});
        }
        return this.chatDrafts[serverUrl];
    };

    private getSubject = (serverUrl: string): BehaviorSubject<AgentHarnessServerState> => {
        let subject = this.subjects[serverUrl];
        if (!subject) {
            subject = new BehaviorSubject<AgentHarnessServerState>(INITIAL_AGENT_HARNESS_STATE);
            this.subjects[serverUrl] = subject;
        }
        return subject;
    };

    captureSession = (serverUrl: string) => {
        const session = this.getSubject(serverUrl);
        return () => this.subjects[serverUrl] === session;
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
            providersLoaded: false,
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
            providersLoaded: Array.isArray(data.providers) ? true : current.providersLoaded,
        });
    };

    setProviders = (serverUrl: string, providers: AgentProviderInstance[]): void => {
        const subject = this.getSubject(serverUrl);
        subject.next({
            ...subject.value,
            providers: Array.isArray(providers) ? providers : [],
            providersLoaded: true,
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

    setSecretTemplates = (serverUrl: string, templates: AgentSecretTemplate[], sharedEnvKeys: string[]): void => {
        const subject = this.getSubject(serverUrl);
        subject.next({
            ...subject.value,
            secretTemplates: Array.isArray(templates) ? templates : [],
            sharedEnvKeys: Array.isArray(sharedEnvKeys) ? sharedEnvKeys : [],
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

    setThreads = (serverUrl: string, threads: AgentThread[], beforeRefresh?: Record<string, AgentThread>): void => {
        const subject = this.getSubject(serverUrl);
        const current = subject.value;
        const nextThreads = {...current.threadsById};
        for (const thread of threads) {
            if (!thread?.id || current.deletedThreadIds.has(thread.id)) {
                continue;
            }

            // Preserve changes confirmed while this list request was in flight, even on a timestamp tie.
            const existing = current.threadsById[thread.id];
            const changed = beforeRefresh && beforeRefresh[thread.id] !== existing;
            if (existing?.update_at > thread.update_at || (changed && (!existing || existing.update_at === thread.update_at))) {
                continue;
            }
            nextThreads[thread.id] = thread;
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
        if (current.deletedThreadIds.has(thread.id)) {
            return;
        }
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

        // A notification can open a conversation before the inbox has cached it.
        // Keep only its ID until logout so late responses cannot restore it.
        if (current.deletedThreadIds.has(threadId)) {
            return;
        }
        const nextThreads = {...current.threadsById};
        delete nextThreads[threadId];
        subject.next({
            ...current,
            deletedThreadIds: new Set(current.deletedThreadIds).add(threadId),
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

        // A late notification read must not restore Stop on a finished turn.
        // Stop interrupts the entire thread, including any newer turn.
        const existingRun = current.runDetailsByRunId[detail.run.id];
        if (existingRun && isTerminalRun(existingRun.run.status) && !isTerminalRun(detail.run.status)) {
            return;
        }

        const nextRequests = {...current.runtimeRequestsById};
        const requests = (detail.requests ?? []).filter((req) => req?.id).map((req) => {
            const existing = nextRequests[req.id];
            if (isStaleRequest(existing, req)) {
                return existing;
            }
            nextRequests[req.id] = req;
            return req;
        });
        subject.next({
            ...current,
            runtimeRequestsById: nextRequests,
            runDetailsByRunId: {
                ...current.runDetailsByRunId,
                [detail.run.id]: {...detail, requests},
            },
        });
    };

    upsertRuntimeRequest = (serverUrl: string, request: AgentRuntimeRequest): void => {
        if (!request?.id) {
            return;
        }
        const subject = this.getSubject(serverUrl);
        const current = subject.value;
        const existingRun = current.runDetailsByRunId[request.run_id];
        if ((existingRun && isTerminalRun(existingRun.run.status) && request.status === 'pending') ||
            isStaleRequest(current.runtimeRequestsById[request.id], request)) {
            return;
        }
        const nextRequests = {
            ...current.runtimeRequestsById,
            [request.id]: request,
        };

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
            schedulesError: error || SCHEDULE_LOAD_ERROR.FAILED,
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
        const draft = this.chatDrafts[serverUrl];
        if (draft) {
            draft.next({prompt: ''});
            draft.complete();
            delete this.chatDrafts[serverUrl];
        }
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

        // A completion can arrive before the final request decision. A late
        // action button is misleading and could apply to an obsolete turn.
        const finished = runDetail && isTerminalRun(runDetail.run.status);
        return Array.from(byId.values()).filter((request) => !finished || request.status !== 'pending').
            sort((a, b) => a.create_at - b.create_at);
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
