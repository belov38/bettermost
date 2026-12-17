// Portions adapted from T3 Code (https://github.com/pingdotgg/t3code @ c267843e39, MIT License, Copyright (c) T3 Tools).
import { spawn as nodeSpawn, type ChildProcess } from "node:child_process";
import { Writable } from "node:stream";

import {
  ndJsonStream,
  type ClientApp,
  type ClientConnection,
  type InitializeResponse,
} from "@agentclientprotocol/sdk";

import {
  trackEphemeralProcessGroup,
  type EphemeralProcessGroupHandle,
  type ProcessLedger,
  type TrackedProcessHandle,
} from "../../core/processLedger.js";
import { redactSecrets } from "../../core/redact.js";

const KILL_GRACE_MS = 3_000;
const ACP_STDERR_TAIL_MAX_CHARS = 4_096;
const MAX_ACP_STDERR_LINE_BYTES = 16_384;
const MAX_ACP_STDOUT_FRAME_BYTES = 16 * 1024 * 1024;
const MAX_ACP_STDOUT_NON_JSON_BYTES = 65_536;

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
  /** Additional ACP client capabilities merged into `initialize.clientCapabilities`. */
  readonly clientCapabilities?: Record<string, unknown>;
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

/**
 * Frames NDJSON lines from stdout on LF (with optional preceding CR) without splitting on
 * Unicode line/paragraph separators (U+2028 / U+2029) and bounds partial-frame buffering.
 */
function createJsonLineStream(
  stdout: NodeJS.ReadableStream,
  label: string,
): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  let closed = false;
  let chunks: Buffer[] = [];
  let bufferedBytes = 0;
  let discardingNonJson = false;
  let firstNonWsByte: number | undefined;

  let onData: ((chunk: Buffer | string) => void) | undefined;
  let onEnd: (() => void) | undefined;
  let onClose: (() => void) | undefined;
  let onError: ((err: Error) => void) | undefined;

  const detach = () => {
    if (onData) stdout.off("data", onData);
    if (onEnd) stdout.off("end", onEnd);
    if (onClose) stdout.off("close", onClose);
    if (onError) stdout.off("error", onError);
    chunks = [];
    bufferedBytes = 0;
  };

  const resetLine = () => {
    chunks = [];
    bufferedBytes = 0;
    discardingNonJson = false;
    firstNonWsByte = undefined;
  };

  return new ReadableStream<Uint8Array>({
    start(controller) {
      const safeClose = () => {
        if (closed) return;
        closed = true;
        detach();
        try {
          controller.close();
        } catch {
          // already closed or cancelled
        }
      };

      const safeError = (err: Error) => {
        if (closed) return;
        closed = true;
        detach();
        try {
          controller.error(err);
        } catch {
          // already closed or cancelled
        }
      };

      const emitLine = (lineBuf: Buffer) => {
        if (closed) return;
        let end = lineBuf.length;
        if (end > 0 && lineBuf[end - 1] === 0x0d) {
          end -= 1;
        }
        const trimmed = lineBuf.subarray(0, end).toString("utf8").trim();
        if (!trimmed.startsWith("{")) {
          return;
        }
        try {
          controller.enqueue(encoder.encode(`${trimmed}\n`));
        } catch {
          closed = true;
          detach();
        }
      };

      const inspectFirstNonWsByte = (segment: Buffer) => {
        if (firstNonWsByte !== undefined) return;
        for (let i = 0; i < segment.length; i += 1) {
          const b = segment[i]!;
          if (b !== 0x20 && b !== 0x09 && b !== 0x0d) {
            firstNonWsByte = b;
            return;
          }
        }
      };

      const appendSegment = (segment: Buffer): boolean => {
        if (segment.length === 0 || discardingNonJson) {
          return true;
        }
        inspectFirstNonWsByte(segment);
        const isJsonFrame = firstNonWsByte === 0x7b; // '{'
        const limit = isJsonFrame ? MAX_ACP_STDOUT_FRAME_BYTES : MAX_ACP_STDOUT_NON_JSON_BYTES;
        if (bufferedBytes + segment.length > limit) {
          if (isJsonFrame) {
            safeError(
              new Error(
                `${label} stdout JSON-RPC frame exceeded maximum size (${MAX_ACP_STDOUT_FRAME_BYTES} bytes)`,
              ),
            );
            return false;
          }
          // Non-JSON prelude/noise line: discard until the next LF without exhausting memory.
          chunks = [];
          bufferedBytes = 0;
          discardingNonJson = true;
          return true;
        }
        chunks.push(segment);
        bufferedBytes += segment.length;
        return true;
      };

      onData = (raw: Buffer | string) => {
        if (closed) return;
        const buf = typeof raw === "string" ? Buffer.from(raw, "utf8") : raw;
        let start = 0;
        while (start < buf.length && !closed) {
          const nlIdx = buf.indexOf(0x0a, start);
          if (nlIdx === -1) {
            appendSegment(buf.subarray(start));
            break;
          }
          const segment = buf.subarray(start, nlIdx);
          start = nlIdx + 1;
          if (discardingNonJson) {
            resetLine();
            continue;
          }
          if (!appendSegment(segment)) {
            return;
          }
          if (!discardingNonJson && bufferedBytes > 0) {
            const lineBuf = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, bufferedBytes);
            resetLine();
            emitLine(lineBuf);
          } else {
            resetLine();
          }
        }
      };

      onEnd = safeClose;
      onClose = safeClose;
      onError = (err) => {
        safeError(err instanceof Error ? err : new Error(String(err)));
      };

      stdout.on("data", onData);
      stdout.on("end", onEnd);
      stdout.on("close", onClose);
      stdout.on("error", onError);
    },
    cancel() {
      closed = true;
      detach();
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
  let ephemeralGroup: EphemeralProcessGroupHandle | undefined;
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
    ephemeralGroup = trackEphemeralProcessGroup(child);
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

  let stderrTail = "";
  let stderrClosed: Promise<void> = Promise.resolve();
  if (child.stderr) {
    const stderr = child.stderr;
    stderrClosed = new Promise<void>((resolve) => {
      let settled = false;
      let chunks: Buffer[] = [];
      let bufferedBytes = 0;
      let oversized = false;

      const finish = () => {
        if (settled) return;
        settled = true;
        chunks = [];
        bufferedBytes = 0;
        resolve();
      };

      const flushLine = () => {
        if (oversized) {
          // Omit oversized stderr lines that cannot be completely sanitized within the buffer limit.
          chunks = [];
          bufferedBytes = 0;
          oversized = false;
          return;
        }
        if (bufferedBytes === 0) return;
        const lineBuf = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, bufferedBytes);
        chunks = [];
        bufferedBytes = 0;
        let end = lineBuf.length;
        if (end > 0 && lineBuf[end - 1] === 0x0d) {
          end -= 1;
        }
        const line = lineBuf.subarray(0, end).toString("utf8");
        // Redact complete line BEFORE truncating into the bounded diagnostic tail so a cutoff
        // can never split a secret and leave an unredacted fragment.
        const sanitized = redactSecrets(line, opts.knownSecrets);
        stderrTail = appendAcpStderrTail(stderrTail, sanitized);
        opts.onStderr?.(sanitized);
      };

      stderr.on("data", (raw: Buffer | string) => {
        const buf = typeof raw === "string" ? Buffer.from(raw, "utf8") : raw;
        let start = 0;
        while (start < buf.length) {
          const nlIdx = buf.indexOf(0x0a, start);
          const segment = nlIdx === -1 ? buf.subarray(start) : buf.subarray(start, nlIdx);
          if (!oversized && segment.length > 0) {
            if (bufferedBytes + segment.length > MAX_ACP_STDERR_LINE_BYTES) {
              chunks = [];
              bufferedBytes = 0;
              oversized = true;
            } else {
              chunks.push(segment);
              bufferedBytes += segment.length;
            }
          }
          if (nlIdx === -1) {
            break;
          }
          flushLine();
          start = nlIdx + 1;
        }
      });

      stderr.on("end", () => {
        flushLine();
        finish();
      });
      stderr.on("close", finish);
      stderr.on("error", finish);
    });
  }

  let closing: Promise<void> | undefined;
  const connection = opts.client.connect(
    ndJsonStream(
      Writable.toWeb(child.stdin!) as WritableStream<Uint8Array>,
      createJsonLineStream(child.stdout!, label),
    ),
  );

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
      if (ephemeralGroup) {
        // Identity-verified cleanup for any surviving descendants without risking signaling a reused PGID.
        await ephemeralGroup.stop(KILL_GRACE_MS);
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
          ...(opts.clientCapabilities ?? {}),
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
