import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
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
import { ProviderInstallationGate } from "../src/core/installationGate.js";
import { SessionManager } from "../src/core/sessionManager.js";
import type { AgentDriverKind, RunnerEventPayload } from "../src/protocol/types.js";

class FakeDriver implements HarnessDriver {
  readonly driverKind: AgentDriverKind;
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
    runtimeModes: ["approval-required", "auto-accept-edits", "auto", "full-access"],
    interactionModes: ["default", "plan"],
  };

  private listener: DriverEventListener | undefined;
  public ensureSessionCalls = 0;
  public probeCalls = 0;
  public shutdownCalls = 0;
  public lastStartTurn: StartTurnParams | undefined;
  public steered: SteerTurnParams[] = [];
  public interrupted: InterruptTurnParams[] = [];
  public responded: RespondRequestParams[] = [];
  public unloaded: UnloadThreadParams[] = [];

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
  }

  async startTurn(params: StartTurnParams) {
    this.lastStartTurn = params;
    return { nativeThreadId: "nth_1", nativeTurnId: "nturn_1" };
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
});
