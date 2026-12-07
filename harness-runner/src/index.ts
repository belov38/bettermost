#!/usr/bin/env node
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

import { loadConfig, type RunnerConfig } from "./config.js";
import type { HarnessDriver } from "./core/driver.js";
import { ProcessLedger } from "./core/processLedger.js";
import { redactObject, redactSecrets, registerKnownSecret } from "./core/redact.js";
import { SessionManager } from "./core/sessionManager.js";
import { ClaudeDriver } from "./drivers/claude/claudeDriver.js";
import { CodexDriver } from "./drivers/codex/codexDriver.js";
import { OpenCodeDriver } from "./drivers/opencode/opencodeDriver.js";
import { RunnerWsClient } from "./transport/wsClient.js";

const RUNNER_VERSION = "0.1.0";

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

  let wsClient!: RunnerWsClient;

  const sessionManager = new SessionManager({
    environmentId: config.envId,
    workspaceRoot: config.workspaceRoot,
    stateDir: config.stateDir,
    allowInsecureHttp: config.allowInsecureWs,
    deltaFlushMs: config.deltaFlushMs,
    drivers: [codexDriver, claudeDriver, opencodeDriver, ...extraDrivers],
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
  const shutdown = async (): Promise<void> => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    logJson("info", "Shutting down bettermost-runner");
    await wsClient.stop();
    await sessionManager.shutdown();
  };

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
