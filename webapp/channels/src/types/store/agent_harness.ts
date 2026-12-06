// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import type {
    AgentAnnotation,
    AgentEnvironment,
    AgentProviderInstance,
    AgentRunDetail,
    AgentRuntimeRequest,
    AgentThread,
    AgentThreadDetail,
    AgentToolCall,
} from '@mattermost/types/agent_harness';

export type AgentPostStreamState = {
    postId: string;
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
    secretKeys: string[];
    secretsSupported: boolean;
    threadsById: Record<string, AgentThread>;
    threadDetailsById: Record<string, AgentThreadDetail>;
    threadDetailFetchSeqById?: Record<string, number>;
};
