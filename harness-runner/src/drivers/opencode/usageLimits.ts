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

export const OPENCODE_USAGE_UNSUPPORTED_MESSAGE =
  "OpenCode does not report usage limits for this connection.";
export const OPENCODE_USAGE_FAILED_MESSAGE = "Could not read OpenCode usage limits.";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isoFromTimestamp(value: unknown): string | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    const dt = new Date(value);
    return Number.isNaN(dt.getTime()) ? undefined : dt.toISOString();
  }
  if (typeof value === "string" && value.trim()) {
    const ms = Date.parse(value);
    return Number.isFinite(ms) ? new Date(ms).toISOString() : undefined;
  }
  return undefined;
}

function budgetPercent(spent: number, limit: number): number {
  return limit <= 0 ? 100 : clampPercent((spent / limit) * 100);
}

/**
 * Parses OpenCode v2 `GET /api/experimental/usage/limits` JSON body.
 */
export function parseOpenCodeV2UsageLimits(
  raw: unknown,
  checkedAt: string,
): ProviderUsageLimitsSnapshot {
  if (!isRecord(raw) || !("data" in raw)) {
    return makeUnavailableUsageLimits({
      checkedAt,
      reason: "probe_failed",
      message: OPENCODE_USAGE_FAILED_MESSAGE,
    });
  }
  if (raw.data === null || !isRecord(raw.data)) {
    return makeUnavailableUsageLimits({
      checkedAt,
      reason: "unsupported",
      message: OPENCODE_USAGE_UNSUPPORTED_MESSAGE,
    });
  }

  const go = isRecord(raw.data.go) ? raw.data.go : undefined;
  const budgets = Array.isArray(raw.data.budgets) ? raw.data.budgets : [];
  if (!go && budgets.length === 0) {
    return makeUnavailableUsageLimits({
      checkedAt,
      reason: "unsupported",
      message: OPENCODE_USAGE_UNSUPPORTED_MESSAGE,
    });
  }

  const windows: ProviderUsageWindow[] = [];

  if (go) {
    const specs: ReadonlyArray<
      readonly [string, ProviderUsageWindowKind, number | undefined]
    > = [
      ["rolling", "session", 5 * 60],
      ["weekly", "weekly", 7 * 24 * 60],
      ["monthly", "monthly", undefined],
    ];
    for (const [key, kind, durationMins] of specs) {
      const meter = isRecord(go[key]) ? go[key] : undefined;
      if (!meter || typeof meter.percent !== "number" || !Number.isFinite(meter.percent)) {
        continue;
      }
      const resetsAt = isoFromTimestamp(meter.resetsAt);
      windows.push(
        makeUsageWindow({
          id: `go_${key}`,
          kind,
          label: `Go ${kind}`,
          usedPercent: meter.limited === true ? 100 : meter.percent,
          ...(resetsAt ? { resetsAt } : {}),
          ...(durationMins !== undefined ? { windowDurationMins: durationMins } : {}),
        }),
      );
    }
  }

  for (const rawBudget of budgets) {
    if (!isRecord(rawBudget)) continue;
    const budgetId = typeof rawBudget.id === "string" ? rawBudget.id.trim() : "";
    const limit = typeof rawBudget.limit === "number" ? rawBudget.limit : NaN;
    const spent = typeof rawBudget.spent === "number" ? rawBudget.spent : NaN;
    if (!budgetId || !Number.isFinite(limit) || !Number.isFinite(spent)) {
      continue;
    }
    const scope = rawBudget.shared === true || rawBudget.scope === "combined" ? "Shared" : "Individual";
    const suffix = `on the ${scope.toLowerCase()} Console budget`;
    const per = rawBudget.per === "model" ? "model" : "set";
    const coverage = rawBudget.coverage === "models" ? "models" : "all";
    const rawModels = Array.isArray(rawBudget.models) ? rawBudget.models : [];
    const models = rawModels.filter(
      (m): m is { providerID: string; modelID: string; name: string; spent?: number } =>
        isRecord(m) &&
        typeof m.providerID === "string" &&
        typeof m.modelID === "string" &&
        typeof m.name === "string",
    );
    const resetsAt = isoFromTimestamp(rawBudget.resetsAt);

    if (
      per === "model" &&
      coverage === "models" &&
      models.length > 0 &&
      models.every((m) => typeof m.spent === "number" && Number.isFinite(m.spent))
    ) {
      for (const m of models) {
        windows.push(
          makeUsageWindow({
            id: `budget_${budgetId}_${m.providerID}_${m.modelID}`,
            kind: "other",
            label: `${m.name} ${suffix}`,
            modelIds: [`${m.providerID}/${m.modelID}`],
            usedPercent: budgetPercent(m.spent ?? spent, limit),
            ...(resetsAt ? { resetsAt } : {}),
          }),
        );
      }
    } else {
      const covered =
        coverage === "all"
          ? "all spend"
          : models.map((m) => m.name).join(", ") || "selected models";
      const label =
        per === "model"
          ? `Most used model across ${covered} ${suffix}`
          : coverage === "all"
            ? `${scope} Console budget for all spend`
            : `${covered} ${suffix}`;
      windows.push(
        makeUsageWindow({
          id: `budget_${budgetId}`,
          kind: "other",
          label,
          ...(coverage === "models" && per !== "model"
            ? { modelIds: models.map((m) => `${m.providerID}/${m.modelID}`) }
            : {}),
          usedPercent: budgetPercent(spent, limit),
          ...(resetsAt ? { resetsAt } : {}),
        }),
      );
    }
  }

  return makeUsageLimitsSnapshot({
    checkedAt,
    windows,
    driverKind: "opencode",
  });
}
