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

// Keep runner-emitted telemetry within server model validation bounds
// (server/public/model/agent_harness.go: AgentUsage*).
export const USAGE_LIMITS_MAX_WINDOWS = 64;
export const USAGE_WINDOW_ID_MAX_RUNES = 128;
export const USAGE_WINDOW_LABEL_MAX_RUNES = 256;
export const USAGE_WINDOW_FAMILY_MAX_RUNES = 128;
export const USAGE_TIMESTAMP_MAX_RUNES = 64;
export const USAGE_MESSAGE_MAX_RUNES = 512;
export const USAGE_WINDOW_MAX_MODEL_IDS = 64;
export const USAGE_MODEL_ID_MAX_RUNES = 128;

export function truncateRunes(value: string, maxRunes: number): string {
  if (maxRunes <= 0 || value.length === 0) {
    return "";
  }
  // UTF-16 length is always >= Unicode code-point (rune) count.
  if (value.length <= maxRunes) {
    return value;
  }
  const chars = Array.from(value);
  return chars.length <= maxRunes ? value : chars.slice(0, maxRunes).join("");
}

function runeLength(value: string): number {
  return Array.from(value).length;
}

function boundTimestamp(value: string | undefined): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  if (!trimmed || runeLength(trimmed) > USAGE_TIMESTAMP_MAX_RUNES) {
    return undefined;
  }
  return trimmed;
}

function boundCheckedAt(value: string): string {
  return boundTimestamp(value) ?? new Date().toISOString();
}

function normalizeWindowKind(kind: unknown): ProviderUsageWindowKind {
  if (typeof kind === "string" && Object.hasOwn(WINDOW_KIND_ORDER, kind)) {
    return kind as ProviderUsageWindowKind;
  }
  return "other";
}

function boundModelIds(modelIds: ReadonlyArray<string> | undefined): ReadonlyArray<string> | undefined {
  if (modelIds === undefined) {
    return undefined;
  }
  const out: string[] = [];
  for (const raw of modelIds) {
    if (typeof raw !== "string") continue;
    const trimmed = truncateRunes(raw.trim(), USAGE_MODEL_ID_MAX_RUNES);
    if (!trimmed) continue;
    out.push(trimmed);
    if (out.length >= USAGE_WINDOW_MAX_MODEL_IDS) {
      break;
    }
  }
  return out;
}

export function sanitizeUsageWindow(window: ProviderUsageWindow): ProviderUsageWindow | undefined {
  if (typeof window.id !== "string") {
    return undefined;
  }
  const id = truncateRunes(window.id.trim(), USAGE_WINDOW_ID_MAX_RUNES);
  if (!id) {
    return undefined;
  }
  const rawLabel = typeof window.label === "string" ? window.label.trim() : "";
  const label = truncateRunes(rawLabel || id, USAGE_WINDOW_LABEL_MAX_RUNES);
  const kind = normalizeWindowKind(window.kind);
  const used_percent = clampPercent(window.used_percent);
  const remaining_percent = remainingPercentFromUsed(used_percent);
  const model_family =
    typeof window.model_family === "string"
      ? truncateRunes(window.model_family.trim(), USAGE_WINDOW_FAMILY_MAX_RUNES)
      : "";
  const model_ids = boundModelIds(window.model_ids);
  const resets_at = boundTimestamp(window.resets_at);
  const window_duration_mins =
    typeof window.window_duration_mins === "number" &&
    Number.isFinite(window.window_duration_mins) &&
    window.window_duration_mins > 0
      ? Math.round(window.window_duration_mins)
      : undefined;

  return {
    id,
    kind,
    label,
    ...(model_family ? { model_family } : {}),
    ...(model_ids !== undefined ? { model_ids } : {}),
    used_percent,
    remaining_percent,
    ...(resets_at ? { resets_at } : {}),
    ...(window_duration_mins !== undefined ? { window_duration_mins } : {}),
  };
}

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
  const id = truncateRunes(input.id.trim(), USAGE_WINDOW_ID_MAX_RUNES);
  const label = truncateRunes(input.label.trim() || id, USAGE_WINDOW_LABEL_MAX_RUNES);
  const modelFamily = input.modelFamily
    ? truncateRunes(input.modelFamily.trim(), USAGE_WINDOW_FAMILY_MAX_RUNES)
    : "";
  const modelIds = boundModelIds(input.modelIds);
  const resetsAt = boundTimestamp(input.resetsAt);
  const used_percent = clampPercent(input.usedPercent);
  const remaining_percent = remainingPercentFromUsed(used_percent);
  const windowDurationMins =
    input.windowDurationMins !== undefined &&
    Number.isFinite(input.windowDurationMins) &&
    input.windowDurationMins > 0
      ? Math.round(input.windowDurationMins)
      : undefined;
  return {
    id,
    kind: normalizeWindowKind(input.kind),
    label,
    ...(modelFamily ? { model_family: modelFamily } : {}),
    ...(modelIds !== undefined ? { model_ids: modelIds } : {}),
    used_percent,
    remaining_percent,
    ...(resetsAt ? { resets_at: resetsAt } : {}),
    ...(windowDurationMins !== undefined ? { window_duration_mins: windowDurationMins } : {}),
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
  const deduped = new Map<string, ProviderUsageWindow>();
  for (const raw of input.windows) {
    const clean = sanitizeUsageWindow(raw);
    if (clean) {
      deduped.set(clean.id, clean);
    }
  }
  const sorted = sortUsageWindows(input.driverKind, deduped.values()).slice(
    0,
    USAGE_LIMITS_MAX_WINDOWS,
  );
  return {
    checked_at: boundCheckedAt(input.checkedAt),
    windows: sorted,
    ...(input.zeroSpendCap ? { zero_spend_cap: true } : {}),
  };
}

export function makeUnavailableUsageLimits(input: {
  readonly checkedAt: string;
  readonly reason: ProviderUsageLimitsUnavailableReason;
  readonly message?: string;
}): ProviderUsageLimitsSnapshot {
  const rawMessage = input.message?.trim();
  const message = rawMessage ? truncateRunes(rawMessage, USAGE_MESSAGE_MAX_RUNES) : "";
  return {
    checked_at: boundCheckedAt(input.checkedAt),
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
  const merged = new Map<string, ProviderUsageWindow>();
  for (const prevWin of previous?.windows ?? []) {
    const cleanPrev = sanitizeUsageWindow(prevWin);
    if (cleanPrev) {
      merged.set(cleanPrev.id, cleanPrev);
    }
  }
  let changed = false;
  for (const rawIncoming of windows) {
    const incoming = sanitizeUsageWindow(rawIncoming);
    if (!incoming) {
      continue;
    }
    const existing = merged.get(incoming.id);
    const next: ProviderUsageWindow = {
      ...incoming,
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
  if (merged.size === 0) {
    return previous;
  }
  return {
    checked_at: boundCheckedAt(checkedAt),
    windows: sortUsageWindows(driverKind, merged.values()).slice(0, USAGE_LIMITS_MAX_WINDOWS),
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
    // Preserve newer live-updated windows while keeping any additional windows from the full probe.
    const merged = mergeUsageLimitsUpdate({
      previous: probed,
      windows: previous.windows,
      checkedAt: previous.checked_at,
    });
    return {
      ...probed,
      checked_at: previous.checked_at,
      windows: merged?.windows ?? previous.windows,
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
  /** Timestamp of the last completed full probe; live updates do not extend probe TTL. */
  private probedAtMs = 0;
  private cacheKey: string | undefined;
  private inflight: Promise<ProviderUsageLimitsSnapshot | undefined> | undefined;
  private pendingKey: string | undefined;
  private inflightLiveUpdates:
    | Array<{
        readonly windows: ReadonlyArray<ProviderUsageWindow>;
        readonly driverKind?: AgentDriverKind;
        readonly checkedAt: string;
      }>
    | undefined;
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
    this.probedAtMs = 0;
    this.cacheKey = undefined;
    this.inflight = undefined;
    this.pendingKey = undefined;
    this.inflightLiveUpdates = undefined;
  }

  applyLiveUpdate(
    windows: ReadonlyArray<ProviderUsageWindow>,
    driverKind?: AgentDriverKind,
    checkedAt?: string,
  ): ProviderUsageLimitsSnapshot | undefined {
    const nowMs = this.now();
    const resolvedCheckedAt = checkedAt ?? new Date(nowMs).toISOString();
    const updated = mergeUsageLimitsUpdate({
      previous: this.cached,
      windows,
      checkedAt: resolvedCheckedAt,
      ...(driverKind ? { driverKind } : {}),
    });
    if (updated) {
      // Update displayed windows without advancing probedAtMs so full probes still run on TTL expiry.
      this.cached = updated;
      if (this.inflightLiveUpdates && windows.length > 0) {
        this.inflightLiveUpdates.push({
          windows,
          ...(driverKind ? { driverKind } : {}),
          checkedAt: resolvedCheckedAt,
        });
      }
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
      this.probedAtMs > 0 &&
      nowMs - this.probedAtMs < this.ttlMs &&
      (key === undefined || key === this.cacheKey)
    ) {
      return this.cached;
    }
    if (this.inflight && !opts?.force && this.pendingKey === key) {
      return this.inflight;
    }
    if (this.inflight) {
      // A forced probe or different key supersedes any in-flight probe so it cannot overwrite the cache.
      this.generation += 1;
      this.inflight = undefined;
      this.pendingKey = undefined;
      this.inflightLiveUpdates = undefined;
    }

    const gen = this.generation;
    const midProbeLiveUpdates: Array<{
      readonly windows: ReadonlyArray<ProviderUsageWindow>;
      readonly driverKind?: AgentDriverKind;
      readonly checkedAt: string;
    }> = [];
    this.inflightLiveUpdates = midProbeLiveUpdates;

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
      // Resolve against the latest cached snapshot at completion time so mid-probe live updates survive.
      let resolved: ProviderUsageLimitsSnapshot | undefined;
      if (probed && !probed.unavailable && midProbeLiveUpdates.length > 0) {
        resolved = probed;
        for (const update of midProbeLiveUpdates) {
          resolved =
            mergeUsageLimitsUpdate({
              previous: resolved,
              windows: update.windows,
              checkedAt: update.checkedAt,
              ...(update.driverKind ? { driverKind: update.driverKind } : {}),
            }) ?? resolved;
        }
      } else {
        resolved = resolveUsageLimitsAfterProbe({ previous: this.cached, probed });
      }
      this.cached = resolved;
      this.probedAtMs = this.now();
      this.cacheKey = key;
      return resolved;
    })().finally(() => {
      if (this.inflight === run) {
        this.inflight = undefined;
        this.pendingKey = undefined;
        this.inflightLiveUpdates = undefined;
      }
    });

    this.inflight = run;
    this.pendingKey = key;
    return run;
  }
}
