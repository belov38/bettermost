// Portions adapted from T3 Code (https://github.com/pingdotgg/t3code @ 7970cede136f, MIT License, Copyright (c) T3 Tools).
import * as crypto from "node:crypto";
import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";

import {
  ClientApp,
  RequestError,
  type LoadSessionResponse,
  type NewSessionResponse,
  type PermissionOption,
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
import type { ProcessLedger } from "../../core/processLedger.js";
import { redactObject, redactSecrets } from "../../core/redact.js";
import type {
  AgentProviderAuthStatus,
  AgentProviderModel,
  AgentRuntimeMode,
  ContextHandoff,
  ProviderAuthSource,
  ProviderAuthUpstreamInfo,
  RunnerEventPayload,
} from "../../protocol/types.js";
import { openAgyConnection, type AcpConnectionHandle } from "./acpConnection.js";
import {
  buildAntigravityChildEnv,
  readManagedAntigravityAuth,
  resolveAntigravityHome,
  type AntigravityManagedAuth,
} from "./env.js";
import {
  extractCommandFromInput,
  mapSessionUpdate,
  type AntigravityEventMapperContext,
  type TrackedAntigravityToolCall,
} from "./eventMapper.js";

const MIN_ANTIGRAVITY_VERSION = [1, 5, 1] as const;
export const MIN_ANTIGRAVITY_VERSION_ERROR = "Antigravity 1.5.1+ required";
const DEFAULT_INTERRUPT_GRACE_MS = 2_000;
const TITLE_TIMEOUT_MS = 15_000;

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
  supportsAttachments: false,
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
  readonly log?: AntigravityLogFn;
}

export type AntigravityApprovalDecision = "accept" | "acceptForSession" | "decline" | "cancel";
export type AntigravityPermissionMode = "auto-approve" | "auto-approve-edits" | "ask";

interface ParsedSessionConfig {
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
  nativeThreadId?: string;
  handle?: AcpConnectionHandle;
  closePromise?: Promise<void>;
  acceptingUpdates: boolean;
  startedEmitted: boolean;
  settled: boolean;
  interruptRequested: boolean;
  interruptReason?: string;
  interruptTimer?: ReturnType<typeof setTimeout>;
  autoApproveRemaining: boolean;
  recoveredFromLostSession: boolean;
  previousNativeThreadId?: string;
  pendingPrompts: number;
  readonly toolCalls: Map<string, TrackedAntigravityToolCall>;
  readonly promptPromises: Set<Promise<void>>;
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

export function isSupportedAntigravityVersion(version: string | undefined): boolean {
  const parsed = parseSemver(version);
  if (!parsed) return false;
  const [major, minor, patch] = parsed;
  const [minMajor, minMinor, minPatch] = MIN_ANTIGRAVITY_VERSION;
  if (major !== minMajor) return major > minMajor;
  if (minor !== minMinor) return minor > minMinor;
  return patch >= minPatch;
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
  response: NewSessionResponse | LoadSessionResponse,
): ParsedSessionConfig {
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
    models,
    ...(modelOpt ? { modelConfigId: modelOpt.id, currentModel: modelOpt.currentValue } : {}),
    ...(thoughtOpt
      ? { thoughtLevelConfigId: thoughtOpt.id, currentThoughtLevel: thoughtOpt.currentValue }
      : {}),
    supportedEfforts,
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
  private readonly log?: AntigravityLogFn;

  private listener: DriverEventListener | undefined;
  private lastResolvedExecutable: string | undefined;
  private authExclusivePromise: Promise<void> | undefined;
  private readonly authQueuedTurns = new Map<string, { interrupted: boolean; reason?: string }>();
  private readonly activeTurnsByRunId = new Map<string, ActiveAntigravityTurn>();
  private readonly pendingRequests = new Map<string, PendingAntigravityRequest>();
  private readonly auxiliaryHandles = new Set<AcpConnectionHandle>();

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
    this.log = options.log;
  }

  setEventListener(listener: DriverEventListener): void {
    this.listener = listener;
  }

  async ensureSession(): Promise<void> {
    await fs.mkdir(this.workspaceRoot, { recursive: true });
    await fs.mkdir(this.geminiHome, { recursive: true });
  }

  hasActiveTurns(): boolean {
    return this.activeTurnsByRunId.size > 0;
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

  async refreshAfterAuthChange(): Promise<void> {
    // Connections are scoped per probe/turn, so the next spawn picks up updated auth automatically.
  }

  getAuthRuntimeConfig(): DriverAuthRuntimeConfig {
    const auth = readManagedAntigravityAuth(this.geminiHome);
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
    const auth = readManagedAntigravityAuth(this.geminiHome);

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
        const errorMsg = installStatus.error ?? "Antigravity CLI installation failed";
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

    if (!executable) {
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
    let handle: AcpConnectionHandle;
    try {
      handle = await openAgyConnection({
        executable,
        geminiHome: this.geminiHome,
        cwd: this.workspaceRoot,
        env: childEnv,
        client: new ClientApp(),
        processLedger: this.processLedger,
        ...(this.clientVersion ? { clientVersion: this.clientVersion } : {}),
        onStderr: (line) => {
          this.log?.("debug", "agy probe stderr", { line: redactSecrets(line) });
        },
      });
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
      const errorMsg = redactSecrets(err instanceof Error ? err.message : String(err));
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
    }

    this.auxiliaryHandles.add(handle);
    try {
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
        const sessionRes = await handle.connection.agent.request("session/new", {
          cwd: this.workspaceRoot,
          mcpServers: [],
        });
        const parsed = parseAntigravitySessionConfig(sessionRes);
        return {
          driverKind: "antigravity",
          instanceKey: "default",
          displayName: "Antigravity",
          enabled: true,
          status: "ready",
          ...(version ? { version } : {}),
          authStatus: "authenticated",
          capabilities: this.buildProbeCapabilities(auth, "authenticated"),
          models: parsed.models,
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
        const errorMsg = redactSecrets(err instanceof Error ? err.message : String(err));
        this.log?.("warn", "Antigravity session/new failed during probe", { error: errorMsg });
        return {
          driverKind: "antigravity",
          instanceKey: "default",
          displayName: "Antigravity",
          enabled: true,
          status: "error",
          ...(version ? { version } : {}),
          error: errorMsg,
          authStatus: "error",
          capabilities: this.buildProbeCapabilities(auth, "error"),
          models: [],
          updatedAt: Date.now(),
        };
      }
    } finally {
      this.auxiliaryHandles.delete(handle);
      await handle.close().catch(() => {});
    }
  }

  async startTurn(
    params: StartTurnParams,
  ): Promise<{ readonly nativeThreadId?: string; readonly nativeTurnId?: string }> {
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

    const ctx: ActiveAntigravityTurn = {
      runId: params.runId,
      threadId: params.threadId,
      cwd: params.cwd,
      permissionMode: mapAntigravityPermissionMode(params.runtimeMode),
      ...(params.nativeThreadId ? { nativeThreadId: params.nativeThreadId } : {}),
      acceptingUpdates: false,
      startedEmitted: false,
      settled: false,
      interruptRequested: false,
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
          throw new Error(`Antigravity CLI install failed: ${status.error}`);
        }
        throw new Error("Antigravity CLI binary is not available");
      }

      if (ctx.interruptRequested) {
        this.finalizeTurn(ctx, {
          kind: "run.interrupted",
          thread_id: ctx.threadId,
          run_id: ctx.runId,
          ...(ctx.nativeThreadId ? { native_thread_id: ctx.nativeThreadId } : {}),
          data: { ...(ctx.interruptReason ? { reason: ctx.interruptReason } : {}) },
        });
        return { ...(ctx.nativeThreadId ? { nativeThreadId: ctx.nativeThreadId } : {}) };
      }

      const auth = readManagedAntigravityAuth(this.geminiHome);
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
          };
          const mapped = mapSessionUpdate(notif.update, mapperCtx);
          for (const ev of mapped) {
            this.emit(ev);
          }
        })
        .onRequest("session/request_permission", ({ params: req }) =>
          this.handlePermissionRequest(ctx, req),
        );

      const handle = await openAgyConnection({
        executable,
        geminiHome: this.geminiHome,
        cwd: params.cwd,
        env: childEnv,
        client,
        processLedger: this.processLedger,
        ...(this.clientVersion ? { clientVersion: this.clientVersion } : {}),
        onStderr: (line) => {
          this.log?.("debug", "agy turn stderr", {
            runId: ctx.runId,
            line: redactSecrets(line),
          });
        },
      });
      ctx.handle = handle;

      const version = handle.initialize.agentInfo?.version;
      if (!isSupportedAntigravityVersion(version)) {
        throw new Error(MIN_ANTIGRAVITY_VERSION_ERROR);
      }

      if (ctx.interruptRequested) {
        this.finalizeTurn(ctx, {
          kind: "run.interrupted",
          thread_id: ctx.threadId,
          run_id: ctx.runId,
          ...(ctx.nativeThreadId ? { native_thread_id: ctx.nativeThreadId } : {}),
          data: { ...(ctx.interruptReason ? { reason: ctx.interruptReason } : {}) },
        });
        return { ...(ctx.nativeThreadId ? { nativeThreadId: ctx.nativeThreadId } : {}) };
      }

      let sessionId: string | undefined;
      let sessionConfig: ParsedSessionConfig | undefined;
      let createdFreshSession = false;

      if (params.nativeThreadId) {
        try {
          const loadRes = await handle.connection.agent.request("session/load", {
            sessionId: params.nativeThreadId,
            cwd: params.cwd,
            mcpServers: [],
          });
          sessionId = params.nativeThreadId;
          sessionConfig = parseAntigravitySessionConfig(loadRes);
        } catch (err) {
          if (!isSessionNotFoundAcpError(err)) {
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
        const newRes = await handle.connection.agent.request("session/new", {
          cwd: params.cwd,
          mcpServers: [],
        });
        sessionId = newRes.sessionId;
        sessionConfig = parseAntigravitySessionConfig(newRes);
        createdFreshSession = true;
      }

      ctx.nativeThreadId = sessionId;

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

      if (
        params.model &&
        sessionConfig?.modelConfigId &&
        sessionConfig.currentModel !== params.model
      ) {
        try {
          await handle.connection.agent.request("session/set_config_option", {
            sessionId,
            configId: sessionConfig.modelConfigId,
            value: params.model,
          });
        } catch (err) {
          this.log?.("warn", "Antigravity session/set_config_option(model) failed", {
            runId: ctx.runId,
            model: params.model,
            error: redactSecrets(err instanceof Error ? err.message : String(err)),
          });
        }
      }

      if (
        params.reasoningEffort &&
        sessionConfig?.thoughtLevelConfigId &&
        sessionConfig.supportedEfforts.includes(params.reasoningEffort) &&
        sessionConfig.currentThoughtLevel !== params.reasoningEffort
      ) {
        try {
          await handle.connection.agent.request("session/set_config_option", {
            sessionId,
            configId: sessionConfig.thoughtLevelConfigId,
            value: params.reasoningEffort,
          });
        } catch (err) {
          this.log?.("warn", "Antigravity session/set_config_option(thought_level) failed", {
            runId: ctx.runId,
            reasoningEffort: params.reasoningEffort,
            error: redactSecrets(err instanceof Error ? err.message : String(err)),
          });
        }
      }

      this.emitRunStarted(ctx);
      ctx.acceptingUpdates = true;

      const effectivePrompt =
        createdFreshSession && params.handoff
          ? formatHandoffPromptPrefix(params.handoff, params.prompt)
          : params.prompt;

      this.dispatchPrompt(ctx, effectivePrompt);
      return { nativeThreadId: sessionId };
    } catch (err) {
      this.activeTurnsByRunId.delete(ctx.runId);
      ctx.settled = true;
      await ctx.handle?.close().catch(() => {});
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
    this.dispatchPrompt(ctx, params.message);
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
    this.expirePendingRequestsForRun(ctx.runId, ctx.interruptReason);

    if (ctx.handle && ctx.nativeThreadId) {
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
    if (decision === "acceptForSession") {
      const turn = this.activeTurnsByRunId.get(params.runId);
      if (turn) {
        turn.autoApproveRemaining = true;
      }
    }
    pending.resolve(decision);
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
    await Promise.allSettled(
      matchingTurns.flatMap((ctx) => [
        ...ctx.promptPromises,
        ...(ctx.closePromise ? [ctx.closePromise] : []),
      ]),
    );
  }

  async generateTitle(params: GenerateTitleParams): Promise<string> {
    const fallback = fallbackTitleFromPrompt(params.promptExcerpt);
    const executable = await this.resolveExecutable();
    if (!executable) {
      return fallback;
    }

    await this.ensureSession().catch(() => {});
    const auth = readManagedAntigravityAuth(this.geminiHome);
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

    let handle: AcpConnectionHandle | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      handle = await openAgyConnection({
        executable,
        geminiHome: this.geminiHome,
        cwd: this.workspaceRoot,
        env: childEnv,
        client,
        processLedger: this.processLedger,
        ...(this.clientVersion ? { clientVersion: this.clientVersion } : {}),
      });
      this.auxiliaryHandles.add(handle);

      if (!isSupportedAntigravityVersion(handle.initialize.agentInfo?.version)) {
        return fallback;
      }

      const work = async (): Promise<string> => {
        const session = await handle!.connection.agent.request("session/new", {
          cwd: this.workspaceRoot,
          mcpServers: [],
        });
        await handle!.connection.agent.request("session/prompt", {
          sessionId: session.sessionId,
          prompt: [
            {
              type: "text",
              text: `Reply with a 3-6 word title for: ${params.promptExcerpt.slice(0, 500)}`,
            },
          ],
        });
        const firstLine = collected
          .split(/\r?\n/)
          .map((line) => line.trim())
          .find((line) => line.length > 0);
        if (!firstLine) return fallback;
        const cleaned = firstLine.replace(/^["'`]+|["'`]+$/g, "").trim();
        if (!cleaned) return fallback;
        return cleaned.length > 120 ? cleaned.slice(0, 120) : cleaned;
      };

      const timeout = new Promise<string>((resolve) => {
        timer = setTimeout(() => resolve(fallback), TITLE_TIMEOUT_MS);
      });
      return await Promise.race([work(), timeout]);
    } catch {
      return fallback;
    } finally {
      if (timer) clearTimeout(timer);
      if (handle) {
        this.auxiliaryHandles.delete(handle);
        await handle.close().catch(() => {});
      }
    }
  }

  async shutdown(): Promise<void> {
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
    await Promise.allSettled([
      ...aux.map((h) => h.close()),
      ...activeTurns.map((ctx) => ctx.closePromise),
    ]);
    this.activeTurnsByRunId.clear();
    this.pendingRequests.clear();
  }

  private dispatchPrompt(ctx: ActiveAntigravityTurn, text: string): void {
    const handle = ctx.handle;
    const sessionId = ctx.nativeThreadId;
    if (!handle || !sessionId || ctx.settled) {
      return;
    }
    ctx.pendingPrompts += 1;

    const p = handle.connection.agent
      .request("session/prompt", {
        sessionId,
        prompt: [{ type: "text", text }],
      })
      .then(
        (res) => {
          ctx.pendingPrompts = Math.max(0, ctx.pendingPrompts - 1);
          if (ctx.settled) return;
          if (res.stopReason === "cancelled" || ctx.interruptRequested) {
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
            this.finalizeTurn(ctx, {
              kind: "run.completed",
              thread_id: ctx.threadId,
              run_id: ctx.runId,
              native_thread_id: sessionId,
              data: {
                stop_reason: res.stopReason,
              },
            });
          }
        },
        (err) => {
          ctx.pendingPrompts = Math.max(0, ctx.pendingPrompts - 1);
          if (ctx.settled) return;
          const code = getJsonRpcErrorCode(err);
          if (ctx.interruptRequested || code === -32800) {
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
          const message = redactSecrets(err instanceof Error ? err.message : String(err));
          this.finalizeTurn(ctx, {
            kind: "run.failed",
            thread_id: ctx.threadId,
            run_id: ctx.runId,
            native_thread_id: sessionId,
            data: {
              error_code: isUnauthenticatedAcpError(err)
                ? "antigravity_unauthenticated"
                : "antigravity_prompt_failed",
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
            tool_name:
              req.toolCall.name ?? req.toolCall.title ?? req.toolCall.kind ?? "tool",
            ...(req.toolCall.title ? { title: redactSecrets(req.toolCall.title) } : {}),
            ...(req.toolCall.rawInput !== undefined
              ? { arguments: redactObject(req.toolCall.rawInput) }
              : {}),
            ...(command ? { command: redactSecrets(command) } : {}),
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

  private finalizeTurn(ctx: ActiveAntigravityTurn, terminalEvent: RunnerEventPayload): void {
    if (ctx.settled) return;
    ctx.settled = true;
    ctx.acceptingUpdates = false;
    if (ctx.interruptTimer) {
      clearTimeout(ctx.interruptTimer);
      ctx.interruptTimer = undefined;
    }
    this.expirePendingRequestsForRun(ctx.runId, "turn_ended");
    this.activeTurnsByRunId.delete(ctx.runId);
    this.emit(terminalEvent);
    if (ctx.handle) {
      ctx.closePromise = ctx.handle.close().catch(() => {});
    }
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
    const authSource: ProviderAuthSource = auth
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
