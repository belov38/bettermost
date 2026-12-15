import * as crypto from "node:crypto";
import * as fs from "node:fs/promises";
import * as net from "node:net";

import type { ProcessLedger, TrackedProcessHandle } from "../../core/processLedger.js";
import { redactSecrets, registerKnownSecret } from "../../core/redact.js";
import { OpenCodeClient, type OpenCodeApiVersion } from "./client.js";
import { buildOpenCodeChildEnv, resolveOpenCodeXdgDirs } from "./env.js";

export interface OpenCodeServerConnection {
  readonly baseUrl: string;
  readonly password?: string;
  readonly version?: string;
  readonly apiVersion: OpenCodeApiVersion;
  readonly external: boolean;
  readonly client: OpenCodeClient;
}

export interface OpenCodeServerOwnerOptions {
  readonly binaryPath: string;
  readonly launchArgsPrefix?: ReadonlyArray<string>;
  readonly workspaceRoot: string;
  readonly processLedger: ProcessLedger;
  readonly serverUrl?: string;
  readonly opencodeHome?: string;
  readonly startTimeoutMs?: number;
  readonly baseEnv?: NodeJS.ProcessEnv;
  readonly extraAllowedEnv?: ReadonlyArray<string>;
  readonly onUnexpectedExit?: (error: Error) => void;
  readonly log?: (
    level: "debug" | "info" | "warn" | "error",
    message: string,
    meta?: Record<string, unknown>,
  ) => void;
}

const DEFAULT_START_TIMEOUT_MS = 15_000;
const HEALTH_POLL_INTERVAL_MS = 100;
const MAX_STDERR_CHARS = 4_096;
const MAX_LOCAL_START_ATTEMPTS = 3;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseListeningUrl(output: string): string | undefined {
  const match = /listening on\s+(https?:\/\/127\.0\.0\.1:\d+)/i.exec(output);
  return match?.[1]?.replace(/\/+$/, "");
}

function allocateLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        server.close(() => reject(new Error("Failed to allocate ephemeral TCP port")));
        return;
      }
      const { port } = addr;
      server.close((closeErr) => {
        if (closeErr) {
          reject(closeErr);
        } else {
          resolve(port);
        }
      });
    });
  });
}

export class OpenCodeServerOwner {
  private readonly binaryPath: string;
  private readonly launchArgsPrefix: ReadonlyArray<string>;
  private readonly workspaceRoot: string;
  private readonly processLedger: ProcessLedger;
  private readonly externalServerUrl?: string;
  private readonly opencodeHome?: string;
  private readonly startTimeoutMs: number;
  private readonly baseEnv?: NodeJS.ProcessEnv;
  private readonly extraAllowedEnv?: ReadonlyArray<string>;
  private readonly onUnexpectedExit?: (error: Error) => void;
  private readonly log?: OpenCodeServerOwnerOptions["log"];

  private activeConnection: OpenCodeServerConnection | undefined;
  private activeHandle: TrackedProcessHandle | undefined;
  private startPromise: Promise<OpenCodeServerConnection> | undefined;
  private stopIdlePromise: Promise<void> | undefined;
  private disposed = false;

  constructor(options: OpenCodeServerOwnerOptions) {
    this.binaryPath = options.binaryPath || "opencode";
    this.launchArgsPrefix = options.launchArgsPrefix ?? [];
    this.workspaceRoot = options.workspaceRoot;
    this.processLedger = options.processLedger;
    this.externalServerUrl = options.serverUrl?.trim().replace(/\/+$/, "") || undefined;
    this.opencodeHome = options.opencodeHome;
    this.startTimeoutMs = Math.max(1_000, options.startTimeoutMs ?? DEFAULT_START_TIMEOUT_MS);
    this.baseEnv = options.baseEnv;
    this.extraAllowedEnv = options.extraAllowedEnv;
    this.onUnexpectedExit = options.onUnexpectedExit;
    this.log = options.log;
  }

  getRunningConnection(): OpenCodeServerConnection | undefined {
    if (this.activeConnection && (this.activeConnection.external || this.isLocalHandleAlive())) {
      return this.activeConnection;
    }
    return undefined;
  }

  getActiveHandle(): TrackedProcessHandle | undefined {
    return this.isLocalHandleAlive() ? this.activeHandle : undefined;
  }

  isStarting(): boolean {
    return this.startPromise !== undefined;
  }

  async ensureRunning(): Promise<OpenCodeServerConnection> {
    if (this.disposed) {
      throw new Error("OpenCodeServerOwner has been disposed");
    }

    while (this.stopIdlePromise) {
      await this.stopIdlePromise.catch(() => {});
      if (this.disposed) {
        throw new Error("OpenCodeServerOwner has been disposed");
      }
    }

    const running = this.getRunningConnection();
    if (running) {
      return running;
    }

    if (this.startPromise) {
      return this.startPromise;
    }

    this.startPromise = this.startInternal().finally(() => {
      this.startPromise = undefined;
    });

    return this.startPromise;
  }

  async stopIdle(expectedHandle?: TrackedProcessHandle): Promise<boolean> {
    if (this.disposed || this.externalServerUrl) {
      return true;
    }
    if (this.startPromise) {
      return false;
    }
    const handle = this.activeHandle;
    if (!handle) {
      return true;
    }
    if (expectedHandle && handle !== expectedHandle) {
      return false;
    }
    this.activeHandle = undefined;
    this.activeConnection = undefined;
    const stopTask = handle.stop().catch(() => {});
    this.stopIdlePromise = stopTask;
    try {
      await stopTask;
    } finally {
      if (this.stopIdlePromise === stopTask) {
        this.stopIdlePromise = undefined;
      }
    }
    return true;
  }

  async recycle(): Promise<void> {
    if (this.disposed || this.externalServerUrl) {
      return;
    }
    if (this.stopIdlePromise) {
      await this.stopIdlePromise.catch(() => {});
    }
    const inflightStart = this.startPromise;
    if (inflightStart) {
      await inflightStart.catch(() => {});
    }
    const handle = this.activeHandle;
    this.activeHandle = undefined;
    this.activeConnection = undefined;

    if (handle) {
      await handle.stop().catch(() => {});
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    if (this.stopIdlePromise) {
      await this.stopIdlePromise.catch(() => {});
    }
    const inflightStart = this.startPromise;
    if (inflightStart) {
      await inflightStart.catch(() => {});
    }
    const handle = this.activeHandle;
    this.activeHandle = undefined;
    this.activeConnection = undefined;

    if (handle) {
      await handle.stop().catch(() => {});
    }
  }

  private isLocalHandleAlive(): boolean {
    const child = this.activeHandle?.child;
    return Boolean(child && child.exitCode === null && child.signalCode === null);
  }

  private async startInternal(): Promise<OpenCodeServerConnection> {
    if (this.externalServerUrl) {
      const env = this.baseEnv ?? process.env;
      const envPassword =
        env.OPENCODE_PASSWORD?.trim() || env.OPENCODE_SERVER_PASSWORD?.trim() || undefined;
      if (envPassword) {
        registerKnownSecret(envPassword);
      }
      const client = new OpenCodeClient({
        baseUrl: this.externalServerUrl,
        ...(envPassword ? { password: envPassword } : {}),
      });
      const health = await client.detectHealth();
      if (!health.healthy) {
        throw new Error(`External OpenCode server at ${this.externalServerUrl} reported unhealthy`);
      }
      const conn: OpenCodeServerConnection = {
        baseUrl: this.externalServerUrl,
        ...(envPassword ? { password: envPassword } : {}),
        ...(health.version ? { version: health.version } : {}),
        apiVersion: health.apiVersion ?? client.getApiVersion(),
        external: true,
        client,
      };
      this.activeConnection = conn;
      return conn;
    }

    await fs.mkdir(this.workspaceRoot, { recursive: true });
    if (this.opencodeHome) {
      const xdg = resolveOpenCodeXdgDirs(this.opencodeHome);
      await Promise.all([
        fs.mkdir(this.opencodeHome, { recursive: true }),
        fs.mkdir(xdg.data, { recursive: true }),
        fs.mkdir(xdg.config, { recursive: true }),
        fs.mkdir(xdg.state, { recursive: true }),
        fs.mkdir(xdg.cache, { recursive: true }),
      ]);
    }

    // Attempt 1 uses `--port 0` (zero port race!) and parses the bound URL from stdout/stderr;
    // retries allocate a fresh ephemeral port if a server fails on port 0 or hits EADDRINUSE (#20).
    let lastError: unknown;
    for (let attempt = 1; attempt <= MAX_LOCAL_START_ATTEMPTS; attempt++) {
      if (this.disposed) {
        throw new Error("OpenCodeServerOwner disposed during startup");
      }
      const requestedPort = attempt === 1 ? 0 : await allocateLoopbackPort();
      try {
        return await this.spawnAndVerifyLocal(requestedPort);
      } catch (err) {
        lastError = err;
        const msg = err instanceof Error ? err.message : String(err);
        const retryable =
          attempt < MAX_LOCAL_START_ATTEMPTS &&
          (requestedPort === 0 || /EADDRINUSE|address already in use|exited before becoming ready/i.test(msg));
        if (!retryable) {
          throw err;
        }
        this.log?.("warn", "Retrying OpenCode local server launch on fresh port", {
          attempt,
          error: redactSecrets(msg),
        });
      }
    }

    throw lastError instanceof Error
      ? lastError
      : new Error("Failed to start local OpenCode server");
  }

  private async spawnAndVerifyLocal(requestedPort: number): Promise<OpenCodeServerConnection> {
    const serverPassword = crypto.randomBytes(32).toString("hex");
    registerKnownSecret(serverPassword);

    const childEnv = buildOpenCodeChildEnv({
      ...(this.baseEnv ? { sourceEnv: this.baseEnv } : {}),
      ...(this.opencodeHome ? { opencodeHome: this.opencodeHome } : {}),
      serverPassword,
      ...(this.extraAllowedEnv ? { extraAllowedEnv: this.extraAllowedEnv } : {}),
    });

    const args = [
      ...this.launchArgsPrefix,
      "serve",
      "--hostname",
      "127.0.0.1",
      "--port",
      String(requestedPort),
    ];

    const handle = await this.processLedger.spawn(this.binaryPath, args, {
      cwd: this.workspaceRoot,
      env: childEnv,
      stdio: ["ignore", "pipe", "pipe"],
    });

    let detectedUrl: string | undefined =
      requestedPort > 0 ? `http://127.0.0.1:${requestedPort}` : undefined;
    let stdoutTail = "";
    let stderrTail = "";

    handle.child.stdout?.setEncoding("utf8");
    handle.child.stdout?.on("data", (chunk: string) => {
      stdoutTail = `${stdoutTail}${chunk}`.slice(-MAX_STDERR_CHARS);
      if (!detectedUrl) {
        const parsed = parseListeningUrl(stdoutTail);
        if (parsed) detectedUrl = parsed;
      }
    });
    handle.child.stderr?.setEncoding("utf8");
    handle.child.stderr?.on("data", (chunk: string) => {
      stderrTail = `${stderrTail}${chunk}`.slice(-MAX_STDERR_CHARS);
      if (!detectedUrl) {
        const parsed = parseListeningUrl(stderrTail);
        if (parsed) detectedUrl = parsed;
      }
    });

    let earlyExitError: Error | undefined;
    const onEarlyExit = (code: number | null, signal: NodeJS.Signals | null) => {
      const detail = stderrTail.trim();
      earlyExitError = new Error(
        `OpenCode server exited before becoming ready (code=${String(code)}, signal=${String(signal)})${detail ? `: ${redactSecrets(detail)}` : ""}`,
      );
    };
    const onEarlyError = (err: Error) => {
      earlyExitError = err;
    };
    handle.child.once("exit", onEarlyExit);
    handle.child.once("error", onEarlyError);

    try {
      const ready = await this.waitForHealth(
        () => detectedUrl,
        serverPassword,
        () => earlyExitError,
      );

      handle.child.removeListener("exit", onEarlyExit);
      handle.child.removeListener("error", onEarlyError);

      if (this.disposed) {
        await handle.stop().catch(() => {});
        throw new Error("OpenCodeServerOwner disposed during startup");
      }

      const conn: OpenCodeServerConnection = {
        baseUrl: ready.baseUrl,
        password: serverPassword,
        ...(ready.version ? { version: ready.version } : {}),
        apiVersion: ready.apiVersion,
        external: false,
        client: ready.client,
      };

      this.activeHandle = handle;
      this.activeConnection = conn;

      handle.child.once("exit", (code, signal) => {
        this.handleProcessExit(handle, code, signal, stderrTail);
      });

      this.log?.("info", "OpenCode local server ready", {
        url: ready.baseUrl,
        version: ready.version,
        apiVersion: ready.apiVersion,
        pgid: handle.pgid,
      });

      return conn;
    } catch (err) {
      handle.child.removeListener("exit", onEarlyExit);
      handle.child.removeListener("error", onEarlyError);
      await handle.stop(500).catch(() => {});
      throw err;
    }
  }

  private async waitForHealth(
    getBaseUrl: () => string | undefined,
    serverPassword: string,
    getEarlyExitError: () => Error | undefined,
  ): Promise<{
    readonly baseUrl: string;
    readonly version?: string;
    readonly apiVersion: OpenCodeApiVersion;
    readonly client: OpenCodeClient;
  }> {
    const deadline = Date.now() + this.startTimeoutMs;
    let lastError: unknown;
    let client: OpenCodeClient | undefined;
    let clientUrl: string | undefined;

    while (Date.now() < deadline) {
      const earlyErr = getEarlyExitError();
      if (earlyErr) {
        throw earlyErr;
      }
      if (this.disposed) {
        throw new Error("OpenCodeServerOwner disposed while waiting for health");
      }

      const baseUrl = getBaseUrl();
      if (baseUrl) {
        if (!client || clientUrl !== baseUrl) {
          clientUrl = baseUrl;
          client = new OpenCodeClient({ baseUrl, password: serverPassword });
        }
        try {
          const controller = new AbortController();
          const remainingMs = Math.max(200, Math.min(2_000, deadline - Date.now()));
          const timer = setTimeout(() => controller.abort(), remainingMs);
          try {
            const health = await client.detectHealth(controller.signal);
            if (health.healthy) {
              return {
                baseUrl,
                ...(health.version ? { version: health.version } : {}),
                apiVersion: health.apiVersion ?? client.getApiVersion(),
                client,
              };
            }
          } finally {
            clearTimeout(timer);
          }
        } catch (err) {
          lastError = err;
        }
      }

      await sleep(HEALTH_POLL_INTERVAL_MS);
    }

    const earlyErr = getEarlyExitError();
    if (earlyErr) {
      throw earlyErr;
    }

    throw new Error(
      `Timed out waiting for OpenCode server readiness after ${this.startTimeoutMs}ms${
        lastError instanceof Error ? ` (${redactSecrets(lastError.message)})` : ""
      }`,
    );
  }

  private handleProcessExit(
    exitedHandle: TrackedProcessHandle,
    code: number | null,
    signal: NodeJS.Signals | null,
    stderrTail: string,
  ): void {
    if (this.activeHandle !== exitedHandle) {
      return;
    }
    this.activeHandle = undefined;
    this.activeConnection = undefined;
    void exitedHandle.stop(500).catch(() => {});

    if (this.disposed) {
      return;
    }

    const detail = stderrTail.trim();
    const error = new Error(
      `OpenCode server process exited unexpectedly (code=${String(code)}, signal=${String(signal)})${detail ? `: ${redactSecrets(detail)}` : ""}`,
    );
    this.log?.("warn", "OpenCode local server exited unexpectedly", {
      code,
      signal,
    });
    this.onUnexpectedExit?.(error);
  }
}
