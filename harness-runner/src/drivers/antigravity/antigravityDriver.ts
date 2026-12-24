// Portions adapted from T3 Code (https://github.com/pingdotgg/t3code @ c267843e39, MIT License, Copyright (c) T3 Tools).
import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";

import {
  ClientApp,
  type InitializeResponse,
  type LoadSessionResponse,
  type NewSessionResponse,
  type SessionConfigOption,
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
import type { ProcessLedger } from "../../core/processLedger.js";
import { redactSecrets, registerKnownSecret } from "../../core/redact.js";
import { UsageLimitsCache } from "../../core/usageLimits.js";
import type {
  AgentProviderAuthStatus,
  AgentProviderModel,
  ProviderAuthSource,
  ProviderAuthUpstreamInfo,
  ProviderUsageLimitsSnapshot,
} from "../../protocol/types.js";
import {
  AcpTurnRuntime,
  buildAcpPromptBlocks,
  isEnoentError,
  isUnauthenticatedAcpError,
  mapAcpPermissionMode,
  parseAcpSessionConfig,
  raceWithAbort,
  selectAcpPermissionOutcome,
  type AcpApprovalDecision,
  type AcpConnectionHandle,
  type AcpLogFn,
  type AcpPermissionMode,
  type ParsedAcpSessionConfig,
} from "../acp/index.js";
import {
  antigravityAcpArgs,
  buildAntigravityChildEnv,
  readManagedAntigravityAuth,
  resolveAntigravityHome,
  type AntigravityManagedAuth,
} from "./env.js";
import {
  classifyAntigravityErrorText,
  watchAntigravityTurnOutcome,
  type AntigravityTurnOutcomeWatcher,
} from "./turnOutcome.js";
import {
  cleanupStaleAntigravityUsageProfiles,
  DEFAULT_ANTIGRAVITY_USAGE_TIMEOUT_MS,
  probeAntigravityUsageLimits,
  type AntigravityUsageExecFn,
} from "./usageLimits.js";

const MIN_ANTIGRAVITY_VERSION = [1, 5, 1] as const;
// `agy` 1.5.26 lazy-loads client MCP servers via `call_mcp_tool` unless `_meta` names them eager.
const EAGER_MCP_SERVERS_RELEASE = [1, 5, 26] as const;
export const MIN_ANTIGRAVITY_VERSION_ERROR = "Antigravity 1.5.1+ required";
const DEFAULT_PROBE_TIMEOUT_MS = 15_000;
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

export type AntigravityLogFn = AcpLogFn;
export type AntigravityApprovalDecision = AcpApprovalDecision;
export type AntigravityPermissionMode = AcpPermissionMode;

export interface CachedModelEffortConfig {
  readonly supportedEfforts: ReadonlyArray<string>;
  readonly defaultEffort?: string;
}

export const mapAntigravityPermissionMode = mapAcpPermissionMode;
export const selectAntigravityPermissionOutcome = selectAcpPermissionOutcome;

export function parseAntigravitySessionConfig(
  response:
    | NewSessionResponse
    | LoadSessionResponse
    | { readonly configOptions?: ReadonlyArray<SessionConfigOption> },
): ParsedAcpSessionConfig {
  return parseAcpSessionConfig(response, { defaultSupportsReasoning: true });
}

/** Reopening `agy` after short idleness drops prompt-cache stickiness, kills daemon tasks, and injects a server-restart notice. */
export const ANTIGRAVITY_IDLE_TIMEOUT_MS = 30 * 60 * 1_000;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * `agy acp` forwards concurrent child subagent tool calls onto the root session with
 * `toolCallId = "<childConversationId>:<toolCallId>"`. Returns the child conversation ID
 * when the prefix is a conversation UUID distinct from `sessionId` followed by a non-empty call ID.
 */
export function antigravityChildToolSessionId(
  toolCallId: string,
  sessionId: string,
): string | undefined {
  const separator = toolCallId.indexOf(":");
  if (separator <= 0) return undefined;
  const suffix = toolCallId.slice(separator + 1);
  if (suffix.trim().length === 0) return undefined;
  const prefix = toolCallId.slice(0, separator);
  if (!UUID_RE.test(prefix)) return undefined;
  if (prefix.toLowerCase() === sessionId.trim().toLowerCase()) return undefined;
  return prefix;
}

/**
 * True when an ACP session update carries a forwarded child-conversation tool call.
 * Ignoring these prevents background subagent tools from splitting parent streaming replies.
 */
export function isAntigravityForwardedChildToolUpdate(
  notification: { readonly sessionId?: string; readonly update: { readonly sessionUpdate?: string; readonly toolCallId?: string } },
): boolean {
  const update = notification.update;
  if (
    update.sessionUpdate !== "tool_call" &&
    update.sessionUpdate !== "tool_call_update" &&
    update.sessionUpdate !== "tool_call_content_chunk"
  ) {
    return false;
  }
  if (typeof update.toolCallId !== "string" || typeof notification.sessionId !== "string") {
    return false;
  }
  return antigravityChildToolSessionId(update.toolCallId, notification.sessionId) !== undefined;
}

export interface AntigravityDriverOptions {
  readonly installer?: ManagedCliInstaller;
  readonly binaryPath?: string;
  readonly stateDir: string;
  readonly workspaceRoot: string;
  readonly processLedger: ProcessLedger;
  readonly clientVersion?: string;
  readonly baseEnv?: NodeJS.ProcessEnv;
  readonly extraAllowedEnv?: ReadonlyArray<string>;
  readonly idleTimeoutMs?: number;
  readonly interruptGraceMs?: number;
  readonly unrequestedCancelGraceMs?: number;
  readonly probeTimeoutMs?: number;
  readonly titleTimeoutMs?: number;
  readonly usageLimitsTimeoutMs?: number;
  readonly usageLimitsCacheTtlMs?: number;
  readonly usageExecFn?: AntigravityUsageExecFn;
  readonly log?: AntigravityLogFn;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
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

export class AntigravityDriver implements HarnessDriver {
  readonly driverKind = "antigravity" as const;
  readonly capabilities: DriverCapabilities = ANTIGRAVITY_DRIVER_CAPABILITIES;
  readonly idleTimeoutMs: number;

  private readonly installer?: ManagedCliInstaller;
  private readonly binaryPath?: string;
  private readonly stateDir: string;
  private readonly geminiHome: string;
  private readonly workspaceRoot: string;
  private readonly processLedger: ProcessLedger;
  private readonly clientVersion?: string;
  private readonly baseEnv?: NodeJS.ProcessEnv;
  private readonly extraAllowedEnv?: ReadonlyArray<string>;
  private readonly probeTimeoutMs: number;
  private readonly usageLimitsTimeoutMs: number;
  private readonly usageExecFn?: AntigravityUsageExecFn;
  private readonly usageLimitsCache: UsageLimitsCache;
  private readonly log?: AntigravityLogFn;
  private readonly runtime: AcpTurnRuntime;

  private lastResolvedExecutable: string | undefined;
  private usageAccessDenied = false;
  private staleUsageProfilesSwept = false;
  private authExclusivePromise: Promise<void> | undefined;
  private readonly authQueuedTurns = new Map<
    string,
    { interrupted: boolean; reason?: string; abortController: AbortController }
  >();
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
    this.idleTimeoutMs =
      options.idleTimeoutMs !== undefined
        ? Math.max(0, options.idleTimeoutMs)
        : ANTIGRAVITY_IDLE_TIMEOUT_MS;
    this.probeTimeoutMs = Math.max(50, options.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS);
    this.usageLimitsTimeoutMs = Math.max(
      500,
      options.usageLimitsTimeoutMs ?? DEFAULT_ANTIGRAVITY_USAGE_TIMEOUT_MS,
    );
    this.usageExecFn = options.usageExecFn;
    this.usageLimitsCache = new UsageLimitsCache({
      ...(options.usageLimitsCacheTtlMs !== undefined
        ? { ttlMs: options.usageLimitsCacheTtlMs }
        : {}),
    });
    this.log = options.log;
    this.runtime = new AcpTurnRuntime({
      label: "Antigravity",
      errorCodePrefix: "antigravity",
      geminiPromptUsage: true,
      processLedger: options.processLedger,
      ...(options.clientVersion ? { clientVersion: options.clientVersion } : {}),
      ...(options.interruptGraceMs !== undefined
        ? { interruptGraceMs: options.interruptGraceMs }
        : {}),
      ...(options.unrequestedCancelGraceMs !== undefined
        ? { unrequestedCancelGraceMs: options.unrequestedCancelGraceMs }
        : {}),
      ...(options.titleTimeoutMs !== undefined ? { titleTimeoutMs: options.titleTimeoutMs } : {}),
      ...(options.log ? { log: options.log } : {}),
    });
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
    this.runtime.setEventListener(listener);
  }

  async ensureSession(): Promise<void> {
    await fs.mkdir(this.workspaceRoot, { recursive: true });
    await fs.mkdir(this.geminiHome, { recursive: true });
    if (!this.staleUsageProfilesSwept) {
      this.staleUsageProfilesSwept = true;
      await cleanupStaleAntigravityUsageProfiles(this.geminiHome, { maxAgeMs: 0 }).catch(() => {});
    }
  }

  hasActiveTurns(): boolean {
    return this.runtime.hasActiveTurns();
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
      this.runtime.hasInflightOpens()
    ) {
      return false;
    }
    await this.runtime.awaitPendingCloses();
    return true;
  }

  beginAuthExclusive(): (() => void) | undefined {
    if (this.runtime.hasActiveTurns() || this.authExclusivePromise !== undefined) {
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
    await this.runtime.awaitPendingCloses();
    if (this.hasActiveTurns()) {
      return;
    }
    // Connections are per-turn/probe; clear cached executable so the next spawn resolves the new symlink.
    this.lastResolvedExecutable = undefined;
  }

  async refreshAfterAuthChange(): Promise<void> {
    // Connections are scoped per probe/turn, so the next spawn picks up updated auth automatically.
    // Clear cached usage limits and any prior access-denied suppression so the new login is probed.
    this.usageAccessDenied = false;
    this.usageLimitsCache.clear();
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

    if (this.runtime.isShuttingDown()) {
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

    if (!executable || this.runtime.isShuttingDown()) {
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
    const combinedSignal = AbortSignal.any([this.runtime.getShutdownSignal(), probeAbort.signal]);

    let handle: AcpConnectionHandle | undefined;
    try {
      handle = await this.runtime.openTrackedConnection({
        executable,
        args: antigravityAcpArgs(this.geminiHome),
        cwd: this.workspaceRoot,
        env: childEnv,
        client: new ClientApp(),
        processLedger: this.processLedger,
        signal: combinedSignal,
        label: "agy",
        ...(knownSecrets ? { knownSecrets } : {}),
        ...(this.clientVersion ? { clientVersion: this.clientVersion } : {}),
        onStderr: (line) => {
          this.log?.("debug", "agy probe stderr", { line: redactSecrets(line, knownSecrets) });
        },
      });
      if (this.runtime.isShuttingDown()) {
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
      this.runtime.trackAuxiliaryHandle(handle);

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

        const usageLimits = await this.probeUsageLimitsBestEffort({
          executable,
          ...(version ? { version } : {}),
          ...(auth ? { auth } : {}),
        });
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
          ...(usageLimits ? { usageLimits } : {}),
          updatedAt: Date.now(),
        };
      } catch (err) {
        if (isUnauthenticatedAcpError(err)) {
          this.usageAccessDenied = false;
          this.usageLimitsCache.clear();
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
        this.runtime.untrackAuxiliaryHandle(handle);
        await this.runtime.trackClose(handle);
      }
    }
  }

  async startTurn(
    params: StartTurnParams,
  ): Promise<{ readonly nativeThreadId?: string; readonly nativeTurnId?: string }> {
    if (this.runtime.isShuttingDown()) {
      throw new Error("Antigravity driver is shutting down");
    }

    if (this.authExclusivePromise) {
      const queued = {
        interrupted: false as boolean,
        reason: undefined as string | undefined,
        abortController: new AbortController(),
      };
      this.authQueuedTurns.set(params.runId, queued);
      const waitSignal = AbortSignal.any([
        this.runtime.getShutdownSignal(),
        queued.abortController.signal,
      ]);
      try {
        while (
          this.authExclusivePromise !== undefined &&
          !this.runtime.isShuttingDown() &&
          !queued.interrupted
        ) {
          await raceWithAbort(this.authExclusivePromise, waitSignal).catch(() => {});
        }
      } finally {
        this.authQueuedTurns.delete(params.runId);
      }
      if (this.runtime.isShuttingDown()) {
        throw new Error("Antigravity driver is shutting down");
      }
      if (queued.interrupted) {
        this.runtime.emit({
          kind: "run.interrupted",
          thread_id: params.threadId,
          run_id: params.runId,
          ...(params.nativeThreadId ? { native_thread_id: params.nativeThreadId } : {}),
          data: { ...(queued.reason ? { reason: queued.reason } : {}) },
        });
        return { ...(params.nativeThreadId ? { nativeThreadId: params.nativeThreadId } : {}) };
      }
    }

    const { auth, knownSecrets } = this.readManagedAuthWithRedaction();
    return this.runtime.startTurn(params, async () => {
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
      return {
        executable,
        args: antigravityAcpArgs(this.geminiHome),
        cwd: params.cwd,
        env: this.buildChildEnv(auth),
        label: "agy",
        ...(knownSecrets ? { knownSecrets } : {}),
        allowImplicitHttpMcp: true,
        // agy can advertise a current model it has not bound yet, and then fails the first prompt.
        resendCurrentModel: true,
        defaultSupportsReasoning: true,
        reopenOnUnsupportedResume: false,
        normalizeNotification: (notification) =>
          isAntigravityForwardedChildToolUpdate(notification) ? undefined : notification,
        validateInitialize: (init) => {
          if (!isSupportedAntigravityVersion(init.agentInfo?.version)) {
            throw new Error(MIN_ANTIGRAVITY_VERSION_ERROR);
          }
        },
        buildSessionMeta: ({ initialize, mcpServers, params: turnParams }) =>
          buildAntigravitySessionMeta(initialize, {
            ...(mcpServers.length > 0 && turnParams.mcp
              ? {
                  systemPromptAppend: BETTERMOST_COWORK_INSTRUCTIONS,
                  eagerMcpServers: [turnParams.mcp.serverName],
                }
              : {}),
          }),
        shouldReopenFreshSession: (nativeThreadId) => {
          if (!this.brokenNativeSessionIds.has(nativeThreadId)) {
            return false;
          }
          this.brokenNativeSessionIds.delete(nativeThreadId);
          return true;
        },
        onSessionConfig: ({ modelId, config, authoritativeDefault }) => {
          this.recordModelEffortObservation(modelId, config, { authoritativeDefault });
        },
        buildPromptBlocks: ({ text, attachments, initialize }) =>
          buildAcpPromptBlocks(
            text,
            attachments,
            initialize.agentCapabilities?.promptCapabilities,
          ),
        createTurnOutcomeWatcher: (sessionId, previous) =>
          watchAntigravityTurnOutcome(
            this.geminiHome,
            sessionId,
            previous as AntigravityTurnOutcomeWatcher | undefined,
          ),
        classifyTurnError: (rawMessage, opts) => classifyAntigravityErrorText(rawMessage, opts),
        onBrokenSession: (sessionId) => {
          this.markNativeSessionBroken(sessionId);
        },
      };
    });
  }

  async steerTurn(params: SteerTurnParams): Promise<void> {
    return this.runtime.steerTurn(params);
  }

  async interruptTurn(params: InterruptTurnParams): Promise<void> {
    const queued = this.authQueuedTurns.get(params.runId);
    if (queued) {
      queued.interrupted = true;
      queued.reason = params.reason ?? "user_interrupted";
      queued.abortController.abort(new Error(queued.reason));
      return;
    }
    return this.runtime.interruptTurn(params);
  }

  async respondRequest(params: RespondRequestParams): Promise<void> {
    return this.runtime.respondRequest(params);
  }

  async unloadThread(params: UnloadThreadParams): Promise<void> {
    return this.runtime.unloadThread(params);
  }

  async generateTitle(params: GenerateTitleParams): Promise<string> {
    const { auth, knownSecrets } = this.readManagedAuthWithRedaction();
    return this.runtime.generateTitle(params, async () => {
      const executable = await this.resolveExecutable();
      if (!executable) {
        return undefined;
      }
      await this.ensureSession().catch(() => {});
      return {
        executable,
        args: antigravityAcpArgs(this.geminiHome),
        cwd: this.workspaceRoot,
        env: this.buildChildEnv(auth),
        label: "agy",
        ...(knownSecrets ? { knownSecrets } : {}),
        validateInitialize: (init) => {
          if (!isSupportedAntigravityVersion(init.agentInfo?.version)) {
            throw new Error(MIN_ANTIGRAVITY_VERSION_ERROR);
          }
        },
      };
    });
  }

  async shutdown(): Promise<void> {
    return this.runtime.shutdown();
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

  private recordModelEffortObservation(
    modelId: string | undefined,
    parsed: ParsedAcpSessionConfig,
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

  private async probeUsageLimitsBestEffort(opts: {
    readonly executable: string;
    readonly version?: string;
    readonly auth?: AntigravityManagedAuth;
  }): Promise<ProviderUsageLimitsSnapshot | undefined> {
    if (this.runtime.isShuttingDown()) {
      return undefined;
    }
    const cacheKey = `${opts.auth?.method ?? "oauth"}:${opts.version ?? ""}:${opts.executable}`;
    // Skip re-probing when a prior probe reported access_denied until auth changes.
    if (this.usageAccessDenied) {
      const cached = this.usageLimitsCache.peek();
      if (cached?.unavailable?.reason === "access_denied") {
        return cached;
      }
      this.usageAccessDenied = false;
    }
    const snapshot = await this.usageLimitsCache.getOrProbe(
      () =>
        probeAntigravityUsageLimits({
          executable: opts.executable,
          ...(opts.version ? { version: opts.version } : {}),
          geminiHome: this.geminiHome,
          ...(opts.auth ? { auth: opts.auth } : {}),
          ...(this.baseEnv ? { baseEnv: this.baseEnv } : {}),
          ...(this.extraAllowedEnv ? { extraAllowedEnv: this.extraAllowedEnv } : {}),
          timeoutMs: this.usageLimitsTimeoutMs,
          signal: this.runtime.getShutdownSignal(),
          ...(this.usageExecFn ? { execFn: this.usageExecFn } : {}),
        }),
      { key: cacheKey },
    );
    if (snapshot?.unavailable?.reason === "access_denied") {
      this.usageAccessDenied = true;
    }
    return snapshot;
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
}
