import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  SteerNotDeliveredError,
  type DriverCapabilities,
  type DriverEventListener,
  type GenerateTitleParams,
  type HarnessDriver,
  type InterruptTurnParams,
  type ProviderSnapshot,
  type RespondRequestParams,
  type StartTurnParams,
  type SteerTurnParams,
  type UnloadThreadParams,
} from "../src/core/driver.js";
import { ProviderInstallationGate } from "../src/core/installationGate.js";
import { SessionManager } from "../src/core/sessionManager.js";
import type { AgentDriverKind, RunnerEventPayload, ServerFrame } from "../src/protocol/types.js";

class FakeDriver implements HarnessDriver {
  readonly driverKind: AgentDriverKind;
  capabilities: DriverCapabilities = {
    supportsMultipleProviderThreadsPerSession: true,
    supportsSteer: true,
    supportsInterrupt: true,
    supportsPlanMode: true,
    supportsApprovals: true,
    supportsUserInput: true,
    supportsReasoning: true,
    supportsResume: true,
    supportsAttachments: false,
    runtimeModes: ["approval-required", "auto-accept-edits", "auto", "full-access"],
    interactionModes: ["default", "plan"],
  };

  private listener: DriverEventListener | undefined;
  public ensureSessionCalls = 0;
  public probeCalls = 0;
  public shutdownCalls = 0;
  public releaseIdleSessionCalls = 0;
  public bgWorkResult = false;
  public lastStartTurn: StartTurnParams | undefined;
  public steered: SteerTurnParams[] = [];
  public interrupted: InterruptTurnParams[] = [];
  public responded: RespondRequestParams[] = [];
  public unloaded: UnloadThreadParams[] = [];
  public orderLog: string[] = [];

  constructor(kind: AgentDriverKind = "codex") {
    this.driverKind = kind;
  }

  setEventListener(listener: DriverEventListener): void {
    this.listener = listener;
  }

  emit(event: RunnerEventPayload): void {
    this.listener?.(event);
  }

  async probe(): Promise<ProviderSnapshot> {
    this.probeCalls++;
    return {
      driverKind: this.driverKind,
      instanceKey: "default",
      displayName: this.driverKind === "codex" ? "Codex" : "Claude",
      enabled: true,
      status: "ready",
      version: "1.0.0",
      authStatus: "authenticated",
      capabilities: this.capabilities,
      models: [{ id: "test-model", display_name: "Test Model", is_default: true }],
      updatedAt: 1733270000000,
    };
  }

  async ensureSession(): Promise<void> {
    this.ensureSessionCalls++;
    this.orderLog.push("ensureSession");
  }

  async startTurn(params: StartTurnParams) {
    this.lastStartTurn = params;
    this.orderLog.push(`startTurn:${params.runId}`);
    return { nativeThreadId: params.nativeThreadId ?? `nth_${params.threadId}`, nativeTurnId: `nturn_${params.runId}` };
  }

  async steerTurn(params: SteerTurnParams): Promise<void> {
    this.steered.push(params);
  }

  async interruptTurn(params: InterruptTurnParams): Promise<void> {
    this.interrupted.push(params);
  }

  async respondRequest(params: RespondRequestParams): Promise<void> {
    this.responded.push(params);
  }

  async unloadThread(params: UnloadThreadParams): Promise<void> {
    this.unloaded.push(params);
    this.orderLog.push(`unloadThread:${params.threadId}`);
  }

  async hasPendingBackgroundWork(): Promise<boolean> {
    return this.bgWorkResult;
  }

  async releaseIdleSession(): Promise<boolean> {
    this.releaseIdleSessionCalls++;
    this.orderLog.push("releaseIdleSession");
    return !this.bgWorkResult;
  }

  async generateTitle(params: GenerateTitleParams): Promise<string> {
    return `Title: ${params.promptExcerpt.slice(0, 20)}`;
  }

  async shutdown(): Promise<void> {
    this.shutdownCalls++;
  }
}

describe("SessionManager", () => {
  let tmpWorkspace: string;

  beforeEach(async () => {
    tmpWorkspace = await fs.mkdtemp(path.join(os.tmpdir(), "bm-sm-test-"));
  });

  afterEach(async () => {
    await fs.rm(tmpWorkspace, { recursive: true, force: true });
  });

  it("lazily opens session, resolves workspace cwd, coalesces deltas and flushes before barrier events", async () => {
    const driver = new FakeDriver("codex");
    const runEvents: RunnerEventPayload[] = [];
    const runlessEvents: RunnerEventPayload[] = [];

    const sm = new SessionManager({
      environmentId: "env_1",
      workspaceRoot: tmpWorkspace,
      deltaFlushMs: 500,
      drivers: [driver],
      sink: {
        sendRunEvent: (ev) => runEvents.push(ev),
        sendRunlessEvent: (ev) => runlessEvents.push(ev),
      },
    });

    await sm.handleServerFrame({
      id: "f1",
      type: "server.start_turn",
      ts: Date.now(),
      payload: {
        run_id: "run_1",
        thread_id: "th_1",
        driver_kind: "codex",
        model: "gpt-5-codex",
        runtime_mode: "auto-accept-edits",
        interaction_mode: "default",
        prompt: "Hello",
      },
    });

    expect(driver.ensureSessionCalls).toBe(1);
    expect(driver.lastStartTurn?.cwd).toBe(
      path.join(await fs.realpath(tmpWorkspace), "threads", "th_1"),
    );
    expect(sm.getHeartbeatState()).toEqual({
      activeRunIds: ["run_1"],
      loadedThreadIds: ["th_1"],
    });

    // Emit two text deltas then an item.upsert barrier before the 500ms flush timer fires
    driver.emit({
      kind: "text.delta",
      thread_id: "th_1",
      run_id: "run_1",
      data: { delta: "Hel", native_item_id: "m1" },
    });
    driver.emit({
      kind: "text.delta",
      thread_id: "th_1",
      run_id: "run_1",
      data: { delta: "lo", native_item_id: "m1" },
    });
    expect(runEvents).toHaveLength(0);

    driver.emit({
      kind: "item.upsert",
      thread_id: "th_1",
      run_id: "run_1",
      data: { native_item_id: "cmd_1", kind: "command", status: "running" },
    });

    expect(runEvents.map((e) => e.kind)).toEqual(["text.delta", "item.upsert"]);
    expect(runEvents[0]?.data.delta).toBe("Hello");

    // Emit terminal run.completed -> removes run from activeRunIds
    driver.emit({
      kind: "run.completed",
      thread_id: "th_1",
      run_id: "run_1",
      data: {},
    });
    expect(sm.getHeartbeatState().activeRunIds).toEqual([]);

    await sm.shutdown();
    expect(driver.shutdownCalls).toBe(1);
  });

  it("emits run.failed when requested cwd escapes workspaceRoot without calling driver", async () => {
    const driver = new FakeDriver("codex");
    const runEvents: RunnerEventPayload[] = [];
    const sm = new SessionManager({
      environmentId: "env_1",
      workspaceRoot: tmpWorkspace,
      deltaFlushMs: 60,
      drivers: [driver],
      sink: {
        sendRunEvent: (ev) => runEvents.push(ev),
        sendRunlessEvent: () => {},
      },
    });

    await sm.handleServerFrame({
      id: "f2",
      type: "server.start_turn",
      ts: Date.now(),
      payload: {
        run_id: "run_bad",
        thread_id: "th_1",
        driver_kind: "codex",
        runtime_mode: "auto",
        interaction_mode: "default",
        cwd: "../../etc",
        prompt: "hi",
      },
    });

    expect(driver.lastStartTurn).toBeUndefined();
    expect(runEvents).toHaveLength(1);
    expect(runEvents[0]?.kind).toBe("run.failed");
    expect(runEvents[0]?.data.error_code).toBe("invalid_workspace_cwd");

    await sm.shutdown();
  });

  it("routes steer, interrupt, respond_request, unload_thread, generate_title, and probe_providers (full inventory)", async () => {
    const codex = new FakeDriver("codex");
    const claude = new FakeDriver("claude");
    const runlessEvents: RunnerEventPayload[] = [];

    const sm = new SessionManager({
      environmentId: "env_1",
      workspaceRoot: tmpWorkspace,
      deltaFlushMs: 60,
      drivers: [codex, claude],
      sink: {
        sendRunEvent: () => {},
        sendRunlessEvent: (ev) => runlessEvents.push(ev),
      },
    });

    // Initial full probe
    const initialProviders = await sm.probeProviders();
    expect(initialProviders.map((p) => p.driver_kind)).toEqual(["codex", "claude"]);

    await sm.handleServerFrame({
      id: "c1",
      type: "server.start_turn",
      ts: Date.now(),
      payload: {
        run_id: "run_1",
        thread_id: "th_1",
        driver_kind: "codex",
        runtime_mode: "approval-required",
        interaction_mode: "default",
        prompt: "Run tests",
      },
    });

    await sm.handleServerFrame({
      id: "c2",
      type: "server.steer_turn",
      ts: Date.now(),
      payload: { run_id: "run_1", thread_id: "th_1", message: "Skip slow tests" },
    });
    expect(codex.steered).toHaveLength(1);

    await sm.handleServerFrame({
      id: "c3",
      type: "server.respond_request",
      ts: Date.now(),
      payload: {
        request_id: "req_1",
        run_id: "run_1",
        thread_id: "th_1",
        native_request_id: "call_1",
        status: "approved",
        response: { decision: "accept" },
      },
    });
    expect(codex.responded).toHaveLength(1);

    await sm.handleServerFrame({
      id: "c4",
      type: "server.interrupt_turn",
      ts: Date.now(),
      payload: { run_id: "run_1", thread_id: "th_1", reason: "user_stop" },
    });
    expect(codex.interrupted).toHaveLength(1);

    await sm.handleServerFrame({
      id: "c5",
      type: "server.unload_thread",
      ts: Date.now(),
      payload: { thread_id: "th_1", driver_kind: "codex", native_thread_id: "nth_1" },
    });
    expect(codex.unloaded).toHaveLength(1);
    expect(sm.getHeartbeatState().loadedThreadIds).toEqual([]);

    await sm.handleServerFrame({
      id: "c6",
      type: "server.generate_title",
      ts: Date.now(),
      payload: {
        thread_id: "th_1",
        driver_kind: "codex",
        prompt_excerpt: "Fix login bug",
        response_excerpt: "Fixed token check",
      },
    });
    const titleEv = runlessEvents.find((e) => e.kind === "title.generated");
    expect(titleEv?.data.title).toBe("Title: Fix login bug");

    // Partial probe request must still emit COMPLETE environment provider inventory!
    await sm.handleServerFrame({
      id: "c7",
      type: "server.probe_providers",
      ts: Date.now(),
      payload: { drivers: ["codex"] },
    });
    expect(codex.probeCalls).toBe(2);
    expect(claude.probeCalls).toBe(1);
    const probeEv = runlessEvents.find((e) => e.kind === "providers.probed");
    const probedList = probeEv?.data.providers as Array<{ driver_kind: string }>;
    expect(probedList.map((p) => p.driver_kind)).toEqual(["codex", "claude"]);

    await sm.shutdown();
  });

  function makeSteerManager(driver: FakeDriver) {
    const runlessEvents: RunnerEventPayload[] = [];
    const sm = new SessionManager({
      environmentId: "env_1",
      workspaceRoot: tmpWorkspace,
      deltaFlushMs: 500,
      drivers: [driver],
      sink: { sendRunEvent: () => {}, sendRunlessEvent: (ev) => runlessEvents.push(ev) },
    });
    return { sm, runlessEvents };
  }

  it("reports a steer that never reached the agent so the server can send it as the next turn", async () => {
    const driver = new FakeDriver("codex");
    const { sm, runlessEvents } = makeSteerManager(driver);
    const steer = (runId: string, steerId?: string) =>
      sm.handleServerFrame({
        id: `f_${runId}`,
        type: "server.steer_turn",
        ts: Date.now(),
        payload: {
          run_id: runId,
          thread_id: "th_s",
          message: "Use euros",
          ...(steerId ? { steer_id: steerId } : {}),
        },
      });
    const undelivered = () =>
      runlessEvents.filter((e) => e.kind === "steer.undelivered").map((e) => [e.thread_id, e.data]);

    // The run already ended.
    await steer("run_gone", "post_1");
    expect(undelivered()).toEqual([["th_s", { steer_id: "post_1" }]]);

    // An older server sends no steer_id and cannot use the event.
    await steer("run_gone");
    expect(undelivered()).toHaveLength(1);

    await sm.handleServerFrame({
      id: "start",
      type: "server.start_turn",
      ts: Date.now(),
      payload: {
        run_id: "run_live",
        thread_id: "th_s",
        driver_kind: "codex",
        runtime_mode: "auto",
        interaction_mode: "default",
        prompt: "Work",
      },
    });
    await steer("run_live", "post_2");
    expect(undelivered()).toHaveLength(1);

    // The turn ended inside the driver before the steer was sent.
    driver.steerTurn = async () => {
      throw new SteerNotDeliveredError("not active");
    };
    await steer("run_live", "post_3");
    expect(undelivered().at(-1)).toEqual(["th_s", { steer_id: "post_3" }]);

    // The agent may have read it, so sending it again could run it twice.
    driver.steerTurn = async () => {
      throw new Error("timed out");
    };
    await expect(steer("run_live", "post_4")).rejects.toThrow("timed out");
    expect(undelivered()).toHaveLength(2);
    await sm.shutdown();
  });

  it("reports steers still held when a turn fails to start, but not after Stop", async () => {
    const driver = new FakeDriver("codex");
    const { sm, runlessEvents } = makeSteerManager(driver);
    const run = async (runId: string, end: "fail" | "stop") => {
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      driver.startTurn = async () => {
        await gate;
        if (end === "fail") throw new Error("boom");
        return { nativeThreadId: "nth", nativeTurnId: "ntn" };
      };
      const started = sm.handleServerFrame({
        id: runId,
        type: "server.start_turn",
        ts: Date.now(),
        payload: {
          run_id: runId,
          thread_id: "th_h",
          driver_kind: "codex",
          runtime_mode: "auto",
          interaction_mode: "default",
          prompt: "Work",
        },
      });
      await sm.handleServerFrame({
        id: `${runId}_s`,
        type: "server.steer_turn",
        ts: Date.now(),
        payload: { run_id: runId, thread_id: "th_h", message: "More", steer_id: `post_${end}` },
      });
      if (end === "stop") {
        await sm.handleServerFrame({
          id: `${runId}_i`,
          type: "server.interrupt_turn",
          ts: Date.now(),
          payload: { run_id: runId, thread_id: "th_h" },
        });
      }
      release();
      await started;
    };
    await run("run_h1", "fail");
    await run("run_h2", "stop");
    expect(
      runlessEvents.filter((e) => e.kind === "steer.undelivered").map((e) => e.data.steer_id),
    ).toEqual(["post_fail"]);
    await sm.shutdown();
  });

  it("drops a steer rejected because of a Stop that followed it, but returns one sent after the last Stop", async () => {
    const driver = new FakeDriver("codex");
    const { sm, runlessEvents } = makeSteerManager(driver);
    const payload = { run_id: "run_stop", thread_id: "th_stop" };
    const send = (type: string, extra: object) =>
      sm.handleServerFrame({ id: type, type, ts: Date.now(), payload: { ...payload, ...extra } } as ServerFrame);
    await send("server.start_turn", {
      driver_kind: "codex",
      runtime_mode: "auto",
      interaction_mode: "default",
      prompt: "Work",
    });
    let reject!: () => void;
    const gate = new Promise<void>((r) => (reject = r));
    driver.steerTurn = async () => {
      await gate;
      throw new SteerNotDeliveredError("not active");
    };
    const before = send("server.steer_turn", { message: "Old", steer_id: "post_before" });
    await send("server.interrupt_turn", {});
    const between = send("server.steer_turn", { message: "Newer", steer_id: "post_between" });
    await send("server.interrupt_turn", {});
    const after = send("server.steer_turn", { message: "New", steer_id: "post_after" });
    reject();
    await Promise.all([before, between, after]);
    expect(
      runlessEvents.filter((e) => e.kind === "steer.undelivered").map((e) => e.data.steer_id),
    ).toEqual(["post_after"]);
    await sm.shutdown();
  });

  it("queues interrupt and steer arriving while startTurn is still in flight and never emits duplicate terminal run.failed", async () => {
    let releaseEnsure!: () => void;
    const ensureGate = new Promise<void>((r) => {
      releaseEnsure = r;
    });

    const driver = new FakeDriver("codex");
    driver.ensureSession = async () => {
      driver.ensureSessionCalls++;
      await ensureGate;
    };

    const runEvents: RunnerEventPayload[] = [];
    const sm = new SessionManager({
      environmentId: "env_1",
      workspaceRoot: tmpWorkspace,
      deltaFlushMs: 60,
      drivers: [driver],
      sink: {
        sendRunEvent: (ev) => runEvents.push(ev),
        sendRunlessEvent: () => {},
      },
    });

    // Start turn (will pause inside ensureSession), then IMMEDIATELY send interrupt_turn before startTurn finishes
    const startPromise = sm.handleServerFrame({
      id: "s1",
      type: "server.start_turn",
      ts: Date.now(),
      payload: {
        run_id: "run_early_int",
        thread_id: "th_1",
        driver_kind: "codex",
        runtime_mode: "auto",
        interaction_mode: "default",
        prompt: "Long job",
      },
    });

    await sm.handleServerFrame({
      id: "s2",
      type: "server.interrupt_turn",
      ts: Date.now(),
      payload: { run_id: "run_early_int", thread_id: "th_1", reason: "user_cancel" },
    });

    releaseEnsure();
    await startPromise;

    // Driver.startTurn should never even have been invoked; single run.interrupted emitted!
    expect(driver.lastStartTurn).toBeUndefined();
    expect(runEvents.filter((e) => e.run_id === "run_early_int").map((e) => e.kind)).toEqual([
      "run.interrupted",
    ]);

    // Now verify steer queued during starting is delivered after startTurn resolves
    let releaseStart!: () => void;
    const startGate = new Promise<void>((r) => {
      releaseStart = r;
    });
    driver.ensureSession = async () => {};
    driver.startTurn = async (params) => {
      driver.lastStartTurn = params;
      await startGate;
      return { nativeThreadId: "nth_2", nativeTurnId: "nturn_2" };
    };

    const p2 = sm.handleServerFrame({
      id: "s3",
      type: "server.start_turn",
      ts: Date.now(),
      payload: {
        run_id: "run_steer_q",
        thread_id: "th_2",
        driver_kind: "codex",
        runtime_mode: "auto",
        interaction_mode: "default",
        prompt: "Work",
      },
    });
    await sm.handleServerFrame({
      id: "s4",
      type: "server.steer_turn",
      ts: Date.now(),
      payload: { run_id: "run_steer_q", thread_id: "th_2", message: "Queued guidance" },
    });
    expect(driver.steered).toHaveLength(0);
    releaseStart();
    await p2;
    expect(driver.steered).toHaveLength(1);
    expect(driver.steered[0]?.message).toBe("Queued guidance");

    // Verify no duplicate run.failed when driver already emitted run.failed before startTurn rejected
    driver.startTurn = async (params) => {
      driver.emit({
        kind: "run.failed",
        thread_id: params.threadId,
        run_id: params.runId,
        data: { error_code: "harness_process_exited", error_message: "crashed" },
      });
      throw new Error("crashed");
    };
    await sm.handleServerFrame({
      id: "s5",
      type: "server.start_turn",
      ts: Date.now(),
      payload: {
        run_id: "run_crash",
        thread_id: "th_3",
        driver_kind: "codex",
        runtime_mode: "auto",
        interaction_mode: "default",
        prompt: "Boom",
      },
    });
    expect(runEvents.filter((e) => e.run_id === "run_crash" && e.kind === "run.failed")).toHaveLength(1);

    // Verify rejected queued steer after startTurn succeeds does NOT fail the live run
    let releaseSteerFailStart!: () => void;
    const steerFailGate = new Promise<void>((r) => {
      releaseSteerFailStart = r;
    });
    driver.startTurn = async (params) => {
      driver.lastStartTurn = params;
      await steerFailGate;
      return { nativeThreadId: "nth_sf", nativeTurnId: "nturn_sf" };
    };
    driver.steerTurn = async () => {
      throw new Error("steer RPC failed");
    };

    const pSteerFail = sm.handleServerFrame({
      id: "s6",
      type: "server.start_turn",
      ts: Date.now(),
      payload: {
        run_id: "run_steer_err",
        thread_id: "th_sf",
        driver_kind: "codex",
        runtime_mode: "auto",
        interaction_mode: "default",
        prompt: "Keep running",
      },
    });
    await sm.handleServerFrame({
      id: "s7",
      type: "server.steer_turn",
      ts: Date.now(),
      payload: { run_id: "run_steer_err", thread_id: "th_sf", message: "Bad steer" },
    });
    releaseSteerFailStart();
    await pSteerFail;

    // Run MUST still be active and MUST NOT have emitted run.failed
    expect(sm.getHeartbeatState().activeRunIds).toContain("run_steer_err");
    expect(runEvents.filter((e) => e.run_id === "run_steer_err" && e.kind === "run.failed")).toHaveLength(0);

    // Trigger buffer overflow handler -> interrupts driver and emits run.failed (buffer_overflow)
    await sm.handleBufferOverflow("run_steer_err");
    expect(driver.interrupted.some((i) => i.runId === "run_steer_err" && i.reason === "buffer_overflow")).toBe(true);
    const overflowEv = runEvents.find((e) => e.run_id === "run_steer_err" && e.kind === "run.failed");
    expect(overflowEv?.data.error_code).toBe("buffer_overflow");

    await sm.shutdown();
  });

  it("materializes turn attachments into <attached_files> without leaking scoped_run_token and cleans up on unload/shutdown", async () => {
    const driver = new FakeDriver("codex");
    const runEvents: RunnerEventPayload[] = [];
    const scopedToken = "bmrt_eyJydW5faWQiOiJydW5fYXR0In0.sig_secret_9876543210";

    const fakeFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      expect(url).toBe("https://chat.example.com/api/v4/harness/runs/run_att_1/attachments/file_1");
      expect((init?.headers as Record<string, string>)?.Authorization).toBe(`Bearer ${scopedToken}`);
      expect(init?.redirect).toBe("error");
      return new Response("diagram-data", {
        status: 200,
        headers: { "Content-Type": "text/plain" },
      });
    };

    const sm = new SessionManager({
      environmentId: "env_att",
      workspaceRoot: tmpWorkspace,
      stateDir: path.join(tmpWorkspace, ".bettermost-runner"),
      deltaFlushMs: 10,
      drivers: [driver],
      fetchImpl: fakeFetch,
      sink: {
        sendRunEvent: (ev) => runEvents.push(ev),
        sendRunlessEvent: () => {},
      },
    });

    await sm.handleServerFrame({
      id: "att_1",
      type: "server.start_turn",
      ts: Date.now(),
      payload: {
        run_id: "run_att_1",
        thread_id: "th_att_1",
        driver_kind: "codex",
        runtime_mode: "auto",
        interaction_mode: "default",
        prompt: "Summarize this file",
        attachments: [{ id: "file_1", name: "notes.txt", mime_type: "text/plain", size: 12 }],
        scoped_run_token: scopedToken,
        api_base_url: "https://chat.example.com/api/v4",
        mcp_url: "https://chat.example.com/api/v4/harness/mcp",
      },
    });

    expect(driver.lastStartTurn).toBeDefined();
    expect(driver.lastStartTurn?.prompt).toContain("<attached_files>");
    expect(driver.lastStartTurn?.prompt).toContain("notes.txt");
    expect(driver.lastStartTurn?.prompt).toContain("Summarize this file");
    expect(driver.lastStartTurn?.prompt).not.toContain(scopedToken);
    expect(driver.lastStartTurn?.prompt).not.toContain("bmrt_");

    const localPath = driver.lastStartTurn?.attachments?.[0]?.path;
    expect(localPath).toBeDefined();
    expect(await fs.readFile(localPath!, "utf8")).toBe("diagram-data");

    // Unloading thread cleans up materialized attachment files immediately.
    await sm.handleServerFrame({
      id: "att_unload",
      type: "server.unload_thread",
      ts: Date.now(),
      payload: { thread_id: "th_att_1", driver_kind: "codex" },
    });
    await expect(fs.stat(localPath!)).rejects.toThrow();

    await sm.shutdown();
  });

  it("gives the agent the files attached to an answer and says when one could not be downloaded", async () => {
    const driver = new FakeDriver("codex");
    const token = "bmrt_answer.sig";
    const answered: Array<Record<string, unknown>> = [];
    driver.respondRequest = async (params) => {
      answered.push(params.response);
    };
    let offline = false;
    const fakeFetch: typeof fetch = async (input, init) => {
      expect((init?.headers as Record<string, string>)?.Authorization).toBe(`Bearer ${token}`);
      return offline || String(input).endsWith("/run_ans/attachments/file_gone")
        ? new Response("", { status: 404 })
        : new Response("pixels", { status: 200, headers: { "Content-Type": "image/png" } });
    };
    const sm = new SessionManager({
      environmentId: "env_ans",
      workspaceRoot: tmpWorkspace,
      stateDir: path.join(tmpWorkspace, ".bettermost-runner"),
      deltaFlushMs: 10,
      drivers: [driver],
      fetchImpl: fakeFetch,
      sink: { sendRunEvent: () => {}, sendRunlessEvent: () => {} },
    });
    const file = (id: string, name: string) => ({ id, name, mime_type: "image/png", size: 6 });
    const scoped = { scoped_run_token: token, api_base_url: "https://chat.example.com/api/v4" };
    await sm.handleServerFrame({
      id: "f_start",
      type: "server.start_turn",
      ts: Date.now(),
      payload: {
        run_id: "run_ans",
        thread_id: "th_ans",
        driver_kind: "codex",
        runtime_mode: "auto",
        interaction_mode: "default",
        prompt: "Go",
        attachments: [file("file_turn", "turn.png")],
        ...scoped,
      },
    });
    const turnFile = driver.lastStartTurn?.attachments?.[0]?.path;
    const respond = (requestId: string, files: ReturnType<typeof file>[], custom: string) =>
      sm.handleServerFrame({
        id: requestId,
        type: "server.respond_request",
        ts: Date.now(),
        payload: {
          request_id: requestId,
          run_id: "run_ans",
          thread_id: "th_ans",
          native_request_id: `native_${requestId}`,
          status: "answered",
          response: {
            answers: {
              q1: { selected: [], custom, file_ids: files.map((f) => f.id) },
              q2: { answers: ["Yes"] },
            },
          },
          attachments: files,
          ...scoped,
        },
      });

    await respond("req_ok", [file("file_shot", "shot.png")], "Like this");
    const answers = answered[0]!.answers as Record<string, Record<string, unknown>>;
    expect(answers.q2).toEqual({ answers: ["Yes"] });
    const custom = String(answers.q1!.custom);
    expect(custom).toContain("Like this");
    expect(custom).not.toContain(token);
    const shotPath = /: (\/[^\n]*shot\.png)/.exec(custom)?.[1];
    expect(await fs.readFile(shotPath!, "utf8")).toBe("pixels");

    // A failed download still answers, and must not remove the files of the turn.
    await respond("req_bad", [file("file_gone", "gone.png")], "And this");
    const second = String(
      (answered[1]!.answers as Record<string, Record<string, unknown>>).q1!.custom,
    );
    expect(second).toContain("And this");
    expect(second).toContain("gone.png");
    expect(second).toMatch(/could not be downloaded/);
    await fs.stat(turnFile!);
    await fs.stat(shotPath!);

    // Nor may a failed repeat of an answer remove the files the agent already got from it.
    offline = true;
    await respond("req_ok", [file("file_shot", "shot.png")], "Like this");
    await fs.stat(shotPath!);

    await sm.handleServerFrame({
      id: "f_unload",
      type: "server.unload_thread",
      ts: Date.now(),
      payload: { thread_id: "th_ans", driver_kind: "codex" },
    });
    await expect(fs.stat(shotPath!)).rejects.toThrow();
    await sm.shutdown();
  });

  it("still delivers an answer with files after a failed Stop, and abandons its download when the turn ends", async () => {
    const driver = new FakeDriver("codex");
    const answered: unknown[] = [];
    driver.respondRequest = async (params) => void answered.push(params);
    driver.interruptTurn = async () => {
      throw new Error("interrupt failed");
    };
    let finish!: () => void;
    const downloading = [0, 1].map(() => Promise.withResolvers<void>());
    let downloads = 0;
    const slowFetch: typeof fetch = (_input, init) =>
      new Promise((resolve, reject) => {
        init!.signal!.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        finish = () => resolve(new Response("data", { status: 200 }));
        downloading[downloads++]!.resolve();
      });
    const sm = new SessionManager({
      environmentId: "env_drop",
      workspaceRoot: tmpWorkspace,
      stateDir: path.join(tmpWorkspace, ".bettermost-runner"),
      deltaFlushMs: 10,
      drivers: [driver],
      fetchImpl: slowFetch,
      sink: { sendRunEvent: () => {}, sendRunlessEvent: () => {} },
    });
    const run = { run_id: "run_drop", thread_id: "th_drop" };
    const send = (type: string, payload: object) =>
      sm.handleServerFrame({ id: type, type, ts: Date.now(), payload: { ...run, ...payload } } as ServerFrame);
    await send("server.start_turn", {
      driver_kind: "codex",
      runtime_mode: "auto",
      interaction_mode: "default",
      prompt: "Go",
    });
    const sendAnswer = (id: string, extra: object = {}) => send("server.respond_request", {
      request_id: id,
      native_request_id: `native_${id}`,
      status: "answered",
      response: { answers: { q1: { selected: [], custom: "", file_ids: ["file_slow"] } } },
      attachments: [{ id: "file_slow", name: "slow.bin" }],
      scoped_run_token: "bmrt_answer.sig",
      api_base_url: "https://chat.example.com/api/v4",
      ...extra,
    });
    const first = sendAnswer("req_first");
    await downloading[0]!.promise;
    await expect(send("server.interrupt_turn", {})).rejects.toThrow("interrupt failed");
    finish();
    await first;
    expect(answered).toHaveLength(1);

    const second = sendAnswer("req_second");
    await downloading[1]!.promise;
    driver.emit({ kind: "run.completed", ...run, data: {} });
    await second;
    expect(answered).toHaveLength(1);

    // A runner that shuts down must not resume the agent with an answer that lacks its files.
    downloading.push(Promise.withResolvers<void>());
    await send("server.start_turn", {
      run_id: "run_last",
      driver_kind: "codex",
      runtime_mode: "auto",
      interaction_mode: "default",
      prompt: "Go",
    });
    const third = sendAnswer("req_third", { run_id: "run_last" });
    await downloading[2]!.promise;
    await sm.shutdown();
    await third;
    expect(answered).toHaveLength(1);
  });

  it("aborts in-flight attachment download immediately on interrupt_turn and cleans up", async () => {
    const driver = new FakeDriver("codex");
    const runEvents: RunnerEventPayload[] = [];
    let fetchAborted = false;
    let notifyFetchStarted!: () => void;
    const fetchStarted = new Promise<void>((r) => {
      notifyFetchStarted = r;
    });

    const slowFetch: typeof fetch = (_input, init) => {
      notifyFetchStarted();
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener(
          "abort",
          () => {
            fetchAborted = true;
            reject(new Error("aborted"));
          },
          { once: true },
        );
      });
    };

    const sm = new SessionManager({
      environmentId: "env_abort",
      workspaceRoot: tmpWorkspace,
      stateDir: path.join(tmpWorkspace, ".bettermost-runner"),
      deltaFlushMs: 10,
      drivers: [driver],
      fetchImpl: slowFetch,
      sink: {
        sendRunEvent: (ev) => runEvents.push(ev),
        sendRunlessEvent: () => {},
      },
    });

    const startPromise = sm.handleServerFrame({
      id: "att_abort_1",
      type: "server.start_turn",
      ts: Date.now(),
      payload: {
        run_id: "run_abort_1",
        thread_id: "th_abort_1",
        driver_kind: "codex",
        runtime_mode: "auto",
        interaction_mode: "default",
        prompt: "Wait for file",
        attachments: [{ id: "file_slow", name: "huge.bin" }],
        scoped_run_token: "bmrt_payload.signature1234567890",
        api_base_url: "https://chat.example.com/api/v4",
      },
    });

    await fetchStarted;
    await sm.handleServerFrame({
      id: "att_abort_int",
      type: "server.interrupt_turn",
      ts: Date.now(),
      payload: { run_id: "run_abort_1", thread_id: "th_abort_1", reason: "user_cancelled" },
    });

    await startPromise;
    expect(fetchAborted).toBe(true);
    expect(driver.lastStartTurn).toBeUndefined();
    expect(runEvents.some((e) => e.run_id === "run_abort_1" && e.kind === "run.interrupted")).toBe(true);

    const expectedDir = path.join(tmpWorkspace, ".bettermost-runner", "attachments", "run_abort_1");
    await expect(fs.stat(expectedDir)).rejects.toThrow();

    await sm.shutdown();
  });

  it("proxies validated mcp_url and rotates bmrt_ tokens per turn across codex/claude/opencode without leaking raw token", async () => {
    const codex = new FakeDriver("codex");
    const claude = new FakeDriver("claude");
    const opencode = new FakeDriver("opencode");
    const runEvents: RunnerEventPayload[] = [];
    const upstreamAuthHeaders: string[] = [];

    const sm = new SessionManager({
      environmentId: "env_mcp",
      workspaceRoot: tmpWorkspace,
      deltaFlushMs: 10,
      drivers: [codex, claude, opencode],
      fetchImpl: (async (_input: string | URL | Request, init?: RequestInit) => {
        const headers = new Headers(init?.headers);
        upstreamAuthHeaders.push(headers.get("authorization") ?? "");
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { tools: [] } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }) as typeof fetch,
      sink: {
        sendRunEvent: (ev) => runEvents.push(ev),
        sendRunlessEvent: () => {},
      },
    });

    const token = "bmrt_mcpscoped.signature1234567890";
    const token2 = "bmrt_mcpscoped2.signature9876543210";
    const mcpUrl = "https://chat.example.com/api/v4/harness/mcp";

    for (const [kind, drv] of [
      ["codex", codex],
      ["claude", claude],
      ["opencode", opencode],
    ] as const) {
      await sm.handleServerFrame({
        id: `mcp_ok_${kind}`,
        type: "server.start_turn",
        ts: Date.now(),
        payload: {
          run_id: `run_mcp_${kind}`,
          thread_id: `th_mcp_${kind}`,
          driver_kind: kind,
          runtime_mode: "auto",
          interaction_mode: "default",
          prompt: `Run on ${kind}`,
          scoped_run_token: token,
          mcp_url: mcpUrl,
        },
      });
      expect(drv.lastStartTurn?.mcp?.serverName).toBe("bettermost");
      expect(drv.lastStartTurn?.mcp?.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp\/[a-f0-9]{32}$/);
      expect(drv.lastStartTurn?.mcp?.bearerToken).toMatch(/^bmlm_/);
      expect(drv.lastStartTurn?.mcp?.bearerToken).not.toBe(token);
    }

    // Cached MCP client on Turn 1 reaches upstream with token1, gets 401 after run completes,
    // and automatically receives token2 on Turn 2 using the exact same loopback URL & local token.
    const codexMcp1 = codex.lastStartTurn!.mcp!;
    const turn1Res = await fetch(codexMcp1.url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${codexMcp1.bearerToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(turn1Res.status).toBe(200);
    expect(upstreamAuthHeaders.at(-1)).toBe(`Bearer ${token}`);

    codex.emit({
      kind: "run.completed",
      thread_id: "th_mcp_codex",
      run_id: "run_mcp_codex",
      data: {},
    });
    const settledRes = await fetch(codexMcp1.url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${codexMcp1.bearerToken}`,
        "Content-Type": "application/json",
      },
      body: "{}",
    });
    expect(settledRes.status).toBe(401);

    await sm.handleServerFrame({
      id: "mcp_ok_codex_turn2",
      type: "server.start_turn",
      ts: Date.now(),
      payload: {
        run_id: "run_mcp_codex_2",
        thread_id: "th_mcp_codex",
        driver_kind: "codex",
        runtime_mode: "auto",
        interaction_mode: "default",
        prompt: "Turn 2 html_render",
        scoped_run_token: token2,
        mcp_url: mcpUrl,
      },
    });
    expect(codex.lastStartTurn?.mcp).toEqual(codexMcp1);
    const turn2Res = await fetch(codexMcp1.url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${codexMcp1.bearerToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "html_render" } }),
    });
    expect(turn2Res.status).toBe(200);
    expect(upstreamAuthHeaders.at(-1)).toBe(`Bearer ${token2}`);

    // Insecure remote http:// mcp_url is rejected without calling driver or leaking token
    claude.lastStartTurn = undefined;
    await sm.handleServerFrame({
      id: "mcp_bad_http",
      type: "server.start_turn",
      ts: Date.now(),
      payload: {
        run_id: "run_mcp_bad",
        thread_id: "th_mcp_bad",
        driver_kind: "claude",
        runtime_mode: "auto",
        interaction_mode: "default",
        prompt: "Should fail",
        scoped_run_token: token,
        mcp_url: "http://remote.example.com/api/v4/harness/mcp",
      },
    });
    expect(claude.lastStartTurn).toBeUndefined();
    const failed = runEvents.find((e) => e.run_id === "run_mcp_bad" && e.kind === "run.failed");
    expect(failed?.data.error_code).toBe("invalid_mcp_config");
    expect(String(failed?.data.error_message)).not.toContain(token);

    // Error thrown by driver.startTurn containing scoped_run_token is redacted
    codex.startTurn = async () => {
      throw new Error(`upstream failed with Authorization: Bearer ${token}`);
    };
    await sm.handleServerFrame({
      id: "mcp_err_redact",
      type: "server.start_turn",
      ts: Date.now(),
      payload: {
        run_id: "run_mcp_err",
        thread_id: "th_mcp_err",
        driver_kind: "codex",
        runtime_mode: "auto",
        interaction_mode: "default",
        prompt: "Trigger error",
        scoped_run_token: token,
        mcp_url: mcpUrl,
      },
    });
    const failedErr = runEvents.find((e) => e.run_id === "run_mcp_err" && e.kind === "run.failed");
    expect(failedErr?.data.error_code).toBe("turn_start_failed");
    expect(String(failedErr?.data.error_message)).not.toContain(token);

    await sm.shutdown();
  });

  it("populates complete final_text on run.completed for drivers that omit it (Codex/OpenCode/Antigravity)", async () => {
    const driver = new FakeDriver("codex");
    const runEvents: RunnerEventPayload[] = [];
    const sm = new SessionManager({
      environmentId: "env_1",
      workspaceRoot: tmpWorkspace,
      deltaFlushMs: 20,
      drivers: [driver],
      sink: {
        sendRunEvent: (ev) => runEvents.push(ev),
        sendRunlessEvent: () => {},
      },
    });

    await sm.handleServerFrame({
      id: "ft_1",
      type: "server.start_turn",
      ts: Date.now(),
      payload: {
        run_id: "run_ft",
        thread_id: "th_ft",
        driver_kind: "codex",
        runtime_mode: "auto",
        interaction_mode: "default",
        prompt: "hello",
      },
    });
    driver.emit({ kind: "text.delta", thread_id: "th_ft", run_id: "run_ft", data: { delta: "Hello " } });
    driver.emit({ kind: "text.delta", thread_id: "th_ft", run_id: "run_ft", data: { delta: "world!" } });
    // Codex emits run.completed without final_text; SessionManager must populate accumulatedText.
    driver.emit({ kind: "run.completed", thread_id: "th_ft", run_id: "run_ft", data: {} });

    const completed = runEvents.find((e) => e.run_id === "run_ft" && e.kind === "run.completed");
    expect(completed?.data.final_text).toBe("Hello world!");
    await sm.shutdown();
  });

  it("releases idle resumable threads after idleSessionTtlMs, updates heartbeat loadedThreadIds, releases idle driver, and resumes seamlessly", async () => {
    const driver = new FakeDriver("codex");
    const runEvents: RunnerEventPayload[] = [];
    const sm = new SessionManager({
      environmentId: "env_idle",
      workspaceRoot: tmpWorkspace,
      deltaFlushMs: 10,
      idleSessionTtlMs: 40,
      drivers: [driver],
      sink: {
        sendRunEvent: (ev) => runEvents.push(ev),
        sendRunlessEvent: () => {},
      },
    });

    await sm.handleServerFrame({
      id: "idle_1",
      type: "server.start_turn",
      ts: Date.now(),
      payload: {
        run_id: "run_idle_1",
        thread_id: "th_idle_1",
        driver_kind: "codex",
        runtime_mode: "auto",
        interaction_mode: "default",
        prompt: "Turn 1",
      },
    });

    expect(sm.getHeartbeatState()).toEqual({
      activeRunIds: ["run_idle_1"],
      loadedThreadIds: ["th_idle_1"],
    });

    // While run is active, idle timer must NEVER unload the thread
    await new Promise((r) => setTimeout(r, 90));
    expect(driver.unloaded).toHaveLength(0);
    expect(driver.releaseIdleSessionCalls).toBe(0);
    expect(sm.getHeartbeatState().loadedThreadIds).toEqual(["th_idle_1"]);

    // Complete turn -> idle timer starts
    driver.emit({
      kind: "run.completed",
      thread_id: "th_idle_1",
      run_id: "run_idle_1",
      native_thread_id: "nth_th_idle_1",
      data: {},
    });
    expect(sm.getHeartbeatState().activeRunIds).toEqual([]);
    expect(sm.getHeartbeatState().loadedThreadIds).toEqual(["th_idle_1"]);

    // Wait past idleSessionTtlMs
    await new Promise((r) => setTimeout(r, 90));

    expect(driver.unloaded).toEqual([
      { threadId: "th_idle_1", nativeThreadId: "nth_th_idle_1", reason: "idle_timeout" },
    ]);
    expect(driver.releaseIdleSessionCalls).toBe(1);
    expect(sm.getHeartbeatState()).toEqual({
      activeRunIds: [],
      loadedThreadIds: [],
    });

    // Next turn resumes seamlessly with the preserved native_thread_id from Control Plane
    await sm.handleServerFrame({
      id: "idle_2",
      type: "server.start_turn",
      ts: Date.now(),
      payload: {
        run_id: "run_idle_2",
        thread_id: "th_idle_1",
        driver_kind: "codex",
        native_thread_id: "nth_th_idle_1",
        runtime_mode: "auto",
        interaction_mode: "default",
        prompt: "Turn 2 after idle release",
      },
    });
    expect(driver.lastStartTurn?.nativeThreadId).toBe("nth_th_idle_1");
    expect(sm.getHeartbeatState()).toEqual({
      activeRunIds: ["run_idle_2"],
      loadedThreadIds: ["th_idle_1"],
    });

    await sm.shutdown();
  });

  it("keeps the most recently active thread warm for warmThreadTtlMs while releasing older threads at idleSessionTtlMs", async () => {
    const driver = new FakeDriver("codex");
    const sm = new SessionManager({
      environmentId: "env_warm",
      workspaceRoot: tmpWorkspace,
      deltaFlushMs: 10,
      idleSessionTtlMs: 40,
      warmThreadTtlMs: 140,
      drivers: [driver],
      sink: {
        sendRunEvent: () => {},
        sendRunlessEvent: () => {},
      },
    });

    // Start & complete th_1
    await sm.handleServerFrame({
      id: "w1",
      type: "server.start_turn",
      ts: Date.now(),
      payload: {
        run_id: "run_w1",
        thread_id: "th_w1",
        driver_kind: "codex",
        runtime_mode: "auto",
        interaction_mode: "default",
        prompt: "One",
      },
    });
    driver.emit({ kind: "run.completed", thread_id: "th_w1", run_id: "run_w1", data: {} });

    // Start & complete th_2 -> demotes th_1 from MRU to standard idleSessionTtlMs
    await sm.handleServerFrame({
      id: "w2",
      type: "server.start_turn",
      ts: Date.now(),
      payload: {
        run_id: "run_w2",
        thread_id: "th_w2",
        driver_kind: "codex",
        runtime_mode: "auto",
        interaction_mode: "default",
        prompt: "Two",
      },
    });
    driver.emit({ kind: "run.completed", thread_id: "th_w2", run_id: "run_w2", data: {} });

    // After 75ms (> idleSessionTtlMs=40, < warmThreadTtlMs=140): th_w1 unloaded, th_w2 still warm, driver NOT stopped yet
    await new Promise((r) => setTimeout(r, 75));
    expect(driver.unloaded.map((u) => u.threadId)).toEqual(["th_w1"]);
    expect(sm.getHeartbeatState().loadedThreadIds).toEqual(["th_w2"]);
    expect(driver.releaseIdleSessionCalls).toBe(0);

    // After another 100ms (> warmThreadTtlMs=140): th_w2 unloaded and driver released
    await new Promise((r) => setTimeout(r, 100));
    expect(driver.unloaded.map((u) => u.threadId)).toEqual(["th_w1", "th_w2"]);
    expect(sm.getHeartbeatState().loadedThreadIds).toEqual([]);
    expect(driver.releaseIdleSessionCalls).toBe(1);

    await sm.shutdown();
  });

  it("protects threads with pending approval/input requests or active background servers, and respects idleSessionTtlMs=0 and supportsResume=false", async () => {
    const codex = new FakeDriver("codex");
    const nonResumable = new FakeDriver("claude");
    nonResumable.capabilities = { ...nonResumable.capabilities, supportsResume: false };

    const sm = new SessionManager({
      environmentId: "env_protect",
      workspaceRoot: tmpWorkspace,
      deltaFlushMs: 10,
      idleSessionTtlMs: 35,
      drivers: [codex, nonResumable],
      sink: {
        sendRunEvent: () => {},
        sendRunlessEvent: () => {},
      },
    });

    // 1. Non-resumable driver is NOT evicted on idle timeout
    await sm.handleServerFrame({
      id: "nr1",
      type: "server.start_turn",
      ts: Date.now(),
      payload: {
        run_id: "run_nr1",
        thread_id: "th_nr1",
        driver_kind: "claude",
        runtime_mode: "auto",
        interaction_mode: "default",
        prompt: "Stay warm",
      },
    });
    nonResumable.emit({ kind: "run.completed", thread_id: "th_nr1", run_id: "run_nr1", data: {} });

    // 2. Pending request protects thread until resolved and run completes
    await sm.handleServerFrame({
      id: "pr1",
      type: "server.start_turn",
      ts: Date.now(),
      payload: {
        run_id: "run_pr1",
        thread_id: "th_pr1",
        driver_kind: "codex",
        runtime_mode: "approval-required",
        interaction_mode: "default",
        prompt: "Ask approval",
      },
    });
    codex.emit({
      kind: "request.opened",
      thread_id: "th_pr1",
      run_id: "run_pr1",
      data: { native_request_id: "req_1", kind: "approval", payload: {} },
    });

    await new Promise((r) => setTimeout(r, 80));
    expect(nonResumable.unloaded).toHaveLength(0);
    expect(codex.unloaded).toHaveLength(0);

    // Resolve request and enable background dev server -> idle release must defer until dev server stops!
    codex.bgWorkResult = true;
    await sm.handleServerFrame({
      id: "pr_resp",
      type: "server.respond_request",
      ts: Date.now(),
      payload: {
        request_id: "r1",
        run_id: "run_pr1",
        thread_id: "th_pr1",
        native_request_id: "req_1",
        status: "approved",
        response: { decision: "accept" },
      },
    });
    codex.emit({ kind: "run.completed", thread_id: "th_pr1", run_id: "run_pr1", data: {} });

    await new Promise((r) => setTimeout(r, 85));
    expect(codex.unloaded).toHaveLength(0);
    expect(codex.releaseIdleSessionCalls).toBe(0);
    expect(sm.getHeartbeatState().loadedThreadIds).toContain("th_pr1");

    // Once background dev server stops, next idle tick releases thread and driver!
    codex.bgWorkResult = false;
    await new Promise((r) => setTimeout(r, 85));
    expect(codex.unloaded.map((u) => u.threadId)).toEqual(["th_pr1"]);
    expect(codex.releaseIdleSessionCalls).toBe(1);
    expect(nonResumable.unloaded).toHaveLength(0);

    await sm.shutdown();

    // 3. idleSessionTtlMs = 0 disables idle release completely
    const disabledDriver = new FakeDriver("codex");
    const smDisabled = new SessionManager({
      environmentId: "env_disabled",
      workspaceRoot: tmpWorkspace,
      deltaFlushMs: 10,
      idleSessionTtlMs: 0,
      drivers: [disabledDriver],
      sink: { sendRunEvent: () => {}, sendRunlessEvent: () => {} },
    });
    await smDisabled.handleServerFrame({
      id: "dis1",
      type: "server.start_turn",
      ts: Date.now(),
      payload: {
        run_id: "run_dis1",
        thread_id: "th_dis1",
        driver_kind: "codex",
        runtime_mode: "auto",
        interaction_mode: "default",
        prompt: "No timeout",
      },
    });
    disabledDriver.emit({ kind: "run.completed", thread_id: "th_dis1", run_id: "run_dis1", data: {} });
    await new Promise((r) => setTimeout(r, 60));
    expect(disabledDriver.unloaded).toHaveLength(0);
    expect(disabledDriver.releaseIdleSessionCalls).toBe(0);
    await smDisabled.shutdown();
  });

  it("serializes concurrent server.start_turn against in-flight idle unload and idle driver release without races", async () => {
    // Race A: start_turn arrives while hasPendingBackgroundWork() is awaiting -> aborts unload cleanly
    {
      const driver = new FakeDriver("codex");
      let bgStarted!: () => void;
      const bgStartedPromise = new Promise<void>((r) => {
        bgStarted = r;
      });
      let releaseBg!: (val: boolean) => void;
      driver.hasPendingBackgroundWork = () => {
        bgStarted();
        return new Promise<boolean>((r) => {
          releaseBg = r;
        });
      };

      const sm = new SessionManager({
        environmentId: "env_race_a",
        workspaceRoot: tmpWorkspace,
        deltaFlushMs: 10,
        idleSessionTtlMs: 25,
        drivers: [driver],
        sink: { sendRunEvent: () => {}, sendRunlessEvent: () => {} },
      });

      await sm.handleServerFrame({
        id: "ra1",
        type: "server.start_turn",
        ts: Date.now(),
        payload: {
          run_id: "run_ra1",
          thread_id: "th_ra",
          driver_kind: "codex",
          runtime_mode: "auto",
          interaction_mode: "default",
          prompt: "Turn 1",
        },
      });
      driver.emit({ kind: "run.completed", thread_id: "th_ra", run_id: "run_ra1", data: {} });

      await bgStartedPromise;
      // Concurrent start_turn arrives before hasPendingBackgroundWork resolves!
      const turn2Promise = sm.handleServerFrame({
        id: "ra2",
        type: "server.start_turn",
        ts: Date.now(),
        payload: {
          run_id: "run_ra2",
          thread_id: "th_ra",
          driver_kind: "codex",
          native_thread_id: "nth_th_ra",
          runtime_mode: "auto",
          interaction_mode: "default",
          prompt: "Turn 2",
        },
      });
      releaseBg(false);
      await turn2Promise;
      await new Promise((r) => setTimeout(r, 20));

      expect(driver.unloaded).toHaveLength(0);
      expect(driver.releaseIdleSessionCalls).toBe(0);
      expect(sm.getHeartbeatState()).toEqual({
        activeRunIds: ["run_ra2"],
        loadedThreadIds: ["th_ra"],
      });
      await sm.shutdown();
    }

    // Race B: start_turn arrives while driver.unloadThread() is in flight -> waits for unload, skips driver release
    {
      const driver = new FakeDriver("codex");
      let unloadStarted!: () => void;
      const unloadStartedPromise = new Promise<void>((r) => {
        unloadStarted = r;
      });
      let finishUnload!: () => void;
      const origUnload = driver.unloadThread.bind(driver);
      driver.unloadThread = async (params) => {
        driver.orderLog.push(`unloadThread:start:${params.threadId}`);
        unloadStarted();
        await new Promise<void>((r) => {
          finishUnload = r;
        });
        await origUnload(params);
        driver.orderLog.push(`unloadThread:done:${params.threadId}`);
      };

      const sm = new SessionManager({
        environmentId: "env_race_b",
        workspaceRoot: tmpWorkspace,
        deltaFlushMs: 10,
        idleSessionTtlMs: 25,
        drivers: [driver],
        sink: { sendRunEvent: () => {}, sendRunlessEvent: () => {} },
      });

      await sm.handleServerFrame({
        id: "rb1",
        type: "server.start_turn",
        ts: Date.now(),
        payload: {
          run_id: "run_rb1",
          thread_id: "th_rb",
          driver_kind: "codex",
          runtime_mode: "auto",
          interaction_mode: "default",
          prompt: "Turn 1",
        },
      });
      driver.emit({ kind: "run.completed", thread_id: "th_rb", run_id: "run_rb1", data: {} });

      await unloadStartedPromise;
      driver.orderLog.length = 0;

      // Start turn 2 while unloadThread is mid-flight
      const turn2Promise = sm.handleServerFrame({
        id: "rb2",
        type: "server.start_turn",
        ts: Date.now(),
        payload: {
          run_id: "run_rb2",
          thread_id: "th_rb",
          driver_kind: "codex",
          native_thread_id: "nth_th_rb",
          runtime_mode: "auto",
          interaction_mode: "default",
          prompt: "Turn 2",
        },
      });
      await new Promise((r) => setTimeout(r, 15));
      // ensureSession/startTurn must NOT have started yet!
      expect(driver.orderLog).toEqual([]);

      finishUnload();
      await turn2Promise;

      expect(driver.orderLog).toEqual([
        "unloadThread:th_rb",
        "unloadThread:done:th_rb",
        "ensureSession",
        "startTurn:run_rb2",
      ]);
      expect(driver.releaseIdleSessionCalls).toBe(0);
      expect(sm.getHeartbeatState()).toEqual({
        activeRunIds: ["run_rb2"],
        loadedThreadIds: ["th_rb"],
      });
      await sm.shutdown();
    }

    // Race C: start_turn arrives while driver.releaseIdleSession() is stopping the daemon -> waits before ensureSession
    {
      const driver = new FakeDriver("codex");
      let releaseStarted!: () => void;
      const releaseStartedPromise = new Promise<void>((r) => {
        releaseStarted = r;
      });
      let finishRelease!: () => void;
      driver.releaseIdleSession = async () => {
        driver.releaseIdleSessionCalls++;
        driver.orderLog.push("releaseIdleSession:start");
        releaseStarted();
        await new Promise<void>((r) => {
          finishRelease = r;
        });
        driver.orderLog.push("releaseIdleSession:done");
        return true;
      };

      const sm = new SessionManager({
        environmentId: "env_race_c",
        workspaceRoot: tmpWorkspace,
        deltaFlushMs: 10,
        idleSessionTtlMs: 25,
        drivers: [driver],
        sink: { sendRunEvent: () => {}, sendRunlessEvent: () => {} },
      });

      // Probe starts idle timer for driver even with zero threads
      await sm.probeProviders();
      await releaseStartedPromise;
      driver.orderLog.length = 0;

      const turnPromise = sm.handleServerFrame({
        id: "rc1",
        type: "server.start_turn",
        ts: Date.now(),
        payload: {
          run_id: "run_rc1",
          thread_id: "th_rc",
          driver_kind: "codex",
          runtime_mode: "auto",
          interaction_mode: "default",
          prompt: "Turn while stopping",
        },
      });
      await new Promise((r) => setTimeout(r, 15));
      expect(driver.orderLog).toEqual([]);

      finishRelease();
      await turnPromise;

      expect(driver.orderLog).toEqual([
        "releaseIdleSession:done",
        "ensureSession",
        "startTurn:run_rc1",
      ]);
      await sm.shutdown();
    }
  });

  it("drains active turns before installationGate.update, queues new turns, reports installing during probe, and notifies work state", async () => {
    const driver = new FakeDriver("codex");
    const gate = new ProviderInstallationGate();
    const runEvents: RunnerEventPayload[] = [];
    const workStates: boolean[] = [];
    const log: string[] = [];

    const origStartTurn = driver.startTurn.bind(driver);
    driver.startTurn = async (params) => {
      log.push(`start:${params.runId}`);
      return origStartTurn(params);
    };

    const sm = new SessionManager({
      environmentId: "env_1",
      workspaceRoot: tmpWorkspace,
      deltaFlushMs: 20,
      drivers: [driver],
      installationGate: gate,
      onActiveWorkChange: (active) => workStates.push(active),
      sink: {
        sendRunEvent: (ev) => runEvents.push(ev),
        sendRunlessEvent: () => {},
      },
    });

    // Start run 1 (active turn holds shared room permit until terminal event).
    await sm.handleServerFrame({
      id: "g_1",
      type: "server.start_turn",
      ts: Date.now(),
      payload: {
        run_id: "run_1",
        thread_id: "th_1",
        driver_kind: "codex",
        runtime_mode: "auto",
        interaction_mode: "default",
        prompt: "first",
      },
    });
    expect(workStates).toEqual([true]);
    expect(sm.hasActiveTurns("codex")).toBe(true);

    // Begin an update: blocks waiting for run_1 to settle while holding the turnstile.
    let resolveUpdate!: () => void;
    const updateStarted = new Promise<void>((resolve) => {
      resolveUpdate = resolve;
    });
    let releaseUpdate!: () => void;
    const holdUpdate = new Promise<void>((resolve) => {
      releaseUpdate = resolve;
    });

    const updatePromise = gate.update(["codex"], async () => {
      log.push("update:begin");
      resolveUpdate();
      await holdUpdate;
      log.push("update:end");
    });

    await Promise.resolve();

    // Probe while updating returns non-blocking "installing" status without calling driver.probe().
    const probeBefore = driver.probeCalls;
    const probed = await sm.probeProviders(["codex"]);
    expect(driver.probeCalls).toBe(probeBefore);
    expect(probed[0]?.status).toBe("installing");

    // Start run 2 while update is waiting -> queues behind update at the turnstile.
    const run2Start = sm.handleServerFrame({
      id: "g_2",
      type: "server.start_turn",
      ts: Date.now(),
      payload: {
        run_id: "run_2",
        thread_id: "th_2",
        driver_kind: "codex",
        runtime_mode: "auto",
        interaction_mode: "default",
        prompt: "second",
      },
    });

    // Start run 3 and interrupt it while queued behind the update -> emits run.interrupted cleanly.
    const run3Start = sm.handleServerFrame({
      id: "g_3",
      type: "server.start_turn",
      ts: Date.now(),
      payload: {
        run_id: "run_3",
        thread_id: "th_3",
        driver_kind: "codex",
        runtime_mode: "auto",
        interaction_mode: "default",
        prompt: "third",
      },
    });
    await new Promise((r) => setTimeout(r, 15));
    await sm.handleServerFrame({
      id: "g_3_int",
      type: "server.interrupt_turn",
      ts: Date.now(),
      payload: { run_id: "run_3", thread_id: "th_3", reason: "cancelled_while_updating" },
    });
    await run3Start;
    expect(runEvents.find((e) => e.run_id === "run_3" && e.kind === "run.interrupted")).toBeTruthy();

    // Complete run 1 -> unblocks the update!
    driver.emit({ kind: "run.completed", thread_id: "th_1", run_id: "run_1", data: {} });
    await updateStarted;
    expect(log).toEqual(["start:run_1", "update:begin"]);

    // Finish update -> run 2 starts!
    releaseUpdate();
    await updatePromise;
    await run2Start;
    expect(log).toEqual(["start:run_1", "update:begin", "update:end", "start:run_2"]);

    driver.emit({ kind: "run.completed", thread_id: "th_2", run_id: "run_2", data: {} });
    expect(sm.hasActiveTurns()).toBe(false);
    expect(workStates).toEqual([true, false]);

    await sm.shutdown();
  });

  it("puts both partial-probe fallbacks and in-flight probes under installationGate admission", async () => {
    const codexDriver = new FakeDriver("codex");
    const agyDriver = new FakeDriver("antigravity");
    const gate = new ProviderInstallationGate();

    const sm = new SessionManager({
      environmentId: "env_1",
      workspaceRoot: tmpWorkspace,
      deltaFlushMs: 20,
      drivers: [codexDriver, agyDriver],
      installationGate: gate,
      sink: {
        sendRunEvent: () => {},
        sendRunlessEvent: () => {},
      },
    });

    // Hold an active update on antigravity while antigravity is uncached.
    let releaseAgyUpdate!: () => void;
    const holdAgyUpdate = new Promise<void>((resolve) => {
      releaseAgyUpdate = resolve;
    });
    let agyUpdateStarted!: () => void;
    const agyStartedPromise = new Promise<void>((resolve) => {
      agyUpdateStarted = resolve;
    });
    const agyUpdate = gate.update(["antigravity"], async () => {
      agyUpdateStarted();
      await holdAgyUpdate;
    });
    await agyStartedPromise;

    // A partial probe for ["codex"] must NOT invoke uncached agyDriver.probe() while updating.
    const inventory = await sm.probeProviders(["codex"]);
    expect(codexDriver.probeCalls).toBe(1);
    expect(agyDriver.probeCalls).toBe(0);
    expect(inventory.find((p) => p.driver_kind === "antigravity")?.status).toBe("installing");

    releaseAgyUpdate();
    await agyUpdate;

    // An in-flight codex probe holds a shared gate permit so an update drains it before running.
    let probeEntered!: () => void;
    const probeEnteredPromise = new Promise<void>((resolve) => {
      probeEntered = resolve;
    });
    let releaseProbe!: () => void;
    const holdProbe = new Promise<void>((resolve) => {
      releaseProbe = resolve;
    });
    const origProbe = codexDriver.probe.bind(codexDriver);
    codexDriver.probe = async () => {
      probeEntered();
      await holdProbe;
      return origProbe();
    };

    const inflightProbe = sm.probeProviders(["codex"]);
    await probeEnteredPromise;

    let codexUpdateRan = false;
    const codexUpdate = gate.update(["codex"], async () => {
      codexUpdateRan = true;
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(codexUpdateRan).toBe(false);

    releaseProbe();
    await inflightProbe;
    await codexUpdate;
    expect(codexUpdateRan).toBe(true);

    await sm.shutdown();
  });

  it("falls back to completed text item.upsert payload in run.completed final_text when no text.delta was streamed", async () => {
    const driver = new FakeDriver("codex");
    const sentEvents: RunnerEventPayload[] = [];
    const sm = new SessionManager({
      environmentId: "env_item_fallback",
      workspaceRoot: tmpWorkspace,
      deltaFlushMs: 10,
      drivers: [driver],
      sink: {
        sendRunEvent: (ev) => sentEvents.push(ev),
        sendRunlessEvent: () => {},
      },
    });

    await sm.handleServerFrame({
      id: "start_1",
      type: "server.start_turn",
      ts: Date.now(),
      payload: {
        run_id: "run_item_fallback",
        thread_id: "th_item_fallback",
        driver_kind: "codex",
        runtime_mode: "auto",
        interaction_mode: "default",
        prompt: "Answer without deltas",
      },
    });

    driver.emit({
      kind: "item.upsert",
      thread_id: "th_item_fallback",
      run_id: "run_item_fallback",
      data: {
        native_item_id: "msg_1",
        kind: "text",
        status: "completed",
        title: "Assistant response",
        payload: { text: "Recovered via item.upsert" },
      },
    });
    driver.emit({
      kind: "run.completed",
      thread_id: "th_item_fallback",
      run_id: "run_item_fallback",
      data: {},
    });

    const completed = sentEvents.find(
      (ev) => ev.run_id === "run_item_fallback" && ev.kind === "run.completed",
    );
    expect(completed?.data.final_text).toBe("Recovered via item.upsert");

    await sm.shutdown();
  });
});
