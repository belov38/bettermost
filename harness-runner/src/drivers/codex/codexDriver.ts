import { execFile } from "node:child_process";
import * as fs from "node:fs/promises";
import { promisify } from "node:util";

import type {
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
import type { ProcessLedger, TrackedProcessHandle } from "../../core/processLedger.js";
import type {
  AgentProviderModel,
  AgentRuntimeMode,
  AgentTokenUsage,
  AgentTurnItemKind,
  AgentTurnItemStatus,
  ContextHandoff,
  RunnerEventPayload,
} from "../../protocol/types.js";
import { buildCodexChildEnv, parseLaunchArgs } from "./env.js";
import { JsonRpcClient, JsonRpcError, redactSecrets } from "./jsonRpcClient.js";

const execFileAsync = promisify(execFile);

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
  /** Optional prefix args before `app-server` / `exec` / `--version` (useful for tests). */
  readonly launchArgsPrefix?: ReadonlyArray<string>;
  readonly launchArgs?: string;
  readonly codexHome?: string;
  readonly workspaceRoot: string;
  readonly processLedger: ProcessLedger;
  readonly runnerVersion?: string;
  readonly baseEnv?: NodeJS.ProcessEnv;
  readonly extraAllowedEnv?: ReadonlyArray<string>;
  readonly log?: (
    level: "debug" | "info" | "warn" | "error",
    message: string,
    meta?: Record<string, unknown>,
  ) => void;
}

interface ActiveTurnContext {
  readonly runId: string;
  readonly threadId: string;
  readonly nativeThreadId: string;
  nativeTurnId?: string;
  startedEmitted: boolean;
  interruptRequested: boolean;
  latestUsage?: AgentTokenUsage;
  readonly planMarkdownByItem: Map<string, string>;
}

type ApprovalDecision = "accept" | "acceptForSession" | "decline" | "cancel";

interface PendingServerRequest {
  readonly runId: string;
  readonly nativeRequestId: string;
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
  const lines: string[] = [
    `<context_handoff reason="${handoff.reason}">`,
  ];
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
    // Support Agents 2.x `{ selected: string[], custom?: string }`
    const selected = Array.isArray(value.selected) ? value.selected.map((v) => String(v)) : [];
    const custom = typeof value.custom === "string" && value.custom.trim() ? [value.custom.trim()] : [];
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
  private readonly baseEnv?: NodeJS.ProcessEnv;
  private readonly extraAllowedEnv?: ReadonlyArray<string>;
  private readonly log?: CodexDriverOptions["log"];

  private listener: DriverEventListener | undefined;
  private processHandle: TrackedProcessHandle | undefined;
  private rpc: JsonRpcClient | undefined;
  private initializeResult: Record<string, unknown> | undefined;
  private sessionPromise: Promise<void> | undefined;

  private readonly activeTurnsByRunId = new Map<string, ActiveTurnContext>();
  private readonly activeTurnsByNativeTurnId = new Map<string, ActiveTurnContext>();
  private readonly pendingTurnByNativeThread = new Map<string, ActiveTurnContext>();
  private readonly pendingRequests = new Map<string, PendingServerRequest>();

  constructor(options: CodexDriverOptions) {
    this.binaryPath = options.binaryPath || "codex";
    this.launchArgsPrefix = options.launchArgsPrefix ?? [];
    this.launchArgs = parseLaunchArgs(options.launchArgs);
    this.codexHome = options.codexHome;
    this.workspaceRoot = options.workspaceRoot;
    this.processLedger = options.processLedger;
    this.runnerVersion = options.runnerVersion ?? "0.1.0";
    this.baseEnv = options.baseEnv;
    this.extraAllowedEnv = options.extraAllowedEnv;
    this.log = options.log;
  }

  setEventListener(listener: DriverEventListener): void {
    this.listener = listener;
  }

  async ensureSession(): Promise<void> {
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

    try {
      const accountRes = (await rpc.request("account/read", {}, 10_000)) as Record<string, unknown>;
      const account = accountRes?.account;
      const requiresAuth = Boolean(accountRes?.requiresOpenaiAuth);

      if (!account && requiresAuth) {
        return {
          driverKind: "codex",
          instanceKey: "default",
          displayName: "Codex",
          enabled: true,
          status: "ready",
          ...(version ? { version } : {}),
          authStatus: "unauthenticated",
          capabilities: this.capabilities,
          models: [],
          updatedAt: Date.now(),
        };
      }

      const models = await this.listAllModels(rpc);
      return {
        driverKind: "codex",
        instanceKey: "default",
        displayName: "Codex",
        enabled: true,
        status: "ready",
        ...(version ? { version } : {}),
        authStatus: account ? "authenticated" : "unknown",
        capabilities: this.capabilities,
        models,
        updatedAt: Date.now(),
      };
    } catch (err) {
      this.log?.("warn", "Codex probe RPC failed", {
        error: redactSecrets(err instanceof Error ? err.message : String(err)),
      });
      return {
        driverKind: "codex",
        instanceKey: "default",
        displayName: "Codex",
        enabled: true,
        status: "error",
        ...(version ? { version } : {}),
        authStatus: "error",
        capabilities: this.capabilities,
        models: [],
        updatedAt: Date.now(),
      };
    }
  }

  async startTurn(
    params: StartTurnParams,
  ): Promise<{ readonly nativeThreadId?: string; readonly nativeTurnId?: string }> {
    await this.ensureSession();
    const rpc = this.rpc!;

    let nativeThreadId: string | undefined;
    let createdFreshThread = false;

    if (params.nativeThreadId) {
      try {
        nativeThreadId = await this.resumeThread(rpc, params.nativeThreadId, params.cwd, params.model);
      } catch (err) {
        this.log?.("info", "Codex thread/resume failed; starting fresh thread", {
          threadId: params.threadId,
          nativeThreadId: params.nativeThreadId,
          error: redactSecrets(err instanceof Error ? err.message : String(err)),
        });
      }
    }

    if (!nativeThreadId) {
      const startRes = (await rpc.request("thread/start", {
        cwd: params.cwd,
        ...(params.model ? { model: params.model } : {}),
      })) as { thread?: { id?: string } };
      nativeThreadId = startRes?.thread?.id;
      if (!nativeThreadId) {
        throw new Error("Codex thread/start response did not include thread.id");
      }
      createdFreshThread = true;
    }

    let effectivePrompt = params.prompt;
    if (createdFreshThread && params.handoff) {
      const injected = await this.tryInjectHandoff(rpc, nativeThreadId, params.handoff);
      if (!injected) {
        effectivePrompt = formatHandoffPromptPrefix(params.handoff, params.prompt);
      }
    }

    const policy = mapRuntimeMode(params.runtimeMode);
    const turnParams: Record<string, unknown> = {
      threadId: nativeThreadId,
      input: [{ type: "text", text: effectivePrompt }],
      cwd: params.cwd,
      ...(params.model ? { model: params.model } : {}),
      summary: "detailed",
      approvalPolicy: policy.approvalPolicy,
      approvalsReviewer: policy.approvalsReviewer,
      sandboxPolicy: policy.sandboxPolicy,
    };

    if (params.interactionMode === "plan") {
      turnParams.collaborationMode = {
        mode: "plan",
        settings: {
          ...(params.model ? { model: params.model } : {}),
          reasoning_effort: "medium",
        },
      };
    }

    const turnCtx: ActiveTurnContext = {
      runId: params.runId,
      threadId: params.threadId,
      nativeThreadId,
      startedEmitted: false,
      interruptRequested: false,
      planMarkdownByItem: new Map(),
    };
    this.activeTurnsByRunId.set(params.runId, turnCtx);
    this.pendingTurnByNativeThread.set(nativeThreadId, turnCtx);

    try {
      const turnRes = (await rpc.request("turn/start", turnParams)) as {
        turn?: { id?: string };
      };
      const nativeTurnId = turnRes?.turn?.id;
      if (nativeTurnId) {
        turnCtx.nativeTurnId = nativeTurnId;
        this.activeTurnsByNativeTurnId.set(nativeTurnId, turnCtx);
      }
      if (this.pendingTurnByNativeThread.get(nativeThreadId) === turnCtx && nativeTurnId) {
        this.pendingTurnByNativeThread.delete(nativeThreadId);
      }
      return {
        nativeThreadId,
        ...(nativeTurnId ? { nativeTurnId } : {}),
      };
    } catch (err) {
      this.activeTurnsByRunId.delete(params.runId);
      if (this.pendingTurnByNativeThread.get(nativeThreadId) === turnCtx) {
        this.pendingTurnByNativeThread.delete(nativeThreadId);
      }
      throw err;
    }
  }

  async steerTurn(params: SteerTurnParams): Promise<void> {
    const rpc = this.rpc;
    const ctx = this.activeTurnsByRunId.get(params.runId);
    if (!rpc || rpc.isTerminated() || !ctx || !ctx.nativeTurnId) {
      throw new Error(`Codex turn for run "${params.runId}" is not active`);
    }
    await rpc.request("turn/steer", {
      threadId: ctx.nativeThreadId,
      expectedTurnId: ctx.nativeTurnId,
      input: [{ type: "text", text: params.message }],
    });
  }

  async interruptTurn(params: InterruptTurnParams): Promise<void> {
    const rpc = this.rpc;
    const ctx = this.activeTurnsByRunId.get(params.runId);
    if (!rpc || rpc.isTerminated() || !ctx) {
      return;
    }
    ctx.interruptRequested = true;
    await rpc.request("turn/interrupt", {
      threadId: ctx.nativeThreadId,
      ...(ctx.nativeTurnId ? { turnId: ctx.nativeTurnId } : {}),
    });
  }

  async respondRequest(params: RespondRequestParams): Promise<void> {
    const pending = this.pendingRequests.get(params.nativeRequestId);
    if (!pending) {
      this.log?.("warn", "No pending Codex server request found for respondRequest", {
        nativeRequestId: params.nativeRequestId,
        runId: params.runId,
      });
      return;
    }
    this.pendingRequests.delete(params.nativeRequestId);
    pending.resolve(params);
  }

  async unloadThread(params: UnloadThreadParams): Promise<void> {
    if (!this.rpc || this.rpc.isTerminated() || !params.nativeThreadId) {
      return;
    }
    try {
      await this.rpc.request("thread/unsubscribe", { threadId: params.nativeThreadId });
    } catch (err) {
      // notLoaded / notSubscribed are harmless
      this.log?.("debug", "Codex thread/unsubscribe ignored error", {
        nativeThreadId: params.nativeThreadId,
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

    const args = [
      ...this.launchArgsPrefix,
      "exec",
      "--skip-git-repo-check",
      ...(params.model ? ["--model", params.model] : []),
      promptText,
    ];

    try {
      const { stdout } = await execFileAsync(this.binaryPath, args, {
        cwd: this.workspaceRoot,
        env: childEnv,
        timeout: 10_000,
        maxBuffer: 64 * 1024,
      });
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
    } catch (err) {
      this.log?.("debug", "Codex exec title generation fell back to deterministic title", {
        error: redactSecrets(err instanceof Error ? err.message : String(err)),
      });
    }

    return fallbackTitleFromPrompt(params.promptExcerpt);
  }

  async shutdown(): Promise<void> {
    // Reject any awaiting server-request handlers cleanly
    for (const pending of this.pendingRequests.values()) {
      pending.reject(new Error("Codex driver shutting down"));
    }
    this.pendingRequests.clear();
    this.activeTurnsByRunId.clear();
    this.activeTurnsByNativeTurnId.clear();
    this.pendingTurnByNativeThread.clear();

    const handle = this.processHandle;
    this.processHandle = undefined;
    this.rpc = undefined;
    this.initializeResult = undefined;

    if (handle) {
      await handle.stop();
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
      onRequest: (method, params) => this.handleServerRequest(method, params),
      onExit: (err) => this.handleAppServerExit(rpc, err),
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
        15_000,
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

  private handleAppServerExit(exitedRpc: JsonRpcClient, error: Error): void {
    if (this.rpc !== exitedRpc) {
      return;
    }
    this.rpc = undefined;
    this.processHandle = undefined;
    this.initializeResult = undefined;

    for (const pending of this.pendingRequests.values()) {
      pending.reject(error);
    }
    this.pendingRequests.clear();

    const orphanedTurns = [...this.activeTurnsByRunId.values()];
    this.activeTurnsByRunId.clear();
    this.activeTurnsByNativeTurnId.clear();
    this.pendingTurnByNativeThread.clear();

    for (const ctx of orphanedTurns) {
      this.emit({
        kind: "run.failed",
        thread_id: ctx.threadId,
        run_id: ctx.runId,
        native_thread_id: ctx.nativeThreadId,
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

  private async listAllModels(rpc: JsonRpcClient): Promise<AgentProviderModel[]> {
    const models: AgentProviderModel[] = [];
    let cursor: string | null | undefined;
    const seenCursors = new Set<string>();

    do {
      const res = (await rpc.request("model/list", cursor ? { cursor } : {}, 10_000)) as {
        data?: Array<Record<string, unknown>>;
        nextCursor?: string | null;
      };
      for (const item of res?.data ?? []) {
        const id = asString(item.model) ?? asString(item.id);
        if (!id) continue;
        const displayName = asString(item.displayName) ?? id;
        const contextWindow =
          typeof item.contextWindow === "number" ? item.contextWindow : undefined;
        const supportedEfforts = Array.isArray(item.supportedReasoningEfforts)
          ? item.supportedReasoningEfforts
          : [];
        const supportsReasoning = supportedEfforts.length > 0;
        const isDefault = Boolean(item.isDefault);
        models.push({
          id,
          display_name: displayName,
          ...(contextWindow !== undefined ? { context_window: contextWindow } : {}),
          ...(supportsReasoning ? { supports_reasoning: true } : {}),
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

  private async resumeThread(
    rpc: JsonRpcClient,
    nativeThreadId: string,
    cwd: string,
    model?: string,
  ): Promise<string> {
    const resumeParams = {
      threadId: nativeThreadId,
      excludeTurns: true,
      cwd,
      ...(model ? { model } : {}),
    };
    try {
      const res = (await rpc.request("thread/resume", resumeParams)) as {
        thread?: { id?: string };
      };
      return res?.thread?.id ?? nativeThreadId;
    } catch (err) {
      if (
        err instanceof JsonRpcError &&
        /\bsession \S+ is archived\b|\bcodex unarchive\b/i.test(err.message)
      ) {
        await rpc.request("thread/unarchive", { threadId: nativeThreadId });
        const res = (await rpc.request("thread/resume", resumeParams)) as {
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
      await rpc.request("thread/inject_items", {
        threadId: nativeThreadId,
        items: buildHandoffItems(handoff),
      });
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
      if (direct) return direct;
    }
    if (nativeThreadId) {
      const pending = this.pendingTurnByNativeThread.get(nativeThreadId);
      if (pending) {
        if (nativeTurnId && !pending.nativeTurnId) {
          pending.nativeTurnId = nativeTurnId;
          this.activeTurnsByNativeTurnId.set(nativeTurnId, pending);
          this.pendingTurnByNativeThread.delete(nativeThreadId);
        }
        return pending;
      }
      for (const ctx of this.activeTurnsByRunId.values()) {
        if (ctx.nativeThreadId === nativeThreadId) {
          return ctx;
        }
      }
    }
    return undefined;
  }

  private handleNotification(method: string, rawParams: unknown): void {
    const params = isRecord(rawParams) ? rawParams : {};

    switch (method) {
      case "turn/started": {
        const turnObj = isRecord(params.turn) ? params.turn : {};
        const nativeTurnId = asString(turnObj.id) ?? asString(params.turnId);
        const nativeThreadId = asString(params.threadId);
        const ctx = this.resolveTurnContext(nativeTurnId, nativeThreadId);
        if (!ctx) return;
        if (nativeTurnId) {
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
        return;
      }

      case "item/agentMessage/delta": {
        const ctx = this.resolveTurnContext(asString(params.turnId), asString(params.threadId));
        const delta = typeof params.delta === "string" ? params.delta : "";
        if (!ctx || delta.length === 0) return;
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
        if (!ctx || delta.length === 0) return;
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
        if (!ctx || !itemId) return;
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
        if (!ctx) return;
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
              ...(asString(params.explanation) ? { explanation: asString(params.explanation) } : {}),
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
        if (!ctx || !item) return;
        this.handleCodexItemEvent(ctx, item, method === "item/completed");
        return;
      }

      case "thread/tokenUsage/updated": {
        const ctx = this.resolveTurnContext(asString(params.turnId), asString(params.threadId));
        const tokenUsage = isRecord(params.tokenUsage) ? params.tokenUsage : undefined;
        const last = tokenUsage && isRecord(tokenUsage.last) ? tokenUsage.last : tokenUsage;
        if (!ctx || !last) return;
        const inputTokens = typeof last.inputTokens === "number" ? last.inputTokens : 0;
        const outputTokens = typeof last.outputTokens === "number" ? last.outputTokens : 0;
        const cachedInputTokens =
          typeof last.cachedInputTokens === "number" ? last.cachedInputTokens : undefined;
        const reasoningTokens =
          typeof last.reasoningOutputTokens === "number" ? last.reasoningOutputTokens : undefined;
        const totalTokens =
          typeof last.totalTokens === "number"
            ? last.totalTokens
            : inputTokens + outputTokens;

        ctx.latestUsage = {
          input_tokens: Math.max(0, inputTokens),
          output_tokens: Math.max(0, outputTokens),
          ...(cachedInputTokens !== undefined ? { cached_input_tokens: Math.max(0, cachedInputTokens) } : {}),
          ...(reasoningTokens !== undefined ? { reasoning_tokens: Math.max(0, reasoningTokens) } : {}),
          total_tokens: Math.max(0, totalTokens),
        };
        return;
      }

      case "turn/completed": {
        const turnObj = isRecord(params.turn) ? params.turn : {};
        const nativeTurnId = asString(turnObj.id) ?? asString(params.turnId);
        const nativeThreadId = asString(params.threadId);
        const ctx = this.resolveTurnContext(nativeTurnId, nativeThreadId);
        if (!ctx) return;

        this.cleanupTurn(ctx);

        const rawStatus = asString(turnObj.status) ?? "completed";
        const effectiveStatus =
          rawStatus === "completed" && ctx.interruptRequested ? "interrupted" : rawStatus;

        const base = {
          thread_id: ctx.threadId,
          run_id: ctx.runId,
          native_thread_id: ctx.nativeThreadId,
          ...(ctx.nativeTurnId ? { native_turn_id: ctx.nativeTurnId } : {}),
        };

        if (effectiveStatus === "interrupted") {
          this.emit({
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
          this.emit({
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

        this.emit({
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

  private async handleServerRequest(method: string, rawParams: unknown): Promise<unknown> {
    const params = isRecord(rawParams) ? rawParams : {};

    switch (method) {
      case "execCommandApproval": {
        const conversationId = asString(params.conversationId);
        const ctx = this.resolveTurnContext(undefined, conversationId);
        if (!ctx) {
          throw new Error(`No active Codex turn for execCommandApproval (${conversationId ?? "unknown"})`);
        }
        const nativeRequestId = asString(params.approvalId) ?? asString(params.callId) ?? `exec_${Date.now()}`;
        const commandArr = Array.isArray(params.command)
          ? params.command.map((c) => String(c))
          : [];
        const response = await this.openRuntimeRequest(ctx, {
          nativeRequestId,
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
          throw new Error(`No active Codex turn for applyPatchApproval (${conversationId ?? "unknown"})`);
        }
        const nativeRequestId = asString(params.callId) ?? `patch_${Date.now()}`;
        const response = await this.openRuntimeRequest(ctx, {
          nativeRequestId,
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
          asString(params.approvalId) ?? asString(params.itemId) ?? `cmd_approval_${Date.now()}`;
        const response = await this.openRuntimeRequest(ctx, {
          nativeRequestId,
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
        const nativeRequestId = asString(params.itemId) ?? `file_approval_${Date.now()}`;
        const response = await this.openRuntimeRequest(ctx, {
          nativeRequestId,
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
        const nativeRequestId = asString(params.itemId) ?? `perm_approval_${Date.now()}`;
        const requestedPermissions = isRecord(params.permissions) ? params.permissions : {};
        const response = await this.openRuntimeRequest(ctx, {
          nativeRequestId,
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
        const nativeRequestId = asString(params.itemId) ?? `input_${Date.now()}`;
        const questions = Array.isArray(params.questions) ? params.questions : [];
        const questionIds = questions
          .map((q) => (isRecord(q) ? asString(q.id) : undefined))
          .filter((id): id is string => id !== undefined);

        const response = await this.openRuntimeRequest(ctx, {
          nativeRequestId,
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
      readonly kind: "approval" | "user_input";
      readonly payload: Record<string, unknown>;
    },
  ): Promise<RespondRequestParams> {
    return new Promise<RespondRequestParams>((resolve, reject) => {
      this.pendingRequests.set(input.nativeRequestId, {
        runId: ctx.runId,
        nativeRequestId: input.nativeRequestId,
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
          native_request_id: input.nativeRequestId,
          kind: input.kind,
          payload: input.payload,
        },
      });
    });
  }

  private cleanupTurn(ctx: ActiveTurnContext): void {
    this.activeTurnsByRunId.delete(ctx.runId);
    if (ctx.nativeTurnId) {
      this.activeTurnsByNativeTurnId.delete(ctx.nativeTurnId);
    }
    if (this.pendingTurnByNativeThread.get(ctx.nativeThreadId) === ctx) {
      this.pendingTurnByNativeThread.delete(ctx.nativeThreadId);
    }
    for (const [reqId, pending] of this.pendingRequests) {
      if (pending.runId === ctx.runId) {
        this.pendingRequests.delete(reqId);
        pending.reject(new Error(`Turn ${ctx.runId} ended before request ${reqId} was resolved`));
      }
    }
  }

  private emit(event: RunnerEventPayload): void {
    this.listener?.(event);
  }
}
