export type AgentDriverKind = "codex" | "claude" | "opencode" | "antigravity" | "acp";

export type AgentRuntimeMode =
  | "approval-required"
  | "auto-accept-edits"
  | "auto"
  | "full-access";

export type AgentInteractionMode = "default" | "plan";

export type AgentProviderAuthStatus =
  | "unknown"
  | "authenticated"
  | "unauthenticated"
  | "error";

export type AgentProviderStatus = "ready" | "unavailable" | "error" | "installing";

export type AgentTurnItemKind =
  | "text"
  | "reasoning"
  | "tool_call"
  | "command"
  | "file_change"
  | "plan"
  | "annotation"
  | "error";

export type AgentTurnItemStatus =
  | "pending"
  | "running"
  | "completed"
  | "failed"
  | "rejected";

export type AgentRuntimeRequestKind = "approval" | "user_input" | "plan_review";

export type AgentRuntimeRequestResolutionStatus = "approved" | "rejected" | "answered";

export type ProviderAuthMethod =
  | "device_code"
  | "browser_callback"
  | "api_key"
  | "upstream_api_key"
  | "sign_out";

export type ProviderAuthSource = "managed_store" | "workspace_env" | "external" | "none";

export interface ProviderAuthUpstreamInfo {
  readonly id: string;
  readonly display_name: string;
  readonly configured?: boolean;
  readonly managed?: boolean;
}

export type ProviderAuthState =
  | "starting"
  | "awaiting_device_code"
  | "awaiting_callback"
  | "verifying"
  | "succeeded"
  | "failed"
  | "canceled"
  | "expired";

export type ProviderAuthErrorCode =
  | "invalid_callback"
  | "state_mismatch"
  | "access_denied"
  | "session_ended"
  | "verification_failed"
  | "unsupported"
  | "busy"
  | "invalid_input"
  | "internal";

export interface ProviderCapabilities {
  readonly supports_steer: boolean;
  readonly supports_interrupt: boolean;
  readonly supports_plan_mode: boolean;
  readonly supports_approvals: boolean;
  readonly supports_user_input: boolean;
  readonly supports_reasoning: boolean;
  readonly supports_resume: boolean;
  readonly supports_attachments: boolean;
  readonly supports_background_compaction?: boolean;
  readonly auth_required?: boolean;
  readonly auth_env?: Readonly<Record<string, string>>;
  readonly auth_methods?: ReadonlyArray<ProviderAuthMethod>;
  readonly auth_source?: ProviderAuthSource;
  readonly auth_upstreams?: ReadonlyArray<ProviderAuthUpstreamInfo>;
  readonly runtime_modes?: ReadonlyArray<AgentRuntimeMode>;
  readonly interaction_modes?: ReadonlyArray<AgentInteractionMode>;
}

export interface AgentProviderModel {
  readonly id: string;
  readonly display_name: string;
  readonly context_window?: number;
  readonly supports_reasoning?: boolean;
  readonly supported_efforts?: ReadonlyArray<string>;
  readonly default_effort?: string;
  readonly is_default?: boolean;
}

export type ProviderUsageWindowKind = "session" | "weekly" | "monthly" | "other";

export interface ProviderUsageWindow {
  readonly id: string;
  readonly kind: ProviderUsageWindowKind;
  readonly label: string;
  readonly model_family?: string;
  readonly model_ids?: ReadonlyArray<string>;
  readonly used_percent: number;
  readonly remaining_percent: number;
  readonly resets_at?: string;
  readonly window_duration_mins?: number;
}

export type ProviderUsageLimitsUnavailableReason = "unsupported" | "probe_failed" | "access_denied";

export interface ProviderUsageLimitsUnavailable {
  readonly reason: ProviderUsageLimitsUnavailableReason;
  readonly message?: string;
}

export interface ProviderUsageLimitsSnapshot {
  readonly checked_at: string;
  readonly windows: ReadonlyArray<ProviderUsageWindow>;
  readonly zero_spend_cap?: boolean;
  readonly unavailable?: ProviderUsageLimitsUnavailable;
}

export interface AgentProviderInstance {
  readonly id?: string;
  readonly environment_id?: string;
  readonly driver_kind: AgentDriverKind;
  readonly instance_key: string;
  readonly display_name: string;
  readonly enabled: boolean;
  readonly status: AgentProviderStatus;
  readonly version?: string;
  readonly auth_status: AgentProviderAuthStatus;
  readonly capabilities: ProviderCapabilities;
  readonly models: ReadonlyArray<AgentProviderModel>;
  readonly usage_limits?: ProviderUsageLimitsSnapshot;
  readonly update_at: number;
}

export interface AgentTokenUsage {
  readonly input_tokens: number;
  readonly output_tokens: number;
  readonly cached_input_tokens?: number;
  readonly reasoning_tokens?: number;
  readonly total_tokens?: number;
}

export interface WireEnvelope<TType extends string = string, TPayload = unknown> {
  readonly id: string;
  readonly type: TType;
  readonly ts: number;
  readonly seq?: number;
  readonly payload: TPayload;
}

export interface ActiveRunRef {
  readonly run_id: string;
  readonly last_seq: number;
  readonly last_acked_seq?: number;
}

export interface AckedRunRef {
  readonly run_id: string;
  readonly last_acked_seq: number;
}

// --- Runner -> Server payloads ---

export interface RunnerHelloPayload {
  readonly environment_id: string;
  readonly runner_version: string;
  readonly protocol_version: 1;
  readonly workspace_root: string;
  readonly pod_name: string;
  readonly node_name?: string;
  readonly providers: ReadonlyArray<AgentProviderInstance>;
  readonly active_runs?: ReadonlyArray<ActiveRunRef>;
  readonly active_runs_authoritative?: boolean;
}

export interface RunnerHeartbeatPayload {
  readonly environment_id: string;
  readonly active_run_ids: ReadonlyArray<string>;
  readonly loaded_thread_ids: ReadonlyArray<string>;
  readonly uptime_seconds: number;
}

export type RunnerEventKind =
  | "run.started"
  | "text.delta"
  | "reasoning.delta"
  | "reasoning.done"
  | "item.upsert"
  | "request.opened"
  | "request.expired"
  | "run.completed"
  | "run.interrupted"
  | "run.failed"
  | "title.generated"
  | "providers.probed"
  | "thread.compacted"
  | "steer.undelivered";

export interface RunnerEventPayload {
  readonly kind: RunnerEventKind;
  readonly thread_id: string;
  readonly run_id?: string;
  readonly native_thread_id?: string;
  readonly native_turn_id?: string;
  readonly data: Record<string, unknown>;
}

export interface RunnerProviderAuthProgressPayload {
  readonly attempt_id: string;
  readonly driver_kind: AgentDriverKind;
  readonly instance_key: string;
  readonly method: ProviderAuthMethod;
  readonly state: ProviderAuthState;
  readonly verification_uri?: string;
  readonly user_code?: string;
  readonly authorize_url?: string;
  readonly callback_prefix?: string;
  readonly expires_at?: number;
  readonly verification_status?: "verified" | "saved_unverified";
  readonly error_code?: ProviderAuthErrorCode;
  readonly error_message?: string;
}

export type RunnerFrame =
  | WireEnvelope<"runner.hello", RunnerHelloPayload>
  | WireEnvelope<"runner.heartbeat", RunnerHeartbeatPayload>
  | WireEnvelope<"runner.event", RunnerEventPayload>
  | WireEnvelope<"runner.provider_auth.progress", RunnerProviderAuthProgressPayload>;

// --- Server -> Runner payloads ---

export interface ServerAckPayload {
  readonly run_id?: string;
  readonly ack_seq?: number;
  readonly acked_runs?: ReadonlyArray<AckedRunRef>;
  readonly ref_id?: string;
  readonly error?: string;
}

export interface TurnAttachment {
  readonly id?: string;
  readonly name?: string;
  readonly mime_type?: string;
  readonly size?: number;
  readonly path?: string;
  readonly extracted_text_path?: string;
  readonly url?: string;
}

export interface HandoffTurn {
  readonly role: string;
  readonly content: string;
  readonly run_id?: string;
  readonly status?: string;
}

export interface ContextHandoff {
  readonly reason: "driver_switch" | "session_lost";
  readonly summary: string;
  readonly recent_turns: ReadonlyArray<HandoffTurn>;
}

export interface ServerStartTurnPayload {
  readonly run_id: string;
  readonly thread_id: string;
  readonly driver_kind: AgentDriverKind;
  readonly provider_instance_id?: string;
  readonly instance_key?: string;
  readonly native_thread_id?: string;
  readonly model?: string;
  readonly reasoning_effort?: string;
  readonly runtime_mode: AgentRuntimeMode;
  readonly interaction_mode: AgentInteractionMode;
  readonly cwd?: string;
  readonly prompt: string;
  readonly attachments?: ReadonlyArray<TurnAttachment>;
  readonly handoff?: ContextHandoff;
  readonly scoped_run_token?: string;
  readonly api_base_url?: string;
  readonly mcp_url?: string;
  readonly background_compaction_enabled?: boolean;
}

export interface ServerSteerTurnPayload {
  readonly run_id: string;
  readonly thread_id: string;
  readonly message: string;
  /** Echoed in `steer.undelivered` so the server can send the message as the next turn. */
  readonly steer_id?: string;
}

export interface ServerInterruptTurnPayload {
  readonly run_id: string;
  readonly thread_id: string;
  readonly reason?: string;
}

export interface ServerRespondRequestPayload {
  readonly request_id: string;
  readonly run_id: string;
  readonly thread_id: string;
  readonly native_request_id: string;
  readonly status: AgentRuntimeRequestResolutionStatus;
  readonly response: Record<string, unknown>;
  /** Files named by `file_ids` in `response.answers`. */
  readonly attachments?: ReadonlyArray<TurnAttachment>;
  readonly scoped_run_token?: string;
  readonly api_base_url?: string;
}

export interface ServerUnloadThreadPayload {
  readonly thread_id: string;
  readonly driver_kind: AgentDriverKind;
  readonly instance_key?: string;
  readonly native_thread_id?: string;
}

export interface ServerGenerateTitlePayload {
  readonly thread_id: string;
  readonly driver_kind: AgentDriverKind;
  readonly instance_key?: string;
  readonly model?: string;
  readonly prompt_excerpt: string;
  readonly response_excerpt: string;
}

export interface ServerProbeProvidersPayload {
  readonly drivers?: ReadonlyArray<AgentDriverKind>;
}

export interface ServerProviderAuthStartPayload {
  readonly attempt_id: string;
  readonly driver_kind: AgentDriverKind;
  readonly instance_key: string;
  readonly method: ProviderAuthMethod;
  readonly upstream_id?: string;
  readonly api_key?: string;
  readonly ttl_seconds?: number;
}

export interface ServerProviderAuthSubmitPayload {
  readonly attempt_id: string;
  readonly callback_url: string;
}

export interface ServerProviderAuthCancelPayload {
  readonly attempt_id: string;
}

export type ServerFrame =
  | WireEnvelope<"server.ack", ServerAckPayload>
  | WireEnvelope<"server.start_turn", ServerStartTurnPayload>
  | WireEnvelope<"server.steer_turn", ServerSteerTurnPayload>
  | WireEnvelope<"server.interrupt_turn", ServerInterruptTurnPayload>
  | WireEnvelope<"server.respond_request", ServerRespondRequestPayload>
  | WireEnvelope<"server.unload_thread", ServerUnloadThreadPayload>
  | WireEnvelope<"server.generate_title", ServerGenerateTitlePayload>
  | WireEnvelope<"server.probe_providers", ServerProbeProvidersPayload>
  | WireEnvelope<"server.provider_auth.start", ServerProviderAuthStartPayload>
  | WireEnvelope<"server.provider_auth.submit", ServerProviderAuthSubmitPayload>
  | WireEnvelope<"server.provider_auth.cancel", ServerProviderAuthCancelPayload>;

export const TERMINAL_RUN_EVENT_KINDS: ReadonlySet<RunnerEventKind> = new Set([
  "run.completed",
  "run.interrupted",
  "run.failed",
]);
