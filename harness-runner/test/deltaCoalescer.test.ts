import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DeltaCoalescer, type CoalescedDelta } from "../src/core/deltaCoalescer.js";

describe("DeltaCoalescer", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("coalesces multiple text deltas within flushIntervalMs into a single emit without duplication", () => {
    const emitted: CoalescedDelta[] = [];
    const coalescer = new DeltaCoalescer({
      flushIntervalMs: 60,
      onFlush: (entry) => emitted.push(entry),
    });

    coalescer.append({
      runId: "run_1",
      threadId: "th_1",
      kind: "text.delta",
      nativeItemId: "item_1",
      delta: "Hello",
    });
    coalescer.append({
      runId: "run_1",
      threadId: "th_1",
      kind: "text.delta",
      nativeItemId: "item_1",
      delta: ", ",
    });
    coalescer.append({
      runId: "run_1",
      threadId: "th_1",
      kind: "text.delta",
      nativeItemId: "item_1",
      delta: "world!",
    });

    expect(emitted).toHaveLength(0);

    vi.advanceTimersByTime(60);
    expect(emitted).toEqual([
      {
        runId: "run_1",
        threadId: "th_1",
        kind: "text.delta",
        nativeItemId: "item_1",
        delta: "Hello, world!",
      },
    ]);

    // Subsequent chunk must only emit the new delta, not repeat "Hello, world!"
    coalescer.append({
      runId: "run_1",
      threadId: "th_1",
      kind: "text.delta",
      nativeItemId: "item_1",
      delta: " Next.",
    });
    vi.advanceTimersByTime(60);
    expect(emitted).toHaveLength(2);
    expect(emitted[1]?.delta).toBe(" Next.");

    coalescer.close();
  });

  it("separates text and reasoning deltas and flushes a single run immediately on barrier", () => {
    const events: string[] = [];
    const coalescer = new DeltaCoalescer({
      flushIntervalMs: 60,
      onFlush: (entry) => events.push(`${entry.runId}:${entry.kind}:${entry.delta}`),
    });

    coalescer.append({
      runId: "run_1",
      threadId: "th_1",
      kind: "reasoning.delta",
      nativeItemId: "r_1",
      delta: "Thinking ",
    });
    coalescer.append({
      runId: "run_1",
      threadId: "th_1",
      kind: "reasoning.delta",
      nativeItemId: "r_1",
      delta: "hard",
    });
    coalescer.append({
      runId: "run_1",
      threadId: "th_1",
      kind: "text.delta",
      nativeItemId: "m_1",
      delta: "Answer",
    });
    coalescer.append({
      runId: "run_2",
      threadId: "th_2",
      kind: "text.delta",
      nativeItemId: "m_2",
      delta: "Other run",
    });

    // Barrier flush for run_1 only
    coalescer.flushRun("run_1");
    events.push("run_1:barrier:item.upsert");

    expect(events).toEqual([
      "run_1:reasoning.delta:Thinking hard",
      "run_1:text.delta:Answer",
      "run_1:barrier:item.upsert",
    ]);

    // run_2 still flushes on timer
    vi.advanceTimersByTime(60);
    expect(events).toEqual([
      "run_1:reasoning.delta:Thinking hard",
      "run_1:text.delta:Answer",
      "run_1:barrier:item.upsert",
      "run_2:text.delta:Other run",
    ]);

    coalescer.close();
  });

  it("ignores empty deltas and cancels pending timers on close", () => {
    const emitted: CoalescedDelta[] = [];
    const coalescer = new DeltaCoalescer({
      flushIntervalMs: 60,
      onFlush: (entry) => emitted.push(entry),
    });

    coalescer.append({
      runId: "run_1",
      threadId: "th_1",
      kind: "text.delta",
      delta: "",
    });
    vi.advanceTimersByTime(200);
    expect(emitted).toHaveLength(0);

    coalescer.append({
      runId: "run_1",
      threadId: "th_1",
      kind: "text.delta",
      delta: "pending",
    });
    coalescer.close();
    vi.advanceTimersByTime(200);
    expect(emitted).toHaveLength(0);
  });
});
