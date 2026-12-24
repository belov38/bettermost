// Portions adapted from T3 Code (https://github.com/pingdotgg/t3code @ c267843e39, MIT License, Copyright (c) T3 Tools).
import * as crypto from "node:crypto";

import {
  ClientApp,
  RequestError,
  type ContentBlock,
  type InitializeResponse,
  type McpServer,
  type PermissionOption,
  type RequestPermissionOutcome,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
  type SessionNotification,
  type StopReason,
} from "@agentclientprotocol/sdk";

import { SteerNotDeliveredError } from "../../core/driver.js";
import type {
  DriverEventListener,
  GenerateTitleParams,
  InterruptTurnParams,
  RespondRequestParams,
  StartTurnParams,
  SteerTurnParams,
  UnloadThreadParams,
} from "../../core/driver.js";
import type { ProcessLedger } from "../../core/processLedger.js";
import { redactObject, redactSecrets, registerKnownSecret } from "../../core/redact.js";
import type {
  AgentRuntimeMode,
  AgentTokenUsage,
  ContextHandoff,
  RunnerEventPayload,
  TurnAttachment,
} from "../../protocol/types.js";
import {
  openAcpConnection,
  type AcpConnectionHandle,
  type AcpProcessExitInfo,
} from "./acpConnection.js";
import {
  extractCommandFromInput,
  flushAllPendingStreams,
  mapAcpSessionUpdate,
  terminalizeOpenToolCalls,
  type AcpEventMapperContext,
  type ActiveReasoningState,
  type StreamRedactorState,
  type TrackedAcpToolCall,
} from "./eventMapper.js";
import {
  findDefaultModeId,
  findPlanModeId,
  parseAcpSessionConfig,
  type ParsedAcpSessionConfig,
} from "./sessionConfig.js";

const DEFAULT_INTERRUPT_GRACE_MS = 2_000;
// An agent shutting down can answer its prompt `cancelled` just before its process exits.
const DEFAULT_UNREQUESTED_CANCEL_GRACE_MS = 3_000;
const DEFAULT_TITLE_TIMEOUT_MS = 15_000;

export type AcpLogFn = (
  level: "debug" | "info" | "warn" | "error",
  message: string,
  meta?: Record<string, unknown>,
) => void;

export type AcpApprovalDecision = "accept" | "acceptForSession" | "decline" | "cancel";
export type AcpPermissionMode = "auto-approve" | "auto-approve-edits" | "ask";

export interface AcpTurnFailure {
  readonly errorCode: string;
  readonly providerCode?: string;
  readonly errorClass: string;
  readonly message: string;
  readonly retryable: boolean;
  readonly resetAt?: string;
  readonly resetDelay?: string;
  readonly verificationUrl?: string;
  readonly threadDisposition: "reusable" | "broken";
  readonly resumeWith?: string;
}

export interface AcpTurnOutcomeWatcher {
  inspect(stopReason?: StopReason): Promise<AcpTurnFailure | undefined>;
}

export interface AcpSpawnSpec {
  readonly executable: string;
  readonly args: ReadonlyArray<string>;
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly label?: string;
  readonly knownSecrets?: ReadonlyArray<string>;
  readonly clientCapabilities?: Record<string, unknown>;
  readonly validateInitialize?: (init: InitializeResponse) => void;
  readonly normalizeNotification?: (
    notification: SessionNotification,
  ) => SessionNotification | undefined;
  readonly normalizeToolCall?: (tracked: TrackedAcpToolCall) => TrackedAcpToolCall;
  readonly filterPermissionOptions?: (
    request: RequestPermissionRequest,
  ) => ReadonlyArray<PermissionOption>;
  /**
   * When true, HTTP MCP servers are passed unless the agent explicitly advertises `http: false`
   * (e.g., `agy` 1.5.22+ accepts HTTP MCP even when `mcpCapabilities.http` is omitted).
   * When false/omitted, HTTP MCP servers require `mcpCapabilities.http === true`.
   */
  readonly allowImplicitHttpMcp?: boolean;
  /** Send the requested model even when the session already lists it as current. */
  readonly resendCurrentModel?: boolean;
  /** Optional provider-specific `_meta` payload passed on `session/new`, `session/load`, and `session/resume`. */
  readonly buildSessionMeta?: (args: {
    readonly initialize: InitializeResponse;
    readonly mcpServers: ReadonlyArray<McpServer>;
    readonly params: StartTurnParams;
  }) => Record<string, unknown> | undefined;
  /** Returns true when a previously broken native session should be skipped in favor of a fresh `session/new`. */
  readonly shouldReopenFreshSession?: (nativeThreadId: string) => boolean;
  /** Called whenever a session's `configOptions` are parsed (on session creation/load or model switch). */
  readonly onSessionConfig?: (args: {
    readonly modelId: string | undefined;
    readonly config: ParsedAcpSessionConfig;
    readonly authoritativeDefault: boolean;
  }) => void;
  /** Optional multimodal prompt block builder when attachments are attached to the turn. */
  readonly buildPromptBlocks?: (args: {
    readonly text: string;
    readonly attachments?: ReadonlyArray<TurnAttachment>;
    readonly initialize: InitializeResponse;
  }) => Promise<ReadonlyArray<ContentBlock>>;
  /** Optional turn outcome diagnostics watcher (e.g., Antigravity SQLite trajectory inspector). */
  readonly createTurnOutcomeWatcher?: (
    sessionId: string,
    previous?: AcpTurnOutcomeWatcher,
  ) => Promise<AcpTurnOutcomeWatcher | undefined>;
  /** Optional provider-specific error classifier for refusal stop reasons or RPC errors. */
  readonly classifyTurnError?: (
    rawMessage: string,
    opts?: { readonly stopReason?: StopReason; readonly now?: Date },
  ) => AcpTurnFailure | undefined;
  /** Called when a turn failure marks the native session broken. */
  readonly onBrokenSession?: (sessionId: string) => void;
  /**
   * When true (default), if an agent does not advertise `loadSession`/`sessionCapabilities.resume`
   * or answers `session/load` / `session/resume` with `-32601` (Method Not Found), reopen a fresh
   * session via `session/new` and mark `session_lost: true` (T3 Code commit 9c07e7f3aa).
   */
  readonly reopenOnUnsupportedResume?: boolean;
  readonly defaultSupportsReasoning?: boolean;
}

export interface AcpTurnRuntimeOptions {
  readonly label: string;
  readonly errorCodePrefix: string;
  readonly processLedger: ProcessLedger;
  readonly clientName?: string;
  readonly clientVersion?: string;
  readonly interruptGraceMs?: number;
  readonly unrequestedCancelGraceMs?: number;
  readonly titleTimeoutMs?: number;
  /**
   * Antigravity 1.5+ `PromptResponse.usage`: `inputTokens` leaves out `cachedReadTokens`, while
   * `outputTokens` already includes `thoughtTokens`.
   */
  readonly geminiPromptUsage?: boolean;
  readonly log?: AcpLogFn;
}

/** ACP `PromptResponse.usage` (unstable in the spec, so absent from the typed SDK response). */
interface AcpPromptUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly totalTokens?: number;
  readonly thoughtTokens?: number;
  readonly cachedReadTokens?: number;
  readonly cachedWriteTokens?: number;
}

function finiteCount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/** Reads `PromptResponse.usage` when the agent reports it. */
export function readAcpPromptUsage(response: unknown): AcpPromptUsage | undefined {
  const usage = isRecord(response) && isRecord(response.usage) ? response.usage : undefined;
  if (!usage) return undefined;
  const inputTokens = finiteCount(usage.inputTokens);
  const outputTokens = finiteCount(usage.outputTokens);
  if (inputTokens === undefined || outputTokens === undefined) return undefined;
  const optional = (key: string) => {
    const value = finiteCount(usage[key]);
    return value === undefined ? {} : { [key]: value };
  };
  return {
    inputTokens,
    outputTokens,
    ...optional("totalTokens"),
    ...optional("thoughtTokens"),
    ...optional("cachedReadTokens"),
    ...optional("cachedWriteTokens"),
  };
}

/** A steered turn spans several prompts, each reporting its own usage (adapted from T3 Code #61253). */
export function addAcpPromptUsage(
  total: AcpPromptUsage | undefined,
  usage: AcpPromptUsage | undefined,
): AcpPromptUsage | undefined {
  if (!usage) return total;
  if (!total) return usage;
  const optional = (key: "totalTokens" | "thoughtTokens" | "cachedReadTokens" | "cachedWriteTokens") =>
    total[key] === undefined && usage[key] === undefined
      ? {}
      : { [key]: (total[key] ?? 0) + (usage[key] ?? 0) };
  return {
    inputTokens: total.inputTokens + usage.inputTokens,
    outputTokens: total.outputTokens + usage.outputTokens,
    ...optional("totalTokens"),
    ...optional("thoughtTokens"),
    ...optional("cachedReadTokens"),
    ...optional("cachedWriteTokens"),
  };
}

/**
 * Maps a turn's ACP prompt usage onto the runner's usage shape: input includes cache reads, and
 * cached input and reasoning are clamped to their parent counters.
 */
export function acpPromptUsageToTokenUsage(
  usage: AcpPromptUsage,
  geminiUsage = false,
): AgentTokenUsage {
  const inputTokens = geminiUsage ? usage.inputTokens + (usage.cachedReadTokens ?? 0) : usage.inputTokens;
  const cached =
    usage.cachedReadTokens === undefined ? undefined : Math.min(usage.cachedReadTokens, inputTokens);
  const reasoning =
    usage.thoughtTokens === undefined ? undefined : Math.min(usage.thoughtTokens, usage.outputTokens);
  return {
    input_tokens: inputTokens,
    output_tokens: usage.outputTokens,
    ...(cached !== undefined ? { cached_input_tokens: cached } : {}),
    ...(reasoning !== undefined ? { reasoning_tokens: reasoning } : {}),
    total_tokens: inputTokens + usage.outputTokens,
  };
}

interface PendingAcpRequest {
  readonly key: string;
  readonly runId: string;
  readonly threadId: string;
  readonly nativeRequestId: string;
  readonly options: ReadonlyArray<PermissionOption>;
  readonly resolve: (decision: AcpApprovalDecision) => void;
  readonly expire: (reason: string) => void;
}

interface ActiveAcpTurn {
  readonly runId: string;
  /** Sum of the turn's `PromptResponse.usage` samples, when the agent reports them. */
  promptUsage?: AcpPromptUsage;
  readonly threadId: string;
  readonly instanceKey?: string;
  readonly cwd: string;
  readonly label: string;
  readonly permissionMode: AcpPermissionMode;
  readonly knownSecrets?: ReadonlyArray<string>;
  readonly abortController: AbortController;
  readonly initialPromptReady: Promise<void>;
  readonly resolveInitialPrompt: () => void;
  readonly normalizeNotification?: (
    notification: SessionNotification,
  ) => SessionNotification | undefined;
  readonly normalizeToolCall?: (tracked: TrackedAcpToolCall) => TrackedAcpToolCall;
  readonly filterPermissionOptions?: (
    request: RequestPermissionRequest,
  ) => ReadonlyArray<PermissionOption>;
  readonly createTurnOutcomeWatcher?: (
    sessionId: string,
    previous?: AcpTurnOutcomeWatcher,
  ) => Promise<AcpTurnOutcomeWatcher | undefined>;
  readonly classifyTurnError?: (
    rawMessage: string,
    opts?: { readonly stopReason?: StopReason; readonly now?: Date },
  ) => AcpTurnFailure | undefined;
  readonly onBrokenSession?: (sessionId: string) => void;
  nativeThreadId?: string;
  handle?: AcpConnectionHandle;
  closePromise?: Promise<void>;
  acceptingUpdates: boolean;
  startedEmitted: boolean;
  settled: boolean;
  interruptRequested: boolean;
  interruptReason?: string;
  interruptTimer?: ReturnType<typeof setTimeout>;
  awaitingUnrequestedCancelExit: boolean;
  unrequestedCancelTimer?: ReturnType<typeof setTimeout>;
  turnStartWatcher?: AcpTurnOutcomeWatcher;
  autoApproveRemaining: boolean;
  recoveredFromLostSession: boolean;
  previousNativeThreadId?: string;
  skippedHttpMcpServers?: ReadonlyArray<string>;
  pendingPrompts: number;
  pendingSteerStarts: number;
  completedStopReason?: string;
  activeReasoning?: ActiveReasoningState;
  textStream?: StreamRedactorState;
  reasoningStream?: StreamRedactorState;
  readonly toolCalls: Map<string, TrackedAcpToolCall>;
  readonly promptPromises: Set<Promise<void>>;
}

export function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    void promise.catch(() => {});
    const reason = signal.reason;
    return Promise.reject(reason instanceof Error ? reason : new Error("Operation aborted"));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      const reason = signal.reason;
      reject(reason instanceof Error ? reason : new Error("Operation aborted"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (val) => {
        signal.removeEventListener("abort", onAbort);
        resolve(val);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function pendingRequestKey(runId: string, nativeRequestId: string): string {
  return `${runId}\u0000${nativeRequestId}`;
}

export function mapAcpPermissionMode(runtimeMode: AgentRuntimeMode): AcpPermissionMode {
  switch (runtimeMode) {
    case "full-access":
    case "auto":
      return "auto-approve";
    case "auto-accept-edits":
      return "auto-approve-edits";
    case "approval-required":
    default:
      return "ask";
  }
}

export function selectAcpPermissionOutcome(
  options: ReadonlyArray<PermissionOption>,
  decision: AcpApprovalDecision,
): RequestPermissionOutcome {
  if (decision === "cancel") {
    return { outcome: "cancelled" };
  }
  const preferredKinds: ReadonlyArray<PermissionOption["kind"]> =
    decision === "accept"
      ? ["allow_once"]
      : decision === "acceptForSession"
        ? ["allow_always", "allow_once"]
        : ["reject_once", "reject_always"];

  for (const kind of preferredKinds) {
    const match = options.find((opt) => opt.kind === kind);
    if (match) {
      return { outcome: "selected", optionId: match.optionId };
    }
  }
  return { outcome: "cancelled" };
}

function extractApprovalDecision(params: RespondRequestParams): AcpApprovalDecision {
  const rawDecision = asString(params.response.decision);
  if (params.status === "approved") {
    if (rawDecision === "acceptForSession" || rawDecision === "acceptAlways") {
      return "acceptForSession";
    }
    return "accept";
  }
  if (rawDecision === "cancel" || rawDecision === "abort") {
    return "cancel";
  }
  return "decline";
}

export function getJsonRpcErrorCode(err: unknown): number | undefined {
  if (err instanceof RequestError) {
    return err.code;
  }
  if (isRecord(err) && typeof err.code === "number") {
    return err.code;
  }
  return undefined;
}

export function isEnoentError(err: unknown): boolean {
  return isRecord(err) && err.code === "ENOENT";
}

export function isUnauthenticatedAcpError(err: unknown): boolean {
  const code = getJsonRpcErrorCode(err);
  if (code === -32000) {
    return true;
  }
  const message = err instanceof Error ? err.message : String(err);
  if (
    code === -32603 &&
    /\bno browser\b|\bauth|\blogin\b|\bsign.?in\b|\bcredential|\bapi.?key\b|\bunauthenticated\b/i.test(
      message,
    )
  ) {
    return true;
  }
  return false;
}

export function isMethodNotFoundAcpError(err: unknown): boolean {
  return getJsonRpcErrorCode(err) === -32601;
}

export function isSessionNotFoundAcpError(err: unknown): boolean {
  const code = getJsonRpcErrorCode(err);
  if (code === -32601 || code === -32000) {
    return false;
  }
  if (code === -32002) {
    return true;
  }
  const message = err instanceof Error ? err.message : String(err);
  return /\bsession\b[^\n]*\bnot found\b|\bno such session\b|\bunknown session\b|\bdoes not exist\b/i.test(
    message,
  );
}

export function formatHandoffPromptPrefix(handoff: ContextHandoff, prompt: string): string {
  const lines: string[] = [`<context_handoff reason="${handoff.reason}">`];
  if (handoff.summary.trim()) {
    lines.push("Summary of prior conversation:");
    lines.push(handoff.summary.trim());
  }
  if (handoff.recent_turns.length > 0) {
    lines.push("Recent turns:");
    for (const turn of handoff.recent_turns) {
      lines.push(`[${turn.role}]: ${turn.content}`);
    }
  }
  lines.push("</context_handoff>");
  lines.push("");
  lines.push(prompt);
  return lines.join("\n");
}

export function fallbackTitleFromPrompt(promptExcerpt: string): string {
  const cleaned = promptExcerpt.replace(/\s+/g, " ").trim();
  if (!cleaned) {
    return "New conversation";
  }
  return cleaned.slice(0, 60);
}

function resolveResumeSupport(init: InitializeResponse): {
  readonly canLoad: boolean;
  readonly canResume: boolean;
  readonly advertisedCapabilities: boolean;
} {
  const caps = init.agentCapabilities as
    | (Record<string, unknown> & {
        loadSession?: boolean;
        load_session?: boolean;
        sessionCapabilities?: Record<string, unknown>;
        session_capabilities?: Record<string, unknown>;
      })
    | undefined;
  if (!caps || Object.keys(caps).length === 0) {
    return { canLoad: false, canResume: false, advertisedCapabilities: false };
  }
  const sessionCaps = caps.sessionCapabilities ?? caps.session_capabilities;
  const canLoad =
    caps.loadSession === true ||
    caps.load_session === true ||
    (isRecord(sessionCaps) && sessionCaps.load !== undefined);
  const canResume = isRecord(sessionCaps) && sessionCaps.resume !== undefined;
  return { canLoad, canResume, advertisedCapabilities: true };
}

export class AcpTurnRuntime {
  private readonly label: string;
  private readonly errorCodePrefix: string;
  private readonly processLedger: ProcessLedger;
  private readonly clientName?: string;
  private readonly clientVersion?: string;
  private readonly interruptGraceMs: number;
  private readonly unrequestedCancelGraceMs: number;
  private readonly titleTimeoutMs: number;
  private readonly geminiPromptUsage: boolean;
  private readonly log?: AcpLogFn;

  private listener: DriverEventListener | undefined;
  private shuttingDown = false;
  private readonly shutdownAbort = new AbortController();
  private readonly activeTurnsByRunId = new Map<string, ActiveAcpTurn>();
  private readonly pendingRequests = new Map<string, PendingAcpRequest>();
  private readonly auxiliaryHandles = new Set<AcpConnectionHandle>();
  private readonly inflightOpens = new Set<Promise<unknown>>();
  private readonly pendingClosePromises = new Set<Promise<void>>();

  constructor(options: AcpTurnRuntimeOptions) {
    this.label = options.label;
    this.errorCodePrefix = options.errorCodePrefix;
    this.processLedger = options.processLedger;
    this.clientName = options.clientName;
    this.clientVersion = options.clientVersion;
    this.interruptGraceMs = Math.max(100, options.interruptGraceMs ?? DEFAULT_INTERRUPT_GRACE_MS);
    this.unrequestedCancelGraceMs = Math.max(
      20,
      options.unrequestedCancelGraceMs ?? DEFAULT_UNREQUESTED_CANCEL_GRACE_MS,
    );
    this.titleTimeoutMs = Math.max(50, options.titleTimeoutMs ?? DEFAULT_TITLE_TIMEOUT_MS);
    this.geminiPromptUsage = options.geminiPromptUsage === true;
    this.log = options.log;
  }

  setEventListener(listener: DriverEventListener): void {
    this.listener = listener;
  }

  isShuttingDown(): boolean {
    return this.shuttingDown;
  }

  getShutdownSignal(): AbortSignal {
    return this.shutdownAbort.signal;
  }

  hasActiveTurns(): boolean {
    return this.activeTurnsByRunId.size > 0 || this.pendingRequests.size > 0;
  }

  hasInflightOpens(): boolean {
    return this.inflightOpens.size > 0;
  }

  async awaitPendingCloses(): Promise<void> {
    while (this.pendingClosePromises.size > 0) {
      await Promise.allSettled([...this.pendingClosePromises]);
    }
  }

  emit(event: RunnerEventPayload): void {
    this.listener?.(event);
  }

  openTrackedConnection(
    opts: Parameters<typeof openAcpConnection>[0],
  ): Promise<AcpConnectionHandle> {
    const p = openAcpConnection(opts);
    this.inflightOpens.add(p);
    void p.then(
      () => this.inflightOpens.delete(p),
      () => this.inflightOpens.delete(p),
    );
    return p;
  }

  trackAuxiliaryHandle(handle: AcpConnectionHandle): void {
    this.auxiliaryHandles.add(handle);
  }

  untrackAuxiliaryHandle(handle: AcpConnectionHandle): void {
    this.auxiliaryHandles.delete(handle);
  }

  trackClose(handle: AcpConnectionHandle): Promise<void> {
    const p = handle.close().catch(() => {});
    this.pendingClosePromises.add(p);
    void p.finally(() => this.pendingClosePromises.delete(p));
    return p;
  }

  async startTurn(
    params: StartTurnParams,
    resolveSpawn: () => Promise<AcpSpawnSpec>,
  ): Promise<{ readonly nativeThreadId?: string; readonly nativeTurnId?: string }> {
    if (this.shuttingDown) {
      throw new Error(`${this.label} driver is shutting down`);
    }

    const baseKnownSecrets: string[] = [];
    if (params.mcp?.bearerToken) {
      registerKnownSecret(params.mcp.bearerToken);
      baseKnownSecrets.push(params.mcp.bearerToken);
    }

    let resolveInitialPrompt!: () => void;
    const initialPromptReady = new Promise<void>((resolve) => {
      resolveInitialPrompt = resolve;
    });
    const ctx: ActiveAcpTurn = {
      runId: params.runId,
      threadId: params.threadId,
      ...(params.instanceKey ? { instanceKey: params.instanceKey } : {}),
      cwd: params.cwd,
      label: this.label,
      permissionMode: mapAcpPermissionMode(params.runtimeMode),
      ...(baseKnownSecrets.length > 0 ? { knownSecrets: baseKnownSecrets } : {}),
      abortController: new AbortController(),
      initialPromptReady,
      resolveInitialPrompt,
      ...(params.nativeThreadId ? { nativeThreadId: params.nativeThreadId } : {}),
      acceptingUpdates: false,
      startedEmitted: false,
      settled: false,
      interruptRequested: false,
      awaitingUnrequestedCancelExit: false,
      autoApproveRemaining: false,
      recoveredFromLostSession: false,
      pendingPrompts: 0,
      pendingSteerStarts: 0,
      toolCalls: new Map(),
      promptPromises: new Set(),
    };
    this.activeTurnsByRunId.set(params.runId, ctx);

    try {
      const spec = await resolveSpawn();
      const mergedSecrets = [
        ...(baseKnownSecrets),
        ...(spec.knownSecrets ?? []),
      ];
      for (const secret of spec.knownSecrets ?? []) {
        registerKnownSecret(secret);
      }
      const turnCtx: ActiveAcpTurn = {
        ...ctx,
        label: spec.label ?? this.label,
        ...(mergedSecrets.length > 0 ? { knownSecrets: mergedSecrets } : {}),
        ...(spec.normalizeNotification ? { normalizeNotification: spec.normalizeNotification } : {}),
        ...(spec.normalizeToolCall ? { normalizeToolCall: spec.normalizeToolCall } : {}),
        ...(spec.filterPermissionOptions
          ? { filterPermissionOptions: spec.filterPermissionOptions }
          : {}),
        ...(spec.createTurnOutcomeWatcher
          ? { createTurnOutcomeWatcher: spec.createTurnOutcomeWatcher }
          : {}),
        ...(spec.classifyTurnError ? { classifyTurnError: spec.classifyTurnError } : {}),
        ...(spec.onBrokenSession ? { onBrokenSession: spec.onBrokenSession } : {}),
      };
      // Preserve live mutable fields (e.g. if interruptTurn arrived while resolveSpawn awaited)
      turnCtx.interruptRequested = ctx.interruptRequested;
      turnCtx.interruptReason = ctx.interruptReason;
      turnCtx.settled = ctx.settled;
      this.activeTurnsByRunId.set(params.runId, turnCtx);

      if (this.shuttingDown || turnCtx.settled || turnCtx.interruptRequested) {
        this.finalizeTurn(turnCtx, {
          kind: "run.interrupted",
          thread_id: turnCtx.threadId,
          run_id: turnCtx.runId,
          ...(turnCtx.nativeThreadId ? { native_thread_id: turnCtx.nativeThreadId } : {}),
          data: {
            ...(turnCtx.interruptReason
              ? { reason: turnCtx.interruptReason }
              : this.shuttingDown
                ? { reason: "driver_shutdown" }
                : {}),
          },
        });
        return { ...(turnCtx.nativeThreadId ? { nativeThreadId: turnCtx.nativeThreadId } : {}) };
      }

      const client = new ClientApp()
        .onNotification("session/update", ({ params: rawNotif }) => {
          if (!turnCtx.acceptingUpdates || turnCtx.settled || !turnCtx.nativeThreadId) {
            return;
          }
          const notif = turnCtx.normalizeNotification
            ? turnCtx.normalizeNotification(rawNotif)
            : rawNotif;
          if (!notif) {
            return;
          }
          if (notif.sessionId && notif.sessionId !== turnCtx.nativeThreadId) {
            return;
          }
          const mapperCtx: AcpEventMapperContext = {
            threadId: turnCtx.threadId,
            runId: turnCtx.runId,
            nativeThreadId: turnCtx.nativeThreadId,
            toolCalls: turnCtx.toolCalls,
            ...(turnCtx.knownSecrets ? { knownSecrets: turnCtx.knownSecrets } : {}),
            ...(turnCtx.normalizeToolCall ? { normalizeToolCall: turnCtx.normalizeToolCall } : {}),
            ...(turnCtx.activeReasoning ? { activeReasoning: turnCtx.activeReasoning } : {}),
            ...(turnCtx.textStream ? { textStream: turnCtx.textStream } : {}),
            ...(turnCtx.reasoningStream ? { reasoningStream: turnCtx.reasoningStream } : {}),
          };
          const mapped = mapAcpSessionUpdate(notif.update, mapperCtx);
          turnCtx.activeReasoning = mapperCtx.activeReasoning;
          turnCtx.textStream = mapperCtx.textStream;
          turnCtx.reasoningStream = mapperCtx.reasoningStream;
          for (const ev of mapped) {
            this.emit(ev);
          }
        })
        .onRequest("session/request_permission", ({ params: req }) =>
          this.handlePermissionRequest(turnCtx, req),
        );

      const turnSetupSignal = AbortSignal.any([
        this.shutdownAbort.signal,
        turnCtx.abortController.signal,
      ]);

      const handle = await this.openTrackedConnection({
        executable: spec.executable,
        args: spec.args,
        cwd: spec.cwd,
        env: spec.env,
        client,
        processLedger: this.processLedger,
        signal: turnSetupSignal,
        label: turnCtx.label,
        ...(turnCtx.knownSecrets ? { knownSecrets: turnCtx.knownSecrets } : {}),
        ...(spec.clientCapabilities ? { clientCapabilities: spec.clientCapabilities } : {}),
        ...(this.clientName ? { clientName: this.clientName } : {}),
        ...(this.clientVersion ? { clientVersion: this.clientVersion } : {}),
        onStderr: (line) => {
          this.log?.("debug", `${turnCtx.label} turn stderr`, {
            runId: turnCtx.runId,
            line: redactSecrets(line, turnCtx.knownSecrets),
          });
        },
      });
      if (this.shuttingDown || turnCtx.settled || turnCtx.interruptRequested) {
        await this.trackClose(handle);
        this.finalizeTurn(turnCtx, {
          kind: "run.interrupted",
          thread_id: turnCtx.threadId,
          run_id: turnCtx.runId,
          ...(turnCtx.nativeThreadId ? { native_thread_id: turnCtx.nativeThreadId } : {}),
          data: {
            ...(turnCtx.interruptReason
              ? { reason: turnCtx.interruptReason }
              : this.shuttingDown
                ? { reason: "driver_shutdown" }
                : {}),
          },
        });
        return { ...(turnCtx.nativeThreadId ? { nativeThreadId: turnCtx.nativeThreadId } : {}) };
      }
      turnCtx.handle = handle;

      if (spec.validateInitialize) {
        spec.validateInitialize(handle.initialize);
      }

      let sessionId: string | undefined;
      let sessionConfig: ParsedAcpSessionConfig | undefined;
      let createdFreshSession = false;

      let mcpServers: McpServer[] = [];
      if (params.mcp) {
        const allowHttpMcp = spec.allowImplicitHttpMcp
          ? handle.initialize.agentCapabilities?.mcpCapabilities?.http !== false
          : handle.initialize.agentCapabilities?.mcpCapabilities?.http === true;
        if (allowHttpMcp) {
          mcpServers = [
            {
              type: "http",
              name: params.mcp.serverName,
              url: params.mcp.url,
              headers: [{ name: "Authorization", value: `Bearer ${params.mcp.bearerToken}` }],
            },
          ];
        } else {
          // T3 Code commit 5c30b614e7: explicitly identify which HTTP MCP servers the agent skipped.
          const skipped = [params.mcp.serverName];
          turnCtx.skippedHttpMcpServers = skipped;
          this.log?.(
            "warn",
            spec.allowImplicitHttpMcp
              ? `${turnCtx.label} ACP agent explicitly disabled HTTP MCP transport; skipped HTTP MCP server(s): ${skipped.join(", ")}`
              : `${turnCtx.label} ACP agent did not advertise HTTP MCP transport; skipped HTTP MCP server(s): ${skipped.join(", ")}`,
            {
              runId: turnCtx.runId,
              serverName: params.mcp.serverName,
              skippedHttpMcpServers: skipped,
            },
          );
        }
      }

      const sessionMeta = spec.buildSessionMeta?.({
        initialize: handle.initialize,
        mcpServers,
        params,
      });

      const parseOpts =
        spec.defaultSupportsReasoning !== undefined
          ? { defaultSupportsReasoning: spec.defaultSupportsReasoning }
          : undefined;
      const reopenOnUnsupportedResume = spec.reopenOnUnsupportedResume ?? true;

      if (params.nativeThreadId && spec.shouldReopenFreshSession?.(params.nativeThreadId)) {
        turnCtx.recoveredFromLostSession = true;
        turnCtx.previousNativeThreadId = params.nativeThreadId;
        this.log?.(
          "info",
          `${turnCtx.label} native session was previously marked broken; starting fresh session`,
          {
            threadId: params.threadId,
            nativeThreadId: params.nativeThreadId,
          },
        );
      } else if (params.nativeThreadId) {
        const resumeSupport = resolveResumeSupport(handle.initialize);
        // If the agent advertised capabilities with neither loadSession nor resume,
        // skip the doomed RPC and reopen cleanly (T3 Code commit 9c07e7f3aa).
        if (
          reopenOnUnsupportedResume &&
          resumeSupport.advertisedCapabilities &&
          !resumeSupport.canLoad &&
          !resumeSupport.canResume
        ) {
          turnCtx.recoveredFromLostSession = true;
          turnCtx.previousNativeThreadId = params.nativeThreadId;
          this.log?.(
            "info",
            `${turnCtx.label} ACP agent does not advertise session/load or session/resume; reopening fresh session`,
            {
              threadId: params.threadId,
              nativeThreadId: params.nativeThreadId,
            },
          );
        } else {
          const useResume = !resumeSupport.canLoad && resumeSupport.canResume;
          try {
            const loadOrResumeRes = useResume
              ? await raceWithAbort(
                  (
                    handle.connection.agent.request as (
                      method: string,
                      p: Record<string, unknown>,
                    ) => Promise<Record<string, unknown>>
                  )("session/resume", {
                    sessionId: params.nativeThreadId,
                    cwd: params.cwd,
                    mcpServers,
                    ...(sessionMeta ? { _meta: sessionMeta } : {}),
                  }),
                  turnSetupSignal,
                )
              : await raceWithAbort(
                  handle.connection.agent.request("session/load", {
                    sessionId: params.nativeThreadId,
                    cwd: params.cwd,
                    mcpServers,
                    ...(sessionMeta ? { _meta: sessionMeta } : {}),
                  }),
                  turnSetupSignal,
                );
            sessionId = params.nativeThreadId;
            sessionConfig = parseAcpSessionConfig(loadOrResumeRes ?? {}, parseOpts);
          } catch (err) {
            const recoverable =
              isSessionNotFoundAcpError(err) ||
              (reopenOnUnsupportedResume && isMethodNotFoundAcpError(err));
            if (turnSetupSignal.aborted || !recoverable) {
              throw err;
            }
            turnCtx.recoveredFromLostSession = true;
            turnCtx.previousNativeThreadId = params.nativeThreadId;
            this.log?.(
              "info",
              `${turnCtx.label} ${useResume ? "session/resume" : "session/load"} unavailable or not found; starting fresh session`,
              {
                threadId: params.threadId,
                nativeThreadId: params.nativeThreadId,
              },
            );
          }
        }
      }

      if (!sessionId) {
        const newRes = await raceWithAbort(
          handle.connection.agent.request("session/new", {
            cwd: params.cwd,
            mcpServers,
            ...(sessionMeta ? { _meta: sessionMeta } : {}),
          }),
          turnSetupSignal,
        );
        sessionId = newRes.sessionId;
        sessionConfig = parseAcpSessionConfig(newRes, parseOpts);
        createdFreshSession = true;
      }

      if (sessionConfig) {
        spec.onSessionConfig?.({
          modelId: sessionConfig.currentModel,
          config: sessionConfig,
          authoritativeDefault: createdFreshSession,
        });
      }

      turnCtx.nativeThreadId = sessionId;

      if (this.shuttingDown || turnCtx.settled || turnCtx.interruptRequested) {
        this.finalizeTurn(turnCtx, {
          kind: "run.interrupted",
          thread_id: turnCtx.threadId,
          run_id: turnCtx.runId,
          native_thread_id: sessionId,
          data: {
            ...(turnCtx.interruptReason
              ? { reason: turnCtx.interruptReason }
              : this.shuttingDown
                ? { reason: "driver_shutdown" }
                : {}),
          },
        });
        return { nativeThreadId: sessionId };
      }

      // Apply model selection (configOptions or legacy session/set_model).
      if (
        params.model &&
        sessionConfig &&
        (spec.resendCurrentModel || sessionConfig.currentModel !== params.model)
      ) {
        if (sessionConfig.modelConfigId) {
          try {
            const modelRes = await raceWithAbort(
              handle.connection.agent.request("session/set_config_option", {
                sessionId,
                configId: sessionConfig.modelConfigId,
                value: params.model,
              }),
              turnSetupSignal,
            );
            if (
              modelRes &&
              Array.isArray((modelRes as { configOptions?: unknown }).configOptions) &&
              (modelRes as { configOptions: unknown[] }).configOptions.length > 0
            ) {
              sessionConfig = parseAcpSessionConfig(modelRes, parseOpts);
              spec.onSessionConfig?.({
                modelId: sessionConfig.currentModel ?? params.model,
                config: sessionConfig,
                authoritativeDefault: false,
              });
            }
          } catch (err) {
            if (turnSetupSignal.aborted) {
              throw err;
            }
            this.log?.("warn", `${turnCtx.label} session/set_config_option(model) failed`, {
              runId: turnCtx.runId,
              model: params.model,
              error: redactSecrets(
                err instanceof Error ? err.message : String(err),
                turnCtx.knownSecrets,
              ),
            });
          }
        } else if (sessionConfig.usesLegacyModelSet) {
          try {
            await raceWithAbort(
              (
                handle.connection.agent.request as (
                  method: string,
                  p: Record<string, unknown>,
                ) => Promise<unknown>
              )("session/set_model", {
                sessionId,
                modelId: params.model,
              }),
              turnSetupSignal,
            );
          } catch (err) {
            if (turnSetupSignal.aborted) {
              throw err;
            }
            this.log?.("warn", `${turnCtx.label} session/set_model failed`, {
              runId: turnCtx.runId,
              model: params.model,
              error: redactSecrets(
                err instanceof Error ? err.message : String(err),
                turnCtx.knownSecrets,
              ),
            });
          }
        }
      }

      // Apply reasoning effort / thought level if advertised.
      if (
        !this.shuttingDown &&
        !turnCtx.settled &&
        !turnCtx.interruptRequested &&
        params.reasoningEffort &&
        sessionConfig?.thoughtLevelConfigId &&
        sessionConfig.supportedEfforts.includes(params.reasoningEffort) &&
        sessionConfig.currentThoughtLevel !== params.reasoningEffort
      ) {
        try {
          await raceWithAbort(
            handle.connection.agent.request("session/set_config_option", {
              sessionId,
              configId: sessionConfig.thoughtLevelConfigId,
              value: params.reasoningEffort,
            }),
            turnSetupSignal,
          );
        } catch (err) {
          if (turnSetupSignal.aborted) {
            throw err;
          }
          this.log?.("warn", `${turnCtx.label} session/set_config_option(thought_level) failed`, {
            runId: turnCtx.runId,
            reasoningEffort: params.reasoningEffort,
            error: redactSecrets(
              err instanceof Error ? err.message : String(err),
              turnCtx.knownSecrets,
            ),
          });
        }
      }

      // Apply interaction mode (plan vs default) when the ACP agent exposes modes.
      if (
        !this.shuttingDown &&
        !turnCtx.settled &&
        !turnCtx.interruptRequested &&
        sessionConfig &&
        sessionConfig.availableModes.length > 0
      ) {
        const planModeId = findPlanModeId(sessionConfig);
        const isCurrentlyInPlanMode =
          sessionConfig.currentModeId !== undefined &&
          (sessionConfig.currentModeId === planModeId ||
            /\bplan\b/i.test(sessionConfig.currentModeId));
        const targetModeId =
          params.interactionMode === "plan"
            ? planModeId
            : isCurrentlyInPlanMode
              ? findDefaultModeId(sessionConfig)
              : undefined;
        if (targetModeId && targetModeId !== sessionConfig.currentModeId) {
          try {
            if (sessionConfig.modeConfigId) {
              await raceWithAbort(
                handle.connection.agent.request("session/set_config_option", {
                  sessionId,
                  configId: sessionConfig.modeConfigId,
                  value: targetModeId,
                }),
                turnSetupSignal,
              );
            } else if (sessionConfig.usesLegacySessionModes) {
              await raceWithAbort(
                handle.connection.agent.request("session/set_mode", {
                  sessionId,
                  modeId: targetModeId,
                }),
                turnSetupSignal,
              );
            }
          } catch (err) {
            if (turnSetupSignal.aborted) {
              throw err;
            }
            this.log?.("warn", `${turnCtx.label} session mode switch failed`, {
              runId: turnCtx.runId,
              targetModeId,
              error: redactSecrets(
                err instanceof Error ? err.message : String(err),
                turnCtx.knownSecrets,
              ),
            });
          }
        }
      }

      const outcomeWatcher = spec.createTurnOutcomeWatcher
        ? await spec.createTurnOutcomeWatcher(sessionId).catch(() => undefined)
        : undefined;
      turnCtx.turnStartWatcher = outcomeWatcher;

      if (this.shuttingDown || turnCtx.settled || turnCtx.interruptRequested) {
        this.finalizeTurn(turnCtx, {
          kind: "run.interrupted",
          thread_id: turnCtx.threadId,
          run_id: turnCtx.runId,
          native_thread_id: sessionId,
          data: {
            ...(turnCtx.interruptReason
              ? { reason: turnCtx.interruptReason }
              : this.shuttingDown
                ? { reason: "driver_shutdown" }
                : {}),
          },
        });
        return { nativeThreadId: sessionId };
      }

      this.emitRunStarted(turnCtx);
      turnCtx.acceptingUpdates = true;

      const effectivePrompt =
        createdFreshSession && params.handoff
          ? formatHandoffPromptPrefix(params.handoff, params.prompt)
          : params.prompt;

      const promptPayload =
        spec.buildPromptBlocks && params.attachments && params.attachments.length > 0
          ? await spec.buildPromptBlocks({
              text: effectivePrompt,
              attachments: params.attachments,
              initialize: handle.initialize,
            })
          : effectivePrompt;

      this.dispatchPrompt(turnCtx, promptPayload, false, outcomeWatcher);
      turnCtx.resolveInitialPrompt();
      return { nativeThreadId: sessionId };
    } catch (err) {
      const latestCtx = this.activeTurnsByRunId.get(params.runId) ?? ctx;
      latestCtx.resolveInitialPrompt();
      if (latestCtx.interruptRequested && !this.shuttingDown) {
        this.finalizeTurn(latestCtx, {
          kind: "run.interrupted",
          thread_id: latestCtx.threadId,
          run_id: latestCtx.runId,
          ...(latestCtx.nativeThreadId ? { native_thread_id: latestCtx.nativeThreadId } : {}),
          data: {
            ...(latestCtx.interruptReason ? { reason: latestCtx.interruptReason } : {}),
          },
        });
        if (latestCtx.closePromise) {
          await latestCtx.closePromise;
        }
        return { ...(latestCtx.nativeThreadId ? { nativeThreadId: latestCtx.nativeThreadId } : {}) };
      }
      if (latestCtx.interruptTimer) {
        clearTimeout(latestCtx.interruptTimer);
        latestCtx.interruptTimer = undefined;
      }
      if (latestCtx.unrequestedCancelTimer) {
        clearTimeout(latestCtx.unrequestedCancelTimer);
        latestCtx.unrequestedCancelTimer = undefined;
      }
      this.expirePendingRequestsForRun(latestCtx.runId, "turn_failed");
      this.activeTurnsByRunId.delete(latestCtx.runId);
      latestCtx.settled = true;
      if (latestCtx.handle) {
        await this.trackClose(latestCtx.handle);
      }
      throw err;
    }
  }

  async steerTurn(params: SteerTurnParams): Promise<void> {
    const initialCtx = this.activeTurnsByRunId.get(params.runId);
    if (!initialCtx || initialCtx.settled) {
      throw new SteerNotDeliveredError(
        `${this.label} turn for run "${params.runId}" is not active or cannot accept input`,
      );
    }
    // Never let a steer overtake the turn's initial prompt while session setup / MCP is pending.
    await initialCtx.initialPromptReady;
    const ctx = this.activeTurnsByRunId.get(params.runId);
    if (!ctx || ctx.settled || !ctx.handle || !ctx.nativeThreadId) {
      throw new SteerNotDeliveredError(
        `${this.label} turn for run "${params.runId}" is not active or cannot accept input`,
      );
    }
    if (ctx.awaitingUnrequestedCancelExit) {
      ctx.awaitingUnrequestedCancelExit = false;
      if (ctx.unrequestedCancelTimer) {
        clearTimeout(ctx.unrequestedCancelTimer);
        ctx.unrequestedCancelTimer = undefined;
      }
    }
    ctx.pendingSteerStarts += 1;
    try {
      const outcomeWatcher = ctx.createTurnOutcomeWatcher
        ? await ctx
            .createTurnOutcomeWatcher(ctx.nativeThreadId, ctx.turnStartWatcher)
            .catch(() => undefined)
        : undefined;
      if (ctx.settled || !ctx.handle || !ctx.nativeThreadId) {
        throw new SteerNotDeliveredError(
          `${this.label} turn for run "${params.runId}" ended before the steer was sent`,
        );
      }
      this.dispatchPrompt(ctx, params.message, true, outcomeWatcher);
    } finally {
      ctx.pendingSteerStarts = Math.max(0, ctx.pendingSteerStarts - 1);
    }
  }

  async interruptTurn(params: InterruptTurnParams): Promise<void> {
    const ctx = this.activeTurnsByRunId.get(params.runId);
    if (!ctx || ctx.settled) {
      return;
    }
    ctx.interruptRequested = true;
    ctx.interruptReason = params.reason ?? "user_interrupted";
    this.expirePendingRequestsForRun(ctx.runId, ctx.interruptReason);

    if (ctx.awaitingUnrequestedCancelExit) {
      ctx.awaitingUnrequestedCancelExit = false;
      if (ctx.unrequestedCancelTimer) {
        clearTimeout(ctx.unrequestedCancelTimer);
        ctx.unrequestedCancelTimer = undefined;
      }
      this.finalizeTurn(ctx, {
        kind: "run.interrupted",
        thread_id: ctx.threadId,
        run_id: ctx.runId,
        ...(ctx.nativeThreadId ? { native_thread_id: ctx.nativeThreadId } : {}),
        data: { ...(ctx.interruptReason ? { reason: ctx.interruptReason } : {}) },
      });
      return;
    }

    if (ctx.handle && ctx.nativeThreadId && ctx.startedEmitted) {
      // Arm the interrupt grace deadline BEFORE sending `session/cancel` so a stalled stdin
      // pipe cannot block settlement or explicit unload indefinitely.
      if (!ctx.settled && !ctx.interruptTimer) {
        ctx.interruptTimer = setTimeout(() => {
          if (ctx.settled) return;
          this.finalizeTurn(ctx, {
            kind: "run.interrupted",
            thread_id: ctx.threadId,
            run_id: ctx.runId,
            ...(ctx.nativeThreadId ? { native_thread_id: ctx.nativeThreadId } : {}),
            data: { ...(ctx.interruptReason ? { reason: ctx.interruptReason } : {}) },
          });
        }, this.interruptGraceMs);
      }
      const cancelPromise = ctx.handle.connection.agent
        .notify("session/cancel", {
          sessionId: ctx.nativeThreadId,
        })
        .catch((err) => {
          this.log?.("debug", `${ctx.label} session/cancel notify failed`, {
            runId: ctx.runId,
            error: redactSecrets(err instanceof Error ? err.message : String(err)),
          });
        });
      let notifyTimer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        cancelPromise,
        new Promise<void>((resolve) => {
          notifyTimer = setTimeout(resolve, this.interruptGraceMs);
        }),
      ]);
      if (notifyTimer) {
        clearTimeout(notifyTimer);
      }
    } else {
      // Cancel in-flight initialize, session/new, session/load, or session/set_config_option immediately.
      ctx.abortController.abort(new Error(ctx.interruptReason));
    }
  }

  async respondRequest(params: RespondRequestParams): Promise<void> {
    const key = pendingRequestKey(params.runId, params.nativeRequestId);
    const pending = this.pendingRequests.get(key);
    if (!pending) {
      throw new Error(
        `No pending ${this.label} request "${params.nativeRequestId}" for run "${params.runId}"`,
      );
    }
    if (pending.threadId !== params.threadId) {
      throw new Error(
        `Thread mismatch for ${this.label} request "${params.nativeRequestId}": expected "${pending.threadId}", got "${params.threadId}"`,
      );
    }
    if (params.status !== "approved" && params.status !== "rejected") {
      throw new Error(
        `Invalid resolution status "${params.status}" for ${this.label} approval request "${params.nativeRequestId}"`,
      );
    }

    this.pendingRequests.delete(key);
    const decision = extractApprovalDecision(params);
    const siblingPending: Array<typeof pending> = [];
    if (decision === "acceptForSession") {
      const turn = this.activeTurnsByRunId.get(params.runId);
      if (turn) {
        turn.autoApproveRemaining = true;
      }
      for (const [otherKey, other] of this.pendingRequests.entries()) {
        if (other.runId === params.runId) {
          this.pendingRequests.delete(otherKey);
          siblingPending.push(other);
        }
      }
    }
    pending.resolve(decision);
    for (const sibling of siblingPending) {
      sibling.resolve("acceptForSession");
    }
  }

  async unloadThread(params: UnloadThreadParams): Promise<void> {
    if (params.reason === "idle_timeout") {
      // Idle ACP threads already closed their per-turn process in finalizeTurn().
      if (this.pendingClosePromises.size > 0 && !this.hasActiveTurns()) {
        await Promise.allSettled([...this.pendingClosePromises]);
      }
      return;
    }
    const matchingTurns = [...this.activeTurnsByRunId.values()].filter((ctx) => {
      if (params.threadId) {
        return ctx.threadId === params.threadId;
      }
      return (
        params.nativeThreadId !== undefined &&
        ctx.nativeThreadId === params.nativeThreadId &&
        (params.instanceKey === undefined || ctx.instanceKey === params.instanceKey)
      );
    });
    for (const ctx of matchingTurns) {
      await this.interruptTurn({
        runId: ctx.runId,
        threadId: ctx.threadId,
        reason: "thread_unloaded",
      });
    }
    await Promise.allSettled(
      matchingTurns.flatMap((ctx) => [
        ...ctx.promptPromises,
        ...(ctx.closePromise ? [ctx.closePromise] : []),
      ]),
    );
  }

  async generateTitle(
    params: GenerateTitleParams,
    resolveSpawn: () => Promise<AcpSpawnSpec | undefined>,
  ): Promise<string> {
    const fallback = fallbackTitleFromPrompt(redactSecrets(params.promptExcerpt));
    if (this.shuttingDown) {
      return fallback;
    }

    const spec = await resolveSpawn().catch(() => undefined);
    if (!spec || this.shuttingDown) {
      return fallback;
    }

    const knownSecrets = spec.knownSecrets;
    const redactedExcerpt = redactSecrets(params.promptExcerpt, knownSecrets);
    const safeFallback = fallbackTitleFromPrompt(redactedExcerpt);

    let collected = "";
    const client = new ClientApp()
      .onNotification("session/update", ({ params: notif }) => {
        if (
          notif.update.sessionUpdate === "agent_message_chunk" &&
          notif.update.content.type === "text"
        ) {
          collected += notif.update.content.text;
        }
      })
      .onRequest("session/request_permission", async () => ({
        outcome: { outcome: "cancelled" as const },
      }));

    const titleAbort = new AbortController();
    const timer = setTimeout(() => {
      titleAbort.abort(new Error(`${spec.label ?? this.label} title generation timed out`));
    }, this.titleTimeoutMs);
    const combinedSignal = AbortSignal.any([this.shutdownAbort.signal, titleAbort.signal]);

    let handle: AcpConnectionHandle | undefined;
    try {
      handle = await this.openTrackedConnection({
        executable: spec.executable,
        args: spec.args,
        cwd: spec.cwd,
        env: spec.env,
        client,
        processLedger: this.processLedger,
        signal: combinedSignal,
        label: spec.label ?? this.label,
        ...(knownSecrets ? { knownSecrets } : {}),
        ...(this.clientName ? { clientName: this.clientName } : {}),
        ...(this.clientVersion ? { clientVersion: this.clientVersion } : {}),
      });
      if (this.shuttingDown || combinedSignal.aborted) {
        return safeFallback;
      }
      this.auxiliaryHandles.add(handle);

      if (spec.validateInitialize) {
        try {
          spec.validateInitialize(handle.initialize);
        } catch {
          return safeFallback;
        }
      }

      const session = await raceWithAbort(
        handle.connection.agent.request("session/new", {
          cwd: spec.cwd,
          mcpServers: [],
        }),
        combinedSignal,
      );
      await raceWithAbort(
        handle.connection.agent.request("session/prompt", {
          sessionId: session.sessionId,
          prompt: [
            {
              type: "text",
              text: `Reply with a 3-6 word title for: ${redactedExcerpt.slice(0, 500)}`,
            },
          ],
        }),
        combinedSignal,
      );
      const firstLine = collected
        .split(/\r?\n/)
        .map((line) => line.trim())
        .find((line) => line.length > 0);
      if (!firstLine) return safeFallback;
      const cleaned = redactSecrets(firstLine.replace(/^["'`]+|["'`]+$/g, "").trim(), knownSecrets);
      if (!cleaned) return safeFallback;
      return cleaned.length > 120 ? cleaned.slice(0, 120) : cleaned;
    } catch {
      return safeFallback;
    } finally {
      clearTimeout(timer);
      if (handle) {
        this.auxiliaryHandles.delete(handle);
        await this.trackClose(handle);
      }
    }
  }

  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    if (!this.shutdownAbort.signal.aborted) {
      this.shutdownAbort.abort(new Error(`${this.label} driver shutting down`));
    }

    const activeTurns = [...this.activeTurnsByRunId.values()];
    for (const ctx of activeTurns) {
      ctx.interruptRequested = true;
      ctx.interruptReason = "driver_shutdown";
      this.finalizeTurn(ctx, {
        kind: "run.interrupted",
        thread_id: ctx.threadId,
        run_id: ctx.runId,
        ...(ctx.nativeThreadId ? { native_thread_id: ctx.nativeThreadId } : {}),
        data: { reason: "driver_shutdown" },
      });
    }

    const aux = [...this.auxiliaryHandles];
    this.auxiliaryHandles.clear();
    for (const h of aux) {
      void this.trackClose(h);
    }

    if (this.inflightOpens.size > 0) {
      await Promise.allSettled([...this.inflightOpens]);
    }
    while (this.pendingClosePromises.size > 0) {
      await Promise.allSettled([...this.pendingClosePromises]);
    }
    this.activeTurnsByRunId.clear();
    this.pendingRequests.clear();
  }

  private dispatchPrompt(
    ctx: ActiveAcpTurn,
    promptOrText: string | ReadonlyArray<ContentBlock>,
    isSteer: boolean,
    outcomeWatcher?: AcpTurnOutcomeWatcher,
  ): void {
    const handle = ctx.handle;
    const sessionId = ctx.nativeThreadId;
    if (!handle || !sessionId || ctx.settled) {
      return;
    }
    ctx.pendingPrompts += 1;

    const promptBlocks: ContentBlock[] =
      typeof promptOrText === "string"
        ? [{ type: "text", text: promptOrText }]
        : [...promptOrText];

    const p = handle.connection.agent
      .request("session/prompt", {
        sessionId,
        prompt: promptBlocks,
      })
      .then(
        async (res) => {
          ctx.pendingPrompts = Math.max(0, ctx.pendingPrompts - 1);
          if (ctx.settled) return;
          ctx.promptUsage = addAcpPromptUsage(ctx.promptUsage, readAcpPromptUsage(res));
          if (res.stopReason === "cancelled") {
            if (!ctx.interruptRequested && (ctx.pendingPrompts > 0 || ctx.pendingSteerStarts > 0)) {
              // Superseded by an in-flight steer prompt; let the steer prompt complete the turn.
              return;
            }
            if (!ctx.interruptRequested && isSteer && ctx.completedStopReason !== undefined) {
              this.finalizeTurn(ctx, {
                kind: "run.completed",
                thread_id: ctx.threadId,
                run_id: ctx.runId,
                native_thread_id: sessionId,
                data: {
                  stop_reason: ctx.completedStopReason,
                },
              });
              return;
            }
            if (!ctx.interruptRequested) {
              // Nobody stopped this turn; wait briefly in case the ACP process is crashing/exiting.
              this.scheduleUnrequestedCancelFinalization(ctx, sessionId, outcomeWatcher);
              return;
            }
            this.finalizeTurn(ctx, {
              kind: "run.interrupted",
              thread_id: ctx.threadId,
              run_id: ctx.runId,
              native_thread_id: sessionId,
              data: {
                ...(ctx.interruptReason ? { reason: ctx.interruptReason } : {}),
              },
            });
            return;
          }
          if (ctx.interruptRequested) {
            this.finalizeTurn(ctx, {
              kind: "run.interrupted",
              thread_id: ctx.threadId,
              run_id: ctx.runId,
              native_thread_id: sessionId,
              data: {
                ...(ctx.interruptReason ? { reason: ctx.interruptReason } : {}),
              },
            });
            return;
          }
          if (ctx.pendingPrompts === 0 && ctx.pendingSteerStarts === 0) {
            const trajectoryFailure = await outcomeWatcher
              ?.inspect(res.stopReason)
              .catch(() => undefined);
            if (ctx.settled) return;
            if (ctx.pendingPrompts > 0 || ctx.pendingSteerStarts > 0) {
              ctx.completedStopReason = res.stopReason;
              return;
            }
            if (trajectoryFailure) {
              this.applyTurnFailure(ctx, sessionId, trajectoryFailure);
              return;
            }
            if (res.stopReason === "refusal") {
              const refusalFailure = ctx.classifyTurnError?.("", { stopReason: "refusal" });
              if (refusalFailure) {
                this.applyTurnFailure(ctx, sessionId, refusalFailure);
                return;
              }
            }
            this.finalizeTurn(ctx, {
              kind: "run.completed",
              thread_id: ctx.threadId,
              run_id: ctx.runId,
              native_thread_id: sessionId,
              data: {
                stop_reason: res.stopReason,
              },
            });
          } else {
            ctx.completedStopReason = res.stopReason;
          }
        },
        async (err) => {
          ctx.pendingPrompts = Math.max(0, ctx.pendingPrompts - 1);
          if (ctx.settled) return;
          const code = getJsonRpcErrorCode(err);
          if (ctx.interruptRequested) {
            this.finalizeTurn(ctx, {
              kind: "run.interrupted",
              thread_id: ctx.threadId,
              run_id: ctx.runId,
              native_thread_id: sessionId,
              data: {
                ...(ctx.interruptReason ? { reason: ctx.interruptReason } : {}),
              },
            });
            return;
          }
          if (code === -32800) {
            if (ctx.pendingPrompts > 0 || ctx.pendingSteerStarts > 0) {
              // Superseded by an in-flight steer prompt; do not tear down the live turn.
              return;
            }
            if (isSteer && ctx.completedStopReason !== undefined) {
              this.finalizeTurn(ctx, {
                kind: "run.completed",
                thread_id: ctx.threadId,
                run_id: ctx.runId,
                native_thread_id: sessionId,
                data: {
                  stop_reason: ctx.completedStopReason,
                },
              });
              return;
            }
            this.scheduleUnrequestedCancelFinalization(ctx, sessionId, outcomeWatcher);
            return;
          }
          const rawMessage = err instanceof Error ? err.message : String(err);
          const message = redactSecrets(rawMessage, ctx.knownSecrets);
          if (isSteer && (ctx.pendingPrompts > 0 || ctx.pendingSteerStarts > 0)) {
            this.log?.("warn", `${ctx.label} steer session/prompt rejected; keeping live turn`, {
              runId: ctx.runId,
              error: message,
            });
            return;
          }
          if (isSteer && ctx.completedStopReason !== undefined) {
            this.log?.(
              "warn",
              `${ctx.label} steer session/prompt rejected after initial prompt completed; completing turn`,
              {
                runId: ctx.runId,
                error: message,
              },
            );
            this.finalizeTurn(ctx, {
              kind: "run.completed",
              thread_id: ctx.threadId,
              run_id: ctx.runId,
              native_thread_id: sessionId,
              data: {
                stop_reason: ctx.completedStopReason,
              },
            });
            return;
          }
          if (ctx.pendingPrompts > 0 || ctx.pendingSteerStarts > 0) {
            // Another prompt (e.g., steer) is still in flight; let it finish the turn.
            return;
          }
          if (isUnauthenticatedAcpError(err)) {
            this.finalizeTurn(ctx, {
              kind: "run.failed",
              thread_id: ctx.threadId,
              run_id: ctx.runId,
              native_thread_id: sessionId,
              data: {
                error_code: `${this.errorCodePrefix}_unauthenticated`,
                error_message: message,
              },
            });
            return;
          }
          const trajectoryFailure = await outcomeWatcher?.inspect(undefined).catch(() => undefined);
          if (ctx.settled || ctx.pendingPrompts > 0 || ctx.pendingSteerStarts > 0) return;
          if (trajectoryFailure) {
            this.applyTurnFailure(ctx, sessionId, trajectoryFailure);
            return;
          }
          const classifiedFromRpc = ctx.classifyTurnError?.(rawMessage, { now: new Date() });
          if (classifiedFromRpc) {
            this.applyTurnFailure(ctx, sessionId, classifiedFromRpc);
            return;
          }
          this.finalizeTurn(ctx, {
            kind: "run.failed",
            thread_id: ctx.threadId,
            run_id: ctx.runId,
            native_thread_id: sessionId,
            data: {
              error_code: `${this.errorCodePrefix}_prompt_failed`,
              error_message: message,
            },
          });
        },
      )
      .finally(() => {
        ctx.promptPromises.delete(p);
      });

    ctx.promptPromises.add(p);
  }

  private scheduleUnrequestedCancelFinalization(
    ctx: ActiveAcpTurn,
    sessionId: string,
    outcomeWatcher?: AcpTurnOutcomeWatcher,
  ): void {
    if (ctx.settled || ctx.interruptRequested) return;
    ctx.awaitingUnrequestedCancelExit = true;
    if (ctx.unrequestedCancelTimer) {
      clearTimeout(ctx.unrequestedCancelTimer);
      ctx.unrequestedCancelTimer = undefined;
    }

    let resolved = false;
    const handle = ctx.handle;

    const onProcessExit = (exitInfo: AcpProcessExitInfo) => {
      if (resolved || ctx.settled || !ctx.awaitingUnrequestedCancelExit || ctx.interruptRequested) {
        return;
      }
      resolved = true;
      ctx.awaitingUnrequestedCancelExit = false;
      if (ctx.unrequestedCancelTimer) {
        clearTimeout(ctx.unrequestedCancelTimer);
        ctx.unrequestedCancelTimer = undefined;
      }
      void (async () => {
        const trajectoryFailure = await outcomeWatcher?.inspect(undefined).catch(() => undefined);
        if (ctx.settled) return;
        if (trajectoryFailure) {
          this.applyTurnFailure(ctx, sessionId, trajectoryFailure);
          return;
        }
        const detail =
          exitInfo.signal !== null
            ? `${this.label} process exited unexpectedly (signal ${exitInfo.signal})`
            : `${this.label} process exited unexpectedly (code ${exitInfo.code ?? "unknown"})`;
        this.finalizeTurn(ctx, {
          kind: "run.failed",
          thread_id: ctx.threadId,
          run_id: ctx.runId,
          native_thread_id: sessionId,
          data: {
            error_code: `${this.errorCodePrefix}_process_exited`,
            error_message: detail,
            error_class: "transport_error",
            retryable: true,
          },
        });
      })();
    };

    if (handle) {
      void handle.exited.then(onProcessExit);
    }

    ctx.unrequestedCancelTimer = setTimeout(() => {
      if (resolved || ctx.settled || !ctx.awaitingUnrequestedCancelExit) return;
      resolved = true;
      ctx.unrequestedCancelTimer = undefined;
      ctx.awaitingUnrequestedCancelExit = false;
      void (async () => {
        const trajectoryFailure = await outcomeWatcher?.inspect("cancelled").catch(() => undefined);
        if (ctx.settled || ctx.pendingPrompts > 0 || ctx.pendingSteerStarts > 0) return;
        if (trajectoryFailure) {
          this.applyTurnFailure(ctx, sessionId, trajectoryFailure);
          return;
        }
        this.finalizeTurn(ctx, {
          kind: "run.interrupted",
          thread_id: ctx.threadId,
          run_id: ctx.runId,
          native_thread_id: sessionId,
          data: {
            ...(ctx.interruptReason ? { reason: ctx.interruptReason } : {}),
          },
        });
      })();
    }, this.unrequestedCancelGraceMs);
  }

  private applyTurnFailure(
    ctx: ActiveAcpTurn,
    sessionId: string,
    failure: AcpTurnFailure,
  ): void {
    if (failure.threadDisposition === "broken") {
      ctx.onBrokenSession?.(sessionId);
    }
    this.finalizeTurn(ctx, {
      kind: "run.failed",
      thread_id: ctx.threadId,
      run_id: ctx.runId,
      native_thread_id: sessionId,
      data: {
        error_code: failure.errorCode,
        error_message: redactSecrets(failure.message, ctx.knownSecrets),
        error_class: failure.errorClass,
        retryable: failure.retryable,
        thread_disposition: failure.threadDisposition,
        ...(failure.threadDisposition === "broken" ? { session_broken: true } : {}),
        ...(failure.providerCode ? { provider_error_code: failure.providerCode } : {}),
        ...(failure.resetAt ? { reset_at: failure.resetAt } : {}),
        ...(failure.resetDelay ? { reset_delay: failure.resetDelay } : {}),
        ...(failure.verificationUrl ? { verification_url: failure.verificationUrl } : {}),
        ...(failure.resumeWith ? { resume_with: failure.resumeWith } : {}),
      },
    });
  }

  private async handlePermissionRequest(
    ctx: ActiveAcpTurn,
    req: RequestPermissionRequest,
  ): Promise<RequestPermissionResponse> {
    if (ctx.settled || ctx.interruptRequested) {
      return { outcome: { outcome: "cancelled" } };
    }

    const answerableOptions = ctx.filterPermissionOptions
      ? ctx.filterPermissionOptions(req)
      : req.options;

    if (ctx.permissionMode === "auto-approve" || ctx.autoApproveRemaining) {
      return {
        outcome: selectAcpPermissionOutcome(answerableOptions, "acceptForSession"),
      };
    }
    if (ctx.permissionMode === "auto-approve-edits" && req.toolCall.kind === "edit") {
      return {
        outcome: selectAcpPermissionOutcome(answerableOptions, "accept"),
      };
    }

    const baseRequestId =
      req.toolCall.toolCallId || `${this.errorCodePrefix}_perm_${crypto.randomUUID()}`;
    let nativeRequestId = baseRequestId;
    let key = pendingRequestKey(ctx.runId, nativeRequestId);
    if (this.pendingRequests.has(key)) {
      nativeRequestId = `${baseRequestId}:${crypto.randomBytes(4).toString("hex")}`;
      key = pendingRequestKey(ctx.runId, nativeRequestId);
    }

    const { command, cwd } = extractCommandFromInput(req.toolCall.rawInput);
    const approvalType =
      req.toolCall.kind === "execute"
        ? "command"
        : req.toolCall.kind === "edit"
          ? "file_change"
          : "tool";

    return new Promise<RequestPermissionResponse>((resolvePermission) => {
      let completed = false;
      const finish = (outcome: RequestPermissionOutcome) => {
        if (completed) return;
        completed = true;
        this.pendingRequests.delete(key);
        resolvePermission({ outcome });
      };

      this.pendingRequests.set(key, {
        key,
        runId: ctx.runId,
        threadId: ctx.threadId,
        nativeRequestId,
        options: answerableOptions,
        resolve: (decision) => {
          finish(selectAcpPermissionOutcome(answerableOptions, decision));
        },
        expire: (reason) => {
          if (completed) return;
          this.emit({
            kind: "request.expired",
            thread_id: ctx.threadId,
            run_id: ctx.runId,
            ...(ctx.nativeThreadId ? { native_thread_id: ctx.nativeThreadId } : {}),
            data: {
              native_request_id: nativeRequestId,
              reason,
            },
          });
          finish({ outcome: "cancelled" });
        },
      });

      this.emit({
        kind: "request.opened",
        thread_id: ctx.threadId,
        run_id: ctx.runId,
        ...(ctx.nativeThreadId ? { native_thread_id: ctx.nativeThreadId } : {}),
        data: {
          native_request_id: nativeRequestId,
          kind: "approval",
          payload: {
            approval_type: approvalType,
            tool_name: redactSecrets(
              req.toolCall.name ?? req.toolCall.title ?? req.toolCall.kind ?? "tool",
              ctx.knownSecrets,
            ),
            ...(req.toolCall.title
              ? { title: redactSecrets(req.toolCall.title, ctx.knownSecrets) }
              : {}),
            ...(req.toolCall.rawInput !== undefined
              ? { arguments: redactObject(req.toolCall.rawInput, ctx.knownSecrets) }
              : {}),
            ...(command ? { command: redactSecrets(command, ctx.knownSecrets) } : {}),
            ...(cwd ? { cwd: redactSecrets(cwd, ctx.knownSecrets) } : {}),
            options: answerableOptions.map((o) => ({
              option_id: o.optionId,
              name: o.name,
              kind: o.kind,
            })),
          },
        },
      });
    });
  }

  private expirePendingRequestsForRun(runId: string, reason: string): void {
    for (const [key, pending] of [...this.pendingRequests.entries()]) {
      if (pending.runId === runId) {
        this.pendingRequests.delete(key);
        pending.expire(reason);
      }
    }
  }

  private emitRunStarted(ctx: ActiveAcpTurn): void {
    if (ctx.startedEmitted || ctx.settled) return;
    ctx.startedEmitted = true;
    this.emit({
      kind: "run.started",
      thread_id: ctx.threadId,
      run_id: ctx.runId,
      ...(ctx.nativeThreadId ? { native_thread_id: ctx.nativeThreadId } : {}),
      data: {
        ...(ctx.recoveredFromLostSession
          ? {
              session_lost: true,
              ...(ctx.previousNativeThreadId
                ? { previous_native_thread_id: ctx.previousNativeThreadId }
                : {}),
            }
          : {}),
        ...(ctx.skippedHttpMcpServers && ctx.skippedHttpMcpServers.length > 0
          ? { skipped_http_mcp_servers: [...ctx.skippedHttpMcpServers] }
          : {}),
      },
    });
  }

  private finalizeTurn(ctx: ActiveAcpTurn, terminalEvent: RunnerEventPayload): void {
    if (ctx.settled) return;
    ctx.settled = true;
    if (ctx.promptUsage && terminalEvent.data.usage === undefined) {
      terminalEvent = {
        ...terminalEvent,
        data: {
          ...terminalEvent.data,
          usage: acpPromptUsageToTokenUsage(ctx.promptUsage, this.geminiPromptUsage),
        },
      };
    }
    ctx.resolveInitialPrompt();
    ctx.acceptingUpdates = false;
    ctx.awaitingUnrequestedCancelExit = false;
    if (ctx.interruptTimer) {
      clearTimeout(ctx.interruptTimer);
      ctx.interruptTimer = undefined;
    }
    if (ctx.unrequestedCancelTimer) {
      clearTimeout(ctx.unrequestedCancelTimer);
      ctx.unrequestedCancelTimer = undefined;
    }
    this.expirePendingRequestsForRun(ctx.runId, "turn_ended");
    if (ctx.nativeThreadId && (ctx.activeReasoning || ctx.textStream || ctx.reasoningStream)) {
      const mapperCtx: AcpEventMapperContext = {
        threadId: ctx.threadId,
        runId: ctx.runId,
        nativeThreadId: ctx.nativeThreadId,
        toolCalls: ctx.toolCalls,
        ...(ctx.knownSecrets ? { knownSecrets: ctx.knownSecrets } : {}),
        ...(ctx.normalizeToolCall ? { normalizeToolCall: ctx.normalizeToolCall } : {}),
        ...(ctx.activeReasoning ? { activeReasoning: ctx.activeReasoning } : {}),
        ...(ctx.textStream ? { textStream: ctx.textStream } : {}),
        ...(ctx.reasoningStream ? { reasoningStream: ctx.reasoningStream } : {}),
      };
      const flushed = flushAllPendingStreams(mapperCtx);
      ctx.activeReasoning = undefined;
      ctx.textStream = undefined;
      ctx.reasoningStream = undefined;
      for (const ev of flushed) {
        this.emit(ev);
      }
    }
    if (
      ctx.nativeThreadId &&
      ctx.toolCalls.size > 0 &&
      (terminalEvent.kind === "run.interrupted" || terminalEvent.kind === "run.failed")
    ) {
      const terminalToolStatus = terminalEvent.kind === "run.failed" ? "failed" : "rejected";
      const terminalized = terminalizeOpenToolCalls(
        {
          threadId: ctx.threadId,
          runId: ctx.runId,
          nativeThreadId: ctx.nativeThreadId,
          toolCalls: ctx.toolCalls,
          ...(ctx.knownSecrets ? { knownSecrets: ctx.knownSecrets } : {}),
          ...(ctx.normalizeToolCall ? { normalizeToolCall: ctx.normalizeToolCall } : {}),
        },
        terminalToolStatus,
      );
      for (const ev of terminalized) {
        this.emit(ev);
      }
    }
    this.activeTurnsByRunId.delete(ctx.runId);
    this.emit(terminalEvent);
    if (ctx.handle) {
      ctx.closePromise = this.trackClose(ctx.handle);
    }
  }
}
