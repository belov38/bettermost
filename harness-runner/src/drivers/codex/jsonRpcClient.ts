import type { ChildProcess } from "node:child_process";

import { redactSecrets } from "../../core/redact.js";

export { redactSecrets };

export type JsonRpcId = string | number;

export class JsonRpcError extends Error {
  readonly code: number;
  readonly data?: unknown;

  constructor(code: number, message: string, data?: unknown) {
    super(`JSON-RPC error (${code}): ${message}`);
    this.name = "JsonRpcError";
    this.code = code;
    this.data = data;
  }
}

export class JsonRpcTransportError extends Error {
  readonly stderrTail: string;

  constructor(message: string, stderrTail = "") {
    const suffix = stderrTail ? ` | stderr: ${stderrTail}` : "";
    super(`${message}${suffix}`);
    this.name = "JsonRpcTransportError";
    this.stderrTail = stderrTail;
  }
}

export interface JsonRpcClientOptions {
  readonly child: ChildProcess;
  readonly onNotification?: (method: string, params: unknown) => void;
  readonly onRequest?: (
    method: string,
    params: unknown,
    id: JsonRpcId,
  ) => Promise<unknown> | unknown;
  readonly onExit?: (error: Error) => void;
  readonly maxStderrBytes?: number;
  readonly maxLineBytes?: number;
  readonly maxConsecutiveStrayLines?: number;
  readonly log?: (
    level: "debug" | "warn" | "error",
    message: string,
    meta?: Record<string, unknown>,
  ) => void;
}

interface PendingRequest {
  readonly method: string;
  readonly resolve: (value: unknown) => void;
  readonly reject: (reason: Error) => void;
  readonly timer?: NodeJS.Timeout;
}

const DEFAULT_MAX_LINE_BYTES = 16 * 1024 * 1024;
export const MAX_CONSECUTIVE_STRAY_LINES = 100;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isRpcId(value: unknown): value is JsonRpcId {
  return typeof value === "string" || (typeof value === "number" && Number.isFinite(value));
}

export class JsonRpcClient {
  private readonly child: ChildProcess;
  private readonly options: JsonRpcClientOptions;
  private readonly maxStderrBytes: number;
  private readonly maxLineBytes: number;
  private readonly maxConsecutiveStrayLines: number;
  private readonly pending = new Map<string, PendingRequest>();

  private nextId = 1;
  private stdoutRemainder = "";
  private stdoutRemainderBytes = 0;
  private consecutiveStrayLines = 0;
  private stderrBuffer = "";
  private terminatedError: Error | undefined;

  constructor(options: JsonRpcClientOptions) {
    this.child = options.child;
    this.options = options;
    this.maxStderrBytes = options.maxStderrBytes ?? 8_192;
    this.maxLineBytes = Math.max(128, options.maxLineBytes ?? DEFAULT_MAX_LINE_BYTES);
    this.maxConsecutiveStrayLines = Math.max(
      0,
      options.maxConsecutiveStrayLines ?? MAX_CONSECUTIVE_STRAY_LINES,
    );

    const stdout = this.child.stdout;
    const stderr = this.child.stderr;
    const stdin = this.child.stdin;

    if (!stdout || !stdin) {
      throw new Error("JsonRpcClient requires child process with piped stdin and stdout");
    }

    let eofTimer: NodeJS.Timeout | undefined;
    let stdinCloseTimer: NodeJS.Timeout | undefined;
    const clearGraceTimers = () => {
      if (eofTimer) {
        clearTimeout(eofTimer);
        eofTimer = undefined;
      }
      if (stdinCloseTimer) {
        clearTimeout(stdinCloseTimer);
        stdinCloseTimer = undefined;
      }
    };

    stdin.on("error", (err) => {
      clearGraceTimers();
      this.options.log?.("warn", "JSON-RPC child stdin error", {
        error: redactSecrets(err.message),
      });
      this.handleTermination(
        new JsonRpcTransportError(
          `JSON-RPC child stdin error: ${redactSecrets(err.message)}`,
          this.getRedactedStderrTail(),
        ),
      );
    });
    stdin.on("close", () => {
      if (this.terminatedError || stdinCloseTimer) return;
      // Give child 'close' a brief window so real process exits report exit code + flushed stderr;
      // if stdin closed without the child exiting, terminate after the grace window.
      stdinCloseTimer = setTimeout(() => {
        stdinCloseTimer = undefined;
        this.handleTermination(
          new JsonRpcTransportError(
            "JSON-RPC child stdin closed unexpectedly",
            this.getRedactedStderrTail(),
          ),
        );
      }, 15);
      stdinCloseTimer.unref?.();
    });

    stdout.setEncoding("utf8");
    stdout.on("data", (chunk: string) => {
      if (this.terminatedError) return;
      this.handleStdoutChunk(chunk);
    });

    const onStdoutClosed = () => {
      if (this.terminatedError) return;
      if (this.stdoutRemainder.trim().length > 0) {
        if (this.stdoutRemainderBytes > this.maxLineBytes) {
          this.abortOversizedLine();
          return;
        }
        this.handleLine(this.stdoutRemainder.trim());
        this.stdoutRemainder = "";
        this.stdoutRemainderBytes = 0;
        if (this.terminatedError) return;
      }
      if (!eofTimer) {
        // Give child 'close' a brief window so real process exits report exit code + flushed stderr;
        // if child closed stdout without exiting, terminate immediately after the grace window.
        eofTimer = setTimeout(() => {
          eofTimer = undefined;
          this.handleTermination(
            new JsonRpcTransportError(
              "JSON-RPC child stdout closed unexpectedly (EOF)",
              this.getRedactedStderrTail(),
            ),
          );
        }, 15);
        eofTimer.unref?.();
      }
    };
    stdout.once("end", onStdoutClosed);
    stdout.once("close", onStdoutClosed);

    if (stderr) {
      stderr.setEncoding("utf8");
      stderr.on("data", (chunk: string) => {
        this.stderrBuffer += chunk;
        if (this.stderrBuffer.length > this.maxStderrBytes) {
          this.stderrBuffer = this.stderrBuffer.slice(-this.maxStderrBytes);
        }
      });
    }

    this.child.once("error", (err) => {
      clearGraceTimers();
      this.handleTermination(
        new JsonRpcTransportError(
          `JSON-RPC child process error: ${redactSecrets(err.message)}`,
          this.getRedactedStderrTail(),
        ),
      );
    });

    this.child.once("close", (code, signal) => {
      clearGraceTimers();
      const detail =
        signal !== null
          ? `terminated by signal ${signal}`
          : `exited with code ${code ?? "unknown"}`;
      this.handleTermination(
        new JsonRpcTransportError(
          `JSON-RPC child process ${detail}`,
          this.getRedactedStderrTail(),
        ),
      );
    });
  }

  isTerminated(): boolean {
    return this.terminatedError !== undefined;
  }

  getRedactedStderrTail(): string {
    return redactSecrets(this.stderrBuffer.trim());
  }

  request<T = unknown>(method: string, params?: unknown, timeoutMs?: number): Promise<T> {
    if (this.terminatedError) {
      return Promise.reject(this.terminatedError);
    }

    const id = this.nextId++;
    const key = String(id);

    return new Promise<T>((resolve, reject) => {
      let timer: NodeJS.Timeout | undefined;
      if (timeoutMs !== undefined && timeoutMs > 0) {
        timer = setTimeout(() => {
          this.pending.delete(key);
          reject(
            new JsonRpcTransportError(
              `JSON-RPC request "${method}" timed out after ${timeoutMs}ms`,
              this.getRedactedStderrTail(),
            ),
          );
        }, timeoutMs);
        timer.unref?.();
      }

      this.pending.set(key, {
        method,
        resolve: resolve as (v: unknown) => void,
        reject,
        timer,
      });

      const wire: Record<string, unknown> = {
        id,
        method,
        ...(params !== undefined ? { params } : {}),
      };

      try {
        this.writeWire(wire);
      } catch (err) {
        if (timer) clearTimeout(timer);
        this.pending.delete(key);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  notify(method: string, params?: unknown): void {
    if (this.terminatedError) {
      throw this.terminatedError;
    }
    const wire: Record<string, unknown> = {
      method,
      ...(params !== undefined ? { params } : {}),
    };
    this.writeWire(wire);
  }

  private writeWire(payload: Record<string, unknown>): void {
    const stdin = this.child.stdin;
    if (!stdin || stdin.destroyed || !stdin.writable) {
      throw new JsonRpcTransportError(
        "JSON-RPC child stdin is not writable",
        this.getRedactedStderrTail(),
      );
    }
    stdin.write(`${JSON.stringify(payload)}\n`);
  }

  private handleStdoutChunk(chunk: string): void {
    let start = 0;
    while (true) {
      if (this.terminatedError) {
        return;
      }
      const nl = chunk.indexOf("\n", start);
      if (nl === -1) {
        const tail = chunk.slice(start);
        const tailBytes = Buffer.byteLength(tail, "utf8");
        if (this.stdoutRemainderBytes + tailBytes > this.maxLineBytes) {
          this.abortOversizedLine();
          return;
        }
        this.stdoutRemainder += tail;
        this.stdoutRemainderBytes += tailBytes;
        return;
      }

      const part = chunk.slice(start, nl);
      const partBytes = Buffer.byteLength(part, "utf8");
      if (this.stdoutRemainderBytes + partBytes > this.maxLineBytes) {
        this.abortOversizedLine();
        return;
      }

      const line = (this.stdoutRemainder + part).replace(/\r$/, "");
      this.stdoutRemainder = "";
      this.stdoutRemainderBytes = 0;
      start = nl + 1;

      if (line.trim().length > 0) {
        this.handleLine(line);
      }
    }
  }

  private abortOversizedLine(): void {
    this.stdoutRemainder = "";
    this.stdoutRemainderBytes = 0;
    try {
      this.child.stdout?.destroy();
    } catch {
      // ignore
    }
    try {
      this.child.kill("SIGTERM");
    } catch {
      // ignore
    }
    this.handleTermination(
      new JsonRpcTransportError(
        `JSON-RPC NDJSON line exceeded maxLineBytes (${this.maxLineBytes})`,
        this.getRedactedStderrTail(),
      ),
    );
  }

  private recordStrayLine(reason: string, line: string): void {
    this.consecutiveStrayLines += 1;
    if (this.consecutiveStrayLines > this.maxConsecutiveStrayLines) {
      this.abortStrayStdout(reason);
      return;
    }
    this.options.log?.("warn", "Skipped non-JSON-RPC line from child stdout", {
      reason,
      consecutiveStrayLines: this.consecutiveStrayLines,
      line: redactSecrets(line.slice(0, 200)),
    });
  }

  private abortStrayStdout(reason: string): void {
    this.stdoutRemainder = "";
    this.stdoutRemainderBytes = 0;
    try {
      this.child.stdout?.destroy();
    } catch {
      // ignore
    }
    try {
      this.child.kill("SIGTERM");
    } catch {
      // ignore
    }
    this.handleTermination(
      new JsonRpcTransportError(
        `JSON-RPC child stdout exceeded maxConsecutiveStrayLines (${this.maxConsecutiveStrayLines}) due to ${reason}`,
        this.getRedactedStderrTail(),
      ),
    );
  }

  private handleLine(line: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      this.recordStrayLine("invalid_json", line);
      return;
    }

    if (!isRecord(parsed)) {
      this.recordStrayLine("non_object_json", line);
      return;
    }

    const hasMethod = typeof parsed.method === "string";
    const hasId = isRpcId(parsed.id);

    if (hasMethod && hasId) {
      this.consecutiveStrayLines = 0;
      this.handleIncomingRequest(parsed.id as JsonRpcId, parsed.method as string, parsed.params);
      return;
    }

    if (hasMethod && !("id" in parsed)) {
      this.consecutiveStrayLines = 0;
      try {
        this.options.onNotification?.(parsed.method as string, parsed.params);
      } catch (err) {
        this.options.log?.("warn", "Notification handler threw", {
          method: parsed.method,
          error: redactSecrets(err instanceof Error ? err.message : String(err)),
        });
      }
      return;
    }

    if (!hasMethod && hasId && ("result" in parsed || "error" in parsed)) {
      this.consecutiveStrayLines = 0;
      const key = String(parsed.id);
      const pending = this.pending.get(key);
      if (!pending) {
        return;
      }
      this.pending.delete(key);
      if (pending.timer) {
        clearTimeout(pending.timer);
      }

      if (parsed.error !== undefined && parsed.error !== null) {
        const errObj = isRecord(parsed.error) ? parsed.error : {};
        const code = typeof errObj.code === "number" ? errObj.code : -32000;
        const message =
          typeof errObj.message === "string"
            ? redactSecrets(errObj.message)
            : "Unknown JSON-RPC error";
        pending.reject(new JsonRpcError(code, message, errObj.data));
        return;
      }

      pending.resolve(parsed.result);
      return;
    }

    this.recordStrayLine("unroutable_message", line);
  }

  private handleIncomingRequest(id: JsonRpcId, method: string, params: unknown): void {
    const handler = this.options.onRequest;
    if (!handler) {
      this.safeRespondError(id, -32601, `Method not found: ${method}`);
      return;
    }

    Promise.resolve()
      .then(() => handler(method, params, id))
      .then((result) => {
        if (this.terminatedError) return;
        this.writeWire({ id, result: result ?? {} });
      })
      .catch((err) => {
        if (this.terminatedError) return;
        const code = err instanceof JsonRpcError ? err.code : -32000;
        const message = err instanceof Error ? err.message : String(err);
        this.safeRespondError(id, code, redactSecrets(message));
      });
  }

  private safeRespondError(id: JsonRpcId, code: number, message: string): void {
    try {
      this.writeWire({ id, error: { code, message } });
    } catch {
      // Child already closed
    }
  }

  private handleTermination(error: Error): void {
    if (this.terminatedError) {
      return;
    }
    this.terminatedError = error;

    for (const pending of this.pending.values()) {
      if (pending.timer) {
        clearTimeout(pending.timer);
      }
      pending.reject(error);
    }
    this.pending.clear();

    this.options.onExit?.(error);
  }
}
