import * as crypto from "node:crypto";
import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";

import { readManagedOpenCodeUpstreamIdsSync } from "../../core/authOwnership.js";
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
import type { ProcessLedger } from "../../core/processLedger.js";
import { redactObject, redactSecrets } from "../../core/redact.js";
import type {
  AgentProviderAuthStatus,
  AgentProviderModel,
  AgentTokenUsage,
  AgentTurnItemKind,
  AgentTurnItemStatus,
  ContextHandoff,
  ProviderAuthMethod,
  ProviderAuthSource,
  ProviderAuthUpstreamInfo,
  RunnerEventPayload,
} from "../../protocol/types.js";
import {
  OpenCodeClient,
  OpenCodeHttpError,
  OpenCodeSessionNotFoundError,
  type OpenCodeApiVersion,
  type OpenCodePromptBody,
  type OpenCodeSseEvent,
  type OpenCodeSseSubscription,
} from "./client.js";
import { buildOpenCodeChildEnv, resolveOpenCodeXdgDirs } from "./env.js";
import {
  encodeOpenCodeMessages,
  hasOpenCodeAttachment,
  isOpenCodeCompaction,
  OPENCODE_COMPACTED_FROM,
  OPENCODE_OUTPUT_TOKEN_MAX,
  openCodeAutoCompactThreshold,
  openCodeCompactionCutIndex,
  openCodeCopySummary,
  openCodeForkContent,
  openCodeMessageComplete,
  openCodeSnapshot,
  openCodeTokenEstimate,
  parseOpenCodeMessagesWithParts,
  renderOpenCodeCompactionTail,
  type OpenCodeCompactionConfig,
  type OpenCodeMessageWithParts,
  type OpenCodeModelLimit,
} from "./opencodePreparedCompaction.js";
import { OpenCodeServerOwner } from "./serverOwner.js";

const execFileAsync = promisify(execFile);

const CLI_VERSION_TIMEOUT_MS = 5_000;
const SHUTDOWN_CLEANUP_TIMEOUT_MS = 2_000;
const DEFAULT_OPENCODE_COMPACTION_TIMEOUT_MS = 20 * 60_000;
const GLOBAL_SSE_KEY = "__global__";

export const OPENCODE_SUPPORTED_UPSTREAMS: ReadonlyArray<{
  readonly id: string;
  readonly display_name: string;
}> = [
  { id: "openrouter", display_name: "OpenRouter" },
  { id: "openai", display_name: "OpenAI" },
  { id: "anthropic", display_name: "Anthropic" },
  { id: "google", display_name: "Google Gemini" },
  { id: "deepseek", display_name: "DeepSeek" },
  { id: "groq", display_name: "Groq" },
  { id: "mistral", display_name: "Mistral" },
  { id: "xai", display_name: "xAI" },
];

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
  supportsBackgroundCompaction: true,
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
  readonly backgroundCompactionEnabled?: boolean;
  readonly compactionTimeoutMs?: number;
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
  readonly options: ReadonlyArray<{
    readonly label: string;
    readonly description: string;
    readonly value?: string;
  }>;
  readonly multiSelect: boolean;
  readonly multi_select: boolean;
  readonly fieldType?: string;
}

interface PendingOpenCodeRequest {
  readonly key: string;
  readonly runId: string;
  readonly threadId: string;
  readonly nativeRequestId: string;
  readonly sessionId: string;
  readonly cwd: string;
  readonly kind: "approval" | "user_input";
  readonly source: "v1_question" | "v2_form" | "permission";
  readonly questions?: ReadonlyArray<NormalizedOpenCodeQuestion>;
  inFlight: boolean;
}

interface ActiveOpenCodeTurn {
  readonly runId: string;
  readonly threadId: string;
  readonly cwd: string;
  readonly model?: string;
  readonly reasoningEffort?: string;
  nativeThreadId?: string;
  settled: boolean;
  startedEmitted: boolean;
  promptAccepted: boolean;
  turnActivityObserved: boolean;
  promptAbortController?: AbortController;
  interruptRequested: boolean;
  interruptReason?: string;
  autoApproveRemaining: boolean;
  recoveredFromLostSession: boolean;
  previousNativeThreadId?: string;
  nativeCompactionObserved: boolean;
  stepUsageCounter: number;
  baselineMessageCount?: number;
  baselineMessageIds?: Set<string>;
  readonly usageByKey: Map<string, AgentTokenUsage>;
  readonly messageRoles: Map<string, string>;
  readonly partTypes: Map<string, string>;
  readonly emittedPartText: Map<string, string>;
  readonly completedReasoningParts: Set<string>;
  readonly v2ToolNames: Map<string, string>;
  readonly v2ToolInputs: Map<string, unknown>;
  mcpRegistration?: {
    readonly key: string;
    readonly serverName: string;
    readonly cwd: string;
    readonly generation: number;
  };
}

interface SseChannelState {
  readonly key: string;
  readonly cwd?: string;
  isGlobal: boolean;
  readonly abortController: AbortController;
  readonly subscription: OpenCodeSseSubscription;
}

interface OwnedOpenCodeCopy {
  readonly cwd: string;
  state: "ready" | "discard" | "abort";
  snapshot: string;
  summaryId?: string;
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

function mapApprovalReply(
  params: RespondRequestParams,
  apiVersion: OpenCodeApiVersion,
): "once" | "always" | "reject" {
  if (params.status !== "approved") {
    return "reject";
  }
  const decision = asString(params.response.decision);
  if (decision === "acceptAlways") {
    return "always";
  }
  if (decision === "acceptForSession") {
    // In OpenCode 2.x, "always" persists project-wide across future sessions — never widen session scope (#2)
    return apiVersion === "v2" ? "once" : "always";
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

function normalizeV2FormFields(rawFields: unknown): NormalizedOpenCodeQuestion[] {
  if (!Array.isArray(rawFields)) {
    return [];
  }
  const out: NormalizedOpenCodeQuestion[] = [];
  for (let i = 0; i < rawFields.length; i++) {
    const field = rawFields[i];
    if (!isRecord(field)) continue;
    const key = asString(field.key) ?? `field_${i}`;
    const header = asString(field.title)?.trim() ?? `Question ${i + 1}`;
    const question = asString(field.description)?.trim() ?? header;
    const fieldType = asString(field.type);
    const multiSelect = fieldType === "multiselect" || fieldType === "array";

    const rawOptions = Array.isArray(field.options) ? field.options : [];
    const options: Array<{ label: string; description: string; value?: string }> = [];
    for (const opt of rawOptions) {
      if (!isRecord(opt)) continue;
      const label = asString(opt.label)?.trim() ?? asString(opt.value)?.trim();
      if (!label) continue;
      const val = asString(opt.value);
      options.push({
        label,
        description: typeof opt.description === "string" ? opt.description.trim() : "",
        ...(val ? { value: val } : {}),
      });
    }

    out.push({
      id: key,
      header,
      question,
      options,
      multiSelect,
      multi_select: multiSelect,
      ...(fieldType ? { fieldType } : {}),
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

function coerceV2FormValue(
  raw: unknown,
  q: NormalizedOpenCodeQuestion,
): unknown {
  if (q.fieldType === "boolean") {
    if (typeof raw === "boolean") return raw;
    const str = normalizeAnswerList(raw)[0]?.trim().toLowerCase();
    if (str === "true" || str === "yes" || str === "1") return true;
    if (str === "false" || str === "no" || str === "0") return false;
    return undefined;
  }

  if (q.fieldType === "integer") {
    if (typeof raw === "number" && Number.isInteger(raw)) return raw;
    const str = normalizeAnswerList(raw)[0]?.trim();
    if (str !== undefined && /^-?\d+$/.test(str)) {
      const parsed = Number.parseInt(str, 10);
      if (Number.isSafeInteger(parsed)) return parsed;
    }
    return undefined;
  }

  if (q.fieldType === "number") {
    if (typeof raw === "number" && Number.isFinite(raw)) return raw;
    const str = normalizeAnswerList(raw)[0]?.trim();
    if (str !== undefined && str.length > 0) {
      const parsed = Number(str);
      if (Number.isFinite(parsed)) return parsed;
    }
    return undefined;
  }

  const list = normalizeAnswerList(raw);
  if (list.length === 0) return undefined;
  const mapped = list.map((item) => {
    const opt = q.options.find((o) => o.label === item || o.value === item);
    return opt?.value ?? item;
  });
  return q.multiSelect ? mapped : mapped.join(", ");
}

function mapFormAnswersToRecord(
  response: Record<string, unknown>,
  questions: ReadonlyArray<NormalizedOpenCodeQuestion>,
): Record<string, unknown> {
  const rawAnswers = isRecord(response.answers) ? response.answers : response;
  const out: Record<string, unknown> = {};
  for (const q of questions) {
    const raw = rawAnswers[q.id] ?? rawAnswers[q.header] ?? rawAnswers[q.question];
    if (raw === undefined || raw === null) continue;
    if (typeof raw === "string" && raw.trim().length === 0) continue;
    if (Array.isArray(raw) && raw.length === 0) continue;

    const coerced = coerceV2FormValue(raw, q);
    if (coerced === undefined) {
      if (q.fieldType === "boolean" || q.fieldType === "integer" || q.fieldType === "number") {
        throw new Error(
          `Invalid ${q.fieldType} value for form field "${q.id}": ${JSON.stringify(raw)}`,
        );
      }
      continue;
    }
    out[q.id] = coerced;
  }
  return out;
}

function resolveV2BlockId(
  props: Record<string, unknown>,
  fallbackPrefix: string,
  runId: string,
): string {
  const msgId = asString(props.assistantMessageID) ?? asString(props.messageID);
  const ordinal =
    typeof props.ordinal === "number"
      ? String(props.ordinal)
      : asString(props.ordinal);
  if (msgId && ordinal !== undefined) {
    return `${msgId}:${ordinal}`;
  }
  return asString(props.id) ?? (msgId ? `${msgId}:0` : `${fallbackPrefix}_${runId}`);
}

function extractTokensObject(tokens: unknown): AgentTokenUsage | undefined {
  if (!isRecord(tokens)) return undefined;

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

function sumTurnUsage(usageByKey: ReadonlyMap<string, AgentTokenUsage>): AgentTokenUsage | undefined {
  if (usageByKey.size === 0) {
    return undefined;
  }
  let input = 0;
  let output = 0;
  let cached: number | undefined;
  let reasoning: number | undefined;
  let total = 0;

  for (const entry of usageByKey.values()) {
    input += entry.input_tokens;
    output += entry.output_tokens;
    if (entry.cached_input_tokens !== undefined) {
      cached = (cached ?? 0) + entry.cached_input_tokens;
    }
    if (entry.reasoning_tokens !== undefined) {
      reasoning = (reasoning ?? 0) + entry.reasoning_tokens;
    }
    total += entry.total_tokens ?? entry.input_tokens + entry.output_tokens;
  }

  return {
    input_tokens: input,
    output_tokens: output,
    ...(cached !== undefined ? { cached_input_tokens: cached } : {}),
    ...(reasoning !== undefined ? { reasoning_tokens: reasoning } : {}),
    total_tokens: total,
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
  let prefix = 0;
  const maxLen = Math.min(previous.length, nextSnapshot.length);
  while (prefix < maxLen && previous[prefix] === nextSnapshot[prefix]) {
    prefix++;
  }
  return nextSnapshot.slice(prefix);
}

function extractV2ContentText(content: unknown): unknown {
  if (typeof content === "string") {
    return content;
  }
  if (Array.isArray(content)) {
    const texts = content
      .filter((item): item is Record<string, unknown> => isRecord(item) && typeof item.text === "string")
      .map((item) => String(item.text));
    if (texts.length > 0) {
      return texts.join("\n");
    }
  }
  return content;
}

export class OpenCodeDriver implements HarnessDriver {
  readonly driverKind = "opencode" as const;
  readonly capabilities: DriverCapabilities = OPENCODE_DRIVER_CAPABILITIES;

  private readonly binaryPath: string;
  private readonly launchArgsPrefix: ReadonlyArray<string>;
  private readonly workspaceRoot: string;
  private readonly externalServerUrl?: string;
  private readonly opencodeHome?: string;
  private readonly compactionTimeoutMs: number;
  private readonly baseEnv?: NodeJS.ProcessEnv;
  private readonly extraAllowedEnv?: ReadonlyArray<string>;
  private readonly log?: OpenCodeDriverOptions["log"];
  private readonly serverOwner: OpenCodeServerOwner;

  private listener: DriverEventListener | undefined;
  private compactionObserver: DriverCompactionObserver | undefined;
  private backgroundCompactionEnabled: boolean;
  private compactionConfigCache:
    | { readonly value: OpenCodeCompactionConfig | undefined }
    | undefined;
  private readonly modelLimitsCache = new Map<string, OpenCodeModelLimit>();
  private modelLimitsLoaded = false;
  private readonly ownedCopies = new Map<string, OwnedOpenCodeCopy>();
  private useGlobalSse = false;
  private readonly activeTurnsByRunId = new Map<string, ActiveOpenCodeTurn>();
  private readonly activeTurnsBySessionId = new Map<string, ActiveOpenCodeTurn>();
  private readonly pendingRequests = new Map<string, PendingOpenCodeRequest>();
  private readonly sseChannelsByKey = new Map<string, SseChannelState>();
  private readonly mcpGenerationByKey = new Map<string, number>();
  private mcpGenerationSeq = 0;
  private pendingAuthRefresh = false;
  private authExclusivePromise: Promise<void> | undefined;
  private readonly authQueuedTurns = new Map<string, { interrupted: boolean; reason?: string }>();

  constructor(options: OpenCodeDriverOptions) {
    this.binaryPath = options.binaryPath?.trim() || "opencode";
    this.launchArgsPrefix = options.launchArgsPrefix ?? [];
    this.workspaceRoot = options.workspaceRoot;
    this.externalServerUrl = options.serverUrl?.trim().replace(/\/+$/, "") || undefined;
    this.opencodeHome = options.opencodeHome;
    this.backgroundCompactionEnabled = options.backgroundCompactionEnabled ?? false;
    this.compactionTimeoutMs = Math.max(
      500,
      options.compactionTimeoutMs ?? DEFAULT_OPENCODE_COMPACTION_TIMEOUT_MS,
    );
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
    readonly cwd?: string;
  }): Promise<number | undefined> {
    if (!this.backgroundCompactionEnabled || !params.model) {
      return undefined;
    }
    const conn = this.serverOwner.getRunningConnection();
    if (!conn || conn.apiVersion !== "v1") {
      return undefined;
    }
    await this.ensureCompactionMetadata(conn.client, params.cwd ?? this.workspaceRoot);
    return this.computeAutoCompactThreshold(params.model);
  }

  /**
   * Forks an OpenCode 1.x session at its latest completed step and summarizes the fork
   * in the background without disturbing the active turn. OpenCode 2.x returns null.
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
    const conn = this.serverOwner.getRunningConnection();
    if (!conn || conn.apiVersion !== "v1") {
      return null;
    }
    const parsedModel = parseModelSlug(params.model);
    if (!parsedModel) {
      return null;
    }
    const client = conn.client;
    const sourceId = params.sourceNativeThreadId;

    const session = await client.getSessionFull(sourceId, params.cwd, params.signal);
    if (session.revert !== undefined) {
      return null;
    }

    const rawMessages = await client.getSessionMessages(sourceId, params.cwd, params.signal);
    const messages = parseOpenCodeMessagesWithParts(rawMessages);
    if (!messages) {
      return null;
    }
    const cutIndex = openCodeCompactionCutIndex(messages);
    if (cutIndex < 0) {
      return null;
    }
    const before = messages[cutIndex + 1]?.info.id;
    const prefix = messages.slice(0, cutIndex + 1);
    const cutPoint = openCodeSnapshot(prefix);
    const matchesCut = (fork: ReadonlyArray<OpenCodeMessageWithParts>) =>
      fork.length === prefix.length && openCodeForkContent(fork) === openCodeForkContent(prefix);

    const forked = await client.forkSession(sourceId, params.cwd, {
      ...(before ? { messageID: before } : {}),
      ...(params.signal ? { signal: params.signal } : {}),
    });
    if (!forked.id || forked.id === sourceId) {
      return null;
    }

    const preparedBase: PreparedCompaction = {
      nativeThreadId: forked.id,
      sourceNativeThreadId: sourceId,
      cutPoint,
    };

    let forkSnapshot: string | undefined;
    try {
      const forkRaw = await client.getSessionMessages(forked.id, params.cwd, params.signal);
      const forkMessages = parseOpenCodeMessagesWithParts(forkRaw);
      if (!forkMessages || !matchesCut(forkMessages)) {
        throw new Error("OpenCode forked copy does not match cut point");
      }
      forkSnapshot = openCodeSnapshot(forkMessages);

      await client.summarizeSession(
        forked.id,
        params.cwd,
        { ...parsedModel, auto: false },
        {
          ...(params.signal ? { signal: params.signal } : {}),
          timeoutMs: this.compactionTimeoutMs,
        },
      );

      const compactedRaw = await client.getSessionMessages(forked.id, params.cwd, params.signal);
      const compacted = parseOpenCodeMessagesWithParts(compactedRaw);
      const summary = compacted ? openCodeCopySummary(compacted, cutIndex) : undefined;
      if (
        !compacted ||
        !summary ||
        encodeOpenCodeMessages(compacted.slice(0, forkMessages.length)) !==
          encodeOpenCodeMessages(forkMessages)
      ) {
        throw new Error("OpenCode did not produce a valid summary on the compaction fork");
      }

      this.ownedCopies.set(forked.id, {
        cwd: params.cwd,
        state: "ready",
        snapshot: openCodeSnapshot(compacted),
      });

      const afterTokenCount =
        typeof summary.tokens?.output === "number" && summary.tokens.output > 0
          ? Math.round(summary.tokens.output)
          : undefined;
      return {
        ...preparedBase,
        ...(afterTokenCount !== undefined ? { afterTokenCount } : {}),
      };
    } catch (err) {
      await this.cleanupAbandonedCopy(client, preparedBase, params.cwd, prefix, forkSnapshot, matchesCut);
      throw err;
    }
  }

  /**
   * Appends any completed source turns after `cutPoint` as a synthetic `noReply: true`
   * user message onto the compacted OpenCode 1.x fork and adopts the fork session ID.
   */
  async applyPreparedCompaction(params: {
    readonly threadId: string;
    readonly sourceNativeThreadId: string;
    readonly prepared: PreparedCompaction;
    readonly model?: string;
    readonly reasoningEffort?: string;
    readonly cwd: string;
  }): Promise<{ readonly nativeThreadId: string } | null> {
    const conn = this.serverOwner.getRunningConnection();
    if (!conn || conn.apiVersion !== "v1") {
      return null;
    }
    const { sourceNativeThreadId: sourceId, prepared, cwd } = params;
    const owned = this.ownedCopies.get(prepared.nativeThreadId);
    if (!owned || owned.state !== "ready") {
      return null;
    }
    const parsedModel = parseModelSlug(params.model);
    if (!parsedModel || !sourceId || sourceId !== prepared.sourceNativeThreadId) {
      return null;
    }
    if (this.activeTurnsBySessionId.has(sourceId)) {
      return null;
    }

    const client = conn.client;
    const sourceSession = await client.getSessionFull(sourceId, cwd);
    if (sourceSession.revert !== undefined) {
      return null;
    }

    const sourceRaw = await client.getSessionMessages(sourceId, cwd);
    const sourceMessages = parseOpenCodeMessagesWithParts(sourceRaw);
    const original = await this.readOwnedCopy(client, prepared, owned);
    if (!sourceMessages || !original) {
      return null;
    }

    const copyMessages = original.messages;
    const cutIndex = copyMessages.length - 3;
    if (cutIndex < 0 || openCodeSnapshot(sourceMessages.slice(0, cutIndex + 1)) !== prepared.cutPoint) {
      return null;
    }
    const summary = openCodeCopySummary(copyMessages, cutIndex);
    if (!summary) {
      return null;
    }

    const tail = sourceMessages.slice(cutIndex + 1);
    if (
      tail.some(
        (message) =>
          !openCodeMessageComplete(message) ||
          isOpenCodeCompaction(message) ||
          hasOpenCodeAttachment(message) ||
          (message.info.role === "user" &&
            message.info.model !== undefined &&
            (message.info.model.providerID !== parsedModel.providerID ||
              message.info.model.modelID !== parsedModel.modelID)),
      )
    ) {
      return null;
    }

    const keptFrom = copyMessages[cutIndex + 1]?.parts.find(
      (part) => part.type === "compaction" && typeof part.tail_start_id === "string",
    )?.tail_start_id;
    const keptIndex =
      keptFrom !== undefined
        ? copyMessages.findIndex((message) => message.info.id === keptFrom)
        : -1;
    if (keptFrom !== undefined && (keptIndex < 0 || keptIndex > cutIndex)) {
      return null;
    }
    const kept = keptIndex < 0 ? [] : copyMessages.slice(keptIndex, cutIndex + 1);
    if (kept.some(hasOpenCodeAttachment)) {
      return null;
    }

    const tailText = renderOpenCodeCompactionTail(tail);
    const text =
      tailText.length === 0
        ? "The conversation continued after the summary above with nothing new."
        : `The conversation continued after the summary above. What happened since, in order:\n\n${tailText}`;

    await this.ensureCompactionMetadata(client, cwd);
    const threshold = params.model ? this.computeAutoCompactThreshold(params.model) : undefined;
    const summaryOut = summary.tokens?.output ?? 0;
    if (
      threshold === undefined ||
      summaryOut +
        openCodeTokenEstimate(renderOpenCodeCompactionTail(kept)) +
        openCodeTokenEstimate(text) >=
        threshold
    ) {
      return null;
    }

    const tailMessageId = `msg_bm_${crypto.randomUUID().replaceAll("-", "")}`;
    const sourceMeta = {
      id: sourceId,
      count: sourceMessages.length,
      snapshot: openCodeSnapshot(sourceMessages),
    };
    const tailLink = encodeOpenCodeMessages(sourceMeta);
    const lastUserAgent = [...sourceMessages]
      .reverse()
      .find((m) => m.info.role === "user")?.info.agent;

    await client.promptSync(prepared.nativeThreadId, cwd, {
      messageID: tailMessageId,
      model: parsedModel,
      ...(lastUserAgent ? { agent: lastUserAgent } : {}),
      noReply: true,
      parts: [
        {
          type: "text",
          synthetic: true,
          text,
          metadata: { [OPENCODE_COMPACTED_FROM]: sourceMeta },
        },
      ],
    });

    const verifiedCopy = await this.readOwnedCopy(client, prepared, owned, {
      id: tailMessageId,
      text,
      source: tailLink,
    });
    if (!verifiedCopy) {
      return null;
    }

    // Re-check source session was not modified or reverted while appending tail.
    const [sourceSessionNow, sourceNowRaw] = await Promise.all([
      client.getSessionFull(sourceId, cwd),
      client.getSessionMessages(sourceId, cwd),
    ]);
    const sourceNow = parseOpenCodeMessagesWithParts(sourceNowRaw);
    if (
      sourceSessionNow.revert !== undefined ||
      !sourceNow ||
      openCodeSnapshot(sourceNow) !== sourceMeta.snapshot ||
      this.activeTurnsBySessionId.has(sourceId)
    ) {
      return null;
    }

    // Committed fork is now live conversation history; never auto-delete it.
    this.ownedCopies.delete(prepared.nativeThreadId);
    return { nativeThreadId: prepared.nativeThreadId };
  }

  /**
   * Safely deletes an unused OpenCode 1.x compaction fork after verifying ownership and zero children.
   */
  async discardPreparedCompaction(prepared: PreparedCompaction): Promise<void> {
    if (!prepared.nativeThreadId || prepared.nativeThreadId === prepared.sourceNativeThreadId) {
      return;
    }
    const owned = this.ownedCopies.get(prepared.nativeThreadId);
    if (!owned) {
      return;
    }
    if (owned.state === "ready") {
      owned.state = "discard";
    }
    const conn = this.serverOwner.getRunningConnection();
    if (!conn || conn.apiVersion !== "v1") {
      this.ownedCopies.delete(prepared.nativeThreadId);
      return;
    }
    const client = conn.client;
    try {
      const verified = await this.readOwnedCopy(client, prepared, owned);
      if (!verified) {
        this.ownedCopies.delete(prepared.nativeThreadId);
        return;
      }
      if (owned.state === "abort") {
        await client.abortSession(prepared.nativeThreadId, owned.cwd).catch(() => {});
        const stopped = await this.readOwnedCopy(client, prepared, owned);
        if (!stopped) {
          this.ownedCopies.delete(prepared.nativeThreadId);
          return;
        }
        owned.state = "discard";
        owned.snapshot = openCodeSnapshot(stopped.messages);
      }
      await client.deleteSession(prepared.nativeThreadId, owned.cwd);
      this.ownedCopies.delete(prepared.nativeThreadId);
    } catch (err) {
      this.log?.("warn", "Failed to delete unused OpenCode compaction fork", {
        nativeThreadId: prepared.nativeThreadId,
        error: redactSecrets(err instanceof Error ? err.message : String(err)),
      });
    }
  }

  private async ensureCompactionMetadata(client: OpenCodeClient, cwd: string): Promise<void> {
    if (this.compactionConfigCache === undefined) {
      try {
        const value = await client.getCompactionConfig(cwd);
        this.compactionConfigCache = { value };
      } catch {
        // Default to OpenCode's default compaction config when /config is unavailable.
        this.compactionConfigCache = { value: undefined };
      }
    }
    if (!this.modelLimitsLoaded) {
      try {
        const limits = await client.listModelLimits(cwd);
        for (const [key, limit] of limits.entries()) {
          this.modelLimitsCache.set(key, limit);
        }
        this.modelLimitsLoaded = true;
      } catch {
        // Retry on next lookup
      }
    }
  }

  private computeAutoCompactThreshold(model: string): number | undefined {
    const limit = this.modelLimitsCache.get(model.trim());
    if (!limit) {
      return undefined;
    }
    const envCap = this.externalServerUrl
      ? undefined
      : Number.parseInt(
          (this.baseEnv ?? process.env).OPENCODE_EXPERIMENTAL_OUTPUT_TOKEN_MAX ?? "",
          10,
        );
    return openCodeAutoCompactThreshold({
      limit,
      compaction: this.compactionConfigCache?.value,
      outputTokenMax: envCap && Number.isFinite(envCap) && envCap > 0 ? envCap : OPENCODE_OUTPUT_TOKEN_MAX,
    });
  }

  private async readOwnedCopy(
    client: OpenCodeClient,
    prepared: PreparedCompaction,
    owned: OwnedOpenCodeCopy,
    tail?: { readonly id: string; readonly text: string; readonly source: string },
  ): Promise<{ readonly session: Record<string, unknown>; readonly messages: OpenCodeMessageWithParts[] } | undefined> {
    const id = prepared.nativeThreadId;
    const [session, rawMessages, children] = await Promise.all([
      client.getSessionFull(id, owned.cwd),
      client.getSessionMessages(id, owned.cwd),
      client.listSessionChildren(id, owned.cwd),
    ]);
    const messages = parseOpenCodeMessagesWithParts(rawMessages);
    if (!messages || session.revert !== undefined || children.length !== 0) {
      return undefined;
    }
    if (tail !== undefined) {
      const last = messages.at(-1);
      const part = last?.parts[0];
      if (
        last?.info.id !== tail.id ||
        last.info.role !== "user" ||
        last.parts.length !== 1 ||
        part?.type !== "text" ||
        !part.synthetic ||
        part.ignored ||
        part.text !== tail.text ||
        encodeOpenCodeMessages(part.metadata?.[OPENCODE_COMPACTED_FROM] ?? null) !== tail.source
      ) {
        return undefined;
      }
    }
    let before = tail === undefined ? messages : messages.slice(0, -1);
    if (owned.state === "abort") {
      const last = messages.at(-1)?.info;
      if (last?.role === "assistant") {
        if (
          !last.summary ||
          last.parentID !== messages.at(-2)?.info.id ||
          (owned.summaryId !== undefined && last.id !== owned.summaryId)
        ) {
          return undefined;
        }
        owned.summaryId ??= last.id;
        before = messages.slice(0, -1);
      } else if (owned.summaryId !== undefined) {
        return undefined;
      }
    }
    if (openCodeSnapshot(before) !== owned.snapshot) {
      const summary = messages.at(-1)?.info;
      const request = before.at(-1);
      const part = request?.parts[0];
      const prefix = before.slice(0, -1);
      if (
        owned.state !== "abort" ||
        summary?.role !== "assistant" ||
        summary.time?.completed === undefined ||
        request?.parts.length !== 1 ||
        part?.type !== "compaction" ||
        !prefix.some(({ info }) => info.id === part.tail_start_id)
      ) {
        return undefined;
      }
      const originalPart = { ...part };
      delete (originalPart as { tail_start_id?: string }).tail_start_id;
      if (openCodeSnapshot([...prefix, { ...request, parts: [originalPart] }]) !== owned.snapshot) {
        return undefined;
      }
    }
    if (tail !== undefined) {
      owned.snapshot = openCodeSnapshot(messages);
    }
    return { session, messages };
  }

  private async cleanupAbandonedCopy(
    client: OpenCodeClient,
    prepared: PreparedCompaction,
    cwd: string,
    prefix: ReadonlyArray<OpenCodeMessageWithParts>,
    forkSnapshot: string | undefined,
    matchesCut: (fork: ReadonlyArray<OpenCodeMessageWithParts>) => boolean,
  ): Promise<void> {
    try {
      const raw = await client.getSessionMessages(prepared.nativeThreadId, cwd);
      const messages = parseOpenCodeMessagesWithParts(raw);
      if (!messages) {
        return;
      }
      if (forkSnapshot === undefined) {
        if (!matchesCut(messages)) return;
      } else {
        if (openCodeSnapshot(messages.slice(0, prefix.length)) !== forkSnapshot) return;
        const extra = messages.slice(prefix.length);
        if (extra.length > 0) {
          const [request, summary] = extra;
          if (
            extra.length > 2 ||
            request?.info.role !== "user" ||
            request.parts.length !== 1 ||
            request.parts[0]?.type !== "compaction" ||
            request.parts[0].auto ||
            (summary &&
              (summary.info.role !== "assistant" ||
                !summary.info.summary ||
                summary.info.parentID !== request.info.id))
          ) {
            return;
          }
        }
      }
      const summary = messages[prefix.length + 1];
      if (messages.length > prefix.length && (!summary || !openCodeMessageComplete(summary))) {
        this.ownedCopies.set(prepared.nativeThreadId, {
          cwd,
          state: "abort",
          snapshot: openCodeSnapshot(messages.slice(0, prefix.length + 1)),
          ...(summary?.info.id ? { summaryId: summary.info.id } : {}),
        });
      } else {
        this.ownedCopies.set(prepared.nativeThreadId, {
          cwd,
          state: "discard",
          snapshot: openCodeSnapshot(messages),
        });
      }
      await this.discardPreparedCompaction(prepared);
    } catch {
      // Best-effort cleanup of abandoned fork
    }
  }

  private reportV1StepUsage(ctx: ActiveOpenCodeTurn, rawTokens: unknown): void {
    if (!this.backgroundCompactionEnabled || ctx.nativeCompactionObserved || !ctx.nativeThreadId) {
      return;
    }
    const conn = this.serverOwner.getRunningConnection();
    if (!conn || conn.apiVersion !== "v1" || !isRecord(rawTokens)) {
      return;
    }
    const input = typeof rawTokens.input === "number" ? rawTokens.input : 0;
    const output = typeof rawTokens.output === "number" ? rawTokens.output : 0;
    const cache = isRecord(rawTokens.cache) ? rawTokens.cache : undefined;
    const cacheRead = typeof cache?.read === "number" ? cache.read : 0;
    const cacheWrite = typeof cache?.write === "number" ? cache.write : 0;
    const inputTokens = Math.max(0, input + cacheRead + cacheWrite);
    const outputTokens = Math.max(0, output);
    const usedTokens = inputTokens + outputTokens;
    if (usedTokens <= 0) {
      return;
    }
    const threshold = ctx.model ? this.computeAutoCompactThreshold(ctx.model) : undefined;
    const usage: BackgroundCompactionUsage = {
      usedTokens,
      inputTokens,
      outputTokens,
      ...(threshold !== undefined ? { autoCompactThreshold: threshold } : {}),
    };
    this.compactionObserver?.onTokenUsage({
      threadId: ctx.threadId,
      runId: ctx.runId,
      driverKind: "opencode",
      nativeThreadId: ctx.nativeThreadId,
      ...(ctx.model ? { model: ctx.model } : {}),
      ...(ctx.reasoningEffort ? { reasoningEffort: ctx.reasoningEffort } : {}),
      cwd: ctx.cwd,
      usage,
    });
  }

  async ensureSession(): Promise<void> {
    await this.serverOwner.ensureRunning();
  }

  async probe(): Promise<ProviderSnapshot> {
    const now = Date.now();

    if (this.externalServerUrl) {
      try {
        const conn = await this.serverOwner.ensureRunning();
        let models: AgentProviderModel[] = [];
        let authStatus: AgentProviderAuthStatus = "unknown";
        try {
          models = await conn.client.listModels(this.workspaceRoot);
          authStatus = models.length > 0 ? "authenticated" : "unauthenticated";
        } catch {
          authStatus = "unknown";
        }
        return {
          driverKind: "opencode",
          instanceKey: "default",
          displayName: "OpenCode",
          enabled: true,
          status: "ready",
          ...(conn.version ? { version: conn.version } : {}),
          authStatus,
          capabilities: {
            ...this.capabilities,
            authMethods: [],
            authSource: "external",
          },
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
    let authStatus: AgentProviderAuthStatus = "unauthenticated";

    const runningConn = this.serverOwner.getRunningConnection();
    if (runningConn || this.hasConfiguredOpenCodeCredentials()) {
      try {
        const conn = runningConn ?? (await this.serverOwner.ensureRunning());
        models = await conn.client.listModels(this.workspaceRoot);
        authStatus = models.length > 0 ? "authenticated" : "unauthenticated";
      } catch {
        // Probe could not confirm connected upstream models; treat auth as unknown rather than assuming authenticated.
        authStatus = "unknown";
        models = [];
      }
    }

    const { configured: configuredUpstreamIds, managed: managedUpstreamIds } =
      this.readOpenCodeAuthOwnership();
    const authUpstreams: ProviderAuthUpstreamInfo[] = OPENCODE_SUPPORTED_UPSTREAMS.map((u) => ({
      id: u.id,
      display_name: u.display_name,
      configured: configuredUpstreamIds.has(u.id),
      managed: managedUpstreamIds.has(u.id),
    }));
    const hasManagedUpstreams = managedUpstreamIds.size > 0;
    const authMethods: ProviderAuthMethod[] = hasManagedUpstreams
      ? ["upstream_api_key", "sign_out"]
      : ["upstream_api_key"];
    const authSource: ProviderAuthSource = hasManagedUpstreams
      ? "managed_store"
      : authStatus === "authenticated"
        ? "workspace_env"
        : "none";

    const probeCaps: DriverCapabilities = (() => {
      const baseCaps: DriverCapabilities = {
        ...this.capabilities,
        authMethods,
        authSource,
        authUpstreams,
      };
      if (!this.opencodeHome) {
        return baseCaps;
      }
      const xdg = resolveOpenCodeXdgDirs(this.opencodeHome);
      return {
        ...baseCaps,
        authEnv: {
          XDG_DATA_HOME: xdg.data,
          XDG_CONFIG_HOME: xdg.config,
        },
      };
    })();

    return {
      driverKind: "opencode",
      instanceKey: "default",
      displayName: "OpenCode",
      enabled: true,
      status: "ready",
      version,
      authStatus,
      capabilities: probeCaps,
      models,
      updatedAt: Date.now(),
    };
  }

  getAuthRuntimeConfig(): DriverAuthRuntimeConfig {
    return {
      driverKind: "opencode",
      binaryPath: this.binaryPath,
      childEnv: buildOpenCodeChildEnv({
        ...(this.baseEnv ? { sourceEnv: this.baseEnv } : {}),
        ...(this.opencodeHome ? { opencodeHome: this.opencodeHome } : {}),
        ...(this.extraAllowedEnv ? { extraAllowedEnv: this.extraAllowedEnv } : {}),
      }),
      workspaceRoot: this.workspaceRoot,
      ...(this.opencodeHome ? { opencodeHome: this.opencodeHome } : {}),
      ...(this.externalServerUrl ? { externalServerUrl: this.externalServerUrl } : {}),
    };
  }

  hasActiveTurns(): boolean {
    return this.activeTurnsByRunId.size > 0;
  }

  /**
   * Acquires an exclusive auth-change gate while idle so no new OpenCode turn can start
   * between credential write, daemon recycle, and verification (Round-3 P2).
   */
  beginAuthExclusive(): (() => void) | undefined {
    if (this.activeTurnsByRunId.size > 0 || this.authExclusivePromise !== undefined) {
      return undefined;
    }
    let resolveGate!: () => void;
    const gate = new Promise<void>((resolve) => {
      resolveGate = resolve;
    });
    this.authExclusivePromise = gate;
    let released = false;
    return () => {
      if (released) {
        return;
      }
      released = true;
      if (this.authExclusivePromise === gate) {
        this.authExclusivePromise = undefined;
      }
      resolveGate();
    };
  }

  async refreshAfterAuthChange(): Promise<void> {
    if (this.externalServerUrl) {
      return;
    }
    if (this.activeTurnsByRunId.size > 0) {
      this.pendingAuthRefresh = true;
      return;
    }
    await this.recycleLocalServerForAuth();
  }

  private async recycleLocalServerForAuth(): Promise<void> {
    this.pendingAuthRefresh = false;
    if (this.externalServerUrl) {
      return;
    }
    this.compactionConfigCache = undefined;
    this.modelLimitsCache.clear();
    this.modelLimitsLoaded = false;
    this.ownedCopies.clear();
    this.compactionObserver?.onSessionReset?.({ driverKind: "opencode" });
    for (const channel of this.sseChannelsByKey.values()) {
      channel.abortController.abort();
      channel.subscription.close();
    }
    this.sseChannelsByKey.clear();
    await this.serverOwner.recycle();
  }

  private readOpenCodeAuthOwnership(): {
    readonly configured: Set<string>;
    readonly managed: Set<string>;
  } {
    const configured = new Set<string>();
    const source = this.baseEnv ?? process.env;
    let authPath: string | undefined;
    if (this.opencodeHome) {
      authPath = path.join(resolveOpenCodeXdgDirs(this.opencodeHome).data, "opencode", "auth.json");
    } else {
      const home = asString(source.HOME) ?? os.homedir();
      const xdgData = asString(source.XDG_DATA_HOME) ?? (home ? path.join(home, ".local", "share") : undefined);
      if (xdgData) {
        authPath = path.join(xdgData, "opencode", "auth.json");
      }
    }
    if (!authPath) {
      return { configured, managed: new Set<string>() };
    }
    try {
      if (!fs.existsSync(authPath)) {
        return { configured, managed: new Set<string>() };
      }
      const parsed: unknown = JSON.parse(fs.readFileSync(authPath, "utf8"));
      if (isRecord(parsed)) {
        for (const [k, v] of Object.entries(parsed)) {
          if (k.trim() && isRecord(v)) {
            configured.add(k.trim());
          }
        }
        const managed = readManagedOpenCodeUpstreamIdsSync(authPath, parsed);
        return { configured, managed };
      }
    } catch {
      // Ignore unreadable or malformed auth.json
    }
    return { configured, managed: new Set<string>() };
  }

  async startTurn(
    params: StartTurnParams,
  ): Promise<{ readonly nativeThreadId?: string; readonly nativeTurnId?: string }> {
    // Track cancellation while waiting on any in-flight auth change so interrupts are never lost (Round-4 P2-1).
    if (this.authExclusivePromise) {
      const queued = { interrupted: false as boolean, reason: undefined as string | undefined };
      this.authQueuedTurns.set(params.runId, queued);
      try {
        while (this.authExclusivePromise) {
          await this.authExclusivePromise;
        }
      } finally {
        this.authQueuedTurns.delete(params.runId);
      }
      if (queued.interrupted) {
        this.emit({
          kind: "run.interrupted",
          thread_id: params.threadId,
          run_id: params.runId,
          ...(params.nativeThreadId ? { native_thread_id: params.nativeThreadId } : {}),
          data: { ...(queued.reason ? { reason: queued.reason } : {}) },
        });
        return { ...(params.nativeThreadId ? { nativeThreadId: params.nativeThreadId } : {}) };
      }
    }
    if (this.pendingAuthRefresh && this.activeTurnsByRunId.size === 0) {
      await this.recycleLocalServerForAuth();
    }
    // Register turn synchronously BEFORE any await so concurrent interruptTurn / shutdown is captured
    const ctx: ActiveOpenCodeTurn = {
      runId: params.runId,
      threadId: params.threadId,
      cwd: params.cwd,
      ...(params.model ? { model: params.model } : {}),
      ...(params.reasoningEffort ? { reasoningEffort: params.reasoningEffort } : {}),
      settled: false,
      startedEmitted: false,
      promptAccepted: false,
      turnActivityObserved: false,
      interruptRequested: false,
      autoApproveRemaining: false,
      recoveredFromLostSession: false,
      nativeCompactionObserved: false,
      stepUsageCounter: 0,
      usageByKey: new Map(),
      messageRoles: new Map(),
      partTypes: new Map(),
      emittedPartText: new Map(),
      completedReasoningParts: new Set(),
      v2ToolNames: new Map(),
      v2ToolInputs: new Map(),
    };
    this.activeTurnsByRunId.set(params.runId, ctx);

    try {
      const conn = await this.serverOwner.ensureRunning();
      const client = conn.client;
      const isV2 = conn.apiVersion === "v2";
      const parsedModel = parseModelSlug(params.model);
      const targetAgent = params.interactionMode === "plan" ? "plan" : "build";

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
          // Only recreate on confirmed 404 session-not-found; NEVER wipe context on 5xx/network even with handoff (#11)
          if (err instanceof OpenCodeSessionNotFoundError) {
            ctx.recoveredFromLostSession = true;
            ctx.previousNativeThreadId = params.nativeThreadId;
            this.log?.("info", "OpenCode session not found (404); creating fresh session", {
              threadId: params.threadId,
              nativeThreadId: params.nativeThreadId,
            });
          } else {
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
          runtimeMode: params.runtimeMode,
          interactionMode: params.interactionMode,
          ...(isV2 ? { agent: targetAgent } : {}),
          ...(isV2 && parsedModel ? { model: parsedModel } : {}),
        });
        sessionId = created.id;
        createdFreshSession = true;
      } else {
        // CRITICAL (#1): Always update permissions on resumed session (fail-closed if server rejects!)
        await client.updateSessionPermissions(
          sessionId,
          params.cwd,
          params.runtimeMode,
          params.interactionMode,
        );
        if (isV2) {
          await client.switchAgent(sessionId, targetAgent);
          if (parsedModel) {
            await client.switchModel(sessionId, parsedModel);
          }
        }
      }

      ctx.nativeThreadId = sessionId;
      this.activeTurnsBySessionId.set(sessionId, ctx);

      // Subscribe to SSE BEFORE sending prompt so fast events are never missed!
      await this.ensureSseChannel(client, params.cwd);

      if (params.mcp) {
        const mcpKey = `${isV2 ? "__v2__" : params.cwd}\u0000${params.mcp.serverName}`;
        const generation = ++this.mcpGenerationSeq;
        this.mcpGenerationByKey.set(mcpKey, generation);
        ctx.mcpRegistration = {
          key: mcpKey,
          serverName: params.mcp.serverName,
          cwd: params.cwd,
          generation,
        };
        try {
          const registered = await client.registerMcpServer(params.cwd, params.mcp);
          if (!registered) {
            // Server version does not expose dynamic MCP endpoints; clear tracking entry.
            if (this.mcpGenerationByKey.get(mcpKey) === generation) {
              this.mcpGenerationByKey.delete(mcpKey);
            }
            ctx.mcpRegistration = undefined;
          }
        } catch (err) {
          if (this.mcpGenerationByKey.get(mcpKey) === generation) {
            this.mcpGenerationByKey.delete(mcpKey);
          }
          ctx.mcpRegistration = undefined;
          this.log?.("warn", "OpenCode registerMcpServer failed; continuing turn without MCP", {
            runId: ctx.runId,
            error: redactSecrets(
              err instanceof Error ? err.message : String(err),
              [params.mcp.bearerToken],
            ),
          });
        }
      }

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

      const body: OpenCodePromptBody = {
        parts: [{ type: "text", text: effectivePrompt }],
        ...(parsedModel ? { model: parsedModel } : {}),
        ...(params.interactionMode === "plan" ? { agent: "plan" } : {}),
        ...(params.mcp ? { system: BETTERMOST_COWORK_INSTRUCTIONS } : {}),
      };

      // Snapshot prior message IDs on resumed sessions before submitting the new prompt so
      // SSE reconnect reconciliation never replays an earlier turn's assistant message.
      if (!createdFreshSession) {
        try {
          const priorMessages = await client.getSessionMessages(sessionId, params.cwd);
          ctx.baselineMessageCount = priorMessages.length;
          const ids = new Set<string>();
          for (const msg of priorMessages) {
            const info = isRecord(msg.info) ? msg.info : undefined;
            const id = asString(info?.id) ?? asString(msg.id);
            if (id) ids.add(id);
          }
          ctx.baselineMessageIds = ids;
        } catch {
          // Best-effort snapshot; reconciliation also scopes after the latest user message.
        }
      }

      const promptAbortController = new AbortController();
      ctx.promptAbortController = promptAbortController;

      try {
        await client.promptAsync(sessionId, params.cwd, body, {
          signal: promptAbortController.signal,
        });
        ctx.promptAccepted = true;
      } catch (err) {
        if (ctx.interruptRequested || promptAbortController.signal.aborted) {
          // Best-effort abort on server in case the POST was already processed before client aborted
          await client.abortSession(sessionId, params.cwd).catch(() => {});
          this.finalizeTurn(ctx, {
            kind: "run.interrupted",
            thread_id: ctx.threadId,
            run_id: ctx.runId,
            native_thread_id: sessionId,
            data: { ...(ctx.interruptReason ? { reason: ctx.interruptReason } : {}) },
          });
          return { nativeThreadId: sessionId };
        }
        throw err;
      } finally {
        if (ctx.promptAbortController === promptAbortController) {
          ctx.promptAbortController = undefined;
        }
      }

      // Dispatch deferred interrupt if interruptTurn arrived while promptAsync was in flight (#4)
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
        this.cleanupTurnMcpRegistration(ctx);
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
    await conn.client.promptAsync(
      ctx.nativeThreadId,
      ctx.cwd,
      { parts: [{ type: "text", text: params.message }] },
      { delivery: "steer" },
    );
  }

  async interruptTurn(params: InterruptTurnParams): Promise<void> {
    const queued = this.authQueuedTurns.get(params.runId);
    if (queued) {
      queued.interrupted = true;
      queued.reason = params.reason ?? "user_interrupted";
      return;
    }
    const ctx = this.activeTurnsByRunId.get(params.runId);
    if (!ctx || ctx.settled) {
      return;
    }
    ctx.interruptRequested = true;
    ctx.interruptReason = params.reason ?? "user_interrupted";

    // Abort in-flight prompt POST if still submitting (#4)
    if (ctx.promptAbortController && !ctx.promptAbortController.signal.aborted) {
      ctx.promptAbortController.abort(new Error(ctx.interruptReason));
    }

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
    if (pending.inFlight) {
      throw new Error(
        `OpenCode request "${params.nativeRequestId}" for run "${params.runId}" is already in flight`,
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

    // Keep pending entry in map with inFlight=true until HTTP succeeds or fails terminally (404/410) (#6)
    pending.inFlight = true;
    try {
      if (pending.kind === "approval") {
        const reply = mapApprovalReply(params, conn.apiVersion);
        const message = asString(params.response.reason) ?? asString(params.response.message);
        await conn.client.replyPermission(
          pending.sessionId,
          pending.nativeRequestId,
          pending.cwd,
          reply,
          message,
        );
        const decision = asString(params.response.decision);
        if (
          params.status === "approved" &&
          (decision === "acceptForSession" || decision === "acceptAlways")
        ) {
          const activeCtx = this.activeTurnsByRunId.get(params.runId);
          if (activeCtx) {
            activeCtx.autoApproveRemaining = true;
          }
          for (const [sibKey, sibling] of [...this.pendingRequests.entries()]) {
            if (
              sibKey !== key &&
              sibling.runId === params.runId &&
              sibling.kind === "approval" &&
              !sibling.inFlight
            ) {
              sibling.inFlight = true;
              const sibReply = mapApprovalReply(
                { ...params, nativeRequestId: sibling.nativeRequestId },
                conn.apiVersion,
              );
              void conn.client
                .replyPermission(sibling.sessionId, sibling.nativeRequestId, sibling.cwd, sibReply)
                .then(() => {
                  this.pendingRequests.delete(sibKey);
                })
                .catch(() => {
                  sibling.inFlight = false;
                });
            }
          }
        }
      } else if (pending.source === "v2_form") {
        if (params.status === "rejected") {
          await conn.client.cancelForm(pending.sessionId, pending.nativeRequestId);
        } else {
          const answer = mapFormAnswersToRecord(params.response, pending.questions ?? []);
          await conn.client.replyForm(pending.sessionId, pending.nativeRequestId, answer);
        }
      } else {
        if (params.status === "rejected") {
          await conn.client.rejectQuestion(pending.nativeRequestId, pending.cwd);
        } else {
          const answers = mapQuestionAnswersToMatrix(params.response, pending.questions ?? []);
          await conn.client.replyQuestion(pending.nativeRequestId, pending.cwd, answers);
        }
      }

      this.pendingRequests.delete(key);
    } catch (err) {
      const isTerminalHttp =
        err instanceof OpenCodeHttpError && (err.status === 404 || err.status === 410);
      if (isTerminalHttp) {
        this.pendingRequests.delete(key);
      } else {
        pending.inFlight = false;
      }
      throw err;
    }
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
    // Reject pending requests & abort active sessions on the server (critical for external servers!) BEFORE clearing state (#7)
    const conn = this.serverOwner.getRunningConnection();
    // Discard any remaining unused compaction forks before stopping the OpenCode server.
    if (this.ownedCopies.size > 0) {
      const remaining = [...this.ownedCopies.keys()];
      await Promise.allSettled(
        remaining.map((copyId) =>
          this.discardPreparedCompaction({
            nativeThreadId: copyId,
            sourceNativeThreadId: "",
            cutPoint: "",
          }),
        ),
      );
      this.ownedCopies.clear();
    }
    this.compactionConfigCache = undefined;
    this.modelLimitsCache.clear();
    this.modelLimitsLoaded = false;

    const activeTurns = [...this.activeTurnsByRunId.values()];

    if (activeTurns.length > 0) {
      // Run pending-request expiry and session abort CONCURRENTLY with independent timeouts
      // so a slow/stalled reject endpoint never starves abortSession (#6)
      await Promise.allSettled(
        activeTurns.map(async (ctx) => {
          ctx.interruptRequested = true;
          ctx.interruptReason = "driver_shutdown";
          if (ctx.promptAbortController && !ctx.promptAbortController.signal.aborted) {
            ctx.promptAbortController.abort(new Error("driver_shutdown"));
          }

          const expireTask = (async () => {
            const ac = new AbortController();
            const timer = setTimeout(() => ac.abort(), SHUTDOWN_CLEANUP_TIMEOUT_MS);
            try {
              await this.expirePendingRequestsForRun(
                ctx.runId,
                "driver_shutdown",
                conn?.client,
                ac.signal,
              );
            } finally {
              clearTimeout(timer);
            }
          })();

          const abortTask =
            conn && ctx.nativeThreadId
              ? (async () => {
                  const ac = new AbortController();
                  const timer = setTimeout(() => ac.abort(), SHUTDOWN_CLEANUP_TIMEOUT_MS);
                  try {
                    await conn.client
                      .abortSession(ctx.nativeThreadId!, ctx.cwd, ac.signal)
                      .catch(() => {});
                  } finally {
                    clearTimeout(timer);
                  }
                })()
              : Promise.resolve();

          const mcpCleanupTask =
            conn && ctx.mcpRegistration
              ? (async () => {
                  const reg = ctx.mcpRegistration!;
                  ctx.mcpRegistration = undefined;
                  if (this.mcpGenerationByKey.get(reg.key) !== reg.generation) {
                    return;
                  }
                  this.mcpGenerationByKey.delete(reg.key);
                  const ac = new AbortController();
                  const timer = setTimeout(() => ac.abort(), SHUTDOWN_CLEANUP_TIMEOUT_MS);
                  try {
                    await conn.client
                      .disconnectMcpServer(reg.cwd, reg.serverName, ac.signal)
                      .catch(() => {});
                  } finally {
                    clearTimeout(timer);
                  }
                })()
              : Promise.resolve();

          await Promise.allSettled([expireTask, abortTask, mcpCleanupTask]);
        }),
      );
    }

    this.closeAllSseChannels();
    this.pendingRequests.clear();
    this.activeTurnsByRunId.clear();
    this.activeTurnsBySessionId.clear();
    this.useGlobalSse = false;
    await this.serverOwner.dispose();
  }

  private async ensureSseChannel(client: OpenCodeClient, cwd: string): Promise<void> {
    const wantGlobal = client.getApiVersion() === "v2" || this.useGlobalSse;
    const key = wantGlobal ? GLOBAL_SSE_KEY : cwd;

    const existingGlobal = this.sseChannelsByKey.get(GLOBAL_SSE_KEY);
    if (existingGlobal && !existingGlobal.abortController.signal.aborted) {
      await existingGlobal.subscription.ready;
      return;
    }

    const existing = this.sseChannelsByKey.get(key);
    if (existing && !existing.abortController.signal.aborted) {
      await existing.subscription.ready;
      return;
    }

    const abortController = new AbortController();
    const channel: SseChannelState = {
      key,
      ...(wantGlobal ? {} : { cwd }),
      isGlobal: wantGlobal,
      abortController,
      subscription: undefined as unknown as OpenCodeSseSubscription,
    };

    const subscription = client.subscribeEvents(
      wantGlobal ? undefined : cwd,
      abortController.signal,
      (event) => {
        // Guard against cross-directory duplicates if a directory channel receives global frames (#10)
        if (!channel.isGlobal && channel.cwd && event.directory && event.directory !== channel.cwd) {
          return;
        }
        this.handleSseEvent(event);
      },
      {
        shouldReconnect: () =>
          Boolean(this.serverOwner.getRunningConnection()) &&
          (channel.isGlobal ? this.activeTurnsByRunId.size > 0 : this.hasActiveTurnsForCwd(cwd)),
        onReconnect: () => {
          void this.reconcileActiveTurns(client, channel.isGlobal ? undefined : cwd);
        },
        onError: (err) => {
          this.log?.("debug", "OpenCode SSE stream error", {
            cwd: channel.cwd ?? "global",
            error: redactSecrets(err.message),
          });
        },
      },
    );

    (channel as { subscription: OpenCodeSseSubscription }).subscription = subscription;
    this.sseChannelsByKey.set(key, channel);

    void subscription.done.finally(() => {
      if (this.sseChannelsByKey.get(channel.key) === channel) {
        this.sseChannelsByKey.delete(channel.key);
      }
      if (this.sseChannelsByKey.get(GLOBAL_SSE_KEY) === channel) {
        this.sseChannelsByKey.delete(GLOBAL_SSE_KEY);
      }
    });

    try {
      const meta = await subscription.ready;
      // If v1 `/event` fell back to `/global/event`, deduplicate onto a single global channel (#10)!
      if (meta.isGlobal && !wantGlobal) {
        this.useGlobalSse = true;
        channel.isGlobal = true;
        this.sseChannelsByKey.delete(key);

        const concurrentGlobal = this.sseChannelsByKey.get(GLOBAL_SSE_KEY);
        if (concurrentGlobal && concurrentGlobal !== channel && !concurrentGlobal.abortController.signal.aborted) {
          // Another concurrent call already won the global channel slot -> close this duplicate!
          abortController.abort();
          subscription.close();
          await concurrentGlobal.subscription.ready;
          return;
        }

        this.sseChannelsByKey.set(GLOBAL_SSE_KEY, channel);
        // Close any other directory-scoped channels that would now duplicate global events
        for (const [otherKey, otherChannel] of [...this.sseChannelsByKey.entries()]) {
          if (otherKey !== GLOBAL_SSE_KEY && otherChannel !== channel) {
            otherChannel.abortController.abort();
            otherChannel.subscription.close();
            this.sseChannelsByKey.delete(otherKey);
          }
        }
      }
    } catch (err) {
      abortController.abort();
      if (this.sseChannelsByKey.get(key) === channel) {
        this.sseChannelsByKey.delete(key);
      }
      // If a concurrent call promoted to the shared global SSE channel and closed this duplicate,
      // seamlessly join the shared global channel instead of failing the turn!
      const sharedGlobal = this.sseChannelsByKey.get(GLOBAL_SSE_KEY);
      if (
        this.useGlobalSse &&
        sharedGlobal &&
        sharedGlobal !== channel &&
        !sharedGlobal.abortController.signal.aborted
      ) {
        await sharedGlobal.subscription.ready;
        return;
      }
      throw err;
    }
  }

  /**
   * Reconciles active sessions and pending requests after an SSE reconnect so dropped
   * idle/error/permission events never leave a turn hanging or falsely completed (#5, #4).
   */
  private async reconcileActiveTurns(client: OpenCodeClient, scopedCwd?: string): Promise<void> {
    const candidates = [...this.activeTurnsByRunId.values()].filter(
      (ctx) => !ctx.settled && ctx.nativeThreadId && (!scopedCwd || ctx.cwd === scopedCwd),
    );
    if (candidates.length === 0) {
      return;
    }

    const isV2 = client.getApiVersion() === "v2";
    let v2Statuses: Map<string, string> | undefined;
    const v1StatusesByCwd = new Map<string, Map<string, string>>();

    if (isV2) {
      try {
        v2Statuses = await client.getSessionStatuses();
      } catch (err) {
        this.log?.("debug", "OpenCode v2 reconnect status reconciliation failed", {
          error: redactSecrets(err instanceof Error ? err.message : String(err)),
        });
        return;
      }
    } else {
      // On v1, `/session/status` is directory-scoped — ALWAYS query per unique candidate cwd (#4)
      const uniqueCwds = [...new Set(candidates.map((c) => c.cwd))];
      await Promise.all(
        uniqueCwds.map(async (dir) => {
          try {
            const map = await client.getSessionStatuses(dir);
            v1StatusesByCwd.set(dir, map);
          } catch (err) {
            this.log?.("debug", "OpenCode v1 reconnect status reconciliation failed", {
              cwd: dir,
              error: redactSecrets(err instanceof Error ? err.message : String(err)),
            });
          }
        }),
      );
    }

    for (const ctx of candidates) {
      if (ctx.settled || !ctx.nativeThreadId) continue;
      const sessionId = ctx.nativeThreadId;

      // Reconcile any missed pending permissions / questions / forms
      let hasPendingOnServer = false;
      try {
        const [perms, qs] = await Promise.all([
          client.listPendingPermissions(sessionId, ctx.cwd).catch(() => []),
          client.listPendingQuestionsOrForms(sessionId, ctx.cwd).catch(() => []),
        ]);
        for (const perm of perms) {
          hasPendingOnServer = true;
          this.openPermissionRequest(ctx, sessionId, perm);
        }
        for (const q of qs) {
          hasPendingOnServer = true;
          if (isV2) {
            this.openV2FormRequest(ctx, sessionId, q);
          } else {
            this.openV1QuestionRequest(ctx, sessionId, q);
          }
        }
      } catch {
        // best effort
      }

      if (ctx.settled || hasPendingOnServer) continue;
      if (!ctx.promptAccepted && !ctx.turnActivityObserved) continue;

      let status: string | undefined;
      if (isV2) {
        status = v2Statuses?.get(sessionId);
      } else {
        const dirStatuses = v1StatusesByCwd.get(ctx.cwd);
        if (!dirStatuses) {
          // Status fetch failed for this directory — skip rather than guessing idle
          continue;
        }
        status = dirStatuses.get(sessionId);
      }

      // Treat busy, running, retry, and pending as still active (#4)
      const isStillRunning =
        status === "busy" ||
        status === "running" ||
        status === "retry" ||
        status === "pending";

      if (!isStillRunning) {
        await this.reconcileStoppedTurnFromMessages(ctx, sessionId, client);
      }
    }
  }

  /**
   * Confirms whether a session that is no longer active after an SSE reconnect
   * completed cleanly, errored, or was aborted, rather than blindly emitting run.completed (#4).
   */
  private async reconcileStoppedTurnFromMessages(
    ctx: ActiveOpenCodeTurn,
    sessionId: string,
    client: OpenCodeClient,
  ): Promise<void> {
    if (ctx.settled) return;

    let messages: ReadonlyArray<Record<string, unknown>>;
    try {
      messages = await client.getSessionMessages(sessionId, ctx.cwd);
    } catch (err) {
      if (ctx.settled) return;
      const usage = sumTurnUsage(ctx.usageByKey);
      if (ctx.interruptRequested) {
        this.completeOrInterruptSession(ctx, sessionId);
        return;
      }
      this.finalizeTurn(ctx, {
        kind: "run.failed",
        thread_id: ctx.threadId,
        run_id: ctx.runId,
        native_thread_id: sessionId,
        data: {
          error_code: "opencode_reconnect_unconfirmed",
          error_message: redactSecrets(
            `OpenCode session stopped during SSE reconnect and message confirmation failed: ${
              err instanceof Error ? err.message : String(err)
            }`,
          ),
          ...(usage ? { usage } : {}),
        },
      });
      return;
    }

    if (ctx.settled) return;

    const getMsgId = (msg: Record<string, unknown>): string | undefined => {
      const info = isRecord(msg.info) ? msg.info : undefined;
      return asString(info?.id) ?? asString(msg.id);
    };
    const isUserMsg = (msg: Record<string, unknown>): boolean => {
      const info = isRecord(msg.info) ? msg.info : undefined;
      const role = asString(info?.role) ?? asString(msg.role);
      const msgType = asString(msg.type);
      return role === "user" || msgType === "user";
    };
    const isAssistantMsg = (msg: Record<string, unknown>): boolean => {
      const info = isRecord(msg.info) ? msg.info : undefined;
      const role = asString(info?.role) ?? asString(msg.role);
      const msgType = asString(msg.type);
      return role === "assistant" || msgType === "assistant";
    };

    // Restrict reconciliation strictly to messages produced during THIS turn:
    // 1. Exclude pre-turn baseline messages captured on resumed sessions.
    // 2. Scope strictly after the latest user message so an unanswered follow-up prompt
    //    can never replay an earlier turn's assistant response.
    let turnStartIdx = 0;
    if (ctx.baselineMessageCount !== undefined && ctx.baselineMessageCount > 0) {
      if (ctx.baselineMessageIds && ctx.baselineMessageIds.size > 0) {
        let lastBaselineIdx = -1;
        for (let i = 0; i < messages.length; i++) {
          const id = messages[i] ? getMsgId(messages[i]!) : undefined;
          if (id && ctx.baselineMessageIds.has(id)) {
            lastBaselineIdx = i;
          }
        }
        turnStartIdx = lastBaselineIdx >= 0 ? lastBaselineIdx + 1 : Math.min(ctx.baselineMessageCount, messages.length);
      } else {
        turnStartIdx = Math.min(ctx.baselineMessageCount, messages.length);
      }
    }
    let lastUserIdx = -1;
    for (let i = messages.length - 1; i >= turnStartIdx; i--) {
      if (messages[i] && isUserMsg(messages[i]!)) {
        lastUserIdx = i;
        break;
      }
    }
    if (lastUserIdx >= 0) {
      turnStartIdx = lastUserIdx + 1;
    }

    const turnMessages = messages.slice(turnStartIdx);
    const assistantMessages: Array<{
      readonly msg: Record<string, unknown>;
      readonly info: Record<string, unknown> | undefined;
    }> = [];
    let latestIdle: Record<string, unknown> | undefined;

    for (const msg of turnMessages) {
      if (!msg) continue;
      if (asString(msg.type) === "idle") {
        latestIdle = msg;
        continue;
      }
      if (isAssistantMsg(msg)) {
        const info = isRecord(msg.info) ? msg.info : undefined;
        assistantMessages.push({ msg, info });
      }
    }

    // Backfill usage and missed text deltas across ALL assistant messages in the current turn
    for (let aIdx = 0; aIdx < assistantMessages.length; aIdx++) {
      const { msg, info } = assistantMessages[aIdx]!;
      const msgId = asString(info?.id) ?? asString(msg.id) ?? `reconciled_${ctx.runId}_${aIdx}`;
      const rawTokens = info?.tokens ?? msg.tokens ?? msg.usage;
      const msgUsage = extractTokensObject(rawTokens);
      if (msgUsage) {
        // Use the exact same bare msgId key as live v1 streaming to prevent double counting
        ctx.usageByKey.set(msgId, msgUsage);
      }

      const rawParts = Array.isArray(msg.parts)
        ? msg.parts
        : Array.isArray(msg.content)
          ? msg.content
          : Array.isArray(msg.blocks)
            ? msg.blocks
            : [];
      for (let idx = 0; idx < rawParts.length; idx++) {
        const part = rawParts[idx];
        if (!isRecord(part)) continue;
        const partType = asString(part.type);
        const textVal =
          typeof part.text === "string"
            ? part.text
            : partType === "text" && typeof part.content === "string"
              ? part.content
              : undefined;
        if ((partType === "text" || partType === undefined) && textVal !== undefined) {
          const ordinal = typeof part.ordinal === "number" ? String(part.ordinal) : String(idx);
          const partId = asString(part.id) ?? `${msgId}:${ordinal}`;
          const prev = ctx.emittedPartText.get(partId) ?? "";
          const delta = computeSuffixDelta(prev, textVal);
          if (textVal.length >= prev.length) {
            ctx.emittedPartText.set(partId, textVal);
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
        }
      }
    }

    const usage = sumTurnUsage(ctx.usageByKey);

    // Check OpenCode v2 terminal idle message outcome first when present
    let v2IdleSucceeded = false;
    if (latestIdle) {
      const outcome = asString(latestIdle.outcome)?.toLowerCase();
      if (outcome === "interrupted" || outcome === "aborted" || outcome === "cancelled") {
        this.finalizeTurn(ctx, {
          kind: "run.interrupted",
          thread_id: ctx.threadId,
          run_id: ctx.runId,
          native_thread_id: sessionId,
          data: {
            ...(ctx.interruptReason ? { reason: ctx.interruptReason } : {}),
            ...(usage ? { usage } : {}),
          },
        });
        return;
      }
      if (outcome === "failed" || outcome === "error") {
        const rawIdleErr = latestIdle.error;
        const idleErrMsg = isRecord(rawIdleErr)
          ? asString(rawIdleErr.message) ?? "OpenCode session failed"
          : asString(rawIdleErr) ?? asString(latestIdle.reason) ?? "OpenCode session failed";
        this.finalizeTurn(ctx, {
          kind: "run.failed",
          thread_id: ctx.threadId,
          run_id: ctx.runId,
          native_thread_id: sessionId,
          data: {
            error_code: "opencode_session_error",
            error_message: redactSecrets(idleErrMsg),
            ...(usage ? { usage } : {}),
          },
        });
        return;
      }
      if (outcome === "succeeded" || outcome === "completed" || outcome === "success") {
        v2IdleSucceeded = true;
      }
    }

    const latestEntry = assistantMessages[assistantMessages.length - 1];
    if (!latestEntry && !v2IdleSucceeded) {
      if (ctx.interruptRequested) {
        this.completeOrInterruptSession(ctx, sessionId);
        return;
      }
      this.finalizeTurn(ctx, {
        kind: "run.failed",
        thread_id: ctx.threadId,
        run_id: ctx.runId,
        native_thread_id: sessionId,
        data: {
          error_code: "opencode_reconnect_unconfirmed",
          error_message:
            "OpenCode session became idle after SSE reconnect without a confirmed assistant response",
          ...(usage ? { usage } : {}),
        },
      });
      return;
    }

    const latestAssistant = latestEntry?.msg;
    const latestInfo = latestEntry?.info;
    const rawError = latestInfo?.error ?? latestAssistant?.error;
    const errorObj = isRecord(rawError)
      ? rawError
      : typeof rawError === "string" && rawError.length > 0
        ? { message: rawError }
        : undefined;
    const msgStatus = asString(latestAssistant?.status) ?? asString(latestInfo?.status);

    if (errorObj) {
      const errName = asString(errorObj.name);
      const errData = isRecord(errorObj.data) ? errorObj.data : undefined;
      const errMessage =
        asString(errData?.message) ?? asString(errorObj.message) ?? "OpenCode session error";

      if (ctx.interruptRequested || errName === "MessageAbortedError") {
        this.finalizeTurn(ctx, {
          kind: "run.interrupted",
          thread_id: ctx.threadId,
          run_id: ctx.runId,
          native_thread_id: sessionId,
          data: {
            ...(ctx.interruptReason ? { reason: ctx.interruptReason } : {}),
            ...(usage ? { usage } : {}),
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
          ...(usage ? { usage } : {}),
        },
      });
      return;
    }

    if (ctx.interruptRequested || msgStatus === "aborted" || msgStatus === "cancelled") {
      this.finalizeTurn(ctx, {
        kind: "run.interrupted",
        thread_id: ctx.threadId,
        run_id: ctx.runId,
        native_thread_id: sessionId,
        data: {
          ...(ctx.interruptReason ? { reason: ctx.interruptReason } : {}),
          ...(usage ? { usage } : {}),
        },
      });
      return;
    }

    if (msgStatus === "error" || msgStatus === "failed") {
      this.finalizeTurn(ctx, {
        kind: "run.failed",
        thread_id: ctx.threadId,
        run_id: ctx.runId,
        native_thread_id: sessionId,
        data: {
          error_code: "opencode_session_error",
          error_message: `OpenCode session ended with status "${msgStatus}"`,
          ...(usage ? { usage } : {}),
        },
      });
      return;
    }

    const infoTime = isRecord(latestInfo?.time) ? latestInfo.time : undefined;
    // Require explicit completion proof (never treat raw partial parts alone as completion!)
    const hasCompletedMarker = Boolean(
      v2IdleSucceeded ||
        infoTime?.completed !== undefined ||
        asString(latestInfo?.finish) ||
        asString(latestAssistant?.finishReason) ||
        msgStatus === "completed" ||
        msgStatus === "done",
    );

    if (!hasCompletedMarker) {
      this.finalizeTurn(ctx, {
        kind: "run.failed",
        thread_id: ctx.threadId,
        run_id: ctx.runId,
        native_thread_id: sessionId,
        data: {
          error_code: "opencode_reconnect_unconfirmed",
          error_message:
            "OpenCode session became idle after SSE reconnect without confirmed completion metadata",
          ...(usage ? { usage } : {}),
        },
      });
      return;
    }

    this.completeOrInterruptSession(ctx, sessionId);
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
    for (const [key, channel] of [...this.sseChannelsByKey.entries()]) {
      const stillNeeded = channel.isGlobal
        ? this.activeTurnsByRunId.size > 0
        : channel.cwd
          ? this.hasActiveTurnsForCwd(channel.cwd)
          : false;
      if (!stillNeeded) {
        channel.abortController.abort();
        channel.subscription.close();
        this.sseChannelsByKey.delete(key);
      }
    }
  }

  private closeAllSseChannels(): void {
    for (const channel of this.sseChannelsByKey.values()) {
      channel.abortController.abort();
      channel.subscription.close();
    }
    this.sseChannelsByKey.clear();
  }

  private handleServerUnexpectedExit(error: Error): void {
    this.closeAllSseChannels();
    this.useGlobalSse = false;
    this.compactionConfigCache = undefined;
    this.modelLimitsCache.clear();
    this.modelLimitsLoaded = false;
    this.ownedCopies.clear();
    this.compactionObserver?.onSessionReset?.({ driverKind: "opencode" });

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
    if (isRecord(props.form)) {
      return asString(props.form.sessionID) ?? asString(props.form.sessionId);
    }
    if (isRecord(props.session)) {
      return asString(props.session.id);
    }
    return undefined;
  }

  private openPermissionRequest(
    ctx: ActiveOpenCodeTurn,
    sessionId: string,
    props: Record<string, unknown>,
  ): void {
    const nativeRequestId = asString(props.id);
    if (!nativeRequestId) return;
    if (ctx.autoApproveRemaining) {
      const conn = this.serverOwner.getRunningConnection();
      if (conn) {
        const reply = conn.apiVersion === "v2" ? "always" : "always";
        void conn.client.replyPermission(sessionId, nativeRequestId, ctx.cwd, reply).catch(() => {});
        return;
      }
    }
    const key = pendingRequestKey(ctx.runId, nativeRequestId);
    if (this.pendingRequests.has(key)) return;

    ctx.turnActivityObserved = true;
    const permissionName =
      asString(props.permission) ?? asString(props.action) ?? asString(props.type) ?? "tool";
    const rawPatterns = Array.isArray(props.patterns)
      ? props.patterns
      : Array.isArray(props.resources)
        ? props.resources
        : [];
    const patterns = rawPatterns.map((p) => redactSecrets(String(p)));
    const metadata = isRecord(props.metadata) ? redactObject(props.metadata) : undefined;

    this.pendingRequests.set(key, {
      key,
      runId: ctx.runId,
      threadId: ctx.threadId,
      nativeRequestId,
      sessionId,
      cwd: ctx.cwd,
      kind: "approval",
      source: "permission",
      inFlight: false,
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
          tool_name: redactSecrets(permissionName),
          ...(patterns.length > 0 ? { patterns } : {}),
          ...(metadata !== undefined ? { arguments: metadata } : {}),
        },
      },
    });
  }

  private openV1QuestionRequest(
    ctx: ActiveOpenCodeTurn,
    sessionId: string,
    props: Record<string, unknown>,
  ): void {
    const nativeRequestId = asString(props.id);
    if (!nativeRequestId) return;
    const key = pendingRequestKey(ctx.runId, nativeRequestId);
    if (this.pendingRequests.has(key)) return;

    ctx.turnActivityObserved = true;
    const questions = normalizeOpenCodeQuestions(props.questions);

    this.pendingRequests.set(key, {
      key,
      runId: ctx.runId,
      threadId: ctx.threadId,
      nativeRequestId,
      sessionId,
      cwd: ctx.cwd,
      kind: "user_input",
      source: "v1_question",
      questions,
      inFlight: false,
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
  }

  private openV2FormRequest(
    ctx: ActiveOpenCodeTurn,
    sessionId: string,
    rawForm: Record<string, unknown>,
  ): void {
    const form = isRecord(rawForm.form) ? rawForm.form : rawForm;
    const nativeRequestId = asString(form.id);
    if (!nativeRequestId) return;
    const key = pendingRequestKey(ctx.runId, nativeRequestId);
    if (this.pendingRequests.has(key)) return;

    ctx.turnActivityObserved = true;
    const questions = normalizeV2FormFields(form.fields);

    this.pendingRequests.set(key, {
      key,
      runId: ctx.runId,
      threadId: ctx.threadId,
      nativeRequestId,
      sessionId,
      cwd: ctx.cwd,
      kind: "user_input",
      source: "v2_form",
      questions,
      inFlight: false,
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
      // --- OpenCode v1 events ---
      case "message.updated": {
        const info = isRecord(props.info) ? props.info : undefined;
        if (!info) return;
        const msgId = asString(info.id);
        const role = asString(info.role);
        if (msgId && role) {
          ctx.messageRoles.set(msgId, role);
        }
        if (role === "assistant") {
          ctx.turnActivityObserved = true;
          if (info.summary === true) {
            ctx.nativeCompactionObserved = true;
            this.compactionObserver?.onNativeCompaction({
              threadId: ctx.threadId,
              runId: ctx.runId,
              driverKind: "opencode",
              nativeThreadId: sessionId,
            });
          }
          const usage = extractTokensObject(info.tokens);
          if (usage) {
            // Track per-message usage so multi-step turns sum cleanly instead of overwriting (#17)
            const key = msgId ?? `msg_${++ctx.stepUsageCounter}`;
            ctx.usageByKey.set(key, usage);
            this.reportV1StepUsage(ctx, info.tokens);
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

        ctx.turnActivityObserved = true;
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
        if ((msgId && ctx.messageRoles.get(msgId) === "user") || part.role === "user") {
          return;
        }

        const partId = asString(part.id);
        const partType = asString(part.type);
        if (!partId || !partType) return;
        ctx.partTypes.set(partId, partType);
        ctx.turnActivityObserved = true;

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

        if (partType === "compaction") {
          ctx.nativeCompactionObserved = true;
          this.compactionObserver?.onNativeCompaction({
            threadId: ctx.threadId,
            runId: ctx.runId,
            driverKind: "opencode",
            nativeThreadId: sessionId,
          });
          this.emit({
            kind: "item.upsert",
            thread_id: ctx.threadId,
            run_id: ctx.runId,
            native_thread_id: sessionId,
            data: {
              native_item_id: partId,
              kind: "annotation" satisfies AgentTurnItemKind,
              status: "running" satisfies AgentTurnItemStatus,
              title: "Compacting context",
              payload: { kind: "compaction" },
            },
          });
          return;
        }

        if (partType === "step-finish") {
          if (part.tokens !== undefined) {
            this.reportV1StepUsage(ctx, part.tokens);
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
          // Redact secrets from tool titles as well as arguments/results (#18)
          const safeTitle = redactSecrets(asString(state.title) ?? toolName);

          this.emit({
            kind: "item.upsert",
            thread_id: ctx.threadId,
            run_id: ctx.runId,
            native_thread_id: sessionId,
            data: {
              native_item_id: callId,
              kind: "tool_call" satisfies AgentTurnItemKind,
              status,
              title: safeTitle,
              payload: {
                tool_name: redactSecrets(toolName),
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
        this.openPermissionRequest(ctx, sessionId, props);
        return;
      }

      case "question.asked": {
        this.openV1QuestionRequest(ctx, sessionId, props);
        return;
      }

      case "session.status": {
        const statusObj = isRecord(props.status) ? props.status : undefined;
        const statusType = asString(statusObj?.type) ?? asString(props.status);
        if (
          statusType === "busy" ||
          statusType === "running" ||
          statusType === "retry" ||
          statusType === "pending"
        ) {
          ctx.turnActivityObserved = true;
          return;
        }
        if (statusType !== "idle") return;
        // Ignore stale idle emitted before our prompt was accepted or active (#4)
        if (!ctx.promptAccepted && !ctx.turnActivityObserved) {
          return;
        }
        this.completeOrInterruptSession(ctx, sessionId);
        return;
      }

      case "session.idle": {
        // Ignore stale idle emitted before our prompt was accepted or active (#4)
        if (!ctx.promptAccepted && !ctx.turnActivityObserved) {
          return;
        }
        this.completeOrInterruptSession(ctx, sessionId);
        return;
      }

      case "session.error": {
        const errorObj = isRecord(props.error) ? props.error : undefined;
        const errName = asString(errorObj?.name);
        const errData = isRecord(errorObj?.data) ? errorObj.data : undefined;
        const errMessage =
          asString(errData?.message) ?? asString(errorObj?.message) ?? "OpenCode session error";
        const usage = sumTurnUsage(ctx.usageByKey);

        if (ctx.interruptRequested || errName === "MessageAbortedError") {
          this.finalizeTurn(ctx, {
            kind: "run.interrupted",
            thread_id: ctx.threadId,
            run_id: ctx.runId,
            native_thread_id: sessionId,
            data: {
              ...(ctx.interruptReason ? { reason: ctx.interruptReason } : {}),
              ...(usage ? { usage } : {}),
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
            ...(usage ? { usage } : {}),
          },
        });
        return;
      }

      // --- OpenCode v2 events (#3) ---
      case "session.execution.started": {
        ctx.turnActivityObserved = true;
        return;
      }

      case "session.text.delta":
      case "session.text.ended": {
        ctx.turnActivityObserved = true;
        const partId = resolveV2BlockId(props, "v2_text", ctx.runId);
        const prev = ctx.emittedPartText.get(partId) ?? "";
        let delta = "";
        if (typeof props.delta === "string") {
          delta = props.delta;
          ctx.emittedPartText.set(partId, `${prev}${delta}`);
        } else if (typeof props.text === "string") {
          delta = computeSuffixDelta(prev, props.text);
          if (props.text.length >= prev.length) {
            ctx.emittedPartText.set(partId, props.text);
          }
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

      case "session.reasoning.delta":
      case "session.reasoning.ended": {
        ctx.turnActivityObserved = true;
        const partId = resolveV2BlockId(props, "v2_reason", ctx.runId);
        const prev = ctx.emittedPartText.get(partId) ?? "";
        let delta = "";
        if (typeof props.delta === "string") {
          delta = props.delta;
          ctx.emittedPartText.set(partId, `${prev}${delta}`);
        } else if (typeof props.text === "string") {
          delta = computeSuffixDelta(prev, props.text);
          if (props.text.length >= prev.length) {
            ctx.emittedPartText.set(partId, props.text);
          }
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
        if (event.type === "session.reasoning.ended" && !ctx.completedReasoningParts.has(partId)) {
          ctx.completedReasoningParts.add(partId);
          this.emit({
            kind: "reasoning.done",
            thread_id: ctx.threadId,
            run_id: ctx.runId,
            native_thread_id: sessionId,
            data: {
              native_item_id: partId,
              summary: ctx.emittedPartText.get(partId) ?? "",
            },
          });
        }
        return;
      }

      case "session.tool.input.started":
      case "session.tool.called": {
        ctx.turnActivityObserved = true;
        const toolId = asString(props.id);
        if (!toolId) return;
        const toolName = asString(props.name) ?? ctx.v2ToolNames.get(toolId) ?? "tool";
        if (toolName === "question") return;
        ctx.v2ToolNames.set(toolId, toolName);
        if (props.input !== undefined) {
          ctx.v2ToolInputs.set(toolId, props.input);
        }
        const args = ctx.v2ToolInputs.get(toolId);
        this.emit({
          kind: "item.upsert",
          thread_id: ctx.threadId,
          run_id: ctx.runId,
          native_thread_id: sessionId,
          data: {
            native_item_id: toolId,
            kind: "tool_call" satisfies AgentTurnItemKind,
            status: "running" satisfies AgentTurnItemStatus,
            title: redactSecrets(toolName),
            payload: {
              tool_name: redactSecrets(toolName),
              ...(args !== undefined ? { arguments: redactObject(args) } : {}),
            },
          },
        });
        return;
      }

      case "session.tool.success":
      case "session.tool.failed": {
        ctx.turnActivityObserved = true;
        const toolId = asString(props.id);
        if (!toolId) return;
        const toolName = ctx.v2ToolNames.get(toolId) ?? "tool";
        const args = ctx.v2ToolInputs.get(toolId);
        const metadata = isRecord(props.metadata) ? props.metadata : undefined;
        const title = redactSecrets(asString(metadata?.title) ?? toolName);
        const isFailed = event.type === "session.tool.failed";
        const errObj = isRecord(props.error) ? props.error : undefined;
        const output = isFailed
          ? asString(errObj?.message) ?? "Tool failed"
          : extractV2ContentText(props.content);

        this.emit({
          kind: "item.upsert",
          thread_id: ctx.threadId,
          run_id: ctx.runId,
          native_thread_id: sessionId,
          data: {
            native_item_id: toolId,
            kind: "tool_call" satisfies AgentTurnItemKind,
            status: isFailed ? "failed" : "completed",
            title,
            payload: {
              tool_name: redactSecrets(toolName),
              ...(args !== undefined ? { arguments: redactObject(args) } : {}),
              ...(isFailed
                ? { error: redactObject(output) }
                : output !== undefined
                  ? { result: redactObject(output) }
                  : {}),
            },
          },
        });
        ctx.v2ToolNames.delete(toolId);
        ctx.v2ToolInputs.delete(toolId);
        return;
      }

      case "session.step.ended":
      case "session.step.failed": {
        const usage = extractTokensObject(props.tokens);
        if (usage) {
          const stepKey = asString(props.id) ?? `step_${++ctx.stepUsageCounter}`;
          ctx.usageByKey.set(stepKey, usage);
        }
        return;
      }

      case "form.created": {
        this.openV2FormRequest(ctx, sessionId, props);
        return;
      }

      case "session.execution.succeeded": {
        if (!ctx.promptAccepted && !ctx.turnActivityObserved) {
          return;
        }
        this.completeOrInterruptSession(ctx, sessionId);
        return;
      }

      case "session.execution.interrupted": {
        const usage = sumTurnUsage(ctx.usageByKey);
        this.finalizeTurn(ctx, {
          kind: "run.interrupted",
          thread_id: ctx.threadId,
          run_id: ctx.runId,
          native_thread_id: sessionId,
          data: {
            ...(ctx.interruptReason ? { reason: ctx.interruptReason } : {}),
            ...(usage ? { usage } : {}),
          },
        });
        return;
      }

      case "session.execution.failed": {
        const errObj = isRecord(props.error) ? props.error : undefined;
        const errType = asString(errObj?.type) ?? "opencode_execution_failed";
        const errMessage = asString(errObj?.message) ?? "OpenCode execution failed";
        const usage = sumTurnUsage(ctx.usageByKey);
        this.finalizeTurn(ctx, {
          kind: "run.failed",
          thread_id: ctx.threadId,
          run_id: ctx.runId,
          native_thread_id: sessionId,
          data: {
            error_code: errType,
            error_message: redactSecrets(errMessage),
            ...(usage ? { usage } : {}),
          },
        });
        return;
      }

      default:
        return;
    }
  }

  private completeOrInterruptSession(ctx: ActiveOpenCodeTurn, sessionId: string): void {
    const usage = sumTurnUsage(ctx.usageByKey);
    if (ctx.interruptRequested) {
      this.finalizeTurn(ctx, {
        kind: "run.interrupted",
        thread_id: ctx.threadId,
        run_id: ctx.runId,
        native_thread_id: sessionId,
        data: {
          ...(ctx.interruptReason ? { reason: ctx.interruptReason } : {}),
          ...(usage ? { usage } : {}),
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
        ...(usage ? { usage } : {}),
      },
    });
  }

  private async expirePendingRequestsForRun(
    runId: string,
    reason: string,
    client?: OpenCodeClient,
    signal?: AbortSignal,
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
            .replyPermission(
              pending.sessionId,
              pending.nativeRequestId,
              pending.cwd,
              "reject",
              reason,
              signal,
            )
            .catch(() => {});
        } else if (pending.source === "v2_form") {
          await client
            .cancelForm(pending.sessionId, pending.nativeRequestId, signal)
            .catch(() => {});
        } else {
          await client
            .rejectQuestion(pending.nativeRequestId, pending.cwd, signal)
            .catch(() => {});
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

    this.cleanupTurnMcpRegistration(ctx);
    this.pruneUnusedSseChannels();
    this.emit(terminalEvent);
    if (this.pendingAuthRefresh && this.activeTurnsByRunId.size === 0) {
      void this.recycleLocalServerForAuth();
    }
  }

  private cleanupTurnMcpRegistration(ctx: ActiveOpenCodeTurn): void {
    const reg = ctx.mcpRegistration;
    if (!reg) {
      return;
    }
    ctx.mcpRegistration = undefined;
    if (this.mcpGenerationByKey.get(reg.key) !== reg.generation) {
      return;
    }
    this.mcpGenerationByKey.delete(reg.key);
    const conn = this.serverOwner.getRunningConnection();
    if (!conn) {
      return;
    }
    void conn.client.disconnectMcpServer(reg.cwd, reg.serverName).catch((err) => {
      this.log?.("debug", "OpenCode disconnectMcpServer ignored error", {
        runId: ctx.runId,
        error: redactSecrets(err instanceof Error ? err.message : String(err)),
      });
    });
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

  private hasConfiguredOpenCodeCredentials(): boolean {
    if (this.hasAnyProviderApiKey()) {
      return true;
    }
    const source = this.baseEnv ?? process.env;
    const inlineConfig = asString(source.OPENCODE_CONFIG_CONTENT)?.trim();
    if (inlineConfig && inlineConfig !== "{}") {
      return true;
    }
    const candidateFiles: string[] = [];
    const explicitConfigFile = asString(source.OPENCODE_CONFIG)?.trim();
    if (explicitConfigFile) {
      candidateFiles.push(path.resolve(this.workspaceRoot, explicitConfigFile));
    }
    const explicitConfigDir = asString(source.OPENCODE_CONFIG_DIR)?.trim();
    if (explicitConfigDir) {
      const resolvedConfigDir = path.resolve(this.workspaceRoot, explicitConfigDir);
      candidateFiles.push(
        path.join(resolvedConfigDir, "opencode.json"),
        path.join(resolvedConfigDir, "opencode.jsonc"),
      );
    }
    if (this.opencodeHome) {
      const xdg = resolveOpenCodeXdgDirs(this.opencodeHome);
      candidateFiles.push(
        path.join(xdg.data, "opencode", "auth.json"),
        path.join(xdg.config, "opencode", "opencode.json"),
        path.join(xdg.config, "opencode", "opencode.jsonc"),
      );
    } else {
      const home = asString(source.HOME) ?? os.homedir();
      const xdgData = asString(source.XDG_DATA_HOME) ?? (home ? path.join(home, ".local", "share") : undefined);
      const xdgConfig = asString(source.XDG_CONFIG_HOME) ?? (home ? path.join(home, ".config") : undefined);
      if (xdgData) {
        candidateFiles.push(path.join(xdgData, "opencode", "auth.json"));
      }
      if (xdgConfig) {
        candidateFiles.push(
          path.join(xdgConfig, "opencode", "opencode.json"),
          path.join(xdgConfig, "opencode", "opencode.jsonc"),
        );
      }
    }
    candidateFiles.push(
      path.join(this.workspaceRoot, "opencode.json"),
      path.join(this.workspaceRoot, "opencode.jsonc"),
    );

    for (const filePath of candidateFiles) {
      try {
        if (!fs.existsSync(filePath)) {
          continue;
        }
        const raw = fs.readFileSync(filePath, "utf8").trim();
        if (!raw || raw === "{}") {
          continue;
        }
        return true;
      } catch {
        // Ignore unreadable paths
      }
    }
    return false;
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
