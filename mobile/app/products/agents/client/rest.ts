// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {buildQueryString} from '@utils/helpers';

import type {
    AgentCreateThreadRequest,
    AgentEnvironment,
    AgentEnvironmentPatch,
    AgentEnvironmentSecrets,
    AgentProviderInstance,
    AgentRun,
    AgentRunDetail,
    AgentRuntimeRequest,
    AgentRuntimeRequestDecisionStatus,
    AgentSchedule,
    AgentSecretRequest,
    AgentSecretsSyncResponse,
    AgentStartTurnRequest,
    AgentThread,
    AgentThreadDetail,
    AgentThreadPatch,
    AIBotsResponse,
    ConversationResponse,
    CreateAgentScheduleInput,
    RawAIThread,
    ToolAnswer,
    ToolCall,
    UpdateAgentScheduleInput,
} from '@agents/types';
import type {Agent, AgentsResponse, AgentsStatusResponse, ChannelAnalysisOptions, ChannelAnalysisResponse, RewriteRequest, RewriteResponse} from '@agents/types/api';

export type {Agent};

export interface ClientAgentsMix {
    getAgentsRoute: () => string;
    getHarnessRoute: () => string;
    getAIBots: () => Promise<AIBotsResponse>;
    getAIThreads: () => Promise<RawAIThread[] | null>;
    getAgents: () => Promise<Agent[]>;
    stopGeneration: (postId: string) => Promise<void>;
    regenerateResponse: (postId: string) => Promise<void>;
    doLoopInAgent: (postId: string, botUsername: string) => Promise<void>;
    doChannelAnalysis: (
        channelId: string,
        analysisType: string,
        botUsername: string,
        options?: ChannelAnalysisOptions,
    ) => Promise<ChannelAnalysisResponse>;
    submitToolApproval: (postId: string, acceptedToolIds: string[], toolAnswers?: {[toolId: string]: ToolAnswer}) => Promise<void>;

    // Legacy endpoints (plugin < 2.0): redaction fetched via dedicated routes.
    // New plugin scopes privacy at the conversation-fetch / websocket layer.
    getToolCallPrivate: (postId: string) => Promise<ToolCall[]>;
    getToolResultPrivate: (postId: string) => Promise<ToolCall[]>;
    submitToolResult: (postId: string, acceptedToolIds: string[]) => Promise<void>;

    // Conversation entity (plugin >= 2.0): source of truth for tool calls,
    // reasoning, and annotations after a stream finalizes.
    getConversation: (conversationId: string) => Promise<ConversationResponse>;

    // Rewrite methods
    getRewrittenMessage: (message: string, action?: string, customPrompt?: string, agentId?: string) => Promise<string>;
    getAgentsStatus: () => Promise<AgentsStatusResponse>;

    // Native Agent Harness methods (/api/v4/harness/...)
    getHarnessEnvironment: () => Promise<AgentEnvironment>;
    updateHarnessEnvironment: (patch: AgentEnvironmentPatch) => Promise<AgentEnvironment>;
    deleteHarnessEnvironment: () => Promise<void>;
    wakeHarnessEnvironment: () => Promise<AgentEnvironment>;
    suspendHarnessEnvironment: (force?: boolean) => Promise<AgentEnvironment>;
    recreateHarnessEnvironment: () => Promise<AgentEnvironment>;
    getHarnessEnvironmentSecrets: () => Promise<AgentEnvironmentSecrets>;
    syncHarnessEnvironmentSecrets: (set?: Record<string, string>, del?: string[]) => Promise<AgentSecretsSyncResponse>;
    listHarnessProviders: () => Promise<AgentProviderInstance[]>;
    probeHarnessProviders: (drivers?: string[]) => Promise<void>;
    listHarnessThreads: (archived?: boolean, page?: number, perPage?: number) => Promise<AgentThread[]>;
    createHarnessThread: (request?: AgentCreateThreadRequest) => Promise<AgentThread>;
    getHarnessThread: (threadId: string) => Promise<AgentThreadDetail>;
    updateHarnessThread: (threadId: string, patch: AgentThreadPatch) => Promise<AgentThread>;
    deleteHarnessThread: (threadId: string) => Promise<void>;
    archiveHarnessThread: (threadId: string) => Promise<AgentThread>;
    unarchiveHarnessThread: (threadId: string) => Promise<AgentThread>;
    startHarnessTurn: (threadId: string, request: AgentStartTurnRequest) => Promise<AgentRun>;
    interruptHarnessThread: (threadId: string) => Promise<void>;
    steerHarnessThread: (threadId: string, message: string) => Promise<void>;
    getHarnessRun: (runId: string) => Promise<AgentRunDetail>;
    respondHarnessRuntimeRequest: (
        requestId: string,
        status: AgentRuntimeRequestDecisionStatus,
        response?: Record<string, unknown>,
    ) => Promise<AgentRuntimeRequest>;
    listHarnessSchedules: () => Promise<AgentSchedule[]>;
    createHarnessSchedule: (input: CreateAgentScheduleInput) => Promise<AgentSchedule>;
    updateHarnessSchedule: (scheduleId: string, patch: UpdateAgentScheduleInput) => Promise<AgentSchedule>;
    deleteHarnessSchedule: (scheduleId: string) => Promise<void>;
    runHarnessScheduleNow: (scheduleId: string) => Promise<AgentRun>;
    getHarnessArtifactUrl: (artifactId: string, theme?: 'light' | 'dark') => string;
    getHarnessArtifactHtml: (artifactId: string, theme?: 'light' | 'dark') => Promise<string>;
    listHarnessSecretRequests: (threadId: string) => Promise<AgentSecretRequest[]>;
    submitHarnessSecretRequest: (requestId: string, value: string) => Promise<{status: string}>;
    declineHarnessSecretRequest: (requestId: string) => Promise<{status: string}>;
}

const ClientAgents = (superclass: any) => class extends superclass {
    getAgentsRoute = () => {
        return '/plugins/mattermost-ai';
    };

    getHarnessRoute = () => {
        return `${this.urlVersion}/harness`;
    };

    getAIBots = async () => {
        return this.doFetch(
            `${this.getAgentsRoute()}/ai_bots`,
            {method: 'get'},
        );
    };

    getAIThreads = async () => {
        return this.doFetch(
            `${this.getAgentsRoute()}/ai_threads`,
            {method: 'get'},
        );
    };

    getAgents = async (): Promise<Agent[]> => {
        const response = await this.doFetch(
            `${this.urlVersion}/agents`,
            {method: 'get'},
        );

        // Handle both array response and wrapped response
        if (Array.isArray(response)) {
            return response;
        }
        return (response as AgentsResponse).agents || [];
    };

    stopGeneration = async (postId: string) => {
        return this.doFetch(
            `${this.getAgentsRoute()}/post/${postId}/stop`,
            {method: 'post'},
        );
    };

    regenerateResponse = async (postId: string) => {
        return this.doFetch(
            `${this.getAgentsRoute()}/post/${postId}/regenerate`,
            {method: 'post'},
        );
    };

    doLoopInAgent = async (postId: string, botUsername: string) => {
        return this.doFetch(
            `${this.getAgentsRoute()}/post/${postId}/loop_in_agent?botUsername=${encodeURIComponent(botUsername)}`,
            {method: 'post'},
        );
    };

    doChannelAnalysis = async (
        channelId: string,
        analysisType: string,
        botUsername: string,
        options?: ChannelAnalysisOptions,
    ): Promise<ChannelAnalysisResponse> => {
        const {since, until, days, prompt, unreads_only} = options || {};
        return this.doFetch(
            `${this.getAgentsRoute()}/channel/${channelId}/analyze?botUsername=${encodeURIComponent(botUsername)}`,
            {
                method: 'post',
                body: {
                    analysis_type: analysisType,
                    since,
                    until,
                    days,
                    prompt,
                    unreads_only,
                },
            },
        );
    };

    submitToolApproval = async (postId: string, acceptedToolIds: string[], toolAnswers?: {[toolId: string]: ToolAnswer}) => {
        return this.doFetch(
            `${this.getAgentsRoute()}/post/${postId}/tool_call`,
            {
                method: 'post',
                body: toolAnswers ? {accepted_tool_ids: acceptedToolIds, tool_answers: toolAnswers} : {accepted_tool_ids: acceptedToolIds},
            },
        );
    };

    getToolCallPrivate = async (postId: string): Promise<ToolCall[]> => {
        return this.doFetch(
            `${this.getAgentsRoute()}/post/${postId}/tool_call_private`,
            {method: 'get'},
        );
    };

    getToolResultPrivate = async (postId: string): Promise<ToolCall[]> => {
        return this.doFetch(
            `${this.getAgentsRoute()}/post/${postId}/tool_result_private`,
            {method: 'get'},
        );
    };

    submitToolResult = async (postId: string, acceptedToolIds: string[]) => {
        return this.doFetch(
            `${this.getAgentsRoute()}/post/${postId}/tool_result`,
            {
                method: 'post',
                body: {accepted_tool_ids: acceptedToolIds},
            },
        );
    };

    getConversation = async (conversationId: string): Promise<ConversationResponse> => {
        return this.doFetch(
            `${this.getAgentsRoute()}/conversations/${conversationId}`,
            {method: 'get'},
        );
    };

    // =========================================================================
    // Rewrite Methods
    // =========================================================================

    getRewrittenMessage = async (message: string, action?: string, customPrompt?: string, agentId?: string): Promise<string> => {
        const body: RewriteRequest = {
            agent_id: agentId,
            message,
            action,
            custom_prompt: customPrompt,
        };

        const response = await this.doFetch(
            `${this.urlVersion}/posts/rewrite`,
            {method: 'post', body},
            true,
        ) as RewriteResponse;

        // Handle cases where the AI returns plain text instead of the expected JSON format.
        // If rewritten_text is undefined, treat the entire response as the rewritten message.
        if (response.rewritten_text === undefined) {
            return response as unknown as string;
        }

        return response.rewritten_text;
    };

    getAgentsStatus = async (): Promise<AgentsStatusResponse> => {
        return this.doFetch(
            `${this.urlVersion}/agents/status`,
            {method: 'get'},
        );
    };

    // =========================================================================
    // Native Agent Harness Methods (/api/v4/harness/...)
    // =========================================================================

    getHarnessEnvironment = async (): Promise<AgentEnvironment> => {
        return this.doFetch(
            `${this.getHarnessRoute()}/environment`,
            {method: 'get'},
        );
    };

    updateHarnessEnvironment = async (patch: AgentEnvironmentPatch): Promise<AgentEnvironment> => {
        return this.doFetch(
            `${this.getHarnessRoute()}/environment`,
            {method: 'put', body: patch},
        );
    };

    deleteHarnessEnvironment = async (): Promise<void> => {
        return this.doFetch(
            `${this.getHarnessRoute()}/environment`,
            {method: 'delete'},
        );
    };

    wakeHarnessEnvironment = async (): Promise<AgentEnvironment> => {
        return this.doFetch(
            `${this.getHarnessRoute()}/environment/wake`,
            {method: 'post'},
        );
    };

    suspendHarnessEnvironment = async (force = false): Promise<AgentEnvironment> => {
        return this.doFetch(
            `${this.getHarnessRoute()}/environment/suspend`,
            {method: 'post', body: {force}},
        );
    };

    recreateHarnessEnvironment = async (): Promise<AgentEnvironment> => {
        await this.deleteHarnessEnvironment();
        return this.getHarnessEnvironment();
    };

    getHarnessEnvironmentSecrets = async (): Promise<AgentEnvironmentSecrets> => {
        return this.doFetch(
            `${this.getHarnessRoute()}/environment/secrets`,
            {method: 'get'},
        );
    };

    syncHarnessEnvironmentSecrets = async (
        set: Record<string, string> = {},
        del: string[] = [],
    ): Promise<AgentSecretsSyncResponse> => {
        return this.doFetch(
            `${this.getHarnessRoute()}/environment/secrets`,
            {method: 'put', body: {set, delete: del}},
        );
    };

    listHarnessProviders = async (): Promise<AgentProviderInstance[]> => {
        return this.doFetch(
            `${this.getHarnessRoute()}/environment/providers`,
            {method: 'get'},
        );
    };

    probeHarnessProviders = async (drivers?: string[]): Promise<void> => {
        return this.doFetch(
            `${this.getHarnessRoute()}/environment/providers/probe`,
            {method: 'post', body: drivers ? {drivers} : {}},
        );
    };

    listHarnessThreads = async (archived = false, page = 0, perPage = 60): Promise<AgentThread[]> => {
        return this.doFetch(
            `${this.getHarnessRoute()}/threads${buildQueryString({archived, page, per_page: perPage})}`,
            {method: 'get'},
        );
    };

    createHarnessThread = async (request: AgentCreateThreadRequest = {}): Promise<AgentThread> => {
        return this.doFetch(
            `${this.getHarnessRoute()}/threads`,
            {method: 'post', body: request},
        );
    };

    getHarnessThread = async (threadId: string): Promise<AgentThreadDetail> => {
        return this.doFetch(
            `${this.getHarnessRoute()}/threads/${threadId}`,
            {method: 'get'},
        );
    };

    updateHarnessThread = async (threadId: string, patch: AgentThreadPatch): Promise<AgentThread> => {
        return this.doFetch(
            `${this.getHarnessRoute()}/threads/${threadId}`,
            {method: 'PATCH', body: patch},
        );
    };

    deleteHarnessThread = async (threadId: string): Promise<void> => {
        return this.doFetch(
            `${this.getHarnessRoute()}/threads/${threadId}`,
            {method: 'delete'},
        );
    };

    archiveHarnessThread = async (threadId: string): Promise<AgentThread> => {
        return this.doFetch(
            `${this.getHarnessRoute()}/threads/${threadId}/archive`,
            {method: 'post'},
        );
    };

    unarchiveHarnessThread = async (threadId: string): Promise<AgentThread> => {
        return this.doFetch(
            `${this.getHarnessRoute()}/threads/${threadId}/unarchive`,
            {method: 'post'},
        );
    };

    startHarnessTurn = async (threadId: string, request: AgentStartTurnRequest): Promise<AgentRun> => {
        return this.doFetch(
            `${this.getHarnessRoute()}/threads/${threadId}/turns`,
            {method: 'post', body: request},
        );
    };

    interruptHarnessThread = async (threadId: string): Promise<void> => {
        return this.doFetch(
            `${this.getHarnessRoute()}/threads/${threadId}/interrupt`,
            {method: 'post'},
        );
    };

    steerHarnessThread = async (threadId: string, message: string): Promise<void> => {
        return this.doFetch(
            `${this.getHarnessRoute()}/threads/${threadId}/steer`,
            {method: 'post', body: {message}},
        );
    };

    getHarnessRun = async (runId: string): Promise<AgentRunDetail> => {
        return this.doFetch(
            `${this.getHarnessRoute()}/runs/${runId}`,
            {method: 'get'},
        );
    };

    respondHarnessRuntimeRequest = async (
        requestId: string,
        status: AgentRuntimeRequestDecisionStatus,
        response?: Record<string, unknown>,
    ): Promise<AgentRuntimeRequest> => {
        return this.doFetch(
            `${this.getHarnessRoute()}/requests/${requestId}/respond`,
            {
                method: 'post',
                body: {
                    status,
                    ...(response ? {response} : {}),
                },
            },
        );
    };

    listHarnessSchedules = async (): Promise<AgentSchedule[]> => {
        const res = await this.doFetch(
            `${this.getHarnessRoute()}/schedules`,
            {method: 'get'},
        );
        return Array.isArray(res) ? res : [];
    };

    createHarnessSchedule = async (input: CreateAgentScheduleInput): Promise<AgentSchedule> => {
        return this.doFetch(
            `${this.getHarnessRoute()}/schedules`,
            {method: 'post', body: input},
        );
    };

    updateHarnessSchedule = async (scheduleId: string, patch: UpdateAgentScheduleInput): Promise<AgentSchedule> => {
        return this.doFetch(
            `${this.getHarnessRoute()}/schedules/${encodeURIComponent(scheduleId)}`,
            {method: 'PATCH', body: patch},
        );
    };

    deleteHarnessSchedule = async (scheduleId: string): Promise<void> => {
        return this.doFetch(
            `${this.getHarnessRoute()}/schedules/${encodeURIComponent(scheduleId)}`,
            {method: 'delete'},
        );
    };

    runHarnessScheduleNow = async (scheduleId: string): Promise<AgentRun> => {
        return this.doFetch(
            `${this.getHarnessRoute()}/schedules/${encodeURIComponent(scheduleId)}/run`,
            {method: 'post'},
        );
    };

    getHarnessArtifactUrl = (artifactId: string, theme: 'light' | 'dark' = 'light'): string => {
        const base = typeof this.apiClient?.baseUrl === 'string' ? this.apiClient.baseUrl.replace(/\/$/, '') : '';
        return `${base}${this.getHarnessRoute()}/artifacts/${encodeURIComponent(artifactId)}?theme=${encodeURIComponent(theme)}`;
    };

    getHarnessArtifactHtml = async (artifactId: string, theme: 'light' | 'dark' = 'light'): Promise<string> => {
        const path = `${this.getHarnessRoute()}/artifacts/${encodeURIComponent(artifactId)}?theme=${encodeURIComponent(theme)}`;
        const response = await this.apiClient.get(path, {
            headers: {
                Accept: 'text/html, */*',
            },
        });
        if (!response.ok || response.code !== 200) {
            throw new Error(`Artifact fetch failed (${response.code})`);
        }
        const headers = (response.headers || {}) as Record<string, string>;
        const rawContentType = String(headers['content-type'] || headers['Content-Type'] || '').trim();
        const mediaType = (rawContentType.split(';')[0] || '').trim().toLowerCase();
        if (mediaType !== 'text/html') {
            throw new Error('Unexpected artifact content type.');
        }
        const body = typeof response.data === 'string' ? response.data : String(response.data ?? '');
        if (!body.trim()) {
            throw new Error('Empty artifact response.');
        }
        return body;
    };

    listHarnessSecretRequests = async (threadId: string): Promise<AgentSecretRequest[]> => {
        const res = await this.doFetch(
            `${this.getHarnessRoute()}/threads/${encodeURIComponent(threadId)}/secret-requests`,
            {
                method: 'get',
                headers: {'Cache-Control': 'no-store'},
            },
        );
        return Array.isArray(res) ? res : [];
    };

    submitHarnessSecretRequest = async (requestId: string, value: string): Promise<{status: string}> => {
        return this.doFetch(
            `${this.getHarnessRoute()}/secret-requests/${encodeURIComponent(requestId)}/submit`,
            {
                method: 'post',
                headers: {'Cache-Control': 'no-store'},
                body: {value},
            },
        );
    };

    declineHarnessSecretRequest = async (requestId: string): Promise<{status: string}> => {
        return this.doFetch(
            `${this.getHarnessRoute()}/secret-requests/${encodeURIComponent(requestId)}/decline`,
            {
                method: 'post',
                headers: {'Cache-Control': 'no-store'},
            },
        );
    };
};

export default ClientAgents;
