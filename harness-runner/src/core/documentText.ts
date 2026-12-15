import { execFile } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

import { redactSecrets } from "./redact.js";

export const EXTRACTABLE_DOCUMENT_EXTENSIONS: ReadonlySet<string> = new Set([
  ".docx",
  ".xlsx",
  ".pptx",
  ".odt",
  ".ods",
  ".odp",
  ".rtf",
  ".epub",
  ".ipynb",
]);

export const DEFAULT_DOCUMENT_EXTRACT_MAX_INPUT_BYTES = 16 * 1024 * 1024; // 16 MiB
export const DEFAULT_DOCUMENT_EXTRACT_TIMEOUT_MS = 15_000;
export const DEFAULT_DOCUMENT_EXTRACT_MAX_BUFFER_BYTES = 4 * 1024 * 1024 + 1024;
export const DEFAULT_DOCUMENT_EXTRACT_CONCURRENCY = 2;
export const DEFAULT_DOCUMENT_EXTRACT_MAX_OLD_SPACE_MB = 192;

const MAX_FAILED_CACHE_ENTRIES = 1_024;
const TRANSIENT_FAILURE_COOLDOWN_MS = 1_000;

const SAFE_WORKER_ENV_KEYS = [
  "PATH",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TZ",
  "TMPDIR",
  "TEMP",
  "TMP",
  "HOME",
  "SYSTEMROOT",
] as const;

export function getExtractableDocumentExtension(filePathOrName: string): string | undefined {
  const ext = path.extname(filePathOrName).toLowerCase();
  return ext && EXTRACTABLE_DOCUMENT_EXTENSIONS.has(ext) ? ext : undefined;
}

export function isExtractableDocument(filePathOrName: string): boolean {
  return getExtractableDocumentExtension(filePathOrName) !== undefined;
}

export function extractedTextSidecarPath(localPath: string): string {
  return `${localPath}.extracted.txt`;
}

export interface DocumentTextExtractOptions {
  readonly signal?: AbortSignal;
  readonly knownSecrets?: ReadonlyArray<string>;
  readonly maxInputBytes?: number;
  readonly timeoutMs?: number;
  readonly maxBufferBytes?: number;
  readonly maxOldSpaceMb?: number;
  readonly workerPath?: string;
  readonly execPath?: string;
  readonly log?: (
    level: "info" | "warn" | "error",
    message: string,
    meta?: Record<string, unknown>,
  ) => void;
}

export interface DocumentTextExtractorOptions {
  readonly concurrency?: number;
  readonly maxInputBytes?: number;
  readonly timeoutMs?: number;
  readonly maxBufferBytes?: number;
  readonly maxOldSpaceMb?: number;
  readonly workerPath?: string;
  readonly execPath?: string;
  readonly now?: () => number;
}

class AsyncSemaphore {
  private available: number;
  private readonly waiters: Array<{
    readonly resolve: (release: () => void) => void;
    readonly reject: (err: unknown) => void;
    readonly signal?: AbortSignal;
    readonly onAbort?: () => void;
  }> = [];

  constructor(permits: number) {
    this.available = Math.max(1, permits);
  }

  acquire(signal?: AbortSignal): Promise<() => void> {
    if (signal?.aborted) {
      return Promise.reject(
        signal.reason instanceof Error ? signal.reason : new Error("Document extraction aborted"),
      );
    }
    if (this.available > 0) {
      this.available -= 1;
      return Promise.resolve(() => this.release());
    }
    return new Promise<() => void>((resolve, reject) => {
      const waiter: {
        resolve: (release: () => void) => void;
        reject: (err: unknown) => void;
        signal?: AbortSignal;
        onAbort?: () => void;
      } = { resolve, reject, ...(signal ? { signal } : {}) };

      if (signal) {
        const onAbort = () => {
          const idx = this.waiters.indexOf(waiter);
          if (idx !== -1) {
            this.waiters.splice(idx, 1);
            reject(
              signal.reason instanceof Error
                ? signal.reason
                : new Error("Document extraction aborted"),
            );
          }
        };
        waiter.onAbort = onAbort;
        signal.addEventListener("abort", onAbort, { once: true });
      }
      this.waiters.push(waiter);
    });
  }

  private release(): void {
    const next = this.waiters.shift();
    if (next) {
      if (next.signal && next.onAbort) {
        next.signal.removeEventListener("abort", next.onAbort);
      }
      next.resolve(() => this.release());
      return;
    }
    this.available += 1;
  }
}

export function buildDocumentWorkerEnv(
  sourceEnv: NodeJS.ProcessEnv = process.env,
  maxOldSpaceMb = DEFAULT_DOCUMENT_EXTRACT_MAX_OLD_SPACE_MB,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of SAFE_WORKER_ENV_KEYS) {
    const val = sourceEnv[key];
    if (val !== undefined) {
      env[key] = val;
    }
  }
  const existingNodeOpts = sourceEnv.NODE_OPTIONS?.trim();
  const heapFlag = `--max-old-space-size=${Math.max(32, Math.floor(maxOldSpaceMb))}`;
  env.NODE_OPTIONS = existingNodeOpts ? `${existingNodeOpts} ${heapFlag}` : heapFlag;
  return env;
}

function defaultWorkerScriptPath(): string {
  return fileURLToPath(
    new URL(
      import.meta.url.endsWith(".ts") ? "./documentTextWorker.ts" : "./documentTextWorker.js",
      import.meta.url,
    ),
  );
}

async function fileExists(targetPath: string): Promise<boolean> {
  try {
    await fs.access(targetPath);
    return true;
  } catch {
    return false;
  }
}

async function writeTextAtomically(targetPath: string, content: string): Promise<void> {
  const tmpPath = `${targetPath}.tmp-${crypto.randomBytes(6).toString("hex")}`;
  const fh = await fs.open(tmpPath, "wx", 0o600);
  try {
    await fh.writeFile(content, "utf8");
    await fh.close();
    await fs.rename(tmpPath, targetPath);
  } catch (err) {
    await fh.close().catch(() => {});
    await fs.rm(tmpPath, { force: true }).catch(() => {});
    throw err;
  }
}

function isAbortError(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) {
    return true;
  }
  if (err instanceof Error) {
    return err.name === "AbortError" || ("code" in err && err.code === "ABORT_ERR");
  }
  return false;
}

export class DocumentTextExtractor {
  private readonly semaphore: AsyncSemaphore;
  private readonly maxInputBytes: number;
  private readonly timeoutMs: number;
  private readonly maxBufferBytes: number;
  private readonly maxOldSpaceMb: number;
  private readonly workerPath: string;
  private readonly execPath: string;
  private readonly now: () => number;
  private readonly failedUntil = new Map<string, number>();
  private readonly inflight = new Map<string, Promise<string | undefined>>();

  constructor(options: DocumentTextExtractorOptions = {}) {
    this.semaphore = new AsyncSemaphore(
      options.concurrency ?? DEFAULT_DOCUMENT_EXTRACT_CONCURRENCY,
    );
    this.maxInputBytes = options.maxInputBytes ?? DEFAULT_DOCUMENT_EXTRACT_MAX_INPUT_BYTES;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_DOCUMENT_EXTRACT_TIMEOUT_MS;
    this.maxBufferBytes = options.maxBufferBytes ?? DEFAULT_DOCUMENT_EXTRACT_MAX_BUFFER_BYTES;
    this.maxOldSpaceMb = options.maxOldSpaceMb ?? DEFAULT_DOCUMENT_EXTRACT_MAX_OLD_SPACE_MB;
    this.workerPath = options.workerPath ?? defaultWorkerScriptPath();
    this.execPath = options.execPath ?? process.execPath;
    this.now = options.now ?? (() => Date.now());
  }

  /**
   * Ensures a UTF-8 `.extracted.txt` sidecar exists for supported document files.
   * Returns the sidecar path on success, or `undefined` if the file is unsupported,
   * oversized, invalid, or timed out. Re-throws only when aborted via `options.signal`.
   */
  async ensureExtractedText(
    localPath: string,
    options: DocumentTextExtractOptions = {},
  ): Promise<string | undefined> {
    if (options.signal?.aborted) {
      throw options.signal.reason instanceof Error
        ? options.signal.reason
        : new Error("Document extraction aborted");
    }

    const extension = getExtractableDocumentExtension(localPath);
    if (!extension) {
      return undefined;
    }

    const sidecarPath = extractedTextSidecarPath(localPath);
    if (await fileExists(sidecarPath)) {
      return sidecarPath;
    }

    const existingInflight = this.inflight.get(localPath);
    if (existingInflight) {
      return existingInflight;
    }

    const promise = this.extractWithSemaphore(localPath, extension, sidecarPath, options).finally(
      () => {
        if (this.inflight.get(localPath) === promise) {
          this.inflight.delete(localPath);
        }
      },
    );
    this.inflight.set(localPath, promise);
    return promise;
  }

  private async extractWithSemaphore(
    localPath: string,
    extension: string,
    sidecarPath: string,
    options: DocumentTextExtractOptions,
  ): Promise<string | undefined> {
    const release = await this.semaphore.acquire(options.signal);
    try {
      if (options.signal?.aborted) {
        throw options.signal.reason instanceof Error
          ? options.signal.reason
          : new Error("Document extraction aborted");
      }

      if (await fileExists(sidecarPath)) {
        return sidecarPath;
      }

      const cooldown = this.failedUntil.get(localPath);
      if (cooldown !== undefined && cooldown > this.now()) {
        return undefined;
      }

      const maxInputBytes = options.maxInputBytes ?? this.maxInputBytes;
      let stat: Awaited<ReturnType<typeof fs.stat>>;
      try {
        stat = await fs.stat(localPath);
      } catch (err) {
        this.recordFailure(localPath, false);
        options.log?.("warn", "Failed to stat document attachment for text extraction", {
          extension,
          error: redactSecrets(
            err instanceof Error ? err.message : String(err),
            options.knownSecrets,
          ),
        });
        return undefined;
      }

      if (!stat.isFile() || stat.size === 0 || stat.size > maxInputBytes) {
        return undefined;
      }

      const workerPath = options.workerPath ?? this.workerPath;
      const execPath = options.execPath ?? this.execPath;
      const timeoutMs = options.timeoutMs ?? this.timeoutMs;
      const maxBufferBytes = options.maxBufferBytes ?? this.maxBufferBytes;
      const maxOldSpaceMb = options.maxOldSpaceMb ?? this.maxOldSpaceMb;

      let rawStdout: string;
      try {
        rawStdout = await new Promise<string>((resolve, reject) => {
          execFile(
            execPath,
            [workerPath, localPath, extension],
            {
              signal: options.signal,
              timeout: timeoutMs,
              killSignal: "SIGKILL",
              maxBuffer: maxBufferBytes,
              encoding: "utf8",
              windowsHide: true,
              env: buildDocumentWorkerEnv(process.env, maxOldSpaceMb),
            },
            (error, stdout) => {
              if (error) {
                reject(error);
                return;
              }
              resolve(stdout);
            },
          );
        });
      } catch (err) {
        if (isAbortError(err, options.signal)) {
          throw err;
        }
        const exitCode =
          err instanceof Error && "code" in err && typeof err.code === "number"
            ? err.code
            : undefined;
        // Exit code 2 means the worker explicitly rejected the document (corrupt/unsupported/zip-bomb).
        this.recordFailure(localPath, exitCode === 2);
        options.log?.("warn", "Document text extraction failed", {
          extension,
          exitCode,
          error: redactSecrets(
            err instanceof Error ? err.message : String(err),
            options.knownSecrets,
          ),
        });
        return undefined;
      }

      if (options.signal?.aborted) {
        throw options.signal.reason instanceof Error
          ? options.signal.reason
          : new Error("Document extraction aborted");
      }

      const redacted = redactSecrets(rawStdout, options.knownSecrets);
      if (!redacted.trim()) {
        return undefined;
      }

      await writeTextAtomically(sidecarPath, redacted);
      return sidecarPath;
    } finally {
      release();
    }
  }

  private recordFailure(localPath: string, permanent: boolean): void {
    if (this.failedUntil.size >= MAX_FAILED_CACHE_ENTRIES) {
      const oldest = this.failedUntil.keys().next().value;
      if (oldest !== undefined) {
        this.failedUntil.delete(oldest);
      }
    }
    this.failedUntil.set(
      localPath,
      permanent ? Number.POSITIVE_INFINITY : this.now() + TRANSIENT_FAILURE_COOLDOWN_MS,
    );
  }
}

const defaultExtractor = new DocumentTextExtractor();

export function extractDocumentTextToSidecar(
  localPath: string,
  options?: DocumentTextExtractOptions,
): Promise<string | undefined> {
  return defaultExtractor.ensureExtractedText(localPath, options);
}
