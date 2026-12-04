import { execFile } from "node:child_process";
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
import type { ProcessLedger } from "../../core/processLedger.js";
import { redactObject, redactSecrets } from "../../core/redact.js";
import type {
  AgentProviderAuthStatus,
  AgentProviderModel,
  AgentRuntimeMode,
  AgentTokenUsage,
  AgentTurnItemKind,
  AgentTurnItemStatus,
  ContextHandoff,
  RunnerEventPayload,
} from "../../protocol/types.js";
import {
  OpenCodeClient,
  OpenCodeSessionNotFoundError,
  type OpenCodePromptBody,
  type OpenCodeSseEvent,
  type OpenCodeSseSubscription,
} from "./client.js";
import { buildOpenCodeChildEnv } from "./env.js";
import { OpenCodeServerOwner } from "./serverOwner.js";

const execFileAsync = promisify(execFile);

const CLI_VERSION_TIMEOUT_MS = 5_000;

export const OPENCODE_DRIVER_CAPABILITIES: DriverCapabilities = {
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

export interface OpenCodeDriverOptions {
  readonly binaryPath?: string;
  readonly launchArgsPrefix?: ReadonlyArray<string>;
  readonly workspaceRoot: string;
  readonly processLedger: ProcessLedger;
  readonly serverUrl?: string;
  readonly opencodeHome?: string;
  readonly startTimeoutMs?: number;
  readonly baseEnv?: NodeJS.ProcessEnv;
  readonly extraAllowedEnv?: ReadonlyArray<string>;
  readonly log?: (
    level: "debug" | "info" | "warn" | "error",
    message: string,
    meta?: Record<string, unknown>,
  ) => void;
}

interface NormalizedOpenCodeQuestion {
  readonly id: string;
  readonly header: string;
  readonly question: string;
  readonly options: ReadonlyArray<{ readonly label: string; readonly description: string }>;
  readonly multiSelect: boolean;
  readonly multi_select: boolean;
}

interface PendingOpenCodeRequest {
  readonly key: string;
  readonly runId: string;
  readonly threadId: string;
  readonly nativeRequestId: string;
  readonly sessionId: string;
  readonly cwd: string;
  readonly kind: "approval" | "user_input";
  readonly questions?: ReadonlyArray<NormalizedOpenCodeQuestion>;
}

interface ActiveOpenCodeTurn {
  readonly runId: string;
  readonly threadId: string;
  readonly cwd: string;
  nativeThreadId?: string;
  settled: boolean;
  startedEmitted: boolean;
  interruptRequested: boolean;
  interruptReason?: string;
  recoveredFromLostSession: boolean;
  previousNativeThreadId?: string;
  latestUsage?: AgentTokenUsage;
  readonly messageRoles: Map<string, string>;
  readonly partTypes: Map<string, string>;
  readonly emittedPartText: Map<string, string>;
  readonly completedReasoningParts: Set<string>;
}

interface SseChannelState {
  readonly cwd: string;
  readonly abortController: AbortController;
  readonly subscription: OpenCodeSseSubscription;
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

function parseModelSlug(
  model?: string,
): { readonly providerID: string; readonly modelID: string } | undefined {
  const trimmed = model?.trim();
  if (!trimmed) return undefined;
  const idx = trimmed.indexOf("/");
  if (idx <= 0 || idx === trimmed.length - 1) return undefined;
  return {
    providerID: trimmed.slice(0, idx),
    modelID: trimmed.slice(idx + 1),
  };
}

function buildPermissionRules(runtimeMode: AgentRuntimeMode): Array<Record<string, unknown>> {
  if (runtimeMode === "full-access") {
    return [
      { permission: "*", pattern: "*", action: "allow" },
      { permission: "external_directory", pattern: "*", action: "allow" },
    ];
  }
  const editAction = runtimeMode === "auto-accept-edits" ? "allow" : "ask";
  return [
    { permission: "*", pattern: "*", action: "ask" },
    { permission: "read", pattern: "*", action: "allow" },
    { permission: "read", pattern: "*.env", action: "ask" },
    { permission: "read", pattern: "*.env.*", action: "ask" },
    { permission: "glob", pattern: "*", action: "allow" },
    { permission: "grep", pattern: "*", action: "allow" },
    { permission: "lsp", pattern: "*", action: "allow" },
    { permission: "bash", pattern: "*", action: "ask" },
    { permission: "edit", pattern: "*", action: editAction },
    { permission: "question", pattern: "*", action: "allow" },
  ];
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

function mapToolStatus(raw: unknown): AgentTurnItemStatus {
  switch (raw) {
    case "pending":
    case "running":
    case "in_progress":
      return "running";
    case "completed":
    case "success":
      return "completed";
    case "error":
    case "failed":
      return "failed";
    case "rejected":
    case "declined":
      return "rejected";
    default:
      return "running";
  }
}

function mapApprovalReply(params: RespondRequestParams): "once" | "always" | "reject" {
  if (params.status !== "approved") {
    return "reject";
  }
  const decision = asString(params.response.decision);
  if (decision === "acceptForSession" || decision === "acceptAlways") {
    return "always";
  }
  return "once";
}

function normalizeOpenCodeQuestions(rawQuestions: unknown): NormalizedOpenCodeQuestion[] {
  if (!Array.isArray(rawQuestions)) {
    return [];
  }
  const out: NormalizedOpenCodeQuestion[] = [];
  for (let i = 0; i < rawQuestions.length; i++) {
    const q = rawQuestions[i];
    if (!isRecord(q)) continue;
    const question = asString(q.question)?.trim() ?? "";
    if (!question) continue;
    const header = asString(q.header)?.trim() ?? `Question ${i + 1}`;
    const multiSelect = q.multiple === true || q.multiSelect === true || q.multi_select === true;
    const slug = header.toLowerCase().replace(/[^a-z0-9_-]+/g, "-");
    const id = slug ? `question-${i}-${slug}` : `question-${i}`;

    const rawOptions = Array.isArray(q.options) ? q.options : [];
    const options: Array<{ label: string; description: string }> = [];
    for (const opt of rawOptions) {
      if (!isRecord(opt)) continue;
      const label = asString(opt.label)?.trim();
      if (!label) continue;
      options.push({
        label,
        description: typeof opt.description === "string" ? opt.description.trim() : "",
      });
    }

    out.push({
      id,
      header,
      question,
      options,
      multiSelect,
      multi_select: multiSelect,
    });
  }
  return out;
}

function normalizeAnswerList(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.map((v) => String(v)).filter((s) => s.length > 0);
  }
  if (typeof value === "string") {
    return value.trim().length > 0 ? [value] : [];
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return [String(value)];
  }
  if (isRecord(value)) {
    const selected = Array.isArray(value.selected)
      ? value.selected.map((v) => String(v)).filter((s) => s.length > 0)
      : [];
    const custom =
      typeof value.custom === "string" && value.custom.trim().length > 0
        ? [value.custom.trim()]
        : [];
    if (selected.length > 0 || custom.length > 0) {
      return [...selected, ...custom];
    }
    if (Array.isArray(value.answers)) {
      return value.answers.map((v) => String(v)).filter((s) => s.length > 0);
    }
  }
  return [];
}

function mapQuestionAnswersToMatrix(
  response: Record<string, unknown>,
  questions: ReadonlyArray<NormalizedOpenCodeQuestion>,
): string[][] {
  const rawAnswers = isRecord(response.answers) ? response.answers : response;
  return questions.map((q) => {
    const val = rawAnswers[q.id] ?? rawAnswers[q.header] ?? rawAnswers[q.question];
    return normalizeAnswerList(val);
  });
}

function extractMessageUsage(info: Record<string, unknown>): AgentTokenUsage | undefined {
  const tokens = isRecord(info.tokens) ? info.tokens : undefined;
  if (!tokens) return undefined;

  const input = typeof tokens.input === "number" ? tokens.input : 0;
  const output = typeof tokens.output === "number" ? tokens.output : 0;
  const reasoning = typeof tokens.reasoning === "number" ? tokens.reasoning : undefined;
  const cache = isRecord(tokens.cache) ? tokens.cache : undefined;
  const cacheRead = typeof cache?.read === "number" ? cache.read : undefined;
  const cacheWrite = typeof cache?.write === "number" ? cache.write : 0;
  const total = input + output + (reasoning ?? 0) + (cacheRead ?? 0) + cacheWrite;

  if (total === 0 && input === 0 && output === 0) {
    return undefined;
  }

  return {
    input_tokens: Math.max(0, input),
    output_tokens: Math.max(0, output),
    ...(cacheRead !== undefined ? { cached_input_tokens: Math.max(0, cacheRead) } : {}),
    ...(reasoning !== undefined ? { reasoning_tokens: Math.max(0, reasoning) } : {}),
    total_tokens: Math.max(0, total),
  };
}

function computeSuffixDelta(previous: string, nextSnapshot: string): string {
  if (!nextSnapshot) {
    return "";
  }
  if (!previous) {
    return nextSnapshot;
  }
  if (nextSnapshot.startsWith(previous)) {
    return nextSnapshot.slice(previous.length);
  }
  if (previous.startsWith(nextSnapshot)) {
    return "";
  }
  // If snapshot diverged unexpectedly, find common prefix length
  let prefix = 0;
  const maxLen = Math.min(previous.length, nextSnapshot.length);
  while (prefix < maxLen && previous[prefix] === nextSnapshot[prefix]) {
    prefix++;
  }
  return nextSnapshot.slice(prefix);
}

export class OpenCodeDriver implements HarnessDriver {
  readonly driverKind = "opencode" as const;
  readonly capabilities: DriverCapabilities = OPENCODE_DRIVER_CAPABILITIES;

  private readonly binaryPath: string;
  private readonly launchArgsPrefix: ReadonlyArray<string>;
  private readonly workspaceRoot: string;
  private readonly externalServerUrl?: string;
  private readonly opencodeHome?: string;
  private readonly baseEnv?: NodeJS.ProcessEnv;
  private readonly extraAllowedEnv?: ReadonlyArray<string>;
  private readonly log?: OpenCodeDriverOptions["log"];
  private readonly serverOwner: OpenCodeServerOwner;

  private listener: DriverEventListener | undefined;
  private readonly activeTurnsByRunId = new Map<string, ActiveOpenCodeTurn>();
  private readonly activeTurnsBySessionId = new Map<string, ActiveOpenCodeTurn>();
  private readonly pendingRequests = new Map<string, PendingOpenCodeRequest>();
  private readonly sseChannelsByCwd = new Map<string, SseChannelState>();

  constructor(options: OpenCodeDriverOptions) {
    this.binaryPath = options.binaryPath?.trim() || "opencode";
    this.launchArgsPrefix = options.launchArgsPrefix ?? [];
    this.workspaceRoot = options.workspaceRoot;
    this.externalServerUrl = options.serverUrl?.trim().replace(/\/+$/, "") || undefined;
    this.opencodeHome = options.opencodeHome;
    this.baseEnv = options.baseEnv;
    this.extraAllowedEnv = options.extraAllowedEnv;
    this.log = options.log;

    this.serverOwner = new OpenCodeServerOwner({
      binaryPath: this.binaryPath,
      launchArgsPrefix: this.launchArgsPrefix,
      workspaceRoot: this.workspaceRoot,
      processLedger: options.processLedger,
      ...(this.externalServerUrl ? { serverUrl: this.externalServerUrl } : {}),
      ...(this.opencodeHome ? { opencodeHome: this.opencodeHome } : {}),
      ...(options.startTimeoutMs ? { startTimeoutMs: options.startTimeoutMs } : {}),
      ...(this.baseEnv ? { baseEnv: this.baseEnv } : {}),
      ...(this.extraAllowedEnv ? { extraAllowedEnv: this.extraAllowedEnv } : {}),
      onUnexpectedExit: (err) => this.handleServerUnexpectedExit(err),
      log: this.log,
    });
  }

  setEventListener(listener: DriverEventListener): void {
    this.listener = listener;
  }

  async ensureSession(): Promise<void> {
    await this.serverOwner.ensureRunning();
  }

  async probe(): Promise<ProviderSnapshot> {
    const now = Date.now();

    if (this.externalServerUrl) {
      try {
        const conn = await this.serverOwner.ensureRunning();
        const models = await conn.client.listModels(this.workspaceRoot).catch(() => []);
        return {
          driverKind: "opencode",
          instanceKey: "default",
          displayName: "OpenCode",
          enabled: true,
          status: "ready",
          ...(conn.version ? { version: conn.version } : {}),
          authStatus: models.length > 0 ? "authenticated" : "unknown",
          capabilities: this.capabilities,
          models,
          updatedAt: Date.now(),
        };
      } catch {
        return {
          driverKind: "opencode",
          instanceKey: "default",
          displayName: "OpenCode",
          enabled: true,
          status: "unavailable",
          authStatus: "unknown",
          capabilities: this.capabilities,
          models: [],
          updatedAt: now,
        };
      }
    }

    const version = await this.probeCliVersion();
    if (!version) {
      return {
        driverKind: "opencode",
        instanceKey: "default",
        displayName: "OpenCode",
        enabled: true,
        status: "unavailable",
        authStatus: "unknown",
        capabilities: this.capabilities,
        models: [],
        updatedAt: now,
      };
    }

    let models: AgentProviderModel[] = [];
    let authStatus: AgentProviderAuthStatus = this.hasAnyProviderApiKey()
      ? "authenticated"
      : "unknown";

    const runningConn = this.serverOwner.getRunningConnection();
    if (runningConn) {
      try {
        models = await runningConn.client.listModels(this.workspaceRoot);
        if (models.length > 0) {
          authStatus = "authenticated";
        }
      } catch {
        // Non-fatal: keep version and status ready
      }
    }

    return {
      driverKind: "opencode",
      instanceKey: "default",
      displayName: "OpenCode",
      enabled: true,
      status: "ready",
      version,
      authStatus,
      capabilities: this.capabilities,
      models,
      updatedAt: Date.now(),
    };
  }

  async startTurn(
    params: StartTurnParams,
  ): Promise<{ readonly nativeThreadId?: string; readonly nativeTurnId?: string }> {
    // Register turn synchronously BEFORE any await so concurrent interruptTurn is captured
    const ctx: ActiveOpenCodeTurn = {
      runId: params.runId,
      threadId: params.threadId,
      cwd: params.cwd,
      settled: false,
      startedEmitted: false,
      interruptRequested: false,
      recoveredFromLostSession: false,
      messageRoles: new Map(),
      partTypes: new Map(),
      emittedPartText: new Map(),
      completedReasoningParts: new Set(),
    };
    this.activeTurnsByRunId.set(params.runId, ctx);

    try {
      const conn = await this.serverOwner.ensureRunning();
      const client = conn.client;

      if (ctx.interruptRequested) {
        this.finalizeTurn(ctx, {
          kind: "run.interrupted",
          thread_id: ctx.threadId,
          run_id: ctx.runId,
          data: { ...(ctx.interruptReason ? { reason: ctx.interruptReason } : {}) },
        });
        return {};
      }

      let sessionId: string | undefined;
      let createdFreshSession = false;

      if (params.nativeThreadId) {
        try {
          const existing = await client.getSession(params.nativeThreadId, params.cwd);
          sessionId = existing.id;
        } catch (err) {
          if (err instanceof OpenCodeSessionNotFoundError) {
            ctx.recoveredFromLostSession = true;
            ctx.previousNativeThreadId = params.nativeThreadId;
            this.log?.("info", "OpenCode session not found (404); creating fresh session", {
              threadId: params.threadId,
              nativeThreadId: params.nativeThreadId,
            });
          } else if (!params.handoff) {
            throw err;
          }
        }
      }

      if (ctx.interruptRequested) {
        this.finalizeTurn(ctx, {
          kind: "run.interrupted",
          thread_id: ctx.threadId,
          run_id: ctx.runId,
          ...(sessionId ? { native_thread_id: sessionId } : {}),
          data: { ...(ctx.interruptReason ? { reason: ctx.interruptReason } : {}) },
        });
        return { ...(sessionId ? { nativeThreadId: sessionId } : {}) };
      }

      if (!sessionId) {
        const created = await client.createSession(params.cwd, {
          permission: buildPermissionRules(params.runtimeMode),
        });
        sessionId = created.id;
        createdFreshSession = true;
      }

      ctx.nativeThreadId = sessionId;
      this.activeTurnsBySessionId.set(sessionId, ctx);

      // Subscribe to SSE BEFORE calling promptAsync so fast events are never missed!
      await this.ensureSseChannel(client, params.cwd);

      if (ctx.interruptRequested) {
        this.finalizeTurn(ctx, {
          kind: "run.interrupted",
          thread_id: ctx.threadId,
          run_id: ctx.runId,
          native_thread_id: sessionId,
          data: { ...(ctx.interruptReason ? { reason: ctx.interruptReason } : {}) },
        });
        return { nativeThreadId: sessionId };
      }

      this.emitRunStarted(ctx);

      const effectivePrompt =
        createdFreshSession && params.handoff
          ? formatHandoffPromptPrefix(params.handoff, params.prompt)
          : params.prompt;

      const parsedModel = parseModelSlug(params.model);
      const body: OpenCodePromptBody = {
        parts: [{ type: "text", text: effectivePrompt }],
        ...(parsedModel ? { model: parsedModel } : {}),
        ...(params.interactionMode === "plan" ? { agent: "plan" } : {}),
      };

      await client.promptAsync(sessionId, params.cwd, body);

      // Dispatch deferred interrupt if interruptTurn arrived while promptAsync was in flight
      if (ctx.interruptRequested && !ctx.settled) {
        try {
          await client.abortSession(sessionId, params.cwd);
        } catch (err) {
          this.log?.("warn", "Deferred OpenCode abortSession failed", {
            runId: ctx.runId,
            error: redactSecrets(err instanceof Error ? err.message : String(err)),
          });
        }
      }

      return { nativeThreadId: sessionId };
    } catch (err) {
      if (!ctx.settled) {
        this.activeTurnsByRunId.delete(ctx.runId);
        if (ctx.nativeThreadId && this.activeTurnsBySessionId.get(ctx.nativeThreadId) === ctx) {
          this.activeTurnsBySessionId.delete(ctx.nativeThreadId);
        }
        this.pruneUnusedSseChannels();
      }
      throw err;
    }
  }

  async steerTurn(params: SteerTurnParams): Promise<void> {
    const ctx = this.activeTurnsByRunId.get(params.runId);
    const conn = this.serverOwner.getRunningConnection();
    if (!ctx || ctx.settled || !ctx.nativeThreadId || !conn) {
      throw new Error(`OpenCode turn for run "${params.runId}" is not active`);
    }
    await conn.client.promptAsync(ctx.nativeThreadId, ctx.cwd, {
      parts: [{ type: "text", text: params.message }],
    });
  }

  async interruptTurn(params: InterruptTurnParams): Promise<void> {
    const ctx = this.activeTurnsByRunId.get(params.runId);
    if (!ctx || ctx.settled) {
      return;
    }
    ctx.interruptRequested = true;
    ctx.interruptReason = params.reason ?? "user_interrupted";

    const conn = this.serverOwner.getRunningConnection();
    await this.expirePendingRequestsForRun(ctx.runId, ctx.interruptReason, conn?.client);

    if (!ctx.nativeThreadId || !conn) {
      return;
    }

    try {
      await conn.client.abortSession(ctx.nativeThreadId, ctx.cwd);
    } catch (err) {
      this.log?.("warn", "OpenCode abortSession failed", {
        runId: ctx.runId,
        error: redactSecrets(err instanceof Error ? err.message : String(err)),
      });
    }
  }

  async respondRequest(params: RespondRequestParams): Promise<void> {
    const key = pendingRequestKey(params.runId, params.nativeRequestId);
    const pending = this.pendingRequests.get(key);
    if (!pending) {
      throw new Error(
        `No pending OpenCode request "${params.nativeRequestId}" for run "${params.runId}"`,
      );
    }
    if (pending.threadId !== params.threadId) {
      throw new Error(
        `Thread mismatch for OpenCode request "${params.nativeRequestId}": expected "${pending.threadId}", got "${params.threadId}"`,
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

    const conn = this.serverOwner.getRunningConnection();
    if (!conn) {
      throw new Error("OpenCode server is not running");
    }

    this.pendingRequests.delete(key);

    if (pending.kind === "approval") {
      const reply = mapApprovalReply(params);
      const message = asString(params.response.reason) ?? asString(params.response.message);
      await conn.client.replyPermission(
        pending.sessionId,
        pending.nativeRequestId,
        pending.cwd,
        reply,
        message,
      );
      return;
    }

    if (params.status === "rejected") {
      await conn.client.rejectQuestion(pending.nativeRequestId, pending.cwd);
      return;
    }

    const answers = mapQuestionAnswersToMatrix(params.response, pending.questions ?? []);
    await conn.client.replyQuestion(pending.nativeRequestId, pending.cwd, answers);
  }

  async unloadThread(params: UnloadThreadParams): Promise<void> {
    const matching = [...this.activeTurnsByRunId.values()].filter(
      (ctx) =>
        ctx.threadId === params.threadId ||
        (params.nativeThreadId !== undefined && ctx.nativeThreadId === params.nativeThreadId),
    );
    for (const ctx of matching) {
      await this.interruptTurn({
        runId: ctx.runId,
        threadId: ctx.threadId,
        reason: "thread_unloaded",
      });
    }
    this.pruneUnusedSseChannels();
  }

  async generateTitle(params: GenerateTitleParams): Promise<string> {
    return fallbackTitleFromPrompt(params.promptExcerpt);
  }

  async dispose(): Promise<void> {
    await this.shutdown();
  }

  async shutdown(): Promise<void> {
    this.closeAllSseChannels();
    this.pendingRequests.clear();
    this.activeTurnsByRunId.clear();
    this.activeTurnsBySessionId.clear();
    await this.serverOwner.dispose();
  }

  private async ensureSseChannel(client: OpenCodeClient, cwd: string): Promise<void> {
    const existing = this.sseChannelsByCwd.get(cwd);
    if (existing && !existing.abortController.signal.aborted) {
      await existing.subscription.ready;
      return;
    }

    const abortController = new AbortController();
    const subscription = client.subscribeEvents(
      cwd,
      abortController.signal,
      (event) => this.handleSseEvent(event),
      {
        shouldReconnect: () =>
          Boolean(this.serverOwner.getRunningConnection()) && this.hasActiveTurnsForCwd(cwd),
        onError: (err) => {
          this.log?.("debug", "OpenCode SSE stream error", {
            cwd,
            error: redactSecrets(err.message),
          });
        },
      },
    );

    const channel: SseChannelState = { cwd, abortController, subscription };
    this.sseChannelsByCwd.set(cwd, channel);

    void subscription.done.finally(() => {
      if (this.sseChannelsByCwd.get(cwd) === channel) {
        this.sseChannelsByCwd.delete(cwd);
      }
    });

    try {
      await subscription.ready;
    } catch (err) {
      abortController.abort();
      if (this.sseChannelsByCwd.get(cwd) === channel) {
        this.sseChannelsByCwd.delete(cwd);
      }
      throw err;
    }
  }

  private hasActiveTurnsForCwd(cwd: string): boolean {
    for (const ctx of this.activeTurnsByRunId.values()) {
      if (!ctx.settled && ctx.cwd === cwd) {
        return true;
      }
    }
    return false;
  }

  private pruneUnusedSseChannels(): void {
    for (const [cwd, channel] of [...this.sseChannelsByCwd.entries()]) {
      if (!this.hasActiveTurnsForCwd(cwd)) {
        channel.abortController.abort();
        channel.subscription.close();
        this.sseChannelsByCwd.delete(cwd);
      }
    }
  }

  private closeAllSseChannels(): void {
    for (const channel of this.sseChannelsByCwd.values()) {
      channel.abortController.abort();
      channel.subscription.close();
    }
    this.sseChannelsByCwd.clear();
  }

  private handleServerUnexpectedExit(error: Error): void {
    this.closeAllSseChannels();

    const orphaned = [...this.activeTurnsByRunId.values()];
    for (const ctx of orphaned) {
      this.finalizeTurn(ctx, {
        kind: "run.failed",
        thread_id: ctx.threadId,
        run_id: ctx.runId,
        ...(ctx.nativeThreadId ? { native_thread_id: ctx.nativeThreadId } : {}),
        data: {
          error_code: "opencode_server_exited",
          error_message: redactSecrets(error.message),
        },
      });
    }
  }

  private extractEventSessionId(event: OpenCodeSseEvent): string | undefined {
    const props = event.properties;
    const direct = asString(props.sessionID) ?? asString(props.sessionId);
    if (direct) return direct;
    if (isRecord(props.info)) {
      return asString(props.info.sessionID) ?? asString(props.info.sessionId);
    }
    if (isRecord(props.part)) {
      return asString(props.part.sessionID) ?? asString(props.part.sessionId);
    }
    if (isRecord(props.session)) {
      return asString(props.session.id);
    }
    return undefined;
  }

  private handleSseEvent(event: OpenCodeSseEvent): void {
    const sessionId = this.extractEventSessionId(event);
    if (!sessionId) {
      return;
    }
    const ctx = this.activeTurnsBySessionId.get(sessionId);
    if (!ctx || ctx.settled) {
      return;
    }

    const props = event.properties;

    switch (event.type) {
      case "message.updated": {
        const info = isRecord(props.info) ? props.info : undefined;
        if (!info) return;
        const msgId = asString(info.id);
        const role = asString(info.role);
        if (msgId && role) {
          ctx.messageRoles.set(msgId, role);
        }
        if (role === "assistant") {
          const usage = extractMessageUsage(info);
          if (usage) {
            ctx.latestUsage = usage;
          }
        }
        return;
      }

      case "message.part.delta": {
        const msgId = asString(props.messageID);
        if (msgId && ctx.messageRoles.get(msgId) === "user") {
          return;
        }
        const partId = asString(props.partID) ?? asString(props.partId);
        const delta = typeof props.delta === "string" ? props.delta : "";
        if (!partId || delta.length === 0) return;

        const field = asString(props.field) ?? "text";
        const partType = ctx.partTypes.get(partId) ?? (field === "reasoning" ? "reasoning" : "text");
        const prev = ctx.emittedPartText.get(partId) ?? "";
        ctx.emittedPartText.set(partId, `${prev}${delta}`);

        if (partType === "reasoning") {
          this.emit({
            kind: "reasoning.delta",
            thread_id: ctx.threadId,
            run_id: ctx.runId,
            native_thread_id: sessionId,
            data: { delta, native_item_id: partId },
          });
        } else if (partType === "text") {
          this.emit({
            kind: "text.delta",
            thread_id: ctx.threadId,
            run_id: ctx.runId,
            native_thread_id: sessionId,
            data: { delta, native_item_id: partId },
          });
        }
        return;
      }

      case "message.part.updated": {
        const part = isRecord(props.part) ? props.part : undefined;
        if (!part) return;
        const msgId = asString(part.messageID);
        if (msgId && ctx.messageRoles.get(msgId) === "user") {
          return;
        }

        const partId = asString(part.id);
        const partType = asString(part.type);
        if (!partId || !partType) return;
        ctx.partTypes.set(partId, partType);

        if (partType === "text") {
          const snapshotText = typeof part.text === "string" ? part.text : "";
          const prev = ctx.emittedPartText.get(partId) ?? "";
          const delta = computeSuffixDelta(prev, snapshotText);
          if (snapshotText.length >= prev.length) {
            ctx.emittedPartText.set(partId, snapshotText);
          }
          if (delta.length > 0) {
            this.emit({
              kind: "text.delta",
              thread_id: ctx.threadId,
              run_id: ctx.runId,
              native_thread_id: sessionId,
              data: { delta, native_item_id: partId },
            });
          }
          return;
        }

        if (partType === "reasoning") {
          const snapshotText = typeof part.text === "string" ? part.text : "";
          const prev = ctx.emittedPartText.get(partId) ?? "";
          const delta = computeSuffixDelta(prev, snapshotText);
          if (snapshotText.length >= prev.length) {
            ctx.emittedPartText.set(partId, snapshotText);
          }
          if (delta.length > 0) {
            this.emit({
              kind: "reasoning.delta",
              thread_id: ctx.threadId,
              run_id: ctx.runId,
              native_thread_id: sessionId,
              data: { delta, native_item_id: partId },
            });
          }
          const time = isRecord(part.time) ? part.time : undefined;
          if (typeof time?.end === "number" && !ctx.completedReasoningParts.has(partId)) {
            ctx.completedReasoningParts.add(partId);
            const fullText = ctx.emittedPartText.get(partId) ?? snapshotText;
            this.emit({
              kind: "reasoning.done",
              thread_id: ctx.threadId,
              run_id: ctx.runId,
              native_thread_id: sessionId,
              data: {
                native_item_id: partId,
                summary: fullText,
              },
            });
          }
          return;
        }

        if (partType === "tool" || partType === "tool-invocation") {
          const callId = asString(part.callID) ?? partId;
          const toolName = asString(part.tool) ?? asString(part.toolName) ?? "tool";
          const state = isRecord(part.state) ? part.state : {};
          const status = mapToolStatus(state.status ?? part.state);
          const inputVal = state.input ?? part.args;
          const outputVal = state.output ?? part.result;
          const errorVal = state.error;

          this.emit({
            kind: "item.upsert",
            thread_id: ctx.threadId,
            run_id: ctx.runId,
            native_thread_id: sessionId,
            data: {
              native_item_id: callId,
              kind: "tool_call" satisfies AgentTurnItemKind,
              status,
              title: asString(state.title) ?? toolName,
              payload: {
                tool_name: toolName,
                ...(inputVal !== undefined ? { arguments: redactObject(inputVal) } : {}),
                ...(outputVal !== undefined ? { result: redactObject(outputVal) } : {}),
                ...(errorVal !== undefined ? { error: redactObject(errorVal) } : {}),
              },
            },
          });
          return;
        }
        return;
      }

      case "permission.asked":
      case "permission.updated": {
        const nativeRequestId = asString(props.id);
        if (!nativeRequestId) return;
        const key = pendingRequestKey(ctx.runId, nativeRequestId);
        if (this.pendingRequests.has(key)) return;

        const permissionName = asString(props.permission) ?? asString(props.type) ?? "tool";
        const patterns = Array.isArray(props.patterns)
          ? props.patterns.map((p) => redactSecrets(String(p)))
          : [];
        const metadata = isRecord(props.metadata) ? redactObject(props.metadata) : undefined;

        this.pendingRequests.set(key, {
          key,
          runId: ctx.runId,
          threadId: ctx.threadId,
          nativeRequestId,
          sessionId,
          cwd: ctx.cwd,
          kind: "approval",
        });

        this.emit({
          kind: "request.opened",
          thread_id: ctx.threadId,
          run_id: ctx.runId,
          native_thread_id: sessionId,
          data: {
            native_request_id: nativeRequestId,
            kind: "approval",
            payload: {
              approval_type: "tool",
              tool_name: permissionName,
              ...(patterns.length > 0 ? { patterns } : {}),
              ...(metadata !== undefined ? { arguments: metadata } : {}),
            },
          },
        });
        return;
      }

      case "question.asked": {
        const nativeRequestId = asString(props.id);
        if (!nativeRequestId) return;
        const key = pendingRequestKey(ctx.runId, nativeRequestId);
        if (this.pendingRequests.has(key)) return;

        const questions = normalizeOpenCodeQuestions(props.questions);

        this.pendingRequests.set(key, {
          key,
          runId: ctx.runId,
          threadId: ctx.threadId,
          nativeRequestId,
          sessionId,
          cwd: ctx.cwd,
          kind: "user_input",
          questions,
        });

        this.emit({
          kind: "request.opened",
          thread_id: ctx.threadId,
          run_id: ctx.runId,
          native_thread_id: sessionId,
          data: {
            native_request_id: nativeRequestId,
            kind: "user_input",
            payload: { questions },
          },
        });
        return;
      }

      case "session.status": {
        const statusObj = isRecord(props.status) ? props.status : undefined;
        const statusType = asString(statusObj?.type) ?? asString(props.status);
        if (statusType !== "idle") return;
        this.completeOrInterruptSession(ctx, sessionId);
        return;
      }

      case "session.idle": {
        this.completeOrInterruptSession(ctx, sessionId);
        return;
      }

      case "session.error": {
        const errorObj = isRecord(props.error) ? props.error : undefined;
        const errName = asString(errorObj?.name);
        const errData = isRecord(errorObj?.data) ? errorObj.data : undefined;
        const errMessage =
          asString(errData?.message) ?? asString(errorObj?.message) ?? "OpenCode session error";

        if (ctx.interruptRequested || errName === "MessageAbortedError") {
          this.finalizeTurn(ctx, {
            kind: "run.interrupted",
            thread_id: ctx.threadId,
            run_id: ctx.runId,
            native_thread_id: sessionId,
            data: {
              ...(ctx.interruptReason ? { reason: ctx.interruptReason } : {}),
              ...(ctx.latestUsage ? { usage: ctx.latestUsage } : {}),
            },
          });
          return;
        }

        this.finalizeTurn(ctx, {
          kind: "run.failed",
          thread_id: ctx.threadId,
          run_id: ctx.runId,
          native_thread_id: sessionId,
          data: {
            error_code: errName ?? "opencode_session_error",
            error_message: redactSecrets(errMessage),
            ...(ctx.latestUsage ? { usage: ctx.latestUsage } : {}),
          },
        });
        return;
      }

      default:
        return;
    }
  }

  private completeOrInterruptSession(ctx: ActiveOpenCodeTurn, sessionId: string): void {
    if (ctx.interruptRequested) {
      this.finalizeTurn(ctx, {
        kind: "run.interrupted",
        thread_id: ctx.threadId,
        run_id: ctx.runId,
        native_thread_id: sessionId,
        data: {
          ...(ctx.interruptReason ? { reason: ctx.interruptReason } : {}),
          ...(ctx.latestUsage ? { usage: ctx.latestUsage } : {}),
        },
      });
      return;
    }

    this.finalizeTurn(ctx, {
      kind: "run.completed",
      thread_id: ctx.threadId,
      run_id: ctx.runId,
      native_thread_id: sessionId,
      data: {
        ...(ctx.latestUsage ? { usage: ctx.latestUsage } : {}),
      },
    });
  }

  private async expirePendingRequestsForRun(
    runId: string,
    reason: string,
    client?: OpenCodeClient,
  ): Promise<void> {
    const expired: PendingOpenCodeRequest[] = [];
    for (const [key, pending] of [...this.pendingRequests.entries()]) {
      if (pending.runId === runId) {
        this.pendingRequests.delete(key);
        expired.push(pending);
      }
    }

    for (const pending of expired) {
      this.emit({
        kind: "request.expired",
        thread_id: pending.threadId,
        run_id: pending.runId,
        native_thread_id: pending.sessionId,
        data: {
          native_request_id: pending.nativeRequestId,
          reason,
        },
      });
      if (client) {
        if (pending.kind === "approval") {
          await client
            .replyPermission(pending.sessionId, pending.nativeRequestId, pending.cwd, "reject", reason)
            .catch(() => {});
        } else {
          await client.rejectQuestion(pending.nativeRequestId, pending.cwd).catch(() => {});
        }
      }
    }
  }

  private emitRunStarted(ctx: ActiveOpenCodeTurn): void {
    if (ctx.startedEmitted) return;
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
      },
    });
  }

  private finalizeTurn(ctx: ActiveOpenCodeTurn, terminalEvent: RunnerEventPayload): void {
    if (ctx.settled) {
      return;
    }
    ctx.settled = true;

    this.activeTurnsByRunId.delete(ctx.runId);
    if (ctx.nativeThreadId && this.activeTurnsBySessionId.get(ctx.nativeThreadId) === ctx) {
      this.activeTurnsBySessionId.delete(ctx.nativeThreadId);
    }

    for (const [key, pending] of [...this.pendingRequests.entries()]) {
      if (pending.runId === ctx.runId) {
        this.pendingRequests.delete(key);
        this.emit({
          kind: "request.expired",
          thread_id: ctx.threadId,
          run_id: ctx.runId,
          ...(ctx.nativeThreadId ? { native_thread_id: ctx.nativeThreadId } : {}),
          data: {
            native_request_id: pending.nativeRequestId,
            reason: "turn_ended",
          },
        });
      }
    }

    this.pruneUnusedSseChannels();
    this.emit(terminalEvent);
  }

  private async probeCliVersion(): Promise<string | undefined> {
    const childEnv = buildOpenCodeChildEnv({
      ...(this.baseEnv ? { sourceEnv: this.baseEnv } : {}),
      ...(this.opencodeHome ? { opencodeHome: this.opencodeHome } : {}),
      ...(this.extraAllowedEnv ? { extraAllowedEnv: this.extraAllowedEnv } : {}),
    });
    try {
      const { stdout } = await execFileAsync(
        this.binaryPath,
        [...this.launchArgsPrefix, "--version"],
        {
          cwd: this.workspaceRoot,
          env: childEnv,
          timeout: CLI_VERSION_TIMEOUT_MS,
        },
      );
      const match = /(\d+\.\d+\.\d+[^\s]*)/.exec(stdout.trim());
      return match?.[1] ?? (stdout.trim() || undefined);
    } catch {
      return undefined;
    }
  }

  private hasAnyProviderApiKey(): boolean {
    const source = this.baseEnv ?? process.env;
    return Boolean(
      asString(source.OPENAI_API_KEY) ||
        asString(source.ANTHROPIC_API_KEY) ||
        asString(source.OPENROUTER_API_KEY) ||
        asString(source.GEMINI_API_KEY) ||
        asString(source.GOOGLE_API_KEY) ||
        asString(source.GROQ_API_KEY) ||
        asString(source.DEEPSEEK_API_KEY) ||
        asString(source.MISTRAL_API_KEY) ||
        asString(source.XAI_API_KEY),
    );
  }

  private emit(event: RunnerEventPayload): void {
    this.listener?.(event);
  }
}
