import * as crypto from "node:crypto";
import * as fs from "node:fs/promises";
import * as net from "node:net";
import * as path from "node:path";

import type { TurnAttachment } from "../protocol/types.js";
import {
  extractDocumentTextToSidecar,
  type DocumentTextExtractOptions,
} from "./documentText.js";
import { resolveWorkspaceCwd } from "./workspace.js";

export const DEFAULT_MAX_ATTACHMENT_FILE_BYTES = 25 * 1024 * 1024; // 25 MiB
export const DEFAULT_MAX_TURN_ATTACHMENT_BYTES = 50 * 1024 * 1024; // 50 MiB
export const DEFAULT_ATTACHMENT_HEADER_TIMEOUT_MS = 30_000;
export const DEFAULT_ATTACHMENT_BODY_IDLE_TIMEOUT_MS = 30_000;
export const DEFAULT_ATTACHMENT_TOTAL_TIMEOUT_MS = 5 * 60 * 1000; // 5 minutes
export const DEFAULT_ATTACHMENT_TIMEOUT_MS = DEFAULT_ATTACHMENT_HEADER_TIMEOUT_MS;

const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const SAFE_FILE_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

export class AttachmentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AttachmentError";
  }
}

export interface MaterializedAttachment {
  readonly fileId: string;
  readonly name: string;
  readonly mimeType: string;
  readonly size: number;
  readonly localPath: string;
  readonly extractedTextPath?: string;
}

export interface MaterializeTurnAttachmentsResult {
  readonly runDir: string;
  readonly files: ReadonlyArray<MaterializedAttachment>;
}

export interface MaterializeTurnAttachmentsOptions {
  readonly runId: string;
  /** Keeps a later download apart from the other files of the run, which a failure must not remove. */
  readonly subdirectory?: string;
  readonly threadId: string;
  readonly attachments: ReadonlyArray<TurnAttachment>;
  readonly scopedRunToken: string;
  readonly apiBaseUrl: string;
  readonly workspaceRoot: string;
  readonly stateDir?: string;
  readonly allowInsecureHttp?: boolean;
  readonly maxFileBytes?: number;
  readonly maxTurnBytes?: number;
  readonly requestTimeoutMs?: number;
  readonly headerTimeoutMs?: number;
  readonly bodyIdleTimeoutMs?: number;
  readonly maxTotalTimeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly fetchImpl?: typeof fetch;
  readonly extractDocuments?: boolean;
  readonly documentExtractor?: (
    localPath: string,
    options?: DocumentTextExtractOptions,
  ) => Promise<string | undefined>;
  readonly log?: (
    level: "info" | "warn" | "error",
    message: string,
    meta?: Record<string, unknown>,
  ) => void;
}

function isLoopbackHost(hostname: string): boolean {
  const normalized = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  return (
    normalized === "localhost" ||
    normalized === "::1" ||
    (net.isIPv4(normalized) && normalized.startsWith("127."))
  );
}

function validateApiBaseUrl(rawUrl: string, allowInsecureHttp: boolean): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new AttachmentError("api_base_url is required to download attachments");
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new AttachmentError("api_base_url is not a valid URL");
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new AttachmentError(
      `Unsupported api_base_url protocol "${parsed.protocol}"; expected https:// or http://`,
    );
  }
  if (parsed.protocol === "http:" && !isLoopbackHost(parsed.hostname) && !allowInsecureHttp) {
    throw new AttachmentError(
      `Refusing plaintext http:// attachment download from non-loopback host "${parsed.hostname}"`,
    );
  }
  return trimmed.replace(/\/+$/, "");
}

function isWithinDir(baseDir: string, candidate: string): boolean {
  const rel = path.relative(baseDir, candidate);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

export function sanitizeAttachmentFilename(rawName: string | undefined, fileId: string): string {
  const fallback = `file-${fileId.replace(/[^A-Za-z0-9_-]/g, "") || "attachment"}`;
  if (!rawName) {
    return fallback;
  }
  // Normalize Windows & POSIX path separators and strip directory components.
  const normalized = rawName.replaceAll("\\", "/");
  const lastSegment = normalized.slice(normalized.lastIndexOf("/") + 1);
  // Strip null bytes, control chars, and unsafe filename punctuation.
  const cleaned = lastSegment
    .replace(/[\x00-\x1f\x7f<>:"|?*]/g, "")
    .replace(/^\.+/, "")
    .trim();
  if (!cleaned || cleaned === "." || cleaned === "..") {
    return fallback;
  }
  return cleaned.slice(0, 120);
}

function resolveAttachmentBaseDir(workspaceRoot: string, stateDir?: string): string {
  const normalizedWorkspace = path.resolve(workspaceRoot);
  if (stateDir && stateDir.trim().length > 0) {
    const resolvedState = path.resolve(stateDir);
    if (isWithinDir(normalizedWorkspace, resolvedState)) {
      return path.join(resolvedState, "attachments");
    }
  }
  return path.join(normalizedWorkspace, ".bettermost-runner", "attachments");
}

type StreamReadResult = Awaited<ReturnType<ReadableStreamDefaultReader<Uint8Array>["read"]>>;

function readChunkWithIdleTimeout(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  idleTimeoutMs: number,
  signal: AbortSignal,
): Promise<StreamReadResult> {
  if (signal.aborted) {
    return Promise.reject(
      new AttachmentError(
        signal.reason instanceof Error ? signal.reason.message : "Attachment download aborted",
      ),
    );
  }

  return new Promise<StreamReadResult>((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      void reader.cancel("aborted").catch(() => {});
      reject(
        new AttachmentError(
          signal.reason instanceof Error ? signal.reason.message : "Attachment download aborted",
        ),
      );
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      void reader.cancel("body idle timeout").catch(() => {});
      reject(new AttachmentError(`Attachment download stalled for ${idleTimeoutMs}ms`));
    }, idleTimeoutMs);

    signal.addEventListener("abort", onAbort, { once: true });

    reader.read().then(
      (result) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
        resolve(result);
      },
      (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

async function writeFileAtomicallyFromStream(
  targetPath: string,
  body: ReadableStream<Uint8Array> | null,
  maxFileBytes: number,
  remainingTurnBytes: number,
  bodyIdleTimeoutMs: number,
  signal: AbortSignal,
): Promise<number> {
  const tmpPath = `${targetPath}.tmp-${crypto.randomBytes(6).toString("hex")}`;
  const fh = await fs.open(tmpPath, "wx", 0o600);
  let bytesWritten = 0;

  try {
    if (body) {
      const reader = body.getReader();
      try {
        while (true) {
          const { done, value } = await readChunkWithIdleTimeout(
            reader,
            bodyIdleTimeoutMs,
            signal,
          );
          if (done) {
            break;
          }
          if (!value || value.byteLength === 0) {
            continue;
          }
          bytesWritten += value.byteLength;
          if (bytesWritten > maxFileBytes) {
            await reader.cancel("attachment exceeds maxFileBytes");
            throw new AttachmentError(
              `Attachment exceeds per-file size limit of ${maxFileBytes} bytes`,
            );
          }
          if (bytesWritten > remainingTurnBytes) {
            await reader.cancel("attachments exceed maxTurnBytes");
            throw new AttachmentError("Turn attachments exceed total per-turn size limit");
          }
          await fh.write(value);
        }
      } finally {
        reader.releaseLock();
      }
    }
    if (signal.aborted) {
      throw new AttachmentError("Attachment download aborted");
    }
    await fh.close();
    await fs.rename(tmpPath, targetPath);
    return bytesWritten;
  } catch (err) {
    await fh.close().catch(() => {});
    await fs.rm(tmpPath, { force: true }).catch(() => {});
    throw err;
  }
}

export async function materializeTurnAttachments(
  options: MaterializeTurnAttachmentsOptions,
): Promise<MaterializeTurnAttachmentsResult> {
  const fetchFn = options.fetchImpl ?? globalThis.fetch;
  const maxFileBytes = options.maxFileBytes ?? DEFAULT_MAX_ATTACHMENT_FILE_BYTES;
  const maxTurnBytes = options.maxTurnBytes ?? DEFAULT_MAX_TURN_ATTACHMENT_BYTES;
  const headerTimeoutMs =
    options.headerTimeoutMs ?? options.requestTimeoutMs ?? DEFAULT_ATTACHMENT_HEADER_TIMEOUT_MS;
  const bodyIdleTimeoutMs = options.bodyIdleTimeoutMs ?? DEFAULT_ATTACHMENT_BODY_IDLE_TIMEOUT_MS;
  const maxTotalTimeoutMs = options.maxTotalTimeoutMs ?? DEFAULT_ATTACHMENT_TOTAL_TIMEOUT_MS;

  if (options.signal?.aborted) {
    throw new AttachmentError("Attachment download aborted");
  }
  if (!SAFE_ID_RE.test(options.runId) || options.runId.includes("..")) {
    throw new AttachmentError(`Unsafe runId for attachment directory: "${options.runId}"`);
  }
  if (!options.scopedRunToken || !options.scopedRunToken.trim()) {
    throw new AttachmentError("scoped_run_token is required to download attachments");
  }

  const baseUrl = validateApiBaseUrl(options.apiBaseUrl, options.allowInsecureHttp === true);

  // Resolve and validate the run attachment directory strictly inside workspaceRoot via resolveWorkspaceCwd
  // (enforcing segment-by-segment O_NOFOLLOW + realpath containment).
  const attachBase = resolveAttachmentBaseDir(options.workspaceRoot, options.stateDir);
  if (
    options.subdirectory !== undefined &&
    (!SAFE_ID_RE.test(options.subdirectory) || options.subdirectory.includes(".."))
  ) {
    throw new AttachmentError(`Unsafe attachment subdirectory: "${options.subdirectory}"`);
  }
  const requestedRunDir = path.join(attachBase, options.runId, options.subdirectory ?? "");
  const runDir = await resolveWorkspaceCwd({
    workspaceRoot: options.workspaceRoot,
    threadId: options.threadId,
    requestedCwd: requestedRunDir,
  });

  const materialized: MaterializedAttachment[] = [];
  let totalBytes = 0;

  try {
    for (let idx = 0; idx < options.attachments.length; idx++) {
      if (options.signal?.aborted) {
        throw new AttachmentError("Attachment download aborted");
      }

      const att = options.attachments[idx]!;
      const fileId = att.id?.trim() ?? "";
      if (!fileId || !SAFE_FILE_ID_RE.test(fileId)) {
        throw new AttachmentError(`Invalid attachment file_id at index ${idx}`);
      }

      const safeName = sanitizeAttachmentFilename(att.name, fileId);
      const indexedName = `${String(idx).padStart(2, "0")}-${safeName}`;
      const localPath = path.join(runDir, indexedName);
      if (!isWithinDir(runDir, localPath) || path.dirname(localPath) !== runDir) {
        throw new AttachmentError("Resolved attachment path escapes run attachment directory");
      }

      const downloadUrl = `${baseUrl}/harness/runs/${encodeURIComponent(options.runId)}/attachments/${encodeURIComponent(fileId)}`;

      // Per-file AbortController combining caller signal, header timeout, and overall ceiling.
      const fileAbort = new AbortController();
      const onCallerAbort = () => {
        fileAbort.abort(options.signal?.reason ?? new Error("Attachment download aborted"));
      };
      if (options.signal) {
        if (options.signal.aborted) {
          onCallerAbort();
        } else {
          options.signal.addEventListener("abort", onCallerAbort, { once: true });
        }
      }

      const totalTimer = setTimeout(() => {
        fileAbort.abort(
          new Error(`Attachment ${fileId} exceeded total download timeout of ${maxTotalTimeoutMs}ms`),
        );
      }, maxTotalTimeoutMs);

      const headerTimer = setTimeout(() => {
        fileAbort.abort(
          new Error(`Attachment ${fileId} response headers timed out after ${headerTimeoutMs}ms`),
        );
      }, headerTimeoutMs);

      try {
        let resp: Response;
        try {
          resp = await fetchFn(downloadUrl, {
            method: "GET",
            headers: {
              Authorization: `Bearer ${options.scopedRunToken}`,
            },
            redirect: "error",
            signal: fileAbort.signal,
          });
        } catch (err) {
          throw new AttachmentError(
            `Failed to download attachment ${fileId}: ${err instanceof Error ? err.message : String(err)}`,
          );
        } finally {
          clearTimeout(headerTimer);
        }

        // Explicitly reject 3xx even if a custom fetch implementation doesn't enforce redirect: "error".
        if (resp.status >= 300 && resp.status < 400) {
          await resp.body?.cancel().catch(() => {});
          throw new AttachmentError(
            `Refused redirect (${resp.status}) while downloading attachment ${fileId}`,
          );
        }

        if (!resp.ok) {
          await resp.body?.cancel().catch(() => {});
          throw new AttachmentError(
            `Attachment download failed for ${fileId} with HTTP ${resp.status}`,
          );
        }

        const rawLen = resp.headers.get("content-length");
        if (rawLen !== null) {
          const declared = Number(rawLen);
          if (Number.isFinite(declared) && declared > maxFileBytes) {
            await resp.body?.cancel().catch(() => {});
            throw new AttachmentError(
              `Attachment ${fileId} exceeds per-file size limit of ${maxFileBytes} bytes`,
            );
          }
          if (Number.isFinite(declared) && totalBytes + declared > maxTurnBytes) {
            await resp.body?.cancel().catch(() => {});
            throw new AttachmentError("Turn attachments exceed total per-turn size limit");
          }
        }

        const written = await writeFileAtomicallyFromStream(
          localPath,
          resp.body,
          maxFileBytes,
          maxTurnBytes - totalBytes,
          bodyIdleTimeoutMs,
          fileAbort.signal,
        );
        totalBytes += written;

        const mimeType =
          att.mime_type?.trim() ||
          resp.headers.get("content-type")?.split(";")[0]?.trim() ||
          "application/octet-stream";

        let extractedTextPath: string | undefined;
        if (options.extractDocuments !== false) {
          const extractor = options.documentExtractor ?? extractDocumentTextToSidecar;
          try {
            const candidate = await extractor(localPath, {
              ...(options.signal ? { signal: options.signal } : {}),
              knownSecrets: [options.scopedRunToken],
              ...(options.log ? { log: options.log } : {}),
            });
            if (candidate && isWithinDir(runDir, candidate)) {
              extractedTextPath = candidate;
            }
          } catch (err) {
            if (options.signal?.aborted) {
              throw new AttachmentError("Attachment download aborted");
            }
            options.log?.("warn", "Document text extraction skipped after error", {
              fileId,
              error: err instanceof Error ? err.message : String(err),
            });
          }
        }

        materialized.push({
          fileId,
          name: safeName,
          mimeType,
          size: written,
          localPath,
          ...(extractedTextPath ? { extractedTextPath } : {}),
        });
      } finally {
        clearTimeout(headerTimer);
        clearTimeout(totalTimer);
        options.signal?.removeEventListener("abort", onCallerAbort);
      }
    }
  } catch (err) {
    await cleanupRunAttachments(runDir);
    throw err;
  }

  return { runDir, files: materialized };
}

export function formatAttachedFilesPromptBlock(
  files: ReadonlyArray<MaterializedAttachment>,
): string {
  if (files.length === 0) {
    return "";
  }
  const lines = files.map((f) => {
    const extracted = f.extractedTextPath ? ` (text extracted to: ${f.extractedTextPath})` : "";
    return `- ${f.name} (${f.mimeType}, ${f.size} bytes): ${f.localPath}${extracted}`;
  });
  return `<attached_files>\n${lines.join("\n")}\n</attached_files>`;
}

export async function cleanupRunAttachments(runDir: string): Promise<void> {
  if (!runDir) {
    return;
  }
  await fs.rm(runDir, { recursive: true, force: true });
}
