import { execFile } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { promisify } from "node:util";

import {
  forkSession as sdkForkSession,
  query as sdkQuery,
  type CanUseTool,
  type Options as ClaudeSdkOptions,
  type PermissionMode,
  type PermissionResult,
  type Query as ClaudeSdkQuery,
  type SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";

import type {
  BackgroundCompactionUsage,
  PreparedCompaction,
} from "../../core/backgroundCompaction.js";
import type {
  DriverAuthRuntimeConfig,
  DriverCapabilities,
  DriverCompactionObserver,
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
  RunnerEventPayload,
} from "../../protocol/types.js";
import {
  CLAUDE_COMPACTION_TITLE,
  claudeCompactionCutPoint,
  claudePreparedCompactionTail,
  detachClaudeCompactionTasks,
  isUnusedClaudeCompaction,
  locateClaudeTranscript,
} from "./claudePreparedCompaction.js";
import {
  buildClaudeChildEnv,
  readManagedClaudeApiKey,
  resolveClaudeConfigDir,
} from "./env.js";

const execFileAsync = promisify(execFile);

const CLI_VERSION_TIMEOUT_MS = 5_000;
const CLAUDE_AUTO_COMPACT_RESERVE_TOKENS = 33_000;
const DEFAULT_CLAUDE_COMPACTION_TIMEOUT_MS = 20 * 60_000;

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
  supportsBackgroundCompaction: true,
  runtimeModes: ["approval-required", "auto-accept-edits", "auto", "full-access"],
  interactionModes: ["default", "plan"],
};

const CLAUDE_PROBE_INIT_TIMEOUT_MS = 8_000;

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
  readonly getContextUsage?: (opts?: { readonly detail?: "summary" | "full" }) => Promise<unknown>;
};

export type ClaudeQueryFn = (params: ClaudeQueryInvocation) => ClaudeQueryHandle;

export type ClaudeForkSessionFn = (
  sessionId: string,
  options?: { readonly upToMessageId?: string; readonly title?: string; readonly dir?: string },
) => Promise<{ readonly sessionId: string }>;

export interface ClaudeDriverOptions {
  readonly binaryPath?: string;
  readonly claudeConfigDir?: string;
  readonly stateDir?: string;
  readonly workspaceRoot: string;
  readonly backgroundCompactionEnabled?: boolean;
  readonly compactionTimeoutMs?: number;
  readonly baseEnv?: NodeJS.ProcessEnv;
  readonly extraAllowedEnv?: ReadonlyArray<string>;
  readonly queryFn?: ClaudeQueryFn;
  readonly forkSessionFn?: ClaudeForkSessionFn;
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
  readonly model?: string;
  readonly reasoningEffort?: string;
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
  nativeCompactionObserved: boolean;
  thresholdReadTriggered: boolean;
  settledCursor?: string;
  latestStepUsage?: BackgroundCompactionUsage;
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

function extractStepContextUsage(
  rawUsage: unknown,
  threshold?: number,
  maxTokens?: number,
): BackgroundCompactionUsage | undefined {
  if (!isRecord(rawUsage)) {
    return undefined;
  }
  const input = typeof rawUsage.input_tokens === "number" ? rawUsage.input_tokens : 0;
  const output = typeof rawUsage.output_tokens === "number" ? rawUsage.output_tokens : 0;
  const cacheRead =
    typeof rawUsage.cache_read_input_tokens === "number" ? rawUsage.cache_read_input_tokens : 0;
  const cacheCreate =
    typeof rawUsage.cache_creation_input_tokens === "number"
      ? rawUsage.cache_creation_input_tokens
      : 0;
  const inputTokens = Math.max(0, input + cacheRead + cacheCreate);
  const outputTokens = Math.max(0, output);
  const usedTokens = inputTokens + outputTokens;
  if (usedTokens <= 0) {
    return undefined;
  }
  return {
    usedTokens,
    inputTokens,
    outputTokens,
    ...(maxTokens !== undefined && maxTokens > 0 ? { maxTokens } : {}),
    ...(threshold !== undefined && threshold > 0 ? { autoCompactThreshold: threshold } : {}),
  };
}

function extractContextWindowFromModelUsage(rawModelUsage: unknown): number | undefined {
  if (!isRecord(rawModelUsage)) {
    return undefined;
  }
  for (const entry of Object.values(rawModelUsage)) {
    if (!isRecord(entry)) continue;
    const cw = entry.contextWindow;
    if (typeof cw === "number" && Number.isFinite(cw) && cw > 0) {
      return Math.round(cw);
    }
  }
  return undefined;
}

function deriveFallbackAutoCompactThreshold(contextWindow: number | undefined): number | undefined {
  if (contextWindow === undefined || !Number.isFinite(contextWindow) || contextWindow <= 0) {
    return undefined;
  }
  if (contextWindow > CLAUDE_AUTO_COMPACT_RESERVE_TOKENS) {
    return Math.floor(contextWindow - CLAUDE_AUTO_COMPACT_RESERVE_TOKENS);
  }
  return Math.floor(contextWindow * 0.8);
}

function parseEffortOption(
  reasoningEffort: string | undefined,
): ClaudeSdkOptions["effort"] | undefined {
  if (
    reasoningEffort === "low" ||
    reasoningEffort === "medium" ||
    reasoningEffort === "high" ||
    reasoningEffort === "xhigh" ||
    reasoningEffort === "max"
  ) {
    return reasoningEffort;
  }
  if (reasoningEffort === "minimal") {
    return "low";
  }
  return undefined;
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
  private readonly compactionTimeoutMs: number;
  private readonly baseEnv?: NodeJS.ProcessEnv;
  private readonly extraAllowedEnv?: ReadonlyArray<string>;
  private readonly queryFn: ClaudeQueryFn;
  private readonly forkSessionFn?: ClaudeForkSessionFn;
  private readonly probeCliVersionFn?: ClaudeDriverOptions["probeCliVersionFn"];
  private readonly log?: ClaudeDriverOptions["log"];

  private listener: DriverEventListener | undefined;
  private compactionObserver: DriverCompactionObserver | undefined;
  private backgroundCompactionEnabled: boolean;
  private readonly activeTurnsByRunId = new Map<string, ActiveClaudeTurn>();
  private readonly pendingRequests = new Map<string, PendingClaudeRequest>();
  private readonly autoCompactThresholds = new Map<string, number>();
  private readonly settledCursorByNativeThread = new Map<string, string>();
  private readonly activeCompactionHandles = new Set<ClaudeQueryHandle>();

  constructor(options: ClaudeDriverOptions) {
    this.binaryPath = options.binaryPath?.trim() || "claude";
    this.claudeConfigDir = resolveClaudeConfigDir({
      ...(options.claudeConfigDir ? { claudeConfigDir: options.claudeConfigDir } : {}),
      ...(options.stateDir ? { stateDir: options.stateDir } : {}),
      ...(options.baseEnv ? { sourceEnv: options.baseEnv } : {}),
    });
    this.workspaceRoot = options.workspaceRoot;
    this.backgroundCompactionEnabled = options.backgroundCompactionEnabled ?? false;
    this.compactionTimeoutMs = Math.max(
      500,
      options.compactionTimeoutMs ?? DEFAULT_CLAUDE_COMPACTION_TIMEOUT_MS,
    );
    this.baseEnv = options.baseEnv;
    this.extraAllowedEnv = options.extraAllowedEnv;
    this.queryFn =
      options.queryFn ??
      ((params) =>
        sdkQuery({
          prompt: params.prompt,
          ...(params.options ? { options: params.options } : {}),
        }));
    this.forkSessionFn = options.forkSessionFn;
    this.probeCliVersionFn = options.probeCliVersionFn;
    this.log = options.log;
  }

  setEventListener(listener: DriverEventListener): void {
    this.listener = listener;
  }

  setCompactionObserver(observer: DriverCompactionObserver): void {
    this.compactionObserver = observer;
  }

  setBackgroundCompactionEnabled(enabled: boolean): void {
    this.backgroundCompactionEnabled = enabled;
  }

  async getCompactionThreshold(params: {
    readonly threadId: string;
    readonly nativeThreadId: string;
    readonly model?: string;
  }): Promise<number | undefined> {
    if (!this.backgroundCompactionEnabled) {
      return undefined;
    }
    return this.autoCompactThresholds.get(params.nativeThreadId);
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
      updatedAt: Date.now(),
    };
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
  ): Promise<{ readonly models: AgentProviderModel[]; readonly authStatus?: AgentProviderAuthStatus }> {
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
      return { models, ...(authStatus ? { authStatus } : {}) };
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
      ...(params.model ? { model: params.model } : {}),
      ...(params.reasoningEffort ? { reasoningEffort: params.reasoningEffort } : {}),
      ...(params.nativeThreadId ? { nativeThreadId: params.nativeThreadId } : {}),
      settled: false,
      startedEmitted: false,
      hasStreamedOutput: false,
      streamedTextInCurrentMessage: false,
      interruptRequested: false,
      autoApproveRemainingTools: false,
      recoveredFromLostSession: false,
      nativeCompactionObserved: false,
      thresholdReadTriggered: false,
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
    for (const handle of this.activeCompactionHandles) {
      try {
        handle.close();
      } catch {
        // best effort
      }
    }
    this.activeCompactionHandles.clear();
    this.activeTurnsByRunId.clear();
    this.pendingRequests.clear();
    this.autoCompactThresholds.clear();
    this.settledCursorByNativeThread.clear();
  }

  /**
   * Forks the native Claude session at the newest completed cut point and runs `/compact`
   * on the fork in an isolated SDK query without disturbing any active turn.
   */
  async prepareBackgroundCompaction(params: {
    readonly threadId: string;
    readonly sourceNativeThreadId: string;
    readonly model?: string;
    readonly reasoningEffort?: string;
    readonly cwd: string;
    readonly signal?: AbortSignal;
  }): Promise<PreparedCompaction | null> {
    if (!this.backgroundCompactionEnabled || params.signal?.aborted) {
      return null;
    }

    const source = await this.readTranscript(params.sourceNativeThreadId);
    if (!source) {
      return null;
    }
    const cutPoint = claudeCompactionCutPoint(source.text);
    if (!cutPoint) {
      return null;
    }

    const forked = await this.invokeForkSession(params.sourceNativeThreadId, {
      upToMessageId: cutPoint,
      title: CLAUDE_COMPACTION_TITLE,
      dir: params.cwd,
    });
    if (!forked?.sessionId || forked.sessionId === params.sourceNativeThreadId) {
      return null;
    }

    const copyPrepared: PreparedCompaction = {
      nativeThreadId: forked.sessionId,
      sourceNativeThreadId: params.sourceNativeThreadId,
      cutPoint,
    };

    try {
      if (params.signal?.aborted) {
        await this.discardPreparedCompaction(copyPrepared);
        return null;
      }

      if (source.text.includes('"backgroundTaskId"')) {
        const copyTranscript = await this.readTranscript(copyPrepared.nativeThreadId);
        const detached =
          copyTranscript &&
          detachClaudeCompactionTasks(copyTranscript.text, params.sourceNativeThreadId);
        if (!copyTranscript || detached === undefined) {
          throw new Error("Claude could not detach inherited background tasks from compaction copy");
        }
        if (detached !== copyTranscript.text) {
          await fs.writeFile(copyTranscript.path, detached, "utf8");
        }
      }

      const result = await this.compactForkedSession({
        copyNativeThreadId: copyPrepared.nativeThreadId,
        cwd: params.cwd,
        ...(params.model ? { model: params.model } : {}),
        ...(params.reasoningEffort ? { reasoningEffort: params.reasoningEffort } : {}),
        ...(params.signal ? { signal: params.signal } : {}),
      });

      if (!result.compacted || result.afterTokenCount === undefined || result.tokensAtCut === undefined) {
        throw new Error(
          !result.compacted
            ? "Claude did not compact the forked copy"
            : "Claude did not report token counts on compact_boundary",
        );
      }

      return {
        ...copyPrepared,
        afterTokenCount: result.afterTokenCount,
        tokensAtCut: result.tokensAtCut,
      };
    } catch (err) {
      await this.discardPreparedCompaction(copyPrepared);
      throw err;
    }
  }

  /**
   * Appends any turns/tool calls added to the source session after `cutPoint` onto the
   * compacted fork transcript and returns the fork's session ID to adopt between turns.
   */
  async applyPreparedCompaction(params: {
    readonly threadId: string;
    readonly sourceNativeThreadId: string;
    readonly prepared: PreparedCompaction;
    readonly model?: string;
    readonly reasoningEffort?: string;
    readonly cwd: string;
  }): Promise<{ readonly nativeThreadId: string } | null> {
    const { sourceNativeThreadId, prepared } = params;
    if (
      !sourceNativeThreadId ||
      sourceNativeThreadId !== prepared.sourceNativeThreadId ||
      prepared.nativeThreadId === sourceNativeThreadId
    ) {
      return null;
    }
    if (this.hasActiveTurnForNativeThread(sourceNativeThreadId)) {
      return null;
    }

    const copyTranscript = await this.readTranscript(prepared.nativeThreadId);
    if (!copyTranscript || !isUnusedClaudeCompaction(copyTranscript.text)) {
      return null;
    }
    const sourceTranscript = await this.readTranscript(sourceNativeThreadId);
    if (!sourceTranscript) {
      return null;
    }

    const settledCursor = this.settledCursorByNativeThread.get(sourceNativeThreadId);
    const tail = claudePreparedCompactionTail({
      source: sourceTranscript.text,
      settledCursor,
      copy: copyTranscript.text,
      sourceSessionId: sourceNativeThreadId,
      copySessionId: prepared.nativeThreadId,
      cutPoint: prepared.cutPoint,
      newUuid: () => crypto.randomUUID(),
    });
    if (!tail) {
      return null;
    }

    // Re-verify the copy has not been touched externally before appending.
    const latestCopy = await fs.readFile(copyTranscript.path, "utf8");
    if (latestCopy !== copyTranscript.text) {
      return null;
    }

    if (tail.lines.length > 0) {
      const prefix = copyTranscript.text.endsWith("\n") ? "" : "\n";
      await fs.appendFile(copyTranscript.path, `${prefix}${tail.lines.join("\n")}\n`, "utf8");
    }

    // Carry forward known compaction threshold to the newly adopted fork ID.
    const prevThreshold = this.autoCompactThresholds.get(sourceNativeThreadId);
    if (prevThreshold !== undefined) {
      this.autoCompactThresholds.set(prepared.nativeThreadId, prevThreshold);
    }
    this.settledCursorByNativeThread.delete(sourceNativeThreadId);

    return { nativeThreadId: prepared.nativeThreadId };
  }

  /**
   * Safely deletes an unused compacted fork transcript and its companion directory.
   * Refuses to touch any session that contains user/assistant work beyond `/compact`.
   */
  async discardPreparedCompaction(prepared: PreparedCompaction): Promise<void> {
    if (!prepared.nativeThreadId || prepared.nativeThreadId === prepared.sourceNativeThreadId) {
      return;
    }
    try {
      const copy = await this.readTranscript(prepared.nativeThreadId);
      if (!copy || !isUnusedClaudeCompaction(copy.text, prepared.cutPoint)) {
        return;
      }
      await fs.rm(copy.path, { force: true });
      await fs.rm(copy.path.replace(/\.jsonl$/, ""), { recursive: true, force: true });
    } catch (err) {
      this.log?.("warn", "Failed to discard unused Claude compaction copy", {
        nativeThreadId: prepared.nativeThreadId,
        error: redactSecrets(err instanceof Error ? err.message : String(err)),
      });
    }
  }

  private hasActiveTurnForNativeThread(nativeThreadId: string): boolean {
    for (const ctx of this.activeTurnsByRunId.values()) {
      if (!ctx.settled && ctx.nativeThreadId === nativeThreadId) {
        return true;
      }
    }
    return false;
  }

  private async readTranscript(
    nativeThreadId: string,
  ): Promise<{ readonly path: string; readonly text: string } | undefined> {
    const transcriptPath = await locateClaudeTranscript(this.claudeConfigDir, nativeThreadId);
    if (!transcriptPath) {
      return undefined;
    }
    try {
      const text = await fs.readFile(transcriptPath, "utf8");
      return { path: transcriptPath, text };
    } catch {
      return undefined;
    }
  }

  private async invokeForkSession(
    sessionId: string,
    options: { readonly upToMessageId?: string; readonly title?: string; readonly dir?: string },
  ): Promise<{ readonly sessionId: string }> {
    if (this.forkSessionFn) {
      return this.forkSessionFn(sessionId, options);
    }
    if (process.env.CLAUDE_CONFIG_DIR === this.claudeConfigDir) {
      return sdkForkSession(sessionId, options);
    }
    // Run sdk.forkSession in a short-lived Node subprocess with CLAUDE_CONFIG_DIR isolated
    // so we never mutate the host runner's process.env.
    const childEnv = buildClaudeChildEnv({
      ...(this.baseEnv ? { sourceEnv: this.baseEnv } : {}),
      claudeConfigDir: this.claudeConfigDir,
      ...(this.extraAllowedEnv ? { extraAllowedEnv: this.extraAllowedEnv } : {}),
    });
    const script =
      'import { forkSession } from "@anthropic-ai/claude-agent-sdk";' +
      "const res = await forkSession(process.env.BM_FORK_SESSION_ID, JSON.parse(process.env.BM_FORK_OPTIONS));" +
      "process.stdout.write(JSON.stringify(res));";
    const { stdout } = await execFileAsync(process.execPath, ["--input-type=module", "-e", script], {
      cwd: this.workspaceRoot,
      env: {
        ...childEnv,
        BM_FORK_SESSION_ID: sessionId,
        BM_FORK_OPTIONS: JSON.stringify(options),
      },
      timeout: 30_000,
    });
    const parsed = JSON.parse(stdout.trim()) as { sessionId?: string };
    if (!parsed?.sessionId) {
      throw new Error("Claude forkSession did not return a sessionId");
    }
    return { sessionId: parsed.sessionId };
  }

  private async compactForkedSession(input: {
    readonly copyNativeThreadId: string;
    readonly cwd: string;
    readonly model?: string;
    readonly reasoningEffort?: string;
    readonly signal?: AbortSignal;
  }): Promise<{
    readonly compacted: boolean;
    readonly afterTokenCount?: number;
    readonly tokensAtCut?: number;
  }> {
    const childEnv = buildClaudeChildEnv({
      ...(this.baseEnv ? { sourceEnv: this.baseEnv } : {}),
      claudeConfigDir: this.claudeConfigDir,
      ...(this.extraAllowedEnv ? { extraAllowedEnv: this.extraAllowedEnv } : {}),
    });

    const abortController = new AbortController();
    const onExternalAbort = () =>
      abortController.abort(input.signal?.reason ?? new Error("compaction aborted"));
    if (input.signal) {
      if (input.signal.aborted) {
        onExternalAbort();
      } else {
        input.signal.addEventListener("abort", onExternalAbort, { once: true });
      }
    }
    const timer = setTimeout(() => {
      abortController.abort(new Error("Claude background compaction timed out"));
    }, this.compactionTimeoutMs);

    const inputQueue = new AsyncPushQueue<SDKUserMessage>();
    inputQueue.push(makeUserMessage("/compact", input.copyNativeThreadId));
    const effort = parseEffortOption(input.reasoningEffort);

    let handle: ClaudeQueryHandle | undefined;
    try {
      handle = this.queryFn({
        prompt: inputQueue,
        options: {
          cwd: input.cwd,
          pathToClaudeCodeExecutable: this.binaryPath,
          env: childEnv,
          abortController,
          permissionMode: "default",
          resume: input.copyNativeThreadId,
          ...(input.model ? { model: input.model } : {}),
          ...(effort ? { effort } : {}),
          canUseTool: async (_toolName, _toolInput, opts): Promise<PermissionResult> => ({
            behavior: "deny",
            message: "Tools are disabled during background compaction",
            interrupt: true,
            ...(opts.toolUseID ? { toolUseID: opts.toolUseID } : {}),
          }),
        },
      });
      this.activeCompactionHandles.add(handle);

      let compacted = false;
      let afterTokenCount: number | undefined;
      let tokensAtCut: number | undefined;
      let boundary = false;
      let notified = false;

      for await (const raw of handle) {
        const rawMessage: unknown = raw;
        if (!isRecord(rawMessage)) continue;
        const msgType = asString(rawMessage.type);
        const subtype = asString(rawMessage.subtype);
        if (msgType === "system" && subtype === "task_notification") {
          notified = true;
          continue;
        }
        if (msgType === "system" && subtype === "compact_boundary") {
          const meta = isRecord(rawMessage.compact_metadata)
            ? rawMessage.compact_metadata
            : undefined;
          const postTokens = meta?.post_tokens;
          const preTokens = meta?.pre_tokens;
          compacted = false;
          boundary = true;
          afterTokenCount =
            typeof postTokens === "number" && Number.isFinite(postTokens) && postTokens > 0
              ? Math.round(postTokens)
              : undefined;
          tokensAtCut =
            typeof preTokens === "number" && Number.isFinite(preTokens) && preTokens > 0
              ? Math.round(preTokens)
              : undefined;
          continue;
        }
        if (msgType === "result") {
          const ok = subtype === "success" && rawMessage.is_error !== true;
          // A copy that inherited a background job answers its task notification in a turn
          // of its own; /compact runs only after that notification turn settles (#55955).
          const notificationTurn = notified && !boundary && ok;
          compacted = ok;
          notified = false;
          if (!notificationTurn) {
            break;
          }
        }
      }

      return {
        compacted: compacted && boundary,
        ...(afterTokenCount !== undefined ? { afterTokenCount } : {}),
        ...(tokensAtCut !== undefined ? { tokensAtCut } : {}),
      };
    } finally {
      clearTimeout(timer);
      input.signal?.removeEventListener("abort", onExternalAbort);
      inputQueue.close();
      if (handle) {
        this.activeCompactionHandles.delete(handle);
        try {
          handle.close();
        } catch {
          // ignore close errors
        }
      }
    }
  }

  private maybeRefreshAutoCompactThreshold(ctx: ActiveClaudeTurn): void {
    if (
      !this.backgroundCompactionEnabled ||
      ctx.thresholdReadTriggered ||
      !ctx.nativeThreadId ||
      !ctx.queryHandle?.getContextUsage
    ) {
      return;
    }
    const nativeThreadId = ctx.nativeThreadId;
    ctx.thresholdReadTriggered = true;
    void ctx.queryHandle
      .getContextUsage({ detail: "summary" })
      .then((raw) => {
        if (!isRecord(raw) || ctx.settled) {
          return;
        }
        if (raw.isAutoCompactEnabled === false) {
          this.autoCompactThresholds.delete(nativeThreadId);
          return;
        }
        const explicit = raw.autoCompactThreshold;
        const rawMax = raw.rawMaxTokens ?? raw.maxTokens;
        const threshold =
          typeof explicit === "number" && Number.isFinite(explicit) && explicit > 0
            ? Math.round(explicit)
            : typeof rawMax === "number" && Number.isFinite(rawMax) && rawMax > 0
              ? deriveFallbackAutoCompactThreshold(rawMax)
              : undefined;
        if (threshold !== undefined) {
          this.autoCompactThresholds.set(nativeThreadId, threshold);
          if (ctx.latestStepUsage && !ctx.nativeCompactionObserved) {
            this.reportStepUsage(ctx, {
              ...ctx.latestStepUsage,
              autoCompactThreshold: threshold,
            });
          }
        }
      })
      .catch(() => {
        // Allow retry on the next usage report if transient.
        ctx.thresholdReadTriggered = false;
      });
  }

  private reportStepUsage(ctx: ActiveClaudeTurn, usage: BackgroundCompactionUsage): void {
    ctx.latestStepUsage = usage;
    if (!ctx.nativeThreadId || ctx.nativeCompactionObserved) {
      return;
    }
    this.compactionObserver?.onTokenUsage({
      threadId: ctx.threadId,
      runId: ctx.runId,
      driverKind: "claude",
      nativeThreadId: ctx.nativeThreadId,
      ...(ctx.model ? { model: ctx.model } : {}),
      ...(ctx.reasoningEffort ? { reasoningEffort: ctx.reasoningEffort } : {}),
      cwd: ctx.cwd,
      usage,
    });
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
      const subtype = asString(rawMessage.subtype);
      if (
        subtype === "compact_boundary" ||
        (subtype === "status" && asString(rawMessage.status) === "compacting")
      ) {
        ctx.nativeCompactionObserved = true;
        this.compactionObserver?.onNativeCompaction({
          threadId: ctx.threadId,
          runId: ctx.runId,
          driverKind: "claude",
          ...(ctx.nativeThreadId ? { nativeThreadId: ctx.nativeThreadId } : {}),
        });
        const itemId = asString(rawMessage.uuid) ?? `compaction_${ctx.runId}`;
        this.emit({
          kind: "item.upsert",
          thread_id: ctx.threadId,
          run_id: ctx.runId,
          ...(ctx.nativeThreadId ? { native_thread_id: ctx.nativeThreadId } : {}),
          data: {
            native_item_id: itemId,
            kind: "annotation" satisfies AgentTurnItemKind,
            status: (subtype === "compact_boundary"
              ? "completed"
              : "running") satisfies AgentTurnItemStatus,
            title: subtype === "compact_boundary" ? "Context compacted" : "Compacting context",
            payload: { kind: "compaction" },
          },
        });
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

      const contextWindow = extractContextWindowFromModelUsage(rawMessage.modelUsage);
      let threshold = ctx.nativeThreadId
        ? this.autoCompactThresholds.get(ctx.nativeThreadId)
        : undefined;
      if (threshold === undefined && contextWindow !== undefined && ctx.nativeThreadId) {
        threshold = deriveFallbackAutoCompactThreshold(contextWindow);
        if (threshold !== undefined) {
          this.autoCompactThresholds.set(ctx.nativeThreadId, threshold);
        }
      }
      const resultStepUsage =
        ctx.latestStepUsage !== undefined
          ? {
              ...ctx.latestStepUsage,
              ...(contextWindow !== undefined ? { maxTokens: contextWindow } : {}),
              ...(threshold !== undefined ? { autoCompactThreshold: threshold } : {}),
            }
          : extractStepContextUsage(rawMessage.usage, threshold, contextWindow);
      if (resultStepUsage) {
        this.reportStepUsage(ctx, resultStepUsage);
      }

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
      if (ctx.nativeThreadId && ctx.settledCursor) {
        this.settledCursorByNativeThread.set(ctx.nativeThreadId, ctx.settledCursor);
      }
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
        this.maybeRefreshAutoCompactThreshold(ctx);
        const threshold = ctx.nativeThreadId
          ? this.autoCompactThresholds.get(ctx.nativeThreadId)
          : undefined;
        const stepUsage = extractStepContextUsage(msgObj?.usage, threshold);
        if (stepUsage) {
          this.reportStepUsage(ctx, stepUsage);
        }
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
    const rawUuid = asString(rawMessage.uuid);
    if (rawUuid) {
      ctx.settledCursor = rawUuid;
    }
    const message = isRecord(rawMessage.message) ? rawMessage.message : undefined;
    if (!message || !Array.isArray(message.content)) {
      return;
    }
    this.maybeRefreshAutoCompactThreshold(ctx);
    const threshold = ctx.nativeThreadId
      ? this.autoCompactThresholds.get(ctx.nativeThreadId)
      : undefined;
    const stepUsage = extractStepContextUsage(message.usage, threshold);
    if (stepUsage) {
      this.reportStepUsage(ctx, stepUsage);
    }
    const messageId = asString(message.id) ?? rawUuid;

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
