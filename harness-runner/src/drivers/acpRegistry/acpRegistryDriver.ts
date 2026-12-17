// Portions adapted from T3 Code (https://github.com/pingdotgg/t3code @ c267843e39, MIT License, Copyright (c) T3 Tools).
import * as fs from "node:fs/promises";
import * as path from "node:path";

import { ClientApp } from "@agentclientprotocol/sdk";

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
import { redactSecrets } from "../../core/redact.js";
import type { AgentInteractionMode } from "../../protocol/types.js";
import {
  AcpTurnRuntime,
  buildAcpPromptBlocks,
  findPlanModeId,
  isEnoentError,
  isUnauthenticatedAcpError,
  parseAcpSessionConfig,
  raceWithAbort,
  type AcpConnectionHandle,
  type AcpLogFn,
  type AcpSpawnSpec,
} from "../acp/index.js";
import {
  buildAcpRegistryChildEnv,
  parseAcpAgentsConfig,
  resolveExecutableInPath,
  WELL_KNOWN_LOCAL_ACP_AGENTS,
  type AcpRegistryAgentConfig,
} from "./config.js";
import {
  buildRegistryLaunchIdentity,
  detectLinuxLibc,
  loadLocalAcpRegistryManifest,
  resolveAcpRegistryDistribution,
  resolveAcpRegistryPlatformTarget,
  resolveManagedRegistryBinaryPath,
  type AcpRegistryIndex,
  type LinuxLibcKind,
} from "./manifest.js";
import { AcpRegistryProbeCache } from "./probeCache.js";
import {
  devinAnswerablePermissionOptions,
  normalizeDevinSessionUpdate,
  normalizeDevinToolCall,
  resolveAcpQuirkProfile,
} from "./quirks.js";

const DEFAULT_PROBE_TIMEOUT_MS = 15_000;

export const ACP_REGISTRY_DRIVER_CAPABILITIES: DriverCapabilities = {
  supportsMultipleProviderThreadsPerSession: true,
  supportsSteer: true,
  supportsInterrupt: true,
  supportsPlanMode: false,
  supportsApprovals: true,
  supportsUserInput: false,
  supportsReasoning: true,
  supportsResume: true,
  supportsAttachments: false,
  supportsBackgroundCompaction: false,
  runtimeModes: ["approval-required", "auto-accept-edits", "full-access"],
  interactionModes: ["default"],
};

export interface AcpRegistryDriverOptions {
  readonly stateDir: string;
  readonly workspaceRoot: string;
  readonly processLedger: ProcessLedger;
  /** Explicitly configured ACP agents (highest priority). */
  readonly agents?: ReadonlyArray<AcpRegistryAgentConfig>;
  /** Optional JSON file containing an array of AcpRegistryAgentConfig entries. */
  readonly agentsFilePath?: string;
  /** Optional local ACP Registry v1 manifest file (`registry.json`). */
  readonly registryManifestPath?: string;
  /** Directory holding pre-installed managed registry binaries (default: `<stateDir>/tools`). */
  readonly toolsDir?: string;
  /**
   * Explicitly opt in to launching exact-pinned `npx`/`uvx` registry distributions.
   * Defaults to `false` to prevent unexpected package downloads without admin approval.
   */
  readonly allowPackageRunners?: boolean;
  /**
   * Explicitly opt in to discovering well-known ACP CLIs (`copilot`, `devin`, `kimi`, `gemini`)
   * already installed on `PATH`. Defaults to `false`.
   */
  readonly discoverFromPath?: boolean;
  readonly platform?: NodeJS.Platform;
  readonly arch?: NodeJS.Architecture;
  readonly linuxLibc?: LinuxLibcKind;
  readonly baseEnv?: NodeJS.ProcessEnv;
  readonly clientVersion?: string;
  readonly interruptGraceMs?: number;
  readonly probeTimeoutMs?: number;
  readonly titleTimeoutMs?: number;
  readonly now?: () => number;
  readonly log?: AcpLogFn;
}

type ResolvedAgentLaunch =
  | {
      readonly ok: true;
      readonly displayName: string;
      readonly executable: string;
      readonly args: ReadonlyArray<string>;
      readonly env: NodeJS.ProcessEnv;
      readonly knownSecrets: ReadonlyArray<string>;
      readonly launchIdentity: string;
      readonly manifestVersion?: string;
    }
  | {
      readonly ok: false;
      readonly status: "unavailable" | "error";
      readonly displayName: string;
      readonly version?: string;
      readonly detail: string;
    };

export class AcpRegistryDriver implements HarnessDriver {
  readonly driverKind = "acp" as const;
  readonly capabilities: DriverCapabilities = ACP_REGISTRY_DRIVER_CAPABILITIES;

  private readonly stateDir: string;
  private readonly workspaceRoot: string;
  private readonly processLedger: ProcessLedger;
  private readonly configuredAgents: ReadonlyArray<AcpRegistryAgentConfig>;
  private readonly agentsFilePath?: string;
  private readonly registryManifestPath?: string;
  private readonly toolsDir: string;
  private readonly allowPackageRunners: boolean;
  private readonly discoverFromPath: boolean;
  private readonly platform: NodeJS.Platform;
  private readonly arch: NodeJS.Architecture;
  private readonly linuxLibc: LinuxLibcKind | undefined;
  private readonly baseEnv?: NodeJS.ProcessEnv;
  private readonly clientVersion?: string;
  private readonly probeTimeoutMs: number;
  private readonly now: () => number;
  private readonly log?: AcpLogFn;
  private readonly runtime: AcpTurnRuntime;
  private readonly probeCache = new AcpRegistryProbeCache();

  constructor(options: AcpRegistryDriverOptions) {
    this.stateDir = path.resolve(options.stateDir);
    this.workspaceRoot = path.resolve(options.workspaceRoot);
    this.processLedger = options.processLedger;
    this.configuredAgents = options.agents ?? [];
    this.agentsFilePath = options.agentsFilePath?.trim() || undefined;
    this.registryManifestPath = options.registryManifestPath?.trim() || undefined;
    this.toolsDir = path.resolve(options.toolsDir ?? path.join(this.stateDir, "tools"));
    this.allowPackageRunners = options.allowPackageRunners ?? false;
    this.discoverFromPath = options.discoverFromPath ?? false;
    this.platform = options.platform ?? process.platform;
    this.arch = options.arch ?? process.arch;
    this.linuxLibc = options.linuxLibc ?? detectLinuxLibc(this.platform);
    this.baseEnv = options.baseEnv;
    this.clientVersion = options.clientVersion;
    this.probeTimeoutMs = Math.max(50, options.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS);
    this.now = options.now ?? (() => Date.now());
    this.log = options.log;
    this.runtime = new AcpTurnRuntime({
      label: "ACP",
      errorCodePrefix: "acp",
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
  }

  hasActiveTurns(): boolean {
    return this.runtime.hasActiveTurns();
  }

  async hasPendingBackgroundWork(): Promise<boolean> {
    // ACP Registry spawns a fresh ACP process per turn and closes it in finalizeTurn().
    return false;
  }

  async releaseIdleSession(): Promise<boolean> {
    if (this.hasActiveTurns() || this.runtime.hasInflightOpens()) {
      return false;
    }
    await this.runtime.awaitPendingCloses();
    return true;
  }

  invalidateProbeCache(agentId?: string): void {
    this.probeCache.invalidate(agentId);
  }

  async probe(): Promise<ProviderSnapshot> {
    const snapshots = await this.probeAll();
    if (snapshots.length > 0) {
      return snapshots[0]!;
    }
    return {
      driverKind: "acp",
      instanceKey: "default",
      displayName: "ACP",
      enabled: false,
      status: "unavailable",
      authStatus: "unknown",
      capabilities: this.capabilities,
      models: [],
      updatedAt: this.now(),
    };
  }

  async probeAll(opts?: { readonly force?: boolean }): Promise<ReadonlyArray<ProviderSnapshot>> {
    const agents = await this.loadEffectiveAgents();
    if (agents.length === 0) {
      return [];
    }
    const manifest = await this.loadManifestIfNeeded(agents);
    return Promise.all(
      agents.map((agent) => this.probeSingleAgent(agent, manifest, opts?.force ?? false)),
    );
  }

  async startTurn(
    params: StartTurnParams,
  ): Promise<{ readonly nativeThreadId?: string; readonly nativeTurnId?: string }> {
    if (this.runtime.isShuttingDown()) {
      throw new Error("ACP Registry driver is shutting down");
    }

    return this.runtime.startTurn(params, async () => {
      await this.ensureSession();
      const agent = await this.resolveTargetAgent(params.instanceKey);
      if (!agent.enabled) {
        throw new Error(`ACP agent "${agent.id}" is disabled`);
      }
      const manifest = await this.loadManifestIfNeeded([agent]);
      const launch = await this.resolveAgentLaunch(agent, manifest);
      if (!launch.ok) {
        throw new Error(launch.detail);
      }
      return this.buildSpawnSpec(agent, launch, params.cwd);
    });
  }

  async steerTurn(params: SteerTurnParams): Promise<void> {
    return this.runtime.steerTurn(params);
  }

  async interruptTurn(params: InterruptTurnParams): Promise<void> {
    return this.runtime.interruptTurn(params);
  }

  async respondRequest(params: RespondRequestParams): Promise<void> {
    return this.runtime.respondRequest(params);
  }

  async unloadThread(params: UnloadThreadParams): Promise<void> {
    return this.runtime.unloadThread(params);
  }

  async generateTitle(params: GenerateTitleParams): Promise<string> {
    return this.runtime.generateTitle(params, async () => {
      const agent = await this.resolveTargetAgent(params.instanceKey).catch(() => undefined);
      if (!agent || !agent.enabled) {
        return undefined;
      }
      const manifest = await this.loadManifestIfNeeded([agent]);
      const launch = await this.resolveAgentLaunch(agent, manifest);
      if (!launch.ok) {
        return undefined;
      }
      await this.ensureSession().catch(() => {});
      return this.buildSpawnSpec(agent, launch, this.workspaceRoot);
    });
  }

  async shutdown(): Promise<void> {
    return this.runtime.shutdown();
  }

  private buildSpawnSpec(
    agent: AcpRegistryAgentConfig,
    launch: Extract<ResolvedAgentLaunch, { readonly ok: true }>,
    cwd: string,
  ): AcpSpawnSpec {
    const quirk = resolveAcpQuirkProfile(agent.quirks, agent.id, launch.executable);
    return {
      executable: launch.executable,
      args: launch.args,
      cwd,
      env: launch.env,
      label: agent.id,
      ...(launch.knownSecrets.length > 0 ? { knownSecrets: launch.knownSecrets } : {}),
      // Advertise ACP plan support so registry agents such as MiniMax Code emit their plan before review.
      clientCapabilities: { plan: {} },
      reopenOnUnsupportedResume: true,
      defaultSupportsReasoning: false,
      ...(agent.supportsAttachments !== false
        ? {
            buildPromptBlocks: ({ text, attachments, initialize }) =>
              buildAcpPromptBlocks(
                text,
                attachments,
                initialize.agentCapabilities?.promptCapabilities,
              ),
          }
        : {}),
      ...(quirk === "devin"
        ? {
            normalizeNotification: normalizeDevinSessionUpdate,
            normalizeToolCall: normalizeDevinToolCall,
            filterPermissionOptions: devinAnswerablePermissionOptions,
          }
        : {}),
    };
  }

  private async loadEffectiveAgents(): Promise<ReadonlyArray<AcpRegistryAgentConfig>> {
    const byId = new Map<string, AcpRegistryAgentConfig>();

    for (const agent of this.configuredAgents) {
      byId.set(agent.id, agent);
    }

    if (this.agentsFilePath) {
      try {
        const raw = await fs.readFile(this.agentsFilePath, "utf8");
        const fromFile = parseAcpAgentsConfig(raw, this.platform);
        for (const agent of fromFile) {
          if (!byId.has(agent.id)) {
            byId.set(agent.id, agent);
          }
        }
      } catch (err) {
        if (!isEnoentError(err)) {
          this.log?.("warn", "Failed to load ACP agents config file", {
            path: this.agentsFilePath,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    }

    if (this.discoverFromPath) {
      const env = this.baseEnv ?? process.env;
      for (const candidate of WELL_KNOWN_LOCAL_ACP_AGENTS) {
        if (byId.has(candidate.id)) continue;
        const resolved = resolveExecutableInPath(candidate.command, env, this.platform);
        if (!resolved) continue;
        byId.set(candidate.id, {
          id: candidate.id,
          displayName: candidate.displayName,
          source: "local",
          command: resolved,
          args: candidate.args,
          env: {},
          allowedEnv: candidate.allowedEnv,
          enabled: true,
          quirks: candidate.quirks,
        });
      }
    }

    return [...byId.values()];
  }

  private async resolveTargetAgent(instanceKey?: string): Promise<AcpRegistryAgentConfig> {
    const agents = await this.loadEffectiveAgents();
    if (agents.length === 0) {
      throw new Error("No ACP Registry agents are configured on this runner");
    }
    const trimmedKey = instanceKey?.trim();
    if (trimmedKey && trimmedKey !== "default") {
      const exact = agents.find((a) => a.id === trimmedKey);
      if (!exact) {
        throw new Error(`ACP agent "${trimmedKey}" is not configured on this runner`);
      }
      return exact;
    }
    if (agents.length === 1) {
      return agents[0]!;
    }
    throw new Error(
      `Multiple ACP agents are configured (${agents.map((a) => a.id).join(", ")}); specify instance_key`,
    );
  }

  private async loadManifestIfNeeded(
    agents: ReadonlyArray<AcpRegistryAgentConfig>,
  ): Promise<AcpRegistryIndex | undefined> {
    if (!agents.some((a) => a.source === "registry")) {
      return undefined;
    }
    const candidatePath =
      this.registryManifestPath ?? path.join(this.stateDir, "acp-registry", "registry.json");
    try {
      return await loadLocalAcpRegistryManifest(candidatePath);
    } catch (err) {
      this.log?.("warn", "Failed to load local ACP Registry manifest", {
        path: candidatePath,
        error: err instanceof Error ? err.message : String(err),
      });
      return undefined;
    }
  }

  private async resolveAgentLaunch(
    agent: AcpRegistryAgentConfig,
    manifest: AcpRegistryIndex | undefined,
  ): Promise<ResolvedAgentLaunch> {
    const sourceEnv = this.baseEnv ?? process.env;

    if (agent.source === "local") {
      const command = agent.command;
      if (!command) {
        return {
          ok: false,
          status: "error",
          displayName: agent.displayName,
          detail: `ACP agent "${agent.id}" is missing a local command`,
        };
      }
      const executable = resolveExecutableInPath(command, sourceEnv, this.platform);
      if (!executable) {
        return {
          ok: false,
          status: "unavailable",
          displayName: agent.displayName,
          detail: `ACP executable "${command}" was not found`,
        };
      }
      const { env, knownSecrets } = buildAcpRegistryChildEnv({
        sourceEnv,
        allowedEnv: agent.allowedEnv,
        agentEnv: agent.env,
      });
      const launchIdentity = buildRegistryLaunchIdentity({
        distributionKind: "local",
        command: executable,
        args: agent.args,
        env,
        displayName: agent.displayName,
        ...(agent.supportsPlanMode !== undefined ? { supportsPlanMode: agent.supportsPlanMode } : {}),
        ...(agent.supportsAttachments !== undefined
          ? { supportsAttachments: agent.supportsAttachments }
          : {}),
      });
      return {
        ok: true,
        displayName: agent.displayName,
        executable,
        args: agent.args,
        env,
        knownSecrets,
        launchIdentity,
      };
    }

    // source === "registry"
    const registryId = agent.registryAgentId ?? agent.id;
    const manifestAgent = manifest?.agents.find((entry) => entry.id === registryId);
    if (!manifestAgent) {
      return {
        ok: false,
        status: "unavailable",
        displayName: agent.displayName,
        detail: `ACP Registry agent "${registryId}" was not found in the local registry manifest`,
      };
    }
    const displayName = agent.displayName !== agent.id ? agent.displayName : manifestAgent.name;
    const platformTarget = resolveAcpRegistryPlatformTarget(
      this.platform,
      this.arch,
      this.linuxLibc,
    );
    const dist = resolveAcpRegistryDistribution({
      agent: manifestAgent,
      preference: agent.distribution ?? "auto",
      platformTarget,
      commandOverride: Boolean(agent.commandOverride),
    });
    if (!dist) {
      return {
        ok: false,
        status: "unavailable",
        displayName,
        version: manifestAgent.version,
        detail: `ACP Registry agent "${registryId}" has no compatible distribution for ${platformTarget ?? `${this.platform}-${this.arch}`}`,
      };
    }

    let executable: string | undefined;
    let launchArgs: ReadonlyArray<string>;

    if (agent.commandOverride) {
      executable = resolveExecutableInPath(agent.commandOverride, sourceEnv, this.platform);
      if (!executable) {
        return {
          ok: false,
          status: "unavailable",
          displayName,
          version: manifestAgent.version,
          detail: `Configured commandOverride "${agent.commandOverride}" for "${agent.id}" was not found`,
        };
      }
      launchArgs = [...dist.args, ...agent.args];
    } else if (dist.kind === "binary") {
      if (!dist.binaryTarget || !dist.binaryPlatformKey) {
        return {
          ok: false,
          status: "unavailable",
          displayName,
          version: manifestAgent.version,
          detail: `ACP Registry agent "${registryId}" binary metadata is incomplete`,
        };
      }
      executable = await resolveManagedRegistryBinaryPath({
        toolsDir: this.toolsDir,
        agent: manifestAgent,
        platformKey: dist.binaryPlatformKey,
        binaryTarget: dist.binaryTarget,
      });
      if (!executable) {
        return {
          ok: false,
          status: "unavailable",
          displayName,
          version: manifestAgent.version,
          detail: `ACP Registry binary for "${registryId}" (${manifestAgent.version}, ${dist.binaryPlatformKey}) is not installed in ${this.toolsDir}`,
        };
      }
      launchArgs = [...dist.args, ...agent.args];
    } else {
      // npx or uvx distribution
      if (!this.allowPackageRunners) {
        return {
          ok: false,
          status: "unavailable",
          displayName,
          version: manifestAgent.version,
          detail: `ACP Registry ${dist.kind} runner for "${registryId}" is disabled; set BM_ACP_ALLOW_PACKAGE_RUNNERS=true or provide a local binary`,
        };
      }
      const runnerCmd = dist.kind === "npx" ? "npx" : "uvx";
      executable = resolveExecutableInPath(runnerCmd, sourceEnv, this.platform);
      if (!executable) {
        return {
          ok: false,
          status: "unavailable",
          displayName,
          version: manifestAgent.version,
          detail: `Required package runner "${runnerCmd}" for "${registryId}" was not found on PATH`,
        };
      }
      launchArgs =
        dist.kind === "npx"
          ? ["--yes", dist.packageName!, ...dist.args, ...agent.args]
          : [dist.packageName!, ...dist.args, ...agent.args];
    }

    const { env, knownSecrets } = buildAcpRegistryChildEnv({
      sourceEnv,
      allowedEnv: agent.allowedEnv,
      distributionEnv: dist.env,
      agentEnv: agent.env,
    });
    const launchIdentity = buildRegistryLaunchIdentity({
      version: manifestAgent.version,
      distributionKind: dist.kind,
      command: executable,
      args: launchArgs,
      env,
      displayName,
      ...(agent.supportsPlanMode !== undefined ? { supportsPlanMode: agent.supportsPlanMode } : {}),
      ...(agent.supportsAttachments !== undefined
        ? { supportsAttachments: agent.supportsAttachments }
        : {}),
      ...(dist.packageName ? { packageName: dist.packageName } : {}),
      ...(dist.binaryTarget ? { binaryTarget: dist.binaryTarget } : {}),
    });

    return {
      ok: true,
      displayName,
      executable,
      args: launchArgs,
      env,
      knownSecrets,
      launchIdentity,
      manifestVersion: manifestAgent.version,
    };
  }

  private async probeSingleAgent(
    agent: AcpRegistryAgentConfig,
    manifest: AcpRegistryIndex | undefined,
    force: boolean,
  ): Promise<ProviderSnapshot> {
    const now = this.now();
    if (this.runtime.isShuttingDown() || !agent.enabled) {
      return {
        driverKind: "acp",
        instanceKey: agent.id,
        displayName: agent.displayName,
        enabled: agent.enabled,
        status: "unavailable",
        authStatus: "unknown",
        capabilities: this.capabilities,
        models: [],
        updatedAt: now,
      };
    }

    const launch = await this.resolveAgentLaunch(agent, manifest);
    if (!launch.ok) {
      this.probeCache.invalidate(agent.id);
      return {
        driverKind: "acp",
        instanceKey: agent.id,
        displayName: launch.displayName,
        enabled: true,
        status: launch.status,
        ...(launch.version ? { version: launch.version } : {}),
        error: launch.detail,
        authStatus: "unknown",
        capabilities: this.capabilities,
        models: [],
        updatedAt: now,
      };
    }

    if (!force) {
      const cached = this.probeCache.get(agent.id, launch.launchIdentity, now);
      if (cached) {
        return cached.snapshot;
      }
    }

    const probeGeneration = this.probeCache.getGeneration(agent.id);

    await this.ensureSession().catch(() => {});
    const probeAbort = new AbortController();
    const probeTimer = setTimeout(() => {
      probeAbort.abort(new Error(`ACP probe for "${agent.id}" timed out`));
    }, this.probeTimeoutMs);
    const combinedSignal = AbortSignal.any([this.runtime.getShutdownSignal(), probeAbort.signal]);

    let handle: AcpConnectionHandle | undefined;
    try {
      handle = await this.runtime.openTrackedConnection({
        executable: launch.executable,
        args: launch.args,
        cwd: this.workspaceRoot,
        env: launch.env,
        client: new ClientApp(),
        processLedger: this.processLedger,
        signal: combinedSignal,
        label: agent.id,
        ...(launch.knownSecrets.length > 0 ? { knownSecrets: launch.knownSecrets } : {}),
        ...(this.clientVersion ? { clientVersion: this.clientVersion } : {}),
        onStderr: (line) => {
          this.log?.("debug", `${agent.id} probe stderr`, {
            agentId: agent.id,
            line: redactSecrets(line, launch.knownSecrets),
          });
        },
      });
      if (this.runtime.isShuttingDown()) {
        return {
          driverKind: "acp",
          instanceKey: agent.id,
          displayName: launch.displayName,
          enabled: true,
          status: "unavailable",
          authStatus: "unknown",
          capabilities: this.capabilities,
          models: [],
          updatedAt: this.now(),
        };
      }
      this.runtime.trackAuxiliaryHandle(handle);

      const version = handle.initialize.agentInfo?.version ?? launch.manifestVersion;
      const initCaps = handle.initialize.agentCapabilities as
        | { loadSession?: boolean; sessionCapabilities?: { resume?: unknown; load?: unknown } }
        | undefined;
      const supportsResume =
        initCaps?.loadSession === true ||
        initCaps?.sessionCapabilities?.load !== undefined ||
        initCaps?.sessionCapabilities?.resume !== undefined;

      try {
        const sessionRes = await raceWithAbort(
          handle.connection.agent.request("session/new", {
            cwd: this.workspaceRoot,
            mcpServers: [],
          }),
          combinedSignal,
        );
        const parsed = parseAcpSessionConfig(sessionRes, { defaultSupportsReasoning: false });
        const hasPlanMode = agent.supportsPlanMode ?? findPlanModeId(parsed) !== undefined;
        const interactionModes: AgentInteractionMode[] = hasPlanMode
          ? ["default", "plan"]
          : ["default"];
        const promptCaps = handle.initialize.agentCapabilities?.promptCapabilities;
        const agentAcceptsAttachments =
          promptCaps?.image === true ||
          promptCaps?.audio === true ||
          promptCaps?.embeddedContext === true;
        const supportsAttachments =
          agent.supportsAttachments === false ? false : agentAcceptsAttachments;
        const capabilities: DriverCapabilities = {
          ...this.capabilities,
          supportsPlanMode: hasPlanMode,
          supportsResume,
          supportsAttachments,
          interactionModes,
        };
        const snapshot: ProviderSnapshot = {
          driverKind: "acp",
          instanceKey: agent.id,
          displayName: launch.displayName,
          enabled: true,
          status: "ready",
          ...(version ? { version } : {}),
          authStatus: "authenticated",
          capabilities,
          models: parsed.models,
          updatedAt: this.now(),
        };
        this.probeCache.recordSuccess({
          agentId: agent.id,
          launchIdentity: launch.launchIdentity,
          snapshot,
          now: snapshot.updatedAt,
          expectedGeneration: probeGeneration,
        });
        return snapshot;
      } catch (err) {
        this.probeCache.invalidate(agent.id);
        if (isUnauthenticatedAcpError(err)) {
          return {
            driverKind: "acp",
            instanceKey: agent.id,
            displayName: launch.displayName,
            enabled: true,
            status: "ready",
            ...(version ? { version } : {}),
            authStatus: "unauthenticated",
            capabilities: {
              ...this.capabilities,
              supportsResume,
            },
            models: [],
            updatedAt: this.now(),
          };
        }
        const errorMsg = redactSecrets(
          err instanceof Error ? err.message : String(err),
          launch.knownSecrets,
        );
        this.log?.("warn", `ACP session/new failed during probe for "${agent.id}"`, {
          agentId: agent.id,
          error: errorMsg,
        });
        return {
          driverKind: "acp",
          instanceKey: agent.id,
          displayName: launch.displayName,
          enabled: true,
          status: "error",
          ...(version ? { version } : {}),
          error: errorMsg,
          authStatus: probeAbort.signal.aborted ? "unknown" : "error",
          capabilities: this.capabilities,
          models: [],
          updatedAt: this.now(),
        };
      }
    } catch (err) {
      this.probeCache.invalidate(agent.id);
      if (isEnoentError(err)) {
        return {
          driverKind: "acp",
          instanceKey: agent.id,
          displayName: launch.displayName,
          enabled: true,
          status: "unavailable",
          authStatus: "unknown",
          capabilities: this.capabilities,
          models: [],
          updatedAt: this.now(),
        };
      }
      const errorMsg = redactSecrets(
        err instanceof Error ? err.message : String(err),
        launch.knownSecrets,
      );
      this.log?.("warn", `ACP connection failed during probe for "${agent.id}"`, {
        agentId: agent.id,
        error: errorMsg,
      });
      return {
        driverKind: "acp",
        instanceKey: agent.id,
        displayName: launch.displayName,
        enabled: true,
        status: "error",
        error: errorMsg,
        authStatus: "unknown",
        capabilities: this.capabilities,
        models: [],
        updatedAt: this.now(),
      };
    } finally {
      clearTimeout(probeTimer);
      if (handle) {
        this.runtime.untrackAuxiliaryHandle(handle);
        await this.runtime.trackClose(handle);
      }
    }
  }
}
