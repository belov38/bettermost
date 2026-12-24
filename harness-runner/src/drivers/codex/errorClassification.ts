// Strip CSI, OSC, charset designations (e.g. `tput sgr0` -> ESC ( B), and cursor/keypad controls.
const TERMINAL_ESCAPE_RE =
  /\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\)|[ -/]+[0-~]|[78=>])/gu;

export function stripTerminalEscapes(text: string): string {
  return text.replace(TERMINAL_ESCAPE_RE, "");
}

export interface CodexRateLimitWindow {
  readonly usedPercent: number;
  readonly resetsAt?: number | null;
  readonly windowDurationMins?: number | null;
}

export interface CodexRateLimitSnapshot {
  readonly limitId?: string | null;
  readonly planType?: string | null;
  readonly rateLimitReachedType?: string | null;
  readonly primary?: CodexRateLimitWindow | null;
  readonly secondary?: CodexRateLimitWindow | null;
  readonly individualLimit?: {
    readonly remainingPercent: number;
    readonly resetsAt: number;
  } | null;
}

export type CodexFailureClass = "usage_limit" | "provider_error" | "transport_error";

export interface ClassifiedCodexFailure {
  readonly errorClass: CodexFailureClass;
  readonly errorCode: string;
  readonly nativeCode?: string;
  readonly message: string;
  readonly resetAt: string | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseWindow(raw: unknown): CodexRateLimitWindow | null {
  if (!isRecord(raw) || typeof raw.usedPercent !== "number" || !Number.isFinite(raw.usedPercent)) {
    return null;
  }
  return {
    usedPercent: raw.usedPercent,
    resetsAt: typeof raw.resetsAt === "number" && Number.isFinite(raw.resetsAt) ? raw.resetsAt : null,
    windowDurationMins:
      typeof raw.windowDurationMins === "number" && Number.isFinite(raw.windowDurationMins)
        ? raw.windowDurationMins
        : null,
  };
}

export function parseCodexRateLimitSnapshot(raw: unknown): CodexRateLimitSnapshot | undefined {
  if (!isRecord(raw)) {
    return undefined;
  }
  const individualRaw = isRecord(raw.individualLimit) ? raw.individualLimit : undefined;
  const individualLimit =
    individualRaw &&
    typeof individualRaw.remainingPercent === "number" &&
    Number.isFinite(individualRaw.remainingPercent) &&
    typeof individualRaw.resetsAt === "number" &&
    Number.isFinite(individualRaw.resetsAt)
      ? {
          remainingPercent: individualRaw.remainingPercent,
          resetsAt: individualRaw.resetsAt,
        }
      : null;

  return {
    limitId: typeof raw.limitId === "string" ? raw.limitId : null,
    planType: typeof raw.planType === "string" ? raw.planType : null,
    rateLimitReachedType:
      typeof raw.rateLimitReachedType === "string" ? raw.rateLimitReachedType : null,
    primary: parseWindow(raw.primary),
    secondary: parseWindow(raw.secondary),
    individualLimit,
  };
}

export function mergeCodexRateLimits(
  previous: CodexRateLimitSnapshot | undefined,
  incoming: CodexRateLimitSnapshot | undefined,
): CodexRateLimitSnapshot | undefined {
  if (!incoming) {
    return previous;
  }
  // Model-specific limits do not overwrite the main codex allowance snapshot.
  if (incoming.limitId && incoming.limitId !== "codex") {
    return previous;
  }
  return {
    limitId: incoming.limitId ?? previous?.limitId ?? null,
    planType: incoming.planType ?? previous?.planType ?? null,
    rateLimitReachedType: incoming.rateLimitReachedType ?? previous?.rateLimitReachedType ?? null,
    primary: incoming.primary !== undefined ? incoming.primary : (previous?.primary ?? null),
    secondary: incoming.secondary !== undefined ? incoming.secondary : (previous?.secondary ?? null),
    individualLimit:
      incoming.individualLimit !== undefined
        ? incoming.individualLimit
        : (previous?.individualLimit ?? null),
  };
}

function isoFromEpochSeconds(value: number | null | undefined): string | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return undefined;
  }
  const date = new Date(value * 1000);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

/**
 * Returns the active (non-expired) exhausted quota window from a Codex rate-limit snapshot,
 * or `undefined` if no allowance window is currently exhausted.
 */
export function activeCodexUsageLimit(
  snapshot: CodexRateLimitSnapshot | undefined,
  nowMs?: number,
): { readonly resetAt: string | null } | undefined {
  if (!snapshot) {
    return undefined;
  }
  if (snapshot.limitId && snapshot.limitId !== "codex") {
    return undefined;
  }

  const windows: Array<{ readonly usedPercent: number; readonly resetsAt?: string }> = [];
  for (const w of [snapshot.primary, snapshot.secondary]) {
    if (!w || !Number.isFinite(w.usedPercent)) continue;
    const resetsAt = isoFromEpochSeconds(w.resetsAt);
    windows.push({
      usedPercent: Math.max(0, Math.min(100, w.usedPercent)),
      ...(resetsAt ? { resetsAt } : {}),
    });
  }
  if (snapshot.individualLimit && Number.isFinite(snapshot.individualLimit.remainingPercent)) {
    const resetsAt = isoFromEpochSeconds(snapshot.individualLimit.resetsAt);
    windows.push({
      usedPercent: Math.max(0, Math.min(100, 100 - snapshot.individualLimit.remainingPercent)),
      ...(resetsAt ? { resetsAt } : {}),
    });
  }

  let resetAt: string | undefined;
  for (const window of windows) {
    if (window.usedPercent < 100) {
      continue;
    }
    if (!window.resetsAt) {
      return { resetAt: null };
    }
    const resetMs = Date.parse(window.resetsAt);
    if (nowMs !== undefined && resetMs <= nowMs) {
      continue;
    }
    if (resetAt === undefined || resetMs > Date.parse(resetAt)) {
      resetAt = window.resetsAt;
    }
  }

  return resetAt === undefined ? undefined : { resetAt };
}

export function extractCodexErrorCode(errorInfo: unknown): string | undefined {
  if (typeof errorInfo === "string" && errorInfo.length > 0) {
    return errorInfo;
  }
  if (isRecord(errorInfo)) {
    const firstKey = Object.keys(errorInfo)[0];
    return firstKey && firstKey.length > 0 ? firstKey : undefined;
  }
  return undefined;
}

export function codexErrorHttpStatus(errorInfo: unknown): number | null {
  if (!isRecord(errorInfo)) {
    return null;
  }
  const detail = Object.values(errorInfo)[0];
  if (isRecord(detail) && typeof detail.httpStatusCode === "number") {
    return detail.httpStatusCode;
  }
  return null;
}

export function codexExhaustionHttpStatus(errorInfo: unknown): number | null {
  if (!isRecord(errorInfo) || !("responseTooManyFailedAttempts" in errorInfo)) {
    return null;
  }
  const detail = errorInfo.responseTooManyFailedAttempts;
  if (isRecord(detail) && typeof detail.httpStatusCode === "number") {
    return detail.httpStatusCode;
  }
  return null;
}

export function isExplicitQuotaMessage(message: string): boolean {
  return /\byou['’]ve hit your usage limit\b/i.test(message);
}

export function isCodexUsageLimitError(
  nativeCode: string | undefined,
  errorInfo: unknown,
): boolean {
  return (
    nativeCode === "usageLimitExceeded" ||
    nativeCode === "rateLimitExceeded" ||
    codexExhaustionHttpStatus(errorInfo) === 429
  );
}

export function isGeneric429Retry(
  nativeCode: string | undefined,
  errorInfo: unknown,
): boolean {
  return !isCodexUsageLimitError(nativeCode, errorInfo) && codexErrorHttpStatus(errorInfo) === 429;
}

export function needsQuotaCheckForStalledRetry(
  nativeCode: string | undefined,
  errorInfo: unknown,
  message: string,
): boolean {
  return isGeneric429Retry(nativeCode, errorInfo) && !isExplicitQuotaMessage(message);
}

/** Adapted from T3 Code `isCodexRejectedAudioInput` (#56645, #61823, #63426). */
export function isCodexRejectedAudioInput(nativeCode: string | undefined, message: string): boolean {
  return (
    (nativeCode === "badRequest" && message.includes("The audio input is too long")) ||
    // Codex reports an oversized audio data URL with code "other".
    message.includes(".audio_url': string too long") ||
    // Codex can list audio support for a model whose backend rejects it.
    message.includes("Audio input is not supported by this model")
  );
}

export function classifyCodexTerminalFailure(input: {
  readonly nativeCode?: string;
  readonly errorInfo?: unknown;
  readonly message: string;
  /** Text of the `error` notification before the failed turn, whose own message can be generic. */
  readonly notifiedMessage?: string;
  readonly rateLimitSnapshot?: CodexRateLimitSnapshot;
  readonly nowMs?: number;
  readonly fromStalledRetry?: boolean;
}): ClassifiedCodexFailure {
  const cleanMessage = stripTerminalEscapes(input.message).trim() || "Codex turn failed";
  const { nativeCode, errorInfo } = input;

  // Codex keeps a rejected audio input in its native thread, so every later turn there fails
  // too. Report the native session as lost so the server clears it and resumes via handoff.
  if (
    isCodexRejectedAudioInput(nativeCode, cleanMessage) ||
    isCodexRejectedAudioInput(nativeCode, input.notifiedMessage ?? "")
  ) {
    return {
      errorClass: "provider_error",
      errorCode: "session_lost",
      ...(nativeCode ? { nativeCode } : {}),
      message: cleanMessage,
      resetAt: null,
    };
  }

  if (isCodexUsageLimitError(nativeCode, errorInfo)) {
    const limit = activeCodexUsageLimit(input.rateLimitSnapshot, input.nowMs);
    return {
      errorClass: "usage_limit",
      errorCode: "usage_limit",
      ...(nativeCode ? { nativeCode } : {}),
      message: cleanMessage,
      resetAt: limit?.resetAt ?? null,
    };
  }

  if (isGeneric429Retry(nativeCode, errorInfo)) {
    if (isExplicitQuotaMessage(cleanMessage)) {
      const limit = activeCodexUsageLimit(input.rateLimitSnapshot, input.nowMs);
      return {
        errorClass: "usage_limit",
        errorCode: "usage_limit",
        ...(nativeCode ? { nativeCode } : {}),
        message: cleanMessage,
        resetAt: limit?.resetAt ?? null,
      };
    }

    // A transient 429 retry stall only implies quota exhaustion when an active
    // (non-expired) allowance window confirms 100% usage.
    if (input.fromStalledRetry) {
      const limit = activeCodexUsageLimit(input.rateLimitSnapshot, input.nowMs);
      if (limit) {
        return {
          errorClass: "usage_limit",
          errorCode: "usage_limit",
          ...(nativeCode ? { nativeCode } : {}),
          message: cleanMessage,
          resetAt: limit.resetAt,
        };
      }
      return {
        errorClass: "provider_error",
        errorCode: "provider_error",
        ...(nativeCode ? { nativeCode } : {}),
        message: `The provider rate-limited the request and the retry timed out.\n${cleanMessage}`,
        resetAt: null,
      };
    }

    return {
      errorClass: "provider_error",
      errorCode: nativeCode ?? "provider_error",
      ...(nativeCode ? { nativeCode } : {}),
      message: cleanMessage,
      resetAt: null,
    };
  }

  const isTransport =
    isRecord(errorInfo) &&
    ("responseStreamDisconnected" in errorInfo ||
      "responseStreamConnectionFailed" in errorInfo ||
      "httpConnectionFailed" in errorInfo) &&
    codexErrorHttpStatus(errorInfo) === null;

  return {
    errorClass: isTransport ? "transport_error" : "provider_error",
    errorCode: nativeCode ?? "codex_turn_failed",
    ...(nativeCode ? { nativeCode } : {}),
    message: cleanMessage,
    resetAt: null,
  };
}
