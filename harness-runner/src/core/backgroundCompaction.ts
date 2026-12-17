// Portions adapted from T3 Code (https://github.com/pingdotgg/t3code, MIT License, Copyright (c) 2026 T3 Tools Inc.).
import type { AgentDriverKind } from "../protocol/types.js";

// Codex starts its own background compaction at 65% of its compaction point
// (model_async_compact_threshold_percent), so other harnesses start there too.
export const BACKGROUND_COMPACTION_START_RATIO = 0.65;

const MAX_USAGE_HISTORY_PER_THREAD = 16;

export interface BackgroundCompactionUsage {
  readonly usedTokens: number;
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly maxTokens?: number;
  readonly autoCompactThreshold?: number;
}

export interface PreparedCompaction {
  readonly nativeThreadId: string;
  readonly sourceNativeThreadId: string;
  readonly cutPoint: string;
  readonly afterTokenCount?: number;
  readonly tokensAtCut?: number;
  readonly isInstalled?: () => boolean;
}

/** What a background compaction was made from, kept to tell whether the session moved on since. */
export interface BackgroundCompactionSource {
  readonly threadId: string;
  readonly driverKind: AgentDriverKind;
  readonly sourceNativeThreadId: string;
  readonly model?: string;
  readonly reasoningEffort?: string;
  readonly cwd: string;
  /** The session's context size when the copy was cut. */
  readonly usedTokensAtCut: number;
}

/** A prepare registered before it has read what it copies; any change to its thread drops it. */
export interface BackgroundCompactionStart {
  readonly threadId: string;
  readonly driverKind: AgentDriverKind;
}

export interface PreparedBackgroundCompaction extends BackgroundCompactionSource {
  readonly prepared: PreparedCompaction;
}

export type BackgroundCompactionInvalidationEvent =
  | {
      readonly type: "thread.driver_changed";
      readonly threadId: string;
      readonly driverKind: AgentDriverKind;
    }
  | {
      readonly type: "thread.model_changed";
      readonly threadId: string;
      readonly model?: string;
      readonly reasoningEffort?: string;
    }
  | {
      readonly type: "thread.native_session_changed";
      readonly threadId: string;
      readonly nativeThreadId?: string;
    }
  | {
      readonly type: "thread.compacted";
      readonly threadId: string;
      readonly runId?: string;
    }
  | {
      readonly type: "run.started";
      readonly threadId: string;
      readonly driverKind: AgentDriverKind;
      readonly nativeThreadId?: string;
      readonly model?: string;
      readonly reasoningEffort?: string;
    }
  | {
      readonly type: "run.interrupted";
      readonly threadId: string;
      readonly runId?: string;
    }
  | {
      readonly type: "thread.unloaded";
      readonly threadId: string;
    }
  | {
      readonly type: "driver.session_reset";
      readonly driverKind: AgentDriverKind;
    }
  | {
      readonly type: "setting.disabled";
    };

export interface CompactionDriverAdapter {
  readonly driverKind: AgentDriverKind;
  getCompactionThreshold?(params: {
    readonly threadId: string;
    readonly nativeThreadId: string;
    readonly model?: string;
    readonly cwd?: string;
  }): Promise<number | undefined>;
  prepareBackgroundCompaction?(params: {
    readonly threadId: string;
    readonly sourceNativeThreadId: string;
    readonly model?: string;
    readonly reasoningEffort?: string;
    readonly cwd: string;
    readonly signal?: AbortSignal;
  }): Promise<PreparedCompaction | null>;
  applyPreparedCompaction?(params: {
    readonly threadId: string;
    readonly sourceNativeThreadId: string;
    readonly prepared: PreparedCompaction;
    readonly model?: string;
    readonly reasoningEffort?: string;
    readonly cwd: string;
  }): Promise<{ readonly nativeThreadId: string } | null>;
  discardPreparedCompaction?(prepared: PreparedCompaction): Promise<void>;
}

export type CompactionPromptClassification = "compaction" | "other_slash" | "normal";

export type BackgroundCompactionApplyReason =
  | "compaction_command"
  | "compaction_due"
  | "does_not_fit"
  | null;

export type ApplyBeforeTurnResult =
  | { readonly status: "unused" }
  | {
      readonly status: "switched" | "settled_command";
      readonly nativeThreadId: string;
      readonly previousNativeThreadId: string;
      readonly afterTokenCount?: number;
    };

function normalizeOptionalString(value: string | undefined): string {
  return value?.trim() ?? "";
}

export function modelSelectionEqual(
  left: { readonly model?: string; readonly reasoningEffort?: string },
  right: { readonly model?: string; readonly reasoningEffort?: string },
): boolean {
  return (
    normalizeOptionalString(left.model) === normalizeOptionalString(right.model) &&
    normalizeOptionalString(left.reasoningEffort) === normalizeOptionalString(right.reasoningEffort)
  );
}

export function classifyCompactionPrompt(prompt: string): CompactionPromptClassification {
  const trimmed = prompt.trim();
  if (trimmed === "/compact") {
    return "compaction";
  }
  if (trimmed.startsWith("/")) {
    return "other_slash";
  }
  return "normal";
}

/**
 * The session is close enough to the harness's own compaction point to prepare one beside it.
 * `sessionThreshold` is the point the session reports when its token usage does not.
 */
export function shouldPrepareBackgroundCompaction(
  usage: BackgroundCompactionUsage | undefined,
  sessionThreshold?: number,
  retainedTokens = 0,
): boolean {
  const threshold = usage?.autoCompactThreshold ?? sessionThreshold;
  return (
    usage !== undefined &&
    Number.isFinite(usage.usedTokens) &&
    usage.usedTokens > 0 &&
    threshold !== undefined &&
    Number.isFinite(threshold) &&
    threshold > 0 &&
    Number.isFinite(retainedTokens) &&
    retainedTokens >= 0 &&
    usage.usedTokens - retainedTokens >=
      BACKGROUND_COMPACTION_START_RATIO * (threshold - retainedTokens)
  );
}

/** The event shows the session moved on from what the compaction was made from. */
export function invalidatesBackgroundCompaction(
  source: BackgroundCompactionSource | BackgroundCompactionStart,
  event: BackgroundCompactionInvalidationEvent,
): boolean {
  const starting = !("sourceNativeThreadId" in source);
  switch (event.type) {
    case "setting.disabled":
      return true;
    case "driver.session_reset":
      return event.driverKind === source.driverKind;
    case "thread.driver_changed":
      return event.threadId === source.threadId && (starting || event.driverKind !== source.driverKind);
    case "thread.model_changed":
      return event.threadId === source.threadId && (starting || !modelSelectionEqual(event, source));
    case "thread.native_session_changed":
      return (
        event.threadId === source.threadId &&
        (starting || event.nativeThreadId !== source.sourceNativeThreadId)
      );
    case "thread.compacted":
      return event.threadId === source.threadId;
    case "run.started":
      return (
        event.threadId === source.threadId &&
        (starting ||
          event.driverKind !== source.driverKind ||
          !modelSelectionEqual(event, source) ||
          (event.nativeThreadId !== undefined && event.nativeThreadId !== source.sourceNativeThreadId))
      );
    case "run.interrupted":
      return event.threadId === source.threadId;
    case "thread.unloaded":
      return event.threadId === source.threadId;
    default:
      return false;
  }
}

/** The run about to start may use the compaction: same thread, driver, native session, and model selection. */
export function backgroundCompactionMatches(
  source: BackgroundCompactionSource,
  current: {
    readonly threadId: string;
    readonly driverKind: AgentDriverKind;
    readonly nativeThreadId?: string;
    readonly model?: string;
    readonly reasoningEffort?: string;
  },
): boolean {
  return (
    current.threadId === source.threadId &&
    current.driverKind === source.driverKind &&
    current.nativeThreadId !== undefined &&
    current.nativeThreadId === source.sourceNativeThreadId &&
    modelSelectionEqual(current, source)
  );
}

/**
 * Why the starting run switches to the copy, `does_not_fit` once it never can, or null for later.
 * A bare /compact takes it, other slash commands never do, and other runs only when the last
 * run's growth would pass the compaction point (or the latest usage already reached it).
 * The copy plus the tail must stay below a known point.
 */
export function backgroundCompactionApplyReason(input: {
  readonly compaction: PreparedBackgroundCompaction;
  /** `other_slash` is a native command other than a bare /compact, such as `/compact <focus>`. */
  readonly message: CompactionPromptClassification;
  readonly usageByRun: ReadonlyArray<BackgroundCompactionUsage>;
  readonly sessionThreshold?: number | undefined;
}): BackgroundCompactionApplyReason {
  if (input.message === "other_slash") {
    return null;
  }
  const latest = input.usageByRun.at(-1);
  const threshold = latest?.autoCompactThreshold ?? input.sessionThreshold;
  const afterTokenCount = input.compaction.prepared.afterTokenCount;
  if (afterTokenCount !== undefined) {
    if (latest === undefined || threshold === undefined || threshold <= 0) {
      return null;
    }
    // Usage when the copy was started can be past a cut placed behind work still in flight.
    const atCut = input.compaction.prepared.tokensAtCut ?? input.compaction.usedTokensAtCut;
    const tailTokens = Math.max(0, latest.usedTokens - atCut);
    if (afterTokenCount + tailTokens >= threshold) {
      return "does_not_fit";
    }
  }
  if (input.message === "compaction") {
    return "compaction_command";
  }
  if (latest === undefined || threshold === undefined || threshold <= 0) {
    return null;
  }
  if (latest.usedTokens >= threshold) {
    return "compaction_due";
  }
  const previous = input.usageByRun.at(-2);
  if (previous === undefined) {
    return null;
  }
  const growth = Math.max(0, latest.usedTokens - previous.usedTokens);
  return latest.usedTokens + growth >= threshold ? "compaction_due" : null;
}

type SkippedPrepare = {
  readonly runId: string;
} & (
  | { readonly reason: "failed" }
  | { readonly reason: "no-cut"; readonly inputTokens: number }
);

type CompactionEntry =
  | { readonly state: "starting"; readonly source: BackgroundCompactionStart }
  | { readonly state: "preparing"; readonly source: BackgroundCompactionSource }
  | ({
      readonly state: "ready" | "applying";
      readonly owner: CompactionDriverAdapter;
    } & PreparedBackgroundCompaction);

function sourceOf(entry: CompactionEntry): BackgroundCompactionSource | BackgroundCompactionStart {
  return entry.state === "starting" || entry.state === "preparing" ? entry.source : entry;
}

export interface BackgroundCompactionCoordinatorOptions {
  readonly enabled?: boolean;
  readonly getDriver: (driverKind: AgentDriverKind) => CompactionDriverAdapter | undefined;
  readonly onPendingChange?: (threadId: string, driverKind: AgentDriverKind) => void;
  readonly log?: (
    level: "info" | "warn" | "error",
    message: string,
    meta?: Record<string, unknown>,
  ) => void;
}

/**
 * Pure TypeScript in-memory coordinator for per-thread background context compaction.
 * Keeps at most one prepared/in-flight compaction per thread with synchronous state transitions
 * and strict object-identity guards so invalidated copies can never commit or leak.
 */
export class BackgroundCompactionCoordinator {
  private enabled: boolean;
  private readonly getDriver: BackgroundCompactionCoordinatorOptions["getDriver"];
  private readonly onPendingChange?: BackgroundCompactionCoordinatorOptions["onPendingChange"];
  private readonly log?: BackgroundCompactionCoordinatorOptions["log"];

  private readonly entries = new Map<string, CompactionEntry>();
  private readonly preparingControllers = new Map<string, AbortController>();
  private readonly preparingTasks = new Map<string, Promise<void>>();
  private readonly preparingDrivers = new Map<string, AgentDriverKind>();
  private readonly pendingDiscards = new Set<Promise<void>>();
  private readonly usageHistoryByThread = new Map<string, BackgroundCompactionUsage[]>();
  private readonly liveUsageByRun = new Map<
    string,
    { readonly threadId: string; readonly usage: BackgroundCompactionUsage }
  >();
  private readonly skippedByThread = new Map<string, SkippedPrepare>();
  private readonly compactedRuns = new Set<string>();
  private readonly unsupportedThreads = new Set<string>();

  constructor(options: BackgroundCompactionCoordinatorOptions) {
    this.enabled = options.enabled ?? false;
    this.getDriver = options.getDriver;
    this.onPendingChange = options.onPendingChange;
    this.log = options.log;
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  setEnabled(enabled: boolean): void {
    const prev = this.enabled;
    this.enabled = enabled;
    if (prev && !enabled) {
      this.invalidate({ type: "setting.disabled" });
    }
  }

  has(threadId: string): boolean {
    return this.currentEntry(threadId) !== undefined;
  }

  hasPendingForThread(threadId: string): boolean {
    return this.preparingTasks.has(threadId) || this.currentEntry(threadId) !== undefined;
  }

  hasPendingForDriver(driverKind: AgentDriverKind): boolean {
    for (const driver of this.preparingDrivers.values()) {
      if (driver === driverKind) {
        return true;
      }
    }
    for (const threadId of [...this.entries.keys()]) {
      const entry = this.currentEntry(threadId);
      if (entry && sourceOf(entry).driverKind === driverKind) {
        return true;
      }
    }
    return false;
  }

  getReady(threadId: string): PreparedBackgroundCompaction | undefined {
    const entry = this.currentEntry(threadId);
    return entry?.state === "ready" ? entry : undefined;
  }

  getUsageHistory(threadId: string): ReadonlyArray<BackgroundCompactionUsage> {
    return this.usageHistoryByThread.get(threadId) ?? [];
  }

  /**
   * Observes live or terminal token usage for a thread and, if enabled and at/above 65% of the
   * compaction threshold, asynchronously triggers driver-level background compaction preparation.
   */
  observeUsage(input: {
    readonly threadId: string;
    readonly runId: string;
    readonly driverKind: AgentDriverKind;
    readonly nativeThreadId?: string;
    readonly model?: string;
    readonly reasoningEffort?: string;
    readonly cwd: string;
    readonly usage: BackgroundCompactionUsage;
    readonly sessionThreshold?: number;
    readonly retainedTokens?: number;
  }): void {
    const {
      threadId,
      runId,
      driverKind,
      nativeThreadId,
      model,
      reasoningEffort,
      cwd,
      usage,
      retainedTokens,
    } = input;
    this.liveUsageByRun.set(runId, { threadId, usage });

    if (
      !this.enabled ||
      !nativeThreadId ||
      this.compactedRuns.has(runId) ||
      this.unsupportedThreads.has(threadId) ||
      this.currentEntry(threadId) !== undefined ||
      this.preparingTasks.has(threadId)
    ) {
      return;
    }

    const driver = this.getDriver(driverKind);
    if (!driver?.prepareBackgroundCompaction) {
      this.unsupportedThreads.add(threadId);
      return;
    }

    const inputTokens = usage.inputTokens ?? Math.max(0, usage.usedTokens - (usage.outputTokens ?? 0));
    const skipped = this.skippedByThread.get(threadId);
    if (
      skipped?.runId === runId &&
      (skipped.reason === "failed" || skipped.inputTokens === inputTokens)
    ) {
      return;
    }

    // Fast path: when threshold is already known synchronously, check before reserving.
    const knownThreshold = usage.autoCompactThreshold ?? input.sessionThreshold;
    if (knownThreshold !== undefined) {
      if (!shouldPrepareBackgroundCompaction(usage, knownThreshold, retainedTokens)) {
        return;
      }
      this.launchPrepare({
        driver,
        threadId,
        runId,
        driverKind,
        nativeThreadId,
        ...(model ? { model } : {}),
        ...(reasoningEffort ? { reasoningEffort } : {}),
        cwd,
        usage,
        inputTokens,
        knownThreshold,
        ...(retainedTokens !== undefined ? { retainedTokens } : {}),
      });
      return;
    }

    // Threshold not inline: reserve before async threshold lookup so invalidations reach it.
    if (!driver.getCompactionThreshold) {
      return;
    }
    this.launchPrepare({
      driver,
      threadId,
      runId,
      driverKind,
      nativeThreadId,
      ...(model ? { model } : {}),
      ...(reasoningEffort ? { reasoningEffort } : {}),
      cwd,
      usage,
      inputTokens,
      ...(retainedTokens !== undefined ? { retainedTokens } : {}),
    });
  }

  /**
   * Records a completed run's final context usage for growth estimation on subsequent turns.
   */
  recordRunCompleted(input: {
    readonly threadId: string;
    readonly runId: string;
    readonly usage?: BackgroundCompactionUsage;
  }): void {
    const live = this.liveUsageByRun.get(input.runId);
    this.liveUsageByRun.delete(input.runId);
    this.compactedRuns.delete(input.runId);

    const effective = input.usage ?? (live?.threadId === input.threadId ? live.usage : undefined);
    if (!effective || effective.usedTokens <= 0) {
      return;
    }
    const history = this.usageHistoryByThread.get(input.threadId) ?? [];
    history.push(effective);
    if (history.length > MAX_USAGE_HISTORY_PER_THREAD) {
      history.splice(0, history.length - MAX_USAGE_HISTORY_PER_THREAD);
    }
    this.usageHistoryByThread.set(input.threadId, history);
  }

  recordRunEndedWithoutSuccess(runId: string): void {
    this.liveUsageByRun.delete(runId);
    this.compactedRuns.delete(runId);
  }

  /**
   * Applies strict invalidation rules to any starting, preparing, ready, or applying compaction.
   */
  invalidate(event: BackgroundCompactionInvalidationEvent): void {
    if (event.type === "thread.compacted") {
      if (event.runId) {
        this.compactedRuns.add(event.runId);
      }
      this.usageHistoryByThread.delete(event.threadId);
    } else if (
      event.type === "thread.driver_changed" ||
      event.type === "thread.native_session_changed" ||
      event.type === "thread.unloaded"
    ) {
      this.usageHistoryByThread.delete(event.threadId);
      this.skippedByThread.delete(event.threadId);
      this.unsupportedThreads.delete(event.threadId);
    } else if (event.type === "driver.session_reset") {
      this.unsupportedThreads.clear();
      this.skippedByThread.clear();
    } else if (event.type === "run.interrupted" || event.type === "thread.model_changed") {
      this.skippedByThread.delete(event.threadId);
    }

    const dropped: CompactionEntry[] = [];
    for (const [threadId, entry] of this.entries.entries()) {
      if (!invalidatesBackgroundCompaction(sourceOf(entry), event)) {
        continue;
      }
      this.entries.delete(threadId);
      dropped.push(entry);
    }

    for (const entry of dropped) {
      const { threadId, driverKind } = sourceOf(entry);
      const controller = this.preparingControllers.get(threadId);
      if (controller && !controller.signal.aborted) {
        controller.abort(new Error(`background compaction invalidated: ${event.type}`));
      }
      if (entry.state === "ready" && entry.owner.discardPreparedCompaction) {
        const consumedByNativeCompaction =
          event.type === "thread.compacted" && !entry.owner.applyPreparedCompaction;
        if (!consumedByNativeCompaction) {
          this.scheduleDiscard(entry.owner, entry.prepared);
        }
      }
      this.log?.("info", "Background compaction dropped", {
        threadId,
        reason: event.type,
      });
      if (!this.hasPendingForThread(threadId)) {
        this.onPendingChange?.(threadId, driverKind);
      }
    }
  }

  /**
   * Attempts to apply a ready background compaction right before a new turn starts.
   * Keeps the copy for a later turn if it still matches and compaction is not due yet.
   */
  async tryApplyBeforeTurn(input: {
    readonly threadId: string;
    readonly runId: string;
    readonly driverKind: AgentDriverKind;
    readonly nativeThreadId?: string;
    readonly model?: string;
    readonly reasoningEffort?: string;
    readonly cwd: string;
    readonly prompt: string;
    readonly hasPendingHandoff?: boolean;
  }): Promise<ApplyBeforeTurnResult> {
    const entry = this.currentEntry(input.threadId);
    if (!entry || entry.state !== "ready") {
      return { status: "unused" };
    }
    if (input.hasPendingHandoff) {
      return { status: "unused" };
    }

    const driver = this.getDriver(input.driverKind);
    if (!driver?.applyPreparedCompaction) {
      return { status: "unused" };
    }

    const matches =
      this.enabled &&
      backgroundCompactionMatches(entry, {
        threadId: input.threadId,
        driverKind: input.driverKind,
        ...(input.nativeThreadId ? { nativeThreadId: input.nativeThreadId } : {}),
        ...(input.model ? { model: input.model } : {}),
        ...(input.reasoningEffort ? { reasoningEffort: input.reasoningEffort } : {}),
      });

    const message = classifyCompactionPrompt(input.prompt);
    const usageByRun = this.usageHistoryByThread.get(input.threadId) ?? [];
    let sessionThreshold: number | undefined;
    if (matches && usageByRun.at(-1)?.autoCompactThreshold === undefined && input.nativeThreadId) {
      try {
        sessionThreshold = await driver.getCompactionThreshold?.({
          threadId: input.threadId,
          nativeThreadId: input.nativeThreadId,
          ...(input.model ? { model: input.model } : {}),
          cwd: input.cwd,
        });
      } catch {
        sessionThreshold = undefined;
      }
    }

    const reason = matches
      ? backgroundCompactionApplyReason({
          compaction: entry,
          message,
          usageByRun,
          sessionThreshold,
        })
      : null;

    // Keep for a later turn while it still matches, fits, and nothing asked to compact yet.
    if (reason === null && matches && message !== "compaction") {
      return { status: "unused" };
    }

    // Transition synchronously from ready -> applying so no concurrent turn can claim it,
    // while invalidation can still drop it while applyPreparedCompaction runs.
    if (!this.take(entry)) {
      return { status: "unused" };
    }

    let committed = false;
    try {
      if (!matches || reason === null || reason === "does_not_fit") {
        return { status: "unused" };
      }

      const applied = await driver.applyPreparedCompaction({
        threadId: input.threadId,
        sourceNativeThreadId: entry.sourceNativeThreadId,
        prepared: entry.prepared,
        ...(entry.model ? { model: entry.model } : {}),
        ...(entry.reasoningEffort ? { reasoningEffort: entry.reasoningEffort } : {}),
        cwd: input.cwd,
      });

      if (!applied?.nativeThreadId) {
        return { status: "unused" };
      }

      // Release atomically: returns false if invalidated or disabled while applying!
      if (!this.enabled || !this.release(entry)) {
        return { status: "unused" };
      }

      committed = true;
      this.usageHistoryByThread.delete(input.threadId);
      this.skippedByThread.delete(input.threadId);
      this.log?.("info", "Background compaction applied", {
        threadId: input.threadId,
        runId: input.runId,
        reason,
        previousNativeThreadId: entry.sourceNativeThreadId,
        nativeThreadId: applied.nativeThreadId,
      });
      return {
        status: reason === "compaction_command" ? "settled_command" : "switched",
        nativeThreadId: applied.nativeThreadId,
        previousNativeThreadId: entry.sourceNativeThreadId,
        ...(entry.prepared.afterTokenCount !== undefined
          ? { afterTokenCount: entry.prepared.afterTokenCount }
          : {}),
      };
    } catch (err) {
      this.log?.("warn", "Background compaction apply failed; falling back to source session", {
        threadId: input.threadId,
        runId: input.runId,
        error: err instanceof Error ? err.message : String(err),
      });
      return { status: "unused" };
    } finally {
      if (!committed) {
        this.release(entry);
        if (entry.owner.discardPreparedCompaction) {
          await entry.owner.discardPreparedCompaction(entry.prepared).catch((err) => {
            this.log?.("warn", "Background compaction discard after failed apply threw", {
              threadId: input.threadId,
              error: err instanceof Error ? err.message : String(err),
            });
          });
        }
      }
      if (!this.hasPendingForThread(input.threadId)) {
        this.onPendingChange?.(input.threadId, entry.driverKind);
      }
    }
  }

  /**
   * Waits for any in-flight prepares (useful in tests and graceful shutdown).
   */
  async waitForIdle(): Promise<void> {
    while (this.preparingTasks.size > 0 || this.pendingDiscards.size > 0) {
      await Promise.allSettled([...this.preparingTasks.values(), ...this.pendingDiscards]);
    }
  }

  async shutdown(): Promise<void> {
    this.invalidate({ type: "setting.disabled" });
    await this.waitForIdle();
    this.usageHistoryByThread.clear();
    this.liveUsageByRun.clear();
    this.skippedByThread.clear();
    this.compactedRuns.clear();
    this.unsupportedThreads.clear();
  }

  private currentEntry(threadId: string): CompactionEntry | undefined {
    const entry = this.entries.get(threadId);
    if (entry?.state === "ready" && entry.prepared.isInstalled?.() === false) {
      this.entries.delete(threadId);
      return undefined;
    }
    return entry;
  }

  private reserve(start: BackgroundCompactionStart): boolean {
    if (this.currentEntry(start.threadId) !== undefined) {
      return false;
    }
    this.entries.set(start.threadId, { state: "starting", source: start });
    return true;
  }

  private begin(start: BackgroundCompactionStart, source: BackgroundCompactionSource): boolean {
    const entry = this.entries.get(start.threadId);
    if (entry?.state !== "starting" || entry.source !== start) {
      return false;
    }
    this.entries.set(source.threadId, { state: "preparing", source });
    return true;
  }

  private finish(
    source: BackgroundCompactionSource,
    prepared: PreparedCompaction,
    owner: CompactionDriverAdapter,
  ): boolean {
    const entry = this.entries.get(source.threadId);
    if (entry?.state !== "preparing" || entry.source !== source) {
      return false;
    }
    this.entries.set(source.threadId, {
      state: "ready",
      ...source,
      prepared,
      owner,
    });
    return true;
  }

  private take(copy: CompactionEntry): boolean {
    const entry = this.entries.get(sourceOf(copy).threadId);
    if (entry?.state !== "ready" || entry !== copy) {
      return false;
    }
    this.entries.set(entry.threadId, { ...entry, state: "applying" });
    return true;
  }

  private release(copy: PreparedBackgroundCompaction): boolean {
    const entry = this.entries.get(copy.threadId);
    if (entry?.state === "applying" && entry.prepared === copy.prepared) {
      return this.entries.delete(copy.threadId);
    }
    return false;
  }

  private dropExact(target: BackgroundCompactionStart | BackgroundCompactionSource): boolean {
    const entry = this.entries.get(target.threadId);
    if (!entry) {
      return false;
    }
    if (sourceOf(entry) === target) {
      this.entries.delete(target.threadId);
      return true;
    }
    return false;
  }

  private scheduleDiscard(owner: CompactionDriverAdapter, prepared: PreparedCompaction): void {
    if (!owner.discardPreparedCompaction) {
      return;
    }
    const task = owner
      .discardPreparedCompaction(prepared)
      .catch((err) => {
        this.log?.("warn", "Failed to discard prepared background compaction", {
          nativeThreadId: prepared.nativeThreadId,
          error: err instanceof Error ? err.message : String(err),
        });
      })
      .finally(() => {
        this.pendingDiscards.delete(task);
      });
    this.pendingDiscards.add(task);
  }

  private launchPrepare(input: {
    readonly driver: CompactionDriverAdapter;
    readonly threadId: string;
    readonly runId: string;
    readonly driverKind: AgentDriverKind;
    readonly nativeThreadId: string;
    readonly model?: string;
    readonly reasoningEffort?: string;
    readonly cwd: string;
    readonly usage: BackgroundCompactionUsage;
    readonly inputTokens: number;
    readonly knownThreshold?: number;
    readonly retainedTokens?: number;
  }): void {
    const start: BackgroundCompactionStart = {
      threadId: input.threadId,
      driverKind: input.driverKind,
    };
    if (!this.reserve(start)) {
      return;
    }
    this.skippedByThread.delete(input.threadId);

    const controller = new AbortController();
    this.preparingControllers.set(input.threadId, controller);
    this.preparingDrivers.set(input.threadId, input.driverKind);

    let task!: Promise<void>;
    task = (async () => {
      let source: BackgroundCompactionSource | undefined;
      try {
        if (!this.enabled || controller.signal.aborted) {
          return;
        }
        let threshold = input.knownThreshold;
        if (threshold === undefined && input.driver.getCompactionThreshold) {
          threshold = await input.driver.getCompactionThreshold({
            threadId: input.threadId,
            nativeThreadId: input.nativeThreadId,
            ...(input.model ? { model: input.model } : {}),
            cwd: input.cwd,
          });
        }
        if (
          !this.enabled ||
          controller.signal.aborted ||
          !shouldPrepareBackgroundCompaction(input.usage, threshold, input.retainedTokens)
        ) {
          return;
        }

        source = {
          threadId: input.threadId,
          driverKind: input.driverKind,
          sourceNativeThreadId: input.nativeThreadId,
          ...(input.model ? { model: input.model } : {}),
          ...(input.reasoningEffort ? { reasoningEffort: input.reasoningEffort } : {}),
          cwd: input.cwd,
          usedTokensAtCut: input.usage.usedTokens,
        };
        if (!this.begin(start, source)) {
          return;
        }

        this.log?.("info", "Background compaction started", {
          threadId: input.threadId,
          driverKind: input.driverKind,
          nativeThreadId: input.nativeThreadId,
        });

        const prepared = await input.driver.prepareBackgroundCompaction!({
          threadId: input.threadId,
          sourceNativeThreadId: input.nativeThreadId,
          ...(input.model ? { model: input.model } : {}),
          ...(input.reasoningEffort ? { reasoningEffort: input.reasoningEffort } : {}),
          cwd: input.cwd,
          signal: controller.signal,
        });

        if (prepared === null) {
          if (this.dropExact(source)) {
            this.skippedByThread.set(input.threadId, {
              runId: input.runId,
              reason: "no-cut",
              inputTokens: input.inputTokens,
            });
          }
          return;
        }

        if (this.finish(source, prepared, input.driver)) {
          this.log?.("info", "Background compaction ready", {
            threadId: input.threadId,
            driverKind: input.driverKind,
            sourceNativeThreadId: prepared.sourceNativeThreadId,
            nativeThreadId: prepared.nativeThreadId,
            ...(prepared.afterTokenCount !== undefined
              ? { afterTokenCount: prepared.afterTokenCount }
              : {}),
          });
        } else {
          // Entry was invalidated while preparing; discard the orphan copy immediately.
          this.scheduleDiscard(input.driver, prepared);
        }
      } catch (err) {
        if (source) {
          const dropped = this.dropExact(source);
          if (dropped && !controller.signal.aborted) {
            this.skippedByThread.set(input.threadId, {
              runId: input.runId,
              reason: "failed",
            });
            this.log?.("warn", "Background compaction preparation failed", {
              threadId: input.threadId,
              driverKind: input.driverKind,
              error: err instanceof Error ? err.message : String(err),
            });
          }
        } else if (!controller.signal.aborted) {
          this.log?.("warn", "Background compaction preflight failed", {
            threadId: input.threadId,
            driverKind: input.driverKind,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      } finally {
        this.dropExact(start);
        if (this.preparingControllers.get(input.threadId) === controller) {
          this.preparingControllers.delete(input.threadId);
        }
        if (this.preparingTasks.get(input.threadId) === task) {
          this.preparingTasks.delete(input.threadId);
          this.preparingDrivers.delete(input.threadId);
        }
        if (!this.hasPendingForThread(input.threadId)) {
          this.onPendingChange?.(input.threadId, input.driverKind);
        }
      }
    })();

    this.preparingTasks.set(input.threadId, task);
  }
}
