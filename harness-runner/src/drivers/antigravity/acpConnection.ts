import { spawn as nodeSpawn, type ChildProcess } from "node:child_process";
import { createInterface } from "node:readline";
import { Writable } from "node:stream";

import {
  ndJsonStream,
  type ClientApp,
  type ClientConnection,
  type InitializeResponse,
} from "@agentclientprotocol/sdk";

import type { ProcessLedger, TrackedProcessHandle } from "../../core/processLedger.js";
import { antigravityAcpArgs } from "./env.js";

const KILL_GRACE_MS = 3_000;

export interface AcpProcessExitInfo {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
}

export interface AcpConnectionHandle {
  /** SDK 2.x connection; call agent methods through `connection.agent`. */
  readonly connection: ClientConnection;
  readonly initialize: InitializeResponse;
  /** Resolves when the child process exits with its exit code and signal. */
  readonly exited: Promise<AcpProcessExitInfo>;
  /** SIGTERM to the process group, then SIGKILL after 3s. Idempotent. */
  close(): Promise<void>;
}

export interface OpenAgyConnectionOptions {
  readonly executable: string;
  readonly geminiHome: string;
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  /** Configured ClientApp (handlers for session/update, request_permission, ...). */
  readonly client: ClientApp;
  readonly processLedger?: ProcessLedger;
  readonly login?: boolean;
  readonly clientVersion?: string;
  /** Receives each stderr line; stderr never reaches the JSON-RPC parser. */
  readonly onStderr?: (line: string) => void;
  /** Optional abort signal to cancel startup / initialize and terminate the child cleanly. */
  readonly signal?: AbortSignal;
}

function hasExited(child: ChildProcess): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

function signalGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  try {
    if (child.pid) process.kill(-child.pid, signal);
  } catch {
    try {
      child.kill(signal);
    } catch {
      // already gone
    }
  }
}

function createJsonLineStream(stdout: NodeJS.ReadableStream): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  let rl: ReturnType<typeof createInterface> | undefined;
  let closed = false;
  return new ReadableStream<Uint8Array>({
    start(controller) {
      const safeClose = () => {
        if (closed) return;
        closed = true;
        try {
          controller.close();
        } catch {
          // already closed or cancelled
        }
      };
      rl = createInterface({ input: stdout, crlfDelay: Infinity });
      rl.on("line", (line) => {
        if (closed) return;
        const trimmed = line.trim();
        if (!trimmed.startsWith("{")) {
          return;
        }
        try {
          controller.enqueue(encoder.encode(`${trimmed}\n`));
        } catch {
          closed = true;
          rl?.close();
        }
      });
      rl.on("close", safeClose);
      stdout.on("error", (err) => {
        if (closed) return;
        closed = true;
        try {
          controller.error(err);
        } catch {
          // already closed or cancelled
        }
      });
    },
    cancel() {
      closed = true;
      rl?.close();
    },
  });
}

export async function openAgyConnection(
  opts: OpenAgyConnectionOptions,
): Promise<AcpConnectionHandle> {
  if (opts.signal?.aborted) {
    throw opts.signal.reason instanceof Error
      ? opts.signal.reason
      : new Error("agy connection aborted before spawn");
  }
  const args = antigravityAcpArgs(opts.geminiHome, opts.login ? { login: true } : undefined);
  const spawnOptions = {
    cwd: opts.cwd,
    env: opts.env,
    stdio: ["pipe", "pipe", "pipe"] as ["pipe", "pipe", "pipe"],
  };

  let tracked: TrackedProcessHandle | undefined;
  let child: ChildProcess;
  if (opts.processLedger) {
    tracked = await opts.processLedger.spawn(opts.executable, args, spawnOptions);
    child = tracked.child;
  } else {
    child = nodeSpawn(opts.executable, args, { ...spawnOptions, detached: true });
    await new Promise<void>((resolve, reject) => {
      child.once("spawn", () => resolve());
      child.once("error", reject);
    });
  }

  const exited = new Promise<AcpProcessExitInfo>((resolve) => {
    if (hasExited(child)) {
      resolve({ code: child.exitCode, signal: child.signalCode });
    } else {
      child.once("exit", (code, signal) => resolve({ code, signal }));
    }
  });
  // Pipe errors (EPIPE after the agent dies) surface through the connection closing.
  child.stdin?.on("error", () => {});
  child.stdout?.on("error", () => {});

  if (child.stderr) {
    const lines = createInterface({ input: child.stderr });
    lines.on("line", (line) => opts.onStderr?.(line));
  }

  let closing: Promise<void> | undefined;
  const connection = opts.client.connect(
    ndJsonStream(
      Writable.toWeb(child.stdin!) as WritableStream<Uint8Array>,
      createJsonLineStream(child.stdout!),
    ),
  );

  const isGroupAlive = (): boolean => {
    if (!child.pid) return !hasExited(child);
    try {
      process.kill(-child.pid, 0);
      return true;
    } catch (err) {
      return (err as NodeJS.ErrnoException | undefined)?.code !== "ESRCH";
    }
  };

  const close = (): Promise<void> => {
    closing ??= (async () => {
      try {
        connection.close();
      } catch {
        // ignore
      }
      if (!hasExited(child)) {
        // While the ChildProcess has not exited, its PID/PGID cannot be recycled, so
        // signaling directly works even if a wrapper script exec'd another binary.
        signalGroup(child, "SIGTERM");
        let timer: NodeJS.Timeout | undefined;
        const timedOut = await Promise.race([
          exited.then(() => false),
          new Promise<boolean>((resolve) => {
            timer = setTimeout(() => resolve(true), KILL_GRACE_MS);
          }),
        ]);
        clearTimeout(timer);
        if (timedOut) {
          signalGroup(child, "SIGKILL");
          await exited;
        }
      }
      if (tracked) {
        // Stop any surviving descendants in the process group before removing the ledger record.
        await tracked.stop(KILL_GRACE_MS);
        return;
      }
      if (isGroupAlive()) {
        signalGroup(child, "SIGTERM");
        const deadline = Date.now() + KILL_GRACE_MS;
        while (isGroupAlive() && Date.now() < deadline) {
          await new Promise<void>((resolve) => setTimeout(resolve, 50));
        }
        if (isGroupAlive()) {
          signalGroup(child, "SIGKILL");
        }
      }
    })();
    return closing;
  };

  let onAbort: (() => void) | undefined;
  const abortedPromise = opts.signal
    ? new Promise<never>((_, reject) => {
        const rejectWithReason = () => {
          const reason = opts.signal?.reason;
          reject(reason instanceof Error ? reason : new Error("agy connection aborted"));
        };
        if (opts.signal!.aborted) {
          rejectWithReason();
          return;
        }
        onAbort = rejectWithReason;
        opts.signal!.addEventListener("abort", onAbort, { once: true });
      })
    : undefined;

  try {
    const races: Array<Promise<InitializeResponse>> = [
      connection.agent.request("initialize", {
        protocolVersion: 1,
        clientInfo: { name: "bettermost", version: opts.clientVersion ?? "0.1.0" },
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
        },
      }),
      exited.then(() => {
        throw new Error("agy exited before completing ACP initialize");
      }),
    ];
    if (abortedPromise) races.push(abortedPromise);
    const initialize = await Promise.race(races);
    return { connection, initialize, exited, close };
  } catch (err) {
    await close();
    throw err;
  } finally {
    if (onAbort && opts.signal) {
      opts.signal.removeEventListener("abort", onAbort);
    }
  }
}
