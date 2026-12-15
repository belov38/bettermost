// Portions adapted from T3 Code (https://github.com/pingdotgg/t3code, MIT License, Copyright (c) T3 Tools).
import {
  makeUnavailableUsageLimits,
  makeUsageLimitsSnapshot,
  makeUsageWindow,
} from "../../core/usageLimits.js";
import type {
  ProviderUsageLimitsSnapshot,
  ProviderUsageWindow,
  ProviderUsageWindowKind,
} from "../../protocol/types.js";

const SESSION_MINS = 5 * 60;
const WEEK_MINS = 7 * 24 * 60;
const MONTH_MINS = 30 * 24 * 60;

export const CODEX_USAGE_API_KEY_MESSAGE =
  "API key connections do not have subscription usage limits.";
export const CODEX_USAGE_CHATGPT_SHARING_MESSAGE =
  "ChatGPT account connections do not report usage limits here.";
export const CODEX_USAGE_FAILED_MESSAGE = "Could not read Codex usage limits.";

export interface CodexRateLimitWindowRaw {
  readonly usedPercent?: number | null;
  readonly resetsAt?: number | null;
  readonly windowDurationMins?: number | null;
}

export interface CodexRateLimitSnapshotRaw {
  readonly limitId?: string | null;
  readonly planType?: string | null;
  readonly rateLimitReachedType?: string | null;
  readonly primary?: CodexRateLimitWindowRaw | null;
  readonly secondary?: CodexRateLimitWindowRaw | null;
  readonly individualLimit?: {
    readonly remainingPercent?: number | null;
    readonly resetsAt?: number | null;
  } | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isoFromEpochSeconds(value: number | null | undefined): string | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return undefined;
  }
  const dt = new Date(value * 1000);
  return Number.isNaN(dt.getTime()) ? undefined : dt.toISOString();
}

function kindForDuration(mins: number): ProviderUsageWindowKind {
  if (mins >= MONTH_MINS) return "monthly";
  if (mins >= WEEK_MINS) return "weekly";
  return "session";
}

function labelForKind(kind: ProviderUsageWindowKind): string {
  if (kind === "session") return "Session";
  if (kind === "weekly") return "Weekly";
  return "Monthly";
}

/**
 * Checks whether a Codex `account/read` result can report subscription usage limits.
 */
export function codexAccountSupportsUsageLimits(
  accountRes: Record<string, unknown> | undefined,
): { readonly supported: true } | { readonly supported: false; readonly message: string } {
  const account = isRecord(accountRes?.account) ? accountRes.account : undefined;
  if (!account) {
    return { supported: false, message: CODEX_USAGE_API_KEY_MESSAGE };
  }
  const accountType = typeof account.type === "string" ? account.type.trim().toLowerCase() : "";
  const authMode = typeof account.authMode === "string" ? account.authMode.trim().toLowerCase() : "";
  if (accountType === "apikey" || accountType === "api_key" || authMode === "apikey") {
    return { supported: false, message: CODEX_USAGE_API_KEY_MESSAGE };
  }
  if (account.subscriptionSharing === true) {
    return { supported: false, message: CODEX_USAGE_CHATGPT_SHARING_MESSAGE };
  }
  return { supported: true };
}

export function codexRateLimitsToWindows(
  snapshot: CodexRateLimitSnapshotRaw | undefined | null,
): ReadonlyArray<ProviderUsageWindow> {
  if (!snapshot) {
    return [];
  }
  // Keep model-specific limits out of main allowance rows; older CLIs omit limitId.
  if (snapshot.limitId && snapshot.limitId !== "codex") {
    return [];
  }
  const isMonthlyPlan = snapshot.planType === "free" || snapshot.planType === "go";
  const slots: ReadonlyArray<readonly [string, CodexRateLimitWindowRaw | null | undefined, number]> = [
    ["primary", snapshot.primary, isMonthlyPlan ? MONTH_MINS : SESSION_MINS],
    ["secondary", snapshot.secondary, WEEK_MINS],
  ];

  const windows: ProviderUsageWindow[] = [];
  for (const [id, win, fallbackMins] of slots) {
    if (!win || typeof win.usedPercent !== "number" || !Number.isFinite(win.usedPercent)) {
      continue;
    }
    const windowDurationMins =
      typeof win.windowDurationMins === "number" && Number.isFinite(win.windowDurationMins)
        ? win.windowDurationMins
        : fallbackMins;
    const kind = kindForDuration(windowDurationMins);
    const resetsAt = isoFromEpochSeconds(win.resetsAt);
    windows.push(
      makeUsageWindow({
        id,
        kind,
        label: labelForKind(kind),
        usedPercent: win.usedPercent,
        windowDurationMins,
        ...(resetsAt ? { resetsAt } : {}),
      }),
    );
  }

  const individual = snapshot.individualLimit;
  if (
    individual &&
    typeof individual.remainingPercent === "number" &&
    Number.isFinite(individual.remainingPercent)
  ) {
    const resetsAt = isoFromEpochSeconds(individual.resetsAt);
    windows.push(
      makeUsageWindow({
        id: "individual",
        kind: "monthly",
        label: "Monthly credit limit",
        usedPercent: 100 - individual.remainingPercent,
        ...(resetsAt ? { resetsAt } : {}),
      }),
    );
  }

  return windows;
}

export function parseCodexRateLimitsResponse(
  raw: unknown,
  checkedAt: string,
): ProviderUsageLimitsSnapshot {
  if (!isRecord(raw)) {
    return makeUnavailableUsageLimits({
      checkedAt,
      reason: "probe_failed",
      message: CODEX_USAGE_FAILED_MESSAGE,
    });
  }
  const byLimitId = isRecord(raw.rateLimitsByLimitId) ? raw.rateLimitsByLimitId : undefined;
  const preferred =
    (byLimitId && isRecord(byLimitId.codex) ? (byLimitId.codex as CodexRateLimitSnapshotRaw) : undefined) ??
    (isRecord(raw.rateLimits) ? (raw.rateLimits as CodexRateLimitSnapshotRaw) : undefined) ??
    (raw as CodexRateLimitSnapshotRaw);

  const windows = codexRateLimitsToWindows(preferred);
  return makeUsageLimitsSnapshot({
    checkedAt,
    windows,
    driverKind: "codex",
  });
}

export function parseCodexRateLimitsNotification(
  params: Record<string, unknown>,
): ReadonlyArray<ProviderUsageWindow> {
  const byLimitId = isRecord(params.rateLimitsByLimitId) ? params.rateLimitsByLimitId : undefined;
  const snapshot =
    (byLimitId && isRecord(byLimitId.codex) ? (byLimitId.codex as CodexRateLimitSnapshotRaw) : undefined) ??
    (isRecord(params.rateLimits) ? (params.rateLimits as CodexRateLimitSnapshotRaw) : undefined) ??
    (isRecord(params.rate_limits) ? (params.rate_limits as CodexRateLimitSnapshotRaw) : undefined);
  return codexRateLimitsToWindows(snapshot);
}
