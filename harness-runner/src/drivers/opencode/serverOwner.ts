import * as crypto from "node:crypto";
import * as fs from "node:fs/promises";
import * as net from "node:net";

import type { ProcessLedger, TrackedProcessHandle } from "../../core/processLedger.js";
import { redactSecrets, registerKnownSecret } from "../../core/redact.js";
import { OpenCodeClient } from "./client.js";
import { buildOpenCodeChildEnv } from "./env.js";

export interface OpenCodeServerConnection {
  readonly baseUrl: string;
  readonly password?: string;
  readonly version?: string;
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

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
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

  async ensureRunning(): Promise<OpenCodeServerConnection> {
    if (this.disposed) {
      throw new Error("OpenCodeServerOwner has been disposed");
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

  async dispose(): Promise<void> {
    this.disposed = true;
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
      const envPassword = (this.baseEnv ?? process.env).OPENCODE_SERVER_PASSWORD?.trim() || undefined;
      if (envPassword) {
        registerKnownSecret(envPassword);
      }
      const client = new OpenCodeClient({
        baseUrl: this.externalServerUrl,
        ...(envPassword ? { password: envPassword } : {}),
      });
      const health = await client.health();
      if (!health.healthy) {
        throw new Error(`External OpenCode server at ${this.externalServerUrl} reported unhealthy`);
      }
      const conn: OpenCodeServerConnection = {
        baseUrl: this.externalServerUrl,
        ...(envPassword ? { password: envPassword } : {}),
        ...(health.version ? { version: health.version } : {}),
        external: true,
        client,
      };
      this.activeConnection = conn;
      return conn;
    }

    await fs.mkdir(this.workspaceRoot, { recursive: true });
    if (this.opencodeHome) {
      await fs.mkdir(this.opencodeHome, { recursive: true });
    }

    const port = await allocateLoopbackPort();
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
      String(port),
    ];

    const handle = await this.processLedger.spawn(this.binaryPath, args, {
      cwd: this.workspaceRoot,
      env: childEnv,
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stderrTail = "";
    handle.child.stdout?.resume();
    handle.child.stderr?.setEncoding("utf8");
    handle.child.stderr?.on("data", (chunk: string) => {
      stderrTail = `${stderrTail}${chunk}`.slice(-MAX_STDERR_CHARS);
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

    const baseUrl = `http://127.0.0.1:${port}`;
    const client = new OpenCodeClient({ baseUrl, password: serverPassword });

    try {
      const version = await this.waitForHealth(client, () => earlyExitError);

      handle.child.removeListener("exit", onEarlyExit);
      handle.child.removeListener("error", onEarlyError);

      if (this.disposed) {
        await handle.stop().catch(() => {});
        throw new Error("OpenCodeServerOwner disposed during startup");
      }

      const conn: OpenCodeServerConnection = {
        baseUrl,
        password: serverPassword,
        ...(version ? { version } : {}),
        external: false,
        client,
      };

      this.activeHandle = handle;
      this.activeConnection = conn;

      handle.child.once("exit", (code, signal) => {
        this.handleProcessExit(handle, code, signal, stderrTail);
      });

      this.log?.("info", "OpenCode local server ready", {
        port,
        version,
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
    client: OpenCodeClient,
    getEarlyExitError: () => Error | undefined,
  ): Promise<string | undefined> {
    const deadline = Date.now() + this.startTimeoutMs;
    let lastError: unknown;

    while (Date.now() < deadline) {
      const earlyErr = getEarlyExitError();
      if (earlyErr) {
        throw earlyErr;
      }
      if (this.disposed) {
        throw new Error("OpenCodeServerOwner disposed while waiting for health");
      }

      try {
        const controller = new AbortController();
        const remainingMs = Math.max(200, Math.min(2_000, deadline - Date.now()));
        const timer = setTimeout(() => controller.abort(), remainingMs);
        try {
          const health = await client.health(controller.signal);
          if (health.healthy) {
            return health.version;
          }
        } finally {
          clearTimeout(timer);
        }
      } catch (err) {
        lastError = err;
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
