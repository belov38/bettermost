import type { ChildProcess } from "node:child_process";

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

const SECRET_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\b(Bearer\s+)[^\s"',;]+/gi, "$1[REDACTED]"],
  [/\b(sk-(?:proj-|live-|test-|ant-)?[A-Za-z0-9_-]{8,})\b/g, "[REDACTED]"],
  [/\b(ghp_[A-Za-z0-9]{16,}|gho_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,})\b/g, "[REDACTED]"],
  [
    /\b((?:OPENAI_API_KEY|ANTHROPIC_API_KEY|BETTERMOST_RUNNER_TOKEN|API_KEY|ACCESS_TOKEN|AUTH_TOKEN|SECRET_KEY)\s*[=:]\s*)[^\s"',;]+/gi,
    "$1[REDACTED]",
  ],
];

export function redactSecrets(text: string): string {
  let out = text;
  for (const [pattern, replacement] of SECRET_PATTERNS) {
    out = out.replace(pattern, replacement);
  }
  return out;
}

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
  private readonly pending = new Map<string, PendingRequest>();

  private nextId = 1;
  private stdoutRemainder = "";
  private stderrBuffer = "";
  private terminatedError: Error | undefined;

  constructor(options: JsonRpcClientOptions) {
    this.child = options.child;
    this.options = options;
    this.maxStderrBytes = options.maxStderrBytes ?? 8_192;

    const stdout = this.child.stdout;
    const stderr = this.child.stderr;
    const stdin = this.child.stdin;

    if (!stdout || !stdin) {
      throw new Error("JsonRpcClient requires child process with piped stdin and stdout");
    }

    stdin.on("error", (err) => {
      this.options.log?.("warn", "JSON-RPC child stdin error", {
        error: redactSecrets(err.message),
      });
    });

    stdout.setEncoding("utf8");
    stdout.on("data", (chunk: string) => {
      this.handleStdoutChunk(chunk);
    });
    stdout.on("end", () => {
      if (this.stdoutRemainder.trim().length > 0) {
        this.handleLine(this.stdoutRemainder.trim());
        this.stdoutRemainder = "";
      }
    });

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
      this.handleTermination(
        new JsonRpcTransportError(
          `JSON-RPC child process error: ${redactSecrets(err.message)}`,
          this.getRedactedStderrTail(),
        ),
      );
    });

    this.child.once("close", (code, signal) => {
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
      const nl = chunk.indexOf("\n", start);
      if (nl === -1) {
        this.stdoutRemainder += chunk.slice(start);
        return;
      }
      const line = (this.stdoutRemainder + chunk.slice(start, nl)).replace(/\r$/, "");
      this.stdoutRemainder = "";
      start = nl + 1;
      if (line.trim().length > 0) {
        this.handleLine(line);
      }
    }
  }

  private handleLine(line: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      this.options.log?.("warn", "Failed to parse JSON-RPC line from child stdout", {
        line: redactSecrets(line.slice(0, 200)),
      });
      return;
    }

    if (!isRecord(parsed)) {
      return;
    }

    const hasMethod = typeof parsed.method === "string";
    const hasId = isRpcId(parsed.id);

    // 1. Incoming Server -> Client request (has both id and method)
    if (hasMethod && hasId) {
      this.handleIncomingRequest(parsed.id as JsonRpcId, parsed.method as string, parsed.params);
      return;
    }

    // 2. Incoming Server -> Client notification (has method, no id)
    if (hasMethod && !("id" in parsed)) {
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

    // 3. Incoming Response to our Client -> Server request (has id, no method)
    if (hasId) {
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
    }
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
