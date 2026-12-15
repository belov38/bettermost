import { execFile } from "node:child_process";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";

import { isCodexAuthOwnedByBettermost } from "../../core/authOwnership.js";
import { hasListeningDescendantServer } from "../../core/backgroundServers.js";
import type {
  BackgroundWorkCheckParams,
  DriverAuthRuntimeConfig,
  DriverCapabilities,
  DriverEventListener,
  GenerateTitleParams,
  HarnessDriver,
  InterruptTurnParams,
  ProviderSnapshot,
  RespondRequestParams,
  StartTurnParams,
  SteerTurnParams,
  UnloadThreadParams,
} from "../../core/driver.js";
import {
  BETTERMOST_COWORK_INSTRUCTIONS,
  DEFAULT_BETTERMOST_MCP_SERVER_NAME,
  type TurnMcpConfig,
} from "../../core/mcp.js";
import type { ProcessLedger, TrackedProcessHandle } from "../../core/processLedger.js";
import { redactSecrets } from "../../core/redact.js";
import type {
  AgentProviderAuthStatus,
  AgentProviderModel,
  AgentRuntimeMode,
  AgentTokenUsage,
  AgentTurnItemKind,
  AgentTurnItemStatus,
  ContextHandoff,
  ProviderAuthMethod,
  ProviderAuthSource,
  RunnerEventPayload,
} from "../../protocol/types.js";
import { buildCodexChildEnv, parseLaunchArgs } from "./env.js";
import { JsonRpcClient, JsonRpcError, type JsonRpcId } from "./jsonRpcClient.js";

const execFileAsync = promisify(execFile);

const DEFAULT_RPC_TIMEOUT_MS = 30_000;
const CONTROL_RPC_TIMEOUT_MS = 15_000;
const THREAD_CLOSE_WAIT_TIMEOUT_MS = 5_000;
const TITLE_EXEC_TIMEOUT_MS = 10_000;
const MAX_TITLE_STDOUT_BYTES = 64 * 1024;

export const CODEX_DRIVER_CAPABILITIES: DriverCapabilities = {
  supportsMultipleProviderThreadsPerSession: true,
  supportsSteer: true,
  supportsInterrupt: true,
  supportsPlanMode: true,
  supportsApprovals: true,
  supportsUserInput: true,
  supportsReasoning: true,
  supportsResume: true,
  supportsAttachments: false,
  runtimeModes: ["approval-required", "auto-accept-edits", "auto", "full-access"],
  interactionModes: ["default", "plan"],
};

export interface CodexDriverOptions {
  readonly binaryPath?: string;
  readonly launchArgsPrefix?: ReadonlyArray<string>;
  readonly launchArgs?: string;
  readonly codexHome?: string;
  readonly workspaceRoot: string;
  readonly processLedger: ProcessLedger;
  readonly runnerVersion?: string;
  readonly defaultModel?: string;
  readonly rpcTimeoutMs?: number;
  readonly baseEnv?: NodeJS.ProcessEnv;
  readonly extraAllowedEnv?: ReadonlyArray<string>;
  readonly hasListeningDescendantServerImpl?: typeof hasListeningDescendantServer;
  readonly log?: (
    level: "debug" | "info" | "warn" | "error",
    message: string,
    meta?: Record<string, unknown>,
  ) => void;
}

interface ActiveTurnContext {
  readonly runId: string;
  readonly threadId: string;
  nativeThreadId: string;
  nativeTurnId?: string;
  startedEmitted: boolean;
  settled: boolean;
  pendingInterrupt: boolean;
  interruptSent: boolean;
  interruptConfirmed: boolean;
  autoApproveRemaining: boolean;
  latestUsage?: AgentTokenUsage;
  readonly planMarkdownByItem: Map<string, string>;
}

type ApprovalDecision = "accept" | "acceptForSession" | "decline" | "cancel";

interface PendingServerRequest {
  readonly key: string;
  readonly runId: string;
  readonly threadId: string;
  readonly nativeRequestId: string;
  readonly rpcRequestId: JsonRpcId;
  readonly kind: "approval" | "user_input";
  readonly resolve: (params: RespondRequestParams) => void;
  readonly reject: (err: Error) => void;
}

interface CodexRuntimePolicyMapping {
  readonly approvalPolicy: "untrusted" | "on-request" | "never";
  readonly approvalsReviewer: "user" | "auto_review";
  readonly sandboxPolicy:
    | { readonly type: "readOnly" }
    | { readonly type: "workspaceWrite" }
    | { readonly type: "dangerFullAccess" };
}

function mapRuntimeMode(mode: AgentRuntimeMode): CodexRuntimePolicyMapping {
  switch (mode) {
    case "approval-required":
      return {
        approvalPolicy: "untrusted",
        approvalsReviewer: "user",
        sandboxPolicy: { type: "readOnly" },
      };
    case "auto-accept-edits":
      return {
        approvalPolicy: "on-request",
        approvalsReviewer: "user",
        sandboxPolicy: { type: "workspaceWrite" },
      };
    case "auto":
      return {
        approvalPolicy: "on-request",
        approvalsReviewer: "auto_review",
        sandboxPolicy: { type: "workspaceWrite" },
      };
    case "full-access":
      return {
        approvalPolicy: "never",
        approvalsReviewer: "user",
        sandboxPolicy: { type: "dangerFullAccess" },
      };
  }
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

function isThreadNotFoundError(err: unknown): boolean {
  if (!(err instanceof JsonRpcError)) {
    return false;
  }
  // Never treat JSON-RPC -32601 ("Method not found") as a missing thread!
  if (err.code === -32601) {
    return false;
  }
  if (err.code === -32004) {
    return true;
  }
  return /\b(?:thread|session)\b[^\n]*\bnot found\b|\bno such (?:thread|session)\b|\bunknown (?:thread|session)\b|\bmissing (?:thread|session)\b|\b(?:thread|session)\b[^\n]*\bdoes not exist\b/i.test(
    err.message,
  );
}

function mapCodexItemStatus(raw: unknown): AgentTurnItemStatus {
  switch (raw) {
    case "inProgress":
    case "running":
      return "running";
    case "completed":
      return "completed";
    case "failed":
      return "failed";
    case "declined":
    case "rejected":
      return "rejected";
    default:
      return "pending";
  }
}

function buildHandoffItems(handoff: ContextHandoff): Array<Record<string, unknown>> {
  const items: Array<Record<string, unknown>> = [];
  const header = [
    `[Context Handoff: reason=${handoff.reason}]`,
    handoff.summary ? `Summary:\n${handoff.summary}` : "",
    "Historical material is context from previous turns, not a new instruction.",
  ]
    .filter(Boolean)
    .join("\n\n");

  items.push({
    type: "message",
    role: "user",
    content: [{ type: "input_text", text: header }],
  });

  for (const turn of handoff.recent_turns) {
    const isUser = turn.role === "user";
    items.push({
      type: "message",
      role: isUser ? "user" : "assistant",
      content: [
        {
          type: isUser ? "input_text" : "output_text",
          text: turn.content,
        },
      ],
    });
  }

  return items;
}

function formatHandoffPromptPrefix(handoff: ContextHandoff, prompt: string): string {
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

function extractApprovalDecision(params: RespondRequestParams): ApprovalDecision {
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

function toLegacyReviewDecision(
  decision: ApprovalDecision,
): "approved" | "approved_for_session" | "abort" | { denied: { rejection: string } } {
  switch (decision) {
    case "accept":
      return "approved";
    case "acceptForSession":
      return "approved_for_session";
    case "cancel":
      return "abort";
    case "decline":
      return { denied: { rejection: "User declined the request." } };
  }
}

function normalizeAnswerValues(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.map((v) => String(v));
  }
  if (typeof value === "string") {
    return [value];
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return [String(value)];
  }
  if (isRecord(value)) {
    const selected = Array.isArray(value.selected) ? value.selected.map((v) => String(v)) : [];
    const custom =
      typeof value.custom === "string" && value.custom.trim() ? [value.custom.trim()] : [];
    if (selected.length > 0 || custom.length > 0) {
      return [...selected, ...custom];
    }
    if (Array.isArray(value.answers)) {
      return value.answers.map((v) => String(v));
    }
  }
  return [];
}

function mapUserInputAnswers(
  response: Record<string, unknown>,
  questionIds: ReadonlyArray<string>,
): Record<string, { answers: string[] }> {
  const rawAnswers = isRecord(response.answers) ? response.answers : response;
  const out: Record<string, { answers: string[] }> = {};
  for (const qId of questionIds) {
    if (qId in rawAnswers) {
      out[qId] = { answers: normalizeAnswerValues(rawAnswers[qId]) };
    }
  }
  return out;
}

function buildCodexMcpConfigOverride(
  mcp?: TurnMcpConfig,
  clearServerName?: string,
): Record<string, unknown> | undefined {
  if (mcp) {
    return {
      mcp_servers: {
        [mcp.serverName]: {
          url: mcp.url,
          http_headers: {
            Authorization: `Bearer ${mcp.bearerToken}`,
          },
          enabled: true,
        },
      },
    };
  }
  if (clearServerName) {
    return {
      mcp_servers: {
        [clearServerName]: {
          enabled: false,
        },
      },
    };
  }
  return undefined;
}

function fallbackTitleFromPrompt(promptExcerpt: string): string {
  const firstLine = promptExcerpt
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (!firstLine) {
    return "New conversation";
  }
  const cleaned = firstLine.replace(/^#+\s*/, "").replace(/\s+/g, " ").trim();
  return cleaned.length > 80 ? `${cleaned.slice(0, 77)}...` : cleaned;
}

export class CodexDriver implements HarnessDriver {
  readonly driverKind = "codex" as const;
  readonly capabilities: DriverCapabilities = CODEX_DRIVER_CAPABILITIES;

  private readonly binaryPath: string;
  private readonly launchArgsPrefix: ReadonlyArray<string>;
  private readonly launchArgs: ReadonlyArray<string>;
  private readonly codexHome?: string;
  private readonly workspaceRoot: string;
  private readonly processLedger: ProcessLedger;
  private readonly runnerVersion: string;
  private readonly rpcTimeoutMs: number;
  private readonly baseEnv?: NodeJS.ProcessEnv;
  private readonly extraAllowedEnv?: ReadonlyArray<string>;
  private readonly hasListeningDescendantServerImpl: typeof hasListeningDescendantServer;
  private readonly log?: CodexDriverOptions["log"];

  private listener: DriverEventListener | undefined;
  private processHandle: TrackedProcessHandle | undefined;
  private rpc: JsonRpcClient | undefined;
  private initializeResult: Record<string, unknown> | undefined;
  private sessionPromise: Promise<void> | undefined;
  private idleReleasePromise: Promise<boolean> | undefined;
  private activeProbes = 0;
  private pendingTurnStarts = 0;
  private cachedDefaultModel: string | undefined;
  private pendingAuthRefresh = false;

  private readonly activeTurnsByRunId = new Map<string, ActiveTurnContext>();
  private readonly activeTurnsByNativeTurnId = new Map<string, ActiveTurnContext>();
  private readonly pendingTurnByNativeThread = new Map<string, ActiveTurnContext>();
  private readonly pendingRequests = new Map<string, PendingServerRequest>();
  private readonly activeTitleHandles = new Set<TrackedProcessHandle>();
  private readonly threadsWithMcp = new Map<string, string>();
  private readonly threadClosings = new Map<
    string,
    { readonly promise: Promise<void>; readonly resolve: () => void }
  >();

  constructor(options: CodexDriverOptions) {
    this.binaryPath = options.binaryPath || "codex";
    this.launchArgsPrefix = options.launchArgsPrefix ?? [];
    this.launchArgs = parseLaunchArgs(options.launchArgs);
    this.codexHome = options.codexHome;
    this.workspaceRoot = options.workspaceRoot;
    this.processLedger = options.processLedger;
    this.runnerVersion = options.runnerVersion ?? "0.1.0";
    this.cachedDefaultModel = options.defaultModel?.trim() || undefined;
    this.rpcTimeoutMs = Math.max(1_000, options.rpcTimeoutMs ?? DEFAULT_RPC_TIMEOUT_MS);
    this.baseEnv = options.baseEnv;
    this.extraAllowedEnv = options.extraAllowedEnv;
    this.hasListeningDescendantServerImpl =
      options.hasListeningDescendantServerImpl ?? hasListeningDescendantServer;
    this.log = options.log;
  }

  setEventListener(listener: DriverEventListener): void {
    this.listener = listener;
  }

  hasActiveTurns(): boolean {
    return (
      this.activeTurnsByRunId.size > 0 ||
      this.pendingRequests.size > 0 ||
      this.pendingTurnStarts > 0
    );
  }

  async hasPendingBackgroundWork(_params?: BackgroundWorkCheckParams): Promise<boolean> {
    const handle = this.processHandle;
    if (!handle) {
      return false;
    }
    return this.hasListeningDescendantServerImpl(handle.child.pid, handle.pgid);
  }

  async releaseIdleSession(): Promise<boolean> {
    if (this.idleReleasePromise) {
      return this.idleReleasePromise;
    }
    if (
      this.activeTurnsByRunId.size > 0 ||
      this.pendingRequests.size > 0 ||
      this.pendingTurnStarts > 0 ||
      this.activeProbes > 0 ||
      this.sessionPromise !== undefined
    ) {
      return false;
    }
    const handle = this.processHandle;
    if (!handle) {
      return true;
    }

    const task = (async (): Promise<boolean> => {
      const hasBgServer = await this.hasPendingBackgroundWork();
      if (hasBgServer) {
        this.log?.(
          "info",
          "Deferring idle Codex app-server shutdown while background server is listening",
        );
        return false;
      }
      if (
        this.activeTurnsByRunId.size > 0 ||
        this.pendingRequests.size > 0 ||
        this.pendingTurnStarts > 0 ||
        this.activeProbes > 0 ||
        this.sessionPromise !== undefined ||
        this.processHandle !== handle
      ) {
        return false;
      }
      this.processHandle = undefined;
      this.rpc = undefined;
      this.initializeResult = undefined;
      this.threadsWithMcp.clear();
      this.resolveAllThreadClosings();
      try {
        handle.child.stdin?.end();
      } catch {
        // ignore
      }
      await handle.stop(2_000).catch(() => {});
      return true;
    })().finally(() => {
      if (this.idleReleasePromise === task) {
        this.idleReleasePromise = undefined;
      }
    });

    this.idleReleasePromise = task;
    return task;
  }

  async ensureSession(): Promise<void> {
    while (this.idleReleasePromise) {
      await this.idleReleasePromise.catch(() => {});
    }
    if (this.rpc && !this.rpc.isTerminated()) {
      return;
    }
    if (this.sessionPromise) {
      return this.sessionPromise;
    }

    this.sessionPromise = this.startAppServer().finally(() => {
      this.sessionPromise = undefined;
    });
    return this.sessionPromise;
  }

  async probe(): Promise<ProviderSnapshot> {
    this.activeProbes += 1;
    try {
      return await this.probeInternal();
    } finally {
      this.activeProbes -= 1;
    }
  }

  private async probeInternal(): Promise<ProviderSnapshot> {
    const now = Date.now();
    try {
      await this.ensureSession();
    } catch (err) {
      this.log?.("warn", "Codex app-server unavailable during probe", {
        error: redactSecrets(err instanceof Error ? err.message : String(err)),
      });
      return {
        driverKind: "codex",
        instanceKey: "default",
        displayName: "Codex",
        enabled: true,
        status: "unavailable",
        authStatus: "unknown",
        capabilities: this.capabilities,
        models: [],
        updatedAt: now,
      };
    }

    const rpc = this.rpc!;
    let version = this.extractVersionFromInitialize();
    if (!version) {
      version = await this.probeCliVersion();
    }

    let authStatus: AgentProviderAuthStatus = "unknown";
    let authRequired: boolean | undefined;
    let accountFailed = false;
    try {
      const accountRes = (await rpc.request(
        "account/read",
        {},
        CONTROL_RPC_TIMEOUT_MS,
      )) as Record<string, unknown>;
      const account = accountRes?.account;
      const requiresAuth = accountRes?.requiresOpenaiAuth;
      if (account) {
        authStatus = "authenticated";
      } else if (requiresAuth === true) {
        authStatus = "unauthenticated";
        authRequired = true;
      } else if (requiresAuth === false) {
        authStatus = "unknown";
        authRequired = false;
      }
    } catch (err) {
      accountFailed = true;
      this.log?.("warn", "Codex account/read probe failed", {
        error: redactSecrets(err instanceof Error ? err.message : String(err)),
      });
    }

    let models: AgentProviderModel[] = [];
    let modelsFailed = false;
    try {
      models = await this.listAllModels(rpc);
      this.rememberDefaultModel(models);
    } catch (err) {
      modelsFailed = true;
      this.log?.("warn", "Codex model/list probe failed", {
        error: redactSecrets(err instanceof Error ? err.message : String(err)),
      });
    }

    const hasManagedAuth = await this.isBettermostOwnedCodexAuth();
    const authMethods: ProviderAuthMethod[] = hasManagedAuth
      ? ["device_code", "browser_callback", "api_key", "sign_out"]
      : ["device_code", "browser_callback", "api_key"];
    const authSource: ProviderAuthSource = hasManagedAuth
      ? "managed_store"
      : authStatus === "authenticated"
        ? "workspace_env"
        : "none";

    const probeCaps: DriverCapabilities = {
      ...this.capabilities,
      ...(authRequired !== undefined ? { authRequired } : {}),
      ...(this.codexHome ? { authEnv: { CODEX_HOME: this.codexHome } } : {}),
      authMethods,
      authSource,
    };

    if (accountFailed && modelsFailed) {
      return {
        driverKind: "codex",
        instanceKey: "default",
        displayName: "Codex",
        enabled: true,
        status: "error",
        ...(version ? { version } : {}),
        authStatus: "error",
        capabilities: probeCaps,
        models: [],
        updatedAt: Date.now(),
      };
    }

    return {
      driverKind: "codex",
      instanceKey: "default",
      displayName: "Codex",
      enabled: true,
      status: "ready",
      ...(version ? { version } : {}),
      authStatus,
      capabilities: probeCaps,
      models,
      updatedAt: Date.now(),
    };
  }

  async startTurn(
    params: StartTurnParams,
  ): Promise<{ readonly nativeThreadId?: string; readonly nativeTurnId?: string }> {
    this.pendingTurnStarts += 1;
    let rpc: JsonRpcClient;
    try {
      if (this.pendingAuthRefresh && this.activeTurnsByRunId.size === 0) {
        await this.recycleAppServerForAuth();
      }
      await this.ensureSession();
      rpc = this.rpc!;
    } catch (err) {
      this.pendingTurnStarts -= 1;
      throw err;
    }

    // Register run context immediately so concurrent interruptTurn is captured even during thread/start
    const turnCtx: ActiveTurnContext = {
      runId: params.runId,
      threadId: params.threadId,
      nativeThreadId: "",
      startedEmitted: false,
      settled: false,
      pendingInterrupt: false,
      interruptSent: false,
      interruptConfirmed: false,
      autoApproveRemaining: false,
      planMarkdownByItem: new Map(),
    };
    this.activeTurnsByRunId.set(params.runId, turnCtx);
    this.pendingTurnStarts -= 1;

    try {
      let nativeThreadId: string | undefined;
      let createdFreshThread = false;

      if (params.nativeThreadId) {
        const previousMcpServerName = this.threadsWithMcp.get(params.nativeThreadId);
        const resumeConfig = buildCodexMcpConfigOverride(
          params.mcp,
          !params.mcp ? previousMcpServerName : undefined,
        );
        try {
          nativeThreadId = await this.resumeThread(
            rpc,
            params.nativeThreadId,
            params.cwd,
            params.model,
            resumeConfig,
          );
          if (params.mcp) {
            this.threadsWithMcp.set(
              nativeThreadId,
              params.mcp.serverName || DEFAULT_BETTERMOST_MCP_SERVER_NAME,
            );
          } else if (previousMcpServerName) {
            this.threadsWithMcp.delete(params.nativeThreadId);
            this.threadsWithMcp.delete(nativeThreadId);
          }
        } catch (err) {
          // Only fall back to a fresh thread on confirmed missing session.
          // Transient errors (rate limit, timeout, transport) MUST fail the turn even when a fallback handoff
          // is attached, rather than silently wiping a valid native session!
          if (!isThreadNotFoundError(err)) {
            throw err;
          }
          this.threadsWithMcp.delete(params.nativeThreadId);
          this.log?.("info", "Codex thread/resume missing session; starting fresh thread", {
            threadId: params.threadId,
            nativeThreadId: params.nativeThreadId,
            error: redactSecrets(
              err instanceof Error ? err.message : String(err),
              params.mcp ? [params.mcp.bearerToken] : undefined,
            ),
          });
        }
      }

      if (turnCtx.pendingInterrupt) {
        this.finalizeTurn(turnCtx, {
          kind: "run.interrupted",
          thread_id: turnCtx.threadId,
          run_id: turnCtx.runId,
          ...(nativeThreadId ? { native_thread_id: nativeThreadId } : {}),
          data: {},
        });
        return { ...(nativeThreadId ? { nativeThreadId } : {}) };
      }

      if (!nativeThreadId) {
        const startConfig = buildCodexMcpConfigOverride(params.mcp);
        const startRes = (await rpc.request(
          "thread/start",
          {
            cwd: params.cwd,
            ...(params.model ? { model: params.model } : {}),
            ...(params.mcp ? { developerInstructions: BETTERMOST_COWORK_INSTRUCTIONS } : {}),
            ...(startConfig ? { config: startConfig } : {}),
          },
          this.rpcTimeoutMs,
        )) as { thread?: { id?: string } };
        nativeThreadId = startRes?.thread?.id;
        if (!nativeThreadId) {
          throw new Error("Codex thread/start response did not include thread.id");
        }
        if (params.mcp) {
          this.threadsWithMcp.set(
            nativeThreadId,
            params.mcp.serverName || DEFAULT_BETTERMOST_MCP_SERVER_NAME,
          );
        }
        createdFreshThread = true;
      }

      turnCtx.nativeThreadId = nativeThreadId;

      if (turnCtx.pendingInterrupt) {
        this.finalizeTurn(turnCtx, {
          kind: "run.interrupted",
          thread_id: turnCtx.threadId,
          run_id: turnCtx.runId,
          native_thread_id: nativeThreadId,
          data: {},
        });
        return { nativeThreadId };
      }

      let effectivePrompt = params.prompt;
      if (createdFreshThread && params.handoff) {
        const injected = await this.tryInjectHandoff(rpc, nativeThreadId, params.handoff);
        if (!injected) {
          effectivePrompt = formatHandoffPromptPrefix(params.handoff, params.prompt);
        }
      }

      let effectiveModel = params.model?.trim() || undefined;
      if (params.interactionMode === "plan" && !effectiveModel) {
        effectiveModel = await this.resolveDefaultModel(rpc);
      }

      const policy = mapRuntimeMode(params.runtimeMode);
      const normalizedEffort = params.reasoningEffort?.trim() || undefined;
      const turnParams: Record<string, unknown> = {
        threadId: nativeThreadId,
        input: [{ type: "text", text: effectivePrompt }],
        cwd: params.cwd,
        ...(effectiveModel ? { model: effectiveModel } : {}),
        ...(normalizedEffort ? { effort: normalizedEffort } : {}),
        summary: "detailed",
        approvalPolicy: policy.approvalPolicy,
        approvalsReviewer: policy.approvalsReviewer,
        sandboxPolicy: policy.sandboxPolicy,
      };

      if (params.interactionMode === "plan") {
        if (!effectiveModel) {
          throw new Error("Codex plan mode requires a resolved model ID");
        }
        turnParams.collaborationMode = {
          mode: "plan",
          settings: {
            model: effectiveModel,
            reasoning_effort: normalizedEffort ?? "medium",
          },
        };
      }

      if (turnCtx.pendingInterrupt) {
        this.finalizeTurn(turnCtx, {
          kind: "run.interrupted",
          thread_id: turnCtx.threadId,
          run_id: turnCtx.runId,
          native_thread_id: nativeThreadId,
          data: {},
        });
        return { nativeThreadId };
      }

      this.pendingTurnByNativeThread.set(nativeThreadId, turnCtx);

      const turnRes = (await rpc.request("turn/start", turnParams, this.rpcTimeoutMs)) as {
        turn?: { id?: string };
      };
      const nativeTurnId = turnRes?.turn?.id;

      if (this.pendingTurnByNativeThread.get(nativeThreadId) === turnCtx) {
        this.pendingTurnByNativeThread.delete(nativeThreadId);
      }

      // Guard against resurrecting a turn that already completed before turn/start resolved
      if (turnCtx.settled) {
        return {
          nativeThreadId,
          ...(turnCtx.nativeTurnId || nativeTurnId
            ? { nativeTurnId: turnCtx.nativeTurnId ?? nativeTurnId }
            : {}),
        };
      }

      if (nativeTurnId) {
        if (turnCtx.nativeTurnId && turnCtx.nativeTurnId !== nativeTurnId) {
          this.log?.("warn", "Codex turn/start returned mismatched turnId", {
            runId: turnCtx.runId,
            expected: turnCtx.nativeTurnId,
            received: nativeTurnId,
          });
        } else {
          turnCtx.nativeTurnId = nativeTurnId;
          this.activeTurnsByNativeTurnId.set(nativeTurnId, turnCtx);
        }
      }

      // If an interrupt arrived while turn/start was in-flight, dispatch turn/interrupt in isolation
      // so a rejected interrupt RPC never throws out of startTurn or tears down the live turn
      if (turnCtx.pendingInterrupt && turnCtx.nativeTurnId && !turnCtx.interruptSent) {
        try {
          await this.dispatchInterruptRpc(turnCtx);
        } catch (err) {
          this.log?.("warn", "Deferred Codex turn/interrupt RPC failed; leaving live turn intact", {
            runId: turnCtx.runId,
            error: redactSecrets(err instanceof Error ? err.message : String(err)),
          });
        }
      }

      return {
        nativeThreadId,
        ...(turnCtx.nativeTurnId ? { nativeTurnId: turnCtx.nativeTurnId } : {}),
      };
    } catch (err) {
      if (turnCtx.nativeThreadId && this.pendingTurnByNativeThread.get(turnCtx.nativeThreadId) === turnCtx) {
        this.pendingTurnByNativeThread.delete(turnCtx.nativeThreadId);
      }
      if (!turnCtx.settled) {
        this.activeTurnsByRunId.delete(params.runId);
        if (turnCtx.nativeTurnId) {
          this.activeTurnsByNativeTurnId.delete(turnCtx.nativeTurnId);
        }
      }
      throw err;
    }
  }

  async steerTurn(params: SteerTurnParams): Promise<void> {
    const rpc = this.rpc;
    const ctx = this.activeTurnsByRunId.get(params.runId);
    if (!rpc || rpc.isTerminated() || !ctx || ctx.settled || !ctx.nativeTurnId) {
      throw new Error(`Codex turn for run "${params.runId}" is not active`);
    }
    await rpc.request(
      "turn/steer",
      {
        threadId: ctx.nativeThreadId,
        expectedTurnId: ctx.nativeTurnId,
        input: [{ type: "text", text: params.message }],
      },
      CONTROL_RPC_TIMEOUT_MS,
    );
  }

  async interruptTurn(params: InterruptTurnParams): Promise<void> {
    const ctx = this.activeTurnsByRunId.get(params.runId);
    if (!ctx || ctx.settled) {
      return;
    }
    ctx.pendingInterrupt = true;

    // If nativeTurnId is not known yet, startTurn / turn/started will dispatch turn/interrupt immediately once known
    if (!ctx.nativeTurnId || !ctx.nativeThreadId) {
      return;
    }

    await this.dispatchInterruptRpc(ctx);
  }

  async respondRequest(params: RespondRequestParams): Promise<void> {
    const key = pendingRequestKey(params.runId, params.nativeRequestId);
    const pending = this.pendingRequests.get(key);
    if (!pending) {
      throw new Error(
        `No pending Codex request "${params.nativeRequestId}" for run "${params.runId}"`,
      );
    }
    if (pending.threadId !== params.threadId) {
      throw new Error(
        `Thread mismatch for Codex request "${params.nativeRequestId}": expected "${pending.threadId}", got "${params.threadId}"`,
      );
    }

    if (
      pending.kind === "approval" &&
      params.status !== "approved" &&
      params.status !== "rejected"
    ) {
      throw new Error(
        `Invalid resolution status "${params.status}" for approval request "${params.nativeRequestId}"`,
      );
    }
    if (
      pending.kind === "user_input" &&
      params.status !== "answered" &&
      params.status !== "rejected"
    ) {
      throw new Error(
        `Invalid resolution status "${params.status}" for user_input request "${params.nativeRequestId}"`,
      );
    }

    this.pendingRequests.delete(key);
    if (
      pending.kind === "approval" &&
      params.status === "approved" &&
      extractApprovalDecision(params) === "acceptForSession"
    ) {
      const activeCtx = this.activeTurnsByRunId.get(params.runId);
      if (activeCtx) {
        activeCtx.autoApproveRemaining = true;
      }
      for (const [sibKey, sibling] of [...this.pendingRequests.entries()]) {
        if (sibling.runId === params.runId && sibling.kind === "approval") {
          this.pendingRequests.delete(sibKey);
          sibling.resolve({
            requestId: sibling.nativeRequestId,
            runId: sibling.runId,
            threadId: sibling.threadId,
            nativeRequestId: sibling.nativeRequestId,
            status: "approved",
            response: { decision: "acceptForSession" },
          });
        }
      }
    }
    pending.resolve(params);
  }

  async unloadThread(params: UnloadThreadParams): Promise<void> {
    if (params.reason === "idle_timeout") {
      for (const ctx of this.activeTurnsByRunId.values()) {
        if (
          !ctx.settled &&
          (ctx.threadId === params.threadId ||
            (params.nativeThreadId !== undefined && ctx.nativeThreadId === params.nativeThreadId))
        ) {
          return;
        }
      }
    }
    if (params.nativeThreadId) {
      this.threadsWithMcp.delete(params.nativeThreadId);
    }
    if (!this.rpc || this.rpc.isTerminated() || !params.nativeThreadId) {
      return;
    }
    const nativeThreadId = params.nativeThreadId;
    const existingClosing = this.threadClosings.get(nativeThreadId);
    let resolveClosing!: () => void;
    const closing =
      existingClosing ??
      (() => {
        const promise = new Promise<void>((resolve) => {
          resolveClosing = resolve;
        });
        return { promise, resolve: resolveClosing };
      })();
    this.threadClosings.set(nativeThreadId, closing);

    try {
      const res = (await this.rpc.request(
        "thread/unsubscribe",
        { threadId: nativeThreadId },
        CONTROL_RPC_TIMEOUT_MS,
      )) as { status?: string } | undefined;
      const status = asString(res?.status);
      // Only wait for a subsequent `thread/closed` notification when the server explicitly
      // reports `"unsubscribed"` (Codex refuses `thread/resume` until `thread/closed` arrives).
      if (status !== "unsubscribed") {
        if (this.threadClosings.get(nativeThreadId) === closing) {
          this.threadClosings.delete(nativeThreadId);
        }
        closing.resolve();
      }
    } catch (err) {
      if (this.threadClosings.get(nativeThreadId) === closing) {
        this.threadClosings.delete(nativeThreadId);
      }
      closing.resolve();
      this.log?.("debug", "Codex thread/unsubscribe ignored error", {
        nativeThreadId,
        error: redactSecrets(err instanceof Error ? err.message : String(err)),
      });
    }
  }

  async generateTitle(params: GenerateTitleParams): Promise<string> {
    const promptText = [
      "Generate a concise 3-6 word title for this conversation.",
      "Reply with ONLY the title text, no quotes or punctuation at the end.",
      "",
      `User: ${params.promptExcerpt.slice(0, 500)}`,
      params.responseExcerpt ? `Assistant: ${params.responseExcerpt.slice(0, 500)}` : "",
    ]
      .filter(Boolean)
      .join("\n");

    const childEnv = buildCodexChildEnv({
      sourceEnv: this.baseEnv,
      codexHome: this.codexHome,
      extraAllowedEnv: this.extraAllowedEnv,
    });

    // Pass prompt ONLY via stdin (never argv) so dialogue excerpts never leak into ps or error logs
    const args = [
      ...this.launchArgsPrefix,
      "exec",
      "--skip-git-repo-check",
      ...(params.model ? ["--model", params.model] : []),
    ];

    let handle: TrackedProcessHandle | undefined;
    try {
      handle = await this.processLedger.spawn(this.binaryPath, args, {
        cwd: this.workspaceRoot,
        env: childEnv,
        stdio: ["pipe", "pipe", "pipe"],
      });
      this.activeTitleHandles.add(handle);

      const child = handle.child;
      let stdout = "";
      let timedOut = false;

      child.stdout?.setEncoding("utf8");
      child.stdout?.on("data", (chunk: string) => {
        if (stdout.length < MAX_TITLE_STDOUT_BYTES) {
          stdout += chunk.slice(0, MAX_TITLE_STDOUT_BYTES - stdout.length);
        }
      });
      // Drain stderr without logging user excerpts
      child.stderr?.resume();

      child.stdin?.on("error", () => {
        // ignore EPIPE if child exits early
      });
      child.stdin?.end(promptText, "utf8");

      const exitResult = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
        (resolve, reject) => {
          const timer = setTimeout(() => {
            timedOut = true;
            void handle!.stop(500).finally(() => resolve({ code: null, signal: "SIGTERM" }));
          }, TITLE_EXEC_TIMEOUT_MS);

          child.once("error", (err) => {
            clearTimeout(timer);
            reject(err);
          });
          child.once("close", (code, signal) => {
            clearTimeout(timer);
            resolve({ code, signal });
          });
        },
      );

      if (!timedOut && exitResult.code === 0) {
        const candidate = stdout
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter((line) => line.length > 0)
          .at(-1);
        if (candidate) {
          const cleaned = candidate.replace(/^["'`]+|["'`]+$/g, "").trim();
          if (cleaned.length > 0) {
            return cleaned.length > 120 ? cleaned.slice(0, 120) : cleaned;
          }
        }
      } else {
        this.log?.("debug", "Codex exec title generation fell back to deterministic title", {
          exitCode: exitResult.code,
          signal: exitResult.signal,
          timedOut,
        });
      }
    } catch {
      this.log?.("debug", "Codex exec title generation spawn failed; using fallback title");
    } finally {
      if (handle) {
        this.activeTitleHandles.delete(handle);
        await handle.stop(500).catch(() => {});
      }
    }

    return fallbackTitleFromPrompt(params.promptExcerpt);
  }

  getAuthRuntimeConfig(): DriverAuthRuntimeConfig {
    return {
      driverKind: "codex",
      binaryPath: this.binaryPath,
      childEnv: buildCodexChildEnv({
        sourceEnv: this.baseEnv,
        codexHome: this.codexHome,
        extraAllowedEnv: this.extraAllowedEnv,
      }),
      workspaceRoot: this.workspaceRoot,
      ...(this.codexHome ? { codexHome: this.codexHome } : {}),
    };
  }

  async refreshAfterAuthChange(): Promise<void> {
    // Only recycle the long-lived app-server when idle so active turns are never disrupted.
    if (this.activeTurnsByRunId.size > 0) {
      this.pendingAuthRefresh = true;
      return;
    }
    await this.recycleAppServerForAuth();
  }

  private async recycleAppServerForAuth(): Promise<void> {
    this.pendingAuthRefresh = false;
    const handle = this.processHandle;
    this.processHandle = undefined;
    this.rpc = undefined;
    this.initializeResult = undefined;
    this.resolveAllThreadClosings();
    if (handle) {
      await handle.stop(1_000).catch(() => {});
    }
  }

  private resolveCodexHomeDir(): string {
    return (
      this.codexHome?.trim() ||
      (this.baseEnv ?? process.env).CODEX_HOME?.trim() ||
      path.join((this.baseEnv ?? process.env).HOME?.trim() || os.homedir(), ".codex")
    );
  }

  private async isBettermostOwnedCodexAuth(): Promise<boolean> {
    return isCodexAuthOwnedByBettermost(this.resolveCodexHomeDir());
  }

  async shutdown(): Promise<void> {
    if (this.idleReleasePromise) {
      await this.idleReleasePromise.catch(() => {});
    }
    for (const pending of this.pendingRequests.values()) {
      pending.reject(new Error("Codex driver shutting down"));
    }
    this.pendingRequests.clear();
    this.activeTurnsByRunId.clear();
    this.activeTurnsByNativeTurnId.clear();
    this.pendingTurnByNativeThread.clear();
    this.threadsWithMcp.clear();
    this.resolveAllThreadClosings();

    const titleHandles = [...this.activeTitleHandles];
    this.activeTitleHandles.clear();
    await Promise.all(titleHandles.map((h) => h.stop(500).catch(() => {})));

    const handle = this.processHandle;
    this.processHandle = undefined;
    this.rpc = undefined;
    this.initializeResult = undefined;

    if (handle) {
      await handle.stop();
    }
  }

  private async dispatchInterruptRpc(ctx: ActiveTurnContext): Promise<void> {
    const rpc = this.rpc;
    if (!rpc || rpc.isTerminated() || ctx.settled || !ctx.nativeTurnId || ctx.interruptSent) {
      return;
    }
    ctx.interruptSent = true;
    try {
      await rpc.request(
        "turn/interrupt",
        {
          threadId: ctx.nativeThreadId,
          turnId: ctx.nativeTurnId,
        },
        CONTROL_RPC_TIMEOUT_MS,
      );
      ctx.interruptConfirmed = true;
    } catch (err) {
      ctx.interruptSent = false;
      ctx.pendingInterrupt = false;
      throw err;
    }
  }

  private async startAppServer(): Promise<void> {
    await fs.mkdir(this.workspaceRoot, { recursive: true });
    if (this.codexHome) {
      await fs.mkdir(this.codexHome, { recursive: true });
    }

    const childEnv = buildCodexChildEnv({
      sourceEnv: this.baseEnv,
      codexHome: this.codexHome,
      extraAllowedEnv: this.extraAllowedEnv,
    });

    const args = [...this.launchArgsPrefix, "app-server", ...this.launchArgs];

    const handle = await this.processLedger.spawn(this.binaryPath, args, {
      cwd: this.workspaceRoot,
      env: childEnv,
      stdio: ["pipe", "pipe", "pipe"],
    });

    const rpc = new JsonRpcClient({
      child: handle.child,
      onNotification: (method, params) => this.handleNotification(method, params),
      onRequest: (method, params, id) => this.handleServerRequest(method, params, id),
      onExit: (err) => this.handleAppServerExit(rpc, handle, err),
      log: this.log,
    });

    try {
      const initResult = (await rpc.request(
        "initialize",
        {
          clientInfo: {
            name: "bettermost-runner",
            title: "Bettermost Runner",
            version: this.runnerVersion,
          },
          capabilities: {
            experimentalApi: true,
            optOutNotificationMethods: ["turn/diff/updated"],
          },
        },
        CONTROL_RPC_TIMEOUT_MS,
      )) as Record<string, unknown>;
      rpc.notify("initialized");

      this.processHandle = handle;
      this.rpc = rpc;
      this.initializeResult = initResult;
    } catch (err) {
      await handle.stop();
      throw err;
    }
  }

  private handleAppServerExit(
    exitedRpc: JsonRpcClient,
    exitedHandle: TrackedProcessHandle,
    error: Error,
  ): void {
    if (this.rpc !== exitedRpc) {
      return;
    }
    this.rpc = undefined;
    this.processHandle = undefined;
    this.initializeResult = undefined;
    this.threadsWithMcp.clear();
    this.resolveAllThreadClosings();
    void exitedHandle.stop(500).catch(() => {});

    for (const pending of this.pendingRequests.values()) {
      pending.reject(error);
    }
    this.pendingRequests.clear();

    const orphanedTurns = [...this.activeTurnsByRunId.values()];
    for (const ctx of orphanedTurns) {
      this.finalizeTurn(ctx, {
        kind: "run.failed",
        thread_id: ctx.threadId,
        run_id: ctx.runId,
        ...(ctx.nativeThreadId ? { native_thread_id: ctx.nativeThreadId } : {}),
        ...(ctx.nativeTurnId ? { native_turn_id: ctx.nativeTurnId } : {}),
        data: {
          error_code: "harness_process_exited",
          error_message: redactSecrets(error.message),
        },
      });
    }
  }

  private extractVersionFromInitialize(): string | undefined {
    const ua = asString(this.initializeResult?.userAgent);
    if (!ua) return undefined;
    const match = /\/([^\s]+)/.exec(ua);
    return match?.[1];
  }

  private async probeCliVersion(): Promise<string | undefined> {
    const childEnv = buildCodexChildEnv({
      sourceEnv: this.baseEnv,
      codexHome: this.codexHome,
      extraAllowedEnv: this.extraAllowedEnv,
    });
    try {
      const { stdout } = await execFileAsync(
        this.binaryPath,
        [...this.launchArgsPrefix, "--version"],
        { cwd: this.workspaceRoot, env: childEnv, timeout: 5_000 },
      );
      const match = /(\d+\.\d+\.\d+[^\s]*)/.exec(stdout.trim());
      return match?.[1] ?? (stdout.trim() || undefined);
    } catch {
      return undefined;
    }
  }

  private rememberDefaultModel(models: ReadonlyArray<AgentProviderModel>): void {
    const explicitDefault = models.find((m) => m.is_default)?.id;
    const first = models[0]?.id;
    if (explicitDefault ?? first) {
      this.cachedDefaultModel = explicitDefault ?? first;
    }
  }

  private async resolveDefaultModel(rpc: JsonRpcClient): Promise<string | undefined> {
    if (this.cachedDefaultModel) {
      return this.cachedDefaultModel;
    }
    try {
      const models = await this.listAllModels(rpc);
      this.rememberDefaultModel(models);
      return this.cachedDefaultModel;
    } catch {
      return undefined;
    }
  }

  private async listAllModels(rpc: JsonRpcClient): Promise<AgentProviderModel[]> {
    const models: AgentProviderModel[] = [];
    let cursor: string | null | undefined;
    const seenCursors = new Set<string>();

    do {
      const res = (await rpc.request(
        "model/list",
        cursor ? { cursor } : {},
        CONTROL_RPC_TIMEOUT_MS,
      )) as {
        data?: Array<Record<string, unknown>>;
        nextCursor?: string | null;
      };
      for (const item of res?.data ?? []) {
        const id = asString(item.model) ?? asString(item.id);
        if (!id) continue;
        const displayName = asString(item.displayName) ?? id;
        const contextWindow =
          typeof item.contextWindow === "number" ? item.contextWindow : undefined;
        const rawSupportedEfforts = Array.isArray(item.supportedReasoningEfforts)
          ? item.supportedReasoningEfforts
          : [];
        const supportedEfforts = rawSupportedEfforts
          .map((e) => {
            if (typeof e === "string") return e.trim();
            if (isRecord(e)) return asString(e.reasoningEffort) ?? asString(e.effort) ?? "";
            return "";
          })
          .filter((e) => e.length > 0);
        const defaultEffort = asString(item.defaultReasoningEffort);
        const supportsReasoning = supportedEfforts.length > 0;
        const isDefault = Boolean(item.isDefault);
        models.push({
          id,
          display_name: displayName,
          ...(contextWindow !== undefined ? { context_window: contextWindow } : {}),
          ...(supportsReasoning ? { supports_reasoning: true } : {}),
          ...(supportedEfforts.length > 0 ? { supported_efforts: supportedEfforts } : {}),
          ...(defaultEffort ? { default_effort: defaultEffort } : {}),
          ...(isDefault ? { is_default: true } : {}),
        });
      }
      cursor = res?.nextCursor ?? null;
      if (cursor) {
        if (seenCursors.has(cursor)) break;
        seenCursors.add(cursor);
      }
    } while (cursor);

    return models;
  }

  private resolveAllThreadClosings(): void {
    for (const closing of this.threadClosings.values()) {
      closing.resolve();
    }
    this.threadClosings.clear();
  }

  private async awaitThreadClosing(nativeThreadId: string): Promise<void> {
    const closing = this.threadClosings.get(nativeThreadId);
    if (!closing) {
      return;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        closing.promise,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, THREAD_CLOSE_WAIT_TIMEOUT_MS);
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer) {
        clearTimeout(timer);
      }
    }
  }

  private async resumeThread(
    rpc: JsonRpcClient,
    nativeThreadId: string,
    cwd: string,
    model?: string,
    config?: Record<string, unknown>,
  ): Promise<string> {
    await this.awaitThreadClosing(nativeThreadId);
    const resumeParams = {
      threadId: nativeThreadId,
      excludeTurns: true,
      cwd,
      ...(model ? { model } : {}),
      ...(config ? { config } : {}),
    };
    try {
      const res = (await rpc.request("thread/resume", resumeParams, this.rpcTimeoutMs)) as {
        thread?: { id?: string };
      };
      return res?.thread?.id ?? nativeThreadId;
    } catch (err) {
      if (
        err instanceof JsonRpcError &&
        /\bsession \S+ is archived\b|\bcodex unarchive\b/i.test(err.message)
      ) {
        await rpc.request("thread/unarchive", { threadId: nativeThreadId }, CONTROL_RPC_TIMEOUT_MS);
        const res = (await rpc.request("thread/resume", resumeParams, this.rpcTimeoutMs)) as {
          thread?: { id?: string };
        };
        return res?.thread?.id ?? nativeThreadId;
      }
      if (err instanceof JsonRpcError && /\bthread \S+ is closing\b/i.test(err.message)) {
        if (this.threadClosings.has(nativeThreadId)) {
          await this.awaitThreadClosing(nativeThreadId);
        } else {
          await new Promise<void>((resolve) => setTimeout(resolve, 100));
        }
        const res = (await rpc.request("thread/resume", resumeParams, this.rpcTimeoutMs)) as {
          thread?: { id?: string };
        };
        return res?.thread?.id ?? nativeThreadId;
      }
      throw err;
    }
  }

  private async tryInjectHandoff(
    rpc: JsonRpcClient,
    nativeThreadId: string,
    handoff: ContextHandoff,
  ): Promise<boolean> {
    try {
      await rpc.request(
        "thread/inject_items",
        {
          threadId: nativeThreadId,
          items: buildHandoffItems(handoff),
        },
        CONTROL_RPC_TIMEOUT_MS,
      );
      return true;
    } catch (err) {
      if (err instanceof JsonRpcError && err.code === -32601) {
        return false;
      }
      this.log?.("warn", "Codex thread/inject_items failed; falling back to prompt handoff", {
        error: redactSecrets(err instanceof Error ? err.message : String(err)),
      });
      return false;
    }
  }

  private resolveTurnContext(
    nativeTurnId?: string,
    nativeThreadId?: string,
  ): ActiveTurnContext | undefined {
    if (nativeTurnId) {
      const direct = this.activeTurnsByNativeTurnId.get(nativeTurnId);
      if (direct && !direct.settled) return direct;
    }
    if (nativeThreadId) {
      const pending = this.pendingTurnByNativeThread.get(nativeThreadId);
      if (pending && !pending.settled) {
        if (nativeTurnId && !pending.nativeTurnId) {
          pending.nativeTurnId = nativeTurnId;
          this.activeTurnsByNativeTurnId.set(nativeTurnId, pending);
          this.pendingTurnByNativeThread.delete(nativeThreadId);
        }
        return pending;
      }
      for (const ctx of this.activeTurnsByRunId.values()) {
        if (!ctx.settled && ctx.nativeThreadId === nativeThreadId) {
          return ctx;
        }
      }
    }
    return undefined;
  }

  private handleNotification(method: string, rawParams: unknown): void {
    const params = isRecord(rawParams) ? rawParams : {};

    switch (method) {
      case "thread/closed": {
        const nativeThreadId = asString(params.threadId);
        if (nativeThreadId) {
          const closing = this.threadClosings.get(nativeThreadId);
          if (closing) {
            this.threadClosings.delete(nativeThreadId);
            closing.resolve();
          }
        }
        return;
      }

      case "turn/started": {
        const turnObj = isRecord(params.turn) ? params.turn : {};
        const nativeTurnId = asString(turnObj.id) ?? asString(params.turnId);
        const nativeThreadId = asString(params.threadId);
        const ctx = this.resolveTurnContext(nativeTurnId, nativeThreadId);
        if (!ctx || ctx.settled) return;
        if (nativeTurnId && !ctx.nativeTurnId) {
          ctx.nativeTurnId = nativeTurnId;
          this.activeTurnsByNativeTurnId.set(nativeTurnId, ctx);
        }
        if (!ctx.startedEmitted) {
          ctx.startedEmitted = true;
          this.emit({
            kind: "run.started",
            thread_id: ctx.threadId,
            run_id: ctx.runId,
            native_thread_id: ctx.nativeThreadId,
            ...(ctx.nativeTurnId ? { native_turn_id: ctx.nativeTurnId } : {}),
            data: {},
          });
        }
        if (ctx.pendingInterrupt && ctx.nativeTurnId && !ctx.interruptSent) {
          void this.dispatchInterruptRpc(ctx).catch(() => {});
        }
        return;
      }

      case "item/agentMessage/delta": {
        const ctx = this.resolveTurnContext(asString(params.turnId), asString(params.threadId));
        const delta = typeof params.delta === "string" ? params.delta : "";
        if (!ctx || ctx.settled || delta.length === 0) return;
        this.emit({
          kind: "text.delta",
          thread_id: ctx.threadId,
          run_id: ctx.runId,
          native_thread_id: ctx.nativeThreadId,
          ...(ctx.nativeTurnId ? { native_turn_id: ctx.nativeTurnId } : {}),
          data: {
            delta,
            ...(asString(params.itemId) ? { native_item_id: asString(params.itemId) } : {}),
          },
        });
        return;
      }

      case "item/reasoning/summaryTextDelta":
      case "item/reasoning/textDelta": {
        const ctx = this.resolveTurnContext(asString(params.turnId), asString(params.threadId));
        const delta = typeof params.delta === "string" ? params.delta : "";
        if (!ctx || ctx.settled || delta.length === 0) return;
        this.emit({
          kind: "reasoning.delta",
          thread_id: ctx.threadId,
          run_id: ctx.runId,
          native_thread_id: ctx.nativeThreadId,
          ...(ctx.nativeTurnId ? { native_turn_id: ctx.nativeTurnId } : {}),
          data: {
            delta,
            ...(asString(params.itemId) ? { native_item_id: asString(params.itemId) } : {}),
          },
        });
        return;
      }

      case "item/plan/delta": {
        const ctx = this.resolveTurnContext(asString(params.turnId), asString(params.threadId));
        const itemId = asString(params.itemId);
        const delta = typeof params.delta === "string" ? params.delta : "";
        if (!ctx || ctx.settled || !itemId) return;
        const markdown = `${ctx.planMarkdownByItem.get(itemId) ?? ""}${delta}`;
        ctx.planMarkdownByItem.set(itemId, markdown);
        this.emit({
          kind: "item.upsert",
          thread_id: ctx.threadId,
          run_id: ctx.runId,
          native_thread_id: ctx.nativeThreadId,
          ...(ctx.nativeTurnId ? { native_turn_id: ctx.nativeTurnId } : {}),
          data: {
            native_item_id: itemId,
            kind: "plan" satisfies AgentTurnItemKind,
            status: "running" satisfies AgentTurnItemStatus,
            title: "Plan",
            payload: { markdown },
          },
        });
        return;
      }

      case "turn/plan/updated": {
        const ctx = this.resolveTurnContext(asString(params.turnId), asString(params.threadId));
        if (!ctx || ctx.settled) return;
        const stepsRaw = Array.isArray(params.plan) ? params.plan : [];
        const steps = stepsRaw.map((step, index) => {
          const s = isRecord(step) ? step : {};
          return {
            id: `step-${index + 1}`,
            text: asString(s.step) ?? `Step ${index + 1}`,
            status: mapCodexItemStatus(s.status),
          };
        });
        this.emit({
          kind: "item.upsert",
          thread_id: ctx.threadId,
          run_id: ctx.runId,
          native_thread_id: ctx.nativeThreadId,
          ...(ctx.nativeTurnId ? { native_turn_id: ctx.nativeTurnId } : {}),
          data: {
            native_item_id: `turn-plan:${ctx.nativeTurnId ?? ctx.runId}`,
            kind: "plan" satisfies AgentTurnItemKind,
            status: "running" satisfies AgentTurnItemStatus,
            title: asString(params.explanation) ?? "Plan",
            payload: {
              ...(asString(params.explanation)
                ? { explanation: asString(params.explanation) }
                : {}),
              steps,
            },
          },
        });
        return;
      }

      case "item/started":
      case "item/completed": {
        const ctx = this.resolveTurnContext(asString(params.turnId), asString(params.threadId));
        const item = isRecord(params.item) ? params.item : undefined;
        if (!ctx || ctx.settled || !item) return;
        this.handleCodexItemEvent(ctx, item, method === "item/completed");
        return;
      }

      case "thread/tokenUsage/updated": {
        const ctx = this.resolveTurnContext(asString(params.turnId), asString(params.threadId));
        const tokenUsage = isRecord(params.tokenUsage) ? params.tokenUsage : undefined;
        const last = tokenUsage && isRecord(tokenUsage.last) ? tokenUsage.last : tokenUsage;
        if (!ctx || ctx.settled || !last) return;
        const inputTokens = typeof last.inputTokens === "number" ? last.inputTokens : 0;
        const outputTokens = typeof last.outputTokens === "number" ? last.outputTokens : 0;
        const cachedInputTokens =
          typeof last.cachedInputTokens === "number" ? last.cachedInputTokens : undefined;
        const reasoningTokens =
          typeof last.reasoningOutputTokens === "number" ? last.reasoningOutputTokens : undefined;
        const totalTokens =
          typeof last.totalTokens === "number" ? last.totalTokens : inputTokens + outputTokens;

        ctx.latestUsage = {
          input_tokens: Math.max(0, inputTokens),
          output_tokens: Math.max(0, outputTokens),
          ...(cachedInputTokens !== undefined
            ? { cached_input_tokens: Math.max(0, cachedInputTokens) }
            : {}),
          ...(reasoningTokens !== undefined
            ? { reasoning_tokens: Math.max(0, reasoningTokens) }
            : {}),
          total_tokens: Math.max(0, totalTokens),
        };
        return;
      }

      case "turn/completed": {
        const turnObj = isRecord(params.turn) ? params.turn : {};
        const nativeTurnId = asString(turnObj.id) ?? asString(params.turnId);
        const nativeThreadId = asString(params.threadId);
        const ctx = this.resolveTurnContext(nativeTurnId, nativeThreadId);
        if (!ctx || ctx.settled) return;

        const rawStatus = asString(turnObj.status) ?? "completed";
        // Only treat a "completed" notification as interrupted if turn/interrupt RPC actually succeeded!
        const effectiveStatus =
          rawStatus === "completed" && ctx.interruptConfirmed ? "interrupted" : rawStatus;

        const base = {
          thread_id: ctx.threadId,
          run_id: ctx.runId,
          native_thread_id: ctx.nativeThreadId,
          ...(ctx.nativeTurnId ? { native_turn_id: ctx.nativeTurnId } : {}),
        };

        if (effectiveStatus === "interrupted") {
          this.finalizeTurn(ctx, {
            ...base,
            kind: "run.interrupted",
            data: {
              ...(ctx.latestUsage ? { usage: ctx.latestUsage } : {}),
            },
          });
          return;
        }

        if (effectiveStatus === "failed") {
          const errObj = isRecord(turnObj.error) ? turnObj.error : {};
          this.finalizeTurn(ctx, {
            ...base,
            kind: "run.failed",
            data: {
              error_code: asString(errObj.code) ?? "codex_turn_failed",
              error_message: redactSecrets(asString(errObj.message) ?? "Codex turn failed"),
              ...(ctx.latestUsage ? { usage: ctx.latestUsage } : {}),
            },
          });
          return;
        }

        this.finalizeTurn(ctx, {
          ...base,
          kind: "run.completed",
          data: {
            ...(ctx.latestUsage ? { usage: ctx.latestUsage } : {}),
          },
        });
        return;
      }

      default:
        return;
    }
  }

  private handleCodexItemEvent(
    ctx: ActiveTurnContext,
    item: Record<string, unknown>,
    isCompleted: boolean,
  ): void {
    const itemId = asString(item.id);
    const itemType = asString(item.type);
    if (!itemId || !itemType) return;

    const base = {
      thread_id: ctx.threadId,
      run_id: ctx.runId,
      native_thread_id: ctx.nativeThreadId,
      ...(ctx.nativeTurnId ? { native_turn_id: ctx.nativeTurnId } : {}),
    };

    switch (itemType) {
      case "reasoning": {
        if (!isCompleted) return;
        const summaryParts = Array.isArray(item.summary)
          ? item.summary.filter((s): s is string => typeof s === "string")
          : [];
        const contentParts = Array.isArray(item.content)
          ? item.content.filter((s): s is string => typeof s === "string")
          : [];
        const summaryText = summaryParts.join("\n").trim();
        const fullText = [...summaryParts, ...contentParts].join("\n").trim();

        this.emit({
          ...base,
          kind: "reasoning.done",
          data: {
            native_item_id: itemId,
            summary: summaryText || fullText,
          },
        });
        this.emit({
          ...base,
          kind: "item.upsert",
          data: {
            native_item_id: itemId,
            kind: "reasoning" satisfies AgentTurnItemKind,
            status: "completed" satisfies AgentTurnItemStatus,
            title: "Reasoning",
            payload: { summary: summaryText, text: fullText },
          },
        });
        return;
      }

      case "agentMessage": {
        if (!isCompleted) return;
        const text = typeof item.text === "string" ? item.text : "";
        this.emit({
          ...base,
          kind: "item.upsert",
          data: {
            native_item_id: itemId,
            kind: "text" satisfies AgentTurnItemKind,
            status: "completed" satisfies AgentTurnItemStatus,
            title: "Assistant response",
            payload: { text },
          },
        });
        return;
      }

      case "commandExecution": {
        const command = asString(item.command) ?? "";
        const status = mapCodexItemStatus(item.status ?? (isCompleted ? "completed" : "inProgress"));
        this.emit({
          ...base,
          kind: "item.upsert",
          data: {
            native_item_id: itemId,
            kind: "command" satisfies AgentTurnItemKind,
            status,
            title: command.slice(0, 512) || "Command",
            payload: {
              command,
              ...(typeof item.exitCode === "number" ? { exit_code: item.exitCode } : {}),
              ...(typeof item.aggregatedOutput === "string"
                ? { output: item.aggregatedOutput }
                : {}),
              ...(asString(item.cwd) ? { cwd: asString(item.cwd) } : {}),
            },
          },
        });
        return;
      }

      case "fileChange": {
        const status = mapCodexItemStatus(item.status ?? (isCompleted ? "completed" : "inProgress"));
        const changes = Array.isArray(item.changes) ? item.changes : [];
        const firstPath = isRecord(changes[0]) ? asString(changes[0].path) : undefined;
        this.emit({
          ...base,
          kind: "item.upsert",
          data: {
            native_item_id: itemId,
            kind: "file_change" satisfies AgentTurnItemKind,
            status,
            title: firstPath ? `Edit ${firstPath}` : "File change",
            payload: { changes },
          },
        });
        return;
      }

      case "mcpToolCall":
      case "dynamicToolCall":
      case "webSearch": {
        const status = mapCodexItemStatus(item.status ?? (isCompleted ? "completed" : "inProgress"));
        const toolName =
          itemType === "mcpToolCall"
            ? [asString(item.server), asString(item.tool)].filter(Boolean).join(".")
            : itemType === "webSearch"
              ? "web_search"
              : [asString(item.namespace), asString(item.tool)].filter(Boolean).join(".");
        this.emit({
          ...base,
          kind: "item.upsert",
          data: {
            native_item_id: itemId,
            kind: "tool_call" satisfies AgentTurnItemKind,
            status,
            title: toolName || itemType,
            payload: {
              tool_name: toolName || itemType,
              ...(item.arguments !== undefined ? { arguments: item.arguments } : {}),
              ...(item.result !== undefined ? { result: item.result } : {}),
              ...(item.error !== undefined ? { error: item.error } : {}),
              ...(asString(item.query) ? { query: asString(item.query) } : {}),
            },
          },
        });
        return;
      }

      case "plan": {
        const markdown =
          typeof item.text === "string"
            ? item.text
            : (ctx.planMarkdownByItem.get(itemId) ?? "");
        this.emit({
          ...base,
          kind: "item.upsert",
          data: {
            native_item_id: itemId,
            kind: "plan" satisfies AgentTurnItemKind,
            status: isCompleted ? "completed" : "running",
            title: "Plan",
            payload: { markdown },
          },
        });
        return;
      }

      default:
        return;
    }
  }

  private async handleServerRequest(
    method: string,
    rawParams: unknown,
    rpcRequestId: JsonRpcId,
  ): Promise<unknown> {
    const params = isRecord(rawParams) ? rawParams : {};

    switch (method) {
      case "execCommandApproval": {
        const conversationId = asString(params.conversationId);
        const ctx = this.resolveTurnContext(undefined, conversationId);
        if (!ctx) {
          throw new Error(
            `No active Codex turn for execCommandApproval (${conversationId ?? "unknown"})`,
          );
        }
        const nativeRequestId =
          asString(params.approvalId) ?? asString(params.callId) ?? `exec_${String(rpcRequestId)}`;
        const commandArr = Array.isArray(params.command)
          ? params.command.map((c) => String(c))
          : [];
        const response = await this.openRuntimeRequest(ctx, {
          nativeRequestId,
          rpcRequestId,
          kind: "approval",
          payload: {
            approval_type: "command",
            command: commandArr.join(" "),
            command_argv: commandArr,
            ...(asString(params.reason) ? { reason: asString(params.reason) } : {}),
            ...(asString(params.cwd) ? { cwd: asString(params.cwd) } : {}),
          },
        });
        return { decision: toLegacyReviewDecision(extractApprovalDecision(response)) };
      }

      case "applyPatchApproval": {
        const conversationId = asString(params.conversationId);
        const ctx = this.resolveTurnContext(undefined, conversationId);
        if (!ctx) {
          throw new Error(
            `No active Codex turn for applyPatchApproval (${conversationId ?? "unknown"})`,
          );
        }
        const nativeRequestId = asString(params.callId) ?? `patch_${String(rpcRequestId)}`;
        const response = await this.openRuntimeRequest(ctx, {
          nativeRequestId,
          rpcRequestId,
          kind: "approval",
          payload: {
            approval_type: "file_change",
            ...(asString(params.reason) ? { reason: asString(params.reason) } : {}),
            ...(asString(params.grantRoot) ? { grant_root: asString(params.grantRoot) } : {}),
            ...(isRecord(params.fileChanges) ? { file_changes: params.fileChanges } : {}),
          },
        });
        return { decision: toLegacyReviewDecision(extractApprovalDecision(response)) };
      }

      case "item/commandExecution/requestApproval": {
        const ctx = this.resolveTurnContext(asString(params.turnId), asString(params.threadId));
        if (!ctx) {
          throw new Error(`No active Codex turn for commandExecution approval`);
        }
        const nativeRequestId =
          asString(params.approvalId) ??
          asString(params.itemId) ??
          `cmd_approval_${String(rpcRequestId)}`;
        const response = await this.openRuntimeRequest(ctx, {
          nativeRequestId,
          rpcRequestId,
          kind: "approval",
          payload: {
            approval_type: "command",
            ...(asString(params.command) ? { command: asString(params.command) } : {}),
            ...(asString(params.reason) ? { reason: asString(params.reason) } : {}),
            ...(asString(params.cwd) ? { cwd: asString(params.cwd) } : {}),
          },
        });
        return { decision: extractApprovalDecision(response) };
      }

      case "item/fileChange/requestApproval": {
        const ctx = this.resolveTurnContext(asString(params.turnId), asString(params.threadId));
        if (!ctx) {
          throw new Error(`No active Codex turn for fileChange approval`);
        }
        const nativeRequestId = asString(params.itemId) ?? `file_approval_${String(rpcRequestId)}`;
        const response = await this.openRuntimeRequest(ctx, {
          nativeRequestId,
          rpcRequestId,
          kind: "approval",
          payload: {
            approval_type: "file_change",
            ...(asString(params.reason) ? { reason: asString(params.reason) } : {}),
            ...(asString(params.grantRoot) ? { grant_root: asString(params.grantRoot) } : {}),
          },
        });
        return { decision: extractApprovalDecision(response) };
      }

      case "item/permissions/requestApproval": {
        const ctx = this.resolveTurnContext(asString(params.turnId), asString(params.threadId));
        if (!ctx) {
          throw new Error(`No active Codex turn for permissions approval`);
        }
        const nativeRequestId = asString(params.itemId) ?? `perm_approval_${String(rpcRequestId)}`;
        const requestedPermissions = isRecord(params.permissions) ? params.permissions : {};
        const response = await this.openRuntimeRequest(ctx, {
          nativeRequestId,
          rpcRequestId,
          kind: "approval",
          payload: {
            approval_type: "permissions",
            permissions: requestedPermissions,
            ...(asString(params.reason) ? { reason: asString(params.reason) } : {}),
          },
        });
        const decision = extractApprovalDecision(response);
        if (decision !== "accept" && decision !== "acceptForSession") {
          return { permissions: {}, scope: "turn" };
        }
        return {
          permissions: requestedPermissions,
          scope: decision === "acceptForSession" ? "session" : "turn",
        };
      }

      case "item/tool/requestUserInput": {
        const ctx = this.resolveTurnContext(asString(params.turnId), asString(params.threadId));
        if (!ctx) {
          throw new Error(`No active Codex turn for requestUserInput`);
        }
        const nativeRequestId = asString(params.itemId) ?? `input_${String(rpcRequestId)}`;
        const questions = Array.isArray(params.questions) ? params.questions : [];
        const questionIds = questions
          .map((q) => (isRecord(q) ? asString(q.id) : undefined))
          .filter((id): id is string => id !== undefined);

        const response = await this.openRuntimeRequest(ctx, {
          nativeRequestId,
          rpcRequestId,
          kind: "user_input",
          payload: { questions },
        });
        return {
          answers: mapUserInputAnswers(response.response, questionIds),
        };
      }

      default:
        throw new JsonRpcError(-32601, `Unsupported Codex server request method: ${method}`);
    }
  }

  private openRuntimeRequest(
    ctx: ActiveTurnContext,
    input: {
      readonly nativeRequestId: string;
      readonly rpcRequestId: JsonRpcId;
      readonly kind: "approval" | "user_input";
      readonly payload: Record<string, unknown>;
    },
  ): Promise<RespondRequestParams> {
    if (input.kind === "approval" && ctx.autoApproveRemaining) {
      return Promise.resolve({
        requestId: input.nativeRequestId,
        runId: ctx.runId,
        threadId: ctx.threadId,
        nativeRequestId: input.nativeRequestId,
        status: "approved",
        response: { decision: "acceptForSession" },
      });
    }
    let effectiveRequestId = input.nativeRequestId;
    let key = pendingRequestKey(ctx.runId, effectiveRequestId);
    if (this.pendingRequests.has(key)) {
      effectiveRequestId = `${input.nativeRequestId}:${String(input.rpcRequestId)}`;
      key = pendingRequestKey(ctx.runId, effectiveRequestId);
    }

    return new Promise<RespondRequestParams>((resolve, reject) => {
      this.pendingRequests.set(key, {
        key,
        runId: ctx.runId,
        threadId: ctx.threadId,
        nativeRequestId: effectiveRequestId,
        rpcRequestId: input.rpcRequestId,
        kind: input.kind,
        resolve,
        reject,
      });

      this.emit({
        kind: "request.opened",
        thread_id: ctx.threadId,
        run_id: ctx.runId,
        native_thread_id: ctx.nativeThreadId,
        ...(ctx.nativeTurnId ? { native_turn_id: ctx.nativeTurnId } : {}),
        data: {
          native_request_id: effectiveRequestId,
          kind: input.kind,
          payload: input.payload,
        },
      });
    });
  }

  private finalizeTurn(ctx: ActiveTurnContext, terminalEvent: RunnerEventPayload): void {
    if (ctx.settled) {
      return;
    }
    ctx.settled = true;

    this.activeTurnsByRunId.delete(ctx.runId);
    if (ctx.nativeTurnId) {
      this.activeTurnsByNativeTurnId.delete(ctx.nativeTurnId);
    }
    if (ctx.nativeThreadId && this.pendingTurnByNativeThread.get(ctx.nativeThreadId) === ctx) {
      this.pendingTurnByNativeThread.delete(ctx.nativeThreadId);
    }
    for (const [key, pending] of [...this.pendingRequests.entries()]) {
      if (pending.runId === ctx.runId) {
        this.pendingRequests.delete(key);
        pending.reject(
          new Error(`Turn ${ctx.runId} ended before request ${pending.nativeRequestId} was resolved`),
        );
      }
    }

    this.emit(terminalEvent);
    if (this.pendingAuthRefresh && this.activeTurnsByRunId.size === 0) {
      void this.recycleAppServerForAuth();
    }
  }

  private emit(event: RunnerEventPayload): void {
    this.listener?.(event);
  }
}
