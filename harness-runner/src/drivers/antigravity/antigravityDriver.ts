// Portions adapted from T3 Code (https://github.com/pingdotgg/t3code @ c267843e39, MIT License, Copyright (c) T3 Tools).
import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";

import {
  ClientApp,
  type LoadSessionResponse,
  type NewSessionResponse,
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
import { redactSecrets, registerKnownSecret } from "../../core/redact.js";
import type {
  AgentProviderAuthStatus,
  ProviderAuthSource,
  ProviderAuthUpstreamInfo,
} from "../../protocol/types.js";
import {
  AcpTurnRuntime,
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

const MIN_ANTIGRAVITY_VERSION = [1, 5, 1] as const;
export const MIN_ANTIGRAVITY_VERSION_ERROR = "Antigravity 1.5.1+ required";
const DEFAULT_PROBE_TIMEOUT_MS = 15_000;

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

export type AntigravityLogFn = AcpLogFn;
export type AntigravityApprovalDecision = AcpApprovalDecision;
export type AntigravityPermissionMode = AcpPermissionMode;

export const mapAntigravityPermissionMode = mapAcpPermissionMode;
export const selectAntigravityPermissionOutcome = selectAcpPermissionOutcome;

export function parseAntigravitySessionConfig(
  response: NewSessionResponse | LoadSessionResponse,
): ParsedAcpSessionConfig {
  return parseAcpSessionConfig(response, { defaultSupportsReasoning: true });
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
  readonly interruptGraceMs?: number;
  readonly probeTimeoutMs?: number;
  readonly titleTimeoutMs?: number;
  readonly log?: AntigravityLogFn;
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
  private readonly probeTimeoutMs: number;
  private readonly log?: AntigravityLogFn;
  private readonly runtime: AcpTurnRuntime;

  private lastResolvedExecutable: string | undefined;
  private authExclusivePromise: Promise<void> | undefined;
  private readonly authQueuedTurns = new Map<
    string,
    { interrupted: boolean; reason?: string; abortController: AbortController }
  >();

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
    this.probeTimeoutMs = Math.max(50, options.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS);
    this.log = options.log;
    this.runtime = new AcpTurnRuntime({
      label: "Antigravity",
      errorCodePrefix: "antigravity",
      processLedger: options.processLedger,
      ...(options.clientVersion ? { clientVersion: options.clientVersion } : {}),
      ...(options.interruptGraceMs !== undefined ? { interruptGraceMs: options.interruptGraceMs } : {}),
      ...(options.titleTimeoutMs !== undefined ? { titleTimeoutMs: options.titleTimeoutMs } : {}),
      ...(options.log ? { log: options.log } : {}),
    });
  }

  setEventListener(listener: DriverEventListener): void {
    this.runtime.setEventListener(listener);
  }

  async ensureSession(): Promise<void> {
    await fs.mkdir(this.workspaceRoot, { recursive: true });
    await fs.mkdir(this.geminiHome, { recursive: true });
  }

  hasActiveTurns(): boolean {
    return this.runtime.hasActiveTurns();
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
        defaultSupportsReasoning: true,
        reopenOnUnsupportedResume: false,
        validateInitialize: (init) => {
          if (!isSupportedAntigravityVersion(init.agentInfo?.version)) {
            throw new Error(MIN_ANTIGRAVITY_VERSION_ERROR);
          }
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
}
