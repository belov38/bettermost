// Portions adapted from T3 Code (https://github.com/pingdotgg/t3code, MIT License, Copyright (c) T3 Tools).
import {
  clampPercent,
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
const SCOPED_WINDOW_PREFIX = "seven_day_";
const OVERAGE_INCLUDED_EVENT_TYPE = "seven_day_overage_included";

export const CLAUDE_USAGE_API_KEY_MESSAGE =
  "API key connections do not have subscription usage limits.";
export const CLAUDE_USAGE_FAILED_MESSAGE = "Could not read Claude usage limits.";

const WINDOW_SPECS: Readonly<
  Record<string, { readonly kind: ProviderUsageWindowKind; readonly label: string; readonly mins: number }>
> = {
  five_hour: { kind: "session", label: "Session", mins: SESSION_MINS },
  seven_day: { kind: "weekly", label: "Weekly", mins: WEEK_MINS },
};

export interface ClaudeScopedLimitNames {
  readonly displayNames: ReadonlyArray<string>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function scopeToken(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, "_");
}

function scopedWindowId(displayName: string): string {
  return `${SCOPED_WINDOW_PREFIX}${scopeToken(displayName)}`;
}

function isoFromEpochSeconds(value: unknown): string | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return undefined;
  }
  const dt = new Date(value * 1000);
  return Number.isNaN(dt.getTime()) ? undefined : dt.toISOString();
}

function isoFromString(value: unknown): string | undefined {
  if (typeof value !== "string" || !value.trim()) {
    return undefined;
  }
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : undefined;
}

function percentFromAmounts(used: unknown, limit: unknown): number | undefined {
  if (
    typeof used !== "number" ||
    typeof limit !== "number" ||
    !Number.isFinite(used) ||
    !Number.isFinite(limit) ||
    used < 0 ||
    limit <= 0
  ) {
    return undefined;
  }
  const pct = (used / limit) * 100;
  return Number.isFinite(pct) ? clampPercent(pct) : undefined;
}

function readSpendPercent(rateLimits: Record<string, unknown>): number | undefined {
  const spend = isRecord(rateLimits.spend) ? rateLimits.spend : undefined;
  if (spend && spend.enabled === true && isRecord(spend.used) && isRecord(spend.limit)) {
    const usedCurrency = typeof spend.used.currency === "string" ? spend.used.currency.trim() : "";
    const limitCurrency = typeof spend.limit.currency === "string" ? spend.limit.currency.trim() : "";
    if (
      usedCurrency.length > 0 &&
      usedCurrency === limitCurrency &&
      typeof spend.used.exponent === "number" &&
      spend.used.exponent === spend.limit.exponent
    ) {
      const pct = percentFromAmounts(spend.used.amount_minor, spend.limit.amount_minor);
      if (pct !== undefined) {
        return pct;
      }
    }
  }

  const extra = isRecord(rateLimits.extra_usage) ? rateLimits.extra_usage : undefined;
  if (extra?.is_enabled !== true) {
    return undefined;
  }
  const pct =
    percentFromAmounts(extra.used_credits, extra.monthly_limit) ??
    (typeof extra.utilization === "number" ? extra.utilization : undefined);
  return typeof pct === "number" && Number.isFinite(pct) && pct >= 0 ? clampPercent(pct) : undefined;
}

/**
 * Maps Claude Agent SDK `get_usage` / `usage_EXPERIMENTAL_...` response (0–100 utilization)
 * into a normalized `ProviderUsageLimitsSnapshot`.
 */
export function parseClaudeUsageResponse(
  response: unknown,
  checkedAt: string,
): { readonly limits: ProviderUsageLimitsSnapshot; readonly names: ClaudeScopedLimitNames } {
  if (!isRecord(response)) {
    return {
      limits: makeUnavailableUsageLimits({
        checkedAt,
        reason: "probe_failed",
        message: CLAUDE_USAGE_FAILED_MESSAGE,
      }),
      names: { displayNames: [] },
    };
  }

  const available = response.rate_limits_available;
  const rateLimits = isRecord(response.rate_limits) ? response.rate_limits : undefined;
  if (available === false) {
    return {
      limits: makeUnavailableUsageLimits({
        checkedAt,
        reason: "unsupported",
        message: CLAUDE_USAGE_API_KEY_MESSAGE,
      }),
      names: { displayNames: [] },
    };
  }
  if (!rateLimits) {
    return {
      limits: makeUnavailableUsageLimits({
        checkedAt,
        reason: "probe_failed",
        message: CLAUDE_USAGE_FAILED_MESSAGE,
      }),
      names: { displayNames: [] },
    };
  }

  const windows: ProviderUsageWindow[] = [];
  for (const [id, spec] of Object.entries(WINDOW_SPECS)) {
    const rawWin = isRecord(rateLimits[id]) ? rateLimits[id] : undefined;
    if (!rawWin || typeof rawWin.utilization !== "number" || !Number.isFinite(rawWin.utilization)) {
      continue;
    }
    const resetsAt = isoFromString(rawWin.resets_at);
    windows.push(
      makeUsageWindow({
        id,
        kind: spec.kind,
        label: spec.label,
        usedPercent: rawWin.utilization,
        windowDurationMins: spec.mins,
        ...(resetsAt ? { resetsAt } : {}),
      }),
    );
  }

  const scopedDisplayNames: string[] = [];
  const rawScoped = Array.isArray(rateLimits.model_scoped) ? rateLimits.model_scoped : [];
  for (const entry of rawScoped) {
    if (!isRecord(entry) || typeof entry.display_name !== "string") continue;
    if (typeof entry.utilization !== "number" || !Number.isFinite(entry.utilization)) continue;
    const displayName = entry.display_name.trim();
    if (!displayName) continue;
    const resetsAt = isoFromString(entry.resets_at);
    windows.push(
      makeUsageWindow({
        id: scopedWindowId(displayName),
        kind: "weekly",
        label: displayName,
        usedPercent: entry.utilization,
        windowDurationMins: WEEK_MINS,
        ...(resetsAt ? { resetsAt } : {}),
      }),
    );
    if (!scopedDisplayNames.includes(displayName)) {
      scopedDisplayNames.push(displayName);
    }
  }

  const spendPercent = readSpendPercent(rateLimits);
  if (spendPercent !== undefined) {
    windows.push(
      makeUsageWindow({
        id: "monthly_spend",
        kind: "monthly",
        label: "Monthly spend",
        usedPercent: spendPercent,
      }),
    );
  }

  const extra = isRecord(rateLimits.extra_usage) ? rateLimits.extra_usage : undefined;
  const zeroSpendCap = extra?.is_enabled === true && extra.monthly_limit === 0;

  return {
    limits: makeUsageLimitsSnapshot({
      checkedAt,
      windows,
      driverKind: "claude",
      zeroSpendCap,
    }),
    names: { displayNames: scopedDisplayNames },
  };
}

function readEventModelIdentifier(rawInfo: Record<string, unknown>): {
  readonly explicitDisplayName?: string;
  readonly identifier?: string;
} {
  for (const key of ["display_name", "displayName"] as const) {
    const val = rawInfo[key];
    if (typeof val === "string" && val.trim()) {
      return { explicitDisplayName: val.trim(), identifier: val.trim() };
    }
  }
  for (const key of ["model_name", "modelName", "model", "scope"] as const) {
    const val = rawInfo[key];
    if (typeof val === "string" && val.trim()) {
      return { identifier: val.trim() };
    }
  }
  return {};
}

function matchScopedDisplayName(
  identifier: string,
  knownDisplayNames: ReadonlyArray<string>,
): string | undefined {
  const lower = identifier.toLowerCase();
  const token = scopeToken(identifier);
  for (const name of knownDisplayNames) {
    if (name.toLowerCase() === lower || scopeToken(name) === token) {
      return name;
    }
  }
  // Match a unique known scoped name whose tokens appear in the model identifier (e.g. "claude-opus-4-5" -> "Opus weekly").
  const idParts = new Set(token.split("_").filter((p) => p.length > 0));
  const matches = knownDisplayNames.filter((name) => {
    const firstWord = scopeToken(name).split("_")[0];
    return Boolean(firstWord) && (idParts.has(firstWord!) || lower.includes(firstWord!));
  });
  return matches.length === 1 ? matches[0] : undefined;
}

/**
 * Maps a streaming `rate_limit_event` (`rate_limit_info` / `SDKRateLimitInfo`) where
 * utilization is reported in 0..1 into incremental usage windows.
 */
export function parseClaudeRateLimitEvent(
  rawInfo: unknown,
  scopedNames?: ClaudeScopedLimitNames,
): ReadonlyArray<ProviderUsageWindow> {
  if (!isRecord(rawInfo)) {
    return [];
  }
  const type =
    (typeof rawInfo.rateLimitType === "string" ? rawInfo.rateLimitType : undefined) ??
    (typeof rawInfo.rate_limit_type === "string" ? rawInfo.rate_limit_type : undefined);
  const utilization = rawInfo.utilization;
  if (!type || typeof utilization !== "number" || !Number.isFinite(utilization)) {
    return [];
  }
  const usedPercent = utilization * 100;
  const resetsAt =
    isoFromEpochSeconds(rawInfo.resetsAt ?? rawInfo.resets_at) ??
    isoFromString(rawInfo.resetsAt ?? rawInfo.resets_at);

  const spec = Object.hasOwn(WINDOW_SPECS, type) ? WINDOW_SPECS[type] : undefined;
  if (spec) {
    return [
      makeUsageWindow({
        id: type,
        kind: spec.kind,
        label: spec.label,
        usedPercent,
        windowDurationMins: spec.mins,
        ...(resetsAt ? { resetsAt } : {}),
      }),
    ];
  }
  if (type === OVERAGE_INCLUDED_EVENT_TYPE) {
    // Only map overage-included events when the event itself identifies the target model/scope;
    // never guess model_scoped[0] by position.
    const { explicitDisplayName, identifier } = readEventModelIdentifier(rawInfo);
    if (!identifier) {
      return [];
    }
    const resolvedName =
      matchScopedDisplayName(identifier, scopedNames?.displayNames ?? []) ?? explicitDisplayName;
    if (!resolvedName) {
      return [];
    }
    return [
      makeUsageWindow({
        id: scopedWindowId(resolvedName),
        kind: "weekly",
        label: resolvedName,
        usedPercent,
        windowDurationMins: WEEK_MINS,
        ...(resetsAt ? { resetsAt } : {}),
      }),
    ];
  }
  return [];
}
