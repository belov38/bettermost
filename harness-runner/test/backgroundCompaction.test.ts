import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  BACKGROUND_COMPACTION_START_RATIO,
  BackgroundCompactionCoordinator,
  backgroundCompactionApplyReason,
  backgroundCompactionMatches,
  classifyCompactionPrompt,
  invalidatesBackgroundCompaction,
  shouldPrepareBackgroundCompaction,
  type BackgroundCompactionInvalidationEvent,
  type BackgroundCompactionSource,
  type BackgroundCompactionStart,
  type BackgroundCompactionUsage,
  type CompactionDriverAdapter,
  type PreparedBackgroundCompaction,
  type PreparedCompaction,
} from "../src/core/backgroundCompaction.js";
import type {
  DriverCapabilities,
  DriverCompactionObserver,
  DriverEventListener,
  HarnessDriver,
  ProviderSnapshot,
  StartTurnParams,
} from "../src/core/driver.js";
import { SessionManager } from "../src/core/sessionManager.js";
import type { RunnerEventPayload } from "../src/protocol/types.js";

const source: BackgroundCompactionSource = {
  threadId: "thread-1",
  driverKind: "claude",
  sourceNativeThreadId: "native-source-1",
  model: "claude-sonnet-4-6",
  reasoningEffort: "medium",
  cwd: "/workspace",
  usedTokensAtCut: 65_000,
};

const preparedCompaction: PreparedBackgroundCompaction = {
  ...source,
  prepared: {
    nativeThreadId: "native-copy-1",
    sourceNativeThreadId: "native-source-1",
    cutPoint: "cut-uuid-1",
    afterTokenCount: 10_000,
    tokensAtCut: 65_000,
  },
};

function makeUsage(usedTokens: number, autoCompactThreshold?: number): BackgroundCompactionUsage {
  return {
    usedTokens,
    inputTokens: Math.max(0, usedTokens - 500),
    outputTokens: 500,
    ...(autoCompactThreshold !== undefined ? { autoCompactThreshold } : {}),
  };
}

describe("shouldPrepareBackgroundCompaction", () => {
  it("triggers at 65% of the effective compaction threshold", () => {
    expect(BACKGROUND_COMPACTION_START_RATIO).toBe(0.65);
    expect(shouldPrepareBackgroundCompaction(makeUsage(64_999, 100_000))).toBe(false);
    expect(shouldPrepareBackgroundCompaction(makeUsage(65_000, 100_000))).toBe(true);
    expect(shouldPrepareBackgroundCompaction(makeUsage(65_000), 100_000)).toBe(true);
    expect(shouldPrepareBackgroundCompaction(makeUsage(64_999), 100_000)).toBe(false);
    expect(shouldPrepareBackgroundCompaction(undefined, 100_000)).toBe(false);
    expect(shouldPrepareBackgroundCompaction(makeUsage(80_000), undefined)).toBe(false);
    expect(shouldPrepareBackgroundCompaction(makeUsage(80_000, 0))).toBe(false);
  });
});

describe("invalidatesBackgroundCompaction matrix", () => {
  it("invalidates on driver/model/session/interrupt/unload/compaction/disable changes", () => {
    const start: BackgroundCompactionStart = { threadId: "thread-1", driverKind: "claude" };
    const invalidating: BackgroundCompactionInvalidationEvent[] = [
      { type: "setting.disabled" },
      { type: "driver.session_reset", driverKind: "claude" },
      { type: "thread.driver_changed", threadId: "thread-1", driverKind: "codex" },
      { type: "thread.model_changed", threadId: "thread-1", model: "claude-opus-4-6", reasoningEffort: "medium" },
      { type: "thread.model_changed", threadId: "thread-1", model: "claude-sonnet-4-6", reasoningEffort: "high" },
      { type: "thread.native_session_changed", threadId: "thread-1", nativeThreadId: "native-other" },
      { type: "thread.compacted", threadId: "thread-1", runId: "run-1" },
      {
        type: "run.started",
        threadId: "thread-1",
        driverKind: "codex",
        nativeThreadId: "native-source-1",
        model: "claude-sonnet-4-6",
        reasoningEffort: "medium",
      },
      {
        type: "run.started",
        threadId: "thread-1",
        driverKind: "claude",
        nativeThreadId: "native-source-1",
        model: "claude-opus-4-6",
        reasoningEffort: "medium",
      },
      {
        type: "run.started",
        threadId: "thread-1",
        driverKind: "claude",
        nativeThreadId: "native-different",
        model: "claude-sonnet-4-6",
        reasoningEffort: "medium",
      },
      { type: "run.interrupted", threadId: "thread-1", runId: "run-1" },
      { type: "thread.unloaded", threadId: "thread-1" },
    ];

    for (const evt of invalidating) {
      expect(invalidatesBackgroundCompaction(source, evt), `source: ${evt.type}`).toBe(true);
      expect(invalidatesBackgroundCompaction(start, evt), `start: ${evt.type}`).toBe(true);
    }

    // Starting reservation is dropped even on a matching run.started before cut is captured.
    expect(
      invalidatesBackgroundCompaction(start, {
        type: "run.started",
        threadId: "thread-1",
        driverKind: "claude",
        nativeThreadId: "native-source-1",
        model: "claude-sonnet-4-6",
        reasoningEffort: "medium",
      }),
    ).toBe(true);
  });

  it("keeps prepared compaction on matching turns or unrelated threads/drivers", () => {
    const nonInvalidating: BackgroundCompactionInvalidationEvent[] = [
      { type: "driver.session_reset", driverKind: "codex" },
      { type: "thread.driver_changed", threadId: "thread-2", driverKind: "codex" },
      { type: "thread.driver_changed", threadId: "thread-1", driverKind: "claude" },
      { type: "thread.model_changed", threadId: "thread-1", model: "claude-sonnet-4-6", reasoningEffort: "medium" },
      { type: "thread.native_session_changed", threadId: "thread-1", nativeThreadId: "native-source-1" },
      { type: "thread.compacted", threadId: "thread-2", runId: "run-9" },
      {
        type: "run.started",
        threadId: "thread-1",
        driverKind: "claude",
        nativeThreadId: "native-source-1",
        model: "claude-sonnet-4-6",
        reasoningEffort: "medium",
      },
      { type: "run.interrupted", threadId: "thread-2", runId: "run-9" },
      { type: "thread.unloaded", threadId: "thread-2" },
    ];

    for (const evt of nonInvalidating) {
      expect(invalidatesBackgroundCompaction(source, evt), evt.type).toBe(false);
    }
  });
});

describe("backgroundCompactionMatches & backgroundCompactionApplyReason", () => {
  it("matches only identical thread, driver, native session, and model selection", () => {
    expect(
      backgroundCompactionMatches(source, {
        threadId: "thread-1",
        driverKind: "claude",
        nativeThreadId: "native-source-1",
        model: "claude-sonnet-4-6",
        reasoningEffort: "medium",
      }),
    ).toBe(true);
    expect(
      backgroundCompactionMatches(source, {
        threadId: "thread-1",
        driverKind: "claude",
        nativeThreadId: "native-other",
        model: "claude-sonnet-4-6",
        reasoningEffort: "medium",
      }),
    ).toBe(false);
    expect(
      backgroundCompactionMatches(source, {
        threadId: "thread-1",
        driverKind: "claude",
        nativeThreadId: "native-source-1",
        model: "claude-opus-4-6",
        reasoningEffort: "medium",
      }),
    ).toBe(false);
    expect(classifyCompactionPrompt("/compact")).toBe("compaction");
    expect(classifyCompactionPrompt("  /compact focus on tests ")).toBe("other_slash");
    expect(classifyCompactionPrompt("Continue fixing tests")).toBe("normal");
  });

  it("computes compaction_command, compaction_due, does_not_fit, and null accurately", () => {
    const growing = [makeUsage(40_000, 100_000), makeUsage(68_000, 100_000)];
    const due = [makeUsage(65_000, 100_000), makeUsage(85_000, 100_000)];
    const noThreshold = [makeUsage(65_000), makeUsage(85_000)];

    expect(
      backgroundCompactionApplyReason({
        compaction: preparedCompaction,
        message: "compaction",
        usageByRun: growing,
      }),
    ).toBe("compaction_command");
    expect(
      backgroundCompactionApplyReason({
        compaction: preparedCompaction,
        message: "normal",
        usageByRun: growing,
      }),
    ).toBeNull();
    expect(
      backgroundCompactionApplyReason({
        compaction: preparedCompaction,
        message: "normal",
        usageByRun: due,
      }),
    ).toBe("compaction_due");
    expect(
      backgroundCompactionApplyReason({
        compaction: preparedCompaction,
        message: "other_slash",
        usageByRun: due,
      }),
    ).toBeNull();
    expect(
      backgroundCompactionApplyReason({
        compaction: preparedCompaction,
        message: "normal",
        usageByRun: noThreshold,
      }),
    ).toBeNull();
    expect(
      backgroundCompactionApplyReason({
        compaction: preparedCompaction,
        message: "normal",
        usageByRun: noThreshold,
        sessionThreshold: 100_000,
      }),
    ).toBe("compaction_due");
    // Single run already at threshold is compaction_due; below threshold without growth history is null.
    expect(
      backgroundCompactionApplyReason({
        compaction: preparedCompaction,
        message: "normal",
        usageByRun: [makeUsage(95_000, 100_000)],
      }),
    ).toBeNull();
    expect(
      backgroundCompactionApplyReason({
        compaction: preparedCompaction,
        message: "normal",
        usageByRun: [makeUsage(100_000, 100_000)],
      }),
    ).toBe("compaction_due");

    // Copy + tail exceeds threshold -> does_not_fit!
    expect(
      backgroundCompactionApplyReason({
        compaction: {
          ...preparedCompaction,
          prepared: { ...preparedCompaction.prepared, afterTokenCount: 85_000, tokensAtCut: 65_000 },
        },
        message: "compaction",
        usageByRun: [makeUsage(85_000, 100_000)],
      }),
    ).toBe("does_not_fit");
  });
});

describe("BackgroundCompactionCoordinator state machine & race guards", () => {
  it("never revives a copy invalidated while preparing and discards the orphan", async () => {
    let resolvePrepare!: (val: PreparedCompaction | null) => void;
    const discarded: PreparedCompaction[] = [];
    const adapter: CompactionDriverAdapter = {
      driverKind: "claude",
      prepareBackgroundCompaction: vi.fn(
        () =>
          new Promise<PreparedCompaction | null>((resolve) => {
            resolvePrepare = resolve;
          }),
      ),
      discardPreparedCompaction: vi.fn(async (p) => {
        discarded.push(p);
      }),
    };

    const coord = new BackgroundCompactionCoordinator({
      enabled: true,
      getDriver: () => adapter,
    });

    coord.observeUsage({
      threadId: "thread-1",
      runId: "run-1",
      driverKind: "claude",
      nativeThreadId: "native-source-1",
      model: "claude-sonnet-4-6",
      cwd: "/workspace",
      usage: makeUsage(70_000, 100_000),
    });

    expect(coord.has("thread-1")).toBe(true);
    // Interrupt invalidates while prepareBackgroundCompaction is still in-flight!
    coord.invalidate({ type: "run.interrupted", threadId: "thread-1", runId: "run-1" });
    expect(coord.has("thread-1")).toBe(false);

    const latePrepared: PreparedCompaction = {
      nativeThreadId: "native-orphan",
      sourceNativeThreadId: "native-source-1",
      cutPoint: "cut-1",
      afterTokenCount: 9_000,
    };
    resolvePrepare(latePrepared);
    await coord.waitForIdle();

    expect(coord.has("thread-1")).toBe(false);
    expect(coord.getReady("thread-1")).toBeUndefined();
    expect(discarded).toEqual([latePrepared]);
  });

  it("never commits a copy disabled or invalidated while applying and discards it", async () => {
    let resolveApply!: (val: { readonly nativeThreadId: string } | null) => void;
    const discarded: PreparedCompaction[] = [];
    const prepared: PreparedCompaction = {
      nativeThreadId: "native-copy-apply",
      sourceNativeThreadId: "native-source-1",
      cutPoint: "cut-1",
      afterTokenCount: 10_000,
      tokensAtCut: 70_000,
    };
    const adapter: CompactionDriverAdapter = {
      driverKind: "claude",
      prepareBackgroundCompaction: vi.fn(async () => prepared),
      applyPreparedCompaction: vi.fn(
        () =>
          new Promise<{ readonly nativeThreadId: string } | null>((resolve) => {
            resolveApply = resolve;
          }),
      ),
      discardPreparedCompaction: vi.fn(async (p) => {
        discarded.push(p);
      }),
    };

    const coord = new BackgroundCompactionCoordinator({
      enabled: true,
      getDriver: () => adapter,
    });

    coord.recordRunCompleted({
      threadId: "thread-1",
      runId: "run-0",
      usage: makeUsage(50_000, 100_000),
    });
    coord.observeUsage({
      threadId: "thread-1",
      runId: "run-1",
      driverKind: "claude",
      nativeThreadId: "native-source-1",
      model: "claude-sonnet-4-6",
      cwd: "/workspace",
      usage: makeUsage(80_000, 100_000),
    });
    await coord.waitForIdle();
    coord.recordRunCompleted({
      threadId: "thread-1",
      runId: "run-1",
      usage: makeUsage(80_000, 100_000),
    });
    expect(coord.getReady("thread-1")?.prepared.nativeThreadId).toBe("native-copy-apply");

    const applyPromise = coord.tryApplyBeforeTurn({
      threadId: "thread-1",
      runId: "run-2",
      driverKind: "claude",
      nativeThreadId: "native-source-1",
      model: "claude-sonnet-4-6",
      cwd: "/workspace",
      prompt: "Next turn",
    });

    // Disable background compaction mid-apply!
    coord.setEnabled(false);
    resolveApply({ nativeThreadId: "native-copy-apply" });
    const outcome = await applyPromise;

    expect(outcome).toEqual({ status: "unused" });
    expect(discarded).toEqual([prepared]);
  });

  it("retries no-cut only when inputTokens changes and suppresses late usage after native compaction", async () => {
    const prepareMock = vi.fn(async () => null as PreparedCompaction | null);
    const adapter: CompactionDriverAdapter = {
      driverKind: "claude",
      prepareBackgroundCompaction: prepareMock,
    };

    const coord = new BackgroundCompactionCoordinator({
      enabled: true,
      getDriver: () => adapter,
    });

    // First attempt returns null (no-cut).
    coord.observeUsage({
      threadId: "thread-1",
      runId: "run-1",
      driverKind: "claude",
      nativeThreadId: "native-source-1",
      cwd: "/workspace",
      usage: { usedTokens: 70_000, inputTokens: 69_000, outputTokens: 1_000, autoCompactThreshold: 100_000 },
    });
    await coord.waitForIdle();
    expect(prepareMock).toHaveBeenCalledTimes(1);

    // Streaming output delta (same inputTokens) must NOT retry.
    coord.observeUsage({
      threadId: "thread-1",
      runId: "run-1",
      driverKind: "claude",
      nativeThreadId: "native-source-1",
      cwd: "/workspace",
      usage: { usedTokens: 70_500, inputTokens: 69_000, outputTokens: 1_500, autoCompactThreshold: 100_000 },
    });
    await coord.waitForIdle();
    expect(prepareMock).toHaveBeenCalledTimes(1);

    // New step (inputTokens grew) retries!
    coord.observeUsage({
      threadId: "thread-1",
      runId: "run-1",
      driverKind: "claude",
      nativeThreadId: "native-source-1",
      cwd: "/workspace",
      usage: { usedTokens: 74_000, inputTokens: 73_000, outputTokens: 1_000, autoCompactThreshold: 100_000 },
    });
    await coord.waitForIdle();
    expect(prepareMock).toHaveBeenCalledTimes(2);

    // Native compaction on run-1 suppresses further prepare attempts on late usage from run-1.
    coord.invalidate({ type: "thread.compacted", threadId: "thread-1", runId: "run-1" });
    coord.observeUsage({
      threadId: "thread-1",
      runId: "run-1",
      driverKind: "claude",
      nativeThreadId: "native-source-1",
      cwd: "/workspace",
      usage: { usedTokens: 76_000, inputTokens: 75_000, outputTokens: 1_000, autoCompactThreshold: 100_000 },
    });
    await coord.waitForIdle();
    expect(prepareMock).toHaveBeenCalledTimes(2);
  });
});

describe("SessionManager background compaction integration", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  function createFakeDriver(overrides?: Partial<HarnessDriver>): {
    driver: HarnessDriver;
    getListener: () => DriverEventListener | undefined;
    getObserver: () => DriverCompactionObserver | undefined;
    startTurnCalls: StartTurnParams[];
    discarded: PreparedCompaction[];
    getEnabled: () => boolean;
  } {
    let listener: DriverEventListener | undefined;
    let observer: DriverCompactionObserver | undefined;
    let bgEnabled = false;
    const startTurnCalls: StartTurnParams[] = [];
    const discarded: PreparedCompaction[] = [];

    const caps: DriverCapabilities = {
      supportsMultipleProviderThreadsPerSession: true,
      supportsSteer: true,
      supportsInterrupt: true,
      supportsPlanMode: true,
      supportsApprovals: true,
      supportsUserInput: true,
      supportsReasoning: true,
      supportsResume: true,
      supportsAttachments: false,
      supportsBackgroundCompaction: true,
      runtimeModes: ["full-access"],
      interactionModes: ["default"],
    };

    const driver: HarnessDriver = {
      driverKind: "claude",
      capabilities: caps,
      setEventListener(l) {
        listener = l;
      },
      setCompactionObserver(o) {
        observer = o;
      },
      setBackgroundCompactionEnabled(enabled) {
        bgEnabled = enabled;
      },
      async probe(): Promise<ProviderSnapshot> {
        return {
          driverKind: "claude",
          instanceKey: "default",
          displayName: "Claude",
          enabled: true,
          status: "ready",
          authStatus: "authenticated",
          capabilities: caps,
          models: [],
          updatedAt: Date.now(),
        };
      },
      async ensureSession() {},
      async startTurn(params) {
        startTurnCalls.push(params);
        const nativeId = params.nativeThreadId ?? "native-src-1";
        listener?.({
          kind: "run.started",
          thread_id: params.threadId,
          run_id: params.runId,
          native_thread_id: nativeId,
          data: {},
        });
        listener?.({
          kind: "run.completed",
          thread_id: params.threadId,
          run_id: params.runId,
          native_thread_id: nativeId,
          data: { final_text: "ok" },
        });
        return { nativeThreadId: nativeId };
      },
      async steerTurn() {},
      async interruptTurn() {},
      async respondRequest() {},
      async unloadThread() {},
      async generateTitle() {
        return "Title";
      },
      async prepareBackgroundCompaction(params) {
        return {
          nativeThreadId: "native-fork-compacted",
          sourceNativeThreadId: params.sourceNativeThreadId,
          cutPoint: "cut-1",
          afterTokenCount: 12_000,
          tokensAtCut: 70_000,
        };
      },
      async applyPreparedCompaction(params) {
        return { nativeThreadId: params.prepared.nativeThreadId };
      },
      async discardPreparedCompaction(p) {
        discarded.push(p);
      },
      async shutdown() {},
      ...overrides,
    };

    return {
      driver,
      getListener: () => listener,
      getObserver: () => observer,
      startTurnCalls,
      discarded,
      getEnabled: () => bgEnabled,
    };
  }

  it("swaps to compacted fork between turns, emits thread.compacted without session_lost, and settles bare /compact", async () => {
    const workspaceRoot = await fs.mkdtemp(path.join(os.tmpdir(), "bm-bg-compact-"));
    tempDirs.push(workspaceRoot);

    const runEvents: RunnerEventPayload[] = [];
    const runlessEvents: RunnerEventPayload[] = [];
    const fake = createFakeDriver();

    const sm = new SessionManager({
      environmentId: "env-1",
      workspaceRoot,
      deltaFlushMs: 10,
      backgroundCompactionEnabled: false,
      drivers: [fake.driver],
      sink: {
        sendRunEvent: (e) => runEvents.push(e),
        sendRunlessEvent: (e) => runlessEvents.push(e),
      },
    });

    // Turn 1 enables background compaction via server.start_turn payload and records initial usage.
    await sm.handleServerFrame({
      id: "m1",
      type: "server.start_turn",
      ts: Date.now(),
      payload: {
        run_id: "run-1",
        thread_id: "thread-1",
        driver_kind: "claude",
        native_thread_id: "native-src-1",
        model: "claude-sonnet-4-6",
        runtime_mode: "full-access",
        interaction_mode: "default",
        prompt: "Turn 1",
        background_compaction_enabled: true,
      },
    });
    expect(fake.getEnabled()).toBe(true);
    sm.getBackgroundCompactionCoordinator().recordRunCompleted({
      threadId: "thread-1",
      runId: "run-1",
      usage: makeUsage(60_000, 100_000),
    });

    // Turn 2 crosses 65% threshold and triggers background compaction prepare.
    fake.getObserver()?.onTokenUsage({
      threadId: "thread-1",
      runId: "run-2",
      driverKind: "claude",
      nativeThreadId: "native-src-1",
      model: "claude-sonnet-4-6",
      cwd: workspaceRoot,
      usage: makeUsage(85_000, 100_000),
    });
    await sm.getBackgroundCompactionCoordinator().waitForIdle();
    sm.getBackgroundCompactionCoordinator().recordRunCompleted({
      threadId: "thread-1",
      runId: "run-2",
      usage: makeUsage(85_000, 100_000),
    });
    expect(sm.getBackgroundCompactionCoordinator().getReady("thread-1")?.prepared.nativeThreadId).toBe(
      "native-fork-compacted",
    );

    // Turn 3 (growth 25k -> 85k + 25k >= 100k) seamlessly switches to native-fork-compacted!
    // Even with Bettermost's compact fallback session_lost handoff attached on resumed turns!
    await sm.handleServerFrame({
      id: "m3",
      type: "server.start_turn",
      ts: Date.now(),
      payload: {
        run_id: "run-3",
        thread_id: "thread-1",
        driver_kind: "claude",
        native_thread_id: "native-src-1",
        model: "claude-sonnet-4-6",
        runtime_mode: "full-access",
        interaction_mode: "default",
        prompt: "Turn 3 after compaction",
        handoff: { reason: "session_lost", summary: "compact fallback", recent_turns: [] },
        background_compaction_enabled: true,
      },
    });

    expect(fake.startTurnCalls.at(-1)?.nativeThreadId).toBe("native-fork-compacted");
    expect(runlessEvents).toContainEqual(
      expect.objectContaining({
        kind: "thread.compacted",
        thread_id: "thread-1",
        native_thread_id: "native-fork-compacted",
        data: expect.objectContaining({
          driver_kind: "claude",
          previous_native_thread_id: "native-src-1",
          after_token_count: 12_000,
        }),
      }),
    );
    const run3Started = runEvents.find((e) => e.run_id === "run-3" && e.kind === "run.started");
    expect(run3Started?.native_thread_id).toBe("native-fork-compacted");
    expect(run3Started?.data.compacted).toBe(true);
    expect(run3Started?.data.compacted_from_native_thread_id).toBe("native-src-1");
    expect(run3Started?.data.session_lost).toBeUndefined();

    // Prepare another compaction and verify bare `/compact` settles immediately without calling driver.startTurn!
    fake.getObserver()?.onTokenUsage({
      threadId: "thread-1",
      runId: "run-3",
      driverKind: "claude",
      nativeThreadId: "native-fork-compacted",
      model: "claude-sonnet-4-6",
      cwd: workspaceRoot,
      usage: makeUsage(72_000, 100_000),
    });
    await sm.getBackgroundCompactionCoordinator().waitForIdle();
    sm.getBackgroundCompactionCoordinator().recordRunCompleted({
      threadId: "thread-1",
      runId: "run-3",
      usage: makeUsage(72_000, 100_000),
    });
    const callsBeforeCompact = fake.startTurnCalls.length;
    await sm.handleServerFrame({
      id: "m4",
      type: "server.start_turn",
      ts: Date.now(),
      payload: {
        run_id: "run-4",
        thread_id: "thread-1",
        driver_kind: "claude",
        native_thread_id: "native-fork-compacted",
        model: "claude-sonnet-4-6",
        runtime_mode: "full-access",
        interaction_mode: "default",
        prompt: "/compact",
        background_compaction_enabled: true,
      },
    });
    expect(fake.startTurnCalls.length).toBe(callsBeforeCompact);
    expect(
      runEvents.find((e) => e.run_id === "run-4" && e.kind === "run.completed")?.data.final_text,
    ).toBe("Context compacted.");

    await sm.shutdown();
  });

  it("discards ready compaction on shutdown before driver.shutdown runs", async () => {
    const workspaceRoot = await fs.mkdtemp(path.join(os.tmpdir(), "bm-bg-shutdown-"));
    tempDirs.push(workspaceRoot);
    const order: string[] = [];
    const fake = createFakeDriver({
      async discardPreparedCompaction() {
        order.push("discard");
      },
      async shutdown() {
        order.push("driver.shutdown");
      },
    });

    const sm = new SessionManager({
      environmentId: "env-1",
      workspaceRoot,
      deltaFlushMs: 10,
      backgroundCompactionEnabled: true,
      drivers: [fake.driver],
      sink: { sendRunEvent: () => {}, sendRunlessEvent: () => {} },
    });

    fake.getObserver()?.onTokenUsage({
      threadId: "thread-1",
      runId: "run-1",
      driverKind: "claude",
      nativeThreadId: "native-src-1",
      cwd: workspaceRoot,
      usage: makeUsage(80_000, 100_000),
    });
    await sm.getBackgroundCompactionCoordinator().waitForIdle();

    await sm.shutdown();
    expect(order).toEqual(["discard", "driver.shutdown"]);
  });

  it("honors interrupt received while awaiting prepared compaction apply without starting provider turn", async () => {
    const workspaceRoot = await fs.mkdtemp(path.join(os.tmpdir(), "bm-bg-interrupt-"));
    tempDirs.push(workspaceRoot);

    let resolveApply!: (value: { readonly nativeThreadId: string } | null) => void;
    let applyStarted!: () => void;
    const applyStartedPromise = new Promise<void>((r) => {
      applyStarted = r;
    });

    const fake = createFakeDriver({
      async applyPreparedCompaction() {
        applyStarted();
        return new Promise((resolve) => {
          resolveApply = resolve;
        });
      },
    });

    const runEvents: RunnerEventPayload[] = [];
    const runlessEvents: RunnerEventPayload[] = [];
    const sm = new SessionManager({
      environmentId: "env-1",
      workspaceRoot,
      deltaFlushMs: 10,
      backgroundCompactionEnabled: true,
      drivers: [fake.driver],
      sink: {
        sendRunEvent: (e) => runEvents.push(e),
        sendRunlessEvent: (e) => runlessEvents.push(e),
      },
    });

    // Prepare a ready compaction on thread-1 and cross threshold so next turn applies it
    fake.getObserver()?.onTokenUsage({
      threadId: "thread-1",
      runId: "run-1",
      driverKind: "claude",
      nativeThreadId: "native-src-1",
      model: "claude-sonnet-4-6",
      cwd: workspaceRoot,
      usage: makeUsage(105_000, 100_000),
    });
    await sm.getBackgroundCompactionCoordinator().waitForIdle();
    sm.getBackgroundCompactionCoordinator().recordRunCompleted({
      threadId: "thread-1",
      runId: "run-1",
    });

    // Start turn-2 which begins applying the prepared compaction
    const startPromise = sm.handleServerFrame({
      id: "m-int-1",
      type: "server.start_turn",
      ts: Date.now(),
      payload: {
        run_id: "run-2",
        thread_id: "thread-1",
        driver_kind: "claude",
        native_thread_id: "native-src-1",
        model: "claude-sonnet-4-6",
        runtime_mode: "full-access",
        interaction_mode: "default",
        prompt: "Continue work",
        background_compaction_enabled: true,
      },
    });

    await applyStartedPromise;

    // Interrupt arrives while applyPreparedCompaction is still awaiting!
    await sm.handleServerFrame({
      id: "m-int-2",
      type: "server.interrupt_turn",
      ts: Date.now(),
      payload: {
        run_id: "run-2",
        thread_id: "thread-1",
        reason: "user_cancelled",
      },
    });

    resolveApply({ nativeThreadId: "native-fork-compacted" });
    await startPromise;

    expect(fake.startTurnCalls).toHaveLength(0);
    expect(runlessEvents.some((e) => e.kind === "thread.compacted")).toBe(false);
    const interrupted = runEvents.find((e) => e.run_id === "run-2" && e.kind === "run.interrupted");
    expect(interrupted).toBeDefined();
    expect(interrupted?.data.reason).toBe("user_cancelled");

    await sm.shutdown();
  });

  it("evaluates shouldPrepareBackgroundCompaction against remaining headroom when retainedTokens is set", () => {
    // Threshold 100k, retained 60k -> headroom 40k, 65% of headroom = 26k -> trigger at 86k.
    expect(shouldPrepareBackgroundCompaction({ usedTokens: 70_000 }, 100_000, 60_000)).toBe(false);
    expect(shouldPrepareBackgroundCompaction({ usedTokens: 85_999 }, 100_000, 60_000)).toBe(false);
    expect(shouldPrepareBackgroundCompaction({ usedTokens: 86_000 }, 100_000, 60_000)).toBe(true);
  });

  it("keeps idle threads and drivers alive while background compaction is preparing or holding a ready summary, and honors driver.idleTimeoutMs", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "bm-bg-idle-"));
    try {
      let resolvePrepare!: (value: PreparedCompaction | null) => void;
      const preparePromise = new Promise<PreparedCompaction | null>((resolve) => {
        resolvePrepare = resolve;
      });
      let unloadCount = 0;
      let releaseCount = 0;
      let observer: DriverCompactionObserver | undefined;
      let listener: DriverEventListener | undefined;

      const driver: HarnessDriver = {
        driverKind: "claude",
        capabilities: {
          supportsMultipleProviderThreadsPerSession: true,
          supportsSteer: true,
          supportsInterrupt: true,
          supportsPlanMode: true,
          supportsApprovals: true,
          supportsUserInput: true,
          supportsReasoning: true,
          supportsResume: true,
          supportsAttachments: true,
          supportsBackgroundCompaction: true,
          runtimeModes: ["full-access"],
          interactionModes: ["default"],
        },
        setEventListener: (l) => {
          listener = l;
        },
        setCompactionObserver: (o) => {
          observer = o;
        },
        probe: async (): Promise<ProviderSnapshot> => ({
          driverKind: "claude",
          instanceKey: "default",
          displayName: "Claude",
          enabled: true,
          status: "ready",
          authStatus: "authenticated",
          capabilities: driver.capabilities,
          models: [],
          updatedAt: Date.now(),
        }),
        ensureSession: async () => {},
        startTurn: async (params: StartTurnParams) => {
          listener?.({
            kind: "run.started",
            thread_id: params.threadId,
            run_id: params.runId,
            native_thread_id: "nat-keepalive",
            data: {},
          });
          observer?.onTokenUsage({
            threadId: params.threadId,
            runId: params.runId,
            driverKind: "claude",
            nativeThreadId: "nat-keepalive",
            cwd: params.cwd,
            usage: { usedTokens: 80_000, autoCompactThreshold: 100_000 },
          });
          listener?.({
            kind: "run.completed",
            thread_id: params.threadId,
            run_id: params.runId,
            native_thread_id: "nat-keepalive",
            data: {},
          });
          return { nativeThreadId: "nat-keepalive" };
        },
        steerTurn: async () => {},
        interruptTurn: async () => {},
        respondRequest: async () => {},
        unloadThread: async () => {
          unloadCount += 1;
        },
        releaseIdleSession: async () => {
          releaseCount += 1;
          return true;
        },
        generateTitle: async () => "Title",
        prepareBackgroundCompaction: async () => preparePromise,
        applyPreparedCompaction: async ({ prepared }) => ({
          nativeThreadId: prepared.nativeThreadId,
        }),
        discardPreparedCompaction: async () => {},
        shutdown: async () => {},
      };

      const sm = new SessionManager({
        environmentId: "env-keepalive",
        workspaceRoot: tmpDir,
        deltaFlushMs: 10,
        idleSessionTtlMs: 30,
        backgroundCompactionEnabled: true,
        drivers: [driver],
        sink: {
          sendRunEvent: () => {},
          sendRunlessEvent: () => {},
        },
      });

      await sm.handleServerFrame({
        id: "frame-keepalive-1",
        type: "server.start_turn",
        ts: Date.now(),
        payload: {
          run_id: "run-keepalive-1",
          thread_id: "thread-keepalive",
          driver_kind: "claude",
          runtime_mode: "full-access",
          interaction_mode: "default",
          cwd: tmpDir,
          prompt: "hello",
        },
      });

      // Wait longer than idleSessionTtlMs while compaction is still preparing -> must stay alive.
      await new Promise((r) => setTimeout(r, 80));
      expect(unloadCount).toBe(0);
      expect(releaseCount).toBe(0);

      // Finish preparing -> summary is now ready; session must STILL stay alive.
      resolvePrepare({
        nativeThreadId: "nat-compacted",
        sourceNativeThreadId: "nat-keepalive",
        cutPoint: "cut-1",
        afterTokenCount: 20_000,
        tokensAtCut: 80_000,
      });
      await new Promise((r) => setTimeout(r, 80));
      expect(unloadCount).toBe(0);
      expect(releaseCount).toBe(0);

      // Once background compaction is disabled (dropping the ready summary), idle release resumes.
      sm.setBackgroundCompactionEnabled(false);
      await new Promise((r) => setTimeout(r, 120));
      expect(unloadCount).toBe(1);
      expect(releaseCount).toBeGreaterThanOrEqual(1);

      await sm.shutdown();

      // Verify per-driver idleTimeoutMs extends idle TTL beyond global idleSessionTtlMs.
      let floorUnloaded = false;
      const floorDriver: HarnessDriver = {
        ...driver,
        driverKind: "antigravity",
        idleTimeoutMs: 120,
        setEventListener: (l) => {
          listener = l;
        },
        setCompactionObserver: undefined,
        startTurn: async (params: StartTurnParams) => {
          listener?.({
            kind: "run.started",
            thread_id: params.threadId,
            run_id: params.runId,
            native_thread_id: "nat-agy",
            data: {},
          });
          listener?.({
            kind: "run.completed",
            thread_id: params.threadId,
            run_id: params.runId,
            native_thread_id: "nat-agy",
            data: {},
          });
          return { nativeThreadId: "nat-agy" };
        },
        unloadThread: async () => {
          floorUnloaded = true;
        },
      };
      const smFloor = new SessionManager({
        environmentId: "env-floor",
        workspaceRoot: tmpDir,
        deltaFlushMs: 10,
        idleSessionTtlMs: 25,
        drivers: [floorDriver],
        sink: {
          sendRunEvent: () => {},
          sendRunlessEvent: () => {},
        },
      });
      await smFloor.handleServerFrame({
        id: "frame-floor-1",
        type: "server.start_turn",
        ts: Date.now(),
        payload: {
          run_id: "run-floor-1",
          thread_id: "thread-floor",
          driver_kind: "antigravity",
          runtime_mode: "full-access",
          interaction_mode: "default",
          cwd: tmpDir,
          prompt: "hello",
        },
      });
      await new Promise((r) => setTimeout(r, 60));
      expect(floorUnloaded).toBe(false);
      await new Promise((r) => setTimeout(r, 120));
      expect(floorUnloaded).toBe(true);
      await smFloor.shutdown();
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
