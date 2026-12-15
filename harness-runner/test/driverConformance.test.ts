import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type {
  DriverCapabilities,
  DriverEventListener,
  GenerateTitleParams,
  HarnessDriver,
  InterruptTurnParams,
  ProviderSnapshot,
  RespondRequestParams,
  StartTurnParams,
  SteerTurnParams,
  UnloadThreadParams,
} from "../src/core/driver.js";
import { ProcessLedger } from "../src/core/processLedger.js";
import { clearKnownSecrets, registerKnownSecret } from "../src/core/redact.js";
import { AntigravityDriver } from "../src/drivers/antigravity/antigravityDriver.js";
import {
  ClaudeDriver,
  type ClaudeQueryFn,
  type ClaudeQueryHandle,
} from "../src/drivers/claude/claudeDriver.js";
import { CodexDriver } from "../src/drivers/codex/codexDriver.js";
import { OpenCodeDriver } from "../src/drivers/opencode/opencodeDriver.js";
import type {
  AgentDriverKind,
  ContextHandoff,
  RunnerEventPayload,
} from "../src/protocol/types.js";
import {
  AdapterHarness,
  AdapterHarnessInvariantError,
  AdapterHarnessWaitError,
} from "./helpers/adapterHarness.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const MOCK_CODEX_SCRIPT = path.join(HERE, "fixtures", "mockCodexAppServer.mjs");
const MOCK_OPENCODE_SCRIPT = path.join(HERE, "fixtures", "mockOpenCodeServer.mjs");
const FAKE_AGY_SCRIPT = path.join(HERE, "helpers", "fakeAgy.mjs");
const AGY_FIXTURES_DIR = path.join(HERE, "fixtures", "antigravity");

function isEnoent(err: unknown): boolean {
  return (err as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
}

async function readLedgerEntries(stateDir: string): Promise<Array<{ pid: number; pgid: number }>> {
  const procDir = path.join(stateDir, "processes");
  let files: string[];
  try {
    files = await fs.readdir(procDir);
  } catch (err) {
    if (isEnoent(err)) {
      return [];
    }
    throw err;
  }
  const out: Array<{ pid: number; pgid: number }> = [];
  for (const file of files) {
    if (!file.endsWith(".json")) continue;
    let raw: string;
    try {
      raw = await fs.readFile(path.join(procDir, file), "utf8");
    } catch (err) {
      if (isEnoent(err)) {
        // Entry was untracked and deleted concurrently during scan.
        continue;
      }
      throw err;
    }
    const parsed = JSON.parse(raw) as { pid?: number; pgid?: number };
    if (typeof parsed.pid !== "number") {
      throw new Error(`Corrupt ProcessLedger entry "${file}": missing numeric pid`);
    }
    out.push({ pid: parsed.pid, pgid: parsed.pgid ?? parsed.pid });
  }
  return out;
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function writeJsonFixture(dir: string, name: string, value: unknown): Promise<string> {
  const filePath = path.join(dir, name);
  await fs.writeFile(filePath, JSON.stringify(value), "utf8");
  return filePath;
}

async function writeJsonlFixture(
  dir: string,
  name: string,
  entries: ReadonlyArray<unknown>,
): Promise<string> {
  const filePath = path.join(dir, name);
  await fs.writeFile(filePath, `${entries.map((e) => JSON.stringify(e)).join("\n")}\n`, "utf8");
  return filePath;
}

async function readJsonlLog(logPath: string): Promise<Array<Record<string, unknown>>> {
  const raw = await fs.readFile(logPath, "utf8");
  return raw
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

// ---------------------------------------------------------------------------
// 1. AdapterHarness invariant enforcement unit tests
// ---------------------------------------------------------------------------

class ScriptedInvariantTestDriver implements HarnessDriver {
  readonly driverKind: AgentDriverKind = "codex";
  readonly capabilities: DriverCapabilities = {
    supportsMultipleProviderThreadsPerSession: true,
    supportsSteer: true,
    supportsInterrupt: true,
    supportsPlanMode: true,
    supportsApprovals: true,
    supportsUserInput: true,
    supportsReasoning: true,
    supportsResume: true,
    supportsAttachments: false,
    runtimeModes: ["approval-required", "auto", "full-access"],
    interactionModes: ["default", "plan"],
  };

  private listener: DriverEventListener | undefined;
  public lastStartTurn: StartTurnParams | undefined;
  public onStartTurn?: (params: StartTurnParams) => Promise<void> | void;
  public onRespondRequest?: (params: RespondRequestParams) => Promise<void> | void;

  setEventListener(listener: DriverEventListener): void {
    this.listener = listener;
  }

  emit(event: RunnerEventPayload): void {
    this.listener?.(event);
  }

  async probe(): Promise<ProviderSnapshot> {
    return {
      driverKind: this.driverKind,
      instanceKey: "default",
      displayName: "Scripted",
      enabled: true,
      status: "ready",
      authStatus: "authenticated",
      capabilities: this.capabilities,
      models: [],
      updatedAt: Date.now(),
    };
  }

  async ensureSession(): Promise<void> {}

  async startTurn(params: StartTurnParams) {
    this.lastStartTurn = params;
    if (this.onStartTurn) {
      await this.onStartTurn(params);
    }
    return { nativeThreadId: "native_1", nativeTurnId: "turn_1" };
  }

  async steerTurn(_params: SteerTurnParams): Promise<void> {}
  async interruptTurn(_params: InterruptTurnParams): Promise<void> {}
  async respondRequest(params: RespondRequestParams): Promise<void> {
    if (this.onRespondRequest) {
      await this.onRespondRequest(params);
    }
  }
  async unloadThread(_params: UnloadThreadParams): Promise<void> {}
  async generateTitle(_params: GenerateTitleParams): Promise<string> {
    return "Title";
  }
  async shutdown(): Promise<void> {}
}

describe("AdapterHarness canonical invariants", () => {
  afterEach(() => {
    clearKnownSecrets();
  });

  it("rejects runs with zero or duplicate terminal events", async () => {
    const driver = new ScriptedInvariantTestDriver();
    const harness = AdapterHarness.forDriver(driver, { autoAssertOnTerminal: false });

    const turn = await harness.startTurn({ prompt: "hello", runId: "run_zero", threadId: "th_1" });
    driver.emit({ kind: "run.started", thread_id: "th_1", run_id: "run_zero", data: {} });
    expect(() => turn.assertInvariants()).toThrow(AdapterHarnessInvariantError);
    expect(() => turn.assertInvariants()).toThrow(/0 terminal events/);

    driver.emit({ kind: "run.completed", thread_id: "th_1", run_id: "run_zero", data: {} });
    expect(() => turn.assertInvariants()).not.toThrow();

    driver.emit({ kind: "run.failed", thread_id: "th_1", run_id: "run_zero", data: {} });
    expect(() => turn.assertInvariants()).toThrow(AdapterHarnessInvariantError);
    expect(() => turn.assertInvariants()).toThrow(/2 terminal events/);

    await harness.shutdown();
  });

  it("rejects text.delta, reasoning.delta, and item.upsert emitted after terminal event", async () => {
    for (const lateKind of ["text.delta", "reasoning.delta", "item.upsert"] as const) {
      const driver = new ScriptedInvariantTestDriver();
      const harness = AdapterHarness.forDriver(driver, { autoAssertOnTerminal: false });
      const turn = await harness.startTurn({ prompt: "hi", runId: `run_${lateKind}`, threadId: "th_1" });

      driver.emit({ kind: "run.started", thread_id: "th_1", run_id: turn.runId, data: {} });
      driver.emit({ kind: "run.completed", thread_id: "th_1", run_id: turn.runId, data: {} });
      driver.emit({ kind: lateKind, thread_id: "th_1", run_id: turn.runId, data: { delta: "late" } });

      expect(() => turn.assertInvariants()).toThrow(AdapterHarnessInvariantError);
      expect(() => turn.assertInvariants()).toThrow(new RegExp(`emitted "${lateKind}".*after terminal`));
      await harness.shutdown();
    }
  });

  it("rejects unsettled request.opened at terminal settlement and accepts resolved or expired requests", async () => {
    const driver = new ScriptedInvariantTestDriver();
    const harness = AdapterHarness.forDriver(driver, { autoAssertOnTerminal: false });
    const turn = await harness.startTurn({ prompt: "hi", runId: "run_req_leak", threadId: "th_1" });

    driver.emit({ kind: "run.started", thread_id: "th_1", run_id: "run_req_leak", data: {} });
    driver.emit({
      kind: "request.opened",
      thread_id: "th_1",
      run_id: "run_req_leak",
      data: { native_request_id: "req_1", kind: "approval", payload: {} },
    });
    driver.emit({ kind: "run.completed", thread_id: "th_1", run_id: "run_req_leak", data: {} });

    expect(() => turn.assertInvariants()).toThrow(AdapterHarnessInvariantError);
    expect(() => turn.assertInvariants()).toThrow(/req_1.*neither resolved nor expired/);

    // Expiring before terminal passes
    const driver2 = new ScriptedInvariantTestDriver();
    const harness2 = AdapterHarness.forDriver(driver2, { autoAssertOnTerminal: false });
    const turn2 = await harness2.startTurn({ prompt: "hi", runId: "run_req_ok", threadId: "th_1" });
    driver2.emit({ kind: "run.started", thread_id: "th_1", run_id: "run_req_ok", data: {} });
    driver2.emit({
      kind: "request.opened",
      thread_id: "th_1",
      run_id: "run_req_ok",
      data: { native_request_id: "req_2", kind: "approval", payload: {} },
    });
    driver2.emit({
      kind: "request.expired",
      thread_id: "th_1",
      run_id: "run_req_ok",
      data: { native_request_id: "req_2", reason: "turn_interrupted" },
    });
    driver2.emit({ kind: "run.interrupted", thread_id: "th_1", run_id: "run_req_ok", data: {} });

    expect(() => turn2.assertInvariants()).not.toThrow();
    await harness.shutdown();
    await harness2.shutdown();
  });

  it("rejects deltas or items emitted before run.started", async () => {
    const driver = new ScriptedInvariantTestDriver();
    const harness = AdapterHarness.forDriver(driver, { autoAssertOnTerminal: false });
    const turn = await harness.startTurn({ prompt: "hi", runId: "run_order", threadId: "th_1" });

    driver.emit({ kind: "text.delta", thread_id: "th_1", run_id: "run_order", data: { delta: "early" } });
    driver.emit({ kind: "run.started", thread_id: "th_1", run_id: "run_order", data: {} });
    driver.emit({ kind: "run.completed", thread_id: "th_1", run_id: "run_order", data: {} });

    expect(() => turn.assertInvariants()).toThrow(AdapterHarnessInvariantError);
    expect(() => turn.assertInvariants()).toThrow(/before "run.started"/);
    await harness.shutdown();
  });

  it("rejects unredacted knownSecrets or scopedRunToken including JSON-escaped characters", async () => {
    const secret = "bmrt_super_secret_token_987654";
    const escapedSecret = "dummy\\secret_key_999";
    registerKnownSecret(secret);
    registerKnownSecret(escapedSecret);

    const driver = new ScriptedInvariantTestDriver();
    const harness = AdapterHarness.forDriver(driver, { autoAssertOnTerminal: false });
    const turn = await harness.startTurn({
      prompt: "hi",
      runId: "run_secret",
      threadId: "th_1",
      scopedRunToken: secret,
    });

    driver.emit({ kind: "run.started", thread_id: "th_1", run_id: "run_secret", data: {} });
    driver.emit({
      kind: "text.delta",
      thread_id: "th_1",
      run_id: "run_secret",
      data: { delta: `leaked ${secret}` },
    });
    driver.emit({ kind: "run.completed", thread_id: "th_1", run_id: "run_secret", data: {} });

    expect(() => turn.assertInvariants()).toThrow(AdapterHarnessInvariantError);
    expect(() => turn.assertInvariants()).toThrow(/leaked unredacted/);

    // Verify backslashes/quotes in secrets are detected before JSON escaping
    const driver2 = new ScriptedInvariantTestDriver();
    const harness2 = AdapterHarness.forDriver(driver2, {
      autoAssertOnTerminal: false,
      knownSecrets: [escapedSecret],
    });
    const turn2 = await harness2.startTurn({
      prompt: "hi",
      runId: "run_escaped_secret",
      threadId: "th_2",
    });
    driver2.emit({ kind: "run.started", thread_id: "th_2", run_id: "run_escaped_secret", data: {} });
    driver2.emit({
      kind: "item.upsert",
      thread_id: "th_2",
      run_id: "run_escaped_secret",
      data: { nested: { note: `token=${escapedSecret}` } },
    });
    driver2.emit({ kind: "run.completed", thread_id: "th_2", run_id: "run_escaped_secret", data: {} });

    expect(() => turn2.assertInvariants()).toThrow(AdapterHarnessInvariantError);
    expect(() => turn2.assertInvariants()).toThrow(/leaked unredacted/);

    await harness.shutdown();
    await harness2.shutdown();
  });

  it("rejects late or in-flight request responses when terminal settles first, while accepting pre-terminal responses", async () => {
    // 1. Passing control: respondRequest resolves before terminal event
    const okDriver = new ScriptedInvariantTestDriver();
    const okHarness = AdapterHarness.forDriver(okDriver, { autoAssertOnTerminal: false });
    const okTurn = await okHarness.startTurn({ prompt: "hi", runId: "run_ok_resp", threadId: "th_1" });
    okDriver.emit({ kind: "run.started", thread_id: "th_1", run_id: "run_ok_resp", data: {} });
    okDriver.emit({
      kind: "request.opened",
      thread_id: "th_1",
      run_id: "run_ok_resp",
      data: { native_request_id: "req_ok", kind: "approval", payload: {} },
    });
    await okTurn.respondRequest({
      nativeRequestId: "req_ok",
      status: "approved",
      response: { decision: "accept" },
    });
    okDriver.emit({ kind: "run.completed", thread_id: "th_1", run_id: "run_ok_resp", data: {} });
    expect(() => okTurn.assertInvariants()).not.toThrow();

    // 2. Violation: terminal fires while respondRequest is still in flight
    let releaseRespond!: () => void;
    const inflightDriver = new ScriptedInvariantTestDriver();
    inflightDriver.onRespondRequest = () =>
      new Promise<void>((resolve) => {
        releaseRespond = resolve;
      });
    const inflightHarness = AdapterHarness.forDriver(inflightDriver, {
      autoAssertOnTerminal: false,
    });
    const inflightTurn = await inflightHarness.startTurn({
      prompt: "hi",
      runId: "run_inflight_resp",
      threadId: "th_1",
    });
    inflightDriver.emit({ kind: "run.started", thread_id: "th_1", run_id: "run_inflight_resp", data: {} });
    inflightDriver.emit({
      kind: "request.opened",
      thread_id: "th_1",
      run_id: "run_inflight_resp",
      data: { native_request_id: "req_inflight", kind: "approval", payload: {} },
    });
    const pendingRespond = inflightTurn.respondRequest({
      nativeRequestId: "req_inflight",
      status: "approved",
      response: { decision: "accept" },
    });
    inflightDriver.emit({
      kind: "run.completed",
      thread_id: "th_1",
      run_id: "run_inflight_resp",
      data: {},
    });
    releaseRespond();
    await pendingRespond;
    expect(() => inflightTurn.assertInvariants()).toThrow(AdapterHarnessInvariantError);
    expect(() => inflightTurn.assertInvariants()).toThrow(
      /req_inflight.*neither resolved nor expired before terminal settlement/,
    );

    // 3. Violation: respondRequest called after terminal already settled
    const lateDriver = new ScriptedInvariantTestDriver();
    const lateHarness = AdapterHarness.forDriver(lateDriver, { autoAssertOnTerminal: false });
    const lateTurn = await lateHarness.startTurn({ prompt: "hi", runId: "run_late_resp", threadId: "th_1" });
    lateDriver.emit({ kind: "run.started", thread_id: "th_1", run_id: "run_late_resp", data: {} });
    lateDriver.emit({
      kind: "request.opened",
      thread_id: "th_1",
      run_id: "run_late_resp",
      data: { native_request_id: "req_late", kind: "approval", payload: {} },
    });
    lateDriver.emit({ kind: "run.completed", thread_id: "th_1", run_id: "run_late_resp", data: {} });
    await lateTurn.respondRequest({
      nativeRequestId: "req_late",
      status: "approved",
      response: { decision: "accept" },
    });
    expect(() => lateTurn.assertInvariants()).toThrow(AdapterHarnessInvariantError);

    await okHarness.shutdown();
    await inflightHarness.shutdown();
    await lateHarness.shutdown();
  });

  it("rejects responses and expiries recorded before request.opened", async () => {
    // 1. Response recorded before request.opened must not satisfy settlement
    const earlyRespDriver = new ScriptedInvariantTestDriver();
    const earlyRespHarness = AdapterHarness.forDriver(earlyRespDriver, {
      autoAssertOnTerminal: false,
    });
    const earlyRespTurn = await earlyRespHarness.startTurn({
      prompt: "hi",
      runId: "run_early_resp",
      threadId: "th_1",
    });
    earlyRespDriver.emit({ kind: "run.started", thread_id: "th_1", run_id: "run_early_resp", data: {} });
    await earlyRespTurn.respondRequest({
      nativeRequestId: "req_early_resp",
      status: "approved",
      response: { decision: "accept" },
    });
    earlyRespDriver.emit({
      kind: "request.opened",
      thread_id: "th_1",
      run_id: "run_early_resp",
      data: { native_request_id: "req_early_resp", kind: "approval", payload: {} },
    });
    earlyRespDriver.emit({ kind: "run.completed", thread_id: "th_1", run_id: "run_early_resp", data: {} });
    expect(() => earlyRespTurn.assertInvariants()).toThrow(AdapterHarnessInvariantError);
    expect(() => earlyRespTurn.assertInvariants()).toThrow(
      /req_early_resp.*neither resolved nor expired before terminal settlement/,
    );

    // 2. request.expired emitted before request.opened must not satisfy settlement
    const earlyExpDriver = new ScriptedInvariantTestDriver();
    const earlyExpHarness = AdapterHarness.forDriver(earlyExpDriver, {
      autoAssertOnTerminal: false,
    });
    const earlyExpTurn = await earlyExpHarness.startTurn({
      prompt: "hi",
      runId: "run_early_exp",
      threadId: "th_2",
    });
    earlyExpDriver.emit({ kind: "run.started", thread_id: "th_2", run_id: "run_early_exp", data: {} });
    earlyExpDriver.emit({
      kind: "request.expired",
      thread_id: "th_2",
      run_id: "run_early_exp",
      data: { native_request_id: "req_early_exp", reason: "turn_interrupted" },
    });
    earlyExpDriver.emit({
      kind: "request.opened",
      thread_id: "th_2",
      run_id: "run_early_exp",
      data: { native_request_id: "req_early_exp", kind: "approval", payload: {} },
    });
    earlyExpDriver.emit({ kind: "run.completed", thread_id: "th_2", run_id: "run_early_exp", data: {} });
    expect(() => earlyExpTurn.assertInvariants()).toThrow(AdapterHarnessInvariantError);
    expect(() => earlyExpTurn.assertInvariants()).toThrow(
      /req_early_exp.*neither resolved nor expired before terminal settlement/,
    );

    await earlyRespHarness.shutdown();
    await earlyExpHarness.shutdown();
  });

  it("settles sibling approvals on acceptAlways just like acceptForSession while ordinary accept leaves siblings pending", async () => {
    const driver = new ScriptedInvariantTestDriver();
    const harness = AdapterHarness.forDriver(driver, { autoAssertOnTerminal: false });
    const turn = await harness.startTurn({ prompt: "hi", runId: "run_always", threadId: "th_1" });
    driver.emit({ kind: "run.started", thread_id: "th_1", run_id: "run_always", data: {} });
    driver.emit({
      kind: "request.opened",
      thread_id: "th_1",
      run_id: "run_always",
      data: { native_request_id: "req_a", kind: "approval", payload: {} },
    });
    driver.emit({
      kind: "request.opened",
      thread_id: "th_1",
      run_id: "run_always",
      data: { native_request_id: "req_b", kind: "approval", payload: {} },
    });

    await turn.respondRequest({
      nativeRequestId: "req_a",
      status: "approved",
      response: { decision: "acceptAlways" },
    });
    driver.emit({ kind: "run.completed", thread_id: "th_1", run_id: "run_always", data: {} });
    expect(() => turn.assertInvariants()).not.toThrow();

    // Ordinary accept must NOT settle sibling req_d
    const driver2 = new ScriptedInvariantTestDriver();
    const harness2 = AdapterHarness.forDriver(driver2, { autoAssertOnTerminal: false });
    const turn2 = await harness2.startTurn({ prompt: "hi", runId: "run_once", threadId: "th_2" });
    driver2.emit({ kind: "run.started", thread_id: "th_2", run_id: "run_once", data: {} });
    driver2.emit({
      kind: "request.opened",
      thread_id: "th_2",
      run_id: "run_once",
      data: { native_request_id: "req_c", kind: "approval", payload: {} },
    });
    driver2.emit({
      kind: "request.opened",
      thread_id: "th_2",
      run_id: "run_once",
      data: { native_request_id: "req_d", kind: "approval", payload: {} },
    });
    await turn2.respondRequest({
      nativeRequestId: "req_c",
      status: "approved",
      response: { decision: "accept" },
    });
    driver2.emit({ kind: "run.completed", thread_id: "th_2", run_id: "run_once", data: {} });
    expect(() => turn2.assertInvariants()).toThrow(/req_d.*neither resolved nor expired/);

    await harness.shutdown();
    await harness2.shutdown();
  });

  it("honors defaultCwd, coalesces deltas, and redacts scopedRunToken in SessionManager mode", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "bm-harness-sm-"));
    let harness: AdapterHarness | undefined;
    try {
      const workspaceRoot = path.join(tmpDir, "workspace");
      const customDefault = path.join(workspaceRoot, "custom-default");
      const explicitDir = path.join(workspaceRoot, "explicit-dir");
      await fs.mkdir(customDefault, { recursive: true });
      await fs.mkdir(explicitDir, { recursive: true });

      const driver = new ScriptedInvariantTestDriver();
      harness = AdapterHarness.forSessionManager({
        driver,
        workspaceRoot,
        defaultCwd: customDefault,
        deltaFlushMs: 500,
      });

      // 1. Coalescing + defaultCwd when input.cwd is omitted
      const turn1 = await harness.startTurn({
        prompt: "coalesce me",
        runId: "run_sm_1",
        threadId: "th_sm_1",
      });
      expect(driver.lastStartTurn?.cwd).toBe(await fs.realpath(customDefault));

      driver.emit({ kind: "run.started", thread_id: "th_sm_1", run_id: "run_sm_1", data: {} });
      driver.emit({
        kind: "text.delta",
        thread_id: "th_sm_1",
        run_id: "run_sm_1",
        data: { delta: "Hel", native_item_id: "m1" },
      });
      driver.emit({
        kind: "text.delta",
        thread_id: "th_sm_1",
        run_id: "run_sm_1",
        data: { delta: "lo!", native_item_id: "m1" },
      });
      driver.emit({ kind: "run.completed", thread_id: "th_sm_1", run_id: "run_sm_1", data: {} });

      const term1 = await turn1.waitForTerminal();
      expect(term1.kind).toBe("run.completed");
      const coalescedDeltas = turn1.eventsOf("text.delta");
      expect(coalescedDeltas).toHaveLength(1);
      expect(coalescedDeltas[0]?.data.delta).toBe("Hello!");

      // 2. Explicit input.cwd takes precedence over defaultCwd + scopedRunToken redaction preserves surrounding text
      const syntheticToken = "tok-sm-unit-secret-778899";
      driver.onStartTurn = () => {
        throw new Error(`Upstream failed with token ${syntheticToken} while starting turn`);
      };
      const turn2 = await harness.startTurn({
        prompt: "fail with secret",
        runId: "run_sm_2",
        threadId: "th_sm_2",
        cwd: explicitDir,
        scopedRunToken: syntheticToken,
      });
      expect(driver.lastStartTurn?.cwd).toBe(await fs.realpath(explicitDir));
      const term2 = await turn2.waitForTerminal();
      expect(term2.kind).toBe("run.failed");
      const errMsg = String(term2.data.error_message ?? "");
      expect(errMsg).toContain("Upstream failed with token ");
      expect(errMsg).toContain(" while starting turn");
      expect(errMsg).toContain("[REDACTED]");
      expect(errMsg).not.toContain(syntheticToken);

      harness.assertCanonicalInvariants();
    } finally {
      try {
        await harness?.shutdown();
      } finally {
        await fs.rm(tmpDir, { recursive: true, force: true });
      }
    }
  });

  it("clears pending waiters cleanly on shutdown with AdapterHarnessWaitError", async () => {
    const driver = new ScriptedInvariantTestDriver();
    const harness = AdapterHarness.forDriver(driver, { defaultTimeoutMs: 5_000 });
    const waitPromise = harness.waitForEvent((ev) => ev.kind === "run.completed", {
      label: "never-arrives",
    });

    await harness.shutdown();
    await expect(waitPromise).rejects.toThrow(AdapterHarnessWaitError);
  });
});

// ---------------------------------------------------------------------------
// 2. Shared Driver Contract Conformance Suite
// ---------------------------------------------------------------------------

interface ConformanceContext {
  readonly tmpDir: string;
  readonly workspaceRoot: string;
  readonly ledger: ProcessLedger;
}

interface DriverScenarioSetup {
  readonly driver: HarnessDriver;
  readonly model?: string;
  readonly defaultCwd?: string;
  readonly prompt?: string;
  readonly knownSecrets?: ReadonlyArray<string>;
  readonly expectedCoalescedDeltaCount?: number;
  readonly expectedCoalescedChunks?: ReadonlyArray<string>;
  readonly expectedProcessPids?: () => Promise<ReadonlyArray<number>>;
  readonly verify?: (harness: AdapterHarness) => Promise<void> | void;
}

interface SteerScenarioSetup extends DriverScenarioSetup {
  readonly steerMessage: string;
  readonly waitUntilSteerable: (harness: AdapterHarness, runId: string) => Promise<void>;
  readonly waitForSteerEffect: (harness: AdapterHarness, runId: string) => Promise<void>;
  readonly settleAfterSteer?: (
    harness: AdapterHarness,
    runId: string,
    threadId: string,
  ) => Promise<void>;
}

interface RequestRoundTripSetup extends DriverScenarioSetup {
  readonly respondToRequest: (
    requestEvent: RunnerEventPayload,
    harness: AdapterHarness,
  ) => Promise<void>;
  readonly assertCompleted?: (harness: AdapterHarness, runId: string) => Promise<void> | void;
}

interface SessionRecoverySetup {
  readonly driver: HarnessDriver;
  readonly model?: string;
  readonly missingNativeThreadId: string;
  readonly handoff: ContextHandoff;
  readonly prompt: string;
  readonly verifyHandoffDelivered: (
    harness: AdapterHarness,
    runId: string,
  ) => Promise<void> | void;
}

interface TransientErrorSetup {
  readonly driver: HarnessDriver;
  readonly model?: string;
  readonly existingNativeThreadId: string;
  readonly handoff: ContextHandoff;
  readonly prompt: string;
  readonly scopedRunToken: string;
  readonly verifySessionPreserved?: () => Promise<void> | void;
}

interface DriverConformanceSpec {
  readonly name: string;
  readonly driverKind: AgentDriverKind;
  readonly basicTurn: (ctx: ConformanceContext) => Promise<DriverScenarioSetup>;
  readonly interruptWithPendingRequest: (ctx: ConformanceContext) => Promise<DriverScenarioSetup>;
  readonly steerTurn?: (ctx: ConformanceContext) => Promise<SteerScenarioSetup>;
  readonly approvalAndUserInput: (ctx: ConformanceContext) => Promise<RequestRoundTripSetup>;
  readonly sessionLostRecovery: (ctx: ConformanceContext) => Promise<SessionRecoverySetup>;
  readonly transientResumeError: (ctx: ConformanceContext) => Promise<TransientErrorSetup>;
  readonly lifecycleAndShutdown: (ctx: ConformanceContext) => Promise<DriverScenarioSetup>;
}

function defineDriverConformanceSuite(spec: DriverConformanceSpec): void {
  describe(`${spec.name} (${spec.driverKind} driver conformance)`, () => {
    let tmpDir: string;
    let workspaceRoot: string;
    let ledger: ProcessLedger;
    let activeHarness: AdapterHarness | undefined;

    beforeEach(async () => {
      clearKnownSecrets();
      tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), `bm-conformance-${spec.driverKind}-`));
      workspaceRoot = path.join(tmpDir, "workspace");
      await fs.mkdir(workspaceRoot, { recursive: true });
      ledger = await ProcessLedger.create({ stateDir: path.join(tmpDir, "state") });
      activeHarness = undefined;
    });

    afterEach(async () => {
      if (activeHarness) {
        await activeHarness.shutdown();
        activeHarness = undefined;
      }
      clearKnownSecrets();
      await fs.rm(tmpDir, { recursive: true, force: true });
    });

    it("completes a basic turn lifecycle with deltas, nativeThreadId, and canonical invariants", async () => {
      const setup = await spec.basicTurn({ tmpDir, workspaceRoot, ledger });
      expect(setup.driver.driverKind).toBe(spec.driverKind);

      const harness = AdapterHarness.forDriver(setup.driver, {
        defaultCwd: setup.defaultCwd ?? workspaceRoot,
        ...(setup.knownSecrets ? { knownSecrets: setup.knownSecrets } : {}),
      });
      activeHarness = harness;

      const { turn, terminal } = await harness.runTurn({
        prompt: setup.prompt ?? "Hello from driver conformance",
        ...(setup.model ? { model: setup.model } : {}),
        runtimeMode: "full-access",
        interactionMode: "default",
      });

      expect(terminal.kind).toBe("run.completed");
      expect(turn.nativeThreadId()).toBeTruthy();
      expect(turn.assistantText().trim().length).toBeGreaterThan(0);
      expect(turn.eventsOf("run.started")).toHaveLength(1);

      harness.assertCanonicalInvariants();
      if (setup.verify) {
        await setup.verify(harness);
      }
    });

    it("runs cleanly through SessionManager with delta coalescing and secret redaction", async () => {
      const setup = await spec.basicTurn({ tmpDir, workspaceRoot, ledger });
      const scopedToken = `tok-conf-${spec.driverKind}-secret-4242`;
      registerKnownSecret(scopedToken);

      const harness = AdapterHarness.forSessionManager({
        driver: setup.driver,
        workspaceRoot,
        deltaFlushMs: 500,
        knownSecrets: [scopedToken, ...(setup.knownSecrets ?? [])],
      });
      activeHarness = harness;

      const { turn, terminal } = await harness.runTurn({
        prompt: setup.prompt ?? "Hello via SessionManager",
        ...(setup.model ? { model: setup.model } : {}),
        runtimeMode: "full-access",
        interactionMode: "default",
        scopedRunToken: scopedToken,
      });

      expect(terminal.kind).toBe("run.completed");
      expect(turn.nativeThreadId()).toBeTruthy();

      const coalescedDeltas = turn.eventsOf("text.delta");
      expect(coalescedDeltas.length).toBeGreaterThan(0);
      if (setup.expectedCoalescedDeltaCount !== undefined) {
        expect(coalescedDeltas).toHaveLength(setup.expectedCoalescedDeltaCount);
        if (setup.expectedCoalescedChunks) {
          for (let i = 0; i < setup.expectedCoalescedChunks.length; i += 1) {
            expect(String(coalescedDeltas[i]?.data.delta ?? "")).toContain(
              setup.expectedCoalescedChunks[i]!,
            );
          }
        }
      } else if (setup.expectedCoalescedChunks) {
        const combinedText = coalescedDeltas
          .map((ev) => (typeof ev.data.delta === "string" ? ev.data.delta : ""))
          .join("");
        let cursor = 0;
        for (const chunk of setup.expectedCoalescedChunks) {
          const idx = combinedText.indexOf(chunk, cursor);
          expect(idx).toBeGreaterThanOrEqual(0);
          cursor = idx + chunk.length;
        }
      }
      expect(harness.sessionManager!.getHeartbeatState().activeRunIds).toEqual([]);

      // Also drive the synthetic scopedToken through a SessionManager error path and confirm
      // surrounding context is preserved while the token itself is redacted.
      const { terminal: redactedTerminal } = await harness.runTurn({
        prompt: "Trigger MCP config validation with embedded token",
        ...(setup.model ? { model: setup.model } : {}),
        runtimeMode: "full-access",
        interactionMode: "default",
        scopedRunToken: scopedToken,
        mcpUrl: `http://${scopedToken}.example.com/mcp`,
      });
      expect(redactedTerminal.kind).toBe("run.failed");
      const redactedMsg = String(redactedTerminal.data.error_message ?? "");
      expect(redactedMsg).toContain("Refusing plaintext http:// mcp_url for non-loopback host");
      expect(redactedMsg).toContain(".example.com");
      expect(redactedMsg).toContain("[REDACTED]");
      expect(redactedMsg).not.toContain(scopedToken);

      harness.assertCanonicalInvariants();
    });

    it("handles mid-turn interruptTurn with run.interrupted and clean request expiration", async () => {
      const setup = await spec.interruptWithPendingRequest({ tmpDir, workspaceRoot, ledger });
      expect(setup.driver.capabilities.supportsInterrupt).toBe(true);

      const harness = AdapterHarness.forDriver(setup.driver, {
        defaultCwd: setup.defaultCwd ?? workspaceRoot,
        ...(setup.knownSecrets ? { knownSecrets: setup.knownSecrets } : {}),
      });
      activeHarness = harness;

      const turn = await harness.startTurn({
        prompt: setup.prompt ?? "Run interruptible operation",
        ...(setup.model ? { model: setup.model } : {}),
        runtimeMode: "approval-required",
        interactionMode: "default",
      });

      const opened = await turn.waitForRequest();
      const openedId = String(opened.data.native_request_id);
      expect(openedId.length).toBeGreaterThan(0);

      await turn.interrupt("user_cancelled");
      const terminal = await turn.waitForTerminal();

      expect(terminal.kind).toBe("run.interrupted");
      const expired = turn.expiredRequests();
      expect(expired.some((ev) => ev.data.native_request_id === openedId)).toBe(true);
      harness.assertCanonicalInvariants();
      if (setup.verify) {
        await setup.verify(harness);
      }
    });

    it("delivers mid-turn steerTurn when supportsSteer is advertised", async () => {
      if (!spec.steerTurn) {
        const probeSetup = await spec.basicTurn({ tmpDir, workspaceRoot, ledger });
        expect(probeSetup.driver.capabilities.supportsSteer).toBe(false);
        return;
      }

      const setup = await spec.steerTurn({ tmpDir, workspaceRoot, ledger });
      expect(setup.driver.capabilities.supportsSteer).toBe(true);

      const harness = AdapterHarness.forDriver(setup.driver, {
        defaultCwd: setup.defaultCwd ?? workspaceRoot,
        ...(setup.knownSecrets ? { knownSecrets: setup.knownSecrets } : {}),
      });
      activeHarness = harness;

      const turn = await harness.startTurn({
        prompt: setup.prompt ?? "Start steerable task",
        ...(setup.model ? { model: setup.model } : {}),
        runtimeMode: "full-access",
        interactionMode: "default",
      });

      await setup.waitUntilSteerable(harness, turn.runId);
      await turn.steer(setup.steerMessage);
      await setup.waitForSteerEffect(harness, turn.runId);

      if (setup.settleAfterSteer) {
        await setup.settleAfterSteer(harness, turn.runId, turn.threadId);
      }

      const terminal = await turn.waitForTerminal();
      expect(["run.completed", "run.interrupted"]).toContain(terminal.kind);
      harness.assertCanonicalInvariants();
      if (setup.verify) {
        await setup.verify(harness);
      }
    });

    it("completes approval and user-input round-trips matching advertised capabilities", async () => {
      const setup = await spec.approvalAndUserInput({ tmpDir, workspaceRoot, ledger });
      const { supportsApprovals, supportsUserInput } = setup.driver.capabilities;
      expect(supportsApprovals).toBe(true);

      const harness = AdapterHarness.forDriver(setup.driver, {
        defaultCwd: setup.defaultCwd ?? workspaceRoot,
        ...(setup.knownSecrets ? { knownSecrets: setup.knownSecrets } : {}),
      });
      activeHarness = harness;

      const turn = await harness.startTurn({
        prompt: setup.prompt ?? "Perform operation requiring approval",
        ...(setup.model ? { model: setup.model } : {}),
        runtimeMode: "approval-required",
        interactionMode: "default",
      });

      const seenKinds = new Set<string>();
      const terminalPromise = turn.waitForTerminal();

      // Respond deterministically to each pending request until the turn settles
      while (true) {
        const next = await Promise.race([
          terminalPromise.then((ev) => ({ kind: "terminal" as const, ev })),
          turn.waitForRequest().then((ev) => ({ kind: "request" as const, ev })),
        ]);
        if (next.kind === "terminal") {
          expect(next.ev.kind).toBe("run.completed");
          break;
        }
        const reqKind = String(next.ev.data.kind ?? "");
        seenKinds.add(reqKind);
        await setup.respondToRequest(next.ev, harness);
      }

      expect(seenKinds.has("approval")).toBe(true);
      if (supportsUserInput) {
        expect(seenKinds.has("user_input")).toBe(true);
      } else {
        expect(seenKinds.has("user_input")).toBe(false);
      }

      harness.assertCanonicalInvariants();
      if (setup.assertCompleted) {
        await setup.assertCompleted(harness, turn.runId);
      }
    });

    it("recovers from session-lost with ContextHandoff while preserving native session on transient errors", async () => {
      // Part A: Confirmed session-lost -> recovers with fresh nativeThreadId + ContextHandoff
      const recovery = await spec.sessionLostRecovery({ tmpDir, workspaceRoot, ledger });
      expect(recovery.driver.capabilities.supportsResume).toBe(true);

      const recoveryHarness = AdapterHarness.forDriver(recovery.driver, {
        defaultCwd: workspaceRoot,
      });
      activeHarness = recoveryHarness;

      const { turn: recoveredTurn, terminal: recoveredTerminal } = await recoveryHarness.runTurn({
        nativeThreadId: recovery.missingNativeThreadId,
        handoff: recovery.handoff,
        prompt: recovery.prompt,
        ...(recovery.model ? { model: recovery.model } : {}),
        runtimeMode: "full-access",
        interactionMode: "default",
      });

      expect(recoveredTerminal.kind).toBe("run.completed");
      const newNativeThreadId = recoveredTurn.nativeThreadId();
      expect(newNativeThreadId).toBeTruthy();
      expect(newNativeThreadId).not.toBe(recovery.missingNativeThreadId);
      await recovery.verifyHandoffDelivered(recoveryHarness, recoveredTurn.runId);
      recoveryHarness.assertCanonicalInvariants();
      await recoveryHarness.shutdown();
      activeHarness = undefined;

      // Part B: Transient resume error -> MUST fail without wiping native session, redacting secrets
      const transient = await spec.transientResumeError({ tmpDir, workspaceRoot, ledger });
      registerKnownSecret(transient.scopedRunToken);

      const transientHarness = AdapterHarness.forSessionManager({
        driver: transient.driver,
        workspaceRoot,
        deltaFlushMs: 10,
        knownSecrets: [transient.scopedRunToken],
      });
      activeHarness = transientHarness;

      const { terminal: failedTerminal } = await transientHarness.runTurn({
        nativeThreadId: transient.existingNativeThreadId,
        handoff: transient.handoff,
        prompt: transient.prompt,
        ...(transient.model ? { model: transient.model } : {}),
        runtimeMode: "full-access",
        interactionMode: "default",
        scopedRunToken: transient.scopedRunToken,
      });

      expect(failedTerminal.kind).toBe("run.failed");
      transientHarness.assertCanonicalInvariants();
      if (transient.verifySessionPreserved) {
        await transient.verifySessionPreserved();
      }
    });

    it("cleanly unloads threads and shuts down with no leaked active turns or child processes", async () => {
      const setup = await spec.lifecycleAndShutdown({ tmpDir, workspaceRoot, ledger });
      const harness = AdapterHarness.forDriver(setup.driver, {
        defaultCwd: setup.defaultCwd ?? workspaceRoot,
      });
      activeHarness = harness;

      const { turn, terminal } = await harness.runTurn({
        prompt: setup.prompt ?? "Lifecycle cleanup test",
        ...(setup.model ? { model: setup.model } : {}),
        runtimeMode: "full-access",
        interactionMode: "default",
      });

      expect(terminal.kind).toBe("run.completed");
      const nativeThreadId = turn.nativeThreadId();
      expect(nativeThreadId).toBeTruthy();

      const pidsBeforeShutdown = setup.expectedProcessPids
        ? await setup.expectedProcessPids()
        : [];

      await harness.unloadThread({
        threadId: turn.threadId,
        ...(nativeThreadId ? { nativeThreadId } : {}),
      });
      await harness.shutdown();
      // Idempotent second shutdown must not throw
      await harness.shutdown();
      activeHarness = undefined;

      if (setup.driver.hasActiveTurns) {
        expect(setup.driver.hasActiveTurns()).toBe(false);
      }

      for (const pid of pidsBeforeShutdown) {
        expect(isPidAlive(pid)).toBe(false);
      }
      const remainingLedgerEntries = await readLedgerEntries(path.join(tmpDir, "state"));
      expect(remainingLedgerEntries).toEqual([]);

      harness.assertCanonicalInvariants();
      if (setup.verify) {
        await setup.verify(harness);
      }
    });
  });
}

// ---------------------------------------------------------------------------
// 3. Lightweight realistic Claude Agent SDK protocol fake
// ---------------------------------------------------------------------------

interface FakeClaudeSdkOptions {
  readonly mode:
    | "basic"
    | "interrupt_pending_approval"
    | "steer"
    | "approval_and_user_input"
    | "session_lost"
    | "transient_error";
  readonly onRecord?: (record: {
    readonly calls: number;
    readonly resumeIds: ReadonlyArray<string | undefined>;
    readonly prompts: ReadonlyArray<string>;
    readonly closedCount: number;
    readonly approvalResult?: unknown;
    readonly userInputResult?: unknown;
  }) => void;
}

function makeFakeClaudeSdk(opts: FakeClaudeSdkOptions): {
  readonly queryFn: ClaudeQueryFn;
  readonly state: {
    calls: number;
    resumeIds: Array<string | undefined>;
    prompts: string[];
    closedCount: number;
    approvalResult?: unknown;
    userInputResult?: unknown;
  };
} {
  const state = {
    calls: 0,
    resumeIds: [] as Array<string | undefined>,
    prompts: [] as string[],
    closedCount: 0,
    approvalResult: undefined as unknown,
    userInputResult: undefined as unknown,
  };

  const queryFn: ClaudeQueryFn = (params) => {
    state.calls += 1;
    state.resumeIds.push(params.options?.resume);

    const canUseTool = params.options?.canUseTool;
    const abortController = params.options?.abortController;
    const sessionId = `claude_conf_sess_${state.calls}`;
    let interrupted = false;

    async function* stream(): AsyncGenerator<Record<string, unknown>, void> {
      const readFirstPrompt = async (): Promise<{ text: string; uuid?: string }> => {
        if (typeof params.prompt === "string") {
          return { text: params.prompt };
        }
        const iterator = params.prompt[Symbol.asyncIterator]();
        const first = await iterator.next();
        if (first.done || !first.value) {
          return { text: "" };
        }
        const text = String(first.value.message.content ?? "");
        return { text, ...(first.value.uuid ? { uuid: first.value.uuid } : {}) };
      };

      if (opts.mode === "session_lost" && params.options?.resume) {
        throw new Error(`No conversation found with session ID: ${params.options.resume}`);
      }
      if (opts.mode === "transient_error" && params.options?.resume) {
        throw new Error("HTTP 503 service temporarily unavailable");
      }

      yield { type: "system", subtype: "init", session_id: sessionId };

      if (opts.mode === "steer") {
        const uuids: string[] = [];
        const messages: string[] = [];
        if (typeof params.prompt !== "string") {
          for await (const msg of params.prompt) {
            const text = String(msg.message.content ?? "");
            state.prompts.push(text);
            messages.push(text);
            if (msg.uuid) uuids.push(msg.uuid);
            yield {
              type: "stream_event",
              session_id: sessionId,
              event: {
                type: "content_block_delta",
                index: 0,
                delta: {
                  type: "text_delta",
                  text: messages.length === 1 ? `STARTED:${text}|` : `STEERED:${text}`,
                },
              },
            };
            if (messages.length >= 2) {
              break;
            }
          }
        }
        yield {
          type: "result",
          subtype: "success",
          is_error: false,
          session_id: sessionId,
          user_message_uuids: uuids,
          queued_turn_count: 0,
          result: "Steered completion",
        };
        return;
      }

      const first = await readFirstPrompt();
      state.prompts.push(first.text);
      const uuids = first.uuid ? [first.uuid] : [];

      if (opts.mode === "interrupt_pending_approval") {
        const signal = abortController?.signal ?? new AbortController().signal;
        if (canUseTool) {
          await canUseTool(
            "Bash",
            { command: "rm -rf tmp" },
            { signal, toolUseID: "tool_bash_interrupt", requestId: "req_bash_interrupt" },
          );
        }
        if (interrupted || signal.aborted) {
          throw new Error("Turn interrupted by user");
        }
        yield {
          type: "result",
          subtype: "success",
          is_error: false,
          session_id: sessionId,
          user_message_uuids: uuids,
          result: "Unexpectedly completed",
        };
        return;
      }

      if (opts.mode === "approval_and_user_input") {
        const signal = abortController?.signal ?? new AbortController().signal;
        if (canUseTool) {
          state.approvalResult = await canUseTool(
            "Bash",
            { command: "npm test" },
            { signal, toolUseID: "tool_bash_approve", requestId: "req_bash_approve" },
          );
          state.userInputResult = await canUseTool(
            "AskUserQuestion",
            {
              questions: [
                {
                  question: "Target environment?",
                  header: "Env",
                  options: [
                    { label: "staging", description: "Staging" },
                    { label: "prod", description: "Production" },
                  ],
                  multiSelect: false,
                },
              ],
            },
            { signal, toolUseID: "tool_ask_env", requestId: "req_ask_env" },
          );
        }
        yield {
          type: "stream_event",
          session_id: sessionId,
          event: {
            type: "content_block_delta",
            index: 0,
            delta: {
              type: "text_delta",
              text: `APPROVED=${JSON.stringify(state.approvalResult)} INPUT=${JSON.stringify(state.userInputResult)}`,
            },
          },
        };
        yield {
          type: "result",
          subtype: "success",
          is_error: false,
          session_id: sessionId,
          user_message_uuids: uuids,
          result: "Approval and user input completed",
        };
        return;
      }

      // basic or session_lost retry (emit two consecutive text chunks so SessionManager coalescing is exercised)
      yield {
        type: "stream_event",
        session_id: sessionId,
        event: {
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text: "ECHO:" },
        },
      };
      yield {
        type: "stream_event",
        session_id: sessionId,
        event: {
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text: first.text },
        },
      };
      yield {
        type: "result",
        subtype: "success",
        is_error: false,
        session_id: sessionId,
        user_message_uuids: uuids,
        result: `ECHO:${first.text}`,
      };
    }

    const gen = stream();
    const handle = gen as unknown as ClaudeQueryHandle;
    (handle as unknown as Record<string, unknown>).interrupt = async () => {
      interrupted = true;
    };
    (handle as unknown as Record<string, unknown>).close = () => {
      state.closedCount += 1;
    };
    opts.onRecord?.(state);
    return handle;
  };

  return { queryFn, state };
}

// ---------------------------------------------------------------------------
// 4. Wire all 4 drivers into the shared conformance suite
// ---------------------------------------------------------------------------

// --- CodexDriver ---
defineDriverConformanceSuite({
  name: "CodexDriver",
  driverKind: "codex",

  async basicTurn({ workspaceRoot, ledger }) {
    const driver = new CodexDriver({
      binaryPath: process.execPath,
      launchArgsPrefix: [MOCK_CODEX_SCRIPT],
      workspaceRoot,
      processLedger: ledger,
    });
    return {
      driver,
      model: "gpt-5-codex",
      prompt: "[SCENARIO:STREAM_AND_TOOLS]",
      expectedCoalescedDeltaCount: 1,
      expectedCoalescedChunks: ["Hello mode="],
    };
  },

  async interruptWithPendingRequest({ workspaceRoot, ledger }) {
    const driver = new CodexDriver({
      binaryPath: process.execPath,
      launchArgsPrefix: [MOCK_CODEX_SCRIPT],
      workspaceRoot,
      processLedger: ledger,
    });
    return {
      driver,
      model: "gpt-5-codex",
      prompt: "[SCENARIO:APPROVAL_AND_INPUT]",
    };
  },

  async steerTurn({ workspaceRoot, ledger }) {
    const driver = new CodexDriver({
      binaryPath: process.execPath,
      launchArgsPrefix: [MOCK_CODEX_SCRIPT],
      workspaceRoot,
      processLedger: ledger,
    });
    return {
      driver,
      model: "gpt-5-codex",
      prompt: "[SCENARIO:STEER_AND_INTERRUPT]",
      steerMessage: "focus on tests first",
      waitUntilSteerable: async (harness, runId) => {
        await harness.waitForEventOf("run.started", (ev) => ev.run_id === runId);
      },
      waitForSteerEffect: async (harness, runId) => {
        await harness.waitForEventOf(
          "text.delta",
          (ev) => ev.run_id === runId && String(ev.data.delta).includes("STEERED:focus on tests first"),
        );
      },
      settleAfterSteer: async (harness, runId, threadId) => {
        await harness.interruptTurn({ runId, threadId, reason: "steer_verified" });
      },
    };
  },

  async approvalAndUserInput({ workspaceRoot, ledger }) {
    const driver = new CodexDriver({
      binaryPath: process.execPath,
      launchArgsPrefix: [MOCK_CODEX_SCRIPT],
      workspaceRoot,
      processLedger: ledger,
    });
    return {
      driver,
      model: "gpt-5-codex",
      prompt: "[SCENARIO:APPROVAL_AND_INPUT]",
      respondToRequest: async (reqEv, harness) => {
        const nativeRequestId = String(reqEv.data.native_request_id);
        const kind = String(reqEv.data.kind);
        if (kind === "approval") {
          await harness.respondRequest({
            requestId: nativeRequestId,
            runId: reqEv.run_id!,
            threadId: reqEv.thread_id,
            nativeRequestId,
            status: "approved",
            response: { decision: "accept" },
          });
        } else {
          await harness.respondRequest({
            requestId: nativeRequestId,
            runId: reqEv.run_id!,
            threadId: reqEv.thread_id,
            nativeRequestId,
            status: "answered",
            response: { answers: { env: "staging" } },
          });
        }
      },
      assertCompleted: (harness, runId) => {
        const text = harness.assistantText(runId);
        expect(text).toContain("staging");
      },
    };
  },

  async sessionLostRecovery({ workspaceRoot, ledger }) {
    const driver = new CodexDriver({
      binaryPath: process.execPath,
      launchArgsPrefix: [MOCK_CODEX_SCRIPT],
      workspaceRoot,
      processLedger: ledger,
      extraAllowedEnv: ["MOCK_CODEX_NO_INJECT"],
      baseEnv: { ...process.env, MOCK_CODEX_NO_INJECT: "1" },
    });
    return {
      driver,
      model: "gpt-5-codex",
      missingNativeThreadId: "codex_missing_thread_404",
      handoff: {
        reason: "session_lost",
        summary: "User asked to refactor authentication middleware.",
        recent_turns: [{ role: "user", content: "Start refactoring auth" }],
      },
      prompt: "Continue where we left off",
      verifyHandoffDelivered: (harness, runId) => {
        const text = harness.assistantText(runId);
        expect(text).toContain("User asked to refactor authentication middleware.");
        expect(text).toContain("Continue where we left off");
      },
    };
  },

  async transientResumeError({ workspaceRoot, ledger }) {
    const driver = new CodexDriver({
      binaryPath: process.execPath,
      launchArgsPrefix: [MOCK_CODEX_SCRIPT],
      workspaceRoot,
      processLedger: ledger,
    });
    return {
      driver,
      model: "gpt-5-codex",
      existingNativeThreadId: "transient_rate_limit_thread",
      handoff: {
        reason: "session_lost",
        summary: "Must not trigger session wipe on rate limit",
        recent_turns: [],
      },
      prompt: "Continue after transient error",
      scopedRunToken: "bmrt_codex_transient_secret_1234",
    };
  },

  async lifecycleAndShutdown({ workspaceRoot, ledger }) {
    const driver = new CodexDriver({
      binaryPath: process.execPath,
      launchArgsPrefix: [MOCK_CODEX_SCRIPT],
      workspaceRoot,
      processLedger: ledger,
    });
    return {
      driver,
      model: "gpt-5-codex",
      prompt: "Quick cleanup turn",
    };
  },
});

// --- ClaudeDriver ---
defineDriverConformanceSuite({
  name: "ClaudeDriver",
  driverKind: "claude",

  async basicTurn({ tmpDir, workspaceRoot }) {
    const fake = makeFakeClaudeSdk({ mode: "basic" });
    const driver = new ClaudeDriver({
      workspaceRoot,
      claudeConfigDir: path.join(tmpDir, "claude-cfg"),
      probeCliVersionFn: async () => "2.1.10-mock",
      queryFn: fake.queryFn,
    });
    return {
      driver,
      model: "sonnet",
      prompt: "Hello Claude conformance",
      expectedCoalescedDeltaCount: 1,
      expectedCoalescedChunks: ["ECHO:Hello Claude conformance"],
    };
  },

  async interruptWithPendingRequest({ tmpDir, workspaceRoot }) {
    const fake = makeFakeClaudeSdk({ mode: "interrupt_pending_approval" });
    const driver = new ClaudeDriver({
      workspaceRoot,
      claudeConfigDir: path.join(tmpDir, "claude-cfg"),
      probeCliVersionFn: async () => "2.1.10-mock",
      queryFn: fake.queryFn,
    });
    return {
      driver,
      model: "sonnet",
      prompt: "Run command that needs approval",
    };
  },

  async steerTurn({ tmpDir, workspaceRoot }) {
    const fake = makeFakeClaudeSdk({ mode: "steer" });
    const driver = new ClaudeDriver({
      workspaceRoot,
      claudeConfigDir: path.join(tmpDir, "claude-cfg"),
      probeCliVersionFn: async () => "2.1.10-mock",
      queryFn: fake.queryFn,
    });
    return {
      driver,
      model: "sonnet",
      prompt: "Initial prompt",
      steerMessage: "also verify edge cases",
      waitUntilSteerable: async (harness, runId) => {
        await harness.waitForEventOf(
          "text.delta",
          (ev) => ev.run_id === runId && String(ev.data.delta).includes("STARTED:"),
        );
      },
      waitForSteerEffect: async (harness, runId) => {
        await harness.waitForEventOf(
          "text.delta",
          (ev) => ev.run_id === runId && String(ev.data.delta).includes("STEERED:also verify edge cases"),
        );
      },
    };
  },

  async approvalAndUserInput({ tmpDir, workspaceRoot }) {
    const fake = makeFakeClaudeSdk({ mode: "approval_and_user_input" });
    const driver = new ClaudeDriver({
      workspaceRoot,
      claudeConfigDir: path.join(tmpDir, "claude-cfg"),
      probeCliVersionFn: async () => "2.1.10-mock",
      queryFn: fake.queryFn,
    });
    return {
      driver,
      model: "sonnet",
      prompt: "Run tests and ask env",
      respondToRequest: async (reqEv, harness) => {
        const nativeRequestId = String(reqEv.data.native_request_id);
        const kind = String(reqEv.data.kind);
        if (kind === "approval") {
          await harness.respondRequest({
            requestId: nativeRequestId,
            runId: reqEv.run_id!,
            threadId: reqEv.thread_id,
            nativeRequestId,
            status: "approved",
            response: { decision: "accept" },
          });
        } else {
          await harness.respondRequest({
            requestId: nativeRequestId,
            runId: reqEv.run_id!,
            threadId: reqEv.thread_id,
            nativeRequestId,
            status: "answered",
            response: { answers: { "Target environment?": "staging" } },
          });
        }
      },
      assertCompleted: (harness, runId) => {
        const text = harness.assistantText(runId);
        expect(text).toContain("allow");
        expect(text).toContain("staging");
      },
    };
  },

  async sessionLostRecovery({ tmpDir, workspaceRoot }) {
    const fake = makeFakeClaudeSdk({ mode: "session_lost" });
    const driver = new ClaudeDriver({
      workspaceRoot,
      claudeConfigDir: path.join(tmpDir, "claude-cfg"),
      probeCliVersionFn: async () => "2.1.10-mock",
      queryFn: fake.queryFn,
    });
    return {
      driver,
      model: "sonnet",
      missingNativeThreadId: "claude_lost_sess_404",
      handoff: {
        reason: "session_lost",
        summary: "Earlier turn drafted the migration plan.",
        recent_turns: [{ role: "assistant", content: "Drafted migration plan." }],
      },
      prompt: "Apply the migration plan",
      verifyHandoffDelivered: (harness, runId) => {
        expect(fake.state.calls).toBe(2);
        const text = harness.assistantText(runId);
        expect(text).toContain("Earlier turn drafted the migration plan.");
        expect(text).toContain("Apply the migration plan");
      },
    };
  },

  async transientResumeError({ tmpDir, workspaceRoot }) {
    const fake = makeFakeClaudeSdk({ mode: "transient_error" });
    const driver = new ClaudeDriver({
      workspaceRoot,
      claudeConfigDir: path.join(tmpDir, "claude-cfg"),
      probeCliVersionFn: async () => "2.1.10-mock",
      queryFn: fake.queryFn,
    });
    return {
      driver,
      model: "sonnet",
      existingNativeThreadId: "claude_live_sess_503",
      handoff: {
        reason: "session_lost",
        summary: "Must not wipe session on transient 503",
        recent_turns: [],
      },
      prompt: "Retry later",
      scopedRunToken: "bmrt_claude_transient_secret_5678",
      verifySessionPreserved: () => {
        expect(fake.state.calls).toBe(1);
        expect(fake.state.resumeIds).toEqual(["claude_live_sess_503"]);
      },
    };
  },

  async lifecycleAndShutdown({ tmpDir, workspaceRoot }) {
    const fake = makeFakeClaudeSdk({ mode: "basic" });
    const driver = new ClaudeDriver({
      workspaceRoot,
      claudeConfigDir: path.join(tmpDir, "claude-cfg"),
      probeCliVersionFn: async () => "2.1.10-mock",
      queryFn: fake.queryFn,
    });
    return {
      driver,
      model: "sonnet",
      prompt: "Lifecycle check",
      verify: () => {
        expect(fake.state.closedCount).toBeGreaterThanOrEqual(1);
      },
    };
  },
});

// --- OpenCodeDriver ---
defineDriverConformanceSuite({
  name: "OpenCodeDriver",
  driverKind: "opencode",

  async basicTurn({ workspaceRoot, ledger }) {
    const driver = new OpenCodeDriver({
      binaryPath: process.execPath,
      launchArgsPrefix: [MOCK_OPENCODE_SCRIPT],
      workspaceRoot,
      processLedger: ledger,
    });
    return {
      driver,
      model: "openai/gpt-5",
      prompt: "[SCENARIO:STREAM_DELTA_AND_SNAPSHOT]",
      expectedCoalescedChunks: ["Hello world!"],
    };
  },

  async interruptWithPendingRequest({ workspaceRoot, ledger }) {
    const driver = new OpenCodeDriver({
      binaryPath: process.execPath,
      launchArgsPrefix: [MOCK_OPENCODE_SCRIPT],
      workspaceRoot,
      processLedger: ledger,
    });
    return {
      driver,
      model: "openai/gpt-5",
      prompt: "[SCENARIO:WAIT_FOR_SHUTDOWN]",
    };
  },

  async steerTurn({ workspaceRoot, ledger }) {
    const driver = new OpenCodeDriver({
      binaryPath: process.execPath,
      launchArgsPrefix: [MOCK_OPENCODE_SCRIPT],
      workspaceRoot,
      processLedger: ledger,
    });
    return {
      driver,
      model: "openai/gpt-5",
      prompt: "[SCENARIO:STEER_AND_ABORT]",
      steerMessage: "switch to concise output",
      waitUntilSteerable: async (harness, runId) => {
        await harness.waitForEventOf(
          "text.delta",
          (ev) => ev.run_id === runId && String(ev.data.delta).includes("STARTED"),
        );
      },
      waitForSteerEffect: async (harness, runId) => {
        await harness.waitForEventOf(
          "text.delta",
          (ev) =>
            ev.run_id === runId &&
            String(ev.data.delta).includes("STEERED:switch to concise output"),
        );
      },
      settleAfterSteer: async (harness, runId, threadId) => {
        await harness.interruptTurn({ runId, threadId, reason: "steer_verified" });
      },
    };
  },

  async approvalAndUserInput({ workspaceRoot, ledger }) {
    const driver = new OpenCodeDriver({
      binaryPath: process.execPath,
      launchArgsPrefix: [MOCK_OPENCODE_SCRIPT],
      workspaceRoot,
      processLedger: ledger,
    });
    return {
      driver,
      model: "openai/gpt-5",
      prompt: "[SCENARIO:PERMISSION_V2_AND_QUESTION]",
      respondToRequest: async (reqEv, harness) => {
        const nativeRequestId = String(reqEv.data.native_request_id);
        const kind = String(reqEv.data.kind);
        if (kind === "approval") {
          await harness.respondRequest({
            requestId: nativeRequestId,
            runId: reqEv.run_id!,
            threadId: reqEv.thread_id,
            nativeRequestId,
            status: "approved",
            response: { decision: "accept" },
          });
        } else {
          await harness.respondRequest({
            requestId: nativeRequestId,
            runId: reqEv.run_id!,
            threadId: reqEv.thread_id,
            nativeRequestId,
            status: "answered",
            response: { answers: { Target: ["linux"] } },
          });
        }
      },
      assertCompleted: (harness, runId) => {
        const text = harness.assistantText(runId);
        expect(text).toContain("PERM=");
        expect(text).toContain("linux");
      },
    };
  },

  async sessionLostRecovery({ workspaceRoot, ledger }) {
    const driver = new OpenCodeDriver({
      binaryPath: process.execPath,
      launchArgsPrefix: [MOCK_OPENCODE_SCRIPT],
      workspaceRoot,
      processLedger: ledger,
    });
    return {
      driver,
      model: "openai/gpt-5",
      missingNativeThreadId: "missing_oc_sess_404",
      handoff: {
        reason: "session_lost",
        summary: "Previous session investigated flaky CI build.",
        recent_turns: [{ role: "user", content: "Check CI logs" }],
      },
      prompt: "Summarize root cause",
      verifyHandoffDelivered: (harness, runId) => {
        const started = harness.eventsOf("run.started", runId)[0];
        expect(started?.data.session_lost).toBe(true);
        const text = harness.assistantText(runId);
        expect(text).toContain("Previous session investigated flaky CI build.");
        expect(text).toContain("Summarize root cause");
      },
    };
  },

  async transientResumeError({ workspaceRoot, ledger }) {
    const driver = new OpenCodeDriver({
      binaryPath: process.execPath,
      launchArgsPrefix: [MOCK_OPENCODE_SCRIPT],
      workspaceRoot,
      processLedger: ledger,
    });
    return {
      driver,
      model: "openai/gpt-5",
      existingNativeThreadId: "transient_500_sess",
      handoff: {
        reason: "session_lost",
        summary: "Must not wipe OpenCode session on HTTP 500",
        recent_turns: [],
      },
      prompt: "Continue after 500",
      scopedRunToken: "bmrt_opencode_transient_secret_9012",
    };
  },

  async lifecycleAndShutdown({ tmpDir, workspaceRoot, ledger }) {
    const pidLogPath = path.join(tmpDir, "opencode-conformance-pids.log");
    const driver = new OpenCodeDriver({
      binaryPath: process.execPath,
      launchArgsPrefix: [MOCK_OPENCODE_SCRIPT],
      workspaceRoot,
      processLedger: ledger,
      extraAllowedEnv: ["MOCK_OPENCODE_PID_LOG"],
      baseEnv: { ...process.env, MOCK_OPENCODE_PID_LOG: pidLogPath },
    });
    return {
      driver,
      model: "openai/gpt-5",
      prompt: "Quick cleanup turn",
      expectedProcessPids: async () => {
        const raw = await fs.readFile(pidLogPath, "utf8");
        return raw
          .trim()
          .split(/\r?\n/)
          .filter(Boolean)
          .map(Number);
      },
    };
  },
});

// --- AntigravityDriver ---
function createConformanceAntigravityDriver(params: {
  readonly tmpDir: string;
  readonly workspaceRoot: string;
  readonly ledger: ProcessLedger;
  readonly extraEnv?: Record<string, string>;
}): AntigravityDriver {
  const extra = params.extraEnv ?? {};
  return new AntigravityDriver({
    binaryPath: FAKE_AGY_SCRIPT,
    stateDir: path.join(params.tmpDir, "agy-state"),
    workspaceRoot: params.workspaceRoot,
    processLedger: params.ledger,
    baseEnv: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      FAKE_AGY_INIT: path.join(AGY_FIXTURES_DIR, "initialize.json"),
      ...extra,
    },
    extraAllowedEnv: ["FAKE_AGY_INIT", ...Object.keys(extra)],
  });
}

defineDriverConformanceSuite({
  name: "AntigravityDriver",
  driverKind: "antigravity",

  async basicTurn({ tmpDir, workspaceRoot, ledger }) {
    const sessionNewOk = await writeJsonFixture(tmpDir, "agy-basic-session-new.json", [
      { dir: "out", msg: { jsonrpc: "2.0", id: 2, method: "session/new", params: {} } },
      {
        dir: "in",
        msg: {
          jsonrpc: "2.0",
          id: 2,
          result: { sessionId: "b614edf8-02e3-4c28-93d1-0cc2a4db6d5b" },
        },
      },
    ]);
    const driver = createConformanceAntigravityDriver({
      tmpDir,
      workspaceRoot,
      ledger,
      extraEnv: {
        FAKE_AGY_RESPONSES: sessionNewOk,
        FAKE_AGY_SCRIPT: path.join(AGY_FIXTURES_DIR, "prompt-turn.jsonl"),
      },
    });
    return {
      driver,
      prompt: "create hello.txt with hi",
      expectedCoalescedDeltaCount: 2,
      expectedCoalescedChunks: [
        "I'll create hello.txt now.",
        "Created hello.txt and appended a second line.",
      ],
    };
  },

  async interruptWithPendingRequest({ tmpDir, workspaceRoot, ledger }) {
    const sessionNewOk = await writeJsonFixture(tmpDir, "agy-int-session-new.json", [
      { dir: "out", msg: { jsonrpc: "2.0", id: 2, method: "session/new", params: {} } },
      { dir: "in", msg: { jsonrpc: "2.0", id: 2, result: { sessionId: "agy-int-sess-1" } } },
    ]);
    const interruptScript = await writeJsonlFixture(tmpDir, "agy-int-script.jsonl", [
      {
        dir: "out",
        msg: { jsonrpc: "2.0", id: 10, method: "session/prompt", params: {} },
      },
      {
        dir: "in",
        msg: {
          jsonrpc: "2.0",
          id: "perm-int-1",
          method: "session/request_permission",
          params: {
            sessionId: "agy-int-sess-1",
            toolCall: {
              toolCallId: "call_exec_int",
              title: "Run command",
              kind: "execute",
              status: "pending",
              rawInput: { CommandLine: "sleep 60" },
            },
            options: [
              { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
              { optionId: "reject_once", name: "Deny", kind: "reject_once" },
            ],
          },
        },
      },
      {
        dir: "out",
        msg: { jsonrpc: "2.0", method: "session/cancel", params: { sessionId: "agy-int-sess-1" } },
      },
      {
        dir: "in",
        msg: { jsonrpc: "2.0", id: 10, result: { stopReason: "cancelled" } },
      },
    ]);
    const driver = createConformanceAntigravityDriver({
      tmpDir,
      workspaceRoot,
      ledger,
      extraEnv: {
        FAKE_AGY_RESPONSES: sessionNewOk,
        FAKE_AGY_SCRIPT: interruptScript,
      },
    });
    return {
      driver,
      prompt: "run long command",
    };
  },

  async steerTurn({ tmpDir, workspaceRoot, ledger }) {
    const logPath = path.join(tmpDir, "agy-steer-log.jsonl");
    const sessionNewOk = await writeJsonFixture(tmpDir, "agy-steer-session-new.json", [
      { dir: "out", msg: { jsonrpc: "2.0", id: 2, method: "session/new", params: {} } },
      { dir: "in", msg: { jsonrpc: "2.0", id: 2, result: { sessionId: "agy-steer-sess-1" } } },
    ]);
    const steerScript = await writeJsonlFixture(tmpDir, "agy-steer-script.jsonl", [
      { dir: "out", msg: { jsonrpc: "2.0", id: 10, method: "session/prompt", params: {} } },
      {
        dir: "in",
        msg: {
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: "agy-steer-sess-1",
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "Part 1 " },
            },
          },
        },
      },
      { dir: "out", msg: { jsonrpc: "2.0", id: 11, method: "session/prompt", params: {} } },
      { dir: "in", msg: { jsonrpc: "2.0", id: 10, result: { stopReason: "cancelled" } } },
      {
        dir: "in",
        msg: {
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: "agy-steer-sess-1",
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "STEERED:Part 2" },
            },
          },
        },
      },
      { dir: "in", msg: { jsonrpc: "2.0", id: 11, result: { stopReason: "end_turn" } } },
    ]);
    const driver = createConformanceAntigravityDriver({
      tmpDir,
      workspaceRoot,
      ledger,
      extraEnv: {
        FAKE_AGY_RESPONSES: sessionNewOk,
        FAKE_AGY_SCRIPT: steerScript,
        FAKE_AGY_LOG: logPath,
      },
    });
    return {
      driver,
      prompt: "Initial antigravity task",
      steerMessage: "pivot to Part 2",
      waitUntilSteerable: async (harness, runId) => {
        await harness.waitForEventOf(
          "text.delta",
          (ev) => ev.run_id === runId && String(ev.data.delta).includes("Part 1"),
        );
      },
      waitForSteerEffect: async (harness, runId) => {
        await harness.waitForEventOf(
          "text.delta",
          (ev) => ev.run_id === runId && String(ev.data.delta).includes("STEERED:Part 2"),
        );
      },
      verify: async () => {
        const msgs = await readJsonlLog(logPath);
        const prompts = msgs.filter((m) => m.method === "session/prompt");
        expect(prompts).toHaveLength(2);
        expect(JSON.stringify(prompts[1]?.params)).toContain("pivot to Part 2");
      },
    };
  },

  async approvalAndUserInput({ tmpDir, workspaceRoot, ledger }) {
    const sessionNewOk = await writeJsonFixture(tmpDir, "agy-perm-session-new.json", [
      { dir: "out", msg: { jsonrpc: "2.0", id: 2, method: "session/new", params: {} } },
      {
        dir: "in",
        msg: {
          jsonrpc: "2.0",
          id: 2,
          result: { sessionId: "b614edf8-02e3-4c28-93d1-0cc2a4db6d5b" },
        },
      },
    ]);
    const driver = createConformanceAntigravityDriver({
      tmpDir,
      workspaceRoot,
      ledger,
      extraEnv: {
        FAKE_AGY_RESPONSES: sessionNewOk,
        FAKE_AGY_SCRIPT: path.join(AGY_FIXTURES_DIR, "permission.jsonl"),
      },
    });
    return {
      driver,
      prompt: "create hello.txt with hi",
      respondToRequest: async (reqEv, harness) => {
        const nativeRequestId = String(reqEv.data.native_request_id);
        await harness.respondRequest({
          requestId: nativeRequestId,
          runId: reqEv.run_id!,
          threadId: reqEv.thread_id,
          nativeRequestId,
          status: "approved",
          response: { decision: "accept" },
        });
      },
      assertCompleted: (harness, runId) => {
        expect(harness.assistantText(runId)).toContain("hello.txt");
      },
    };
  },

  async sessionLostRecovery({ tmpDir, workspaceRoot, ledger }) {
    const logPath = path.join(tmpDir, "agy-recovery-log.jsonl");
    const responses = await writeJsonFixture(tmpDir, "agy-recovery-responses.json", [
      { dir: "out", msg: { jsonrpc: "2.0", id: 2, method: "session/load", params: {} } },
      {
        dir: "in",
        msg: {
          jsonrpc: "2.0",
          id: 2,
          error: { code: -32002, message: "Session not found" },
        },
      },
      { dir: "out", msg: { jsonrpc: "2.0", id: 3, method: "session/new", params: {} } },
      {
        dir: "in",
        msg: {
          jsonrpc: "2.0",
          id: 3,
          result: { sessionId: "agy-fresh-recovered-sess" },
        },
      },
    ]);
    const script = await writeJsonlFixture(tmpDir, "agy-recovery-script.jsonl", [
      { dir: "out", msg: { jsonrpc: "2.0", id: 10, method: "session/prompt", params: {} } },
      {
        dir: "in",
        msg: {
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: "agy-fresh-recovered-sess",
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "Recovered cleanly" },
            },
          },
        },
      },
      { dir: "in", msg: { jsonrpc: "2.0", id: 10, result: { stopReason: "end_turn" } } },
    ]);
    const driver = createConformanceAntigravityDriver({
      tmpDir,
      workspaceRoot,
      ledger,
      extraEnv: {
        FAKE_AGY_RESPONSES: responses,
        FAKE_AGY_SCRIPT: script,
        FAKE_AGY_LOG: logPath,
      },
    });
    return {
      driver,
      missingNativeThreadId: "agy-lost-sess-404",
      handoff: {
        reason: "session_lost",
        summary: "Earlier turn inspected deployment manifests.",
        recent_turns: [{ role: "user", content: "Inspect deploy.yaml" }],
      },
      prompt: "Finish manifest audit",
      verifyHandoffDelivered: async (harness, runId) => {
        const started = harness.eventsOf("run.started", runId)[0];
        expect(started?.data.session_lost).toBe(true);
        const msgs = await readJsonlLog(logPath);
        const promptReq = msgs.find((m) => m.method === "session/prompt");
        expect(JSON.stringify(promptReq?.params)).toContain(
          "Earlier turn inspected deployment manifests.",
        );
        expect(JSON.stringify(promptReq?.params)).toContain("Finish manifest audit");
      },
    };
  },

  async transientResumeError({ tmpDir, workspaceRoot, ledger }) {
    const logPath = path.join(tmpDir, "agy-transient-log.jsonl");
    const responses = await writeJsonFixture(tmpDir, "agy-transient-responses.json", [
      { dir: "out", msg: { jsonrpc: "2.0", id: 2, method: "session/load", params: {} } },
      {
        dir: "in",
        msg: {
          jsonrpc: "2.0",
          id: 2,
          error: { code: -32000, message: "Rate limit exceeded; try again later" },
        },
      },
      { dir: "out", msg: { jsonrpc: "2.0", id: 3, method: "session/new", params: {} } },
      {
        dir: "in",
        msg: {
          jsonrpc: "2.0",
          id: 3,
          result: { sessionId: "should-never-be-created" },
        },
      },
    ]);
    const driver = createConformanceAntigravityDriver({
      tmpDir,
      workspaceRoot,
      ledger,
      extraEnv: {
        FAKE_AGY_RESPONSES: responses,
        FAKE_AGY_LOG: logPath,
      },
    });
    return {
      driver,
      existingNativeThreadId: "agy-existing-sess-1",
      handoff: {
        reason: "session_lost",
        summary: "Must not trigger session/new on transient error",
        recent_turns: [],
      },
      prompt: "Continue after rate limit",
      scopedRunToken: "bmrt_agy_transient_secret_3456",
      verifySessionPreserved: async () => {
        const msgs = await readJsonlLog(logPath);
        expect(msgs.some((m) => m.method === "session/load")).toBe(true);
        expect(msgs.some((m) => m.method === "session/new")).toBe(false);
      },
    };
  },

  async lifecycleAndShutdown({ tmpDir, workspaceRoot, ledger }) {
    const sessionNewOk = await writeJsonFixture(tmpDir, "agy-life-session-new.json", [
      { dir: "out", msg: { jsonrpc: "2.0", id: 2, method: "session/new", params: {} } },
      {
        dir: "in",
        msg: {
          jsonrpc: "2.0",
          id: 2,
          result: { sessionId: "b614edf8-02e3-4c28-93d1-0cc2a4db6d5b" },
        },
      },
    ]);
    const driver = createConformanceAntigravityDriver({
      tmpDir,
      workspaceRoot,
      ledger,
      extraEnv: {
        FAKE_AGY_RESPONSES: sessionNewOk,
        FAKE_AGY_SCRIPT: path.join(AGY_FIXTURES_DIR, "prompt-turn.jsonl"),
      },
    });
    return {
      driver,
      prompt: "create hello.txt with hi",
      expectedCoalescedDeltaCount: 2,
      expectedCoalescedChunks: [
        "I'll create hello.txt now.",
        "Created hello.txt and appended a second line.",
      ],
    };
  },
});
