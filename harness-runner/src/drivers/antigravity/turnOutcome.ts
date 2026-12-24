// Portions adapted from T3 Code (https://github.com/pingdotgg/t3code @ c267843e39, MIT License, Copyright (c) T3 Tools).
import type * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import * as sqlite from "node:sqlite";

import type { StopReason } from "@agentclientprotocol/sdk";

// CORTEX_STEP_TYPE_ERROR_MESSAGE in the native trajectory.
const ERROR_STEP_TYPE = 17;
// CORTEX_STEP_TYPE_PLANNER_RESPONSE: the model answered within this turn.
const PLANNER_RESPONSE_STEP_TYPE = 15;
// The harness error text leads the payload; a Go stack trace follows it.
const MAX_ERROR_PAYLOAD_BYTES = 16_384;

// The Go harness's rendering of a Google API error.
// Status is a gRPC code, or an HTTP status line such as "502 Bad Gateway". A message
// stops at the next error, so each start scans its own span and the match stays linear.
const API_ERROR =
  /Error (\d{3}), Message: ((?:(?!, Status: |Error \d{3}, Message: ).)+), Status: ([A-Z_]+|\d{3}[^,\n]*)/s;
// Antigravity 1.5 writes "STATUS (code NNN): message". A gateway can use the HTTP code as STATUS.
// The protobuf length byte before a numeric STATUS can itself be an ASCII letter.
const STATUS_ERROR = /((?<![A-Z_])[A-Z_]+|\d{3}) \(code (\d{3})\): (\P{Cc}+)/u;
// Newer Antigravity builds attach the HTTP JSON body (pretty-printed or compact) to the error step.
const ERROR_JSON_START = /\{\s*"error"\s*:/g;
// Details arrive as a Go map (`reason:QUOTA_EXHAUSTED`) or as the HTTP JSON body (`"reason": "QUOTA_EXHAUSTED"`).
const QUOTA_EXHAUSTED = /\breason"?\s*:\s*"?QUOTA_EXHAUSTED\b/;
// Claude rejects a saved thinking block without a valid signature. It sits in the native
// history, so every later prompt to that session fails the same way.
// The harness refuses a history whose inline media outgrew its request budget, before any model
// call. The media sits in the native history, so every later prompt fails the same way.
const INLINE_MEDIA_BUDGET_EXCEEDED = /\bmediaresolve: request inline media budget exceeded\b/;
// Gemini rejects a saved empty, corrupted, or malformed media item with 400 INVALID_ARGUMENT and
// `reason: INVALID_MEDIA`. It sits in the native history, so every later prompt fails the same way.
const INVALID_MEDIA_MESSAGE =
  /^Unable to process input: the file or media data is empty, corrupted, or malformed\./;
const INVALID_MEDIA_GO_DETAILS =
  /Status: INVALID_ARGUMENT, Details: \[map\[[^\n]*\breason:INVALID_MEDIA\b/;
const INVALID_THINKING_SIGNATURE =
  /\bmessages\.\d+\.content\.\d+(?:\.thinking\.signature: Field required|: Invalid `signature` in `thinking` block)/;
const RESET_TIMESTAMP = /\bquotaResetTimeStamp"?\s*:\s*"?([^\s\]",}]+)/;
const RESET_DELAY =
  /\bquotaResetDelay"?\s*:\s*"?((?:\d+(?:\.\d+)?(?:ns|us|µs|μs|ms|h|m|s))+)(?=[\s\]",}])/;
// google.rpc.RetryInfo, which plain rate limits carry instead of a quota reset.
const RETRY_DELAY =
  /\bretryDelay"?\s*:\s*"?((?:\d+(?:\.\d+)?(?:ns|us|µs|μs|ms|h|m|s))+)(?=[\s\]",}])/;
// Antigravity 1.5 may state the reset only in the message: "... Resets in 4m42s.".
const RESETS_IN = /\bResets in ((?:\d+(?:\.\d+)?(?:ns|us|µs|μs|ms|h|m|s))+)(?!\w|\.\d)/;
const GO_DURATION_PART = /(\d+(?:\.\d+)?)(ns|us|µs|μs|ms|h|m|s)/g;
const GO_DURATION_UNIT_MS: Record<string, number> = {
  ns: 1e-6,
  us: 1e-3,
  µs: 1e-3,
  μs: 1e-3,
  ms: 1,
  s: 1_000,
  m: 60_000,
  h: 3_600_000,
};
// Go's HTTP client and Antigravity's stream reader write transport drops without an HTTP status.
// Protobuf field tags (such as `0x32` = '2') can follow strings directly, so avoid `\b` at the end.
const STREAM_IDLE_TIMEOUT = /\brequest failed: stream idle timeout\b/;
const NETWORK_ISSUE_BANNER =
  /There was a network issue connecting to the server, please try again\./;
const TRANSPORT_ERROR_LINE =
  /\b(?:stream reading error|request failed: (?:Post|Get) "https?:\/\/[^"\n]{1,512}"): [^\n]{0,256}(?:unexpected EOF|(?<![A-Za-z0-9_])EOF|connection reset by peer|broken pipe|network is unreachable|no such host|TLS handshake timeout|i\/o timeout|context deadline exceeded|connection refused|use of closed network connection)(?![A-Za-z_])/;
const NATIVE_SESSION_ID = /^[\w-]+$/;
const CONVERSATION_SEGMENTS = ["antigravity-acp", "conversations"] as const;

export type AntigravityFailureClass =
  | "usage_limit"
  | "transport_error"
  | "permission_error"
  | "provider_error";

export type AntigravityThreadDisposition = "reusable" | "broken";

export interface AntigravityTurnFailure {
  readonly errorCode: string;
  readonly providerCode?: string;
  readonly errorClass: AntigravityFailureClass;
  readonly message: string;
  readonly retryable: boolean;
  readonly resetAt?: string;
  readonly resetDelay?: string;
  readonly verificationUrl?: string;
  readonly threadDisposition: AntigravityThreadDisposition;
  readonly resumeWith?: "continue";
}

export interface AntigravityTurnOutcomeWatcher {
  inspect(
    stopReason?: StopReason,
    options?: { readonly retired?: boolean; readonly now?: Date },
  ): Promise<AntigravityTurnFailure | undefined>;
}

interface LastTrajectoryStep {
  readonly type: number;
  readonly status: number | null;
  readonly payload: Uint8Array | null;
  readonly reachedModel: boolean;
}

interface PromptBaseline {
  readonly root: string;
  readonly sessionId: string;
  readonly identity: { readonly dev: number; readonly ino: number } | undefined;
  readonly startIndex: number;
}

const promptBaselines = new WeakMap<AntigravityTurnOutcomeWatcher, PromptBaseline>();

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Proves a native runtime entry is at its literal path below the canonical profile: every
 * component exists with the expected type and none is a symlink.
 */
async function antigravityManagedPath(
  profileRoot: string,
  segments: ReadonlyArray<string>,
  kind: "file" | "directory",
): Promise<{ readonly path: string; readonly info: fs.Stats } | undefined> {
  let current = profileRoot;
  let info: fs.Stats | undefined;
  for (const [index, segment] of segments.entries()) {
    current = path.join(current, segment);
    info = await fsp.lstat(current).catch(() => undefined);
    const expectFile = kind === "file" && index === segments.length - 1;
    if (
      info === undefined ||
      info.isSymbolicLink() ||
      (expectFile ? !info.isFile() : !info.isDirectory())
    ) {
      return undefined;
    }
  }
  if (info === undefined) return undefined;
  const resolved = await fsp.realpath(current).catch(() => undefined);
  return resolved === current ? { path: current, info } : undefined;
}

async function antigravityProfileRoot(profileDirectory: string): Promise<string | undefined> {
  return fsp.realpath(profileDirectory).catch(() => undefined);
}

function readStepsSync<A>(file: string, read: (database: sqlite.DatabaseSync) => A): A | undefined {
  let database: sqlite.DatabaseSync | undefined;
  try {
    database = new sqlite.DatabaseSync(file, { readOnly: true });
    database.exec("PRAGMA busy_timeout = 100");
    const hasSteps =
      database
        .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'steps'")
        .get() !== undefined;
    if (!hasSteps) return undefined;
    return read(database);
  } catch {
    return undefined;
  } finally {
    try {
      database?.close();
    } catch {
      // ignore close errors
    }
  }
}

function queryLastStepIndex(database: sqlite.DatabaseSync): number {
  const row = database.prepare("SELECT max(idx) AS idx FROM steps").get() as
    | { idx?: unknown }
    | undefined;
  return typeof row?.idx === "number" ? row.idx : -1;
}

function queryLastStepAfter(
  index: number,
  turnStartIndex: number,
): (database: sqlite.DatabaseSync) => LastTrajectoryStep | undefined {
  return (database) => {
    const columnRows = database.prepare("SELECT name FROM pragma_table_info('steps')").all() as Array<{
      name?: unknown;
    }>;
    const columns = new Set(
      columnRows.flatMap((col) => (typeof col.name === "string" ? [col.name] : [])),
    );
    if (!columns.has("idx") || !columns.has("step_type") || !columns.has("step_payload")) {
      return undefined;
    }
    const hasStatus = columns.has("status");
    const row = database
      .prepare(
        `SELECT step_type AS type, ${hasStatus ? "status" : "NULL"} AS status,
           substr(step_payload, 1, ?) AS payload
         FROM steps WHERE idx > ? ORDER BY idx DESC LIMIT 1`,
      )
      .get(MAX_ERROR_PAYLOAD_BYTES, index) as
      | { type?: unknown; status?: unknown; payload?: unknown }
      | undefined;
    if (typeof row?.type !== "number") return undefined;
    const reachedModel =
      database
        .prepare("SELECT 1 FROM steps WHERE idx > ? AND step_type = ? LIMIT 1")
        .get(turnStartIndex, PLANNER_RESPONSE_STEP_TYPE) !== undefined;
    return {
      type: row.type,
      status: typeof row.status === "number" ? row.status : null,
      payload: row.payload instanceof Uint8Array ? row.payload : null,
      reachedModel,
    };
  };
}

export function parseGoDurationMs(duration: string): number | undefined {
  let delayMs = 0;
  let matched = false;
  for (const [, amount, unit] of duration.matchAll(GO_DURATION_PART)) {
    const unitMs = unit ? GO_DURATION_UNIT_MS[unit] : undefined;
    const numeric = Number(amount);
    if (unitMs === undefined || !Number.isFinite(numeric)) {
      return undefined;
    }
    delayMs += numeric * unitMs;
    matched = true;
  }
  return matched && delayMs > 0 ? delayMs : undefined;
}

function parseResetInfo(
  text: string,
  now: Date | undefined,
): { readonly resetAt?: string; readonly resetDelay?: string; readonly fromTimestamp: boolean } {
  const rawTimestamp = RESET_TIMESTAMP.exec(text)?.[1];
  if (rawTimestamp !== undefined) {
    const parsedMs = Date.parse(rawTimestamp);
    if (Number.isFinite(parsedMs)) {
      return { resetAt: new Date(parsedMs).toISOString(), fromTimestamp: true };
    }
  }
  const delay =
    RESET_DELAY.exec(text)?.[1] ?? RETRY_DELAY.exec(text)?.[1] ?? RESETS_IN.exec(text)?.[1];
  if (delay === undefined) {
    return { fromTimestamp: false };
  }
  const delayMs = parseGoDurationMs(delay);
  if (delayMs === undefined) {
    return { fromTimestamp: false };
  }
  return {
    resetDelay: delay,
    ...(now !== undefined ? { resetAt: new Date(now.getTime() + delayMs).toISOString() } : {}),
    fromTimestamp: false,
  };
}

function matchStatusError(text: string): readonly [string, string, string, string] | null {
  const match = STATUS_ERROR.exec(text);
  if (!match || !match[1] || !match[2] || !match[3]) {
    return null;
  }
  return [match[0], match[2], match[3], match[1]] as const;
}

function balancedJsonObject(text: string, start: number): string | undefined {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === "{") {
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return undefined;
}

function sanitizeGoogleVerificationUrl(raw: unknown): string | undefined {
  if (typeof raw !== "string" || raw.length === 0) return undefined;
  // Reject control characters anywhere in the URL.
  if (/[\u0000-\u001f\u007f]/.test(raw)) return undefined;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "https:" || parsed.hostname !== "accounts.google.com") {
      return undefined;
    }
    return raw;
  } catch {
    return undefined;
  }
}

function isInvalidMediaJson(text: string): boolean {
  for (const match of text.matchAll(ERROR_JSON_START)) {
    const json = balancedJsonObject(text, match.index);
    if (json === undefined) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(json);
    } catch {
      continue;
    }
    const error = isRecord(parsed) && isRecord(parsed.error) ? parsed.error : undefined;
    if (
      error?.code === 400 &&
      error.status === "INVALID_ARGUMENT" &&
      Array.isArray(error.details) &&
      error.details.some(
        (detail) =>
          isRecord(detail) &&
          detail["@type"] === "type.googleapis.com/google.rpc.ErrorInfo" &&
          detail.reason === "INVALID_MEDIA",
      )
    ) {
      return true;
    }
  }
  return false;
}

function isInvalidMedia(text: string, httpStatus: string, message: string, status: string): boolean {
  if (httpStatus !== "400" || status !== "INVALID_ARGUMENT") return false;
  return (
    INVALID_MEDIA_MESSAGE.test(message.trim()) ||
    INVALID_MEDIA_GO_DETAILS.test(text) ||
    isInvalidMediaJson(text)
  );
}

function extractVerificationError(text: string): { readonly verificationUrl?: string } | undefined {
  for (const match of text.matchAll(ERROR_JSON_START)) {
    const json = balancedJsonObject(text, match.index);
    if (json === undefined) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(json);
    } catch {
      continue;
    }
    if (!isRecord(parsed) || !isRecord(parsed.error)) continue;
    const errObj = parsed.error;
    if (errObj.code !== 403 || errObj.status !== "PERMISSION_DENIED" || !Array.isArray(errObj.details)) {
      continue;
    }
    for (const detail of errObj.details) {
      if (!isRecord(detail)) continue;
      if (
        detail["@type"] === "type.googleapis.com/google.rpc.ErrorInfo" &&
        detail.domain === "cloudcode-pa.googleapis.com" &&
        detail.reason === "VALIDATION_REQUIRED"
      ) {
        const metadata = isRecord(detail.metadata) ? detail.metadata : undefined;
        const url = sanitizeGoogleVerificationUrl(metadata?.validation_url);
        return url ? { verificationUrl: url } : {};
      }
    }
  }
  return undefined;
}

function formatQuotaMessage(reset: {
  readonly resetAt?: string;
  readonly resetDelay?: string;
  readonly fromTimestamp: boolean;
}): string {
  const base = "You have reached your Antigravity quota for this period.";
  if (reset.fromTimestamp && reset.resetAt) {
    return `${base} Resets at ${reset.resetAt}.`;
  }
  if (reset.resetDelay) {
    return `${base} Resets in ${reset.resetDelay}.`;
  }
  if (reset.resetAt) {
    return `${base} Resets at ${reset.resetAt}.`;
  }
  return base;
}

/**
 * Classifies Antigravity error text (from a native trajectory error step or an RPC error).
 * When `fromErrorStep` is true, unrecognized text falls back to a generic provider_error;
 * when false, returns `undefined` if no structured pattern matches.
 */
export function classifyAntigravityErrorText(
  text: string,
  opts?: {
    readonly stopReason?: StopReason;
    readonly reachedModel?: boolean;
    readonly now?: Date;
    readonly fromErrorStep?: boolean;
  },
): AntigravityTurnFailure | undefined {
  const stopReason = opts?.stopReason;
  const reachedModel = opts?.reachedModel === true;
  const now = opts?.now;
  const fromErrorStep = opts?.fromErrorStep === true;

  const apiError = API_ERROR.exec(text) ?? matchStatusError(text);

  if (stopReason === "refusal" || QUOTA_EXHAUSTED.test(text)) {
    const reset = parseResetInfo(text, now);
    return {
      errorCode: "antigravity_quota_exhausted",
      providerCode: apiError?.[3] ?? "QUOTA_EXHAUSTED",
      errorClass: "usage_limit",
      message: formatQuotaMessage(reset),
      retryable: true,
      ...(reset.resetAt ? { resetAt: reset.resetAt } : {}),
      ...(reset.resetDelay ? { resetDelay: reset.resetDelay } : {}),
      threadDisposition: "reusable",
    };
  }

  if (INVALID_THINKING_SIGNATURE.test(text)) {
    return {
      errorCode: "antigravity_invalid_thinking_signature",
      providerCode: "INVALID_THINKING_SIGNATURE",
      errorClass: "provider_error",
      message:
        "Antigravity's saved conversation can no longer be sent to the model. The next message starts a fresh Antigravity session with this thread's context.",
      retryable: true,
      threadDisposition: "broken",
    };
  }

  if (INLINE_MEDIA_BUDGET_EXCEEDED.test(text)) {
    return {
      errorCode: "antigravity_inline_media_budget_exceeded",
      providerCode: "INLINE_MEDIA_BUDGET_EXCEEDED",
      errorClass: "provider_error",
      message:
        "Antigravity's saved conversation holds more images, audio or video than it can send to the model. The next message starts a fresh Antigravity session with this thread's context.",
      retryable: true,
      threadDisposition: "broken",
    };
  }

  const verification = extractVerificationError(text);
  if (verification !== undefined) {
    return {
      errorCode: "antigravity_validation_required",
      providerCode: "VALIDATION_REQUIRED",
      errorClass: "permission_error",
      message: "Verify your Google account, then retry this turn.",
      retryable: false,
      ...(verification.verificationUrl ? { verificationUrl: verification.verificationUrl } : {}),
      threadDisposition: "reusable",
    };
  }

  if (apiError === null) {
    const streamIdleTimeout = STREAM_IDLE_TIMEOUT.test(text);
    if (streamIdleTimeout || NETWORK_ISSUE_BANNER.test(text) || TRANSPORT_ERROR_LINE.test(text)) {
      return {
        errorCode: streamIdleTimeout
          ? "antigravity_stream_idle_timeout"
          : "antigravity_transport_error",
        providerCode: streamIdleTimeout ? "STREAM_IDLE_TIMEOUT" : "NETWORK_ERROR",
        errorClass: "transport_error",
        message: streamIdleTimeout
          ? "Antigravity timed out waiting for a response from the server. Retry this turn."
          : "There was a network issue connecting to Antigravity. Retry this turn.",
        retryable: true,
        threadDisposition: "reusable",
        ...(reachedModel ? { resumeWith: "continue" as const } : {}),
      };
    }
    if (!fromErrorStep) {
      return undefined;
    }
    return {
      errorCode: "antigravity_provider_error",
      errorClass: "provider_error",
      message: "Antigravity stopped this turn because of an error.",
      retryable: false,
      threadDisposition: "reusable",
    };
  }

  const [, httpStatus, rawMessage, status] = apiError;
  if (isInvalidMedia(text, httpStatus ?? "", rawMessage ?? "", status ?? "")) {
    return {
      errorCode: "antigravity_invalid_media",
      providerCode: "INVALID_MEDIA",
      errorClass: "provider_error",
      message:
        "Antigravity's saved conversation contains empty or corrupted media and can no longer be sent to the model. The next message starts a fresh Antigravity session with this thread's context.",
      retryable: true,
      threadDisposition: "broken",
    };
  }
  const rateLimited = httpStatus === "429" || status === "RESOURCE_EXHAUSTED";
  // A 404 before the model answered is an unknown or unentitled model; after, a transient edge error.
  const transientNotFound = httpStatus === "404" && reachedModel;
  const reset = parseResetInfo(text, now);
  const messageText = (rawMessage ?? "").trim();

  if (rateLimited) {
    const isQuotaMessage = /\bquota\b/i.test(messageText) && reset.resetDelay !== undefined;
    return {
      errorCode: isQuotaMessage ? "antigravity_quota_exhausted" : "rate_limited",
      ...(status ? { providerCode: status } : {}),
      errorClass: "usage_limit",
      message: messageText || formatQuotaMessage(reset),
      retryable: true,
      ...(reset.resetAt ? { resetAt: reset.resetAt } : {}),
      ...(reset.resetDelay ? { resetDelay: reset.resetDelay } : {}),
      threadDisposition: "reusable",
    };
  }

  return {
    errorCode: "antigravity_provider_error",
    ...(status ? { providerCode: status } : {}),
    errorClass: "provider_error",
    message: messageText || "Antigravity stopped this turn because of an error.",
    retryable: transientNotFound || Number(httpStatus) >= 500,
    ...(reset.resetAt ? { resetAt: reset.resetAt } : {}),
    ...(reset.resetDelay ? { resetDelay: reset.resetDelay } : {}),
    threadDisposition: "reusable",
    ...(transientNotFound ? { resumeWith: "continue" as const } : {}),
  };
}

function classifyTurnStep(
  stopReason: StopReason | undefined,
  step: LastTrajectoryStep | undefined,
  now: Date | undefined,
): AntigravityTurnFailure | undefined {
  const errorText =
    step?.type === ERROR_STEP_TYPE
      ? new TextDecoder().decode(step.payload ?? new Uint8Array())
      : undefined;
  // The agent maps only the SDK's QUOTA_EXHAUSTED stop reason to `refusal`.
  if (errorText === undefined && stopReason !== "refusal") {
    return undefined;
  }
  return classifyAntigravityErrorText(errorText ?? "", {
    ...(stopReason !== undefined ? { stopReason } : {}),
    reachedModel: step?.reachedModel === true,
    ...(now !== undefined ? { now } : {}),
    fromErrorStep: errorText !== undefined,
  });
}

/**
 * Best-effort watcher around Antigravity's native SQLite trajectory database
 * (`<geminiHome>/antigravity-acp/conversations/<sessionId>.db`).
 *
 * Captures the step index before a prompt runs, and on turn end/error reads only steps
 * added by this prompt (read-only) to extract structured quota, transport, and broken-session
 * diagnostics. Never throws if the DB is absent, locked, symlinked, or uses a different schema.
 */
export async function watchAntigravityTurnOutcome(
  profileDirectory: string,
  sessionId: string,
  turnStart?: AntigravityTurnOutcomeWatcher,
): Promise<AntigravityTurnOutcomeWatcher> {
  const typedOnly: AntigravityTurnOutcomeWatcher = {
    async inspect(stopReason, options) {
      const now = options?.retired ? undefined : (options?.now ?? new Date());
      return classifyTurnStep(stopReason, undefined, now);
    },
  };

  if (!NATIVE_SESSION_ID.test(sessionId)) {
    return typedOnly;
  }

  const segments = [...CONVERSATION_SEGMENTS, `${sessionId}.db`];

  let before:
    | {
        readonly root: string;
        readonly identity: { readonly dev: number; readonly ino: number } | undefined;
        readonly startIndex: number | undefined;
      }
    | undefined;

  try {
    const root = await antigravityProfileRoot(profileDirectory);
    if (root === undefined) return typedOnly;
    if ((await antigravityManagedPath(root, CONVERSATION_SEGMENTS, "directory")) === undefined) {
      return typedOnly;
    }
    const dbEntry = await antigravityManagedPath(root, segments, "file");
    if (dbEntry === undefined) {
      // A path that exists but failed the managed-path check is a symlink or foreign entry.
      const present = await fsp.lstat(path.join(root, ...segments)).then(
        () => true,
        () => false,
      );
      if (present) return typedOnly;
      before = { root, identity: undefined, startIndex: -1 };
    } else {
      before = {
        root,
        identity: { dev: dbEntry.info.dev, ino: dbEntry.info.ino },
        startIndex: undefined,
      };
    }
  } catch {
    return typedOnly;
  }

  const startIndex =
    before.startIndex ?? readStepsSync(path.join(before.root, ...segments), queryLastStepIndex);
  if (startIndex === undefined) {
    return typedOnly;
  }

  const turnBaseline = turnStart ? promptBaselines.get(turnStart) : undefined;
  const turnStartIndex =
    turnBaseline !== undefined &&
    turnBaseline.root === before.root &&
    turnBaseline.sessionId === sessionId &&
    turnBaseline.startIndex <= startIndex &&
    (turnBaseline.identity === undefined ||
      (before.identity !== undefined &&
        turnBaseline.identity.dev === before.identity.dev &&
        turnBaseline.identity.ino === before.identity.ino))
      ? turnBaseline.startIndex
      : startIndex;

  const watcher: AntigravityTurnOutcomeWatcher = {
    async inspect(stopReason, options) {
      try {
        const after = await antigravityManagedPath(before.root, segments, "file");
        const sameFile =
          after !== undefined &&
          (before.identity === undefined ||
            (after.info.dev === before.identity.dev && after.info.ino === before.identity.ino));
        const step = sameFile
          ? readStepsSync(after.path, queryLastStepAfter(startIndex, turnStartIndex))
          : undefined;
        const now = options?.retired ? undefined : (options?.now ?? new Date());
        return classifyTurnStep(stopReason, step, now);
      } catch {
        const now = options?.retired ? undefined : (options?.now ?? new Date());
        return classifyTurnStep(stopReason, undefined, now);
      }
    },
  };

  promptBaselines.set(watcher, {
    root: before.root,
    sessionId,
    identity: before.identity,
    startIndex,
  });

  return watcher;
}
