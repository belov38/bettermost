import type { AgentTokenUsage } from "../../protocol/types.js";

export interface CodexCumulativeTokenUsage {
  readonly inputTokens: number;
  readonly cachedInputTokens: number;
  readonly outputTokens: number;
  readonly reasoningTokens: number;
  readonly totalTokens?: number;
}

interface CodexTurnTokenUsageAccumulator {
  inputTokens: number;
  cachedInputTokens: number;
  hasCachedInputTokens: boolean;
  outputTokens: number;
  reasoningTokens: number;
  hasReasoningTokens: boolean;
  explicitTotalTokens?: number;
  observed: boolean;
}

export interface CodexTurnTokenUsageState {
  baseline: CodexCumulativeTokenUsage | undefined;
  activeTurnId: string | undefined;
  readonly byTurnId: Map<string, CodexTurnTokenUsageAccumulator>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonNegNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? Math.max(0, value) : undefined;
}

function parseBreakdown(raw: Record<string, unknown>): {
  readonly usage: CodexCumulativeTokenUsage;
  readonly hasCached: boolean;
  readonly hasReasoning: boolean;
} {
  const inputTokens = nonNegNumber(raw.inputTokens) ?? 0;
  const cached = nonNegNumber(raw.cachedInputTokens);
  const outputTokens = nonNegNumber(raw.outputTokens) ?? 0;
  const reasoning = nonNegNumber(raw.reasoningOutputTokens);
  const totalTokens = nonNegNumber(raw.totalTokens);
  return {
    usage: {
      inputTokens,
      cachedInputTokens: cached ?? 0,
      outputTokens,
      reasoningTokens: reasoning ?? 0,
      ...(totalTokens !== undefined ? { totalTokens } : {}),
    },
    hasCached: cached !== undefined,
    hasReasoning: reasoning !== undefined,
  };
}

export function makeCodexTurnTokenUsageState(): CodexTurnTokenUsageState {
  return {
    baseline: undefined,
    activeTurnId: undefined,
    byTurnId: new Map(),
  };
}

function getAccumulator(
  state: CodexTurnTokenUsageState,
  turnId: string,
): CodexTurnTokenUsageAccumulator {
  const existing = state.byTurnId.get(turnId);
  if (existing) {
    return existing;
  }
  const created: CodexTurnTokenUsageAccumulator = {
    inputTokens: 0,
    cachedInputTokens: 0,
    hasCachedInputTokens: false,
    outputTokens: 0,
    reasoningTokens: 0,
    hasReasoningTokens: false,
    observed: false,
  };
  state.byTurnId.set(turnId, created);
  return created;
}

function codexCountersRegressed(
  previous: CodexCumulativeTokenUsage,
  current: CodexCumulativeTokenUsage,
): boolean {
  return (
    current.inputTokens < previous.inputTokens ||
    current.cachedInputTokens < previous.cachedInputTokens ||
    current.outputTokens < previous.outputTokens ||
    current.reasoningTokens < previous.reasoningTokens
  );
}

/** `total` is thread-wide; `last` covers the newest model response. */
function codexTurnTokenUsageDelta(
  previous: CodexCumulativeTokenUsage | undefined,
  current: CodexCumulativeTokenUsage,
  last: CodexCumulativeTokenUsage,
): CodexCumulativeTokenUsage {
  if (previous === undefined || codexCountersRegressed(previous, current)) {
    return last;
  }
  return {
    inputTokens: current.inputTokens - previous.inputTokens,
    cachedInputTokens: current.cachedInputTokens - previous.cachedInputTokens,
    outputTokens: current.outputTokens - previous.outputTokens,
    reasoningTokens: current.reasoningTokens - previous.reasoningTokens,
  };
}

function toAgentTokenUsage(acc: CodexTurnTokenUsageAccumulator): AgentTokenUsage {
  const inputTokens = Math.max(0, acc.inputTokens);
  const outputTokens = Math.max(0, acc.outputTokens);
  const totalTokens =
    acc.explicitTotalTokens !== undefined ? Math.max(0, acc.explicitTotalTokens) : inputTokens + outputTokens;
  return {
    input_tokens: inputTokens,
    output_tokens: outputTokens,
    ...(acc.hasCachedInputTokens
      ? { cached_input_tokens: Math.min(inputTokens, Math.max(0, acc.cachedInputTokens)) }
      : {}),
    ...(acc.hasReasoningTokens
      ? { reasoning_tokens: Math.min(outputTokens, Math.max(0, acc.reasoningTokens)) }
      : {}),
    total_tokens: totalTokens,
  };
}

/**
 * Applies a `thread/tokenUsage/updated` notification to per-thread state.
 * Returns the updated `AgentTokenUsage` for the active turn, or `undefined` when the update
 * belongs to a non-active turn (only seeding/preserving the thread baseline).
 */
export function accumulateCodexTurnTokenUsage(
  state: CodexTurnTokenUsageState,
  turnId: string | undefined,
  rawTokenUsage: Record<string, unknown>,
): AgentTokenUsage | undefined {
  const rawTotal = isRecord(rawTokenUsage.total) ? rawTokenUsage.total : undefined;
  const rawLast = isRecord(rawTokenUsage.last) ? rawTokenUsage.last : undefined;

  if (rawTotal) {
    const parsedCurrent = parseBreakdown(rawTotal);
    const current = parsedCurrent.usage;

    if (turnId === undefined || state.activeTurnId !== turnId) {
      // A resumed thread can seed its baseline from a finished turn. Once the current turn has
      // recorded usage, a lower total from another turn is stale, not a reset of the current turn.
      if (
        state.activeTurnId !== undefined &&
        state.byTurnId.get(state.activeTurnId)?.observed &&
        state.baseline !== undefined &&
        codexCountersRegressed(state.baseline, current)
      ) {
        return undefined;
      }
      state.baseline = current;
      return undefined;
    }

    const parsedLast = rawLast ? parseBreakdown(rawLast) : parsedCurrent;
    const accumulator = getAccumulator(state, turnId);
    const delta = codexTurnTokenUsageDelta(state.baseline, current, parsedLast.usage);
    state.baseline = current;

    if (
      delta.inputTokens > 0 ||
      delta.cachedInputTokens > 0 ||
      delta.outputTokens > 0 ||
      delta.reasoningTokens > 0
    ) {
      accumulator.observed = true;
    }
    accumulator.inputTokens += delta.inputTokens;
    accumulator.cachedInputTokens += delta.cachedInputTokens;
    if (parsedCurrent.hasCached || parsedLast.hasCached) {
      accumulator.hasCachedInputTokens = true;
    }
    accumulator.outputTokens += delta.outputTokens;
    accumulator.reasoningTokens += delta.reasoningTokens;
    if (parsedCurrent.hasReasoning || parsedLast.hasReasoning) {
      accumulator.hasReasoningTokens = true;
    }
    accumulator.explicitTotalTokens = undefined;

    return accumulator.observed ? toAgentTokenUsage(accumulator) : undefined;
  }

  // Fallback for minimal payloads that only report `last` (or flat fields) without cumulative `total`.
  const fallbackRecord = rawLast ?? rawTokenUsage;
  const effectiveTurnId = turnId ?? state.activeTurnId;
  if (
    !effectiveTurnId ||
    (state.activeTurnId !== undefined && effectiveTurnId !== state.activeTurnId)
  ) {
    return undefined;
  }

  const parsed = parseBreakdown(fallbackRecord);
  const accumulator = getAccumulator(state, effectiveTurnId);
  accumulator.inputTokens = parsed.usage.inputTokens;
  accumulator.cachedInputTokens = parsed.usage.cachedInputTokens;
  accumulator.hasCachedInputTokens = parsed.hasCached;
  accumulator.outputTokens = parsed.usage.outputTokens;
  accumulator.reasoningTokens = parsed.usage.reasoningTokens;
  accumulator.hasReasoningTokens = parsed.hasReasoning;
  accumulator.explicitTotalTokens = parsed.usage.totalTokens;
  accumulator.observed = true;

  return toAgentTokenUsage(accumulator);
}

export function completeCodexTurnTokenUsage(
  state: CodexTurnTokenUsageState,
  turnId: string | undefined,
): AgentTokenUsage | undefined {
  if (!turnId) {
    return undefined;
  }
  const acc = state.byTurnId.get(turnId);
  state.byTurnId.delete(turnId);
  if (state.activeTurnId === turnId) {
    state.activeTurnId = undefined;
  }
  if (!acc?.observed) {
    return undefined;
  }
  return toAgentTokenUsage(acc);
}
