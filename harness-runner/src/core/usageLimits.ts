// Portions adapted from T3 Code (https://github.com/pingdotgg/t3code, MIT License, Copyright (c) T3 Tools).
import type {
  AgentDriverKind,
  ProviderUsageLimitsSnapshot,
  ProviderUsageLimitsUnavailableReason,
  ProviderUsageWindow,
  ProviderUsageWindowKind,
} from "../protocol/types.js";

const WINDOW_KIND_ORDER: Readonly<Record<ProviderUsageWindowKind, number>> = {
  session: 0,
  weekly: 1,
  monthly: 2,
  other: 3,
};

export const DEFAULT_USAGE_LIMITS_CACHE_TTL_MS = 60_000;

export function clampPercent(value: number): number {
  if (!Number.isFinite(value)) {
    return 0;
  }
  const clamped = Math.max(0, Math.min(100, value));
  return Math.round(clamped * 10) / 10;
}

export function remainingPercentFromUsed(usedPercent: number): number {
  const clampedUsed = clampPercent(usedPercent);
  return Math.round((100 - clampedUsed) * 10) / 10;
}

export function makeUsageWindow(input: {
  readonly id: string;
  readonly kind: ProviderUsageWindowKind;
  readonly label: string;
  readonly usedPercent: number;
  readonly modelFamily?: string;
  readonly modelIds?: ReadonlyArray<string>;
  readonly resetsAt?: string;
  readonly windowDurationMins?: number;
}): ProviderUsageWindow {
  const used_percent = clampPercent(input.usedPercent);
  const remaining_percent = remainingPercentFromUsed(used_percent);
  return {
    id: input.id,
    kind: input.kind,
    label: input.label,
    ...(input.modelFamily ? { model_family: input.modelFamily } : {}),
    ...(input.modelIds !== undefined ? { model_ids: [...input.modelIds] } : {}),
    used_percent,
    remaining_percent,
    ...(input.resetsAt ? { resets_at: input.resetsAt } : {}),
    ...(input.windowDurationMins !== undefined && input.windowDurationMins > 0
      ? { window_duration_mins: Math.round(input.windowDurationMins) }
      : {}),
  };
}

function antigravityWindowGroup(
  window: Pick<ProviderUsageWindow, "id" | "label" | "model_family">,
): { readonly rank: number; readonly key: string } {
  const family = window.model_family?.trim().toLowerCase();
  const label = window.label.trim().toLowerCase();
  const labelGroup = label.match(/^(.+?)(?: · .+| session| weekly)$/)?.[1]?.trim();
  const idPrefix = window.id.match(/^(.+)-[^-]+$/)?.[1]?.toLowerCase();
  const key =
    family ??
    idPrefix ??
    (labelGroup && labelGroup !== "antigravity" ? labelGroup : undefined) ??
    window.id.toLowerCase();

  if (
    family === "gemini" ||
    family?.startsWith("gemini ") ||
    idPrefix === "gemini" ||
    idPrefix?.startsWith("gemini-") ||
    label === "session" ||
    label === "weekly" ||
    label.startsWith("gemini ") ||
    labelGroup?.startsWith("gemini")
  ) {
    return { rank: 0, key: idPrefix ?? "gemini" };
  }
  if (
    family?.includes("claude") ||
    family?.includes("gpt") ||
    idPrefix === "3p" ||
    idPrefix?.startsWith("3p-") ||
    label.startsWith("claude and gpt ") ||
    labelGroup?.includes("claude") ||
    labelGroup?.includes("gpt")
  ) {
    return { rank: 1, key: idPrefix ?? "3p" };
  }
  return { rank: 2, key };
}

export function sortUsageWindows(
  driverKind: AgentDriverKind | undefined,
  windows: Iterable<ProviderUsageWindow>,
): ReadonlyArray<ProviderUsageWindow> {
  const list = [...windows];
  if (list.length < 2) {
    return list;
  }
  if (driverKind === "antigravity") {
    return list.sort((left, right) => {
      const leftGroup = antigravityWindowGroup(left);
      const rightGroup = antigravityWindowGroup(right);
      return (
        leftGroup.rank - rightGroup.rank ||
        leftGroup.key.localeCompare(rightGroup.key) ||
        WINDOW_KIND_ORDER[left.kind] - WINDOW_KIND_ORDER[right.kind] ||
        left.id.localeCompare(right.id)
      );
    });
  }
  return list.sort(
    (left, right) =>
      WINDOW_KIND_ORDER[left.kind] - WINDOW_KIND_ORDER[right.kind] ||
      left.id.localeCompare(right.id),
  );
}

export function makeUsageLimitsSnapshot(input: {
  readonly checkedAt: string;
  readonly windows: Iterable<ProviderUsageWindow>;
  readonly driverKind?: AgentDriverKind;
  readonly zeroSpendCap?: boolean;
}): ProviderUsageLimitsSnapshot {
  return {
    checked_at: input.checkedAt,
    windows: sortUsageWindows(input.driverKind, input.windows),
    ...(input.zeroSpendCap ? { zero_spend_cap: true } : {}),
  };
}

export function makeUnavailableUsageLimits(input: {
  readonly checkedAt: string;
  readonly reason: ProviderUsageLimitsUnavailableReason;
  readonly message?: string;
}): ProviderUsageLimitsSnapshot {
  const message = input.message?.trim();
  return {
    checked_at: input.checkedAt,
    windows: [],
    unavailable: {
      reason: input.reason,
      ...(message ? { message } : {}),
    },
  };
}

function stringArraysEqual(
  a: ReadonlyArray<string> | undefined,
  b: ReadonlyArray<string> | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  return a.every((v, i) => v === b[i]);
}

function usageWindowEquals(a: ProviderUsageWindow, b: ProviderUsageWindow): boolean {
  return (
    a.id === b.id &&
    a.kind === b.kind &&
    a.label === b.label &&
    a.model_family === b.model_family &&
    a.used_percent === b.used_percent &&
    a.remaining_percent === b.remaining_percent &&
    a.resets_at === b.resets_at &&
    a.window_duration_mins === b.window_duration_mins &&
    stringArraysEqual(a.model_ids, b.model_ids)
  );
}

/**
 * Merges a partial window update (e.g. from streaming rate-limit telemetry) into a previous snapshot.
 * Omitted windows remain unchanged; omitted resets_at / window_duration_mins inherit prior values.
 */
export function mergeUsageLimitsUpdate(input: {
  readonly previous: ProviderUsageLimitsSnapshot | undefined;
  readonly windows: ReadonlyArray<ProviderUsageWindow>;
  readonly checkedAt: string;
  readonly driverKind?: AgentDriverKind;
}): ProviderUsageLimitsSnapshot | undefined {
  const { previous, windows, checkedAt, driverKind } = input;
  if (windows.length === 0 || previous?.unavailable?.reason === "unsupported") {
    return previous;
  }
  const merged = new Map<string, ProviderUsageWindow>(
    previous?.windows.map((window) => [window.id, window] as const),
  );
  let changed = false;
  for (const incoming of windows) {
    const existing = merged.get(incoming.id);
    const used_percent = clampPercent(incoming.used_percent);
    const next: ProviderUsageWindow = {
      ...incoming,
      used_percent,
      remaining_percent: remainingPercentFromUsed(used_percent),
      ...(incoming.model_family === undefined && existing?.model_family !== undefined
        ? { model_family: existing.model_family }
        : {}),
      ...(incoming.model_ids === undefined && existing?.model_ids !== undefined
        ? { model_ids: existing.model_ids }
        : {}),
      ...(incoming.resets_at === undefined && existing?.resets_at !== undefined
        ? { resets_at: existing.resets_at }
        : {}),
      ...(incoming.window_duration_mins === undefined && existing?.window_duration_mins !== undefined
        ? { window_duration_mins: existing.window_duration_mins }
        : {}),
    };
    if (!existing || !usageWindowEquals(existing, next)) {
      merged.set(incoming.id, next);
      changed = true;
    }
  }
  if (!changed && previous !== undefined) {
    return previous;
  }
  return {
    checked_at: checkedAt,
    windows: sortUsageWindows(driverKind, merged.values()),
    ...(previous?.zero_spend_cap ? { zero_spend_cap: true } : {}),
  };
}

/**
 * Retains last good bars across transient probe failures while allowing authoritative
 * unsupported/access_denied results to clear stale windows.
 */
export function resolveUsageLimitsAfterProbe(input: {
  readonly previous: ProviderUsageLimitsSnapshot | undefined;
  readonly probed: ProviderUsageLimitsSnapshot | undefined;
}): ProviderUsageLimitsSnapshot | undefined {
  const { previous, probed } = input;
  if (
    probed?.unavailable?.reason === "probe_failed" &&
    previous &&
    !previous.unavailable &&
    previous.windows.length > 0
  ) {
    return previous;
  }
  if (
    previous &&
    probed &&
    !previous.unavailable &&
    !probed.unavailable &&
    previous.windows.length > 0 &&
    Date.parse(previous.checked_at) > Date.parse(probed.checked_at)
  ) {
    return {
      ...probed,
      checked_at: previous.checked_at,
      windows: previous.windows,
    };
  }
  return probed;
}

export interface UsageLimitsCacheOptions {
  readonly ttlMs?: number;
  readonly now?: () => number;
}

/**
 * Throttles and deduplicates best-effort usage-limit probes per driver so repeated
 * `probe()` calls never block on slow subprocess or HTTP calls.
 */
export class UsageLimitsCache {
  private readonly ttlMs: number;
  private readonly now: () => number;
  private cached: ProviderUsageLimitsSnapshot | undefined;
  private cachedAtMs = 0;
  private cacheKey: string | undefined;
  private inflight: Promise<ProviderUsageLimitsSnapshot | undefined> | undefined;
  private generation = 0;

  constructor(options: UsageLimitsCacheOptions = {}) {
    this.ttlMs = Math.max(0, options.ttlMs ?? DEFAULT_USAGE_LIMITS_CACHE_TTL_MS);
    this.now = options.now ?? (() => Date.now());
  }

  peek(): ProviderUsageLimitsSnapshot | undefined {
    return this.cached;
  }

  clear(): void {
    this.generation += 1;
    this.cached = undefined;
    this.cachedAtMs = 0;
    this.cacheKey = undefined;
    this.inflight = undefined;
  }

  applyLiveUpdate(
    windows: ReadonlyArray<ProviderUsageWindow>,
    driverKind?: AgentDriverKind,
    checkedAt?: string,
  ): ProviderUsageLimitsSnapshot | undefined {
    const nowMs = this.now();
    const updated = mergeUsageLimitsUpdate({
      previous: this.cached,
      windows,
      checkedAt: checkedAt ?? new Date(nowMs).toISOString(),
      ...(driverKind ? { driverKind } : {}),
    });
    if (updated) {
      this.cached = updated;
      this.cachedAtMs = nowMs;
    }
    return updated;
  }

  async getOrProbe(
    probeFn: () => Promise<ProviderUsageLimitsSnapshot | undefined>,
    opts?: { readonly key?: string; readonly force?: boolean },
  ): Promise<ProviderUsageLimitsSnapshot | undefined> {
    const key = opts?.key;
    if (key !== undefined && this.cacheKey !== undefined && key !== this.cacheKey) {
      this.clear();
    }
    const nowMs = this.now();
    if (
      !opts?.force &&
      this.cached !== undefined &&
      nowMs - this.cachedAtMs < this.ttlMs &&
      (key === undefined || key === this.cacheKey)
    ) {
      return this.cached;
    }
    if (this.inflight && !opts?.force) {
      return this.inflight;
    }

    const gen = this.generation;
    const previous = this.cached;
    const run = (async () => {
      let probed: ProviderUsageLimitsSnapshot | undefined;
      try {
        probed = await probeFn();
      } catch {
        probed = makeUnavailableUsageLimits({
          checkedAt: new Date(this.now()).toISOString(),
          reason: "probe_failed",
        });
      }
      if (this.generation !== gen) {
        return this.cached;
      }
      const resolved = resolveUsageLimitsAfterProbe({ previous, probed });
      this.cached = resolved;
      this.cachedAtMs = this.now();
      this.cacheKey = key;
      return resolved;
    })().finally(() => {
      if (this.inflight === run) {
        this.inflight = undefined;
      }
    });

    this.inflight = run;
    return run;
  }
}
