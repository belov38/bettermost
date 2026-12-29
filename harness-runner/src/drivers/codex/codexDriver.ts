import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";

import { isCodexAuthOwnedByBettermost } from "../../core/authOwnership.js";
import { hasListeningDescendantServer } from "../../core/backgroundServers.js";
import { SteerNotDeliveredError } from "../../core/driver.js";
import type {
  BackgroundWorkCheckParams,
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
import {
  BETTERMOST_COWORK_INSTRUCTIONS,
  DEFAULT_BETTERMOST_MCP_SERVER_NAME,
  type TurnMcpConfig,
} from "../../core/mcp.js";
import {
  attachmentExtension,
  CODEX_AUDIO_EXTENSIONS,
  CODEX_AUDIO_FILE_BUDGET_BYTES,
  CODEX_DECODED_AUDIO_BUDGET_BYTES,
  inspectCodexAudioFile,
  MAX_CODEX_AUDIO_TOTAL_BYTES,
  MAX_NATIVE_IMAGE_BYTES,
  readBoundedFileBytes,
  resolveImageMimeType,
  sniffImageMimeTypeFromBytes,
  STANDARD_IMAGE_MIME_TYPES,
} from "../../core/mediaAttachments.js";
import type { ProcessLedger, TrackedProcessHandle } from "../../core/processLedger.js";
import { redactSecrets } from "../../core/redact.js";
import { makeUnavailableUsageLimits, UsageLimitsCache } from "../../core/usageLimits.js";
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
  ProviderUsageLimitsSnapshot,
  RunnerEventPayload,
  TurnAttachment,
} from "../../protocol/types.js";
import { buildCodexChildEnv, parseLaunchArgs } from "./env.js";
import {
  classifyCodexTerminalFailure,
  extractCodexErrorCode,
  mergeCodexRateLimits,
  needsQuotaCheckForStalledRetry,
  parseCodexRateLimitSnapshot,
  stripTerminalEscapes,
  type CodexRateLimitSnapshot,
} from "./errorClassification.js";
import { JsonRpcClient, JsonRpcError, type JsonRpcId } from "./jsonRpcClient.js";
import {
  collectUnreadSteers,
  createCodexSteerState,
  formatCarriedSteersPrompt,
  recordCodexSteers,
  type CodexSteerState,
  type PendingCodexSteer,
} from "./steerReceipts.js";
import {
  accumulateCodexTurnTokenUsage,
  completeCodexTurnTokenUsage,
  makeCodexTurnTokenUsageState,
  type CodexTurnTokenUsageState,
} from "./turnTokenUsage.js";
import {
  CODEX_USAGE_FAILED_MESSAGE,
  codexAccountSupportsUsageLimits,
  parseCodexRateLimitsNotification,
  parseCodexRateLimitsResponse,
} from "./usageLimits.js";

const execFileAsync = promisify(execFile);

const DEFAULT_RPC_TIMEOUT_MS = 30_000;
const CONTROL_RPC_TIMEOUT_MS = 15_000;
const DEFAULT_USAGE_LIMITS_TIMEOUT_MS = 5_000;
const THREAD_CLOSE_WAIT_TIMEOUT_MS = 5_000;
const DEFAULT_PROVIDER_RETRY_TIMEOUT_MS = 6 * 60 * 1000;
const TITLE_EXEC_TIMEOUT_MS = 10_000;
const MAX_TITLE_STDOUT_BYTES = 64 * 1024;
const MAX_SETTLED_NATIVE_TURN_IDS = 512;
const MAX_PRE_START_BUFFERED_TURN_IDS = 8;
const MAX_PRE_START_BUFFERED_EVENTS_PER_TURN = 256;

export const CODEX_BACKGROUND_COMPACTION_THRESHOLD_PERCENT = 85;

// Codex compacts beside the turn and swaps the result in at a step boundary, keeping what came
// after its cut. Older Codex (<0.163.0) and early 0.163 prereleases accept only the boolean flag;
// Codex 0.163.0+ accepts the table form so we start at 85% instead of the 65% default when the
// user has not configured a custom model_auto_compact_token_limit.
export const CODEX_BACKGROUND_COMPACTION_CONFIG = {
  "features.async_compaction": true,
  suppress_unstable_features_warning: true,
} as const;

export const CODEX_LATE_BACKGROUND_COMPACTION_CONFIG = {
  ...CODEX_BACKGROUND_COMPACTION_CONFIG,
  "features.async_compaction": {
    enabled: true,
    model_async_compact_threshold_percent: CODEX_BACKGROUND_COMPACTION_THRESHOLD_PERCENT,
  },
} as const;

export const CODEX_DRIVER_CAPABILITIES: DriverCapabilities = {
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
  readonly usageLimitsTimeoutMs?: number;
  readonly usageLimitsCacheTtlMs?: number;
  readonly backgroundCompactionEnabled?: boolean;
  readonly providerRetryTimeoutMs?: number;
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
  resolvedModel?: string;
  startedEmitted: boolean;
  settled: boolean;
  awaitingTurnStart: boolean;
  readonly bufferedPreStartNotifications: Map<
    string,
    Array<{ readonly method: string; readonly params: Record<string, unknown> }>
  >;
  pendingInterrupt: boolean;
  interruptSent: boolean;
  interruptConfirmed: boolean;
  autoApproveRemaining: boolean;
  latestUsage?: AgentTokenUsage;
  readonly planMarkdownByItem: Map<string, string>;
  readonly steerState: CodexSteerState;
  /** The turn ended with unread steers, which the thread's next turn takes from unreadSteersByThread. */
  steersCarried?: boolean;
  readonly messagePhases: Map<string, string>;
  readonly activeTaggedFinalAnswerItemIds: Set<string>;
  readonly completedFinalAnswerTexts: Set<string>;
  readonly completedFinalAnswerItems: Map<string, string>;
  readonly deferredFinalAnswerDeltas: Map<string, string[]>;
  hasStreamedTextDelta: boolean;
  hookItemSeq: number;
  latestProviderFailure?: {
    readonly nativeCode?: string;
    readonly errorInfo?: unknown;
    readonly message: string;
    readonly fromStalledRetry?: boolean;
  };
  retryWatchdog?: {
    readonly timer: NodeJS.Timeout;
    nativeCode?: string;
    errorInfo?: unknown;
    message: string;
  };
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

function extractAgentMessageText(item: Record<string, unknown>): string {
  if (typeof item.text === "string") {
    return item.text;
  }
  if (Array.isArray(item.content)) {
    const parts: string[] = [];
    for (const part of item.content) {
      if (isRecord(part) && typeof part.text === "string" && part.text.length > 0) {
        parts.push(part.text);
      }
    }
    if (parts.length > 0) {
      return parts.join("");
    }
  }
  return "";
}

function extractCompletedFinalTextFromTurnItems(rawItems: unknown): string[] {
  if (!Array.isArray(rawItems)) {
    return [];
  }
  const finalAnswers = new Map<string, string>();
  const allAgentTexts = new Map<string, string>();
  const seenTaggedFinalTexts = new Set<string>();

  for (let i = 0; i < rawItems.length; i += 1) {
    const item = rawItems[i];
    if (!isRecord(item) || asString(item.type) !== "agentMessage") {
      continue;
    }
    const text = extractAgentMessageText(item);
    if (text.trim().length === 0) {
      continue;
    }
    const phase = asString(item.phase);
    const isFinalAnswer = phase !== "commentary" && phase !== "partial_answer";
    const taggedFinalAnswer = phase === "final_answer";
    const itemKey = asString(item.id) ?? `turn_item_${i}`;

    allAgentTexts.set(itemKey, text);
    if (isFinalAnswer) {
      if (taggedFinalAnswer && seenTaggedFinalTexts.has(text)) {
        continue;
      }
      if (taggedFinalAnswer) {
        seenTaggedFinalTexts.add(text);
      }
      finalAnswers.set(itemKey, text);
    }
  }

  return finalAnswers.size > 0 ? [...finalAnswers.values()] : [...allAgentTexts.values()];
}

function parseSemver(version: string):
  | {
      readonly major: number;
      readonly minor: number;
      readonly patch: number;
      readonly prerelease?: string;
    }
  | undefined {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/.exec(version.trim());
  if (!match) {
    return undefined;
  }
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    ...(match[4] ? { prerelease: match[4] } : {}),
  };
}

function quoteGitPatchPath(filePath: string): string {
  if (!/[\s"\\]/.test(filePath)) {
    return filePath;
  }
  return `"${filePath.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

function formatCodexFileChangePatch(
  changes: ReadonlyArray<Record<string, unknown>>,
): string | undefined {
  const sections: string[] = [];
  for (const change of changes) {
    const oldPath = asString(change.path);
    const diff = typeof change.diff === "string" ? change.diff : "";
    if (!oldPath) {
      continue;
    }
    const kindObj = isRecord(change.kind) ? change.kind : undefined;
    const kindType =
      asString(kindObj?.type) ?? (typeof change.kind === "string" ? change.kind : "update");
    const movePath = kindType === "update" ? asString(kindObj?.move_path) : undefined;
    const newPath = movePath || oldPath;
    const rename =
      newPath === oldPath
        ? ""
        : `similarity index ${/^@@/m.test(diff) ? 0 : 100}%\nrename from ${quoteGitPatchPath(oldPath)}\nrename to ${quoteGitPatchPath(newPath)}\n`;
    const git = `diff --git ${quoteGitPatchPath(`a/${oldPath}`)} ${quoteGitPatchPath(`b/${newPath}`)}\n${rename}`;
    let section: string;
    if (kindType === "update" && diff.startsWith("diff --git ")) {
      section = diff;
    } else if (kindType === "update" && diff.startsWith("--- ")) {
      section = `${git}${diff}`;
    } else {
      let hunks = diff;
      if (kindType !== "update" && diff.length > 0 && !/^@@ /m.test(diff)) {
        const lines = diff.replace(/\r?\n$/, "").split(/\r?\n/);
        const prefix = kindType === "add" ? "+" : "-";
        const header =
          kindType === "add" ? `@@ -0,0 +1,${lines.length} @@` : `@@ -1,${lines.length} +0,0 @@`;
        hunks = `${header}\n${lines.map((line) => `${prefix}${line}`).join("\n")}\n`;
      }
      const before = kindType === "add" ? "/dev/null" : quoteGitPatchPath(`a/${oldPath}`);
      const after = kindType === "delete" ? "/dev/null" : quoteGitPatchPath(`b/${newPath}`);
      const mode =
        kindType === "add"
          ? "new file mode 100644\n"
          : kindType === "delete"
            ? "deleted file mode 100644\n"
            : "";
      section = `${git}${mode}--- ${before}\n+++ ${after}\n${hunks}`;
    }
    sections.push(section.endsWith("\n") ? section : `${section}\n`);
  }
  return sections.length > 0 ? sections.join("") : undefined;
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

// `codex-cli 0.159.0`, `codex-cli 0.160.0-alpha.1` or the npm CLI's bare `0.1.4161006`. Match the
// whole output so another binary's `name v1.2.3` or multi-line banner cannot supply a version
// (adapted from T3 Code #40788).
const CODEX_CLI_VERSION_PATTERN =
  /^(?:codex-cli[ \t]+)?v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)[ \t]*(?:\r?\n)?$/u;

/** Returns the Codex CLI version from `codex --version` output, or undefined for any other binary. */
export function parseCodexCliVersion(stdout: string): string | undefined {
  return CODEX_CLI_VERSION_PATTERN.exec(stdout)?.[1];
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

function buildCodexThreadConfig(options: {
  readonly mcp?: TurnMcpConfig;
  readonly clearServerName?: string;
  readonly backgroundCompactionEnabled: boolean;
  readonly lateBackgroundCompaction?: boolean;
}): Record<string, unknown> | undefined {
  const mcpOverride = buildCodexMcpConfigOverride(options.mcp, options.clearServerName);
  if (!options.backgroundCompactionEnabled && !mcpOverride) {
    return undefined;
  }
  return {
    ...(!options.backgroundCompactionEnabled
      ? {}
      : options.lateBackgroundCompaction
        ? CODEX_LATE_BACKGROUND_COMPACTION_CONFIG
        : CODEX_BACKGROUND_COMPACTION_CONFIG),
    ...(mcpOverride ?? {}),
  };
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
  private readonly usageLimitsTimeoutMs: number;
  private readonly usageLimitsCache: UsageLimitsCache;
  private readonly providerRetryTimeoutMs: number;
  private readonly baseEnv?: NodeJS.ProcessEnv;
  private readonly extraAllowedEnv?: ReadonlyArray<string>;
  private readonly hasListeningDescendantServerImpl: typeof hasListeningDescendantServer;
  private readonly log?: CodexDriverOptions["log"];

  private listener: DriverEventListener | undefined;
  private compactionObserver: DriverCompactionObserver | undefined;
  private backgroundCompactionEnabled: boolean;
  private processHandle: TrackedProcessHandle | undefined;
  private rpc: JsonRpcClient | undefined;
  private initializeResult: Record<string, unknown> | undefined;
  private sessionPromise: Promise<void> | undefined;
  private stopPromise: Promise<void> | undefined;
  private idleReleasePromise: Promise<boolean> | undefined;
  private activeProbes = 0;
  private pendingTurnStarts = 0;
  private cachedDefaultModel: string | undefined;
  private pendingAuthRefresh = false;
  private supportsRestartSteerReceipts = false;
  private supportsCompactionThreshold = false;
  private defaultCompactLimit = false;
  private rateLimitSnapshot: CodexRateLimitSnapshot | undefined;

  private readonly activeTurnsByRunId = new Map<string, ActiveTurnContext>();
  private readonly activeTurnsByNativeTurnId = new Map<string, ActiveTurnContext>();
  private readonly pendingTurnByNativeThread = new Map<string, ActiveTurnContext>();
  private readonly settledNativeTurnIds = new Set<string>();
  private readonly pendingRequests = new Map<string, PendingServerRequest>();
  private readonly activeTitleHandles = new Set<TrackedProcessHandle>();
  private readonly stoppingHandles = new Set<TrackedProcessHandle>();
  private readonly threadsWithMcp = new Map<string, string>();
  private readonly loadedThreadBackgroundCompaction = new Map<string, boolean>();
  private readonly threadClosings = new Map<
    string,
    { readonly promise: Promise<void>; readonly resolve: () => void }
  >();
  private readonly modelInputModalities = new Map<string, ReadonlySet<string>>();
  private readonly unreadSteersByThread = new Map<string, PendingCodexSteer[]>();
  private readonly tokenUsageByThread = new Map<string, CodexTurnTokenUsageState>();
  private readonly threadModelByNativeThreadId = new Map<string, string>();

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
    this.usageLimitsTimeoutMs = Math.max(
      500,
      options.usageLimitsTimeoutMs ?? DEFAULT_USAGE_LIMITS_TIMEOUT_MS,
    );
    this.usageLimitsCache = new UsageLimitsCache({
      ...(options.usageLimitsCacheTtlMs !== undefined
        ? { ttlMs: options.usageLimitsCacheTtlMs }
        : {}),
    });
    this.backgroundCompactionEnabled = options.backgroundCompactionEnabled ?? false;
    this.providerRetryTimeoutMs = Math.max(
      10,
      options.providerRetryTimeoutMs ?? DEFAULT_PROVIDER_RETRY_TIMEOUT_MS,
    );
    this.baseEnv = options.baseEnv;
    this.extraAllowedEnv = options.extraAllowedEnv;
    this.hasListeningDescendantServerImpl =
      options.hasListeningDescendantServerImpl ?? hasListeningDescendantServer;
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
      this.supportsRestartSteerReceipts = false;
      this.supportsCompactionThreshold = false;
      this.defaultCompactLimit = false;
      this.rateLimitSnapshot = undefined;
      this.threadsWithMcp.clear();
      this.loadedThreadBackgroundCompaction.clear();
      this.compactionObserver?.onSessionReset?.({ driverKind: "codex" });
      this.tokenUsageByThread.clear();
      this.threadModelByNativeThreadId.clear();
      this.settledNativeTurnIds.clear();
      this.resolveAllThreadClosings();
      try {
        handle.child.stdin?.end();
      } catch {
        // ignore
      }
      await handle.stop(2_000).catch(() => {});
      if (handle.child.exitCode === null && handle.child.signalCode === null) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 1_000);
          timer.unref?.();
          handle.child.once("exit", () => {
            clearTimeout(timer);
            resolve();
          });
        });
      }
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
    let accountRes: Record<string, unknown> | undefined;
    try {
      accountRes = (await rpc.request(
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

    let usageLimits: ProviderUsageLimitsSnapshot | undefined;
    if (authStatus === "authenticated") {
      usageLimits = await this.probeUsageLimitsBestEffort(rpc, accountRes, version);
    } else {
      this.usageLimitsCache.clear();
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
      ...(usageLimits ? { usageLimits } : {}),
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

    // Pop any unread steers from a prior interrupted/crashed turn on this thread so they are carried forward.
    const carriedSteers = this.unreadSteersByThread.get(params.threadId) ?? [];
    if (carriedSteers.length > 0) {
      this.unreadSteersByThread.delete(params.threadId);
    }
    const promptClientId =
      carriedSteers.length > 0 ? `prompt_${params.runId}_${randomUUID()}` : undefined;

    // Register run context immediately so concurrent interruptTurn is captured even during thread/start
    const turnCtx: ActiveTurnContext = {
      runId: params.runId,
      threadId: params.threadId,
      nativeThreadId: "",
      startedEmitted: false,
      settled: false,
      awaitingTurnStart: false,
      bufferedPreStartNotifications: new Map(),
      pendingInterrupt: false,
      interruptSent: false,
      interruptConfirmed: false,
      autoApproveRemaining: false,
      planMarkdownByItem: new Map(),
      steerState: createCodexSteerState({
        carriedSteers,
        ...(promptClientId ? { promptClientId } : {}),
      }),
      messagePhases: new Map(),
      activeTaggedFinalAnswerItemIds: new Set(),
      completedFinalAnswerTexts: new Set(),
      completedFinalAnswerItems: new Map(),
      deferredFinalAnswerDeltas: new Map(),
      hasStreamedTextDelta: false,
      hookItemSeq: 0,
    };
    this.activeTurnsByRunId.set(params.runId, turnCtx);
    this.pendingTurnStarts -= 1;

    try {
      let nativeThreadId: string | undefined;
      let resumedModel: string | undefined;
      let createdFreshThread = false;

      if (params.nativeThreadId) {
        const previousBg = this.loadedThreadBackgroundCompaction.get(params.nativeThreadId);
        // An in-place Codex thread/resume cannot change async compaction on an already-loaded thread;
        // unsubscribe first so the fresh thread/resume picks up the toggled setting.
        if (previousBg !== undefined && previousBg !== this.backgroundCompactionEnabled) {
          this.loadedThreadBackgroundCompaction.delete(params.nativeThreadId);
          try {
            await rpc.request(
              "thread/unsubscribe",
              { threadId: params.nativeThreadId },
              CONTROL_RPC_TIMEOUT_MS,
            );
          } catch (err) {
            this.log?.("debug", "Codex thread/unsubscribe before async compaction toggle ignored", {
              nativeThreadId: params.nativeThreadId,
              error: redactSecrets(err instanceof Error ? err.message : String(err)),
            });
          }
        }
        const previousMcpServerName = this.threadsWithMcp.get(params.nativeThreadId);
        const resumeConfig = buildCodexThreadConfig({
          ...(params.mcp ? { mcp: params.mcp } : {}),
          ...(!params.mcp && previousMcpServerName ? { clearServerName: previousMcpServerName } : {}),
          backgroundCompactionEnabled: this.backgroundCompactionEnabled,
          lateBackgroundCompaction: this.supportsCompactionThreshold && this.defaultCompactLimit,
        });
        try {
          const resumed = await this.resumeThread(
            rpc,
            params.nativeThreadId,
            params.cwd,
            params.model,
            resumeConfig,
          );
          nativeThreadId = resumed.nativeThreadId;
          this.loadedThreadBackgroundCompaction.set(
            nativeThreadId,
            this.backgroundCompactionEnabled,
          );
          // thread/resume applies new settings without sending thread/settings/updated, so
          // record the model Codex actually resumed on over any older settings update.
          resumedModel = resumed.model ?? params.model?.trim() ?? undefined;
          if (resumedModel) {
            this.threadModelByNativeThreadId.set(nativeThreadId, resumedModel);
          }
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
          this.loadedThreadBackgroundCompaction.delete(params.nativeThreadId);
          this.threadModelByNativeThreadId.delete(params.nativeThreadId);
          this.tokenUsageByThread.delete(params.nativeThreadId);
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
        const startConfig = buildCodexThreadConfig({
          ...(params.mcp ? { mcp: params.mcp } : {}),
          backgroundCompactionEnabled: this.backgroundCompactionEnabled,
          lateBackgroundCompaction: this.supportsCompactionThreshold && this.defaultCompactLimit,
        });
        const startRes = (await rpc.request(
          "thread/start",
          {
            cwd: params.cwd,
            ...(params.model ? { model: params.model } : {}),
            ...(params.mcp ? { developerInstructions: BETTERMOST_COWORK_INSTRUCTIONS } : {}),
            ...(startConfig ? { config: startConfig } : {}),
          },
          this.rpcTimeoutMs,
        )) as { thread?: { id?: string; model?: string }; model?: string };
        nativeThreadId = startRes?.thread?.id;
        if (!nativeThreadId) {
          throw new Error("Codex thread/start response did not include thread.id");
        }
        this.loadedThreadBackgroundCompaction.set(
          nativeThreadId,
          this.backgroundCompactionEnabled,
        );
        const startedModel =
          asString(startRes?.model) ??
          asString(startRes?.thread?.model) ??
          params.model?.trim() ??
          undefined;
        if (startedModel) {
          this.threadModelByNativeThreadId.set(nativeThreadId, startedModel);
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

      const promptWithCarriedSteers = formatCarriedSteersPrompt(carriedSteers, params.prompt);
      let effectivePrompt = promptWithCarriedSteers;
      if (createdFreshThread && params.handoff) {
        const injected = await this.tryInjectHandoff(rpc, nativeThreadId, params.handoff);
        if (!injected) {
          effectivePrompt = formatHandoffPromptPrefix(params.handoff, promptWithCarriedSteers);
        }
      }

      let effectiveModel =
        resumedModel ??
        params.model?.trim() ??
        this.threadModelByNativeThreadId.get(nativeThreadId) ??
        undefined;
      if (params.interactionMode === "plan" && !effectiveModel) {
        effectiveModel = await this.resolveDefaultModel(rpc);
      }
      if (effectiveModel) {
        turnCtx.resolvedModel = effectiveModel;
        this.threadModelByNativeThreadId.set(nativeThreadId, effectiveModel);
      }

      const policy = mapRuntimeMode(params.runtimeMode);
      const normalizedEffort = params.reasoningEffort?.trim() || undefined;
      const turnInput =
        params.attachments && params.attachments.length > 0
          ? await this.buildTurnInput(rpc, effectivePrompt, params.attachments, effectiveModel)
          : [{ type: "text", text: effectivePrompt }];
      const turnParams: Record<string, unknown> = {
        threadId: nativeThreadId,
        input: turnInput,
        ...(promptClientId ? { clientUserMessageId: promptClientId } : {}),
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
          data: {
            ...(turnCtx.resolvedModel ? { model: turnCtx.resolvedModel } : {}),
          },
        });
        return { nativeThreadId };
      }

      turnCtx.awaitingTurnStart = true;
      this.pendingTurnByNativeThread.set(nativeThreadId, turnCtx);

      let turnRes: { turn?: { id?: string; model?: string } } | undefined;
      try {
        if (!createdFreshThread && effectivePrompt.trim() === "/compact") {
          try {
            turnRes = (await rpc.request(
              "thread/compact/start",
              { threadId: nativeThreadId },
              this.rpcTimeoutMs,
            )) as { turn?: { id?: string; model?: string } } | undefined;
          } catch (err) {
            if (err instanceof JsonRpcError && err.code === -32601) {
              turnRes = (await rpc.request("turn/start", turnParams, this.rpcTimeoutMs)) as {
                turn?: { id?: string; model?: string };
              };
            } else {
              throw err;
            }
          }
        } else {
          turnRes = (await rpc.request("turn/start", turnParams, this.rpcTimeoutMs)) as {
            turn?: { id?: string; model?: string };
          };
        }
      } finally {
        turnCtx.awaitingTurnStart = false;
      }
      const nativeTurnId = asString(turnRes?.turn?.id);
      const turnModel = asString(turnRes?.turn?.model);
      if (turnModel) {
        turnCtx.resolvedModel = turnModel;
        this.threadModelByNativeThreadId.set(nativeThreadId, turnModel);
      }

      // Older Codex versions (<0.166) do not echo clientUserMessageId on userMessage items,
      // so treat carried steers as delivered once turn/start is accepted.
      if (!this.supportsRestartSteerReceipts && carriedSteers.length > 0) {
        turnCtx.steerState.carriedSteersRecorded = true;
      }

      // Guard against resurrecting a turn that already completed before turn/start resolved
      if (turnCtx.settled) {
        turnCtx.bufferedPreStartNotifications.clear();
        if (this.pendingTurnByNativeThread.get(nativeThreadId) === turnCtx) {
          this.pendingTurnByNativeThread.delete(nativeThreadId);
        }
        if (nativeTurnId) {
          this.markNativeTurnSettled(nativeTurnId);
        }
        return {
          nativeThreadId,
          ...(turnCtx.nativeTurnId || nativeTurnId
            ? { nativeTurnId: turnCtx.nativeTurnId ?? nativeTurnId }
            : {}),
        };
      }

      if (nativeTurnId) {
        const bufferedForAuthoritative = turnCtx.bufferedPreStartNotifications.get(nativeTurnId);
        turnCtx.bufferedPreStartNotifications.clear();
        // turn/start's returned turn.id is authoritative: rebind even if an earlier notification
        // prematurely bound a different turnId while turn/start was in-flight.
        this.bindTurnId(turnCtx, nativeTurnId, { authoritative: true });
        if (bufferedForAuthoritative && bufferedForAuthoritative.length > 0) {
          for (const queued of bufferedForAuthoritative) {
            if (turnCtx.settled) {
              break;
            }
            this.handleNotification(queued.method, queued.params);
          }
          if (turnCtx.settled) {
            return {
              nativeThreadId,
              nativeTurnId,
            };
          }
        }
      } else {
        turnCtx.bufferedPreStartNotifications.clear();
        if (turnCtx.nativeTurnId) {
          if (this.pendingTurnByNativeThread.get(nativeThreadId) === turnCtx) {
            this.pendingTurnByNativeThread.delete(nativeThreadId);
          }
        }
      }
      // If turn/start returned no turn.id and no notification has bound turnCtx yet, keep
      // pendingTurnByNativeThread intact so the next notification can bind this turn cleanly.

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
        this.clearRetryWatchdog(turnCtx);
        // Preserve any unconfirmed carried steers if startTurn failed before Codex accepted the turn.
        const remainingUnread = collectUnreadSteers(turnCtx.steerState);
        if (remainingUnread.length > 0) {
          const existing = this.unreadSteersByThread.get(params.threadId) ?? [];
          this.unreadSteersByThread.set(params.threadId, [...remainingUnread, ...existing]);
        }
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
      throw new SteerNotDeliveredError(`Codex turn for run "${params.runId}" is not active`);
    }
    // Register before sending: Codex can emit the userMessage item before turn/steer resolves.
    const clientUserMessageId = `steer_${params.runId}_${randomUUID()}`;
    ctx.steerState.pendingSteers.set(clientUserMessageId, {
      clientId: clientUserMessageId,
      message: params.message,
      runId: params.runId,
      threadId: params.threadId,
    });
    try {
      await rpc.request(
        "turn/steer",
        {
          threadId: ctx.nativeThreadId,
          expectedTurnId: ctx.nativeTurnId,
          clientUserMessageId,
          input: [{ type: "text", text: params.message }],
        },
        CONTROL_RPC_TIMEOUT_MS,
      );
    } catch (err) {
      // A steer Codex rejected is not waiting to be read.
      ctx.steerState.pendingSteers.delete(clientUserMessageId);
      if (err instanceof JsonRpcError && this.takeBackCarriedSteer(ctx, clientUserMessageId)) {
        throw new SteerNotDeliveredError(err.message, { cause: err });
      }
      throw err;
    }
  }

  /**
   * A rejection can arrive after the turn ended and its unread steers were carried over.
   * Returns false when the next turn already has this steer, so nobody delivers it again.
   */
  private takeBackCarriedSteer(ctx: ActiveTurnContext, clientId: string): boolean {
    if (!ctx.steersCarried) {
      return true;
    }
    const carried = this.unreadSteersByThread.get(ctx.threadId) ?? [];
    const remaining = carried.filter((steer) => steer.clientId !== clientId);
    if (remaining.length > 0) {
      this.unreadSteersByThread.set(ctx.threadId, remaining);
    } else {
      this.unreadSteersByThread.delete(ctx.threadId);
    }
    return remaining.length < carried.length;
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
    this.unreadSteersByThread.delete(params.threadId);
    if (params.nativeThreadId) {
      this.threadsWithMcp.delete(params.nativeThreadId);
      this.loadedThreadBackgroundCompaction.delete(params.nativeThreadId);
      this.tokenUsageByThread.delete(params.nativeThreadId);
      this.threadModelByNativeThreadId.delete(params.nativeThreadId);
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

  async prepareForUpdate(): Promise<void> {
    if (this.hasActiveTurns()) {
      return;
    }
    const inflightStart = this.sessionPromise;
    if (inflightStart) {
      await inflightStart.catch(() => {});
    }
    if (this.idleReleasePromise) {
      await this.idleReleasePromise.catch(() => {});
    }
    if (this.hasActiveTurns()) {
      return;
    }
    await this.stopAppServer();
    // Confirm every captured Codex process group has exited before allowing binary replacement.
    for (const handle of [...this.stoppingHandles]) {
      if (await handle.isAlive()) {
        throw new Error(
          `Codex app-server process group ${handle.pgid} is still alive after stop; aborting update`,
        );
      }
      this.stoppingHandles.delete(handle);
    }
  }

  async refreshAfterAuthChange(): Promise<void> {
    this.usageLimitsCache.clear();
    // Only recycle the long-lived app-server when idle so active turns are never disrupted.
    if (this.activeTurnsByRunId.size > 0) {
      this.pendingAuthRefresh = true;
      return;
    }
    await this.stopAppServer();
  }

  private async recycleAppServerForAuth(): Promise<void> {
    await this.stopAppServer();
  }

  private trackHandleStop(handle: TrackedProcessHandle, timeoutMs: number): Promise<void> {
    this.stoppingHandles.add(handle);
    const prevStop = this.stopPromise;
    const stopThisHandle = (async () => {
      if (prevStop) {
        await prevStop;
      }
      await handle.stop(timeoutMs).catch(() => {});
      if (!(await handle.isAlive())) {
        this.stoppingHandles.delete(handle);
      }
    })();
    const tracked = stopThisHandle.finally(() => {
      if (this.stopPromise === tracked) {
        this.stopPromise = undefined;
      }
    });
    this.stopPromise = tracked;
    return tracked;
  }

  private async stopAppServer(): Promise<void> {
    this.pendingAuthRefresh = false;
    this.usageLimitsCache.clear();
    this.loadedThreadBackgroundCompaction.clear();
    const handle = this.processHandle;
    this.processHandle = undefined;
    this.rpc = undefined;
    this.initializeResult = undefined;
    this.resolveAllThreadClosings();
    this.supportsRestartSteerReceipts = false;
    this.supportsCompactionThreshold = false;
    this.defaultCompactLimit = false;
    this.rateLimitSnapshot = undefined;
    this.tokenUsageByThread.clear();
    this.threadModelByNativeThreadId.clear();
    this.settledNativeTurnIds.clear();

    if (!handle) {
      if (this.stopPromise) {
        await this.stopPromise;
      }
      return;
    }
    await this.trackHandleStop(handle, 1_000);
  }

  private async probeUsageLimitsBestEffort(
    rpc: JsonRpcClient,
    accountRes: Record<string, unknown> | undefined,
    version: string | undefined,
  ): Promise<ProviderUsageLimitsSnapshot | undefined> {
    const support = codexAccountSupportsUsageLimits(accountRes);
    if (!support.supported) {
      return makeUnavailableUsageLimits({
        checkedAt: new Date().toISOString(),
        reason: "unsupported",
        message: support.message,
      });
    }
    const account = isRecord(accountRes?.account) ? accountRes.account : undefined;
    const accountId = asString(account?.email) ?? asString(account?.id) ?? "codex";
    const cacheKey = `${accountId}:${version ?? ""}`;
    return this.usageLimitsCache.getOrProbe(
      async () => {
        const checkedAt = new Date().toISOString();
        try {
          const res = await rpc.request("account/rateLimits/read", null, this.usageLimitsTimeoutMs);
          return parseCodexRateLimitsResponse(res, checkedAt);
        } catch (err) {
          if (err instanceof JsonRpcError && err.code === -32601) {
            return makeUnavailableUsageLimits({
              checkedAt,
              reason: "unsupported",
              message: "Update Codex to view usage limits.",
            });
          }
          this.log?.("debug", "Codex account/rateLimits/read probe failed", {
            error: redactSecrets(err instanceof Error ? err.message : String(err)),
          });
          return makeUnavailableUsageLimits({
            checkedAt,
            reason: "probe_failed",
            message: CODEX_USAGE_FAILED_MESSAGE,
          });
        }
      },
      { key: cacheKey },
    );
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
    for (const ctx of this.activeTurnsByRunId.values()) {
      this.clearRetryWatchdog(ctx);
    }
    for (const pending of this.pendingRequests.values()) {
      pending.reject(new Error("Codex driver shutting down"));
    }
    this.pendingRequests.clear();
    this.activeTurnsByRunId.clear();
    this.activeTurnsByNativeTurnId.clear();
    this.pendingTurnByNativeThread.clear();
    this.settledNativeTurnIds.clear();
    this.threadsWithMcp.clear();
    this.loadedThreadBackgroundCompaction.clear();
    this.resolveAllThreadClosings();
    this.unreadSteersByThread.clear();
    this.tokenUsageByThread.clear();
    this.threadModelByNativeThreadId.clear();
    this.supportsRestartSteerReceipts = false;
    this.supportsCompactionThreshold = false;
    this.defaultCompactLimit = false;
    this.rateLimitSnapshot = undefined;

    const titleHandles = [...this.activeTitleHandles];
    this.activeTitleHandles.clear();
    await Promise.all(titleHandles.map((h) => h.stop(500).catch(() => {})));

    const handle = this.processHandle;
    this.processHandle = undefined;
    this.rpc = undefined;
    this.initializeResult = undefined;

    if (this.stopPromise) {
      await this.stopPromise;
    }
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
      const version = this.extractVersionFromInitialize();
      const parsedVersion = version ? parseSemver(version) : undefined;
      this.supportsRestartSteerReceipts = parsedVersion
        ? parsedVersion.major > 0 || parsedVersion.minor >= 166
        : false;
      // The first 0.163 prereleases still accept only a boolean for features.async_compaction.
      this.supportsCompactionThreshold = parsedVersion
        ? parsedVersion.major > 0 ||
          parsedVersion.minor > 163 ||
          (parsedVersion.minor === 163 && !parsedVersion.prerelease)
        : false;
      this.defaultCompactLimit = false;
      if (this.supportsCompactionThreshold) {
        try {
          const configRes = (await rpc.request(
            "config/read",
            { includeLayers: false },
            CONTROL_RPC_TIMEOUT_MS,
          )) as Record<string, unknown> | undefined;
          const config = isRecord(configRes?.config) ? configRes.config : undefined;
          this.defaultCompactLimit =
            config !== undefined && config.model_auto_compact_token_limit == null;
        } catch (err) {
          this.log?.("debug", "Codex config/read failed while checking compact limit", {
            error: redactSecrets(err instanceof Error ? err.message : String(err)),
          });
        }
      }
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
    this.supportsRestartSteerReceipts = false;
    this.supportsCompactionThreshold = false;
    this.defaultCompactLimit = false;
    this.rateLimitSnapshot = undefined;
    this.threadsWithMcp.clear();
    this.loadedThreadBackgroundCompaction.clear();
    this.compactionObserver?.onSessionReset?.({ driverKind: "codex" });
    this.resolveAllThreadClosings();
    this.tokenUsageByThread.clear();
    this.threadModelByNativeThreadId.clear();
    void this.trackHandleStop(exitedHandle, 500);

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
          ...(ctx.resolvedModel ? { model: ctx.resolvedModel } : {}),
        },
      });
    }
    // Clear settled turn IDs AFTER finalizing orphaned turns so a restarted app-server
    // that reuses sequential turn IDs (e.g. codex_turn_1) is never rejected as settled.
    this.settledNativeTurnIds.clear();

    for (const pending of this.pendingRequests.values()) {
      pending.reject(error);
    }
    this.pendingRequests.clear();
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
      return parseCodexCliVersion(stdout);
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
        if (Array.isArray(item.inputModalities)) {
          const modalities = item.inputModalities
            .filter((m): m is string => typeof m === "string" && m.trim().length > 0)
            .map((m) => m.trim().toLowerCase());
          this.modelInputModalities.set(id, new Set(modalities));
        }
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

  private async buildTurnInput(
    rpc: JsonRpcClient,
    text: string,
    attachments: ReadonlyArray<TurnAttachment> | undefined,
    model: string | undefined,
  ): Promise<Array<Record<string, unknown>>> {
    const inputItems: Array<Record<string, unknown>> = [{ type: "text", text }];
    if (!attachments || attachments.length === 0) {
      return inputItems;
    }

    const hasPotentialAudio = attachments.some(
      (att) => Boolean(att.path) && CODEX_AUDIO_EXTENSIONS.has(attachmentExtension(att)),
    );
    let resolvedModel = model ?? this.cachedDefaultModel;
    if (
      (hasPotentialAudio || resolvedModel !== undefined) &&
      (!resolvedModel || !this.modelInputModalities.has(resolvedModel))
    ) {
      // Best-effort refresh so audio/image modality flags are known even when startTurn runs before probe().
      if (hasPotentialAudio) {
        try {
          const models = await this.listAllModels(rpc);
          this.rememberDefaultModel(models);
          resolvedModel = model ?? this.cachedDefaultModel;
        } catch {
          // Proceed safely without native audio if model/list fails.
        }
      }
    }

    const modalities = resolvedModel ? this.modelInputModalities.get(resolvedModel) : undefined;
    const supportsImage = modalities === undefined || modalities.has("image");
    const supportsAudio = modalities?.has("audio") === true;

    let imageBytes = 0;
    let audioBytes = 0;
    let decodedAudioBytes = 0;
    let oversizedAudio = false;

    for (const attachment of attachments) {
      const localPath = attachment.path?.trim();
      if (!localPath) {
        continue;
      }

      const imageMime = resolveImageMimeType(attachment, STANDARD_IMAGE_MIME_TYPES);
      if (imageMime !== null) {
        if (!supportsImage) {
          continue;
        }
        const remainingImageBudget = MAX_CODEX_AUDIO_TOTAL_BYTES - imageBytes;
        const maxBytes = Math.min(MAX_NATIVE_IMAGE_BYTES, remainingImageBudget);
        const bytes = await readBoundedFileBytes(localPath, maxBytes);
        if (!bytes) {
          continue;
        }
        const sniffed = sniffImageMimeTypeFromBytes(bytes);
        if (!sniffed || !STANDARD_IMAGE_MIME_TYPES.has(sniffed)) {
          continue;
        }
        imageBytes += bytes.length;
        inputItems.push({
          type: "image",
          url: `data:${sniffed};base64,${bytes.toString("base64")}`,
        });
        continue;
      }

      const ext = attachmentExtension(attachment);
      if (!CODEX_AUDIO_EXTENSIONS.has(ext) || !supportsAudio) {
        continue;
      }
      if (
        oversizedAudio ||
        audioBytes > MAX_CODEX_AUDIO_TOTAL_BYTES ||
        decodedAudioBytes > CODEX_DECODED_AUDIO_BUDGET_BYTES
      ) {
        continue;
      }
      const audio = await inspectCodexAudioFile(
        localPath,
        ext,
        MAX_CODEX_AUDIO_TOTAL_BYTES - audioBytes,
      );
      if (!audio) {
        continue;
      }
      oversizedAudio ||= audio.size > CODEX_AUDIO_FILE_BUDGET_BYTES;
      audioBytes += audio.size;
      decodedAudioBytes += audio.decoded;
      inputItems.push({
        type: "localAudio",
        path: localPath,
      });
    }

    // Send audio natively only when every clip and the turn as a whole fit Codex's limits
    // (50 MiB per data URL, 50 MiB on disk, 64 MiB decoded PCM16); otherwise fall back to paths.
    // Codex keeps a rejected audio input in its native thread, so every later turn there fails too.
    if (
      oversizedAudio ||
      audioBytes > MAX_CODEX_AUDIO_TOTAL_BYTES ||
      decodedAudioBytes > CODEX_DECODED_AUDIO_BUDGET_BYTES
    ) {
      return inputItems.filter((item) => item.type !== "localAudio");
    }

    return inputItems;
  }

  private async resumeThread(
    rpc: JsonRpcClient,
    nativeThreadId: string,
    cwd: string,
    model?: string,
    config?: Record<string, unknown>,
  ): Promise<{
    readonly nativeThreadId: string;
    readonly model?: string;
    readonly reasoningEffort?: string;
  }> {
    await this.awaitThreadClosing(nativeThreadId);
    const resumeParams = {
      threadId: nativeThreadId,
      excludeTurns: true,
      cwd,
      ...(model ? { model } : {}),
      ...(config ? { config } : {}),
    };
    const parseResumeResponse = (res: unknown) => {
      const rec = isRecord(res) ? res : {};
      const thread = isRecord(rec.thread) ? rec.thread : {};
      const id = asString(thread.id) ?? nativeThreadId;
      const resolvedModel = asString(rec.model) ?? asString(thread.model);
      const resolvedEffort = asString(rec.reasoningEffort) ?? asString(thread.reasoningEffort);
      return {
        nativeThreadId: id,
        ...(resolvedModel ? { model: resolvedModel } : {}),
        ...(resolvedEffort ? { reasoningEffort: resolvedEffort } : {}),
      };
    };
    try {
      const res = await rpc.request("thread/resume", resumeParams, this.rpcTimeoutMs);
      return parseResumeResponse(res);
    } catch (err) {
      if (
        err instanceof JsonRpcError &&
        /\bsession \S+ is archived\b|\bcodex unarchive\b/i.test(err.message)
      ) {
        await rpc.request("thread/unarchive", { threadId: nativeThreadId }, CONTROL_RPC_TIMEOUT_MS);
        const res = await rpc.request("thread/resume", resumeParams, this.rpcTimeoutMs);
        return parseResumeResponse(res);
      }
      if (err instanceof JsonRpcError && /\bthread \S+ is closing\b/i.test(err.message)) {
        if (this.threadClosings.has(nativeThreadId)) {
          await this.awaitThreadClosing(nativeThreadId);
        } else {
          await new Promise<void>((resolve) => setTimeout(resolve, 100));
        }
        const res = await rpc.request("thread/resume", resumeParams, this.rpcTimeoutMs);
        return parseResumeResponse(res);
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

  private getOrCreateTokenUsageState(nativeThreadId: string): CodexTurnTokenUsageState {
    let state = this.tokenUsageByThread.get(nativeThreadId);
    if (!state) {
      state = makeCodexTurnTokenUsageState();
      this.tokenUsageByThread.set(nativeThreadId, state);
    }
    return state;
  }

  private clearRetryWatchdog(ctx: ActiveTurnContext): void {
    if (ctx.retryWatchdog) {
      clearTimeout(ctx.retryWatchdog.timer);
      ctx.retryWatchdog = undefined;
    }
  }

  private async handleStalledProviderRetry(ctx: ActiveTurnContext): Promise<void> {
    if (ctx.settled || !ctx.retryWatchdog) {
      return;
    }
    const { nativeCode, errorInfo, message } = ctx.retryWatchdog;
    ctx.retryWatchdog = undefined;

    if (needsQuotaCheckForStalledRetry(nativeCode, errorInfo, message)) {
      const rpc = this.rpc;
      if (rpc && !rpc.isTerminated()) {
        try {
          const res = (await rpc.request("account/rateLimits/read", null, CONTROL_RPC_TIMEOUT_MS)) as
            | Record<string, unknown>
            | undefined;
          const snapshot = parseCodexRateLimitSnapshot(res?.rateLimits);
          this.rateLimitSnapshot = mergeCodexRateLimits(this.rateLimitSnapshot, snapshot);
        } catch (err) {
          this.log?.("debug", "Codex account/rateLimits/read unavailable during 429 retry check", {
            error: redactSecrets(err instanceof Error ? err.message : String(err)),
          });
        }
      }
    }

    if (ctx.settled) {
      return;
    }

    const classified = classifyCodexTerminalFailure({
      ...(nativeCode ? { nativeCode } : {}),
      errorInfo,
      message,
      ...(this.rateLimitSnapshot ? { rateLimitSnapshot: this.rateLimitSnapshot } : {}),
      nowMs: Date.now(),
      fromStalledRetry: true,
    });

    ctx.latestProviderFailure = {
      ...(nativeCode ? { nativeCode } : {}),
      errorInfo,
      message: classified.message,
      fromStalledRetry: true,
    };

    if (ctx.nativeTurnId && !ctx.interruptSent) {
      void this.dispatchInterruptRpc(ctx).catch(() => {});
    }

    const usageState = ctx.nativeThreadId ? this.tokenUsageByThread.get(ctx.nativeThreadId) : undefined;
    const finalUsage =
      (usageState ? completeCodexTurnTokenUsage(usageState, ctx.nativeTurnId) : undefined) ??
      ctx.latestUsage;

    this.finalizeTurn(ctx, {
      kind: "run.failed",
      thread_id: ctx.threadId,
      run_id: ctx.runId,
      ...(ctx.nativeThreadId ? { native_thread_id: ctx.nativeThreadId } : {}),
      ...(ctx.nativeTurnId ? { native_turn_id: ctx.nativeTurnId } : {}),
      data: {
        error_code: classified.errorCode,
        error_class: classified.errorClass,
        error_message: redactSecrets(classified.message),
        ...(classified.nativeCode ? { native_error_code: classified.nativeCode } : {}),
        ...(classified.resetAt ? { reset_at: classified.resetAt } : {}),
        ...(finalUsage ? { usage: finalUsage } : {}),
        ...(ctx.resolvedModel ? { model: ctx.resolvedModel } : {}),
      },
    });
  }

  private markNativeTurnSettled(nativeTurnId?: string): void {
    if (!nativeTurnId) {
      return;
    }
    this.settledNativeTurnIds.delete(nativeTurnId);
    this.settledNativeTurnIds.add(nativeTurnId);
    if (this.settledNativeTurnIds.size > MAX_SETTLED_NATIVE_TURN_IDS) {
      const oldest = this.settledNativeTurnIds.values().next().value;
      if (oldest !== undefined) {
        this.settledNativeTurnIds.delete(oldest);
      }
    }
  }

  private bindTurnId(
    ctx: ActiveTurnContext,
    nativeTurnId: string,
    options?: { readonly authoritative?: boolean },
  ): void {
    if (ctx.settled || !nativeTurnId) {
      return;
    }
    // Never leave an active turn ID marked settled (e.g. if a restarted process reuses IDs).
    this.settledNativeTurnIds.delete(nativeTurnId);
    if (ctx.nativeTurnId === nativeTurnId) {
      this.activeTurnsByNativeTurnId.set(nativeTurnId, ctx);
      if (ctx.nativeThreadId) {
        if (this.pendingTurnByNativeThread.get(ctx.nativeThreadId) === ctx) {
          this.pendingTurnByNativeThread.delete(ctx.nativeThreadId);
        }
        this.getOrCreateTokenUsageState(ctx.nativeThreadId).activeTurnId = nativeTurnId;
      }
      return;
    }
    if (ctx.nativeTurnId && !options?.authoritative) {
      return;
    }
    if (ctx.nativeTurnId && options?.authoritative) {
      const previousTurnId = ctx.nativeTurnId;
      if (this.activeTurnsByNativeTurnId.get(previousTurnId) === ctx) {
        this.activeTurnsByNativeTurnId.delete(previousTurnId);
      }
      this.log?.("warn", "Codex turn/start returned mismatched turnId; rebinding to authoritative turnId", {
        runId: ctx.runId,
        nativeThreadId: ctx.nativeThreadId,
        previousTurnId,
        authoritativeTurnId: nativeTurnId,
      });
    }
    ctx.nativeTurnId = nativeTurnId;
    this.activeTurnsByNativeTurnId.set(nativeTurnId, ctx);
    if (ctx.nativeThreadId) {
      if (this.pendingTurnByNativeThread.get(ctx.nativeThreadId) === ctx) {
        this.pendingTurnByNativeThread.delete(ctx.nativeThreadId);
      }
      this.getOrCreateTokenUsageState(ctx.nativeThreadId).activeTurnId = nativeTurnId;
    }
  }

  private findActiveTurnOnThread(nativeThreadId: string): ActiveTurnContext | undefined {
    for (const ctx of this.activeTurnsByRunId.values()) {
      if (!ctx.settled && ctx.nativeThreadId === nativeThreadId) {
        return ctx;
      }
    }
    return undefined;
  }

  private resolveTurnContext(
    nativeTurnId?: string,
    nativeThreadId?: string,
  ): ActiveTurnContext | undefined {
    if (nativeTurnId) {
      const direct = this.activeTurnsByNativeTurnId.get(nativeTurnId);
      if (direct && !direct.settled) return direct;
      if (this.settledNativeTurnIds.has(nativeTurnId)) {
        return undefined;
      }
    }
    if (nativeThreadId) {
      const pending = this.pendingTurnByNativeThread.get(nativeThreadId);
      if (pending && !pending.settled) {
        if (nativeTurnId && !pending.nativeTurnId) {
          this.bindTurnId(pending, nativeTurnId);
        }
        return pending;
      }
      const active = this.findActiveTurnOnThread(nativeThreadId);
      if (active) {
        if (nativeTurnId && !active.nativeTurnId) {
          this.bindTurnId(active, nativeTurnId);
        }
        return active;
      }
    }
    return undefined;
  }

  /**
   * Like `resolveTurnContext`, but when `nativeTurnId` is explicitly supplied, never falls back
   * to a different active turn on the same thread and rejects settled/foreign turn IDs so stale
   * events from a finished turn cannot hijack or leak into the next turn.
   */
  private resolveStrictTurnContext(
    nativeTurnId?: string,
    nativeThreadId?: string,
    method?: string,
    params?: Record<string, unknown>,
  ): ActiveTurnContext | undefined {
    if (!nativeTurnId) {
      return this.resolveTurnContext(undefined, nativeThreadId);
    }
    const direct = this.activeTurnsByNativeTurnId.get(nativeTurnId);
    if (direct && !direct.settled) {
      return direct;
    }
    if (this.settledNativeTurnIds.has(nativeTurnId)) {
      if (nativeThreadId) {
        const activeOnThread = this.findActiveTurnOnThread(nativeThreadId);
        if (activeOnThread) {
          this.log?.("warn", "Dropping Codex notification for settled turnId while another turn is active", {
            ...(method ? { method } : {}),
            receivedTurnId: nativeTurnId,
            activeTurnId: activeOnThread.nativeTurnId,
            nativeThreadId,
            runId: activeOnThread.runId,
          });
        }
      }
      return undefined;
    }
    if (nativeThreadId) {
      const pending = this.pendingTurnByNativeThread.get(nativeThreadId);
      if (pending && !pending.settled && (!pending.nativeTurnId || pending.nativeTurnId === nativeTurnId)) {
        this.bindTurnId(pending, nativeTurnId);
        return pending;
      }
      const activeOnThread = this.findActiveTurnOnThread(nativeThreadId);
      if (activeOnThread) {
        if (!activeOnThread.nativeTurnId) {
          this.bindTurnId(activeOnThread, nativeTurnId);
          return activeOnThread;
        }
        // While turn/start is still in-flight, a stray foreign notification may have bound
        // activeOnThread.nativeTurnId prematurely. Buffer other non-settled turn IDs until
        // turn/start resolves with the authoritative turnId so real events (including turn/completed)
        // are replayed instead of lost.
        if (activeOnThread.awaitingTurnStart && method && params) {
          let queue = activeOnThread.bufferedPreStartNotifications.get(nativeTurnId);
          if (!queue && activeOnThread.bufferedPreStartNotifications.size < MAX_PRE_START_BUFFERED_TURN_IDS) {
            queue = [];
            activeOnThread.bufferedPreStartNotifications.set(nativeTurnId, queue);
          }
          if (queue && queue.length < MAX_PRE_START_BUFFERED_EVENTS_PER_TURN) {
            queue.push({ method, params });
          }
          return undefined;
        }
        this.log?.("warn", "Dropping Codex notification with mismatched turnId for active thread", {
          ...(method ? { method } : {}),
          receivedTurnId: nativeTurnId,
          activeTurnId: activeOnThread.nativeTurnId,
          nativeThreadId,
          runId: activeOnThread.runId,
        });
        return undefined;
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
          this.loadedThreadBackgroundCompaction.delete(nativeThreadId);
          this.threadsWithMcp.delete(nativeThreadId);
          const closing = this.threadClosings.get(nativeThreadId);
          if (closing) {
            this.threadClosings.delete(nativeThreadId);
            closing.resolve();
          }
        }
        return;
      }

      case "account/rateLimits/updated": {
        const snapshot = parseCodexRateLimitSnapshot(params.rateLimits);
        this.rateLimitSnapshot = mergeCodexRateLimits(this.rateLimitSnapshot, snapshot);
        const windows = parseCodexRateLimitsNotification(params);
        if (windows.length > 0) {
          this.usageLimitsCache.applyLiveUpdate(windows, "codex");
        }
        return;
      }

      case "thread/settings/updated": {
        const nativeThreadId = asString(params.threadId);
        const settings = isRecord(params.threadSettings) ? params.threadSettings : undefined;
        const model = asString(settings?.model);
        if (nativeThreadId && model) {
          this.threadModelByNativeThreadId.set(nativeThreadId, model);
          for (const ctx of this.activeTurnsByRunId.values()) {
            if (!ctx.settled && ctx.nativeThreadId === nativeThreadId) {
              ctx.resolvedModel = model;
            }
          }
        }
        return;
      }

      case "model/rerouted": {
        const nativeThreadId = asString(params.threadId);
        const toModel = asString(params.toModel) ?? asString(params.model);
        if (nativeThreadId && toModel) {
          this.threadModelByNativeThreadId.set(nativeThreadId, toModel);
          for (const ctx of this.activeTurnsByRunId.values()) {
            if (!ctx.settled && ctx.nativeThreadId === nativeThreadId) {
              ctx.resolvedModel = toModel;
            }
          }
        }
        return;
      }

      case "turn/started": {
        const turnObj = isRecord(params.turn) ? params.turn : {};
        const nativeTurnId = asString(turnObj.id) ?? asString(params.turnId);
        const nativeThreadId = asString(params.threadId);
        const ctx = this.resolveStrictTurnContext(nativeTurnId, nativeThreadId, method, params);
        if (!ctx || ctx.settled) return;
        if (nativeTurnId && !ctx.nativeTurnId) {
          this.bindTurnId(ctx, nativeTurnId);
        }
        if (ctx.nativeThreadId && ctx.nativeTurnId) {
          this.getOrCreateTokenUsageState(ctx.nativeThreadId).activeTurnId = ctx.nativeTurnId;
        }
        const turnModel = asString(turnObj.model);
        if (turnModel) {
          ctx.resolvedModel = turnModel;
          if (ctx.nativeThreadId) {
            this.threadModelByNativeThreadId.set(ctx.nativeThreadId, turnModel);
          }
        }
        if (!ctx.startedEmitted) {
          ctx.startedEmitted = true;
          this.emit({
            kind: "run.started",
            thread_id: ctx.threadId,
            run_id: ctx.runId,
            native_thread_id: ctx.nativeThreadId,
            ...(ctx.nativeTurnId ? { native_turn_id: ctx.nativeTurnId } : {}),
            data: {
              ...(ctx.resolvedModel ? { model: ctx.resolvedModel } : {}),
            },
          });
        }
        if (ctx.pendingInterrupt && ctx.nativeTurnId && !ctx.interruptSent) {
          void this.dispatchInterruptRpc(ctx).catch(() => {});
        }
        return;
      }

      case "item/agentMessage/delta": {
        const ctx = this.resolveStrictTurnContext(
          asString(params.turnId),
          asString(params.threadId),
          method,
          params,
        );
        const delta = typeof params.delta === "string" ? params.delta : "";
        if (!ctx || ctx.settled || delta.length === 0) return;
        this.clearRetryWatchdog(ctx);

        // Non-OpenAI models leave every message untagged (no phase); only a tagged
        // `phase: "final_answer"` message can be a duplicate retry whose deltas should be deferred.
        const itemId = asString(params.itemId);
        const taggedFinalAnswer =
          itemId !== undefined && ctx.messagePhases.get(itemId) === "final_answer";
        const firstTaggedFinalAnswerItemId = ctx.activeTaggedFinalAnswerItemIds.values().next().value;
        const shouldDeferDelta =
          taggedFinalAnswer &&
          (ctx.completedFinalAnswerTexts.size > 0 || firstTaggedFinalAnswerItemId !== itemId);
        if (shouldDeferDelta && itemId) {
          const existing = ctx.deferredFinalAnswerDeltas.get(itemId);
          if (existing) {
            existing.push(delta);
          } else {
            ctx.deferredFinalAnswerDeltas.set(itemId, [delta]);
          }
          return;
        }

        if (delta.trim().length > 0) {
          ctx.hasStreamedTextDelta = true;
        }
        this.emit({
          kind: "text.delta",
          thread_id: ctx.threadId,
          run_id: ctx.runId,
          native_thread_id: ctx.nativeThreadId,
          ...(ctx.nativeTurnId ? { native_turn_id: ctx.nativeTurnId } : {}),
          data: {
            delta,
            ...(itemId ? { native_item_id: itemId } : {}),
          },
        });
        return;
      }

      case "item/reasoning/summaryTextDelta":
      case "item/reasoning/textDelta": {
        const ctx = this.resolveStrictTurnContext(
          asString(params.turnId),
          asString(params.threadId),
          method,
          params,
        );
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
        const ctx = this.resolveStrictTurnContext(
          asString(params.turnId),
          asString(params.threadId),
          method,
          params,
        );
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
        const ctx = this.resolveStrictTurnContext(
          asString(params.turnId),
          asString(params.threadId),
          method,
          params,
        );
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
        const ctx = this.resolveStrictTurnContext(
          asString(params.turnId),
          asString(params.threadId),
          method,
          params,
        );
        const item = isRecord(params.item) ? params.item : undefined;
        if (!ctx || ctx.settled || !item) return;
        this.clearRetryWatchdog(ctx);
        this.handleCodexItemEvent(ctx, item, method === "item/completed");
        return;
      }

      case "hook/completed": {
        const ctx = this.resolveStrictTurnContext(
          asString(params.turnId),
          asString(params.threadId),
          method,
          params,
        );
        const run = isRecord(params.run) ? params.run : undefined;
        if (!ctx || ctx.settled || !run) return;

        const entries = Array.isArray(run.entries) ? run.entries : [];
        const entryText = (kind: string): string =>
          entries
            .filter((entry): entry is Record<string, unknown> => isRecord(entry) && entry.kind === kind)
            .map((entry) =>
              typeof entry.text === "string" ? stripTerminalEscapes(entry.text).trim() : "",
            )
            .filter((text) => text.length > 0)
            .join("\n");

        const eventName = asString(run.eventName) ?? "hook";
        const source = asString(run.source);
        const hookLabel = source ? `${eventName} hook (${source})` : `${eventName} hook`;
        const runIdKey = asString(run.id) ?? eventName;

        const base = {
          thread_id: ctx.threadId,
          run_id: ctx.runId,
          native_thread_id: ctx.nativeThreadId,
          ...(ctx.nativeTurnId ? { native_turn_id: ctx.nativeTurnId } : {}),
        };

        const warning = entryText("warning");
        if (warning) {
          const seq = ++ctx.hookItemSeq;
          this.emit({
            ...base,
            kind: "item.upsert",
            data: {
              native_item_id: `hook-warning:${ctx.nativeTurnId ?? ctx.runId}:${runIdKey}:${seq}`,
              kind: "annotation" satisfies AgentTurnItemKind,
              status: "completed" satisfies AgentTurnItemStatus,
              title: hookLabel,
              payload: {
                message: redactSecrets(warning),
                severity: "warning",
                hook_event: eventName,
                ...(source ? { source } : {}),
              },
            },
          });
        }

        const errorText = entryText("error");
        if (errorText) {
          const seq = ++ctx.hookItemSeq;
          this.emit({
            ...base,
            kind: "item.upsert",
            data: {
              native_item_id: `hook-error:${ctx.nativeTurnId ?? ctx.runId}:${runIdKey}:${seq}`,
              kind: "error" satisfies AgentTurnItemKind,
              status: "failed" satisfies AgentTurnItemStatus,
              title: hookLabel,
              payload: {
                message: redactSecrets(errorText),
                severity: "error",
                hook_event: eventName,
                ...(source ? { source } : {}),
              },
            },
          });
        }
        return;
      }

      case "error": {
        const ctx = this.resolveStrictTurnContext(
          asString(params.turnId),
          asString(params.threadId),
          method,
          params,
        );
        const errObj = isRecord(params.error) ? params.error : undefined;
        if (!ctx || ctx.settled || !errObj) return;

        const errorInfo = errObj.codexErrorInfo;
        const nativeCode = extractCodexErrorCode(errorInfo) ?? asString(errObj.code);
        const rawMessage =
          asString(errObj.additionalDetails)?.trim() ||
          asString(errObj.message) ||
          "Codex turn failed";
        const cleanMessage = stripTerminalEscapes(rawMessage);
        const willRetry = Boolean(params.willRetry);

        if (!willRetry) {
          this.clearRetryWatchdog(ctx);
          ctx.latestProviderFailure = {
            ...(nativeCode ? { nativeCode } : {}),
            errorInfo,
            message: cleanMessage,
          };
          return;
        }

        // Subsequent retry notices in the same retry window keep the original deadline.
        if (ctx.retryWatchdog) {
          ctx.retryWatchdog.nativeCode = nativeCode;
          ctx.retryWatchdog.errorInfo = errorInfo;
          ctx.retryWatchdog.message = cleanMessage;
          return;
        }

        const timer = setTimeout(() => {
          void this.handleStalledProviderRetry(ctx);
        }, this.providerRetryTimeoutMs);
        timer.unref?.();
        ctx.retryWatchdog = {
          timer,
          ...(nativeCode ? { nativeCode } : {}),
          errorInfo,
          message: cleanMessage,
        };
        return;
      }

      case "thread/tokenUsage/updated": {
        const notificationTurnId = asString(params.turnId);
        const rawThreadId = asString(params.threadId);
        const tokenUsage = isRecord(params.tokenUsage) ? params.tokenUsage : undefined;
        if (!tokenUsage) return;

        const matchedCtx = this.resolveStrictTurnContext(notificationTurnId, rawThreadId, method, params);
        const effectiveThreadId = rawThreadId ?? matchedCtx?.nativeThreadId;
        if (!effectiveThreadId) return;

        const usageState = this.getOrCreateTokenUsageState(effectiveThreadId);
        const updatedUsage = accumulateCodexTurnTokenUsage(
          usageState,
          notificationTurnId,
          tokenUsage,
        );
        if (updatedUsage && matchedCtx && !matchedCtx.settled) {
          matchedCtx.latestUsage = updatedUsage;
        }
        return;
      }

      case "thread/compacted": {
        const nativeThreadId = asString(params.threadId);
        const nativeTurnId = asString(params.turnId);
        const ctx = this.resolveStrictTurnContext(nativeTurnId, nativeThreadId, method, params);
        if (ctx && !ctx.settled) {
          this.compactionObserver?.onNativeCompaction({
            threadId: ctx.threadId,
            runId: ctx.runId,
            driverKind: "codex",
            nativeThreadId: ctx.nativeThreadId,
          });
          this.emit({
            kind: "item.upsert",
            thread_id: ctx.threadId,
            run_id: ctx.runId,
            native_thread_id: ctx.nativeThreadId,
            ...(ctx.nativeTurnId ? { native_turn_id: ctx.nativeTurnId } : {}),
            data: {
              native_item_id: `compaction_${ctx.nativeTurnId ?? ctx.runId}`,
              kind: "annotation" satisfies AgentTurnItemKind,
              status: "completed" satisfies AgentTurnItemStatus,
              title: "Context compacted",
              payload: { kind: "compaction" },
            },
          });
        }
        return;
      }

      case "turn/completed": {
        const turnObj = isRecord(params.turn) ? params.turn : {};
        const nativeTurnId = asString(turnObj.id) ?? asString(params.turnId);
        const nativeThreadId = asString(params.threadId);
        const ctx = this.resolveStrictTurnContext(nativeTurnId, nativeThreadId, method, params);
        if (!ctx || ctx.settled) return;
        if (nativeTurnId && !ctx.nativeTurnId) {
          this.bindTurnId(ctx, nativeTurnId);
        }

        this.clearRetryWatchdog(ctx);
        const turnModel = asString(turnObj.model);
        if (turnModel) {
          ctx.resolvedModel = turnModel;
          if (ctx.nativeThreadId) {
            this.threadModelByNativeThreadId.set(ctx.nativeThreadId, turnModel);
          }
        }

        const usageState = ctx.nativeThreadId
          ? this.tokenUsageByThread.get(ctx.nativeThreadId)
          : undefined;
        const finalUsage =
          (usageState
            ? completeCodexTurnTokenUsage(usageState, ctx.nativeTurnId ?? nativeTurnId)
            : undefined) ?? ctx.latestUsage;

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
              ...(finalUsage ? { usage: finalUsage } : {}),
              ...(ctx.resolvedModel ? { model: ctx.resolvedModel } : {}),
            },
          });
          return;
        }

        if (effectiveStatus === "failed") {
          const errObj = isRecord(turnObj.error) ? turnObj.error : {};
          const errorInfo = errObj.codexErrorInfo ?? ctx.latestProviderFailure?.errorInfo;
          const nativeCode =
            extractCodexErrorCode(errorInfo) ??
            ctx.latestProviderFailure?.nativeCode ??
            asString(errObj.code);
          const rawMessage =
            asString(errObj.additionalDetails)?.trim() ||
            asString(errObj.message) ||
            ctx.latestProviderFailure?.message ||
            "Codex turn failed";
          const classified = classifyCodexTerminalFailure({
            ...(nativeCode ? { nativeCode } : {}),
            errorInfo,
            message: rawMessage,
            ...(ctx.latestProviderFailure
              ? { notifiedMessage: ctx.latestProviderFailure.message }
              : {}),
            ...(this.rateLimitSnapshot ? { rateLimitSnapshot: this.rateLimitSnapshot } : {}),
            nowMs: Date.now(),
            ...(ctx.latestProviderFailure?.fromStalledRetry ? { fromStalledRetry: true } : {}),
          });
          const explicitCode = asString(errObj.code);
          this.finalizeTurn(ctx, {
            ...base,
            kind: "run.failed",
            data: {
              error_code:
                explicitCode &&
                classified.errorClass !== "usage_limit" &&
                classified.errorCode !== "session_lost"
                  ? explicitCode
                  : classified.errorCode,
              error_class: classified.errorClass,
              error_message: redactSecrets(classified.message),
              ...(classified.nativeCode ? { native_error_code: classified.nativeCode } : {}),
              ...(classified.resetAt ? { reset_at: classified.resetAt } : {}),
              ...(finalUsage ? { usage: finalUsage } : {}),
              ...(ctx.resolvedModel ? { model: ctx.resolvedModel } : {}),
            },
          });
          return;
        }

        const turnItemTexts = extractCompletedFinalTextFromTurnItems(turnObj.items);
        const fallbackFinalTexts =
          ctx.completedFinalAnswerItems.size > 0
            ? [...ctx.completedFinalAnswerItems.values()]
            : turnItemTexts;
        const fallbackFinalText = !ctx.hasStreamedTextDelta
          ? fallbackFinalTexts.filter((t) => t.trim().length > 0).join("\n\n")
          : "";

        this.finalizeTurn(ctx, {
          ...base,
          kind: "run.completed",
          data: {
            ...(fallbackFinalText ? { final_text: fallbackFinalText } : {}),
            ...(finalUsage ? { usage: finalUsage } : {}),
            ...(ctx.resolvedModel ? { model: ctx.resolvedModel } : {}),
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
    if (!itemType) return;

    if (itemType === "userMessage") {
      const clientId = asString(item.clientId) ?? asString(item.clientUserMessageId);
      recordCodexSteers(ctx.steerState, clientId);
      return;
    }

    if (!itemId) return;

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
        const itemPhase = asString(item.phase);
        if (!isCompleted) {
          if (itemPhase) {
            ctx.messagePhases.set(itemId, itemPhase);
          }
          if (itemPhase === "final_answer") {
            ctx.activeTaggedFinalAnswerItemIds.add(itemId);
          }
          return;
        }

        const effectivePhase = itemPhase ?? ctx.messagePhases.get(itemId);
        const isFinalAnswer =
          effectivePhase !== "commentary" && effectivePhase !== "partial_answer";
        const taggedFinalAnswer = effectivePhase === "final_answer";
        const text = extractAgentMessageText(item);

        const deferredChunks = ctx.deferredFinalAnswerDeltas.get(itemId);
        ctx.deferredFinalAnswerDeltas.delete(itemId);
        ctx.activeTaggedFinalAnswerItemIds.delete(itemId);
        ctx.messagePhases.delete(itemId);

        // Non-OpenAI models leave every message untagged; only a tagged final_answer can be a duplicate retry.
        const duplicateCompletion =
          isFinalAnswer &&
          ctx.completedFinalAnswerTexts.size > 0 &&
          (text.length === 0 || (taggedFinalAnswer && ctx.completedFinalAnswerTexts.has(text)));
        if (duplicateCompletion) {
          return;
        }

        if (deferredChunks && deferredChunks.length > 0) {
          const combinedDelta = deferredChunks.join("");
          if (combinedDelta.length > 0) {
            if (combinedDelta.trim().length > 0) {
              ctx.hasStreamedTextDelta = true;
            }
            this.emit({
              ...base,
              kind: "text.delta",
              data: {
                delta: combinedDelta,
                native_item_id: itemId,
              },
            });
          }
        }

        if (isFinalAnswer && text.length > 0) {
          ctx.completedFinalAnswerItems.set(itemId, text);
          ctx.completedFinalAnswerTexts.add(text);
        }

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
        const rawCommand = asString(item.command) ?? "";
        const command = rawCommand ? redactSecrets(rawCommand) : "";
        const rawStatus = mapCodexItemStatus(item.status ?? (isCompleted ? "completed" : "inProgress"));
        const exitCode = typeof item.exitCode === "number" ? item.exitCode : undefined;
        const status: AgentTurnItemStatus =
          isCompleted && rawStatus === "running"
            ? exitCode !== undefined && exitCode !== 0
              ? "failed"
              : "completed"
            : rawStatus === "completed" && exitCode !== undefined && exitCode !== 0
              ? "failed"
              : rawStatus;
        const rawCwd = asString(item.cwd);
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
              ...(exitCode !== undefined ? { exit_code: exitCode } : {}),
              ...(typeof item.aggregatedOutput === "string"
                ? { output: redactSecrets(item.aggregatedOutput) }
                : {}),
              ...(rawCwd ? { cwd: redactSecrets(rawCwd) } : {}),
            },
          },
        });
        return;
      }

      case "fileChange": {
        const status = mapCodexItemStatus(item.status ?? (isCompleted ? "completed" : "inProgress"));
        const rawChanges = Array.isArray(item.changes) ? item.changes : [];
        const changeRecords = rawChanges.filter((c): c is Record<string, unknown> => isRecord(c));
        const firstChange = changeRecords[0];
        const firstPath = firstChange ? asString(firstChange.path) : undefined;
        const firstKindObj = firstChange && isRecord(firstChange.kind) ? firstChange.kind : undefined;
        const firstKindType =
          asString(firstKindObj?.type) ??
          (firstChange && typeof firstChange.kind === "string" ? firstChange.kind : undefined);
        const firstMovePath =
          firstKindType === "update" ? asString(firstKindObj?.move_path) : undefined;
        const firstDiff = firstChange && typeof firstChange.diff === "string" ? firstChange.diff : "";
        const needsWrappedDiff =
          changeRecords.length > 1 ||
          (firstKindType !== undefined && firstKindType !== "update" && firstDiff.length > 0) ||
          (firstKindType === "update" && Boolean(firstMovePath));
        const diffStr = needsWrappedDiff
          ? formatCodexFileChangePatch(changeRecords)
          : firstDiff || undefined;
        const title = firstPath
          ? firstKindType === "add"
            ? `Create ${firstPath}`
            : firstKindType === "delete"
              ? `Delete ${firstPath}`
              : firstMovePath
                ? `Move ${firstPath} -> ${firstMovePath}`
                : `Edit ${firstPath}`
          : "File change";
        this.emit({
          ...base,
          kind: "item.upsert",
          data: {
            native_item_id: itemId,
            kind: "file_change" satisfies AgentTurnItemKind,
            status,
            title,
            payload: {
              changes: rawChanges,
              ...(firstPath ? { path: firstMovePath ?? firstPath } : {}),
              ...(firstMovePath ? { old_path: firstPath } : {}),
              ...(firstKindType && changeRecords.length === 1 ? { operation: firstKindType } : {}),
              ...(diffStr ? { diff: redactSecrets(diffStr) } : {}),
            },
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
    this.clearRetryWatchdog(ctx);

    this.activeTurnsByRunId.delete(ctx.runId);
    if (ctx.nativeTurnId) {
      this.markNativeTurnSettled(ctx.nativeTurnId);
      if (this.activeTurnsByNativeTurnId.get(ctx.nativeTurnId) === ctx) {
        this.activeTurnsByNativeTurnId.delete(ctx.nativeTurnId);
      }
      const usageState = ctx.nativeThreadId
        ? this.tokenUsageByThread.get(ctx.nativeThreadId)
        : undefined;
      if (usageState) {
        completeCodexTurnTokenUsage(usageState, ctx.nativeTurnId);
      }
    }
    if (ctx.nativeThreadId && this.pendingTurnByNativeThread.get(ctx.nativeThreadId) === ctx) {
      this.pendingTurnByNativeThread.delete(ctx.nativeThreadId);
    }
    for (const [key, pending] of [...this.pendingRequests.entries()]) {
      if (pending.runId === ctx.runId) {
        this.pendingRequests.delete(key);
        this.emit({
          kind: "request.expired",
          thread_id: ctx.threadId,
          run_id: ctx.runId,
          ...(ctx.nativeThreadId ? { native_thread_id: ctx.nativeThreadId } : {}),
          ...(ctx.nativeTurnId ? { native_turn_id: ctx.nativeTurnId } : {}),
          data: {
            native_request_id: pending.nativeRequestId,
            reason:
              terminalEvent.kind === "run.interrupted"
                ? "turn_interrupted"
                : terminalEvent.kind === "run.failed"
                  ? "turn_failed"
                  : "turn_ended",
          },
        });
        pending.reject(
          new Error(`Turn ${ctx.runId} ended before request ${pending.nativeRequestId} was resolved`),
        );
      }
    }

    const unreadSteers = collectUnreadSteers(ctx.steerState);
    const shouldCarryUnreadSteers =
      unreadSteers.length > 0 &&
      (terminalEvent.kind === "run.interrupted" ||
        terminalEvent.kind === "run.failed" ||
        (terminalEvent.kind === "run.completed" && this.supportsRestartSteerReceipts));

    let outEvent = terminalEvent;
    if (shouldCarryUnreadSteers) {
      this.unreadSteersByThread.set(ctx.threadId, unreadSteers);
      ctx.steersCarried = true;
      outEvent = {
        ...terminalEvent,
        data: {
          ...terminalEvent.data,
          unread_steers: unreadSteers.map((steer) => ({
            client_id: steer.clientId,
            message: steer.message,
          })),
        },
      };
    }

    this.emit(outEvent);
    if (this.pendingAuthRefresh && this.activeTurnsByRunId.size === 0) {
      void this.recycleAppServerForAuth();
    }
  }

  private emit(event: RunnerEventPayload): void {
    this.listener?.(event);
  }
}
