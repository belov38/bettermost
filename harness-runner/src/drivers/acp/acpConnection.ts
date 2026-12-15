// Portions adapted from T3 Code (https://github.com/pingdotgg/t3code @ c267843e39, MIT License, Copyright (c) T3 Tools).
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
import { redactSecrets } from "../../core/redact.js";

const KILL_GRACE_MS = 3_000;
const ACP_STDERR_TAIL_MAX_CHARS = 4_096;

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
  /** Returns the sanitized tail of stderr emitted so far. */
  getStderrTail(): string;
  /** SIGTERM to the process group, then SIGKILL after 3s. Idempotent. */
  close(): Promise<void>;
}

export interface OpenAcpConnectionOptions {
  readonly executable: string;
  readonly args: ReadonlyArray<string>;
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  /** Configured ClientApp (handlers for session/update, request_permission, ...). */
  readonly client: ClientApp;
  readonly processLedger?: ProcessLedger;
  readonly clientName?: string;
  readonly clientVersion?: string;
  /** Human-readable label for diagnostic messages (defaults to "acp"). */
  readonly label?: string;
  /** Extra dynamic secrets to redact from diagnostic stderr tails. */
  readonly knownSecrets?: ReadonlyArray<string>;
  /** Receives each stderr line; stderr never reaches the JSON-RPC parser. */
  readonly onStderr?: (line: string) => void;
  /** Optional abort signal to cancel startup / initialize and terminate the child cleanly. */
  readonly signal?: AbortSignal;
}

export function appendAcpStderrTail(current: string, line: string): string {
  const next = current.length === 0 ? line : `${current}\n${line}`;
  return next.length <= ACP_STDERR_TAIL_MAX_CHARS
    ? next
    : next.slice(-ACP_STDERR_TAIL_MAX_CHARS);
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

export async function openAcpConnection(
  opts: OpenAcpConnectionOptions,
): Promise<AcpConnectionHandle> {
  const label = opts.label?.trim() || "acp";
  if (opts.signal?.aborted) {
    throw opts.signal.reason instanceof Error
      ? opts.signal.reason
      : new Error(`${label} connection aborted before spawn`);
  }

  const args = [...opts.args];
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

  let stderrTail = "";
  let stderrClosed: Promise<void> = Promise.resolve();
  if (child.stderr) {
    const lines = createInterface({ input: child.stderr });
    stderrClosed = new Promise<void>((resolve) => {
      lines.once("close", () => resolve());
    });
    lines.on("line", (line) => {
      stderrTail = appendAcpStderrTail(stderrTail, line);
      opts.onStderr?.(line);
    });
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
          reject(reason instanceof Error ? reason : new Error(`${label} connection aborted`));
        };
        if (opts.signal!.aborted) {
          rejectWithReason();
          return;
        }
        onAbort = rejectWithReason;
        opts.signal!.addEventListener("abort", onAbort, { once: true });
      })
    : undefined;

  const getStderrTail = (): string => redactSecrets(stderrTail, opts.knownSecrets).trim();

  try {
    const races: Array<Promise<InitializeResponse>> = [
      connection.agent.request("initialize", {
        protocolVersion: 1,
        clientInfo: {
          name: opts.clientName ?? "bettermost",
          version: opts.clientVersion ?? "0.1.0",
        },
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
        },
      }),
      exited.then(() => {
        const tail = getStderrTail();
        const detail = tail ? `: ${tail.slice(-400)}` : "";
        throw new Error(`${label} exited before completing ACP initialize${detail}`);
      }),
    ];
    if (abortedPromise) races.push(abortedPromise);
    const initialize = await Promise.race(races);
    return { connection, initialize, exited, getStderrTail, close };
  } catch (err) {
    await close();
    if (!opts.signal?.aborted) {
      await Promise.race([
        stderrClosed,
        new Promise<void>((resolve) => setTimeout(resolve, 150)),
      ]);
      const tail = getStderrTail();
      const rawMsg = err instanceof Error ? err.message : String(err);
      if (tail) {
        const detail = tail.slice(-400);
        if (
          rawMsg === "ACP connection closed" ||
          /\bEPIPE\b|\bEOF\b/i.test(rawMsg) ||
          (rawMsg.includes("exited before completing ACP initialize") && !rawMsg.includes(detail))
        ) {
          throw new Error(`${label} exited before completing ACP initialize: ${detail}`);
        }
      }
    }
    throw err;
  } finally {
    if (onAbort && opts.signal) {
      opts.signal.removeEventListener("abort", onAbort);
    }
  }
}
