// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

export type AgentDriverKind = 'codex' | 'claude' | 'opencode' | 'antigravity' | 'acp';

export type AgentProvisionerKind = 'k8s' | 'docker' | 'external';

export type AgentEnvironmentStatus =
    | 'provisioning' |
    'suspended' |
    'waking' |
    'ready' |
    'degraded' |
    'error';

export type AgentProviderAuthStatus = 'unknown' | 'authenticated' | 'unauthenticated' | 'error';

export type AgentProviderStatus = 'ready' | 'unavailable' | 'error' | 'installing';

export type AgentRuntimeMode = 'approval-required' | 'auto-accept-edits' | 'auto' | 'full-access';

export type AgentInteractionMode = 'default' | 'plan';

export type AgentRunStatus =
    | 'queued' |
    'provisioning_environment' |
    'running' |
    'waiting_approval' |
    'waiting_input' |
    'completed' |
    'interrupted' |
    'failed';

export type AgentTurnItemKind =
    | 'text' |
    'reasoning' |
    'tool_call' |
    'command' |
    'file_change' |
    'plan' |
    'annotation' |
    'error';

export type AgentTurnItemStatus = 'pending' | 'running' | 'completed' | 'failed' | 'rejected';

export type AgentRuntimeRequestKind = 'approval' | 'user_input' | 'plan_review';

export type AgentSecretRequestState = 'pending' | 'submitted' | 'declined' | 'expired';

export type AgentSecretRequest = {
    id: string;
    thread_id: string;
    run_id: string;
    owner_user_id: string;
    title: string;
    description?: string;
    field_label: string;
    placeholder?: string;
    secret_name: string;
    state: AgentSecretRequestState;
    created_at: number;
    expires_at: number;
};

export type AgentRuntimeRequestStatus =
    | 'pending' |
    'approved' |
    'rejected' |
    'answered' |
    'expired' |
    'cancelled';

export type AgentRuntimeRequestDecisionStatus = Extract<
    AgentRuntimeRequestStatus,
    'approved' | 'rejected' | 'answered'
>;

export type ProviderCapabilities = {
    supports_steer: boolean;
    supports_interrupt: boolean;
    supports_plan_mode: boolean;
    supports_approvals: boolean;
    supports_user_input: boolean;
    supports_reasoning: boolean;
    supports_resume: boolean;
    supports_attachments: boolean;
    auth_required?: boolean;
    runtime_modes?: AgentRuntimeMode[];
    interaction_modes?: AgentInteractionMode[];
};

export type AgentProviderModel = {
    id: string;
    display_name: string;
    context_window?: number;
    supports_reasoning?: boolean;
    is_default?: boolean;
};

export type ProviderUsageWindowKind = 'session' | 'weekly' | 'monthly' | 'other';

export type ProviderUsageWindow = {
    id: string;
    kind: ProviderUsageWindowKind;
    label: string;
    model_family?: string;
    model_ids?: string[];
    used_percent: number;
    remaining_percent: number;
    resets_at?: string;
    window_duration_mins?: number;
};

export type ProviderUsageLimitsUnavailableReason = 'unsupported' | 'probe_failed' | 'access_denied';

export type ProviderUsageLimitsUnavailable = {
    reason: ProviderUsageLimitsUnavailableReason;
    message?: string;
};

export type ProviderUsageLimitsSnapshot = {
    checked_at: string;
    windows: ProviderUsageWindow[];
    zero_spend_cap?: boolean;
    unavailable?: ProviderUsageLimitsUnavailable;
};

export type AgentTokenUsage = {
    input_tokens: number;
    output_tokens: number;
    cached_input_tokens?: number;
    reasoning_tokens?: number;
    total_tokens?: number;
};

export type AgentEnvironment = {
    id: string;
    owner_user_id: string;
    name: string;
    provisioner_kind: AgentProvisionerKind;
    status: AgentEnvironmentStatus;
    k8s_statefulset_name?: string;
    k8s_secret_name?: string;
    k8s_pvc_name?: string;
    workspace_root: string;
    idle_suspend_minutes: number;
    last_activity_at: number;
    last_heartbeat_at: number;
    connected_node_id?: string;
    metadata?: Record<string, unknown>;
    create_at: number;
    update_at: number;
    delete_at: number;
};

export type AgentProviderInstance = {
    id: string;
    environment_id: string;
    driver_kind: AgentDriverKind;
    instance_key: string;
    display_name: string;
    enabled: boolean;
    status: AgentProviderStatus;
    version?: string;
    auth_status: AgentProviderAuthStatus;
    capabilities: ProviderCapabilities;
    models: AgentProviderModel[];
    usage_limits?: ProviderUsageLimitsSnapshot;
    update_at: number;
};

export type AgentThread = {
    id: string;
    owner_user_id: string;
    environment_id: string;
    channel_id: string;
    root_post_id: string;
    bot_user_id: string;
    title: string;
    title_source: 'fallback' | 'auto' | 'user';
    driver_kind: AgentDriverKind;
    provider_instance_id?: string;
    native_thread_id?: string;
    model?: string;
    runtime_mode?: AgentRuntimeMode;
    interaction_mode?: AgentInteractionMode;
    cwd?: string;
    token_usage?: AgentTokenUsage;
    archived_at: number;
    create_at: number;
    update_at: number;
    delete_at: number;
};

export type AgentRun = {
    id: string;
    agent_thread_id: string;
    trigger_post_id?: string;
    response_post_id?: string;
    native_turn_id?: string;
    driver_kind: AgentDriverKind;
    model?: string;
    status: AgentRunStatus;
    error_code?: string;
    error_message?: string;
    usage?: AgentTokenUsage;
    started_at: number;
    completed_at: number;
    create_at: number;
};

export type AgentTurnItem = {
    id: string;
    run_id: string;
    ordinal: number;
    native_item_id?: string;
    kind: AgentTurnItemKind;
    status: AgentTurnItemStatus;
    title: string;
    payload?: Record<string, unknown>;
    create_at: number;
    update_at: number;
};

export type AgentRuntimeRequest = {
    id: string;
    run_id: string;
    agent_thread_id: string;
    native_request_id?: string;
    kind: AgentRuntimeRequestKind;
    status: AgentRuntimeRequestStatus;
    payload?: Record<string, unknown>;
    response?: Record<string, unknown>;
    create_at: number;
    resolved_at: number;
};

export type AgentThreadDetail = {
    thread: AgentThread;
    runs: AgentRun[];
    pending_requests: AgentRuntimeRequest[];
};

export type AgentRunDetail = {
    run: AgentRun;
    thread?: AgentThread;
    items: AgentTurnItem[];
    requests: AgentRuntimeRequest[];
};

export type AgentEnvironmentPatch = {
    name?: string;
    idle_suspend_minutes?: number;
    workspace_root?: string;
    metadata?: Record<string, unknown>;
};

export type AgentThreadPatch = {
    title?: string;
    driver_kind?: AgentDriverKind;
    provider_instance_id?: string;
    model?: string;
    runtime_mode?: AgentRuntimeMode;
    interaction_mode?: AgentInteractionMode;
};

export type AgentCreateThreadRequest = {
    title?: string;
    driver_kind?: AgentDriverKind;
    provider_instance_id?: string;
    model?: string;
    runtime_mode?: AgentRuntimeMode;
    interaction_mode?: AgentInteractionMode;
    cwd?: string;
    initial_prompt?: string;
    file_ids?: string[];
};

export type AgentStartTurnRequest = {
    prompt: string;
    file_ids?: string[];
    driver_kind?: AgentDriverKind;
    model?: string;
    runtime_mode?: AgentRuntimeMode;
    interaction_mode?: AgentInteractionMode;
};

export type AgentSecretsSyncResponse = {
    keys: string[];
};

// AgentSecretTemplate is a workspace secret the server administrator asks every user to fill in.
export type AgentSecretTemplate = {
    key: string;
    label: string;
    group?: string;
    description?: string;
    placeholder?: string;

    // Whole-value regular expression, checked by the server with Go (RE2) syntax.
    pattern?: string;
    sensitive: boolean;
    required: boolean;
};

export type AgentEnvironmentSecrets = AgentSecretsSyncResponse & {
    templates: AgentSecretTemplate[];
    shared_env_keys: string[];
};

export type AgentSchedule = {
    id: string;
    user_id: string;
    bot_user_id: string;
    channel_id?: string;
    title: string;
    prompt: string;
    cron_expr?: string;
    interval_seconds?: number;
    next_run_at: number;
    last_run_at: number;
    last_run_id?: string;
    last_error?: string;
    driver?: AgentDriverKind;
    provider_instance_id?: string;
    model?: string;
    cwd?: string;
    runtime_mode?: AgentRuntimeMode;
    enabled: boolean;
    create_at: number;
    update_at: number;
    delete_at: number;
};

export type CreateAgentScheduleInput = {
    title?: string;
    prompt: string;
    cron_expr?: string;
    interval_seconds?: number;
    driver?: AgentDriverKind;
    provider_instance_id?: string;
    model?: string;
    cwd?: string;
    runtime_mode?: AgentRuntimeMode;
    channel_id?: string;
    enabled?: boolean;
};

export type UpdateAgentScheduleInput = {
    title?: string;
    prompt?: string;
    cron_expr?: string;
    interval_seconds?: number;
    driver?: AgentDriverKind | '';
    provider_instance_id?: string;
    model?: string;
    cwd?: string;
    runtime_mode?: AgentRuntimeMode;
    channel_id?: string;
    enabled?: boolean;
};

export type AgentHtmlArtifact = {
    id: string;
    title: string;
    description?: string;
    height?: number;
};

export type AgentThreadUpdatedEventData = {
    thread?: AgentThread;
    action?: 'created' | 'updated' | 'archived' | 'unarchived' | 'deleted';
};

export type AgentEnvironmentStatusUpdatedEventData = {
    environment_id?: string;
    status?: AgentEnvironmentStatus;
    last_heartbeat_at?: number;
    workspace_root?: string;
    providers?: AgentProviderInstance[];
};

export type AgentRuntimeRequestEventData = {
    request?: AgentRuntimeRequest;
};
