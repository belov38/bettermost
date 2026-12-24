import type {
  BackgroundCompactionUsage,
  CompactionDriverAdapter,
  PreparedCompaction,
} from "./backgroundCompaction.js";
import type { TurnMcpConfig } from "./mcp.js";
import type {
  AgentDriverKind,
  AgentInteractionMode,
  AgentProviderAuthStatus,
  AgentProviderInstance,
  AgentProviderModel,
  AgentProviderStatus,
  AgentRuntimeMode,
  AgentRuntimeRequestResolutionStatus,
  ContextHandoff,
  ProviderAuthMethod,
  ProviderAuthSource,
  ProviderAuthUpstreamInfo,
  ProviderCapabilities,
  ProviderUsageLimitsSnapshot,
  RunnerEventPayload,
  TurnAttachment,
} from "../protocol/types.js";

export interface DriverCapabilities {
  readonly supportsMultipleProviderThreadsPerSession: boolean;
  readonly supportsSteer: boolean;
  readonly supportsInterrupt: boolean;
  readonly supportsPlanMode: boolean;
  readonly supportsApprovals: boolean;
  readonly supportsUserInput: boolean;
  readonly supportsReasoning: boolean;
  readonly supportsResume: boolean;
  readonly supportsAttachments: boolean;
  readonly supportsBackgroundCompaction?: boolean;
  readonly authRequired?: boolean;
  readonly authEnv?: Readonly<Record<string, string>>;
  readonly authMethods?: ReadonlyArray<ProviderAuthMethod>;
  readonly authSource?: ProviderAuthSource;
  readonly authUpstreams?: ReadonlyArray<ProviderAuthUpstreamInfo>;
  readonly runtimeModes: ReadonlyArray<AgentRuntimeMode>;
  readonly interactionModes: ReadonlyArray<AgentInteractionMode>;
}

export interface ProviderSnapshot {
  readonly driverKind: AgentDriverKind;
  readonly instanceKey: string;
  readonly displayName: string;
  readonly enabled: boolean;
  readonly status: AgentProviderStatus;
  readonly version?: string;
  readonly error?: string;
  readonly authStatus: AgentProviderAuthStatus;
  readonly capabilities: DriverCapabilities;
  readonly models: ReadonlyArray<AgentProviderModel>;
  readonly usageLimits?: ProviderUsageLimitsSnapshot;
  readonly updatedAt: number;
}

export interface StartTurnParams {
  readonly runId: string;
  readonly threadId: string;
  readonly instanceKey?: string;
  readonly nativeThreadId?: string;
  readonly model?: string;
  readonly reasoningEffort?: string;
  readonly runtimeMode: AgentRuntimeMode;
  readonly interactionMode: AgentInteractionMode;
  readonly cwd: string;
  readonly prompt: string;
  readonly attachments?: ReadonlyArray<TurnAttachment>;
  readonly handoff?: ContextHandoff;
  readonly mcp?: TurnMcpConfig;
}

export interface SteerTurnParams {
  readonly runId: string;
  readonly threadId: string;
  readonly message: string;
}

/**
 * The agent certainly never got the steer, so sending it again as a new turn is safe.
 * An uncertain delivery (timeout, lost reply) must throw another error: the agent may
 * have read the message, and a second copy could repeat its actions.
 */
export class SteerNotDeliveredError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "SteerNotDeliveredError";
  }
}

export interface InterruptTurnParams {
  readonly runId: string;
  readonly threadId: string;
  readonly reason?: string;
}

export interface RespondRequestParams {
  readonly requestId: string;
  readonly runId: string;
  readonly threadId: string;
  readonly nativeRequestId: string;
  readonly status: AgentRuntimeRequestResolutionStatus;
  readonly response: Record<string, unknown>;
}

export interface UnloadThreadParams {
  readonly threadId: string;
  readonly instanceKey?: string;
  readonly nativeThreadId?: string;
  readonly reason?: "explicit" | "idle_timeout";
}

export interface BackgroundWorkCheckParams {
  readonly threadId?: string;
  readonly nativeThreadId?: string;
}

export interface GenerateTitleParams {
  readonly threadId: string;
  readonly instanceKey?: string;
  readonly model?: string;
  readonly promptExcerpt: string;
  readonly responseExcerpt: string;
}

export type DriverEventListener = (event: RunnerEventPayload) => void;

export interface DriverCompactionObserver {
  onTokenUsage(event: {
    readonly threadId: string;
    readonly runId: string;
    readonly driverKind: AgentDriverKind;
    readonly nativeThreadId: string;
    readonly model?: string;
    readonly reasoningEffort?: string;
    readonly cwd: string;
    readonly usage: BackgroundCompactionUsage;
    readonly retainedTokens?: number;
  }): void;
  onNativeCompaction(event: {
    readonly threadId: string;
    readonly runId?: string;
    readonly driverKind: AgentDriverKind;
    readonly nativeThreadId?: string;
  }): void;
  onSessionReset?(event: { readonly driverKind: AgentDriverKind }): void;
}

export interface DriverAuthRuntimeConfig {
  readonly driverKind: AgentDriverKind;
  readonly binaryPath: string;
  readonly childEnv: NodeJS.ProcessEnv;
  readonly workspaceRoot: string;
  readonly codexHome?: string;
  readonly claudeConfigDir?: string;
  readonly opencodeHome?: string;
  readonly geminiHome?: string;
  readonly externalServerUrl?: string;
}

export interface HarnessDriver extends CompactionDriverAdapter {
  readonly driverKind: AgentDriverKind;
  readonly capabilities: DriverCapabilities;
  /**
   * Optional per-driver minimum idle session TTL in milliseconds. When global
   * idle release is enabled (`idleSessionTtlMs > 0`), SessionManager keeps this
   * driver's threads and session open for at least `idleTimeoutMs`.
   */
  readonly idleTimeoutMs?: number;
  setEventListener(listener: DriverEventListener): void;
  setCompactionObserver?(observer: DriverCompactionObserver): void;
  setBackgroundCompactionEnabled?(enabled: boolean): void;
  probe(): Promise<ProviderSnapshot>;
  probeAll?(opts?: { readonly force?: boolean }): Promise<ReadonlyArray<ProviderSnapshot>>;
  ensureSession(): Promise<void>;
  startTurn(params: StartTurnParams): Promise<{ readonly nativeThreadId?: string; readonly nativeTurnId?: string }>;
  steerTurn(params: SteerTurnParams): Promise<void>;
  interruptTurn(params: InterruptTurnParams): Promise<void>;
  respondRequest(params: RespondRequestParams): Promise<void>;
  unloadThread(params: UnloadThreadParams): Promise<void>;
  generateTitle(params: GenerateTitleParams): Promise<string>;
  getAuthRuntimeConfig?(): DriverAuthRuntimeConfig;
  refreshAfterAuthChange?(): Promise<void>;
  prepareForUpdate?(): Promise<void>;
  hasActiveTurns?(): boolean;
  /**
   * Returns true if this driver currently owns background work (such as an
   * agent-spawned listening dev server) that would be disrupted by releasing an
   * idle thread or stopping a long-lived harness process.
   */
  hasPendingBackgroundWork?(params?: BackgroundWorkCheckParams): Promise<boolean>;
  /**
   * Releases idle driver-level resources (e.g. stopping an idle `codex app-server`
   * or local `opencode serve`) once zero threads remain loaded and zero turns are
   * active. Returns true when released (or already stopped), or false if release
   * was deferred due to concurrent activity or a running agent dev server.
   */
  releaseIdleSession?(): Promise<boolean>;
  beginAuthExclusive?(): (() => void) | undefined;
  shutdown(): Promise<void>;
}

export type { PreparedCompaction };

export function toWireCapabilities(cap: DriverCapabilities): ProviderCapabilities {
  return {
    supports_steer: cap.supportsSteer,
    supports_interrupt: cap.supportsInterrupt,
    supports_plan_mode: cap.supportsPlanMode,
    supports_approvals: cap.supportsApprovals,
    supports_user_input: cap.supportsUserInput,
    supports_reasoning: cap.supportsReasoning,
    supports_resume: cap.supportsResume,
    supports_attachments: cap.supportsAttachments,
    ...(cap.supportsBackgroundCompaction !== undefined
      ? { supports_background_compaction: cap.supportsBackgroundCompaction }
      : {}),
    ...(cap.authRequired !== undefined ? { auth_required: cap.authRequired } : {}),
    ...(cap.authEnv && Object.keys(cap.authEnv).length > 0 ? { auth_env: { ...cap.authEnv } } : {}),
    ...(cap.authMethods ? { auth_methods: [...cap.authMethods] } : {}),
    ...(cap.authSource ? { auth_source: cap.authSource } : {}),
    ...(cap.authUpstreams && cap.authUpstreams.length > 0
      ? { auth_upstreams: cap.authUpstreams.map((u) => ({ ...u })) }
      : {}),
    runtime_modes: [...cap.runtimeModes],
    interaction_modes: [...cap.interactionModes],
  };
}

export function toWireProviderInstance(
  snapshot: ProviderSnapshot,
  environmentId?: string,
): AgentProviderInstance {
  return {
    ...(environmentId ? { environment_id: environmentId } : {}),
    driver_kind: snapshot.driverKind,
    instance_key: snapshot.instanceKey,
    display_name: snapshot.displayName,
    enabled: snapshot.enabled,
    status: snapshot.status,
    ...(snapshot.version ? { version: snapshot.version } : {}),
    auth_status: snapshot.authStatus,
    capabilities: toWireCapabilities(snapshot.capabilities),
    models: snapshot.models,
    ...(snapshot.usageLimits ? { usage_limits: snapshot.usageLimits } : {}),
    update_at: snapshot.updatedAt,
  };
}
