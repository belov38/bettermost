// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import type {
    AgentAnnotation,
    AgentEnvironment,
    AgentProviderInstance,
    AgentRunDetail,
    AgentRuntimeRequest,
    AgentSchedule,
    AgentSecretTemplate,
    AgentThread,
    AgentThreadDetail,
    AgentToolCall,
} from '@mattermost/types/agent_harness';

export type AgentPostStreamState = {
    postId: string;
    threadId?: string;
    runId?: string;
    terminalStatus?: 'completed' | 'interrupted' | 'failed';
    text?: string;
    reasoning?: string;
    isReasoningDone: boolean;
    isStreaming: boolean;
    cancelled: boolean;
    toolCalls?: AgentToolCall[];
    annotations?: AgentAnnotation[];
    updatedAt: number;
};

export type AgentHarnessViewState = {
    streamsByPostId: Record<string, AgentPostStreamState>;
    runDetailsByRunId: Record<string, AgentRunDetail>;
    runtimeRequestsById: Record<string, AgentRuntimeRequest>;
    environment: AgentEnvironment | null;
    providers: AgentProviderInstance[];
    providersLoaded?: boolean;
    providersLoading?: boolean;
    providersError?: string | null;
    providersUpdatedAt?: number;
    providersProbedAt?: number;
    providersWsReceivedAt?: number;
    secretKeys: string[];
    secretsSupported: boolean;
    secretTemplates?: AgentSecretTemplate[];
    sharedEnvKeys?: string[];
    threadsById: Record<string, AgentThread>;
    threadDetailsById: Record<string, AgentThreadDetail>;
    threadDetailFetchSeqById?: Record<string, number>;
    activeThreadsLoaded?: boolean;
    archivedThreadsLoaded?: boolean;
    archivedThreadsLoading?: boolean;
    archivedThreadsError?: string | null;
    threadListFetchSeqByBucket?: {active: number; archived: number};
    threadUpdatedGenById?: Record<string, number>;
    deletedThreadIds?: Record<string, true>;
    settledThreadStatusById?: Record<string, 'idle' | 'error'>;
    unreadThreadIds?: Record<string, true>;
    lastRunOutcomeByThreadId?: Record<string, 'completed' | 'interrupted' | 'failed'>;
    schedulesById?: Record<string, AgentSchedule>;
    schedulesUserId?: string;
    schedulesLoaded?: boolean;
    schedulesLoading?: boolean;
    schedulesError?: string | null;
    schedulesFetchSeq?: number;
    schedulesMutationGen?: number;
};
