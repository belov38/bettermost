#!/usr/bin/env node
import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { loadConfig, type RunnerConfig } from "./config.js";
import {
  ANTIGRAVITY_MANIFEST_BASE,
  antigravityTarget,
  ManagedCliInstaller,
  parseAntigravityManifest,
  pinnedAntigravityAsset,
  type CliReleaseAsset,
  type CliVersionsFile,
} from "./core/cliInstaller.js";
import type { HarnessDriver } from "./core/driver.js";
import {
  createFileInstallingMarker,
  machineHasWork,
  ProviderInstallationGate,
  withMachineUpdateLock,
} from "./core/installationGate.js";
import { ProcessLedger } from "./core/processLedger.js";
import {
  createAntigravityUpdater,
  createNpmCliUpdater,
  ProviderAutoUpdateCoordinator,
  resolveExecutableOnPath,
  RunnerWorkLeaseController,
  type ProviderUpdater,
} from "./core/providerAutoUpdate.js";
import { redactObject, redactSecrets, registerKnownSecret } from "./core/redact.js";
import { SessionManager } from "./core/sessionManager.js";
import { AcpRegistryDriver } from "./drivers/acpRegistry/acpRegistryDriver.js";
import {
  AntigravityDriver,
  isSupportedAntigravityVersion,
} from "./drivers/antigravity/antigravityDriver.js";
import { buildAntigravityChildEnv, resolveAntigravityHome } from "./drivers/antigravity/env.js";
import { ClaudeDriver } from "./drivers/claude/claudeDriver.js";
import { CodexDriver } from "./drivers/codex/codexDriver.js";
import { OpenCodeDriver } from "./drivers/opencode/opencodeDriver.js";
import { RunnerWsClient } from "./transport/wsClient.js";

const execFileAsync = promisify(execFile);
// Set by the image build (harness-runner/Dockerfile); "dev" outside a release image.
const RUNNER_VERSION = process.env.BETTERMOST_RUNNER_VERSION?.trim() || "dev";
const CLI_VALIDATE_TIMEOUT_MS = 10_000;
const MANIFEST_FETCH_TIMEOUT_MS = 15_000;
const STARTUP_INSTALL_RETRY_MS = 5_000;

export interface RunnerHandle {
  readonly wsClient: RunnerWsClient;
  readonly sessionManager: SessionManager;
  readonly installationGate: ProviderInstallationGate;
  readonly autoUpdateCoordinator: ProviderAutoUpdateCoordinator;
  readonly shutdown: () => Promise<void>;
}

function safeRealpath(filePath: string): string {
  try {
    return fs.realpathSync(filePath);
  } catch {
    return path.resolve(filePath);
  }
}

export function isDirectExecution(argv1: string | undefined, metaUrl: string): boolean {
  if (!argv1) {
    return false;
  }
  return safeRealpath(argv1) === safeRealpath(fileURLToPath(metaUrl));
}

function logJson(
  level: "debug" | "info" | "warn" | "error",
  message: string,
  meta?: Record<string, unknown>,
): void {
  const entry = {
    ts: new Date().toISOString(),
    level,
    msg: redactSecrets(message),
    ...(meta !== undefined ? { meta: redactObject(meta) } : {}),
  };
  process.stderr.write(`${JSON.stringify(entry)}\n`);
}

function isLinuxMusl(): boolean {
  if (process.platform !== "linux") {
    return false;
  }
  const report = process.report?.getReport() as
    | { header?: { glibcVersionRuntime?: string } }
    | undefined;
  return report?.header?.glibcVersionRuntime === undefined;
}

export async function resolveAntigravityAsset(
  channel: "pinned" | "latest",
  target: string,
  opts?: { readonly signal?: AbortSignal; readonly fetchImpl?: typeof fetch },
): Promise<CliReleaseAsset | undefined> {
  if (channel === "pinned") {
    const versionsPath = fileURLToPath(new URL("../cli-versions.json", import.meta.url));
    const parsed = JSON.parse(await fs.promises.readFile(versionsPath, "utf8")) as CliVersionsFile;
    const pinned = pinnedAntigravityAsset(parsed, target);
    if (!pinned) {
      throw new Error(
        `No pinned Antigravity CLI asset for target "${target}" (cli-versions.json packages glibc linux_amd64 and linux_arm64; use AntigravityCliChannel="latest" or set ANTIGRAVITY_BIN)`,
      );
    }
    return pinned;
  }
  const timeoutSignal = AbortSignal.timeout(MANIFEST_FETCH_TIMEOUT_MS);
  const signal = opts?.signal ? AbortSignal.any([opts.signal, timeoutSignal]) : timeoutSignal;
  const fetchFn = opts?.fetchImpl ?? fetch;
  const res = await fetchFn(`${ANTIGRAVITY_MANIFEST_BASE}/${target}.json`, { signal });
  if (!res.ok) {
    throw new Error(`manifest fetch failed with HTTP ${res.status}`);
  }
  return parseAntigravityManifest(await res.json(), target);
}

export async function startRunner(
  config: RunnerConfig,
  extraDrivers: ReadonlyArray<HarnessDriver> = [],
): Promise<RunnerHandle> {
  registerKnownSecret(config.runnerToken);

  const processLedger = await ProcessLedger.create({ stateDir: config.stateDir });
  const reaped = await processLedger.reapOrphans();
  if (reaped > 0) {
    logJson("info", "Reaped orphaned harness process groups from previous runner", { reaped });
  }

  const codexDriver = new CodexDriver({
    binaryPath: config.codexBinaryPath,
    launchArgs: config.codexLaunchArgs,
    ...(config.codexHome ? { codexHome: config.codexHome } : {}),
    workspaceRoot: config.workspaceRoot,
    processLedger,
    runnerVersion: RUNNER_VERSION,
    backgroundCompactionEnabled: config.backgroundCompactionEnabled,
    log: logJson,
  });

  const claudeDriver = new ClaudeDriver({
    binaryPath: config.claudeBin,
    claudeConfigDir: config.claudeConfigDir,
    stateDir: config.stateDir,
    workspaceRoot: config.workspaceRoot,
    backgroundCompactionEnabled: config.backgroundCompactionEnabled,
    log: logJson,
  });

  const opencodeDriver = new OpenCodeDriver({
    binaryPath: config.opencodeBin,
    opencodeHome: config.opencodeHome,
    ...(config.opencodeServerUrl ? { serverUrl: config.opencodeServerUrl } : {}),
    startTimeoutMs: config.opencodeStartTimeoutMs,
    workspaceRoot: config.workspaceRoot,
    processLedger,
    backgroundCompactionEnabled: config.backgroundCompactionEnabled,
    log: logJson,
  });

  const antigravityGeminiHome = resolveAntigravityHome(config.stateDir);
  const antigravityInstaller = new ManagedCliInstaller({
    rootDir: path.join(config.stateDir, "clis"),
    tool: "antigravity",
    validate: async (exe) => {
      const env = buildAntigravityChildEnv({ geminiHome: antigravityGeminiHome });
      await execFileAsync(exe, ["--version"], { env, timeout: CLI_VALIDATE_TIMEOUT_MS });
      await execFileAsync(exe, ["acp", "--help"], { env, timeout: CLI_VALIDATE_TIMEOUT_MS });
    },
    log: logJson,
  });

  const antigravityDriver = new AntigravityDriver({
    installer: antigravityInstaller,
    ...(config.antigravityBin ? { binaryPath: config.antigravityBin } : {}),
    stateDir: config.stateDir,
    workspaceRoot: config.workspaceRoot,
    processLedger,
    clientVersion: RUNNER_VERSION,
    log: logJson,
  });

  const acpRegistryDriver = new AcpRegistryDriver({
    stateDir: config.stateDir,
    workspaceRoot: config.workspaceRoot,
    processLedger,
    ...(config.acpAgents ? { agents: config.acpAgents } : {}),
    ...(config.acpAgentsFile ? { agentsFilePath: config.acpAgentsFile } : {}),
    ...(config.acpRegistryManifestPath
      ? { registryManifestPath: config.acpRegistryManifestPath }
      : {}),
    ...(config.acpAllowPackageRunners ? { allowPackageRunners: true } : {}),
    ...(config.acpDiscoverPath ? { discoverFromPath: true } : {}),
    clientVersion: RUNNER_VERSION,
    log: logJson,
  });

  let wsClient!: RunnerWsClient;

  const lockDir = path.join(config.stateDir, "locks");
  const installingMarker = createFileInstallingMarker(lockDir, { log: logJson });
  const installationGate = new ProviderInstallationGate({ marker: installingMarker });
  installationGate.setInstallationResolver((driverKey) => {
    switch (driverKey) {
      case "antigravity":
        return {
          provider: "antigravity",
          location: config.antigravityBin
            ? (resolveExecutableOnPath(config.antigravityBin) ?? null)
            : antigravityInstaller.toolDirectory(),
        };
      case "codex":
        return {
          provider: "codex",
          location: resolveExecutableOnPath(config.codexBinaryPath) ?? null,
        };
      case "opencode":
        return {
          provider: "opencode",
          location: resolveExecutableOnPath(config.opencodeBin) ?? null,
        };
      case "claude":
        return {
          provider: "claude",
          location: resolveExecutableOnPath(config.claudeBin) ?? null,
        };
      default:
        return null;
    }
  });

  const workLeaseController = new RunnerWorkLeaseController({
    lockDir,
    log: logJson,
  });

  const sessionManager = new SessionManager({
    environmentId: config.envId,
    workspaceRoot: config.workspaceRoot,
    stateDir: config.stateDir,
    allowInsecureHttp: config.allowInsecureWs,
    backgroundCompactionEnabled: config.backgroundCompactionEnabled,
    deltaFlushMs: config.deltaFlushMs,
    idleSessionTtlMs: config.idleSessionTtlMs,
    warmThreadTtlMs: config.warmThreadTtlMs,
    drivers: [
      codexDriver,
      claudeDriver,
      opencodeDriver,
      antigravityDriver,
      acpRegistryDriver,
      ...extraDrivers,
    ],
    installationGate,
    onActiveWorkChange: (active) => {
      workLeaseController.setActive(active);
    },
    sink: {
      sendRunEvent: (payload) => wsClient.sendRunEvent(payload),
      sendRunlessEvent: (payload) => wsClient.sendRunlessEvent(payload),
      sendProviderAuthProgress: (payload) => wsClient.sendProviderAuthProgress(payload),
    },
    log: logJson,
  });

  wsClient = new RunnerWsClient({
    url: config.bettermostUrl,
    runnerToken: config.runnerToken,
    environmentId: config.envId,
    runnerVersion: RUNNER_VERSION,
    workspaceRoot: config.workspaceRoot,
    podName: config.podName,
    ...(config.nodeName ? { nodeName: config.nodeName } : {}),
    heartbeatMs: config.heartbeatMs,
    getProviders: () => sessionManager.probeProviders(),
    getHeartbeatState: () => sessionManager.getHeartbeatState(),
    onServerFrame: (frame) => sessionManager.handleServerFrame(frame),
    onDisconnect: () => sessionManager.handleDisconnect(),
    onBackpressure: (info) => {
      logJson(info.overflow ? "error" : "warn", "Runner WSS replay buffer backpressure", {
        runId: info.runId,
        kind: info.kind,
        overflow: info.overflow,
        bufferedBytes: info.bufferedBytes,
        maxBufferedBytes: info.maxBufferedBytes,
      });
      if (info.overflow) {
        void sessionManager.handleBufferOverflow(info.runId);
      }
    },
    log: logJson,
  });

  let shuttingDown = false;
  const shutdownAbort = new AbortController();

  const agyTarget = !config.antigravityBin
    ? antigravityTarget(process.platform, process.arch, isLinuxMusl())
    : undefined;

  const updaters: ProviderUpdater[] = [
    createNpmCliUpdater({
      driverKind: "codex",
      packageName: "@openai/codex",
      binaryPath: config.codexBinaryPath,
    }),
    createNpmCliUpdater({
      driverKind: "opencode",
      packageName: "opencode-ai",
      binaryPath: config.opencodeBin,
    }),
    createNpmCliUpdater({
      driverKind: "claude",
      packageName: "@anthropic-ai/claude-code",
      binaryPath: config.claudeBin,
    }),
  ];
  if (agyTarget) {
    updaters.push(
      createAntigravityUpdater({
        installer: antigravityInstaller,
        target: agyTarget,
        channel: config.antigravityCliChannel,
        resolveLatestAsset: (target, signal) =>
          resolveAntigravityAsset("latest", target, { ...(signal ? { signal } : {}) }),
        isSupportedVersion: isSupportedAntigravityVersion,
      }),
    );
  }

  const autoUpdateCoordinator = new ProviderAutoUpdateCoordinator({
    enabled: config.autoUpdateProviders,
    installationGate,
    updaters,
    hasActiveWork: () => sessionManager.hasActiveTurns(),
    prepareForUpdate: (driverKind) => sessionManager.prepareDriverForUpdate(driverKind),
    onAfterUpdate: async (driverKind) => {
      if (shuttingDown) {
        return;
      }
      await sessionManager.probeAndPublish([driverKind]);
    },
    lockDir,
    stateFilePath: path.join(config.stateDir, "provider-auto-update.json"),
    log: logJson,
  });

  let startupInstallRetryTimer: ReturnType<typeof setTimeout> | undefined;

  const shutdown = async (): Promise<void> => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    if (startupInstallRetryTimer) {
      clearTimeout(startupInstallRetryTimer);
      startupInstallRetryTimer = undefined;
    }
    shutdownAbort.abort(new Error("runner shutdown"));
    logJson("info", "Shutting down bettermost-runner");
    await autoUpdateCoordinator.stop();
    await wsClient.stop();
    await sessionManager.shutdown();
    await workLeaseController.stop();
  };

  if (agyTarget) {
    const agyToolDir = antigravityInstaller.toolDirectory();
    const agyLockKey = `antigravity:${agyToolDir}`;

    const scheduleStartupRetry = () => {
      if (shuttingDown || startupInstallRetryTimer) {
        return;
      }
      startupInstallRetryTimer = setTimeout(() => {
        startupInstallRetryTimer = undefined;
        if (!shuttingDown) {
          void runStartupAntigravityInstall();
        }
      }, STARTUP_INSTALL_RETRY_MS);
      startupInstallRetryTimer.unref?.();
    };

    const runStartupAntigravityInstall = async (): Promise<void> => {
      if (shuttingDown) {
        return;
      }
      // Preserve the enabled 24h soak policy on restart: when auto-updates are enabled on the
      // `latest` channel and a usable managed binary already exists, defer replacement to the
      // scheduled coordinator instead of bypassing soak at startup. Keep immediate bootstrap
      // when no usable executable exists, and preserve pinned startup reconciliation.
      if (config.autoUpdateProviders && config.antigravityCliChannel === "latest") {
        const [existingExe, existingVersion] = await Promise.all([
          antigravityInstaller.currentExecutable(),
          antigravityInstaller.currentVersion(),
        ]);
        if (existingExe && isSupportedAntigravityVersion(existingVersion)) {
          return;
        }
      }
      // Defer startup install whenever local or sibling runners have active turns (preserving
      // startup install for pinned configurations, which do not run a scheduled updater).
      if (sessionManager.hasActiveTurns() || (await machineHasWork(lockDir))) {
        scheduleStartupRetry();
        return;
      }
      let outcome: "installed" | "deferred" = "deferred";
      try {
        outcome = await withMachineUpdateLock(
          agyLockKey,
          (lockSignal) =>
            installationGate.update(
              ["antigravity"],
              async () => {
                // Re-check sibling work AFTER publishing the installing marker (Dekker protocol).
                if (
                  shuttingDown ||
                  lockSignal.aborted ||
                  sessionManager.hasActiveTurns() ||
                  (await machineHasWork(lockDir))
                ) {
                  return "deferred" as const;
                }
                await sessionManager.prepareDriverForUpdate("antigravity");
                await antigravityInstaller.ensureFrom(
                  async () => {
                    if (shuttingDown || lockSignal.aborted || antigravityDriver.hasActiveTurns()) {
                      throw new Error(
                        "Antigravity CLI installation skipped while runner is busy or shutting down",
                      );
                    }
                    return resolveAntigravityAsset(config.antigravityCliChannel, agyTarget, {
                      signal: lockSignal,
                    });
                  },
                  lockSignal,
                );
                return "installed" as const;
              },
              {
                installation: {
                  provider: "antigravity",
                  location: agyToolDir,
                },
                signal: lockSignal,
                waitForSiblingExecutions: false,
              },
            ),
          {
            directory: lockDir,
            signal: shutdownAbort.signal,
            log: logJson,
          },
        );
      } catch (err) {
        if (shuttingDown) {
          return;
        }
        logJson("warn", "Background Antigravity CLI installation failed", {
          channel: config.antigravityCliChannel,
          target: agyTarget,
          error: err instanceof Error ? err.message : String(err),
        });
        void sessionManager.probeAndPublish(["antigravity"]).catch((probeErr) => {
          if (shuttingDown) {
            return;
          }
          logJson("warn", "Failed to publish Antigravity provider snapshot after CLI install", {
            error: probeErr instanceof Error ? probeErr.message : String(probeErr),
          });
        });
        return;
      }

      if (shuttingDown) {
        return;
      }
      if (outcome === "deferred") {
        scheduleStartupRetry();
        return;
      }
      void sessionManager.probeAndPublish(["antigravity"]).catch((err) => {
        if (shuttingDown) {
          return;
        }
        logJson("warn", "Failed to publish Antigravity provider snapshot after CLI install", {
          error: err instanceof Error ? err.message : String(err),
        });
      });
    };

    void runStartupAntigravityInstall();
  }

  autoUpdateCoordinator.start();

  wsClient.start();
  logJson("info", "bettermost-runner started", {
    url: config.bettermostUrl,
    envId: config.envId,
    podName: config.podName || undefined,
    workspaceRoot: config.workspaceRoot,
    autoUpdateProviders: config.autoUpdateProviders,
  });

  return { wsClient, sessionManager, installationGate, autoUpdateCoordinator, shutdown };
}

async function main(): Promise<void> {
  registerKnownSecret(process.env.BETTERMOST_RUNNER_TOKEN);
  const config = loadConfig(process.env);
  const handle = await startRunner(config);

  const onSignal = (signal: NodeJS.Signals) => {
    logJson("info", `Received ${signal}, initiating graceful shutdown`);
    void handle
      .shutdown()
      .then(() => process.exit(0))
      .catch((err) => {
        logJson("error", "Error during graceful shutdown", {
          error: err instanceof Error ? err.message : String(err),
        });
        process.exit(1);
      });
  };

  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
}

if (isDirectExecution(process.argv[1], import.meta.url)) {
  main().catch((err) => {
    logJson("error", "Fatal bettermost-runner startup error", {
      error: err instanceof Error ? err.message : String(err),
    });
    process.exit(1);
  });
}
