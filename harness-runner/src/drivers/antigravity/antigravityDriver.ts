// Portions adapted from T3 Code (https://github.com/pingdotgg/t3code @ c267843e39, MIT License, Copyright (c) T3 Tools).
import * as crypto from "node:crypto";
import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { pathToFileURL } from "node:url";

import {
  ClientApp,
  RequestError,
  type ContentBlock,
  type InitializeResponse,
  type LoadSessionResponse,
  type McpServer,
  type NewSessionResponse,
  type PermissionOption,
  type PromptCapabilities,
  type RequestPermissionOutcome,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
  type SessionConfigOption,
  type SessionConfigSelectGroup,
  type SessionConfigSelectOption,
} from "@agentclientprotocol/sdk";

import type { ManagedCliInstaller } from "../../core/cliInstaller.js";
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
import {
  ANTIGRAVITY_AUDIO_MIME_TYPES,
  ANTIGRAVITY_IMAGE_MIME_TYPES,
  attachmentExtension,
  CODEX_AUDIO_EXTENSIONS,
  MAX_ANTIGRAVITY_TOTAL_ATTACHMENT_BYTES,
  MAX_NATIVE_AUDIO_BYTES,
  MAX_NATIVE_IMAGE_BYTES,
  normalizeMimeType,
  readBoundedFileBytes,
  resolveAudioMimeType,
  resolveImageMimeType,
  sniffImageMimeTypeFromBytes,
  validateCodexAudioFile,
} from "../../core/mediaAttachments.js";
import type { ProcessLedger } from "../../core/processLedger.js";
import { redactObject, redactSecrets, registerKnownSecret } from "../../core/redact.js";
import type {
  AgentProviderAuthStatus,
  AgentProviderModel,
  AgentRuntimeMode,
  ContextHandoff,
  ProviderAuthSource,
  ProviderAuthUpstreamInfo,
  RunnerEventPayload,
  TurnAttachment,
} from "../../protocol/types.js";
import {
  openAgyConnection,
  type AcpConnectionHandle,
  type AcpProcessExitInfo,
  type OpenAgyConnectionOptions,
} from "./acpConnection.js";
import {
  buildAntigravityChildEnv,
  readManagedAntigravityAuth,
  resolveAntigravityHome,
  type AntigravityManagedAuth,
} from "./env.js";
import {
  extractCommandFromInput,
  flushAllPendingStreams,
  mapSessionUpdate,
  terminalizeOpenToolCalls,
  type ActiveReasoningState,
  type AntigravityEventMapperContext,
  type StreamRedactorState,
  type TrackedAntigravityToolCall,
} from "./eventMapper.js";
import {
  classifyAntigravityErrorText,
  watchAntigravityTurnOutcome,
  type AntigravityTurnFailure,
  type AntigravityTurnOutcomeWatcher,
} from "./turnOutcome.js";

const MIN_ANTIGRAVITY_VERSION = [1, 5, 1] as const;
// `agy` 1.5.26 lazy-loads client MCP servers via `call_mcp_tool` unless `_meta` names them eager.
const EAGER_MCP_SERVERS_RELEASE = [1, 5, 26] as const;
export const MIN_ANTIGRAVITY_VERSION_ERROR = "Antigravity 1.5.1+ required";
const DEFAULT_INTERRUPT_GRACE_MS = 2_000;
// An agent shutting down can answer its prompt `cancelled` just before its process exits.
const DEFAULT_UNREQUESTED_CANCEL_GRACE_MS = 3_000;
const DEFAULT_PROBE_TIMEOUT_MS = 15_000;
const DEFAULT_TITLE_TIMEOUT_MS = 15_000;
const MAX_BROKEN_SESSIONS = 512;

export const ANTIGRAVITY_SUPPORTED_UPSTREAMS: ReadonlyArray<ProviderAuthUpstreamInfo> = [
  { id: "gemini", display_name: "Gemini API key" },
  { id: "vertex", display_name: "Vertex AI API key" },
];

export const ANTIGRAVITY_DRIVER_CAPABILITIES: DriverCapabilities = {
  supportsMultipleProviderThreadsPerSession: true,
  supportsSteer: true,
  supportsInterrupt: true,
  supportsPlanMode: false,
  supportsApprovals: true,
  supportsUserInput: false,
  supportsReasoning: true,
  supportsResume: true,
  supportsAttachments: true,
  // Antigravity ACP does not expose native async compaction config or session fork/summarize APIs.
  supportsBackgroundCompaction: false,
  authMethods: ["browser_callback", "upstream_api_key", "sign_out"],
  authUpstreams: ANTIGRAVITY_SUPPORTED_UPSTREAMS,
  runtimeModes: ["approval-required", "full-access"],
  interactionModes: ["default"],
};

export type AntigravityLogFn = (
  level: "debug" | "info" | "warn" | "error",
  message: string,
  meta?: Record<string, unknown>,
) => void;

export interface AntigravityDriverOptions {
  readonly installer?: ManagedCliInstaller;
  readonly binaryPath?: string;
  readonly stateDir: string;
  readonly workspaceRoot: string;
  readonly processLedger: ProcessLedger;
  readonly clientVersion?: string;
  readonly baseEnv?: NodeJS.ProcessEnv;
  readonly extraAllowedEnv?: ReadonlyArray<string>;
  readonly interruptGraceMs?: number;
  readonly unrequestedCancelGraceMs?: number;
  readonly probeTimeoutMs?: number;
  readonly titleTimeoutMs?: number;
  readonly log?: AntigravityLogFn;
}

export type AntigravityApprovalDecision = "accept" | "acceptForSession" | "decline" | "cancel";
export type AntigravityPermissionMode = "auto-approve" | "auto-approve-edits" | "ask";

export interface CachedModelEffortConfig {
  readonly supportedEfforts: ReadonlyArray<string>;
  readonly defaultEffort?: string;
}

interface ParsedSessionConfig {
  readonly hasConfigOptions: boolean;
  readonly models: AgentProviderModel[];
  readonly modelConfigId?: string;
  readonly currentModel?: string;
  readonly thoughtLevelConfigId?: string;
  readonly supportedEfforts: string[];
  readonly currentThoughtLevel?: string;
}

interface PendingAntigravityRequest {
  readonly key: string;
  readonly runId: string;
  readonly threadId: string;
  readonly nativeRequestId: string;
  readonly options: ReadonlyArray<PermissionOption>;
  readonly resolve: (decision: AntigravityApprovalDecision) => void;
  readonly expire: (reason: string) => void;
}

interface ActiveAntigravityTurn {
  readonly runId: string;
  readonly threadId: string;
  readonly cwd: string;
  readonly permissionMode: AntigravityPermissionMode;
  readonly knownSecrets?: ReadonlyArray<string>;
  readonly abortController: AbortController;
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
  turnStartWatcher?: AntigravityTurnOutcomeWatcher;
  autoApproveRemaining: boolean;
  recoveredFromLostSession: boolean;
  previousNativeThreadId?: string;
  pendingPrompts: number;
  completedStopReason?: string;
  activeReasoning?: ActiveReasoningState;
  textStream?: StreamRedactorState;
  reasoningStream?: StreamRedactorState;
  readonly toolCalls: Map<string, TrackedAntigravityToolCall>;
  readonly promptPromises: Set<Promise<void>>;
}

function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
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

export function parseSemver(version: string | undefined): readonly [number, number, number] | undefined {
  if (!version) return undefined;
  const match = /(\d+)\.(\d+)\.(\d+)/.exec(version);
  if (!match) return undefined;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

export function compareSemver(
  left: readonly [number, number, number],
  right: readonly [number, number, number],
): number {
  for (let i = 0; i < 3; i += 1) {
    const diff = (left[i] ?? 0) - (right[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

export function isSupportedAntigravityVersion(version: string | undefined): boolean {
  const parsed = parseSemver(version);
  if (!parsed) return false;
  return compareSemver(parsed, MIN_ANTIGRAVITY_VERSION) >= 0;
}

export function antigravityAppendsSystemPrompt(initializeResult: InitializeResponse): boolean {
  const meta = initializeResult.agentCapabilities?._meta;
  const extension = isRecord(meta) ? meta.antigravity : undefined;
  return (
    isRecord(extension) &&
    isRecord(extension.systemPrompt) &&
    extension.systemPrompt.append === true
  );
}

export function buildAntigravitySessionMeta(
  initializeResult: InitializeResponse,
  opts?: {
    readonly systemPromptAppend?: string;
    readonly eagerMcpServers?: ReadonlyArray<string>;
  },
): Record<string, unknown> | undefined {
  const version = parseSemver(initializeResult.agentInfo?.version);
  const antigravity: Record<string, unknown> = {};
  if (
    opts?.systemPromptAppend !== undefined &&
    opts.systemPromptAppend.length > 0 &&
    antigravityAppendsSystemPrompt(initializeResult)
  ) {
    antigravity.systemPrompt = { append: opts.systemPromptAppend };
  }
  const eagerMcpServers = (opts?.eagerMcpServers ?? []).filter((name) => name.length > 0);
  if (
    eagerMcpServers.length > 0 &&
    version !== undefined &&
    compareSemver(version, EAGER_MCP_SERVERS_RELEASE) >= 0
  ) {
    antigravity.eagerMcpServers = [...eagerMcpServers];
  }
  return Object.keys(antigravity).length > 0 ? { antigravity } : undefined;
}

/** Ported from T3 Code `antigravityPermissionMode`. */
export function mapAntigravityPermissionMode(runtimeMode: AgentRuntimeMode): AntigravityPermissionMode {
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

export function selectAntigravityPermissionOutcome(
  options: ReadonlyArray<PermissionOption>,
  decision: AntigravityApprovalDecision,
): RequestPermissionOutcome {
  if (decision === "cancel") {
    return { outcome: "cancelled" };
  }
  const preferredKinds: ReadonlyArray<PermissionOption["kind"]> =
    decision === "accept"
      ? ["allow_once", "allow_always"]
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

function extractApprovalDecision(params: RespondRequestParams): AntigravityApprovalDecision {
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

function getJsonRpcErrorCode(err: unknown): number | undefined {
  if (err instanceof RequestError) {
    return err.code;
  }
  if (isRecord(err) && typeof err.code === "number") {
    return err.code;
  }
  return undefined;
}

function isEnoentError(err: unknown): boolean {
  return isRecord(err) && err.code === "ENOENT";
}

function isUnauthenticatedAcpError(err: unknown): boolean {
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

function isSessionNotFoundAcpError(err: unknown): boolean {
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

function flattenSelectOptions(
  options: ReadonlyArray<SessionConfigSelectOption | SessionConfigSelectGroup>,
): SessionConfigSelectOption[] {
  const out: SessionConfigSelectOption[] = [];
  for (const entry of options) {
    if ("options" in entry && Array.isArray(entry.options)) {
      for (const nested of entry.options) {
        out.push(nested);
      }
    } else if ("value" in entry && typeof entry.value === "string") {
      out.push(entry);
    }
  }
  return out;
}

export function parseAntigravitySessionConfig(
  response: NewSessionResponse | LoadSessionResponse | { readonly configOptions?: ReadonlyArray<SessionConfigOption> },
): ParsedSessionConfig {
  const hasConfigOptions =
    Array.isArray(response.configOptions) && response.configOptions.length > 0;
  const configOptions: ReadonlyArray<SessionConfigOption> = Array.isArray(response.configOptions)
    ? response.configOptions
    : [];

  const selectOptions = configOptions.filter(
    (opt): opt is Extract<SessionConfigOption, { type: "select" }> =>
      opt.type === "select" && Array.isArray(opt.options),
  );

  const thoughtOpt = selectOptions.find(
    (opt) =>
      opt.category === "thought_level" ||
      opt.id === "thought_level" ||
      opt.id === "reasoning_effort",
  );
  const supportedEfforts = thoughtOpt
    ? flattenSelectOptions(thoughtOpt.options)
        .map((o) => o.value.trim())
        .filter((v) => v.length > 0)
    : [];
  const currentThoughtLevel = thoughtOpt?.currentValue || undefined;

  const modelOpt =
    selectOptions.find((opt) => opt.category === "model") ??
    selectOptions.find((opt) => opt.id === "model" || opt.id.toLowerCase().includes("model"));

  const models: AgentProviderModel[] = [];
  const seen = new Set<string>();

  if (modelOpt) {
    for (const opt of flattenSelectOptions(modelOpt.options)) {
      const id = opt.value.trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      models.push({
        id,
        display_name: opt.name?.trim() || id,
        supports_reasoning: true,
        ...(supportedEfforts.length > 0 ? { supported_efforts: [...supportedEfforts] } : {}),
        ...(currentThoughtLevel ? { default_effort: currentThoughtLevel } : {}),
        ...(modelOpt.currentValue === id ? { is_default: true } : {}),
      });
    }
  }

  // Fallback for legacy ACP servers exposing `models.availableModels`.
  const rawModels = (response as Record<string, unknown>).models;
  if (models.length === 0 && isRecord(rawModels)) {
    const legacyModels = rawModels;
    const currentModelId = asString(legacyModels.currentModelId);
    const available = Array.isArray(legacyModels.availableModels)
      ? legacyModels.availableModels
      : [];
    for (const entry of available) {
      if (!isRecord(entry)) continue;
      const id = asString(entry.modelId) ?? asString(entry.id);
      if (!id || seen.has(id)) continue;
      seen.add(id);
      models.push({
        id,
        display_name: asString(entry.name) ?? id,
        supports_reasoning: true,
        ...(currentModelId === id ? { is_default: true } : {}),
      });
    }
  }

  return {
    hasConfigOptions,
    models,
    ...(modelOpt ? { modelConfigId: modelOpt.id, currentModel: modelOpt.currentValue } : {}),
    ...(thoughtOpt
      ? { thoughtLevelConfigId: thoughtOpt.id, currentThoughtLevel: thoughtOpt.currentValue }
      : {}),
    supportedEfforts,
  };
}

async function buildAntigravityPromptBlocks(
  text: string,
  attachments: ReadonlyArray<TurnAttachment> | undefined,
  promptCapabilities: PromptCapabilities | undefined,
): Promise<ContentBlock[]> {
  const blocks: ContentBlock[] = [{ type: "text", text }];
  if (!attachments || attachments.length === 0 || !promptCapabilities) {
    return blocks;
  }

  let totalBytes = 0;

  for (const attachment of attachments) {
    const localPath = attachment.path?.trim();
    if (!localPath) {
      continue;
    }

    const declaredImage = resolveImageMimeType(attachment, ANTIGRAVITY_IMAGE_MIME_TYPES);
    if (declaredImage !== null) {
      if (promptCapabilities.image !== true) {
        continue;
      }
      const maxBytes = Math.min(
        MAX_NATIVE_IMAGE_BYTES,
        MAX_ANTIGRAVITY_TOTAL_ATTACHMENT_BYTES - totalBytes,
      );
      const bytes = await readBoundedFileBytes(localPath, maxBytes);
      if (!bytes) {
        continue;
      }
      const sniffed = sniffImageMimeTypeFromBytes(bytes);
      if (!sniffed || !ANTIGRAVITY_IMAGE_MIME_TYPES.has(sniffed)) {
        continue;
      }
      totalBytes += bytes.length;
      blocks.push({
        type: "image",
        data: bytes.toString("base64"),
        mimeType: sniffed,
      });
      continue;
    }

    const declaredAudio = resolveAudioMimeType(attachment, ANTIGRAVITY_AUDIO_MIME_TYPES);
    if (declaredAudio !== null) {
      if (promptCapabilities.audio !== true) {
        continue;
      }
      const ext = attachmentExtension(attachment);
      if (CODEX_AUDIO_EXTENSIONS.has(ext)) {
        const validSize = await validateCodexAudioFile(localPath, ext);
        if (validSize <= 0) {
          continue;
        }
      }
      const maxBytes = Math.min(
        MAX_NATIVE_AUDIO_BYTES,
        MAX_ANTIGRAVITY_TOTAL_ATTACHMENT_BYTES - totalBytes,
      );
      const bytes = await readBoundedFileBytes(localPath, maxBytes);
      if (!bytes) {
        continue;
      }
      totalBytes += bytes.length;
      blocks.push({
        type: "audio",
        data: bytes.toString("base64"),
        mimeType: declaredAudio,
      });
      continue;
    }

    if (
      normalizeMimeType(attachment.mime_type) === "application/pdf" &&
      promptCapabilities.embeddedContext === true
    ) {
      try {
        const stat = await fs.stat(localPath);
        if (
          !stat.isFile() ||
          stat.size <= 0 ||
          totalBytes + stat.size > MAX_ANTIGRAVITY_TOTAL_ATTACHMENT_BYTES
        ) {
          continue;
        }
        totalBytes += stat.size;
        blocks.push({
          type: "resource_link",
          uri: pathToFileURL(localPath).href,
          name: attachment.name?.trim() || path.basename(localPath),
          mimeType: "application/pdf",
          size: stat.size,
        });
      } catch {
        continue;
      }
    }
  }

  return blocks;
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
  const cleaned = promptExcerpt.replace(/\s+/g, " ").trim();
  if (!cleaned) {
    return "New conversation";
  }
  return cleaned.slice(0, 60);
}

export class AntigravityDriver implements HarnessDriver {
  readonly driverKind = "antigravity" as const;
  readonly capabilities: DriverCapabilities = ANTIGRAVITY_DRIVER_CAPABILITIES;

  private readonly installer?: ManagedCliInstaller;
  private readonly binaryPath?: string;
  private readonly stateDir: string;
  private readonly geminiHome: string;
  private readonly workspaceRoot: string;
  private readonly processLedger: ProcessLedger;
  private readonly clientVersion?: string;
  private readonly baseEnv?: NodeJS.ProcessEnv;
  private readonly extraAllowedEnv?: ReadonlyArray<string>;
  private readonly interruptGraceMs: number;
  private readonly unrequestedCancelGraceMs: number;
  private readonly probeTimeoutMs: number;
  private readonly titleTimeoutMs: number;
  private readonly log?: AntigravityLogFn;

  private listener: DriverEventListener | undefined;
  private lastResolvedExecutable: string | undefined;
  private shuttingDown = false;
  private readonly shutdownAbort = new AbortController();
  private authExclusivePromise: Promise<void> | undefined;
  private readonly authQueuedTurns = new Map<
    string,
    { interrupted: boolean; reason?: string; abortController: AbortController }
  >();
  private readonly activeTurnsByRunId = new Map<string, ActiveAntigravityTurn>();
  private readonly pendingRequests = new Map<string, PendingAntigravityRequest>();
  private readonly auxiliaryHandles = new Set<AcpConnectionHandle>();
  private readonly inflightOpens = new Set<Promise<unknown>>();
  private readonly pendingClosePromises = new Set<Promise<void>>();
  private readonly brokenNativeSessionIds = new Set<string>();
  private readonly modelEffortCache = new Map<string, CachedModelEffortConfig | null>();
  private cachedModels: AgentProviderModel[] = [];

  constructor(options: AntigravityDriverOptions) {
    this.installer = options.installer;
    this.binaryPath = options.binaryPath?.trim() || undefined;
    this.stateDir = path.resolve(options.stateDir);
    this.geminiHome = resolveAntigravityHome(this.stateDir);
    this.workspaceRoot = path.resolve(options.workspaceRoot);
    this.processLedger = options.processLedger;
    this.clientVersion = options.clientVersion;
    this.baseEnv = options.baseEnv;
    this.extraAllowedEnv = options.extraAllowedEnv;
    this.interruptGraceMs = Math.max(100, options.interruptGraceMs ?? DEFAULT_INTERRUPT_GRACE_MS);
    this.unrequestedCancelGraceMs = Math.max(
      20,
      options.unrequestedCancelGraceMs ?? DEFAULT_UNREQUESTED_CANCEL_GRACE_MS,
    );
    this.probeTimeoutMs = Math.max(50, options.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS);
    this.titleTimeoutMs = Math.max(50, options.titleTimeoutMs ?? DEFAULT_TITLE_TIMEOUT_MS);
    this.log = options.log;
  }

  getCachedModels(): ReadonlyArray<AgentProviderModel> {
    return this.cachedModels.map((model) => ({
      ...model,
      ...(model.supported_efforts ? { supported_efforts: [...model.supported_efforts] } : {}),
    }));
  }

  getCachedModelEfforts(modelId: string): CachedModelEffortConfig | null | undefined {
    const cached = this.modelEffortCache.get(modelId);
    if (!cached) return cached;
    return {
      supportedEfforts: [...cached.supportedEfforts],
      ...(cached.defaultEffort ? { defaultEffort: cached.defaultEffort } : {}),
    };
  }

  setEventListener(listener: DriverEventListener): void {
    this.listener = listener;
  }

  async ensureSession(): Promise<void> {
    await fs.mkdir(this.workspaceRoot, { recursive: true });
    await fs.mkdir(this.geminiHome, { recursive: true });
  }

  hasActiveTurns(): boolean {
    return this.activeTurnsByRunId.size > 0 || this.pendingRequests.size > 0;
  }

  async hasPendingBackgroundWork(): Promise<boolean> {
    // Antigravity spawns a fresh `agy acp` process per turn and closes it in finalizeTurn().
    return false;
  }

  async releaseIdleSession(): Promise<boolean> {
    if (
      this.hasActiveTurns() ||
      this.authExclusivePromise !== undefined ||
      this.authQueuedTurns.size > 0 ||
      this.inflightOpens.size > 0
    ) {
      return false;
    }
    if (this.pendingClosePromises.size > 0) {
      await Promise.allSettled([...this.pendingClosePromises]);
    }
    return true;
  }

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
      if (released) return;
      released = true;
      if (this.authExclusivePromise === gate) {
        this.authExclusivePromise = undefined;
      }
      resolveGate();
    };
  }

  async prepareForUpdate(): Promise<void> {
    if (this.hasActiveTurns()) {
      return;
    }
    // Await any tracked turn teardown closes before replacing the CLI binary.
    while (this.pendingClosePromises.size > 0) {
      await Promise.allSettled([...this.pendingClosePromises]);
    }
    if (this.hasActiveTurns()) {
      return;
    }
    // Connections are per-turn/probe; clear cached executable so the next spawn resolves the new symlink.
    this.lastResolvedExecutable = undefined;
  }

  async refreshAfterAuthChange(): Promise<void> {
    // Connections are scoped per probe/turn, so the next spawn picks up updated auth automatically.
  }

  getAuthRuntimeConfig(): DriverAuthRuntimeConfig {
    const { auth } = this.readManagedAuthWithRedaction();
    return {
      driverKind: "antigravity",
      binaryPath: this.resolveExecutableSync(),
      childEnv: this.buildChildEnv(auth),
      workspaceRoot: this.workspaceRoot,
      geminiHome: this.geminiHome,
    };
  }

  async probe(): Promise<ProviderSnapshot> {
    const now = Date.now();
    const { auth, knownSecrets } = this.readManagedAuthWithRedaction();

    if (this.shuttingDown) {
      return {
        driverKind: "antigravity",
        instanceKey: "default",
        displayName: "Antigravity",
        enabled: true,
        status: "unavailable",
        authStatus: "unknown",
        capabilities: this.buildProbeCapabilities(auth, "unknown"),
        models: [],
        updatedAt: now,
      };
    }

    let executable: string | undefined;
    if (this.binaryPath) {
      executable = this.binaryPath;
    } else if (this.installer) {
      const installStatus = this.installer.status();
      if (installStatus.phase === "installing") {
        return {
          driverKind: "antigravity",
          instanceKey: "default",
          displayName: "Antigravity",
          enabled: true,
          status: "installing",
          authStatus: "unknown",
          capabilities: this.buildProbeCapabilities(auth, "unknown"),
          models: [],
          updatedAt: now,
        };
      }
      const installedExe = await this.installer.currentExecutable();
      if (installedExe) {
        this.lastResolvedExecutable = installedExe;
        executable = installedExe;
      } else if (installStatus.phase === "failed") {
        const errorMsg = redactSecrets(
          installStatus.error ?? "Antigravity CLI installation failed",
          knownSecrets,
        );
        this.log?.("warn", "Antigravity CLI installation failed", { error: errorMsg });
        return {
          driverKind: "antigravity",
          instanceKey: "default",
          displayName: "Antigravity",
          enabled: true,
          status: "error",
          error: errorMsg,
          authStatus: "unknown",
          capabilities: this.buildProbeCapabilities(auth, "unknown"),
          models: [],
          updatedAt: now,
        };
      }
    }

    if (!executable || this.shuttingDown) {
      return {
        driverKind: "antigravity",
        instanceKey: "default",
        displayName: "Antigravity",
        enabled: true,
        status: "unavailable",
        authStatus: "unknown",
        capabilities: this.buildProbeCapabilities(auth, "unknown"),
        models: [],
        updatedAt: now,
      };
    }

    await this.ensureSession().catch(() => {});
    const childEnv = this.buildChildEnv(auth);
    const probeAbort = new AbortController();
    const probeTimer = setTimeout(() => {
      probeAbort.abort(new Error("Antigravity probe timed out"));
    }, this.probeTimeoutMs);
    const combinedSignal = AbortSignal.any([this.shutdownAbort.signal, probeAbort.signal]);

    let handle: AcpConnectionHandle | undefined;
    try {
      handle = await this.openTrackedConnection({
        executable,
        geminiHome: this.geminiHome,
        cwd: this.workspaceRoot,
        env: childEnv,
        client: new ClientApp(),
        processLedger: this.processLedger,
        signal: combinedSignal,
        ...(this.clientVersion ? { clientVersion: this.clientVersion } : {}),
        onStderr: (line) => {
          this.log?.("debug", "agy probe stderr", { line: redactSecrets(line, knownSecrets) });
        },
      });
      if (this.shuttingDown) {
        return {
          driverKind: "antigravity",
          instanceKey: "default",
          displayName: "Antigravity",
          enabled: true,
          status: "unavailable",
          authStatus: "unknown",
          capabilities: this.buildProbeCapabilities(auth, "unknown"),
          models: [],
          updatedAt: Date.now(),
        };
      }
      this.auxiliaryHandles.add(handle);

      const version = handle.initialize.agentInfo?.version;
      if (!isSupportedAntigravityVersion(version)) {
        this.log?.("warn", MIN_ANTIGRAVITY_VERSION_ERROR, { version: version ?? "unknown" });
        return {
          driverKind: "antigravity",
          instanceKey: "default",
          displayName: "Antigravity",
          enabled: true,
          status: "error",
          ...(version ? { version } : {}),
          error: MIN_ANTIGRAVITY_VERSION_ERROR,
          authStatus: "unknown",
          capabilities: this.buildProbeCapabilities(auth, "unknown"),
          models: [],
          updatedAt: Date.now(),
        };
      }

      try {
        const sessionRes = await raceWithAbort(
          handle.connection.agent.request("session/new", {
            cwd: this.workspaceRoot,
            mcpServers: [],
          }),
          combinedSignal,
        );
        const parsed = parseAntigravitySessionConfig(sessionRes);
        this.recordModelEffortObservation(parsed.currentModel, parsed, {
          authoritativeDefault: true,
        });

        // Thinking levels differ per model and are reported only for the selected one;
        // probe other models even when the default model exposes no thought_level option.
        const otherModels = parsed.models.filter((m) => m.id !== parsed.currentModel);
        if (parsed.modelConfigId && otherModels.length > 0 && !combinedSignal.aborted) {
          let switched = false;
          for (const other of otherModels) {
            if (combinedSignal.aborted) break;
            try {
              const switchRes = await raceWithAbort(
                handle.connection.agent.request("session/set_config_option", {
                  sessionId: sessionRes.sessionId,
                  configId: parsed.modelConfigId,
                  value: other.id,
                }),
                combinedSignal,
              );
              switched = true;
              const switchedParsed = parseAntigravitySessionConfig(switchRes);
              this.recordModelEffortObservation(
                switchedParsed.currentModel ?? other.id,
                switchedParsed,
                { authoritativeDefault: true },
              );
            } catch {
              if (combinedSignal.aborted) break;
            }
          }
          if (switched && parsed.currentModel && !combinedSignal.aborted) {
            await raceWithAbort(
              handle.connection.agent.request("session/set_config_option", {
                sessionId: sessionRes.sessionId,
                configId: parsed.modelConfigId,
                value: parsed.currentModel,
              }),
              combinedSignal,
            ).catch(() => {});
          }
        }

        const models = this.applyModelEffortCache(
          parsed.models,
          parsed.supportedEfforts,
          parsed.currentThoughtLevel,
        );
        this.cachedModels = models;

        return {
          driverKind: "antigravity",
          instanceKey: "default",
          displayName: "Antigravity",
          enabled: true,
          status: "ready",
          ...(version ? { version } : {}),
          authStatus: "authenticated",
          capabilities: this.buildProbeCapabilities(auth, "authenticated"),
          models,
          updatedAt: Date.now(),
        };
      } catch (err) {
        if (isUnauthenticatedAcpError(err)) {
          return {
            driverKind: "antigravity",
            instanceKey: "default",
            displayName: "Antigravity",
            enabled: true,
            status: "ready",
            ...(version ? { version } : {}),
            authStatus: "unauthenticated",
            capabilities: this.buildProbeCapabilities(auth, "unauthenticated"),
            models: [],
            updatedAt: Date.now(),
          };
        }
        const errorMsg = redactSecrets(
          err instanceof Error ? err.message : String(err),
          knownSecrets,
        );
        this.log?.("warn", "Antigravity session/new failed during probe", { error: errorMsg });
        return {
          driverKind: "antigravity",
          instanceKey: "default",
          displayName: "Antigravity",
          enabled: true,
          status: "error",
          ...(version ? { version } : {}),
          error: errorMsg,
          authStatus: probeAbort.signal.aborted ? "unknown" : "error",
          capabilities: this.buildProbeCapabilities(
            auth,
            probeAbort.signal.aborted ? "unknown" : "error",
          ),
          models: [],
          updatedAt: Date.now(),
        };
      }
    } catch (err) {
      if (isEnoentError(err)) {
        return {
          driverKind: "antigravity",
          instanceKey: "default",
          displayName: "Antigravity",
          enabled: true,
          status: "unavailable",
          authStatus: "unknown",
          capabilities: this.buildProbeCapabilities(auth, "unknown"),
          models: [],
          updatedAt: Date.now(),
        };
      }
      const errorMsg = redactSecrets(
        err instanceof Error ? err.message : String(err),
        knownSecrets,
      );
      this.log?.("warn", "Antigravity ACP connection failed during probe", { error: errorMsg });
      return {
        driverKind: "antigravity",
        instanceKey: "default",
        displayName: "Antigravity",
        enabled: true,
        status: "error",
        error: errorMsg,
        authStatus: "unknown",
        capabilities: this.buildProbeCapabilities(auth, "unknown"),
        models: [],
        updatedAt: Date.now(),
      };
    } finally {
      clearTimeout(probeTimer);
      if (handle) {
        this.auxiliaryHandles.delete(handle);
        await this.trackClose(handle);
      }
    }
  }

  async startTurn(
    params: StartTurnParams,
  ): Promise<{ readonly nativeThreadId?: string; readonly nativeTurnId?: string }> {
    if (this.shuttingDown) {
      throw new Error("Antigravity driver is shutting down");
    }

    if (this.authExclusivePromise) {
      const queued = {
        interrupted: false as boolean,
        reason: undefined as string | undefined,
        abortController: new AbortController(),
      };
      this.authQueuedTurns.set(params.runId, queued);
      const waitSignal = AbortSignal.any([this.shutdownAbort.signal, queued.abortController.signal]);
      try {
        while (this.authExclusivePromise !== undefined && !this.shuttingDown && !queued.interrupted) {
          await raceWithAbort(this.authExclusivePromise, waitSignal).catch(() => {});
        }
      } finally {
        this.authQueuedTurns.delete(params.runId);
      }
      if (this.shuttingDown) {
        throw new Error("Antigravity driver is shutting down");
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

    const { auth, knownSecrets: authSecrets } = this.readManagedAuthWithRedaction();
    let knownSecrets = authSecrets;
    if (params.mcp?.bearerToken) {
      registerKnownSecret(params.mcp.bearerToken);
      knownSecrets = [...(authSecrets ?? []), params.mcp.bearerToken];
    }

    const ctx: ActiveAntigravityTurn = {
      runId: params.runId,
      threadId: params.threadId,
      cwd: params.cwd,
      permissionMode: mapAntigravityPermissionMode(params.runtimeMode),
      ...(knownSecrets ? { knownSecrets } : {}),
      abortController: new AbortController(),
      ...(params.nativeThreadId ? { nativeThreadId: params.nativeThreadId } : {}),
      acceptingUpdates: false,
      startedEmitted: false,
      settled: false,
      interruptRequested: false,
      awaitingUnrequestedCancelExit: false,
      autoApproveRemaining: false,
      recoveredFromLostSession: false,
      pendingPrompts: 0,
      toolCalls: new Map(),
      promptPromises: new Set(),
    };
    this.activeTurnsByRunId.set(params.runId, ctx);

    try {
      await this.ensureSession();
      const executable = await this.resolveExecutable();
      if (!executable) {
        const status = this.installer?.status();
        if (status?.phase === "installing") {
          throw new Error("Antigravity CLI is currently installing; retry shortly");
        }
        if (status?.phase === "failed" && status.error) {
          throw new Error(
            `Antigravity CLI install failed: ${redactSecrets(status.error, knownSecrets)}`,
          );
        }
        throw new Error("Antigravity CLI binary is not available");
      }

      if (this.shuttingDown || ctx.settled || ctx.interruptRequested) {
        this.finalizeTurn(ctx, {
          kind: "run.interrupted",
          thread_id: ctx.threadId,
          run_id: ctx.runId,
          ...(ctx.nativeThreadId ? { native_thread_id: ctx.nativeThreadId } : {}),
          data: {
            ...(ctx.interruptReason
              ? { reason: ctx.interruptReason }
              : this.shuttingDown
                ? { reason: "driver_shutdown" }
                : {}),
          },
        });
        return { ...(ctx.nativeThreadId ? { nativeThreadId: ctx.nativeThreadId } : {}) };
      }

      const childEnv = this.buildChildEnv(auth);

      const client = new ClientApp()
        .onNotification("session/update", ({ params: notif }) => {
          if (!ctx.acceptingUpdates || ctx.settled || !ctx.nativeThreadId) {
            return;
          }
          if (notif.sessionId && notif.sessionId !== ctx.nativeThreadId) {
            return;
          }
          const mapperCtx: AntigravityEventMapperContext = {
            threadId: ctx.threadId,
            runId: ctx.runId,
            nativeThreadId: ctx.nativeThreadId,
            toolCalls: ctx.toolCalls,
            ...(ctx.knownSecrets ? { knownSecrets: ctx.knownSecrets } : {}),
            ...(ctx.activeReasoning ? { activeReasoning: ctx.activeReasoning } : {}),
            ...(ctx.textStream ? { textStream: ctx.textStream } : {}),
            ...(ctx.reasoningStream ? { reasoningStream: ctx.reasoningStream } : {}),
          };
          const mapped = mapSessionUpdate(notif.update, mapperCtx);
          ctx.activeReasoning = mapperCtx.activeReasoning;
          ctx.textStream = mapperCtx.textStream;
          ctx.reasoningStream = mapperCtx.reasoningStream;
          for (const ev of mapped) {
            this.emit(ev);
          }
        })
        .onRequest("session/request_permission", ({ params: req }) =>
          this.handlePermissionRequest(ctx, req),
        );

      const turnSetupSignal = AbortSignal.any([this.shutdownAbort.signal, ctx.abortController.signal]);

      const handle = await this.openTrackedConnection({
        executable,
        geminiHome: this.geminiHome,
        cwd: params.cwd,
        env: childEnv,
        client,
        processLedger: this.processLedger,
        signal: turnSetupSignal,
        ...(this.clientVersion ? { clientVersion: this.clientVersion } : {}),
        onStderr: (line) => {
          this.log?.("debug", "agy turn stderr", {
            runId: ctx.runId,
            line: redactSecrets(line, knownSecrets),
          });
        },
      });
      if (this.shuttingDown || ctx.settled || ctx.interruptRequested) {
        await this.trackClose(handle);
        this.finalizeTurn(ctx, {
          kind: "run.interrupted",
          thread_id: ctx.threadId,
          run_id: ctx.runId,
          ...(ctx.nativeThreadId ? { native_thread_id: ctx.nativeThreadId } : {}),
          data: {
            ...(ctx.interruptReason
              ? { reason: ctx.interruptReason }
              : this.shuttingDown
                ? { reason: "driver_shutdown" }
                : {}),
          },
        });
        return { ...(ctx.nativeThreadId ? { nativeThreadId: ctx.nativeThreadId } : {}) };
      }
      ctx.handle = handle;

      const version = handle.initialize.agentInfo?.version;
      if (!isSupportedAntigravityVersion(version)) {
        throw new Error(MIN_ANTIGRAVITY_VERSION_ERROR);
      }

      let sessionId: string | undefined;
      let sessionConfig: ParsedSessionConfig | undefined;
      let createdFreshSession = false;

      let mcpServers: McpServer[] = [];
      if (params.mcp) {
        // agy 1.5.22+ accepts HTTP MCP servers even when mcpCapabilities.http is omitted;
        // only skip when the agent explicitly advertises http: false.
        if (handle.initialize.agentCapabilities?.mcpCapabilities?.http !== false) {
          mcpServers = [
            {
              type: "http",
              name: params.mcp.serverName,
              url: params.mcp.url,
              headers: [{ name: "Authorization", value: `Bearer ${params.mcp.bearerToken}` }],
            },
          ];
        } else {
          this.log?.(
            "warn",
            "Antigravity ACP agent explicitly disabled HTTP MCP transport; skipping per-turn Bettermost MCP server",
            { runId: ctx.runId, serverName: params.mcp.serverName },
          );
        }
      }

      const sessionMeta = buildAntigravitySessionMeta(handle.initialize, {
        ...(mcpServers.length > 0 && params.mcp
          ? {
              systemPromptAppend: BETTERMOST_COWORK_INSTRUCTIONS,
              eagerMcpServers: [params.mcp.serverName],
            }
          : {}),
      });

      if (params.nativeThreadId && this.brokenNativeSessionIds.has(params.nativeThreadId)) {
        this.brokenNativeSessionIds.delete(params.nativeThreadId);
        ctx.recoveredFromLostSession = true;
        ctx.previousNativeThreadId = params.nativeThreadId;
        this.log?.(
          "info",
          "Antigravity native session was previously marked broken; starting fresh session",
          {
            threadId: params.threadId,
            nativeThreadId: params.nativeThreadId,
          },
        );
      } else if (params.nativeThreadId) {
        try {
          const loadRes = await raceWithAbort(
            handle.connection.agent.request("session/load", {
              sessionId: params.nativeThreadId,
              cwd: params.cwd,
              mcpServers,
              ...(sessionMeta ? { _meta: sessionMeta } : {}),
            }),
            turnSetupSignal,
          );
          sessionId = params.nativeThreadId;
          sessionConfig = parseAntigravitySessionConfig(loadRes);
        } catch (err) {
          if (turnSetupSignal.aborted || !isSessionNotFoundAcpError(err)) {
            throw err;
          }
          ctx.recoveredFromLostSession = true;
          ctx.previousNativeThreadId = params.nativeThreadId;
          this.log?.("info", "Antigravity session/load not found; starting fresh session", {
            threadId: params.threadId,
            nativeThreadId: params.nativeThreadId,
          });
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
        sessionConfig = parseAntigravitySessionConfig(newRes);
        createdFreshSession = true;
      }

      if (sessionConfig) {
        this.recordModelEffortObservation(sessionConfig.currentModel, sessionConfig, {
          authoritativeDefault: createdFreshSession,
        });
      }

      ctx.nativeThreadId = sessionId;

      if (this.shuttingDown || ctx.settled || ctx.interruptRequested) {
        this.finalizeTurn(ctx, {
          kind: "run.interrupted",
          thread_id: ctx.threadId,
          run_id: ctx.runId,
          native_thread_id: sessionId,
          data: {
            ...(ctx.interruptReason
              ? { reason: ctx.interruptReason }
              : this.shuttingDown
                ? { reason: "driver_shutdown" }
                : {}),
          },
        });
        return { nativeThreadId: sessionId };
      }

      if (
        params.model &&
        sessionConfig?.modelConfigId &&
        sessionConfig.currentModel !== params.model
      ) {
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
            sessionConfig = parseAntigravitySessionConfig(modelRes);
            this.recordModelEffortObservation(
              sessionConfig.currentModel ?? params.model,
              sessionConfig,
              { authoritativeDefault: false },
            );
          }
        } catch (err) {
          if (turnSetupSignal.aborted) {
            throw err;
          }
          this.log?.("warn", "Antigravity session/set_config_option(model) failed", {
            runId: ctx.runId,
            model: params.model,
            error: redactSecrets(err instanceof Error ? err.message : String(err), knownSecrets),
          });
        }
      }

      if (
        !this.shuttingDown &&
        !ctx.settled &&
        !ctx.interruptRequested &&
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
          this.log?.("warn", "Antigravity session/set_config_option(thought_level) failed", {
            runId: ctx.runId,
            reasoningEffort: params.reasoningEffort,
            error: redactSecrets(err instanceof Error ? err.message : String(err), knownSecrets),
          });
        }
      }

      const outcomeWatcher = await watchAntigravityTurnOutcome(this.geminiHome, sessionId).catch(
        () => undefined,
      );
      ctx.turnStartWatcher = outcomeWatcher;

      if (this.shuttingDown || ctx.settled || ctx.interruptRequested) {
        this.finalizeTurn(ctx, {
          kind: "run.interrupted",
          thread_id: ctx.threadId,
          run_id: ctx.runId,
          native_thread_id: sessionId,
          data: {
            ...(ctx.interruptReason
              ? { reason: ctx.interruptReason }
              : this.shuttingDown
                ? { reason: "driver_shutdown" }
                : {}),
          },
        });
        return { nativeThreadId: sessionId };
      }

      this.emitRunStarted(ctx);
      ctx.acceptingUpdates = true;

      const effectivePrompt =
        createdFreshSession && params.handoff
          ? formatHandoffPromptPrefix(params.handoff, params.prompt)
          : params.prompt;

      const promptPayload =
        params.attachments && params.attachments.length > 0
          ? await buildAntigravityPromptBlocks(
              effectivePrompt,
              params.attachments,
              handle.initialize.agentCapabilities?.promptCapabilities,
            )
          : effectivePrompt;

      this.dispatchPrompt(ctx, promptPayload, false, outcomeWatcher);
      return { nativeThreadId: sessionId };
    } catch (err) {
      if (ctx.interruptRequested && !this.shuttingDown) {
        this.finalizeTurn(ctx, {
          kind: "run.interrupted",
          thread_id: ctx.threadId,
          run_id: ctx.runId,
          ...(ctx.nativeThreadId ? { native_thread_id: ctx.nativeThreadId } : {}),
          data: {
            ...(ctx.interruptReason ? { reason: ctx.interruptReason } : {}),
          },
        });
        if (ctx.closePromise) {
          await ctx.closePromise;
        }
        return { ...(ctx.nativeThreadId ? { nativeThreadId: ctx.nativeThreadId } : {}) };
      }
      if (ctx.interruptTimer) {
        clearTimeout(ctx.interruptTimer);
        ctx.interruptTimer = undefined;
      }
      this.expirePendingRequestsForRun(ctx.runId, "turn_failed");
      this.activeTurnsByRunId.delete(ctx.runId);
      ctx.settled = true;
      if (ctx.handle) {
        await this.trackClose(ctx.handle);
      }
      throw err;
    }
  }

  async steerTurn(params: SteerTurnParams): Promise<void> {
    const ctx = this.activeTurnsByRunId.get(params.runId);
    if (!ctx || ctx.settled || !ctx.handle || !ctx.nativeThreadId) {
      throw new Error(
        `Antigravity turn for run "${params.runId}" is not active or cannot accept input`,
      );
    }
    if (ctx.awaitingUnrequestedCancelExit) {
      ctx.awaitingUnrequestedCancelExit = false;
      if (ctx.unrequestedCancelTimer) {
        clearTimeout(ctx.unrequestedCancelTimer);
        ctx.unrequestedCancelTimer = undefined;
      }
    }
    const outcomeWatcher = await watchAntigravityTurnOutcome(
      this.geminiHome,
      ctx.nativeThreadId,
      ctx.turnStartWatcher,
    ).catch(() => undefined);
    if (ctx.settled || !ctx.handle || !ctx.nativeThreadId) {
      return;
    }
    this.dispatchPrompt(ctx, params.message, true, outcomeWatcher);
  }

  async interruptTurn(params: InterruptTurnParams): Promise<void> {
    const queued = this.authQueuedTurns.get(params.runId);
    if (queued) {
      queued.interrupted = true;
      queued.reason = params.reason ?? "user_interrupted";
      queued.abortController.abort(new Error(queued.reason));
      return;
    }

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
      try {
        await ctx.handle.connection.agent.notify("session/cancel", {
          sessionId: ctx.nativeThreadId,
        });
      } catch (err) {
        this.log?.("debug", "Antigravity session/cancel notify failed", {
          runId: ctx.runId,
          error: redactSecrets(err instanceof Error ? err.message : String(err)),
        });
      }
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
        `No pending Antigravity request "${params.nativeRequestId}" for run "${params.runId}"`,
      );
    }
    if (pending.threadId !== params.threadId) {
      throw new Error(
        `Thread mismatch for Antigravity request "${params.nativeRequestId}": expected "${pending.threadId}", got "${params.threadId}"`,
      );
    }
    if (params.status !== "approved" && params.status !== "rejected") {
      throw new Error(
        `Invalid resolution status "${params.status}" for Antigravity approval request "${params.nativeRequestId}"`,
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
      // Idle Antigravity threads already closed their per-turn ACP process in finalizeTurn().
      if (this.pendingClosePromises.size > 0 && !this.hasActiveTurns()) {
        await Promise.allSettled([...this.pendingClosePromises]);
      }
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
    await Promise.allSettled(
      matchingTurns.flatMap((ctx) => [
        ...ctx.promptPromises,
        ...(ctx.closePromise ? [ctx.closePromise] : []),
      ]),
    );
  }

  async generateTitle(params: GenerateTitleParams): Promise<string> {
    const { auth, knownSecrets } = this.readManagedAuthWithRedaction();
    const redactedExcerpt = redactSecrets(params.promptExcerpt, knownSecrets);
    const fallback = fallbackTitleFromPrompt(redactedExcerpt);
    if (this.shuttingDown) {
      return fallback;
    }
    const executable = await this.resolveExecutable();
    if (!executable || this.shuttingDown) {
      return fallback;
    }

    await this.ensureSession().catch(() => {});
    const childEnv = this.buildChildEnv(auth);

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
      titleAbort.abort(new Error("Antigravity title generation timed out"));
    }, this.titleTimeoutMs);
    const combinedSignal = AbortSignal.any([this.shutdownAbort.signal, titleAbort.signal]);

    let handle: AcpConnectionHandle | undefined;
    try {
      handle = await this.openTrackedConnection({
        executable,
        geminiHome: this.geminiHome,
        cwd: this.workspaceRoot,
        env: childEnv,
        client,
        processLedger: this.processLedger,
        signal: combinedSignal,
        ...(this.clientVersion ? { clientVersion: this.clientVersion } : {}),
      });
      if (this.shuttingDown || combinedSignal.aborted) {
        return fallback;
      }
      this.auxiliaryHandles.add(handle);

      if (!isSupportedAntigravityVersion(handle.initialize.agentInfo?.version)) {
        return fallback;
      }

      const session = await raceWithAbort(
        handle.connection.agent.request("session/new", {
          cwd: this.workspaceRoot,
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
      if (!firstLine) return fallback;
      const cleaned = redactSecrets(firstLine.replace(/^["'`]+|["'`]+$/g, "").trim(), knownSecrets);
      if (!cleaned) return fallback;
      return cleaned.length > 120 ? cleaned.slice(0, 120) : cleaned;
    } catch {
      return fallback;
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
      this.shutdownAbort.abort(new Error("Antigravity driver shutting down"));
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
    ctx: ActiveAntigravityTurn,
    promptOrText: string | ReadonlyArray<ContentBlock>,
    isSteer: boolean,
    outcomeWatcher?: AntigravityTurnOutcomeWatcher,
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
          if (res.stopReason === "cancelled") {
            if (!ctx.interruptRequested && ctx.pendingPrompts > 0) {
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
              // Nobody stopped this turn; wait briefly in case the agy process is crashing/exiting.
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
          if (ctx.pendingPrompts === 0) {
            const trajectoryFailure = await outcomeWatcher
              ?.inspect(res.stopReason)
              .catch(() => undefined);
            if (ctx.settled) return;
            if (trajectoryFailure) {
              this.applyTurnFailure(ctx, sessionId, trajectoryFailure);
              return;
            }
            if (res.stopReason === "refusal") {
              const refusalFailure = classifyAntigravityErrorText("", { stopReason: "refusal" });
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
            if (ctx.pendingPrompts > 0) {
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
          if (isSteer && ctx.pendingPrompts > 0) {
            this.log?.("warn", "Antigravity steer session/prompt rejected; keeping live turn", {
              runId: ctx.runId,
              error: message,
            });
            return;
          }
          if (isSteer && ctx.completedStopReason !== undefined) {
            this.log?.(
              "warn",
              "Antigravity steer session/prompt rejected after initial prompt completed; completing turn",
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
          if (ctx.pendingPrompts > 0) {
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
                error_code: "antigravity_unauthenticated",
                error_message: message,
              },
            });
            return;
          }
          const trajectoryFailure = await outcomeWatcher?.inspect(undefined).catch(() => undefined);
          if (ctx.settled) return;
          if (trajectoryFailure) {
            this.applyTurnFailure(ctx, sessionId, trajectoryFailure);
            return;
          }
          const classifiedFromRpc = classifyAntigravityErrorText(rawMessage, { now: new Date() });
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
              error_code: "antigravity_prompt_failed",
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
    ctx: ActiveAntigravityTurn,
    sessionId: string,
    outcomeWatcher?: AntigravityTurnOutcomeWatcher,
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
            ? `Antigravity process exited unexpectedly (signal ${exitInfo.signal})`
            : `Antigravity process exited unexpectedly (code ${exitInfo.code ?? "unknown"})`;
        this.finalizeTurn(ctx, {
          kind: "run.failed",
          thread_id: ctx.threadId,
          run_id: ctx.runId,
          native_thread_id: sessionId,
          data: {
            error_code: "antigravity_process_exited",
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
        if (ctx.settled) return;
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

  private markNativeSessionBroken(sessionId: string): void {
    this.brokenNativeSessionIds.add(sessionId);
    if (this.brokenNativeSessionIds.size > MAX_BROKEN_SESSIONS) {
      const oldest = this.brokenNativeSessionIds.values().next().value;
      if (oldest !== undefined) {
        this.brokenNativeSessionIds.delete(oldest);
      }
    }
  }

  private applyTurnFailure(
    ctx: ActiveAntigravityTurn,
    sessionId: string,
    failure: AntigravityTurnFailure,
  ): void {
    if (failure.threadDisposition === "broken") {
      this.markNativeSessionBroken(sessionId);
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

  private recordModelEffortObservation(
    modelId: string | undefined,
    parsed: ParsedSessionConfig,
    opts: { readonly authoritativeDefault: boolean },
  ): void {
    if (!modelId || !parsed.hasConfigOptions) {
      return;
    }
    let next: CachedModelEffortConfig | null;
    if (parsed.supportedEfforts.length === 0) {
      next = null;
    } else if (opts.authoritativeDefault) {
      next = {
        supportedEfforts: [...parsed.supportedEfforts],
        ...(parsed.currentThoughtLevel ? { defaultEffort: parsed.currentThoughtLevel } : {}),
      };
    } else {
      const existing = this.modelEffortCache.get(modelId);
      if (existing?.defaultEffort && parsed.supportedEfforts.includes(existing.defaultEffort)) {
        next = {
          supportedEfforts: [...parsed.supportedEfforts],
          defaultEffort: existing.defaultEffort,
        };
      } else if (existing?.defaultEffort) {
        next = {
          supportedEfforts: [...parsed.supportedEfforts],
          ...(parsed.currentThoughtLevel ? { defaultEffort: parsed.currentThoughtLevel } : {}),
        };
      } else {
        // A live session's currentValue reflects the thread's choice, not necessarily the model's default.
        next = {
          supportedEfforts: [...parsed.supportedEfforts],
        };
      }
    }

    this.modelEffortCache.set(modelId, next);

    if (this.cachedModels.length > 0) {
      this.cachedModels = this.cachedModels.map((model) => {
        if (model.id !== modelId) return model;
        const { supported_efforts: _se, default_effort: _de, ...rest } = model;
        if (!next || next.supportedEfforts.length === 0) {
          return rest;
        }
        return {
          ...rest,
          supported_efforts: [...next.supportedEfforts],
          ...(next.defaultEffort ? { default_effort: next.defaultEffort } : {}),
        };
      });
    } else if (parsed.models.length > 0) {
      this.cachedModels = this.applyModelEffortCache(parsed.models, [], undefined);
    }
  }

  private applyModelEffortCache(
    models: ReadonlyArray<AgentProviderModel>,
    fallbackEfforts: ReadonlyArray<string>,
    fallbackDefaultEffort?: string,
  ): AgentProviderModel[] {
    return models.map((model) => {
      const { supported_efforts: _se, default_effort: _de, ...rest } = model;
      if (this.modelEffortCache.has(model.id)) {
        const observed = this.modelEffortCache.get(model.id);
        if (!observed || observed.supportedEfforts.length === 0) {
          return rest;
        }
        return {
          ...rest,
          supported_efforts: [...observed.supportedEfforts],
          ...(observed.defaultEffort ? { default_effort: observed.defaultEffort } : {}),
        };
      }
      if (fallbackEfforts.length > 0) {
        return {
          ...rest,
          supported_efforts: [...fallbackEfforts],
          ...(fallbackDefaultEffort ? { default_effort: fallbackDefaultEffort } : {}),
        };
      }
      return rest;
    });
  }

  private async handlePermissionRequest(
    ctx: ActiveAntigravityTurn,
    req: RequestPermissionRequest,
  ): Promise<RequestPermissionResponse> {
    if (ctx.settled || ctx.interruptRequested) {
      return { outcome: { outcome: "cancelled" } };
    }

    if (
      ctx.permissionMode === "auto-approve" ||
      ctx.autoApproveRemaining ||
      (ctx.permissionMode === "auto-approve-edits" && req.toolCall.kind === "edit")
    ) {
      return {
        outcome: selectAntigravityPermissionOutcome(req.options, "acceptForSession"),
      };
    }

    const baseRequestId = req.toolCall.toolCallId || `agy_perm_${crypto.randomUUID()}`;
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
        options: req.options,
        resolve: (decision) => {
          finish(selectAntigravityPermissionOutcome(req.options, decision));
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
            ...(cwd ? { cwd } : {}),
            options: req.options.map((o) => ({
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

  private emitRunStarted(ctx: ActiveAntigravityTurn): void {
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
      },
    });
  }

  private finalizeTurn(ctx: ActiveAntigravityTurn, terminalEvent: RunnerEventPayload): void {
    if (ctx.settled) return;
    ctx.settled = true;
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
      const mapperCtx: AntigravityEventMapperContext = {
        threadId: ctx.threadId,
        runId: ctx.runId,
        nativeThreadId: ctx.nativeThreadId,
        toolCalls: ctx.toolCalls,
        ...(ctx.knownSecrets ? { knownSecrets: ctx.knownSecrets } : {}),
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

  private openTrackedConnection(opts: OpenAgyConnectionOptions): Promise<AcpConnectionHandle> {
    const p = openAgyConnection(opts);
    this.inflightOpens.add(p);
    void p.then(
      () => this.inflightOpens.delete(p),
      () => this.inflightOpens.delete(p),
    );
    return p;
  }

  private trackClose(handle: AcpConnectionHandle): Promise<void> {
    const p = handle.close().catch(() => {});
    this.pendingClosePromises.add(p);
    void p.finally(() => this.pendingClosePromises.delete(p));
    return p;
  }

  private readManagedAuthWithRedaction(): {
    readonly auth?: AntigravityManagedAuth;
    readonly knownSecrets?: ReadonlyArray<string>;
  } {
    const auth = readManagedAntigravityAuth(this.geminiHome);
    if (auth?.apiKey) {
      registerKnownSecret(auth.apiKey);
      return { auth, knownSecrets: [auth.apiKey] };
    }
    return auth ? { auth } : {};
  }

  private async resolveExecutable(): Promise<string | undefined> {
    if (this.binaryPath) {
      return this.binaryPath;
    }
    const installed = await this.installer?.currentExecutable();
    if (installed) {
      this.lastResolvedExecutable = installed;
    }
    return installed;
  }

  private resolveExecutableSync(): string {
    if (this.binaryPath) {
      return this.binaryPath;
    }
    if (this.lastResolvedExecutable) {
      return this.lastResolvedExecutable;
    }
    try {
      const currentDir = path.join(this.stateDir, "clis", "antigravity", "current");
      const marker = JSON.parse(
        fsSync.readFileSync(path.join(currentDir, ".install-complete.json"), "utf8"),
      ) as { executableName?: unknown };
      if (typeof marker.executableName === "string" && marker.executableName.length > 0) {
        const candidate = path.join(currentDir, marker.executableName);
        if (fsSync.existsSync(candidate)) {
          this.lastResolvedExecutable = candidate;
          return candidate;
        }
      }
    } catch {
      // fall through
    }
    return "agy";
  }

  private buildChildEnv(auth?: AntigravityManagedAuth): NodeJS.ProcessEnv {
    return buildAntigravityChildEnv({
      geminiHome: this.geminiHome,
      ...(auth ? { auth } : {}),
      ...(this.baseEnv ? { sourceEnv: this.baseEnv } : {}),
      ...(this.extraAllowedEnv ? { extraAllowedEnv: this.extraAllowedEnv } : {}),
    });
  }

  private buildProbeCapabilities(
    auth: AntigravityManagedAuth | undefined,
    authStatus: AgentProviderAuthStatus,
  ): DriverCapabilities {
    const authSource: ProviderAuthSource =
      authStatus === "unauthenticated"
        ? "none"
        : auth
          ? "managed_store"
          : authStatus === "authenticated"
            ? "external"
            : "none";
    const authUpstreams: ProviderAuthUpstreamInfo[] = ANTIGRAVITY_SUPPORTED_UPSTREAMS.map((u) => {
      const isConfigured =
        (u.id === "gemini" && auth?.method === "gemini-api-key") ||
        (u.id === "vertex" && auth?.method === "agent-platform");
      return {
        ...u,
        configured: isConfigured,
        managed: isConfigured,
      };
    });
    return {
      ...this.capabilities,
      authSource,
      authUpstreams,
    };
  }

  private emit(event: RunnerEventPayload): void {
    this.listener?.(event);
  }
}
