import { execFile } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { promisify } from "node:util";

import {
  query as sdkQuery,
  type CanUseTool,
  type Options as ClaudeSdkOptions,
  type PermissionMode,
  type PermissionResult,
  type Query as ClaudeSdkQuery,
  type SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";

import type {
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
import { BETTERMOST_COWORK_INSTRUCTIONS } from "../../core/mcp.js";
import { redactObject, redactSecrets } from "../../core/redact.js";
import { makeUnavailableUsageLimits, UsageLimitsCache } from "../../core/usageLimits.js";
import type {
  AgentInteractionMode,
  AgentProviderAuthStatus,
  AgentProviderModel,
  AgentRuntimeMode,
  AgentTokenUsage,
  AgentTurnItemKind,
  AgentTurnItemStatus,
  ContextHandoff,
  ProviderAuthSource,
  ProviderUsageLimitsSnapshot,
  RunnerEventPayload,
} from "../../protocol/types.js";
import {
  buildClaudeChildEnv,
  readManagedClaudeApiKey,
  resolveClaudeConfigDir,
} from "./env.js";
import {
  CLAUDE_USAGE_API_KEY_MESSAGE,
  CLAUDE_USAGE_FAILED_MESSAGE,
  parseClaudeRateLimitEvent,
  parseClaudeUsageResponse,
  type ClaudeScopedLimitNames,
} from "./usageLimits.js";

const execFileAsync = promisify(execFile);

const CLI_VERSION_TIMEOUT_MS = 5_000;

export const CLAUDE_DRIVER_CAPABILITIES: DriverCapabilities = {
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

const CLAUDE_PROBE_INIT_TIMEOUT_MS = 8_000;
const CLAUDE_USAGE_PROBE_TIMEOUT_MS = 5_000;

export interface ClaudeQueryInvocation {
  readonly prompt: string | AsyncIterable<SDKUserMessage>;
  readonly options?: ClaudeSdkOptions;
}

export type ClaudeQueryHandle = Pick<
  ClaudeSdkQuery,
  typeof Symbol.asyncIterator | "close"
> & {
  interrupt(): Promise<unknown>;
  readonly initializationResult?: () => Promise<unknown>;
  readonly usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET?: (opts?: {
    readonly skipBehaviors?: boolean;
  }) => Promise<unknown>;
};

export type ClaudeQueryFn = (params: ClaudeQueryInvocation) => ClaudeQueryHandle;

export interface ClaudeDriverOptions {
  readonly binaryPath?: string;
  readonly claudeConfigDir?: string;
  readonly stateDir?: string;
  readonly workspaceRoot: string;
  readonly baseEnv?: NodeJS.ProcessEnv;
  readonly extraAllowedEnv?: ReadonlyArray<string>;
  readonly usageLimitsTimeoutMs?: number;
  readonly usageLimitsCacheTtlMs?: number;
  readonly queryFn?: ClaudeQueryFn;
  readonly probeCliVersionFn?: (
    binaryPath: string,
    env: NodeJS.ProcessEnv,
  ) => Promise<string | undefined>;
  readonly log?: (
    level: "debug" | "info" | "warn" | "error",
    message: string,
    meta?: Record<string, unknown>,
  ) => void;
}

export interface ClaudePermissionMapping {
  readonly permissionMode: PermissionMode;
  readonly allowDangerouslySkipPermissions?: true;
}

export function mapClaudePermissionMode(
  interactionMode: AgentInteractionMode,
  runtimeMode: AgentRuntimeMode,
): ClaudePermissionMapping {
  if (interactionMode === "plan") {
    return { permissionMode: "plan" };
  }
  switch (runtimeMode) {
    case "full-access":
      return {
        permissionMode: "bypassPermissions",
        allowDangerouslySkipPermissions: true,
      };
    case "auto-accept-edits":
      return { permissionMode: "acceptEdits" };
    case "auto":
      return { permissionMode: "auto" };
    case "approval-required":
    default:
      return { permissionMode: "default" };
  }
}

class AsyncPushQueue<T> implements AsyncIterable<T> {
  private readonly items: T[] = [];
  private readonly waiters: Array<(result: IteratorResult<T>) => void> = [];
  private closed = false;

  push(item: T): boolean {
    if (this.closed) {
      return false;
    }
    const waiter = this.waiters.shift();
    if (waiter) {
      waiter({ value: item, done: false });
    } else {
      this.items.push(item);
    }
    return true;
  }

  close(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    while (this.waiters.length > 0) {
      const waiter = this.waiters.shift()!;
      waiter({ value: undefined as unknown as T, done: true });
    }
  }

  isClosed(): boolean {
    return this.closed;
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
    return {
      next: () => {
        if (this.items.length > 0) {
          return Promise.resolve({ value: this.items.shift()!, done: false });
        }
        if (this.closed) {
          return Promise.resolve({ value: undefined as unknown as T, done: true });
        }
        return new Promise<IteratorResult<T>>((resolve) => {
          this.waiters.push(resolve);
        });
      },
      return: () => {
        this.close();
        return Promise.resolve({ value: undefined as unknown as T, done: true });
      },
    };
  }
}

interface NormalizedUserQuestion {
  readonly id: string;
  readonly header: string;
  readonly question: string;
  readonly options: ReadonlyArray<{ readonly label: string; readonly description: string }>;
  readonly multiSelect: boolean;
  readonly multi_select: boolean;
}

interface PendingClaudeRequest {
  readonly key: string;
  readonly runId: string;
  readonly threadId: string;
  readonly nativeRequestId: string;
  readonly kind: "approval" | "user_input";
  readonly suppressAlwaysAllowRule?: boolean;
  readonly resolve: (params: RespondRequestParams) => void;
  readonly expire: (reason: string) => void;
}

interface StreamingBlockState {
  readonly type: "thinking" | "tool_use" | "text";
  readonly id?: string;
  readonly name?: string;
  text: string;
  signature?: string;
  jsonInput: string;
}

interface ActiveClaudeTurn {
  readonly runId: string;
  readonly threadId: string;
  readonly cwd: string;
  nativeThreadId?: string;
  settled: boolean;
  startedEmitted: boolean;
  hasStreamedOutput: boolean;
  streamedTextInCurrentMessage: boolean;
  interruptRequested: boolean;
  interruptReason?: string;
  autoApproveRemainingTools: boolean;
  recoveredFromLostSession: boolean;
  previousNativeThreadId?: string;
  assistantMessageSeq: number;
  currentMessageId?: string;
  readonly pendingUserMessageUuids: string[];
  lastQueuedTurnCount: number;
  accumulatedUsage?: AgentTokenUsage;
  accumulatedText: string;
  lastSuccessResult?: { readonly finalText?: string };
  abortController: AbortController;
  inputQueue: AsyncPushQueue<SDKUserMessage>;
  queryHandle?: ClaudeQueryHandle;
  loopPromise?: Promise<void>;
  readonly streamingBlocks: Map<number, StreamingBlockState>;
  readonly seenToolNames: Map<string, string>;
  readonly seenToolArgs: Map<string, unknown>;
  readonly emittedAssistantTextIds: Set<string>;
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

function isSessionNotFoundMessage(message: string): boolean {
  return /\bno conversation found\b|\bsession\b[^\n]*\bnot found\b|\bno such session\b|\bunknown session\b|\binvalid session\b|\bsession\b[^\n]*\bdoes not exist\b/i.test(
    message,
  );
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

function normalizeAskUserQuestions(input: Record<string, unknown>): NormalizedUserQuestion[] {
  const rawQuestions = Array.isArray(input.questions) ? input.questions : [];
  const out: NormalizedUserQuestion[] = [];
  for (let i = 0; i < rawQuestions.length; i++) {
    const raw = rawQuestions[i];
    if (!isRecord(raw)) continue;
    const question = asString(raw.question)?.trim();
    if (!question) continue;
    const header = asString(raw.header)?.trim() ?? `Question ${i + 1}`;
    const multiSelect = raw.multiSelect === true || raw.multi_select === true;
    const rawOptions = Array.isArray(raw.options) ? raw.options : [];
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
      id: question,
      header,
      question,
      options,
      multiSelect,
      multi_select: multiSelect,
    });
  }
  return out;
}

function normalizeAnswerString(value: unknown): string {
  if (typeof value === "string") {
    return value;
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  if (Array.isArray(value)) {
    return value
      .map((item) => String(item))
      .filter((s) => s.length > 0)
      .join(", ");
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
      return [...selected, ...custom].join(", ");
    }
    if (Array.isArray(value.answers)) {
      return value.answers.map((v) => String(v)).join(", ");
    }
  }
  return "";
}

function buildAskUserQuestionAnswers(
  response: Record<string, unknown>,
  questions: ReadonlyArray<NormalizedUserQuestion>,
): Record<string, string> {
  const rawAnswers = isRecord(response.answers) ? response.answers : response;
  const out: Record<string, string> = {};

  for (const q of questions) {
    const candidate =
      rawAnswers[q.question] ?? rawAnswers[q.id] ?? rawAnswers[q.header];
    if (candidate !== undefined) {
      out[q.question] = normalizeAnswerString(candidate);
    }
  }

  // Also preserve any explicitly keyed answers not already mapped
  for (const [key, val] of Object.entries(rawAnswers)) {
    if (!(key in out) && key !== "answers") {
      const normalized = normalizeAnswerString(val);
      if (normalized) {
        out[key] = normalized;
      }
    }
  }

  return out;
}

function extractTokenUsage(rawUsage: unknown): AgentTokenUsage | undefined {
  if (!isRecord(rawUsage)) {
    return undefined;
  }
  const inputTokens = typeof rawUsage.input_tokens === "number" ? rawUsage.input_tokens : 0;
  const outputTokens = typeof rawUsage.output_tokens === "number" ? rawUsage.output_tokens : 0;
  const cacheRead =
    typeof rawUsage.cache_read_input_tokens === "number"
      ? rawUsage.cache_read_input_tokens
      : undefined;
  const cacheCreate =
    typeof rawUsage.cache_creation_input_tokens === "number"
      ? rawUsage.cache_creation_input_tokens
      : 0;
  const totalTokens = inputTokens + outputTokens + (cacheRead ?? 0) + cacheCreate;

  return {
    input_tokens: Math.max(0, inputTokens),
    output_tokens: Math.max(0, outputTokens),
    ...(cacheRead !== undefined ? { cached_input_tokens: Math.max(0, cacheRead) } : {}),
    total_tokens: Math.max(0, totalTokens),
  };
}

function mergeTokenUsage(
  prev: AgentTokenUsage | undefined,
  next: AgentTokenUsage | undefined,
): AgentTokenUsage | undefined {
  if (!next) return prev;
  if (!prev) return next;
  const cached =
    prev.cached_input_tokens !== undefined || next.cached_input_tokens !== undefined
      ? (prev.cached_input_tokens ?? 0) + (next.cached_input_tokens ?? 0)
      : undefined;
  return {
    input_tokens: prev.input_tokens + next.input_tokens,
    output_tokens: prev.output_tokens + next.output_tokens,
    ...(cached !== undefined ? { cached_input_tokens: cached } : {}),
    total_tokens: (prev.total_tokens ?? 0) + (next.total_tokens ?? 0),
  };
}

const SUCCESS_TERMINAL_REASONS = new Set<string>([
  "completed",
  "end_turn",
  "stop_sequence",
  "tool_use",
]);

function isAbortedTerminalReason(reason: string | undefined): boolean {
  if (!reason) return false;
  return /^(?:abort|interrupt)/i.test(reason);
}

function isFailureTerminalReason(reason: string | undefined): boolean {
  if (!reason) return false;
  return !SUCCESS_TERMINAL_REASONS.has(reason) && !isAbortedTerminalReason(reason);
}

function makeUserMessage(text: string, sessionId = "", uuid: `${string}-${string}-${string}-${string}-${string}` = crypto.randomUUID()): SDKUserMessage {
  return {
    type: "user",
    uuid,
    message: {
      role: "user",
      content: text,
    },
    parent_tool_use_id: null,
    session_id: sessionId,
  };
}

async function hasConfigDirCredentials(configDir: string): Promise<boolean> {
  const credentialFiles = [".credentials.json", "credentials.json"];
  for (const name of credentialFiles) {
    try {
      const content = await fs.readFile(path.join(configDir, name), "utf8");
      const trimmed = content.trim();
      if (trimmed.length > 2) {
        try {
          const parsed = JSON.parse(trimmed) as unknown;
          if (isRecord(parsed) && Object.keys(parsed).length > 0) {
            return true;
          }
        } catch {
          // Non-JSON credential file with non-trivial content
          return true;
        }
      }
    } catch {
      // ignore missing file
    }
  }

  try {
    const raw = await fs.readFile(path.join(configDir, ".claude.json"), "utf8");
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (isRecord(parsed.oauthAccount) || asString(parsed.primaryApiKey)) {
      return true;
    }
  } catch {
    // ignore missing or unparseable file
  }

  // Claude Code settings.json can configure auth via env (e.g. ANTHROPIC_AUTH_TOKEN / ANTHROPIC_API_KEY).
  try {
    const raw = await fs.readFile(path.join(configDir, "settings.json"), "utf8");
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const envBlock = isRecord(parsed.env) ? parsed.env : undefined;
    if (
      envBlock &&
      (asString(envBlock.ANTHROPIC_AUTH_TOKEN) ||
        asString(envBlock.ANTHROPIC_API_KEY) ||
        asString(envBlock.CLAUDE_CODE_OAUTH_TOKEN) ||
        envBlock.CLAUDE_CODE_USE_BEDROCK === "1" ||
        envBlock.CLAUDE_CODE_USE_VERTEX === "1" ||
        envBlock.CLAUDE_CODE_USE_FOUNDRY === "1")
    ) {
      return true;
    }
  } catch {
    // ignore missing or unparseable settings.json
  }

  return false;
}

function isPresentClaudeAuthField(value: unknown): boolean {
  const s = asString(value)?.trim();
  if (!s) {
    return false;
  }
  const lower = s.toLowerCase();
  return lower !== "none" && lower !== "unknown";
}

export function isClaudeAccountAuthenticated(account: unknown): boolean {
  if (!isRecord(account)) {
    return false;
  }
  if (
    isPresentClaudeAuthField(account.tokenSource) ||
    isPresentClaudeAuthField(account.apiKeySource) ||
    isPresentClaudeAuthField(account.email) ||
    isPresentClaudeAuthField(account.subscriptionType)
  ) {
    return true;
  }
  const apiProvider = asString(account.apiProvider)?.trim().toLowerCase();
  if (
    apiProvider &&
    apiProvider !== "firstparty" &&
    apiProvider !== "none" &&
    apiProvider !== "unknown"
  ) {
    return true;
  }
  return false;
}

function parseClaudeInitModels(rawModels: unknown): AgentProviderModel[] {
  if (!Array.isArray(rawModels)) {
    return [];
  }
  const seen = new Set<string>();
  const models: AgentProviderModel[] = [];
  for (const entry of rawModels) {
    if (!isRecord(entry)) {
      continue;
    }
    const id = asString(entry.value);
    if (!id || id === "default" || seen.has(id)) {
      continue;
    }
    seen.add(id);
    const displayName = asString(entry.displayName) ?? id;
    const description = asString(entry.description);
    let label = displayName;
    if (description) {
      const lead = description.split("·")[0]?.trim();
      if (lead && lead.length <= 40 && !lead.toLowerCase().startsWith("use the default")) {
        label = lead;
      }
    }
    const rawSupportedEfforts = Array.isArray(entry.supportedEffortLevels)
      ? entry.supportedEffortLevels.filter((v): v is string => typeof v === "string" && v.trim().length > 0)
      : [];
    const supportsReasoning =
      entry.supportsAdaptiveThinking === true ||
      entry.supportsEffort === true ||
      rawSupportedEfforts.length > 0 ||
      entry.supportsThinkingOff === false;
    const supportedEfforts =
      rawSupportedEfforts.length > 0
        ? rawSupportedEfforts
        : entry.supportsEffort === true || entry.supportsAdaptiveThinking === true
          ? ["low", "medium", "high", "max"]
          : [];
    models.push({
      id,
      display_name: label,
      supports_reasoning: supportsReasoning,
      ...(supportedEfforts.length > 0 ? { supported_efforts: supportedEfforts } : {}),
    });
  }
  return models;
}

export class ClaudeDriver implements HarnessDriver {
  readonly driverKind = "claude" as const;
  readonly capabilities: DriverCapabilities = CLAUDE_DRIVER_CAPABILITIES;

  private readonly binaryPath: string;
  private readonly claudeConfigDir: string;
  private readonly workspaceRoot: string;
  private readonly baseEnv?: NodeJS.ProcessEnv;
  private readonly extraAllowedEnv?: ReadonlyArray<string>;
  private readonly queryFn: ClaudeQueryFn;
  private readonly probeCliVersionFn?: ClaudeDriverOptions["probeCliVersionFn"];
  private readonly usageLimitsTimeoutMs: number;
  private readonly usageLimitsCache: UsageLimitsCache;
  private scopedLimitNames: ClaudeScopedLimitNames = { overageIncluded: undefined };
  private readonly log?: ClaudeDriverOptions["log"];

  private listener: DriverEventListener | undefined;
  private readonly activeTurnsByRunId = new Map<string, ActiveClaudeTurn>();
  private readonly pendingRequests = new Map<string, PendingClaudeRequest>();

  constructor(options: ClaudeDriverOptions) {
    this.binaryPath = options.binaryPath?.trim() || "claude";
    this.claudeConfigDir = resolveClaudeConfigDir({
      ...(options.claudeConfigDir ? { claudeConfigDir: options.claudeConfigDir } : {}),
      ...(options.stateDir ? { stateDir: options.stateDir } : {}),
      ...(options.baseEnv ? { sourceEnv: options.baseEnv } : {}),
    });
    this.workspaceRoot = options.workspaceRoot;
    this.baseEnv = options.baseEnv;
    this.extraAllowedEnv = options.extraAllowedEnv;
    this.queryFn =
      options.queryFn ??
      ((params) =>
        sdkQuery({
          prompt: params.prompt,
          ...(params.options ? { options: params.options } : {}),
        }));
    this.probeCliVersionFn = options.probeCliVersionFn;
    this.usageLimitsTimeoutMs = Math.max(
      500,
      options.usageLimitsTimeoutMs ?? CLAUDE_USAGE_PROBE_TIMEOUT_MS,
    );
    this.usageLimitsCache = new UsageLimitsCache({
      ...(options.usageLimitsCacheTtlMs !== undefined
        ? { ttlMs: options.usageLimitsCacheTtlMs }
        : {}),
    });
    this.log = options.log;
  }

  setEventListener(listener: DriverEventListener): void {
    this.listener = listener;
  }

  async ensureSession(): Promise<void> {
    await fs.mkdir(this.workspaceRoot, { recursive: true });
    await fs.mkdir(this.claudeConfigDir, { recursive: true });
  }

  async probe(): Promise<ProviderSnapshot> {
    const now = Date.now();
    const childEnv = buildClaudeChildEnv({
      ...(this.baseEnv ? { sourceEnv: this.baseEnv } : {}),
      claudeConfigDir: this.claudeConfigDir,
      ...(this.extraAllowedEnv ? { extraAllowedEnv: this.extraAllowedEnv } : {}),
    });

    const version = await this.probeCliVersion(childEnv);
    if (!version) {
      return {
        driverKind: "claude",
        instanceKey: "default",
        displayName: "Claude",
        enabled: true,
        status: "unavailable",
        authStatus: "unknown",
        capabilities: this.capabilities,
        models: [],
        updatedAt: now,
      };
    }

    const initProbe = await this.probeSdkInitialization(childEnv);
    const authStatus = initProbe.authStatus ?? (await this.detectAuthStatus(childEnv));
    const srcEnv = this.baseEnv ?? process.env;
    const inheritedWorkspaceCred = Boolean(
      asString(srcEnv.ANTHROPIC_API_KEY) ||
        asString(srcEnv.ANTHROPIC_AUTH_TOKEN) ||
        asString(srcEnv.CLAUDE_CODE_OAUTH_TOKEN) ||
        srcEnv.CLAUDE_CODE_USE_BEDROCK === "1" ||
        srcEnv.CLAUDE_CODE_USE_VERTEX === "1" ||
        srcEnv.CLAUDE_CODE_USE_FOUNDRY === "1",
    );
    const hasManagedKey = Boolean(readManagedClaudeApiKey(this.claudeConfigDir));
    const authSource: ProviderAuthSource =
      hasManagedKey && !inheritedWorkspaceCred
        ? "managed_store"
        : authStatus === "authenticated"
          ? "workspace_env"
          : "none";
    const probeCaps: DriverCapabilities = {
      ...this.capabilities,
      ...(this.claudeConfigDir ? { authEnv: { CLAUDE_CONFIG_DIR: this.claudeConfigDir } } : {}),
      authMethods: hasManagedKey ? ["api_key", "sign_out"] : ["api_key"],
      authSource,
    };

    let usageLimits: ProviderUsageLimitsSnapshot | undefined;
    if (authStatus === "authenticated") {
      usageLimits = initProbe.usageLimits ?? this.usageLimitsCache.peek();
      if (!usageLimits && (hasManagedKey || asString(srcEnv.ANTHROPIC_API_KEY))) {
        usageLimits = makeUnavailableUsageLimits({
          checkedAt: new Date().toISOString(),
          reason: "unsupported",
          message: CLAUDE_USAGE_API_KEY_MESSAGE,
        });
      }
    } else {
      this.usageLimitsCache.clear();
      this.scopedLimitNames = { overageIncluded: undefined };
    }

    return {
      driverKind: "claude",
      instanceKey: "default",
      displayName: "Claude",
      enabled: true,
      status: "ready",
      version,
      authStatus,
      capabilities: probeCaps,
      models: initProbe.models,
      ...(usageLimits ? { usageLimits } : {}),
      updatedAt: Date.now(),
    };
  }

  async refreshAfterAuthChange(): Promise<void> {
    this.usageLimitsCache.clear();
    this.scopedLimitNames = { overageIncluded: undefined };
  }

  getAuthRuntimeConfig(): DriverAuthRuntimeConfig {
    return {
      driverKind: "claude",
      binaryPath: this.binaryPath,
      childEnv: buildClaudeChildEnv({
        ...(this.baseEnv ? { sourceEnv: this.baseEnv } : {}),
        claudeConfigDir: this.claudeConfigDir,
        ...(this.extraAllowedEnv ? { extraAllowedEnv: this.extraAllowedEnv } : {}),
      }),
      workspaceRoot: this.workspaceRoot,
      claudeConfigDir: this.claudeConfigDir,
    };
  }

  private async probeSdkInitialization(
    childEnv: NodeJS.ProcessEnv,
  ): Promise<{
    readonly models: AgentProviderModel[];
    readonly authStatus?: AgentProviderAuthStatus;
    readonly usageLimits?: ProviderUsageLimitsSnapshot;
  }> {
    const abortController = new AbortController();
    const idlePrompt: AsyncIterable<SDKUserMessage> = {
      [Symbol.asyncIterator]() {
        return {
          next: () =>
            new Promise<IteratorResult<SDKUserMessage>>((resolve) => {
              if (abortController.signal.aborted) {
                resolve({ done: true, value: undefined });
                return;
              }
              abortController.signal.addEventListener(
                "abort",
                () => resolve({ done: true, value: undefined }),
                { once: true },
              );
            }),
        };
      },
    };

    let handle: ClaudeQueryHandle | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      handle = this.queryFn({
        prompt: idlePrompt,
        options: {
          cwd: this.workspaceRoot,
          pathToClaudeCodeExecutable: this.binaryPath,
          permissionMode: "default",
          env: childEnv,
          abortController,
        },
      });
      if (typeof handle.initializationResult !== "function") {
        return { models: [] };
      }
      const timeoutPromise = new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error("Claude SDK initialization probe timed out")),
          CLAUDE_PROBE_INIT_TIMEOUT_MS,
        );
      });
      const initRaw = await Promise.race([handle.initializationResult(), timeoutPromise]);
      if (!isRecord(initRaw)) {
        return { models: [] };
      }
      const models = parseClaudeInitModels(initRaw.models);
      const authStatus: AgentProviderAuthStatus | undefined = isClaudeAccountAuthenticated(
        initRaw.account,
      )
        ? "authenticated"
        : undefined;

      let usageLimits: ProviderUsageLimitsSnapshot | undefined;
      if (
        authStatus === "authenticated" &&
        typeof handle.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET === "function"
      ) {
        const usageFn = handle.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET.bind(handle);
        const cacheKey = isRecord(initRaw.account)
          ? `${asString(initRaw.account.email) ?? ""}:${asString(initRaw.account.tokenSource) ?? ""}:${asString(initRaw.account.apiKeySource) ?? ""}`
          : "claude";
        usageLimits = await this.usageLimitsCache.getOrProbe(async () => {
          const checkedAt = new Date().toISOString();
          let usageTimer: ReturnType<typeof setTimeout> | undefined;
          try {
            const rawUsage = await Promise.race([
              usageFn({ skipBehaviors: true }),
              new Promise<never>((_, reject) => {
                usageTimer = setTimeout(
                  () => reject(new Error("Claude usage probe timed out")),
                  this.usageLimitsTimeoutMs,
                );
              }),
            ]);
            const parsed = parseClaudeUsageResponse(rawUsage, checkedAt);
            this.scopedLimitNames = parsed.names;
            return parsed.limits;
          } catch (usageErr) {
            this.log?.("debug", "Claude usage probe failed", {
              error: redactSecrets(usageErr instanceof Error ? usageErr.message : String(usageErr)),
            });
            return makeUnavailableUsageLimits({
              checkedAt,
              reason: "probe_failed",
              message: CLAUDE_USAGE_FAILED_MESSAGE,
            });
          } finally {
            if (usageTimer) {
              clearTimeout(usageTimer);
            }
          }
        }, { key: cacheKey });
      }

      return {
        models,
        ...(authStatus ? { authStatus } : {}),
        ...(usageLimits ? { usageLimits } : {}),
      };
    } catch (err) {
      this.log?.("debug", "Claude SDK initialization probe did not return models; using provider default", {
        error: redactSecrets(err instanceof Error ? err.message : String(err)),
      });
      return { models: [] };
    } finally {
      if (timer) {
        clearTimeout(timer);
      }
      abortController.abort();
      try {
        handle?.close();
      } catch {
        // ignore close errors
      }
    }
  }

  async startTurn(
    params: StartTurnParams,
  ): Promise<{ readonly nativeThreadId?: string; readonly nativeTurnId?: string }> {
    // Register turn synchronously BEFORE any await so concurrent interruptTurn / unloadThread is captured
    const ctx: ActiveClaudeTurn = {
      runId: params.runId,
      threadId: params.threadId,
      cwd: params.cwd,
      ...(params.nativeThreadId ? { nativeThreadId: params.nativeThreadId } : {}),
      settled: false,
      startedEmitted: false,
      hasStreamedOutput: false,
      streamedTextInCurrentMessage: false,
      interruptRequested: false,
      autoApproveRemainingTools: false,
      recoveredFromLostSession: false,
      assistantMessageSeq: 0,
      pendingUserMessageUuids: [],
      lastQueuedTurnCount: 0,
      accumulatedText: "",
      abortController: new AbortController(),
      inputQueue: new AsyncPushQueue<SDKUserMessage>(),
      streamingBlocks: new Map(),
      seenToolNames: new Map(),
      seenToolArgs: new Map(),
      emittedAssistantTextIds: new Set(),
    };

    this.activeTurnsByRunId.set(params.runId, ctx);

    try {
      await this.ensureSession();
    } catch (err) {
      this.activeTurnsByRunId.delete(params.runId);
      throw err;
    }

    const loopPromise = this.runTurnLoop(ctx, params).finally(() => {
      this.activeTurnsByRunId.delete(ctx.runId);
    });
    ctx.loopPromise = loopPromise;

    return {
      ...(params.nativeThreadId ? { nativeThreadId: params.nativeThreadId } : {}),
    };
  }

  async steerTurn(params: SteerTurnParams): Promise<void> {
    const ctx = this.activeTurnsByRunId.get(params.runId);
    if (!ctx || ctx.settled || ctx.inputQueue.isClosed()) {
      throw new Error(`Claude turn for run "${params.runId}" is not active or cannot accept input`);
    }
    const uuid = crypto.randomUUID();
    const pushed = ctx.inputQueue.push(makeUserMessage(params.message, ctx.nativeThreadId ?? "", uuid));
    if (!pushed) {
      throw new Error(`Claude input stream for run "${params.runId}" is closed`);
    }
    ctx.pendingUserMessageUuids.push(uuid);
  }

  async interruptTurn(params: InterruptTurnParams): Promise<void> {
    const ctx = this.activeTurnsByRunId.get(params.runId);
    if (!ctx || ctx.settled) {
      return;
    }
    ctx.interruptRequested = true;
    ctx.interruptReason = params.reason ?? "user_interrupted";

    // Unblock any pending canUseTool promises immediately so the SDK stream cannot hang
    this.expirePendingRequestsForRun(ctx.runId, ctx.interruptReason);
    ctx.inputQueue.close();

    const handle = ctx.queryHandle;
    if (handle && typeof handle.interrupt === "function") {
      try {
        await handle.interrupt();
      } catch (err) {
        this.log?.("debug", "Claude query.interrupt() threw during interruptTurn", {
          runId: ctx.runId,
          error: redactSecrets(err instanceof Error ? err.message : String(err)),
        });
      }
    }

    if (!ctx.abortController.signal.aborted) {
      ctx.abortController.abort(new Error(ctx.interruptReason));
    }
  }

  async respondRequest(params: RespondRequestParams): Promise<void> {
    const key = pendingRequestKey(params.runId, params.nativeRequestId);
    const pending = this.pendingRequests.get(key);
    if (!pending) {
      throw new Error(
        `No pending Claude request "${params.nativeRequestId}" for run "${params.runId}"`,
      );
    }
    if (pending.threadId !== params.threadId) {
      throw new Error(
        `Thread mismatch for Claude request "${params.nativeRequestId}": expected "${pending.threadId}", got "${params.threadId}"`,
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
    pending.resolve(params);
  }

  async unloadThread(params: UnloadThreadParams): Promise<void> {
    const matchingTurns = [...this.activeTurnsByRunId.values()].filter(
      (ctx) =>
        ctx.threadId === params.threadId ||
        (params.nativeThreadId !== undefined && ctx.nativeThreadId === params.nativeThreadId),
    );
    for (const ctx of matchingTurns) {
      await this.interruptTurn({
        runId: ctx.runId,
        threadId: ctx.threadId,
        reason: "thread_unloaded",
      });
    }
    await Promise.allSettled(matchingTurns.map((ctx) => ctx.loopPromise));
  }

  async generateTitle(params: GenerateTitleParams): Promise<string> {
    return fallbackTitleFromPrompt(params.promptExcerpt);
  }

  async dispose(): Promise<void> {
    await this.shutdown();
  }

  async shutdown(): Promise<void> {
    const activeTurns = [...this.activeTurnsByRunId.values()];
    for (const ctx of activeTurns) {
      ctx.interruptRequested = true;
      ctx.interruptReason = "driver_shutdown";
      this.expirePendingRequestsForRun(ctx.runId, "driver_shutdown");
      ctx.inputQueue.close();
      if (!ctx.abortController.signal.aborted) {
        ctx.abortController.abort(new Error("Claude driver shutting down"));
      }
      try {
        ctx.queryHandle?.close();
      } catch {
        // best effort
      }
    }
    await Promise.allSettled(activeTurns.map((ctx) => ctx.loopPromise));
    this.activeTurnsByRunId.clear();
    this.pendingRequests.clear();
  }

  private async runTurnLoop(ctx: ActiveClaudeTurn, params: StartTurnParams): Promise<void> {
    const childEnv = buildClaudeChildEnv({
      ...(this.baseEnv ? { sourceEnv: this.baseEnv } : {}),
      claudeConfigDir: this.claudeConfigDir,
      ...(this.extraAllowedEnv ? { extraAllowedEnv: this.extraAllowedEnv } : {}),
    });

    const permissionMapping = mapClaudePermissionMode(params.interactionMode, params.runtimeMode);

    let attemptResume = Boolean(params.nativeThreadId);
    let attempt = 0;

    while (attempt < 2) {
      attempt += 1;

      if (ctx.interruptRequested) {
        this.finalizeTurn(ctx, {
          kind: "run.interrupted",
          thread_id: ctx.threadId,
          run_id: ctx.runId,
          ...(ctx.nativeThreadId ? { native_thread_id: ctx.nativeThreadId } : {}),
          data: {
            ...(ctx.interruptReason ? { reason: ctx.interruptReason } : {}),
          },
        });
        return;
      }

      const isFreshSession = !attemptResume;
      const effectivePrompt =
        isFreshSession && params.handoff
          ? formatHandoffPromptPrefix(params.handoff, params.prompt)
          : params.prompt;

      if (attempt > 1) {
        ctx.inputQueue = new AsyncPushQueue<SDKUserMessage>();
        ctx.abortController = new AbortController();
        ctx.streamingBlocks.clear();
        ctx.nativeThreadId = undefined;
        ctx.pendingUserMessageUuids.length = 0;
        ctx.lastQueuedTurnCount = 0;
        ctx.lastSuccessResult = undefined;
        ctx.accumulatedUsage = undefined;
        ctx.accumulatedText = "";
      }

      const initialUuid = crypto.randomUUID();
      ctx.pendingUserMessageUuids.push(initialUuid);
      ctx.inputQueue.push(
        makeUserMessage(effectivePrompt, attemptResume ? params.nativeThreadId : "", initialUuid),
      );

      const sdkOptions: ClaudeSdkOptions = {
        cwd: params.cwd,
        pathToClaudeCodeExecutable: this.binaryPath,
        env: childEnv,
        includePartialMessages: true,
        abortController: ctx.abortController,
        permissionMode: permissionMapping.permissionMode,
        ...(permissionMapping.allowDangerouslySkipPermissions
          ? { allowDangerouslySkipPermissions: true }
          : {}),
        ...(params.model ? { model: params.model } : {}),
        ...(params.reasoningEffort &&
        (params.reasoningEffort === "low" ||
          params.reasoningEffort === "medium" ||
          params.reasoningEffort === "high" ||
          params.reasoningEffort === "xhigh" ||
          params.reasoningEffort === "max")
          ? { effort: params.reasoningEffort }
          : params.reasoningEffort === "minimal"
            ? { effort: "low" as const }
            : {}),
        ...(attemptResume && params.nativeThreadId ? { resume: params.nativeThreadId } : {}),
        ...(params.mcp
          ? {
              systemPrompt: {
                type: "preset" as const,
                preset: "claude_code" as const,
                append: BETTERMOST_COWORK_INSTRUCTIONS,
              },
              mcpServers: {
                [params.mcp.serverName]: {
                  type: "http" as const,
                  url: params.mcp.url,
                  headers: {
                    Authorization: `Bearer ${params.mcp.bearerToken}`,
                  },
                },
              },
              mcpServersDelivery: "initialize" as const,
            }
          : {}),
        canUseTool: this.createCanUseToolCallback(ctx),
      };

      let handle: ClaudeQueryHandle;
      try {
        handle = this.queryFn({
          prompt: ctx.inputQueue,
          options: sdkOptions,
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (attemptResume && isSessionNotFoundMessage(message) && attempt === 1) {
          ctx.recoveredFromLostSession = true;
          ctx.previousNativeThreadId = params.nativeThreadId;
          attemptResume = false;
          continue;
        }
        this.finalizeTurn(ctx, {
          kind: "run.failed",
          thread_id: ctx.threadId,
          run_id: ctx.runId,
          ...(ctx.nativeThreadId ? { native_thread_id: ctx.nativeThreadId } : {}),
          data: {
            error_code: "claude_start_failed",
            error_message: redactSecrets(message),
          },
        });
        return;
      }

      ctx.queryHandle = handle;

      // Handle deferred interrupt that arrived before queryHandle was assigned
      if (ctx.interruptRequested) {
        try {
          await handle.interrupt?.();
        } catch {
          // ignore
        }
        if (!ctx.abortController.signal.aborted) {
          ctx.abortController.abort(new Error(ctx.interruptReason ?? "user_interrupted"));
        }
      }

      let shouldRetryFreshSession = false;

      try {
        for await (const rawMessage of handle) {
          if (ctx.settled) {
            break;
          }
          const outcome = this.handleSdkMessage(ctx, rawMessage, attemptResume);
          if (outcome === "retry_fresh_session") {
            shouldRetryFreshSession = true;
            ctx.recoveredFromLostSession = true;
            ctx.previousNativeThreadId = params.nativeThreadId;
            ctx.inputQueue.close();
            try {
              handle.close();
            } catch {
              // ignore
            }
            break;
          }
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (
          attemptResume &&
          !ctx.hasStreamedOutput &&
          !ctx.interruptRequested &&
          isSessionNotFoundMessage(message) &&
          attempt === 1
        ) {
          shouldRetryFreshSession = true;
          ctx.recoveredFromLostSession = true;
          ctx.previousNativeThreadId = params.nativeThreadId;
        } else if (!ctx.settled) {
          if (ctx.interruptRequested || ctx.abortController.signal.aborted) {
            this.finalizeTurn(ctx, {
              kind: "run.interrupted",
              thread_id: ctx.threadId,
              run_id: ctx.runId,
              ...(ctx.nativeThreadId ? { native_thread_id: ctx.nativeThreadId } : {}),
              data: {
                ...(ctx.interruptReason ? { reason: ctx.interruptReason } : {}),
              },
            });
          } else {
            this.finalizeTurn(ctx, {
              kind: "run.failed",
              thread_id: ctx.threadId,
              run_id: ctx.runId,
              ...(ctx.nativeThreadId ? { native_thread_id: ctx.nativeThreadId } : {}),
              data: {
                error_code: "claude_stream_error",
                error_message: redactSecrets(message),
              },
            });
          }
          return;
        }
      } finally {
        ctx.inputQueue.close();
        if (ctx.queryHandle === handle) {
          ctx.queryHandle = undefined;
        }
        try {
          handle.close();
        } catch {
          // ignore
        }
      }

      if (shouldRetryFreshSession && attempt === 1) {
        attemptResume = false;
        continue;
      }

      // If stream ended cleanly without reaching final settlement:
      // - If interrupted -> run.interrupted
      // - If any accepted steer remained unanswered (pendingUserMessageUuids or queued_turn_count > 0) -> run.failed (#5)
      // - If a non-error result settled all prompts -> run.completed
      // - Otherwise (unexpected EOF without any result message) -> run.failed (#14)
      if (!ctx.settled) {
        if (ctx.interruptRequested || ctx.abortController.signal.aborted) {
          this.finalizeTurn(ctx, {
            kind: "run.interrupted",
            thread_id: ctx.threadId,
            run_id: ctx.runId,
            ...(ctx.nativeThreadId ? { native_thread_id: ctx.nativeThreadId } : {}),
            data: {
              ...(ctx.interruptReason ? { reason: ctx.interruptReason } : {}),
              ...(ctx.accumulatedUsage ? { usage: ctx.accumulatedUsage } : {}),
            },
          });
        } else if (
          ctx.lastSuccessResult &&
          (ctx.pendingUserMessageUuids.length > 0 || ctx.lastQueuedTurnCount > 0)
        ) {
          this.finalizeTurn(ctx, {
            kind: "run.failed",
            thread_id: ctx.threadId,
            run_id: ctx.runId,
            ...(ctx.nativeThreadId ? { native_thread_id: ctx.nativeThreadId } : {}),
            data: {
              error_code: "claude_steer_incomplete",
              error_message:
                "Claude stream ended before completing all accepted steering messages",
              ...(ctx.accumulatedUsage ? { usage: ctx.accumulatedUsage } : {}),
            },
          });
        } else if (ctx.lastSuccessResult) {
          this.finalizeTurn(ctx, {
            kind: "run.completed",
            thread_id: ctx.threadId,
            run_id: ctx.runId,
            ...(ctx.nativeThreadId ? { native_thread_id: ctx.nativeThreadId } : {}),
            data: {
              ...(ctx.accumulatedUsage ? { usage: ctx.accumulatedUsage } : {}),
              ...(ctx.lastSuccessResult.finalText !== undefined
                ? { final_text: ctx.lastSuccessResult.finalText }
                : {}),
            },
          });
        } else {
          this.finalizeTurn(ctx, {
            kind: "run.failed",
            thread_id: ctx.threadId,
            run_id: ctx.runId,
            ...(ctx.nativeThreadId ? { native_thread_id: ctx.nativeThreadId } : {}),
            data: {
              error_code: "claude_unexpected_eof",
              error_message: "Claude stream ended unexpectedly before producing a final result",
              ...(ctx.accumulatedUsage ? { usage: ctx.accumulatedUsage } : {}),
            },
          });
        }
      }
      return;
    }
  }

  private handleSdkMessage(
    ctx: ActiveClaudeTurn,
    rawMessage: unknown,
    attemptingResume: boolean,
  ): "continue" | "retry_fresh_session" {
    if (!isRecord(rawMessage)) {
      return "continue";
    }

    const sessionId = asString(rawMessage.session_id);
    if (sessionId && !ctx.nativeThreadId) {
      ctx.nativeThreadId = sessionId;
    }

    const msgType = asString(rawMessage.type);

    if (msgType === "system") {
      if (sessionId) {
        ctx.nativeThreadId = sessionId;
      }
      if (!ctx.startedEmitted) {
        this.emitRunStarted(ctx);
      }
      return "continue";
    }

    if (msgType === "stream_event") {
      if (!ctx.startedEmitted) {
        this.emitRunStarted(ctx);
      }
      this.handleStreamEvent(ctx, rawMessage.event);
      return "continue";
    }

    if (msgType === "assistant") {
      if (!ctx.startedEmitted) {
        this.emitRunStarted(ctx);
      }
      this.handleAssistantMessage(ctx, rawMessage);
      return "continue";
    }

    if (msgType === "user") {
      this.handleUserToolResults(ctx, rawMessage);
      return "continue";
    }

    if (msgType === "rate_limit_event") {
      const windows = parseClaudeRateLimitEvent(rawMessage.rate_limit_info, this.scopedLimitNames);
      if (windows.length > 0) {
        this.usageLimitsCache.applyLiveUpdate(windows, "claude");
      }
      return "continue";
    }

    if (msgType === "result") {
      const subtype = asString(rawMessage.subtype);
      const terminalReason = asString(rawMessage.terminal_reason);
      const isError = rawMessage.is_error === true || subtype !== "success";
      const errors = Array.isArray(rawMessage.errors)
        ? rawMessage.errors.filter((e): e is string => typeof e === "string")
        : [];
      const resultText = typeof rawMessage.result === "string" ? rawMessage.result : undefined;
      const errorMessage =
        errors.join("; ") ||
        (isError && resultText ? resultText : undefined) ||
        (subtype && subtype !== "success" ? `Claude turn ended with ${subtype}` : "Claude turn failed");

      if (
        isError &&
        attemptingResume &&
        !ctx.hasStreamedOutput &&
        !ctx.interruptRequested &&
        isSessionNotFoundMessage(errorMessage)
      ) {
        return "retry_fresh_session";
      }

      if (!ctx.startedEmitted) {
        this.emitRunStarted(ctx);
      }

      const usage = extractTokenUsage(rawMessage.usage);
      ctx.accumulatedUsage = mergeTokenUsage(ctx.accumulatedUsage, usage);
      const totalUsage = ctx.accumulatedUsage;

      if (ctx.interruptRequested || isAbortedTerminalReason(terminalReason)) {
        ctx.inputQueue.close();
        this.finalizeTurn(ctx, {
          kind: "run.interrupted",
          thread_id: ctx.threadId,
          run_id: ctx.runId,
          ...(ctx.nativeThreadId ? { native_thread_id: ctx.nativeThreadId } : {}),
          data: {
            ...(ctx.interruptReason || terminalReason
              ? { reason: ctx.interruptReason ?? terminalReason }
              : {}),
            ...(totalUsage ? { usage: totalUsage } : {}),
          },
        });
        return "continue";
      }

      if (isError || isFailureTerminalReason(terminalReason)) {
        ctx.inputQueue.close();
        this.finalizeTurn(ctx, {
          kind: "run.failed",
          thread_id: ctx.threadId,
          run_id: ctx.runId,
          ...(ctx.nativeThreadId ? { native_thread_id: ctx.nativeThreadId } : {}),
          data: {
            error_code:
              terminalReason && isFailureTerminalReason(terminalReason)
                ? terminalReason
                : subtype && subtype !== "success"
                  ? subtype
                  : "claude_turn_failed",
            error_message: redactSecrets(
              isError ? errorMessage : `Claude turn stopped with terminal_reason=${terminalReason}`,
            ),
            ...(totalUsage ? { usage: totalUsage } : {}),
          },
        });
        return "continue";
      }

      // Consume user message UUIDs answered by this result (#2)
      const consumedUuids = Array.isArray(rawMessage.user_message_uuids)
        ? rawMessage.user_message_uuids.filter((u): u is string => typeof u === "string")
        : [];
      const singleUuid = asString(rawMessage.user_message_uuid);
      if (consumedUuids.length > 0) {
        for (const consumed of consumedUuids) {
          const idx = ctx.pendingUserMessageUuids.indexOf(consumed);
          if (idx !== -1) ctx.pendingUserMessageUuids.splice(idx, 1);
        }
      } else if (singleUuid) {
        const idx = ctx.pendingUserMessageUuids.indexOf(singleUuid);
        if (idx !== -1) ctx.pendingUserMessageUuids.splice(idx, 1);
      } else if (ctx.pendingUserMessageUuids.length > 0) {
        ctx.pendingUserMessageUuids.shift();
      }

      const queuedTurnCount =
        typeof rawMessage.queued_turn_count === "number" ? rawMessage.queued_turn_count : 0;
      ctx.lastQueuedTurnCount = queuedTurnCount;

      const completeFinalText = ctx.accumulatedText || resultText;
      ctx.lastSuccessResult = { ...(completeFinalText !== undefined ? { finalText: completeFinalText } : {}) };

      // Keep the input queue open until all accepted steer turns have produced their result (#2)
      if (ctx.pendingUserMessageUuids.length > 0 || queuedTurnCount > 0) {
        return "continue";
      }

      ctx.inputQueue.close();
      this.finalizeTurn(ctx, {
        kind: "run.completed",
        thread_id: ctx.threadId,
        run_id: ctx.runId,
        ...(ctx.nativeThreadId ? { native_thread_id: ctx.nativeThreadId } : {}),
        data: {
          ...(totalUsage ? { usage: totalUsage } : {}),
          ...(completeFinalText !== undefined ? { final_text: completeFinalText } : {}),
        },
      });
      return "continue";
    }

    return "continue";
  }

  private handleStreamEvent(ctx: ActiveClaudeTurn, rawEvent: unknown): void {
    if (!isRecord(rawEvent)) {
      return;
    }
    const eventType = asString(rawEvent.type);
    const index = typeof rawEvent.index === "number" ? rawEvent.index : -1;

    switch (eventType) {
      case "message_start": {
        ctx.streamedTextInCurrentMessage = false;
        ctx.assistantMessageSeq += 1;
        const msgObj = isRecord(rawEvent.message) ? rawEvent.message : undefined;
        ctx.currentMessageId = asString(msgObj?.id);
        return;
      }

      case "content_block_start": {
        const block = isRecord(rawEvent.content_block) ? rawEvent.content_block : undefined;
        if (!block || index < 0) return;
        const blockType = asString(block.type);
        if (blockType === "thinking") {
          ctx.streamingBlocks.set(index, {
            type: "thinking",
            text: typeof block.thinking === "string" ? block.thinking : "",
            jsonInput: "",
          });
        } else if (blockType === "tool_use") {
          const toolId = asString(block.id) ?? `tool_${ctx.runId}_${index}`;
          const toolName = asString(block.name) ?? "tool";
          ctx.seenToolNames.set(toolId, toolName);
          ctx.streamingBlocks.set(index, {
            type: "tool_use",
            id: toolId,
            name: toolName,
            text: "",
            jsonInput: "",
          });
          ctx.hasStreamedOutput = true;
          this.emit({
            kind: "item.upsert",
            thread_id: ctx.threadId,
            run_id: ctx.runId,
            ...(ctx.nativeThreadId ? { native_thread_id: ctx.nativeThreadId } : {}),
            data: {
              native_item_id: toolId,
              kind: "tool_call" satisfies AgentTurnItemKind,
              status: "running" satisfies AgentTurnItemStatus,
              title: toolName,
              payload: {
                tool_name: toolName,
                ...(isRecord(block.input) ? { arguments: redactObject(block.input) } : {}),
              },
            },
          });
        } else if (blockType === "text") {
          ctx.streamingBlocks.set(index, {
            type: "text",
            text: "",
            jsonInput: "",
          });
        }
        return;
      }

      case "content_block_delta": {
        const delta = isRecord(rawEvent.delta) ? rawEvent.delta : undefined;
        if (!delta) return;
        const deltaType = asString(delta.type);

        if (deltaType === "text_delta") {
          const text = typeof delta.text === "string" ? delta.text : "";
          if (text.length === 0) return;
          ctx.hasStreamedOutput = true;
          ctx.streamedTextInCurrentMessage = true;
          ctx.accumulatedText += text;
          const blockState = ctx.streamingBlocks.get(index);
          if (blockState) {
            blockState.text += text;
          }
          this.emit({
            kind: "text.delta",
            thread_id: ctx.threadId,
            run_id: ctx.runId,
            ...(ctx.nativeThreadId ? { native_thread_id: ctx.nativeThreadId } : {}),
            data: { delta: text },
          });
          return;
        }

        if (deltaType === "thinking_delta") {
          const thinking = typeof delta.thinking === "string" ? delta.thinking : "";
          if (thinking.length === 0) return;
          ctx.hasStreamedOutput = true;
          let blockState = ctx.streamingBlocks.get(index);
          if (!blockState && index >= 0) {
            blockState = { type: "thinking", text: "", jsonInput: "" };
            ctx.streamingBlocks.set(index, blockState);
          }
          if (blockState) {
            blockState.text += thinking;
          }
          this.emit({
            kind: "reasoning.delta",
            thread_id: ctx.threadId,
            run_id: ctx.runId,
            ...(ctx.nativeThreadId ? { native_thread_id: ctx.nativeThreadId } : {}),
            data: { delta: thinking },
          });
          return;
        }

        if (deltaType === "signature_delta") {
          const signature = asString(delta.signature);
          const blockState = ctx.streamingBlocks.get(index);
          if (blockState && signature) {
            blockState.signature = `${blockState.signature ?? ""}${signature}`;
          }
          return;
        }

        if (deltaType === "input_json_delta") {
          const partialJson = typeof delta.partial_json === "string" ? delta.partial_json : "";
          const blockState = ctx.streamingBlocks.get(index);
          if (blockState && blockState.type === "tool_use") {
            blockState.jsonInput += partialJson;
          }
          return;
        }
        return;
      }

      case "content_block_stop": {
        const blockState = ctx.streamingBlocks.get(index);
        if (!blockState) return;
        ctx.streamingBlocks.delete(index);

        if (blockState.type === "thinking") {
          this.emit({
            kind: "reasoning.done",
            thread_id: ctx.threadId,
            run_id: ctx.runId,
            ...(ctx.nativeThreadId ? { native_thread_id: ctx.nativeThreadId } : {}),
            data: {
              summary: blockState.text,
              ...(blockState.signature ? { signature: blockState.signature } : {}),
            },
          });
          const msgKey = ctx.currentMessageId || `m${ctx.assistantMessageSeq}`;
          this.emit({
            kind: "item.upsert",
            thread_id: ctx.threadId,
            run_id: ctx.runId,
            ...(ctx.nativeThreadId ? { native_thread_id: ctx.nativeThreadId } : {}),
            data: {
              native_item_id: `thinking_${ctx.runId}_${msgKey}_${index}`,
              kind: "reasoning" satisfies AgentTurnItemKind,
              status: "completed" satisfies AgentTurnItemStatus,
              title: "Reasoning",
              payload: {
                summary: blockState.text,
                text: blockState.text,
                ...(blockState.signature ? { signature: blockState.signature } : {}),
              },
            },
          });
        } else if (blockState.type === "tool_use" && blockState.id && blockState.jsonInput) {
          let parsedArgs: unknown;
          try {
            parsedArgs = JSON.parse(blockState.jsonInput);
          } catch {
            parsedArgs = blockState.jsonInput;
          }
          const redactedArgs = redactObject(parsedArgs);
          ctx.seenToolArgs.set(blockState.id, redactedArgs);
          this.emit({
            kind: "item.upsert",
            thread_id: ctx.threadId,
            run_id: ctx.runId,
            ...(ctx.nativeThreadId ? { native_thread_id: ctx.nativeThreadId } : {}),
            data: {
              native_item_id: blockState.id,
              kind: "tool_call" satisfies AgentTurnItemKind,
              status: "running" satisfies AgentTurnItemStatus,
              title: blockState.name ?? "tool",
              payload: {
                tool_name: blockState.name ?? "tool",
                arguments: redactedArgs,
              },
            },
          });
        }
        return;
      }

      default:
        return;
    }
  }

  private handleAssistantMessage(ctx: ActiveClaudeTurn, rawMessage: Record<string, unknown>): void {
    const message = isRecord(rawMessage.message) ? rawMessage.message : undefined;
    if (!message || !Array.isArray(message.content)) {
      return;
    }
    const messageId = asString(message.id) ?? asString(rawMessage.uuid);

    for (let blockIdx = 0; blockIdx < message.content.length; blockIdx++) {
      const block = message.content[blockIdx];
      if (!isRecord(block)) continue;
      const blockType = asString(block.type);

      if (blockType === "tool_use") {
        const toolId = asString(block.id);
        const toolName = asString(block.name) ?? "tool";
        if (!toolId) continue;
        const redactedArgs = redactObject(block.input ?? {});
        ctx.seenToolNames.set(toolId, toolName);
        ctx.seenToolArgs.set(toolId, redactedArgs);
        ctx.hasStreamedOutput = true;
        this.emit({
          kind: "item.upsert",
          thread_id: ctx.threadId,
          run_id: ctx.runId,
          ...(ctx.nativeThreadId ? { native_thread_id: ctx.nativeThreadId } : {}),
          data: {
            native_item_id: toolId,
            kind: "tool_call" satisfies AgentTurnItemKind,
            status: "running" satisfies AgentTurnItemStatus,
            title: toolName,
            payload: {
              tool_name: toolName,
              arguments: redactedArgs,
            },
          },
        });
      } else if (blockType === "text" && typeof block.text === "string" && block.text.length > 0) {
        const textBlockKey = messageId ? `${messageId}:${blockIdx}` : undefined;
        if (
          !ctx.streamedTextInCurrentMessage &&
          (!textBlockKey || !ctx.emittedAssistantTextIds.has(textBlockKey))
        ) {
          if (textBlockKey) {
            ctx.emittedAssistantTextIds.add(textBlockKey);
          }
          ctx.hasStreamedOutput = true;
          ctx.accumulatedText += block.text;
          this.emit({
            kind: "text.delta",
            thread_id: ctx.threadId,
            run_id: ctx.runId,
            ...(ctx.nativeThreadId ? { native_thread_id: ctx.nativeThreadId } : {}),
            data: { delta: block.text },
          });
        }
      }
    }
    ctx.streamedTextInCurrentMessage = false;
  }

  private handleUserToolResults(ctx: ActiveClaudeTurn, rawMessage: Record<string, unknown>): void {
    const message = isRecord(rawMessage.message) ? rawMessage.message : undefined;
    if (!message || !Array.isArray(message.content)) {
      return;
    }

    for (const block of message.content) {
      if (!isRecord(block) || block.type !== "tool_result") continue;
      const toolUseId = asString(block.tool_use_id);
      if (!toolUseId) continue;
      const toolName = ctx.seenToolNames.get(toolUseId) ?? "tool";
      const toolArgs = ctx.seenToolArgs.get(toolUseId);
      const isError = block.is_error === true;
      const status: AgentTurnItemStatus = isError ? "failed" : "completed";
      const resultBody =
        rawMessage.tool_use_result !== undefined ? rawMessage.tool_use_result : block.content;

      this.emit({
        kind: "item.upsert",
        thread_id: ctx.threadId,
        run_id: ctx.runId,
        ...(ctx.nativeThreadId ? { native_thread_id: ctx.nativeThreadId } : {}),
        data: {
          native_item_id: toolUseId,
          kind: "tool_call" satisfies AgentTurnItemKind,
          status,
          title: toolName,
          payload: {
            tool_name: toolName,
            ...(toolArgs !== undefined ? { arguments: toolArgs } : {}),
            result: redactObject(resultBody),
            ...(isError ? { is_error: true } : {}),
          },
        },
      });
    }
  }

  private createCanUseToolCallback(ctx: ActiveClaudeTurn): CanUseTool {
    return async (toolName, input, options): Promise<PermissionResult> => {
      if (ctx.settled || ctx.interruptRequested || options.signal.aborted) {
        return {
          behavior: "deny",
          message: "Turn interrupted",
          interrupt: true,
          ...(options.toolUseID ? { toolUseID: options.toolUseID } : {}),
        };
      }

      if (!ctx.startedEmitted) {
        this.emitRunStarted(ctx);
      }

      const rawRequestId =
        options.toolUseID || options.requestId || `claude_req_${crypto.randomUUID()}`;
      let nativeRequestId = rawRequestId;
      let key = pendingRequestKey(ctx.runId, nativeRequestId);
      if (this.pendingRequests.has(key)) {
        nativeRequestId = `${rawRequestId}:${crypto.randomBytes(4).toString("hex")}`;
        key = pendingRequestKey(ctx.runId, nativeRequestId);
      }

      const isAskUser = toolName === "AskUserQuestion";
      if (!isAskUser && !options.suppressAlwaysAllowRule && ctx.autoApproveRemainingTools) {
        return {
          behavior: "allow",
          updatedInput: input,
          ...(options.toolUseID ? { toolUseID: options.toolUseID } : {}),
        };
      }
      const normalizedQuestions = isAskUser ? normalizeAskUserQuestions(input) : [];

      const requestPayload: Record<string, unknown> = isAskUser
        ? {
            questions: normalizedQuestions,
          }
        : {
            approval_type: "tool",
            tool_name: toolName,
            arguments: redactObject(input),
            ...(options.title ? { title: redactSecrets(options.title) } : {}),
            ...(options.description ? { description: redactSecrets(options.description) } : {}),
            ...(options.decisionReason
              ? { decision_reason: redactSecrets(options.decisionReason) }
              : {}),
            ...(options.blockedPath ? { blocked_path: options.blockedPath } : {}),
          };

      const requestKind = isAskUser ? "user_input" : "approval";

      return new Promise<PermissionResult>((resolvePermission) => {
        let completed = false;

        const finish = (result: PermissionResult) => {
          if (completed) return;
          completed = true;
          options.signal.removeEventListener("abort", onAbort);
          ctx.abortController.signal.removeEventListener("abort", onAbort);
          this.pendingRequests.delete(key);
          resolvePermission(result);
        };

        const expire = (reason: string) => {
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
          finish({
            behavior: "deny",
            message: reason,
            interrupt: true,
            ...(options.toolUseID ? { toolUseID: options.toolUseID } : {}),
          });
        };

        const onAbort = () => {
          expire(ctx.interruptReason ?? "turn_aborted");
        };

        this.pendingRequests.set(key, {
          key,
          runId: ctx.runId,
          threadId: ctx.threadId,
          nativeRequestId,
          kind: requestKind,
          ...(options.suppressAlwaysAllowRule ? { suppressAlwaysAllowRule: true } : {}),
          expire,
          resolve: (resp) => {
            if (isAskUser) {
              if (resp.status === "answered") {
                const answers = buildAskUserQuestionAnswers(resp.response, normalizedQuestions);
                finish({
                  behavior: "allow",
                  updatedInput: { ...input, answers },
                  ...(options.toolUseID ? { toolUseID: options.toolUseID } : {}),
                });
              } else {
                const message =
                  asString(resp.response.reason) ??
                  asString(resp.response.message) ??
                  "User declined to answer the question.";
                finish({
                  behavior: "deny",
                  message,
                  ...(options.toolUseID ? { toolUseID: options.toolUseID } : {}),
                });
              }
              return;
            }

            if (resp.status === "approved") {
              const decision = asString(resp.response.decision);
              const allowAlways =
                decision === "acceptForSession" || decision === "acceptAlways";
              if (allowAlways && !options.suppressAlwaysAllowRule) {
                // "Allow for this thread" approves all remaining non-suppressed tool calls
                // in this active run without prompting again (AskUserQuestion and
                // suppressAlwaysAllowRule requests are never auto-approved).
                ctx.autoApproveRemainingTools = true;
                for (const [sibKey, sibling] of [...this.pendingRequests.entries()]) {
                  if (
                    sibKey !== key &&
                    sibling.runId === ctx.runId &&
                    sibling.kind === "approval" &&
                    !sibling.suppressAlwaysAllowRule
                  ) {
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
              // Never widen permissions beyond the active session or when suppressAlwaysAllowRule is set (#8)
              const sessionScopedPermissions =
                allowAlways && !options.suppressAlwaysAllowRule && options.suggestions
                  ? options.suggestions.map((suggestion) => ({
                      ...suggestion,
                      destination: "session" as const,
                    }))
                  : undefined;
              finish({
                behavior: "allow",
                updatedInput: input,
                ...(sessionScopedPermissions && sessionScopedPermissions.length > 0
                  ? { updatedPermissions: sessionScopedPermissions }
                  : {}),
                ...(options.toolUseID ? { toolUseID: options.toolUseID } : {}),
              });
            } else {
              const message =
                asString(resp.response.reason) ??
                asString(resp.response.message) ??
                "User declined the tool request.";
              finish({
                behavior: "deny",
                message,
                ...(options.toolUseID ? { toolUseID: options.toolUseID } : {}),
              });
            }
          },
        });

        options.signal.addEventListener("abort", onAbort, { once: true });
        ctx.abortController.signal.addEventListener("abort", onAbort, { once: true });

        this.emit({
          kind: "request.opened",
          thread_id: ctx.threadId,
          run_id: ctx.runId,
          ...(ctx.nativeThreadId ? { native_thread_id: ctx.nativeThreadId } : {}),
          data: {
            native_request_id: nativeRequestId,
            kind: requestKind,
            payload: requestPayload,
          },
        });
      });
    };
  }

  private expirePendingRequestsForRun(runId: string, reason: string): void {
    for (const [key, pending] of [...this.pendingRequests.entries()]) {
      if (pending.runId === runId) {
        this.pendingRequests.delete(key);
        pending.expire(reason);
      }
    }
  }

  private emitRunStarted(ctx: ActiveClaudeTurn): void {
    if (ctx.startedEmitted) {
      return;
    }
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

  private finalizeTurn(ctx: ActiveClaudeTurn, terminalEvent: RunnerEventPayload): void {
    if (ctx.settled) {
      return;
    }
    ctx.settled = true;
    ctx.inputQueue.close();
    this.expirePendingRequestsForRun(ctx.runId, "turn_ended");
    this.activeTurnsByRunId.delete(ctx.runId);
    this.emit(terminalEvent);
  }

  private async probeCliVersion(childEnv: NodeJS.ProcessEnv): Promise<string | undefined> {
    if (this.probeCliVersionFn) {
      try {
        return await this.probeCliVersionFn(this.binaryPath, childEnv);
      } catch {
        return undefined;
      }
    }
    try {
      const { stdout } = await execFileAsync(this.binaryPath, ["--version"], {
        cwd: this.workspaceRoot,
        env: childEnv,
        timeout: CLI_VERSION_TIMEOUT_MS,
      });
      const match = /(\d+\.\d+\.\d+[^\s]*)/.exec(stdout.trim());
      return match?.[1] ?? (stdout.trim() || undefined);
    } catch {
      return undefined;
    }
  }

  private async detectAuthStatus(
    childEnv: NodeJS.ProcessEnv,
  ): Promise<AgentProviderAuthStatus> {
    if (
      asString(childEnv.ANTHROPIC_API_KEY) ||
      asString(childEnv.ANTHROPIC_AUTH_TOKEN) ||
      asString(childEnv.CLAUDE_CODE_OAUTH_TOKEN) ||
      childEnv.CLAUDE_CODE_USE_BEDROCK === "1" ||
      childEnv.CLAUDE_CODE_USE_VERTEX === "1" ||
      childEnv.CLAUDE_CODE_USE_FOUNDRY === "1"
    ) {
      return "authenticated";
    }
    if (await hasConfigDirCredentials(this.claudeConfigDir)) {
      return "authenticated";
    }
    return "unauthenticated";
  }

  private emit(event: RunnerEventPayload): void {
    this.listener?.(event);
  }
}
