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
import { ProcessLedger } from "./core/processLedger.js";
import { redactObject, redactSecrets, registerKnownSecret } from "./core/redact.js";
import { SessionManager } from "./core/sessionManager.js";
import { AcpRegistryDriver } from "./drivers/acpRegistry/acpRegistryDriver.js";
import { AntigravityDriver } from "./drivers/antigravity/antigravityDriver.js";
import { buildAntigravityChildEnv, resolveAntigravityHome } from "./drivers/antigravity/env.js";
import { ClaudeDriver } from "./drivers/claude/claudeDriver.js";
import { CodexDriver } from "./drivers/codex/codexDriver.js";
import { OpenCodeDriver } from "./drivers/opencode/opencodeDriver.js";
import { RunnerWsClient } from "./transport/wsClient.js";

const execFileAsync = promisify(execFile);
const RUNNER_VERSION = "0.1.0";
const CLI_VALIDATE_TIMEOUT_MS = 10_000;
const MANIFEST_FETCH_TIMEOUT_MS = 15_000;

export interface RunnerHandle {
  readonly wsClient: RunnerWsClient;
  readonly sessionManager: SessionManager;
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
    log: logJson,
  });

  const claudeDriver = new ClaudeDriver({
    binaryPath: config.claudeBin,
    claudeConfigDir: config.claudeConfigDir,
    stateDir: config.stateDir,
    workspaceRoot: config.workspaceRoot,
    log: logJson,
  });

  const opencodeDriver = new OpenCodeDriver({
    binaryPath: config.opencodeBin,
    opencodeHome: config.opencodeHome,
    ...(config.opencodeServerUrl ? { serverUrl: config.opencodeServerUrl } : {}),
    startTimeoutMs: config.opencodeStartTimeoutMs,
    workspaceRoot: config.workspaceRoot,
    processLedger,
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

  const sessionManager = new SessionManager({
    environmentId: config.envId,
    workspaceRoot: config.workspaceRoot,
    stateDir: config.stateDir,
    allowInsecureHttp: config.allowInsecureWs,
    deltaFlushMs: config.deltaFlushMs,
    drivers: [
      codexDriver,
      claudeDriver,
      opencodeDriver,
      antigravityDriver,
      acpRegistryDriver,
      ...extraDrivers,
    ],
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
  const shutdown = async (): Promise<void> => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    shutdownAbort.abort(new Error("runner shutdown"));
    logJson("info", "Shutting down bettermost-runner");
    await wsClient.stop();
    await sessionManager.shutdown();
  };

  if (!config.antigravityBin) {
    const target = antigravityTarget(process.platform, process.arch, isLinuxMusl());
    if (target && !shuttingDown && !antigravityDriver.hasActiveTurns()) {
      const installPromise = antigravityInstaller.ensureFrom(
        async () => {
          if (shuttingDown || antigravityDriver.hasActiveTurns()) {
            throw new Error("Antigravity CLI installation skipped while runner is busy or shutting down");
          }
          return resolveAntigravityAsset(config.antigravityCliChannel, target, {
            signal: shutdownAbort.signal,
          });
        },
        shutdownAbort.signal,
      );
      void installPromise
        .catch((err) => {
          if (shuttingDown) {
            return;
          }
          logJson("warn", "Background Antigravity CLI installation failed", {
            channel: config.antigravityCliChannel,
            target,
            error: err instanceof Error ? err.message : String(err),
          });
        })
        .finally(() => {
          if (shuttingDown) {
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
        });
    }
  }

  wsClient.start();
  logJson("info", "bettermost-runner started", {
    url: config.bettermostUrl,
    envId: config.envId,
    podName: config.podName || undefined,
    workspaceRoot: config.workspaceRoot,
  });

  return { wsClient, sessionManager, shutdown };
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
