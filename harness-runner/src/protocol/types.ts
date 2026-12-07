export type AgentDriverKind = "codex" | "claude" | "opencode";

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

export type AgentProviderStatus = "ready" | "unavailable" | "error";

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

export interface ProviderCapabilities {
  readonly supports_steer: boolean;
  readonly supports_interrupt: boolean;
  readonly supports_plan_mode: boolean;
  readonly supports_approvals: boolean;
  readonly supports_user_input: boolean;
  readonly supports_reasoning: boolean;
  readonly supports_resume: boolean;
  readonly supports_attachments: boolean;
  readonly auth_required?: boolean;
  readonly auth_env?: Readonly<Record<string, string>>;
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
  | "providers.probed";

export interface RunnerEventPayload {
  readonly kind: RunnerEventKind;
  readonly thread_id: string;
  readonly run_id?: string;
  readonly native_thread_id?: string;
  readonly native_turn_id?: string;
  readonly data: Record<string, unknown>;
}

export type RunnerFrame =
  | WireEnvelope<"runner.hello", RunnerHelloPayload>
  | WireEnvelope<"runner.heartbeat", RunnerHeartbeatPayload>
  | WireEnvelope<"runner.event", RunnerEventPayload>;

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
}

export interface ServerSteerTurnPayload {
  readonly run_id: string;
  readonly thread_id: string;
  readonly message: string;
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
}

export interface ServerUnloadThreadPayload {
  readonly thread_id: string;
  readonly driver_kind: AgentDriverKind;
  readonly native_thread_id?: string;
}

export interface ServerGenerateTitlePayload {
  readonly thread_id: string;
  readonly driver_kind: AgentDriverKind;
  readonly model?: string;
  readonly prompt_excerpt: string;
  readonly response_excerpt: string;
}

export interface ServerProbeProvidersPayload {
  readonly drivers?: ReadonlyArray<AgentDriverKind>;
}

export type ServerFrame =
  | WireEnvelope<"server.ack", ServerAckPayload>
  | WireEnvelope<"server.start_turn", ServerStartTurnPayload>
  | WireEnvelope<"server.steer_turn", ServerSteerTurnPayload>
  | WireEnvelope<"server.interrupt_turn", ServerInterruptTurnPayload>
  | WireEnvelope<"server.respond_request", ServerRespondRequestPayload>
  | WireEnvelope<"server.unload_thread", ServerUnloadThreadPayload>
  | WireEnvelope<"server.generate_title", ServerGenerateTitlePayload>
  | WireEnvelope<"server.probe_providers", ServerProbeProvidersPayload>;

export const TERMINAL_RUN_EVENT_KINDS: ReadonlySet<RunnerEventKind> = new Set([
  "run.completed",
  "run.interrupted",
  "run.failed",
]);
