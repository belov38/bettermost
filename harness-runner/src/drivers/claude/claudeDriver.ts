import { execFile } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs/promises";
import { createRequire } from "node:module";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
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

import {
  shouldPrepareBackgroundCompaction,
  type BackgroundCompactionUsage,
  type PreparedCompaction,
} from "../../core/backgroundCompaction.js";
import { SteerNotDeliveredError } from "../../core/driver.js";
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
import {
  MAX_CLAUDE_MEDIA_PAYLOAD_BYTES,
  MAX_NATIVE_IMAGE_BYTES,
  readBoundedFileBytes,
  resolveImageMimeType,
  sniffImageMimeTypeFromBytes,
  STANDARD_IMAGE_MIME_TYPES,
} from "../../core/mediaAttachments.js";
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
  TurnAttachment,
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
import {
  spawnClaudeProcessGroup,
  type ClaudeGroupChildProcess,
} from "./processGroup.js";
import {
  CLAUDE_USAGE_API_KEY_MESSAGE,
  CLAUDE_USAGE_FAILED_MESSAGE,
  parseClaudeRateLimitEvent,
  parseClaudeUsageResponse,
  type ClaudeScopedLimitNames,
} from "./usageLimits.js";

const execFileAsync = promisify(execFile);

const CLI_VERSION_TIMEOUT_MS = 5_000;
const CLAUDE_AUTO_COMPACT_RESERVE_TOKENS = 33_000;
const DEFAULT_CLAUDE_COMPACTION_TIMEOUT_MS = 20 * 60_000;

/**
 * Claude Code's own resume prompt. Sending an empty prompt on resume leaves the
 * request ending on the cut assistant turn, which models without assistant
 * prefill reject (causing Claude Code to disable tool search for the session).
 */
export const CLAUDE_RESUME_PROMPT = "Continue from where you left off.";

/** Claude Code can take ~3s to register a shell/subagent as a movable task, so moves are retried. */
export const STEER_MOVE_RETRY_INTERVAL_MS = 1_000;
export const STEER_MOVE_RETRY_WINDOW_MS = 15_000;

/**
 * Longest silence allowed after the latest Claude `system/api_retry` event
 * before failing a stalled turn. Actively arriving retries reset this budget.
 */
export const PROVIDER_RETRY_BUDGET_MS = 10 * 60 * 1_000;

const SHUTDOWN_KILL_GRACE_MS = 2_000;
const CLAUDE_PREVIOUS_EXIT_TIMEOUT_MS = 10_000;
const MAX_STDERR_TAIL_CHARS = 8_192;

const FOREGROUND_BACKGROUNDABLE_TOOLS = new Set<string>([
  "Bash",
  "PowerShell",
  "Task",
  "Agent",
]);

export const CLAUDE_DRIVER_CAPABILITIES: DriverCapabilities = {
  supportsMultipleProviderThreadsPerSession: true,
  supportsSteer: true,
  supportsInterrupt: true,
  supportsPlanMode: true,
  supportsApprovals: true,
  supportsUserInput: true,
  supportsReasoning: true,
  supportsResume: true,
  supportsAttachments: true,
  supportsBackgroundCompaction: true,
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
  readonly getContextUsage?: (opts?: { readonly detail?: "summary" | "full" }) => Promise<unknown>;
  readonly getSettings?: () => Promise<{ readonly effective?: Record<string, unknown> }>;
  readonly applyFlagSettings?: (settings: Record<string, unknown>) => Promise<unknown>;
  readonly backgroundTasks?: (toolUseId?: string) => Promise<boolean>;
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
  readonly usageLimitsTimeoutMs?: number;
  readonly usageLimitsCacheTtlMs?: number;
  readonly queryFn?: ClaudeQueryFn;
  readonly forkSessionFn?: ClaudeForkSessionFn;
  readonly probeCliVersionFn?: (
    binaryPath: string,
    env: NodeJS.ProcessEnv,
  ) => Promise<string | undefined>;
  readonly spawnClaudeCodeProcess?: ClaudeSdkOptions["spawnClaudeCodeProcess"];
  readonly steerMoveRetryIntervalMs?: number;
  readonly steerMoveRetryWindowMs?: number;
  readonly apiRetryBudgetMs?: number;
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

interface ActiveClaudeToolCall {
  readonly toolUseId: string;
  readonly toolName: string;
  /** Root message that was streaming when the tool appeared; later tools of it can still arrive. */
  readonly streamingMessageSeq?: number;
  backgrounded: boolean;
  exhaustedSteerGeneration?: number;
}

interface ActiveClaudeApiRetry {
  readonly attempt: number;
  readonly maxRetries?: number;
  readonly errorStatus?: number;
  readonly error?: string;
  readonly timer: ReturnType<typeof setTimeout>;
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
  sessionConfirmed: boolean;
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
  /** Set between message_start and message_stop of a root (non-subagent) message. */
  streamingMessageSeq?: number;
  readonly pendingUserMessageUuids: string[];
  readonly pendingSteerUuids: Set<string>;
  steerGeneration: number;
  readonly activeForegroundTools: Map<string, ActiveClaudeToolCall>;
  readonly taskToolUseIds: Map<string, string>;
  readonly steerBackgroundMoves: Map<string, () => void>;
  activeApiRetry?: ActiveClaudeApiRetry;
  retryBudgetFailure?: {
    readonly errorCode: string;
    readonly errorMessage: string;
  };
  lastSyntheticErrorText?: string;
  activeChild?: ClaudeGroupChildProcess;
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

type ClaudeSupportedImageMime = "image/png" | "image/jpeg" | "image/gif" | "image/webp";

function isClaudeSupportedImageMime(mime: string): mime is ClaudeSupportedImageMime {
  return (
    mime === "image/png" ||
    mime === "image/jpeg" ||
    mime === "image/gif" ||
    mime === "image/webp"
  );
}

async function buildClaudeUserMessageContent(
  text: string,
  attachments: ReadonlyArray<TurnAttachment> | undefined,
): Promise<SDKUserMessage["message"]["content"]> {
  if (!attachments || attachments.length === 0) {
    return text;
  }

  let remainingBytes = MAX_CLAUDE_MEDIA_PAYLOAD_BYTES - Buffer.byteLength(text, "utf8");
  const imageBlocks: Array<{
    type: "image";
    source: {
      type: "base64";
      media_type: ClaudeSupportedImageMime;
      data: string;
    };
  }> = [];

  for (const attachment of attachments) {
    const localPath = attachment.path?.trim();
    if (!localPath) {
      continue;
    }
    const declaredImage = resolveImageMimeType(attachment, STANDARD_IMAGE_MIME_TYPES);
    if (declaredImage === null) {
      continue;
    }
    const maxRawBytes = Math.min(
      MAX_NATIVE_IMAGE_BYTES,
      Math.floor(((remainingBytes - 128) * 3) / 4),
    );
    if (maxRawBytes <= 0) {
      continue;
    }
    const bytes = await readBoundedFileBytes(localPath, maxRawBytes);
    if (!bytes) {
      continue;
    }
    const sniffed = sniffImageMimeTypeFromBytes(bytes);
    if (!sniffed || !isClaudeSupportedImageMime(sniffed)) {
      continue;
    }
    const encodedBytes = 4 * Math.ceil(bytes.length / 3) + 128;
    if (encodedBytes > remainingBytes) {
      continue;
    }
    remainingBytes -= encodedBytes;
    imageBlocks.push({
      type: "image",
      source: {
        type: "base64",
        media_type: sniffed,
        data: bytes.toString("base64"),
      },
    });
  }

  if (imageBlocks.length === 0) {
    return text;
  }
  return [...imageBlocks, { type: "text", text }];
}

function makeUserMessage(
  content: SDKUserMessage["message"]["content"],
  sessionId = "",
  uuid: `${string}-${string}-${string}-${string}-${string}` = crypto.randomUUID(),
  priority?: "now" | "next" | "later",
): SDKUserMessage {
  return {
    type: "user",
    uuid,
    message: {
      role: "user",
      content,
    },
    parent_tool_use_id: null,
    session_id: sessionId,
    ...(priority ? { priority } : {}),
  };
}

function resolveTurnPrompt(params: StartTurnParams, attemptResume: boolean): string {
  const nonEmptyPrompt =
    params.prompt.trim().length > 0
      ? params.prompt
      : attemptResume || Boolean(params.nativeThreadId)
        ? CLAUDE_RESUME_PROMPT
        : params.prompt;
  if (!attemptResume && params.handoff) {
    return formatHandoffPromptPrefix(params.handoff, nonEmptyPrompt);
  }
  return nonEmptyPrompt;
}

function appendBoundedStderr(current: string, chunk: string): string {
  if (!chunk) return current;
  const combined = current + chunk;
  if (combined.length <= MAX_STDERR_TAIL_CHARS) {
    return combined;
  }
  return combined.slice(combined.length - MAX_STDERR_TAIL_CHARS);
}

function extractEchoedPromptUuids(rawMessage: Record<string, unknown>): string[] {
  const uuids = rawMessage.user_message_uuids;
  if (Array.isArray(uuids)) {
    return uuids.filter((u): u is string => typeof u === "string" && u.length > 0);
  }
  const single = asString(rawMessage.user_message_uuid);
  return single ? [single] : [];
}

function isRunInBackgroundInput(input: unknown): boolean {
  return isRecord(input) && input.run_in_background === true;
}

function stripToolUseErrorTags(text: string): string {
  const trimmed = text.trim();
  const match = /^<tool_use_error>([\s\S]*?)<\/tool_use_error>$/i.exec(trimmed);
  return match ? match[1]!.trim() : trimmed;
}

function extractTextFromToolContent(value: unknown): string | undefined {
  if (typeof value === "string") {
    const stripped = stripToolUseErrorTags(value);
    return stripped.length > 0 ? stripped : undefined;
  }
  if (Array.isArray(value)) {
    const parts: string[] = [];
    for (const entry of value) {
      if (typeof entry === "string" && entry.trim().length > 0) {
        parts.push(stripToolUseErrorTags(entry));
      } else if (
        isRecord(entry) &&
        typeof entry.text === "string" &&
        entry.text.trim().length > 0
      ) {
        parts.push(stripToolUseErrorTags(entry.text));
      }
    }
    return parts.length > 0 ? parts.join("\n") : undefined;
  }
  if (isRecord(value)) {
    for (const key of ["error", "error_message", "message", "stderr", "text"]) {
      const candidate = value[key];
      if (typeof candidate === "string" && candidate.trim().length > 0) {
        return stripToolUseErrorTags(candidate);
      }
    }
  }
  return undefined;
}

function isEmptyToolUseResult(value: unknown): boolean {
  if (value === undefined || value === null) return true;
  if (typeof value === "string") return value.trim().length === 0;
  if (Array.isArray(value)) return value.length === 0;
  if (isRecord(value)) return Object.keys(value).length === 0;
  return false;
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

function stripJsonCommentsAndTrailingCommas(raw: string): string {
  let out = "";
  let inString = false;
  let escaped = false;
  let i = 0;
  while (i < raw.length) {
    const ch = raw[i]!;
    const next = raw[i + 1];
    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      i += 1;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < raw.length && raw[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < raw.length && !(raw[i] === "*" && raw[i + 1] === "/")) i += 1;
      i += 2;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out.replace(/,\s*([}\]])/g, "$1");
}

async function readClaudePrecomputeCompactionOptOut(
  cwd: string,
  claudeConfigDir: string,
): Promise<boolean> {
  // Check most-specific settings first, matching Claude Code's settings precedence.
  const candidates = [
    path.join(cwd, ".claude", "settings.local.json"),
    path.join(cwd, ".claude", "settings.json"),
    path.join(claudeConfigDir, "settings.json"),
  ];
  for (const filePath of candidates) {
    try {
      const raw = await fs.readFile(filePath, "utf8");
      const parsed: unknown = JSON.parse(stripJsonCommentsAndTrailingCommas(raw));
      if (isRecord(parsed) && typeof parsed.precomputeCompactionEnabled === "boolean") {
        return parsed.precomputeCompactionEnabled === false;
      }
    } catch {
      // Missing or unreadable settings file; continue to lower-precedence layer.
    }
  }
  return false;
}

const CLAUDE_CLAIM_COMPACTION_TIMEOUT_MS = 5_000;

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
  private readonly usageLimitsTimeoutMs: number;
  private readonly usageLimitsCache: UsageLimitsCache;
  private scopedLimitNames: ClaudeScopedLimitNames = { displayNames: [] };
  private readonly spawnClaudeCodeProcess?: ClaudeDriverOptions["spawnClaudeCodeProcess"];
  private readonly steerMoveRetryIntervalMs: number;
  private readonly steerMoveRetryWindowMs: number;
  private readonly apiRetryBudgetMs: number;
  private readonly log?: ClaudeDriverOptions["log"];

  private listener: DriverEventListener | undefined;
  private compactionObserver: DriverCompactionObserver | undefined;
  private backgroundCompactionEnabled: boolean;
  private readonly activeTurnsByRunId = new Map<string, ActiveClaudeTurn>();
  private readonly pendingRequests = new Map<string, PendingClaudeRequest>();
  private readonly autoCompactThresholds = new Map<string, number>();
  private readonly settledCursorByNativeThread = new Map<string, string>();
  private readonly adoptedCompactions = new Map<string, { inputTokens?: number }>();
  private readonly compactionClaimByHandle = new WeakMap<ClaudeQueryHandle, Promise<boolean>>();
  private readonly activeCompactionHandles = new Set<ClaudeQueryHandle>();
  /**
   * Claude CLIs that were spawned but have not exited yet. Until it has exited, a CLI can still
   * write the transcript a new turn resumes (adapted from T3 Code #62600).
   */
  private readonly runningClaudeProcesses = new Set<{
    readonly sessionId: () => string | undefined;
    readonly exited: Promise<void>;
  }>();
  private readonly activeProbeChildren = new Set<ClaudeGroupChildProcess>();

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
    this.usageLimitsTimeoutMs = Math.max(
      500,
      options.usageLimitsTimeoutMs ?? CLAUDE_USAGE_PROBE_TIMEOUT_MS,
    );
    this.usageLimitsCache = new UsageLimitsCache({
      ...(options.usageLimitsCacheTtlMs !== undefined
        ? { ttlMs: options.usageLimitsCacheTtlMs }
        : {}),
    });
    this.spawnClaudeCodeProcess = options.spawnClaudeCodeProcess;
    this.steerMoveRetryIntervalMs =
      options.steerMoveRetryIntervalMs ?? STEER_MOVE_RETRY_INTERVAL_MS;
    this.steerMoveRetryWindowMs =
      options.steerMoveRetryWindowMs ?? STEER_MOVE_RETRY_WINDOW_MS;
    this.apiRetryBudgetMs = options.apiRetryBudgetMs ?? PROVIDER_RETRY_BUDGET_MS;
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

  hasActiveTurns(): boolean {
    return (
      this.activeTurnsByRunId.size > 0 ||
      this.pendingRequests.size > 0 ||
      this.activeCompactionHandles.size > 0
    );
  }

  async hasPendingBackgroundWork(): Promise<boolean> {
    return this.activeCompactionHandles.size > 0;
  }

  async releaseIdleSession(): Promise<boolean> {
    return !this.hasActiveTurns();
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
      this.scopedLimitNames = { displayNames: [] };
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
    this.scopedLimitNames = { displayNames: [] };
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
    let probeChild: ClaudeGroupChildProcess | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const spawnProcess = this.createSpawnClaudeCodeProcess({
      onChild: (child) => {
        probeChild = child;
        this.activeProbeChildren.add(child);
      },
      onExit: () => {
        if (probeChild) {
          this.activeProbeChildren.delete(probeChild);
        }
      },
    });
    try {
      handle = this.queryFn({
        prompt: idlePrompt,
        options: {
          cwd: this.workspaceRoot,
          pathToClaudeCodeExecutable: this.binaryPath,
          permissionMode: "default",
          env: childEnv,
          abortController,
          ...(spawnProcess ? { spawnClaudeCodeProcess: spawnProcess } : {}),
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
      if (probeChild) {
        probeChild.terminateGroup(SHUTDOWN_KILL_GRACE_MS);
        this.activeProbeChildren.delete(probeChild);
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
      sessionConfirmed: false,
      hasStreamedOutput: false,
      streamedTextInCurrentMessage: false,
      interruptRequested: false,
      autoApproveRemainingTools: false,
      recoveredFromLostSession: false,
      nativeCompactionObserved: false,
      thresholdReadTriggered: false,
      assistantMessageSeq: 0,
      pendingUserMessageUuids: [],
      pendingSteerUuids: new Set(),
      steerGeneration: 0,
      activeForegroundTools: new Map(),
      taskToolUseIds: new Map(),
      steerBackgroundMoves: new Map(),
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
      throw new SteerNotDeliveredError(`Claude turn for run "${params.runId}" is not active or cannot accept input`);
    }
    const uuid = crypto.randomUUID();
    // Use priority "next" so Claude folds the steer without aborting replies or
    // non-backgroundable tools; long-running shells/subagents are moved to background below.
    const pushed = ctx.inputQueue.push(
      makeUserMessage(params.message, ctx.nativeThreadId ?? "", uuid, "next"),
    );
    if (!pushed) {
      throw new SteerNotDeliveredError(`Claude input stream for run "${params.runId}" is closed`);
    }
    ctx.pendingUserMessageUuids.push(uuid);
    ctx.pendingSteerUuids.add(uuid);
    ctx.steerGeneration += 1;
    this.scheduleSteerBackgroundMoves(ctx);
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
    this.clearSteerBackgroundMoves(ctx);
    this.clearApiRetryTimer(ctx);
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
    if (params.reason === "idle_timeout") {
      // Idle Claude threads hold no persistent SDK query process; never interrupt active turns on idle timeout.
      return;
    }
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

  async prepareForUpdate(): Promise<void> {
    // Claude queries are spawned per turn and drained by ProviderInstallationGate before updates.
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
      this.clearSteerBackgroundMoves(ctx);
      this.clearApiRetryTimer(ctx);
      ctx.inputQueue.close();
      if (!ctx.abortController.signal.aborted) {
        ctx.abortController.abort(new Error("Claude driver shutting down"));
      }
      try {
        ctx.queryHandle?.close();
      } catch {
        // best effort
      }
      ctx.activeChild?.terminateGroup(SHUTDOWN_KILL_GRACE_MS);
    }
    for (const probeChild of [...this.activeProbeChildren]) {
      probeChild.terminateGroup(SHUTDOWN_KILL_GRACE_MS);
      this.activeProbeChildren.delete(probeChild);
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
    this.adoptedCompactions.clear();
  }

  /**
   * Disables Claude Code's own precompute compaction on the live query before Bettermost
   * prepares a paid background summary, respecting explicit user opt-outs.
   */
  private claimBackgroundCompaction(handle: ClaudeQueryHandle): Promise<boolean> {
    if (!handle.getSettings) {
      return Promise.resolve(true);
    }
    const cached = this.compactionClaimByHandle.get(handle);
    if (cached) {
      return cached;
    }
    const task = (async (): Promise<boolean> => {
      if (!handle.applyFlagSettings) {
        return false;
      }
      const timeoutPromise = new Promise<false>((resolve) => {
        const timer = setTimeout(() => resolve(false), CLAUDE_CLAIM_COMPACTION_TIMEOUT_MS);
        timer.unref?.();
      });
      const work = (async (): Promise<boolean> => {
        const before = await handle.getSettings!();
        if (before?.effective?.precomputeCompactionEnabled === false) {
          return false;
        }
        await handle.applyFlagSettings!({ precomputeCompactionEnabled: false });
        const after = await handle.getSettings!();
        return after?.effective?.precomputeCompactionEnabled === false;
      })().catch(() => false);
      return Promise.race([work, timeoutPromise]);
    })();
    this.compactionClaimByHandle.set(handle, task);
    return task;
  }

  private findActiveTurnForNativeThread(nativeThreadId: string): ActiveClaudeTurn | undefined {
    for (const ctx of this.activeTurnsByRunId.values()) {
      if (!ctx.settled && ctx.nativeThreadId === nativeThreadId) {
        return ctx;
      }
    }
    return undefined;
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
    if (this.adoptedCompactions.has(params.sourceNativeThreadId)) {
      return null;
    }
    const activeTurn = this.findActiveTurnForNativeThread(params.sourceNativeThreadId);
    if (activeTurn?.queryHandle) {
      const claimed = await this.claimBackgroundCompaction(activeTurn.queryHandle);
      if (!claimed || params.signal?.aborted) {
        return null;
      }
    }
    // Recheck settings files on disk because a long-lived session can cross settings edits.
    if (await readClaudePrecomputeCompactionOptOut(params.cwd, this.claudeConfigDir)) {
      return null;
    }
    if (params.signal?.aborted) {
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
    // Anchor repeat-summary suppression until the adopted fork grows past remaining headroom.
    this.adoptedCompactions.set(prepared.nativeThreadId, {});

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
    // so we never mutate the host runner's process.env. Always resolve the SDK from the
    // runner's own module location (never from the untrusted workspace cwd).
    const childEnv = buildClaudeChildEnv({
      ...(this.baseEnv ? { sourceEnv: this.baseEnv } : {}),
      claudeConfigDir: this.claudeConfigDir,
      ...(this.extraAllowedEnv ? { extraAllowedEnv: this.extraAllowedEnv } : {}),
    });
    const sdkModuleUrl = resolveClaudeSdkModuleUrl();
    const script =
      "const { forkSession } = await import(process.env.BM_CLAUDE_SDK_URL);" +
      "const res = await forkSession(process.env.BM_FORK_SESSION_ID, JSON.parse(process.env.BM_FORK_OPTIONS));" +
      "process.stdout.write(JSON.stringify(res));";
    const { stdout } = await execFileAsync(process.execPath, ["--input-type=module", "-e", script], {
      cwd: this.workspaceRoot,
      env: {
        ...childEnv,
        BM_CLAUDE_SDK_URL: sdkModuleUrl,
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
          ...({ settings: { precomputeCompactionEnabled: false } } as Record<string, unknown>),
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
    let retainedTokens: number | undefined;
    const adoptedCompaction = this.adoptedCompactions.get(ctx.nativeThreadId);
    if (adoptedCompaction !== undefined) {
      const stepInput = usage.inputTokens ?? usage.usedTokens;
      if (stepInput > 0) {
        adoptedCompaction.inputTokens ??= stepInput;
      }
      retainedTokens = adoptedCompaction.inputTokens;
      const threshold =
        usage.autoCompactThreshold ?? this.autoCompactThresholds.get(ctx.nativeThreadId);
      if (
        retainedTokens !== undefined &&
        shouldPrepareBackgroundCompaction(usage, threshold, retainedTokens)
      ) {
        this.adoptedCompactions.delete(ctx.nativeThreadId);
      }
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
      ...(retainedTokens !== undefined ? { retainedTokens } : {}),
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

      const effectivePrompt = resolveTurnPrompt(params, attemptResume);

      if (attempt > 1) {
        this.clearSteerBackgroundMoves(ctx);
        this.clearApiRetryTimer(ctx);
        ctx.inputQueue = new AsyncPushQueue<SDKUserMessage>();
        ctx.abortController = new AbortController();
        ctx.streamingBlocks.clear();
        ctx.activeForegroundTools.clear();
        ctx.streamingMessageSeq = undefined;
        ctx.taskToolUseIds.clear();
        ctx.nativeThreadId = undefined;
        ctx.sessionConfirmed = false;
        ctx.pendingUserMessageUuids.length = 0;
        ctx.pendingSteerUuids.clear();
        ctx.steerGeneration = 0;
        ctx.retryBudgetFailure = undefined;
        ctx.lastSyntheticErrorText = undefined;
        ctx.lastQueuedTurnCount = 0;
        ctx.lastSuccessResult = undefined;
        ctx.accumulatedUsage = undefined;
        ctx.accumulatedText = "";
      }

      const initialUuid = crypto.randomUUID();
      ctx.pendingUserMessageUuids.push(initialUuid);
      const userContent =
        params.attachments && params.attachments.length > 0
          ? await buildClaudeUserMessageContent(effectivePrompt, params.attachments)
          : effectivePrompt;
      ctx.inputQueue.push(
        makeUserMessage(userContent, attemptResume ? params.nativeThreadId : "", initialUuid),
      );

      if (attemptResume && params.nativeThreadId) {
        await this.awaitPreviousClaudeExit(params.nativeThreadId);
      }

      let attemptChild: ClaudeGroupChildProcess | undefined;
      let attemptStderrTail = "";
      let resolveAttemptExit: (() => void) | undefined;
      const resumedSessionId = attemptResume ? params.nativeThreadId : undefined;
      const spawnProcess = this.createSpawnClaudeCodeProcess({
        onChild: (child) => {
          attemptChild = child;
          ctx.activeChild = child;
          // A CLI that never started emits "error" and no "exit"; tracking it would make every
          // later resume of the session wait out the timeout.
          if (child.pid === undefined) {
            return;
          }
          const entry = {
            sessionId: () => ctx.nativeThreadId ?? resumedSessionId,
            exited: new Promise<void>((resolve) => {
              resolveAttemptExit = resolve;
            }),
          };
          this.runningClaudeProcesses.add(entry);
          void entry.exited.then(() => this.runningClaudeProcesses.delete(entry));
        },
        onStderr: (chunk) => {
          attemptStderrTail = appendBoundedStderr(attemptStderrTail, chunk);
        },
        onExit: () => {
          resolveAttemptExit?.();
          if (ctx.activeChild === attemptChild) {
            ctx.activeChild = undefined;
          }
        },
      });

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
        ...(spawnProcess ? { spawnClaudeCodeProcess: spawnProcess } : {}),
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
        const stderrSummary = attemptStderrTail.trim();
        attemptChild?.terminateGroup(SHUTDOWN_KILL_GRACE_MS);
        if (ctx.activeChild === attemptChild) {
          ctx.activeChild = undefined;
        }
        if (
          attemptResume &&
          attempt === 1 &&
          (isSessionNotFoundMessage(message) ||
            (stderrSummary.length > 0 && isSessionNotFoundMessage(stderrSummary)))
        ) {
          ctx.recoveredFromLostSession = true;
          ctx.previousNativeThreadId = params.nativeThreadId;
          attemptResume = false;
          continue;
        }
        const displayMessage =
          stderrSummary && !message.includes(stderrSummary)
            ? `${message} (${stderrSummary})`
            : message;
        this.finalizeTurn(ctx, {
          kind: "run.failed",
          thread_id: ctx.threadId,
          run_id: ctx.runId,
          ...(ctx.nativeThreadId ? { native_thread_id: ctx.nativeThreadId } : {}),
          data: {
            error_code: "claude_start_failed",
            error_message: redactSecrets(displayMessage),
          },
        });
        return;
      }

      ctx.queryHandle = handle;
      if (this.backgroundCompactionEnabled) {
        void this.claimBackgroundCompaction(handle);
      }
      if (ctx.pendingSteerUuids.size > 0) {
        this.scheduleSteerBackgroundMoves(ctx);
      }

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
        const stderrSummary = attemptStderrTail.trim();
        if (
          attemptResume &&
          !ctx.sessionConfirmed &&
          !ctx.hasStreamedOutput &&
          !ctx.interruptRequested &&
          attempt === 1 &&
          (isSessionNotFoundMessage(message) ||
            (stderrSummary.length > 0 && isSessionNotFoundMessage(stderrSummary)))
        ) {
          shouldRetryFreshSession = true;
          ctx.recoveredFromLostSession = true;
          ctx.previousNativeThreadId = params.nativeThreadId;
        } else if (!ctx.settled) {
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
          } else if (ctx.retryBudgetFailure) {
            this.finalizeTurn(ctx, {
              kind: "run.failed",
              thread_id: ctx.threadId,
              run_id: ctx.runId,
              ...(ctx.nativeThreadId ? { native_thread_id: ctx.nativeThreadId } : {}),
              data: {
                error_code: ctx.retryBudgetFailure.errorCode,
                error_message: redactSecrets(ctx.retryBudgetFailure.errorMessage),
                ...(ctx.accumulatedUsage ? { usage: ctx.accumulatedUsage } : {}),
              },
            });
          } else if (ctx.abortController.signal.aborted) {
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
            const displayMessage =
              stderrSummary && !message.includes(stderrSummary)
                ? `${message} (${stderrSummary})`
                : message;
            this.finalizeTurn(ctx, {
              kind: "run.failed",
              thread_id: ctx.threadId,
              run_id: ctx.runId,
              ...(ctx.nativeThreadId ? { native_thread_id: ctx.nativeThreadId } : {}),
              data: {
                error_code: "claude_stream_error",
                error_message: redactSecrets(displayMessage),
              },
            });
          }
          return;
        }
      } finally {
        this.clearSteerBackgroundMoves(ctx);
        this.clearApiRetryTimer(ctx);
        ctx.inputQueue.close();
        if (ctx.queryHandle === handle) {
          ctx.queryHandle = undefined;
        }
        try {
          handle.close();
        } catch {
          // ignore
        }
        if (attemptChild) {
          attemptChild.terminateGroup(SHUTDOWN_KILL_GRACE_MS);
          if (ctx.activeChild === attemptChild) {
            ctx.activeChild = undefined;
          }
        }
      }

      if (shouldRetryFreshSession && attempt === 1) {
        attemptResume = false;
        continue;
      }

      // If stream ended cleanly without reaching final settlement:
      // - If user interrupted -> run.interrupted
      // - If provider retry silence budget elapsed -> run.failed (preserving native_thread_id)
      // - If abortController aborted -> run.interrupted
      // - If any accepted steer remained unanswered (pendingUserMessageUuids or queued_turn_count > 0) -> run.failed (#5)
      // - If a non-error result settled all prompts -> run.completed
      // - Otherwise (unexpected EOF without any result message) -> run.failed (#14)
      if (!ctx.settled) {
        if (ctx.interruptRequested) {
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
        } else if (ctx.retryBudgetFailure) {
          this.finalizeTurn(ctx, {
            kind: "run.failed",
            thread_id: ctx.threadId,
            run_id: ctx.runId,
            ...(ctx.nativeThreadId ? { native_thread_id: ctx.nativeThreadId } : {}),
            data: {
              error_code: ctx.retryBudgetFailure.errorCode,
              error_message: redactSecrets(ctx.retryBudgetFailure.errorMessage),
              ...(ctx.accumulatedUsage ? { usage: ctx.accumulatedUsage } : {}),
            },
          });
        } else if (ctx.abortController.signal.aborted) {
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
          const stderrSummary = attemptStderrTail.trim();
          const eofMessage = stderrSummary
            ? `Claude stream ended unexpectedly before producing a final result (${stderrSummary})`
            : "Claude stream ended unexpectedly before producing a final result";
          this.finalizeTurn(ctx, {
            kind: "run.failed",
            thread_id: ctx.threadId,
            run_id: ctx.runId,
            ...(ctx.nativeThreadId ? { native_thread_id: ctx.nativeThreadId } : {}),
            data: {
              error_code: "claude_unexpected_eof",
              error_message: redactSecrets(eofMessage),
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

    if (msgType === "command_lifecycle") {
      const commandUuid = asString(rawMessage.command_uuid);
      const state = asString(rawMessage.state);
      if (
        commandUuid &&
        (state === "started" ||
          state === "cancelled" ||
          state === "discarded" ||
          state === "refused")
      ) {
        this.markSteersConsumed(ctx, [commandUuid]);
      }
      return "continue";
    }

    const echoedUuids = extractEchoedPromptUuids(rawMessage);
    if (echoedUuids.length > 0) {
      this.markSteersConsumed(ctx, echoedUuids);
    }

    if (msgType === "system") {
      const subtype = asString(rawMessage.subtype);
      if (sessionId) {
        ctx.nativeThreadId = sessionId;
      }
      if (subtype === "init") {
        ctx.sessionConfirmed = true;
      }
      if (!ctx.startedEmitted) {
        this.emitRunStarted(ctx);
      }
      if (
        subtype === "compact_boundary" ||
        (subtype === "status" && asString(rawMessage.status) === "compacting")
      ) {
        ctx.nativeCompactionObserved = true;
        if (ctx.nativeThreadId) {
          this.adoptedCompactions.delete(ctx.nativeThreadId);
        }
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
      } else if (subtype === "api_retry") {
        this.handleApiRetry(ctx, rawMessage);
      } else if (subtype === "task_started") {
        this.handleTaskStarted(ctx, rawMessage);
      } else if (subtype === "task_updated") {
        this.handleTaskUpdated(ctx, rawMessage);
      }
      return "continue";
    }

    if (msgType === "stream_event") {
      this.clearApiRetryTimer(ctx);
      if (!ctx.startedEmitted) {
        this.emitRunStarted(ctx);
      }
      this.handleStreamEvent(ctx, rawMessage.event, rawMessage.parent_tool_use_id);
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
      this.clearApiRetryTimer(ctx);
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
      this.clearApiRetryTimer(ctx);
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
        (isError && ctx.lastSyntheticErrorText ? ctx.lastSyntheticErrorText : undefined) ||
        (subtype && subtype !== "success" ? `Claude turn ended with ${subtype}` : "Claude turn failed");

      if (
        isError &&
        attemptingResume &&
        !ctx.sessionConfirmed &&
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

      // Resuming a session whose background task was stopped, Claude Code first settles that task's
      // notification with a result of its own. It answers no user message, so the turn goes on.
      const origin = isRecord(rawMessage.origin) ? asString(rawMessage.origin.kind) : undefined;
      if (origin === "task-notification" && ctx.pendingUserMessageUuids.length > 0) {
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
        this.markSteersConsumed(ctx, consumedUuids);
      } else if (singleUuid) {
        const idx = ctx.pendingUserMessageUuids.indexOf(singleUuid);
        if (idx !== -1) ctx.pendingUserMessageUuids.splice(idx, 1);
        this.markSteersConsumed(ctx, [singleUuid]);
      } else if (ctx.pendingUserMessageUuids.length > 0) {
        const shifted = ctx.pendingUserMessageUuids.shift();
        if (shifted) {
          this.markSteersConsumed(ctx, [shifted]);
        }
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

  private handleStreamEvent(
    ctx: ActiveClaudeTurn,
    rawEvent: unknown,
    parentToolUseId?: unknown,
  ): void {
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
        if (!asString(parentToolUseId)) {
          ctx.streamingMessageSeq = ctx.assistantMessageSeq;
        }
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

      case "message_stop": {
        if (!asString(parentToolUseId)) {
          ctx.streamingMessageSeq = undefined;
          this.scheduleSteerBackgroundMoves(ctx);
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
          this.trackForegroundToolCall(ctx, toolId, toolName, block.input, parentToolUseId);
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
          if (isRunInBackgroundInput(parsedArgs)) {
            const tracked = ctx.activeForegroundTools.get(blockState.id);
            if (tracked) {
              tracked.backgrounded = true;
            }
            this.cancelSteerBackgroundMove(ctx, blockState.id);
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
    const isSynthetic =
      asString(message.model) === "<synthetic>" || rawMessage.isSynthetic === true;
    if (!isSynthetic) {
      this.clearApiRetryTimer(ctx);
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
        this.trackForegroundToolCall(
          ctx,
          toolId,
          toolName,
          block.input,
          rawMessage.parent_tool_use_id,
        );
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
        if (isSynthetic) {
          // Synthetic CLI frames (e.g. "API Error: 503") during retries are not model recovery
          // or normal output; keep the text as fallback failure context only.
          const trimmed = block.text.trim();
          if (trimmed.length > 0) {
            ctx.lastSyntheticErrorText = trimmed;
          }
          continue;
        }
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

      ctx.activeForegroundTools.delete(toolUseId);
      this.cancelSteerBackgroundMove(ctx, toolUseId);

      const toolName = ctx.seenToolNames.get(toolUseId) ?? "tool";
      const toolArgs = ctx.seenToolArgs.get(toolUseId);
      const isError = block.is_error === true;
      const status: AgentTurnItemStatus = isError ? "failed" : "completed";
      const rawToolUseResult = rawMessage.tool_use_result;
      const contentErrorText = isError ? extractTextFromToolContent(block.content) : undefined;
      const structuredErrorText = isError ? extractTextFromToolContent(rawToolUseResult) : undefined;
      const errorText = contentErrorText ?? structuredErrorText;

      let resultBody: unknown;
      if (isError) {
        if (isEmptyToolUseResult(rawToolUseResult)) {
          resultBody = block.content;
        } else if (isRecord(rawToolUseResult) && contentErrorText && !structuredErrorText) {
          // Preserve structured tool fields (e.g. WebSearch query/results) while retaining
          // the provider's error text from block.content.
          resultBody = {
            ...rawToolUseResult,
            error: contentErrorText,
          };
        } else {
          resultBody = rawToolUseResult;
        }
      } else {
        resultBody = rawToolUseResult !== undefined ? rawToolUseResult : block.content;
      }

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
            ...(isError && errorText ? { error: redactSecrets(errorText) } : {}),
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
    this.clearSteerBackgroundMoves(ctx);
    this.clearApiRetryTimer(ctx);
    ctx.inputQueue.close();
    this.expirePendingRequestsForRun(ctx.runId, "turn_ended");
    this.activeTurnsByRunId.delete(ctx.runId);
    this.emit(terminalEvent);
  }

  /** Waits up to 10 seconds for an earlier CLI of `sessionId` to exit before resuming it. */
  private async awaitPreviousClaudeExit(sessionId: string): Promise<void> {
    const pending = [...this.runningClaudeProcesses]
      .filter((entry) => entry.sessionId() === sessionId)
      .map((entry) => entry.exited);
    if (pending.length === 0) {
      return;
    }
    let timer: NodeJS.Timeout | undefined;
    const timedOut = await Promise.race([
      Promise.all(pending).then(() => false),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(true), CLAUDE_PREVIOUS_EXIT_TIMEOUT_MS);
        timer.unref?.();
      }),
    ]);
    clearTimeout(timer);
    if (timedOut) {
      this.log?.("warn", "Claude CLI of the resumed session did not exit in time", { sessionId });
    }
  }

  private createSpawnClaudeCodeProcess(hooks: {
    readonly onChild?: (child: ClaudeGroupChildProcess) => void;
    readonly onStderr?: (chunk: string) => void;
    readonly onExit?: () => void;
  }): ClaudeSdkOptions["spawnClaudeCodeProcess"] | undefined {
    if (this.spawnClaudeCodeProcess) {
      return this.spawnClaudeCodeProcess;
    }
    if (process.platform === "win32") {
      return undefined;
    }
    return (spawnOptions) => {
      const child = spawnClaudeProcessGroup(spawnOptions, {
        ...(hooks.onStderr ? { onStderr: hooks.onStderr } : {}),
        ...(hooks.onExit ? { onExit: hooks.onExit } : {}),
      });
      hooks.onChild?.(child);
      return child;
    };
  }

  private trackForegroundToolCall(
    ctx: ActiveClaudeTurn,
    toolUseId: string,
    toolName: string,
    input: unknown,
    parentToolUseId?: unknown,
  ): void {
    if (asString(parentToolUseId)) {
      return;
    }
    if (!FOREGROUND_BACKGROUNDABLE_TOOLS.has(toolName)) {
      return;
    }
    const backgrounded = isRunInBackgroundInput(input);
    const existing = ctx.activeForegroundTools.get(toolUseId);
    if (existing) {
      if (backgrounded) {
        existing.backgrounded = true;
        this.cancelSteerBackgroundMove(ctx, toolUseId);
      }
      return;
    }
    ctx.activeForegroundTools.set(toolUseId, {
      toolUseId,
      toolName,
      ...(ctx.streamingMessageSeq !== undefined
        ? { streamingMessageSeq: ctx.streamingMessageSeq }
        : {}),
      backgrounded,
    });
    if (!backgrounded && ctx.pendingSteerUuids.size > 0) {
      this.scheduleSteerBackgroundMoves(ctx);
    }
  }

  private handleTaskStarted(ctx: ActiveClaudeTurn, rawMessage: Record<string, unknown>): void {
    const toolUseId = asString(rawMessage.tool_use_id);
    const taskId = asString(rawMessage.task_id);
    if (taskId && toolUseId) {
      ctx.taskToolUseIds.set(taskId, toolUseId);
    }
    if (!toolUseId) {
      return;
    }
    if (rawMessage.is_backgrounded === true) {
      const existing = ctx.activeForegroundTools.get(toolUseId);
      if (existing) {
        existing.backgrounded = true;
      }
      this.cancelSteerBackgroundMove(ctx, toolUseId);
      return;
    }
    const parentTaskId = asString(rawMessage.parent_task_id);
    const spawnDepth =
      typeof rawMessage.spawn_depth === "number" ? rawMessage.spawn_depth : undefined;
    if (parentTaskId || (spawnDepth !== undefined && spawnDepth > 1)) {
      return;
    }
    if (!ctx.activeForegroundTools.has(toolUseId)) {
      const toolName = ctx.seenToolNames.get(toolUseId) ?? "Task";
      ctx.activeForegroundTools.set(toolUseId, {
        toolUseId,
        toolName,
        backgrounded: false,
      });
    }
    if (ctx.pendingSteerUuids.size > 0) {
      this.scheduleSteerBackgroundMoves(ctx);
    }
  }

  private handleTaskUpdated(ctx: ActiveClaudeTurn, rawMessage: Record<string, unknown>): void {
    const patch = isRecord(rawMessage.patch) ? rawMessage.patch : undefined;
    if (patch?.is_backgrounded !== true) {
      return;
    }
    const taskId = asString(rawMessage.task_id);
    const toolUseId =
      asString(rawMessage.tool_use_id) ?? (taskId ? ctx.taskToolUseIds.get(taskId) : undefined);
    if (!toolUseId) {
      return;
    }
    const existing = ctx.activeForegroundTools.get(toolUseId);
    if (existing) {
      existing.backgrounded = true;
    }
    this.cancelSteerBackgroundMove(ctx, toolUseId);
  }

  private markSteersConsumed(ctx: ActiveClaudeTurn, uuids: ReadonlyArray<string>): void {
    let changed = false;
    for (const uuid of uuids) {
      if (ctx.pendingSteerUuids.delete(uuid)) {
        changed = true;
      }
    }
    if (changed && ctx.pendingSteerUuids.size === 0) {
      this.clearSteerBackgroundMoves(ctx);
    }
  }

  /**
   * When steers are unread and a foreground shell/subagent is running, ask Claude Code
   * to background it so it can read the steer. A tool whose message is still streaming
   * waits for message_stop: a later tool of the same message can still arrive.
   * A `false` return can race CLI task registration, so retry every second up to
   * `steerMoveRetryWindowMs` while the steer stays unread and the tool stays foreground.
   */
  private scheduleSteerBackgroundMoves(ctx: ActiveClaudeTurn): void {
    if (
      ctx.settled ||
      ctx.interruptRequested ||
      ctx.inputQueue.isClosed() ||
      ctx.pendingSteerUuids.size === 0
    ) {
      return;
    }
    const handle = ctx.queryHandle;
    if (!handle || typeof handle.backgroundTasks !== "function") {
      return;
    }
    const backgroundTasks = handle.backgroundTasks.bind(handle);

    const currentSteerGeneration = ctx.steerGeneration;

    for (const [toolUseId, call] of ctx.activeForegroundTools) {
      if (
        call.backgrounded ||
        (call.streamingMessageSeq !== undefined &&
          call.streamingMessageSeq === ctx.streamingMessageSeq) ||
        ctx.steerBackgroundMoves.has(toolUseId) ||
        (call.exhaustedSteerGeneration !== undefined &&
          call.exhaustedSteerGeneration >= currentSteerGeneration)
      ) {
        continue;
      }

      let cancelled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let retryDeadline = 0;

      const markWindowExhausted = (): void => {
        const current = ctx.activeForegroundTools.get(toolUseId);
        if (current) {
          current.exhaustedSteerGeneration = currentSteerGeneration;
        }
      };

      const cleanup = (): void => {
        cancelled = true;
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
        if (ctx.steerBackgroundMoves.get(toolUseId) === cleanup) {
          ctx.steerBackgroundMoves.delete(toolUseId);
        }
      };

      const isStillEligible = (): boolean => {
        if (
          cancelled ||
          ctx.settled ||
          ctx.interruptRequested ||
          ctx.inputQueue.isClosed() ||
          ctx.queryHandle !== handle ||
          ctx.pendingSteerUuids.size === 0
        ) {
          return false;
        }
        const current = ctx.activeForegroundTools.get(toolUseId);
        return current !== undefined && !current.backgrounded;
      };

      const attemptMove = async (): Promise<void> => {
        timer = undefined;
        if (!isStillEligible()) {
          cleanup();
          return;
        }
        const now = Date.now();
        if (retryDeadline === 0) {
          retryDeadline = now + this.steerMoveRetryWindowMs;
        } else if (now >= retryDeadline) {
          markWindowExhausted();
          cleanup();
          return;
        }
        try {
          const moved = await backgroundTasks(toolUseId);
          if (cancelled) {
            return;
          }
          if (moved) {
            const current = ctx.activeForegroundTools.get(toolUseId);
            if (current) {
              current.backgrounded = true;
            }
            cleanup();
            return;
          }
        } catch (err) {
          this.log?.("warn", "Claude backgroundTasks() failed while steering", {
            runId: ctx.runId,
            toolUseId,
            error: redactSecrets(err instanceof Error ? err.message : String(err)),
          });
          markWindowExhausted();
          cleanup();
          return;
        }

        if (!isStillEligible()) {
          cleanup();
          return;
        }
        const remaining = retryDeadline - Date.now();
        if (remaining <= 0 || this.steerMoveRetryIntervalMs >= remaining) {
          markWindowExhausted();
          cleanup();
          return;
        }
        timer = setTimeout(() => {
          void attemptMove();
        }, this.steerMoveRetryIntervalMs);
        timer.unref?.();
      };

      ctx.steerBackgroundMoves.set(toolUseId, cleanup);
      void attemptMove();
    }
  }

  private cancelSteerBackgroundMove(ctx: ActiveClaudeTurn, toolUseId: string): void {
    const cancel = ctx.steerBackgroundMoves.get(toolUseId);
    if (cancel) {
      cancel();
    }
  }

  private clearSteerBackgroundMoves(ctx: ActiveClaudeTurn): void {
    for (const cancel of [...ctx.steerBackgroundMoves.values()]) {
      cancel();
    }
    ctx.steerBackgroundMoves.clear();
  }

  private handleApiRetry(ctx: ActiveClaudeTurn, rawMessage: Record<string, unknown>): void {
    if (ctx.settled || ctx.interruptRequested) {
      return;
    }
    this.clearApiRetryTimer(ctx);

    const attempt = typeof rawMessage.attempt === "number" ? rawMessage.attempt : 1;
    const maxRetries = typeof rawMessage.max_retries === "number" ? rawMessage.max_retries : undefined;
    const errorStatus =
      typeof rawMessage.error_status === "number" ? rawMessage.error_status : undefined;
    const error = asString(rawMessage.error);

    // Silence budget resets on every new api_retry attempt so an actively retrying turn
    // is never killed prematurely while a truly hung request still settles as failed.
    const timer = setTimeout(() => {
      if (ctx.settled || ctx.interruptRequested) {
        return;
      }
      ctx.activeApiRetry = undefined;
      const errorCode =
        errorStatus !== undefined ? `api_error_${errorStatus}` : "claude_api_retry_timeout";
      const details = [
        errorStatus !== undefined ? `HTTP ${errorStatus}` : undefined,
        error,
      ]
        .filter((part): part is string => Boolean(part))
        .join(": ");
      const attemptLabel = maxRetries !== undefined ? `${attempt}/${maxRetries}` : String(attempt);
      const errorMessage = details
        ? `Claude API retry stalled after attempt ${attemptLabel} (${details})`
        : `Claude API retry stalled after attempt ${attemptLabel}`;
      ctx.retryBudgetFailure = { errorCode, errorMessage };

      const handle = ctx.queryHandle;
      if (handle && typeof handle.interrupt === "function") {
        void Promise.resolve(handle.interrupt()).catch(() => {});
      }
      try {
        handle?.close();
      } catch {
        // ignore
      }
      if (!ctx.abortController.signal.aborted) {
        ctx.abortController.abort(new Error(errorMessage));
      }
      ctx.activeChild?.terminateGroup(SHUTDOWN_KILL_GRACE_MS);

      // Force settlement even if the SDK stream/close hangs, preserving native_thread_id.
      this.finalizeTurn(ctx, {
        kind: "run.failed",
        thread_id: ctx.threadId,
        run_id: ctx.runId,
        ...(ctx.nativeThreadId ? { native_thread_id: ctx.nativeThreadId } : {}),
        data: {
          error_code: errorCode,
          error_message: redactSecrets(errorMessage),
          ...(ctx.accumulatedUsage ? { usage: ctx.accumulatedUsage } : {}),
        },
      });
    }, this.apiRetryBudgetMs);
    timer.unref?.();

    ctx.activeApiRetry = {
      attempt,
      ...(maxRetries !== undefined ? { maxRetries } : {}),
      ...(errorStatus !== undefined ? { errorStatus } : {}),
      ...(error ? { error } : {}),
      timer,
    };
  }

  private clearApiRetryTimer(ctx: ActiveClaudeTurn): void {
    if (ctx.activeApiRetry) {
      clearTimeout(ctx.activeApiRetry.timer);
      ctx.activeApiRetry = undefined;
    }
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
        killSignal: "SIGKILL",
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

export function resolveClaudeSdkModuleUrl(): string {
  const resolved = import.meta.resolve?.("@anthropic-ai/claude-agent-sdk");
  if (resolved) {
    return resolved;
  }
  const req = createRequire(import.meta.url);
  return pathToFileURL(req.resolve("@anthropic-ai/claude-agent-sdk")).href;
}
