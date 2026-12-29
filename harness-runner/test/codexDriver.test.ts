import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { ProcessLedger } from "../src/core/processLedger.js";
import { SteerNotDeliveredError } from "../src/core/driver.js";
import { CodexDriver } from "../src/drivers/codex/codexDriver.js";
import { buildCodexChildEnv, parseLaunchArgs } from "../src/drivers/codex/env.js";
import { stripTerminalEscapes } from "../src/drivers/codex/errorClassification.js";
import {
  accumulateCodexTurnTokenUsage,
  completeCodexTurnTokenUsage,
  makeCodexTurnTokenUsageState,
} from "../src/drivers/codex/turnTokenUsage.js";
import type { RunnerEventPayload } from "../src/protocol/types.js";

const MOCK_CODEX_SCRIPT = fileURLToPath(
  new URL("./fixtures/mockCodexAppServer.mjs", import.meta.url),
);

function waitForEvent(
  events: RunnerEventPayload[],
  predicate: (ev: RunnerEventPayload) => boolean,
  timeoutMs = 5000,
): Promise<RunnerEventPayload> {
  return new Promise((resolve, reject) => {
    const existing = events.find(predicate);
    if (existing) {
      resolve(existing);
      return;
    }
    const start = Date.now();
    const interval = setInterval(() => {
      const found = events.find(predicate);
      if (found) {
        clearInterval(interval);
        resolve(found);
      } else if (Date.now() - start > timeoutMs) {
        clearInterval(interval);
        reject(
          new Error(
            `Timed out waiting for event. Seen: ${events.map((e) => e.kind).join(", ")}`,
          ),
        );
      }
    }, 15);
  });
}

describe("Codex env allowlist & launch args", () => {
  it("strips BETTERMOST_RUNNER_TOKEN and runner control vars while keeping allowlisted vars and CODEX_HOME", () => {
    const childEnv = buildCodexChildEnv({
      sourceEnv: {
        PATH: "/usr/bin:/bin",
        HOME: "/home/runner",
        OPENAI_API_KEY: "sk-user-key",
        BETTERMOST_RUNNER_TOKEN: "MUST_NOT_LEAK",
        BETTERMOST_URL: "wss://internal",
        BETTERMOST_WSS_URL: "wss://internal",
        BM_ENV_ID: "env_secret",
        RANDOM_INTERNAL_SECRET: "nope",
      },
      codexHome: "/workspace/.bettermost/codex",
    });

    expect(childEnv.PATH).toBe("/usr/bin:/bin");
    expect(childEnv.OPENAI_API_KEY).toBe("sk-user-key");
    expect(childEnv.CODEX_HOME).toBe("/workspace/.bettermost/codex");
    expect(childEnv.BETTERMOST_RUNNER_TOKEN).toBeUndefined();
    expect(childEnv.BETTERMOST_URL).toBeUndefined();
    expect(childEnv.BETTERMOST_WSS_URL).toBeUndefined();
    expect(childEnv.BM_ENV_ID).toBeUndefined();
    expect(childEnv.RANDOM_INTERNAL_SECRET).toBeUndefined();
  });

  it("tokenizes CODEX_LAUNCH_ARGS preserving quoted values", () => {
    expect(parseLaunchArgs(`--config 'model="gpt-5"' -c "foo=bar baz"`)).toEqual([
      "--config",
      'model="gpt-5"',
      "-c",
      "foo=bar baz",
    ]);
  });
});

describe("CodexDriver (against mock codex app-server child process)", () => {
  let tmpDir: string;
  let ledger: ProcessLedger;
  let driver: CodexDriver;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "bm-codex-test-"));
    ledger = await ProcessLedger.create({ stateDir: path.join(tmpDir, "state") });
  });

  afterEach(async () => {
    if (driver) {
      await driver.shutdown();
    }
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("probes account, paginated models, version, and capabilities without leaking BETTERMOST_RUNNER_TOKEN", async () => {
    driver = new CodexDriver({
      binaryPath: process.execPath,
      launchArgsPrefix: [MOCK_CODEX_SCRIPT],
      codexHome: path.join(tmpDir, "codex-home"),
      workspaceRoot: tmpDir,
      processLedger: ledger,
      baseEnv: {
        ...process.env,
        BETTERMOST_RUNNER_TOKEN: "top_secret_runner_token",
        OPENAI_API_KEY: "sk-test-key",
      },
    });

    const snapshot = await driver.probe();
    expect(snapshot.driverKind).toBe("codex");
    expect(snapshot.status).toBe("ready");
    expect(snapshot.authStatus).toBe("authenticated");
    expect(snapshot.version).toBe("0.99.0-mock");
    expect(snapshot.capabilities.supportsMultipleProviderThreadsPerSession).toBe(true);
    expect(snapshot.capabilities.supportsSteer).toBe(true);
    expect(snapshot.capabilities.supportsPlanMode).toBe(true);
    expect(snapshot.models.map((m) => m.id)).toEqual(["gpt-5-codex", "gpt-5-mini"]);
    expect(snapshot.models[0]?.is_default).toBe(true);
    expect(snapshot.models[0]?.supports_reasoning).toBe(true);
  });

  it("streams reasoning, tool items, plans, text deltas, usage, and maps runtime/interaction modes", async () => {
    driver = new CodexDriver({
      binaryPath: process.execPath,
      launchArgsPrefix: [MOCK_CODEX_SCRIPT],
      workspaceRoot: tmpDir,
      processLedger: ledger,
    });

    const events: RunnerEventPayload[] = [];
    driver.setEventListener((ev) => events.push(ev));

    await driver.ensureSession();
    const started = await driver.startTurn({
      runId: "run_1",
      threadId: "th_1",
      model: "gpt-5-codex",
      runtimeMode: "auto-accept-edits",
      interactionMode: "plan",
      cwd: tmpDir,
      prompt: "[SCENARIO:STREAM_AND_TOOLS]",
    });

    expect(started.nativeThreadId).toBe("codex_th_1");
    const completed = await waitForEvent(events, (e) => e.kind === "run.completed");

    expect(events.some((e) => e.kind === "run.started")).toBe(true);
    expect(events.some((e) => e.kind === "reasoning.delta")).toBe(true);
    expect(events.some((e) => e.kind === "reasoning.done")).toBe(true);
    expect(
      events.some((e) => e.kind === "item.upsert" && e.data.kind === "command" && e.data.status === "completed"),
    ).toBe(true);
    expect(events.some((e) => e.kind === "item.upsert" && e.data.kind === "plan")).toBe(true);

    const text = events
      .filter((e) => e.kind === "text.delta")
      .map((e) => String(e.data.delta))
      .join("");
    expect(text).toContain("mode=on-request/workspaceWrite/plan");

    expect(completed.data.usage).toEqual({
      input_tokens: 120,
      output_tokens: 45,
      cached_input_tokens: 20,
      reasoning_tokens: 10,
      total_tokens: 165,
    });
  });

  it("handles bidirectional execCommandApproval and item/tool/requestUserInput via respondRequest", async () => {
    driver = new CodexDriver({
      binaryPath: process.execPath,
      launchArgsPrefix: [MOCK_CODEX_SCRIPT],
      workspaceRoot: tmpDir,
      processLedger: ledger,
    });

    const events: RunnerEventPayload[] = [];
    driver.setEventListener((ev) => events.push(ev));

    await driver.ensureSession();
    await driver.startTurn({
      runId: "run_req",
      threadId: "th_req",
      model: "gpt-5-codex",
      runtimeMode: "approval-required",
      interactionMode: "default",
      cwd: tmpDir,
      prompt: "[SCENARIO:APPROVAL_AND_INPUT]",
    });

    const approvalEv = await waitForEvent(
      events,
      (e) => e.kind === "request.opened" && e.data.kind === "approval",
    );
    expect(approvalEv.data.native_request_id).toBe("call_exec_1");

    await driver.respondRequest({
      requestId: "req_1",
      runId: "run_req",
      threadId: "th_req",
      nativeRequestId: "call_exec_1",
      status: "approved",
      response: { decision: "accept" },
    });

    const patchEv = await waitForEvent(
      events,
      (e) => e.kind === "request.opened" && e.data.native_request_id === "call_patch_1",
    );
    expect(patchEv.data.kind).toBe("approval");

    await driver.respondRequest({
      requestId: "req_patch",
      runId: "run_req",
      threadId: "th_req",
      nativeRequestId: "call_patch_1",
      status: "rejected",
      response: {},
    });

    const userInputEv = await waitForEvent(
      events,
      (e) => e.kind === "request.opened" && e.data.kind === "user_input",
    );
    expect(userInputEv.data.native_request_id).toBe("ask_1");

    await driver.respondRequest({
      requestId: "req_2",
      runId: "run_req",
      threadId: "th_req",
      nativeRequestId: "ask_1",
      status: "answered",
      response: { answers: { env: "staging" } },
    });

    await waitForEvent(events, (e) => e.kind === "run.completed");
    const text = events
      .filter((e) => e.kind === "text.delta")
      .map((e) => String(e.data.delta))
      .join("");
    expect(text).toContain('decision="approved"');
    expect(text).toContain('patch={"denied":{"rejection":"User declined the request."}}');
    expect(text).toContain('"env":{"answers":["staging"]}');
  });

  it("supports steerTurn, interruptTurn, unloadThread, and generateTitle", async () => {
    driver = new CodexDriver({
      binaryPath: process.execPath,
      launchArgsPrefix: [MOCK_CODEX_SCRIPT],
      workspaceRoot: tmpDir,
      processLedger: ledger,
    });

    const events: RunnerEventPayload[] = [];
    driver.setEventListener((ev) => events.push(ev));

    await driver.ensureSession();
    const started = await driver.startTurn({
      runId: "run_ctl",
      threadId: "th_ctl",
      model: "gpt-5-codex",
      runtimeMode: "auto",
      interactionMode: "default",
      cwd: tmpDir,
      prompt: "[SCENARIO:STEER_AND_INTERRUPT]",
    });

    await waitForEvent(events, (e) => e.kind === "run.started");

    await driver.steerTurn({
      runId: "run_ctl",
      threadId: "th_ctl",
      message: "Focus on edge cases",
    });
    await waitForEvent(
      events,
      (e) => e.kind === "text.delta" && String(e.data.delta).includes("STEERED:Focus on edge cases"),
    );

    await driver.interruptTurn({
      runId: "run_ctl",
      threadId: "th_ctl",
      reason: "user_stop",
    });
    await waitForEvent(events, (e) => e.kind === "run.interrupted");

    await driver.unloadThread({
      threadId: "th_ctl",
      nativeThreadId: started.nativeThreadId,
    });

    const title = await driver.generateTitle({
      threadId: "th_ctl",
      promptExcerpt: "Fix OAuth redirect bug",
      responseExcerpt: "Updated callback URL",
    });
    expect(title).toBe("Fix OAuth Redirect Bug");
  });

  it("recovers via thread/start and falls back to prompt handoff prefix when thread/resume fails and thread/inject_items returns -32601", async () => {
    driver = new CodexDriver({
      binaryPath: process.execPath,
      launchArgsPrefix: [MOCK_CODEX_SCRIPT],
      workspaceRoot: tmpDir,
      processLedger: ledger,
      extraAllowedEnv: ["MOCK_CODEX_NO_INJECT"],
      baseEnv: {
        ...process.env,
        MOCK_CODEX_NO_INJECT: "1",
      },
    });

    const events: RunnerEventPayload[] = [];
    driver.setEventListener((ev) => events.push(ev));

    await driver.ensureSession();
    const started = await driver.startTurn({
      runId: "run_handoff",
      threadId: "th_handoff",
      nativeThreadId: "nonexistent_old_thread",
      model: "gpt-5-codex",
      runtimeMode: "full-access",
      interactionMode: "default",
      cwd: tmpDir,
      prompt: "Continue the refactor",
      handoff: {
        reason: "session_lost",
        summary: "We migrated auth middleware to JWT.",
        recent_turns: [{ role: "user", content: "Migrate auth to JWT" }],
      },
    });

    expect(started.nativeThreadId).toBe("codex_th_1");
    await waitForEvent(events, (e) => e.kind === "run.completed");

    const text = events
      .filter((e) => e.kind === "text.delta")
      .map((e) => String(e.data.delta))
      .join("");
    expect(text).toContain("We migrated auth middleware to JWT.");
    expect(text).toContain("Migrate auth to JWT");
    expect(text).toContain("Continue the refactor");
  });

  it("uses thread/inject_items for handoff without duplicating summary in prompt when supported, and falls back deterministically when generateTitle exec fails", async () => {
    driver = new CodexDriver({
      binaryPath: process.execPath,
      launchArgsPrefix: [MOCK_CODEX_SCRIPT],
      workspaceRoot: tmpDir,
      processLedger: ledger,
      extraAllowedEnv: ["MOCK_CODEX_EXEC_FAIL"],
      baseEnv: {
        ...process.env,
        MOCK_CODEX_EXEC_FAIL: "1",
      },
    });

    const events: RunnerEventPayload[] = [];
    driver.setEventListener((ev) => events.push(ev));

    await driver.ensureSession();
    await driver.startTurn({
      runId: "run_inject",
      threadId: "th_inject",
      model: "gpt-5-codex",
      runtimeMode: "auto",
      interactionMode: "default",
      cwd: tmpDir,
      prompt: "Run migration check",
      handoff: {
        reason: "driver_switch",
        summary: "Switched from Claude to Codex.",
        recent_turns: [{ role: "user", content: "Check DB schema" }],
      },
    });

    await waitForEvent(events, (e) => e.kind === "run.completed");
    const text = events
      .filter((e) => e.kind === "text.delta")
      .map((e) => String(e.data.delta))
      .join("");
    expect(text).toBe("ECHO:Run migration check");

    const fallbackTitle = await driver.generateTitle({
      threadId: "th_inject",
      promptExcerpt: "# Investigate flaky CI build\nMore details here",
      responseExcerpt: "",
    });
    expect(fallbackTitle).toBe("Investigate flaky CI build");
  });

  it("rejects cross-run, cross-thread, and kind-mismatched respondRequest without unlocking another run's approval", async () => {
    driver = new CodexDriver({
      binaryPath: process.execPath,
      launchArgsPrefix: [MOCK_CODEX_SCRIPT],
      workspaceRoot: tmpDir,
      processLedger: ledger,
    });

    const events: RunnerEventPayload[] = [];
    driver.setEventListener((ev) => events.push(ev));

    await driver.ensureSession();
    await driver.startTurn({
      runId: "run_owner",
      threadId: "th_owner",
      model: "gpt-5-codex",
      runtimeMode: "approval-required",
      interactionMode: "default",
      cwd: tmpDir,
      prompt: "[SCENARIO:APPROVAL_AND_INPUT]",
    });

    await waitForEvent(
      events,
      (e) => e.kind === "request.opened" && e.data.native_request_id === "call_exec_1",
    );

    // Wrong run_id must fail
    await expect(
      driver.respondRequest({
        requestId: "r_wrong_run",
        runId: "run_other",
        threadId: "th_owner",
        nativeRequestId: "call_exec_1",
        status: "approved",
        response: { decision: "accept" },
      }),
    ).rejects.toThrow();

    // Wrong thread_id must fail
    await expect(
      driver.respondRequest({
        requestId: "r_wrong_thread",
        runId: "run_owner",
        threadId: "th_other",
        nativeRequestId: "call_exec_1",
        status: "approved",
        response: { decision: "accept" },
      }),
    ).rejects.toThrow();

    // Incompatible status ("answered" on an "approval") must fail
    await expect(
      driver.respondRequest({
        requestId: "r_wrong_status",
        runId: "run_owner",
        threadId: "th_owner",
        nativeRequestId: "call_exec_1",
        status: "answered",
        response: {},
      }),
    ).rejects.toThrow();

    // Original approval is still intact and unlocks cleanly with matching runId/threadId/status
    await driver.respondRequest({
      requestId: "r_ok_1",
      runId: "run_owner",
      threadId: "th_owner",
      nativeRequestId: "call_exec_1",
      status: "approved",
      response: { decision: "accept" },
    });
    await waitForEvent(
      events,
      (e) => e.kind === "request.opened" && e.data.native_request_id === "call_patch_1",
    );
    await driver.respondRequest({
      requestId: "r_ok_2",
      runId: "run_owner",
      threadId: "th_owner",
      nativeRequestId: "call_patch_1",
      status: "approved",
      response: { decision: "accept" },
    });
    await waitForEvent(
      events,
      (e) => e.kind === "request.opened" && e.data.native_request_id === "ask_1",
    );
    await driver.respondRequest({
      requestId: "r_ok_3",
      runId: "run_owner",
      threadId: "th_owner",
      nativeRequestId: "ask_1",
      status: "answered",
      response: { answers: { env: "prod" } },
    });
    await waitForEvent(events, (e) => e.kind === "run.completed");
  });

  it("handles fast turn/completed before turn/start resolves, deferred interrupt before nativeTurnId, failed interrupt RPC, plan default model, and transient thread/resume error", async () => {
    driver = new CodexDriver({
      binaryPath: process.execPath,
      launchArgsPrefix: [MOCK_CODEX_SCRIPT],
      workspaceRoot: tmpDir,
      processLedger: ledger,
    });

    const events: RunnerEventPayload[] = [];
    driver.setEventListener((ev) => events.push(ev));

    await driver.ensureSession();

    // 1. Fast completion BEFORE turn/start RPC returns must NOT leave the turn resurrected as active
    await driver.startTurn({
      runId: "run_fast",
      threadId: "th_fast",
      model: "gpt-5-codex",
      runtimeMode: "auto",
      interactionMode: "default",
      cwd: tmpDir,
      prompt: "[SCENARIO:FAST_COMPLETE_BEFORE_RPC_RETURN]",
    });
    await waitForEvent(events, (e) => e.run_id === "run_fast" && e.kind === "run.completed");
    // Attempting to steer the already-completed turn must reject (proving it was not resurrected)
    await expect(
      driver.steerTurn({ runId: "run_fast", threadId: "th_fast", message: "too late" }),
    ).rejects.toBeInstanceOf(SteerNotDeliveredError);

    // 2. Immediate interrupt arriving while turn/start is in-flight (no nativeTurnId yet)
    const slowStart = driver.startTurn({
      runId: "run_slow_int",
      threadId: "th_slow_int",
      model: "gpt-5-codex",
      runtimeMode: "auto",
      interactionMode: "default",
      cwd: tmpDir,
      prompt: "[SCENARIO:SLOW_TURN_START]",
    });
    // Wait briefly so thread/start finishes and turn/start is in-flight, then interrupt before nativeTurnId arrives
    await new Promise((r) => setTimeout(r, 20));
    await driver.interruptTurn({ runId: "run_slow_int", threadId: "th_slow_int" });
    await slowStart;
    await waitForEvent(events, (e) => e.run_id === "run_slow_int" && e.kind === "run.interrupted");

    // 3. Failed turn/interrupt RPC must NOT falsely mark a completed turn as interrupted
    await driver.startTurn({
      runId: "run_int_fail",
      threadId: "th_int_fail",
      model: "gpt-5-codex",
      runtimeMode: "auto",
      interactionMode: "default",
      cwd: tmpDir,
      prompt: "[SCENARIO:INTERRUPT_RPC_FAIL]",
    });
    await waitForEvent(events, (e) => e.run_id === "run_int_fail" && e.kind === "run.started");
    await expect(
      driver.interruptTurn({ runId: "run_int_fail", threadId: "th_int_fail" }),
    ).rejects.toThrow(/Interrupt rejected/);
    await waitForEvent(events, (e) => e.run_id === "run_int_fail" && e.kind === "run.completed");
    expect(events.some((e) => e.run_id === "run_int_fail" && e.kind === "run.interrupted")).toBe(
      false,
    );

    // 4. Plan mode without explicit model resolves default model from model/list and forwards selected reasoningEffort
    await driver.startTurn({
      runId: "run_plan_default",
      threadId: "th_plan_default",
      runtimeMode: "auto",
      interactionMode: "plan",
      reasoningEffort: "high",
      cwd: tmpDir,
      prompt: "[SCENARIO:PLAN_DEFAULT_MODEL]",
    });
    await waitForEvent(events, (e) => e.run_id === "run_plan_default" && e.kind === "run.completed");
    const planText = events
      .filter((e) => e.run_id === "run_plan_default" && e.kind === "text.delta")
      .map((e) => String(e.data.delta))
      .join("");
    expect(planText).toBe("PLAN_MODEL:gpt-5-codex|EFFORT:high|COLLAB_EFFORT:high");

    // 5. Transient thread/resume error (rate limit) without handoff must fail rather than reset context
    await expect(
      driver.startTurn({
        runId: "run_transient",
        threadId: "th_transient",
        nativeThreadId: "transient_rate_limit_thread",
        model: "gpt-5-codex",
        runtimeMode: "auto",
        interactionMode: "default",
        cwd: tmpDir,
        prompt: "Continue",
      }),
    ).rejects.toThrow(/Rate limit/);

    // 6. JSON-RPC -32601 Method not found on thread/resume must NOT be treated as missing thread!
    await expect(
      driver.startTurn({
        runId: "run_mnf",
        threadId: "th_mnf",
        nativeThreadId: "method_not_found_thread",
        model: "gpt-5-codex",
        runtimeMode: "auto",
        interactionMode: "default",
        cwd: tmpDir,
        prompt: "Continue",
      }),
    ).rejects.toThrow(/Method not found/);

    // 7. Rejected deferred turn/interrupt after turn/start resolves must NOT throw from startTurn or fail the live turn
    const deferredFailStart = driver.startTurn({
      runId: "run_def_int_fail",
      threadId: "th_def_int_fail",
      model: "gpt-5-codex",
      runtimeMode: "auto",
      interactionMode: "default",
      cwd: tmpDir,
      prompt: "[SCENARIO:SLOW_TURN_START_DEFERRED_INT_FAIL]",
    });
    await new Promise((r) => setTimeout(r, 15));
    await driver.interruptTurn({ runId: "run_def_int_fail", threadId: "th_def_int_fail" });
    await expect(deferredFailStart).resolves.toMatchObject({ nativeThreadId: expect.any(String) });
    await waitForEvent(events, (e) => e.run_id === "run_def_int_fail" && e.kind === "run.completed");
    expect(events.some((e) => e.run_id === "run_def_int_fail" && e.kind === "run.failed")).toBe(
      false,
    );

    // 8. Child closing stdout without exiting must fail active turn with run.failed
    await driver.startTurn({
      runId: "run_eof",
      threadId: "th_eof",
      model: "gpt-5-codex",
      runtimeMode: "auto",
      interactionMode: "default",
      cwd: tmpDir,
      prompt: "[SCENARIO:STDOUT_EOF_HANG]",
    });
    await waitForEvent(events, (e) => e.run_id === "run_eof" && e.kind === "run.failed");
  });

  it("propagates per-turn mcp_url and bmrt_ token via config override, rotates across turns, clears when omitted, and never leaks secrets into child env", async () => {
    const ledger = await ProcessLedger.create({ stateDir: path.join(tmpDir, "state-mcp") });
    driver = new CodexDriver({
      binaryPath: process.execPath,
      launchArgsPrefix: [MOCK_CODEX_SCRIPT],
      workspaceRoot: tmpDir,
      processLedger: ledger,
      baseEnv: {
        PATH: process.env.PATH,
        OPENAI_API_KEY: "sk-test-codex-mcp",
        BETTERMOST_RUNNER_TOKEN: "bmr_top_secret_must_never_leak_codex",
      },
    });

    const events: RunnerEventPayload[] = [];
    driver.setEventListener((ev) => events.push(ev));

    const token1 = "bmrt_turn1payload.signature1111111111";
    const token2 = "bmrt_turn2payload.signature2222222222";
    const mcpUrl = "https://chat.example.com/api/v4/harness/mcp";

    // Turn 1: fresh thread receives mcp_url + token1
    const started1 = await driver.startTurn({
      runId: "run_mcp_1",
      threadId: "th_mcp",
      model: "gpt-5-codex",
      runtimeMode: "auto",
      interactionMode: "default",
      cwd: tmpDir,
      prompt: "[SCENARIO:ECHO_MCP_CONFIG]",
      mcp: { url: mcpUrl, bearerToken: token1, serverName: "bettermost" },
    });
    await waitForEvent(events, (e) => e.run_id === "run_mcp_1" && e.kind === "run.completed");

    const echo1 = JSON.parse(
      events
        .filter((e) => e.run_id === "run_mcp_1" && e.kind === "text.delta")
        .map((e) => String(e.data.delta))
        .join(""),
    );
    expect(echo1.hasRunnerTokenInEnv).toBe(false);
    expect(echo1.hasBmrtInEnv).toBe(false);
    expect(echo1.mcp_servers?.bettermost).toEqual({
      url: mcpUrl,
      http_headers: { Authorization: `Bearer ${token1}` },
      enabled: true,
    });

    // Turn 2: resumed thread rotates to token2 (token1 replaced)
    await driver.startTurn({
      runId: "run_mcp_2",
      threadId: "th_mcp",
      nativeThreadId: started1.nativeThreadId,
      model: "gpt-5-codex",
      runtimeMode: "auto",
      interactionMode: "default",
      cwd: tmpDir,
      prompt: "[SCENARIO:ECHO_MCP_CONFIG]",
      mcp: { url: mcpUrl, bearerToken: token2, serverName: "bettermost" },
    });
    await waitForEvent(events, (e) => e.run_id === "run_mcp_2" && e.kind === "run.completed");

    const echo2 = JSON.parse(
      events
        .filter((e) => e.run_id === "run_mcp_2" && e.kind === "text.delta")
        .map((e) => String(e.data.delta))
        .join(""),
    );
    expect(echo2.mcp_servers?.bettermost).toEqual({
      url: mcpUrl,
      http_headers: { Authorization: `Bearer ${token2}` },
      enabled: true,
    });

    // Turn 3: resumed thread without mcp explicitly disables bettermost so token2 cannot linger
    await driver.startTurn({
      runId: "run_mcp_3",
      threadId: "th_mcp",
      nativeThreadId: started1.nativeThreadId,
      model: "gpt-5-codex",
      runtimeMode: "auto",
      interactionMode: "default",
      cwd: tmpDir,
      prompt: "[SCENARIO:ECHO_MCP_CONFIG]",
    });
    await waitForEvent(events, (e) => e.run_id === "run_mcp_3" && e.kind === "run.completed");

    const echo3 = JSON.parse(
      events
        .filter((e) => e.run_id === "run_mcp_3" && e.kind === "text.delta")
        .map((e) => String(e.data.delta))
        .join(""),
    );
    expect(echo3.mcp_servers?.bettermost).toEqual({ enabled: false });
  });

  it("wires native async compaction config, unsubscribes on toggle, and dispatches thread/compact/start with -32601 fallback", async () => {
    driver = new CodexDriver({
      binaryPath: process.execPath,
      launchArgsPrefix: [MOCK_CODEX_SCRIPT],
      workspaceRoot: tmpDir,
      processLedger: ledger,
      backgroundCompactionEnabled: false,
    });

    const events: RunnerEventPayload[] = [];
    const nativeCompactions: string[] = [];
    driver.setEventListener((e) => events.push(e));
    driver.setCompactionObserver({
      onTokenUsage: () => {},
      onNativeCompaction: (e) => nativeCompactions.push(e.threadId),
    });

    // 1. Disabled by default: config omits features.async_compaction and threshold percent.
    const started1 = await driver.startTurn({
      runId: "run_bg_1",
      threadId: "th_bg",
      runtimeMode: "full-access",
      interactionMode: "default",
      cwd: tmpDir,
      prompt: "[SCENARIO:ECHO_THREAD_CONFIG]",
    });
    await waitForEvent(events, (e) => e.run_id === "run_bg_1" && e.kind === "run.completed");
    const echo1 = JSON.parse(
      events
        .filter((e) => e.run_id === "run_bg_1" && e.kind === "text.delta")
        .map((e) => String(e.data.delta))
        .join(""),
    );
    expect(echo1.config).toBeNull();
    expect(echo1.unsubscribes).toBe(0);

    // 2. Enable background compaction: driver unsubscribes loaded thread before resuming with async compaction config!
    driver.setBackgroundCompactionEnabled(true);
    await driver.startTurn({
      runId: "run_bg_2",
      threadId: "th_bg",
      nativeThreadId: started1.nativeThreadId,
      runtimeMode: "full-access",
      interactionMode: "default",
      cwd: tmpDir,
      prompt: "[SCENARIO:ECHO_THREAD_CONFIG]",
    });
    await waitForEvent(events, (e) => e.run_id === "run_bg_2" && e.kind === "run.completed");
    const echo2 = JSON.parse(
      events
        .filter((e) => e.run_id === "run_bg_2" && e.kind === "text.delta")
        .map((e) => String(e.data.delta))
        .join(""),
    );
    expect(echo2.unsubscribes).toBe(1);
    expect(echo2.config).toEqual({
      "features.async_compaction": true,
      suppress_unstable_features_warning: true,
    });

    // 3. Bare /compact uses thread/compact/start and handles thread/compacted notification.
    await driver.startTurn({
      runId: "run_bg_compact",
      threadId: "th_bg",
      nativeThreadId: started1.nativeThreadId,
      runtimeMode: "full-access",
      interactionMode: "default",
      cwd: tmpDir,
      prompt: "/compact",
    });
    await waitForEvent(events, (e) => e.run_id === "run_bg_compact" && e.kind === "run.completed");
    expect(nativeCompactions).toContain("th_bg");
    expect(
      events.some(
        (e) =>
          e.run_id === "run_bg_compact" &&
          e.kind === "item.upsert" &&
          e.data.title === "Context compacted",
      ),
    ).toBe(true);
  });

  it("streams phase-less replies and keeps repeated untagged messages while deduplicating tagged final_answer retries", async () => {
    driver = new CodexDriver({
      binaryPath: process.execPath,
      launchArgsPrefix: [MOCK_CODEX_SCRIPT],
      workspaceRoot: tmpDir,
      processLedger: ledger,
    });

    const events: RunnerEventPayload[] = [];
    driver.setEventListener((ev) => events.push(ev));
    await driver.ensureSession();

    // 1. Non-OpenAI phase-less replies: all stream and repeated text is kept
    await driver.startTurn({
      runId: "run_phaseless",
      threadId: "th_phaseless",
      model: "custom-model",
      runtimeMode: "auto",
      interactionMode: "default",
      cwd: tmpDir,
      prompt: "[SCENARIO:PHASELESS_REPLIES]",
    });
    await waitForEvent(events, (e) => e.run_id === "run_phaseless" && e.kind === "run.completed");

    const phaselessStreamedIds = events
      .filter((e) => e.run_id === "run_phaseless" && e.kind === "text.delta")
      .map((e) => e.data.native_item_id);
    const phaselessMessages = events
      .filter((e) => e.run_id === "run_phaseless" && e.kind === "item.upsert" && e.data.kind === "text")
      .map((e) => (e.data.payload as { text?: string }).text);

    expect(phaselessStreamedIds).toEqual(["a", "b"]);
    expect(phaselessMessages).toEqual([
      "Checking the files",
      "Here is the long answer",
      "Checking the files",
    ]);

    // 2. Tagged phase: "final_answer" duplicate retry is dropped, distinct follow-up is kept
    await driver.startTurn({
      runId: "run_tagged_retry",
      threadId: "th_tagged_retry",
      model: "gpt-5-codex",
      runtimeMode: "auto",
      interactionMode: "default",
      cwd: tmpDir,
      prompt: "[SCENARIO:FINAL_ANSWER_RETRY_DEDUP]",
    });
    await waitForEvent(events, (e) => e.run_id === "run_tagged_retry" && e.kind === "run.completed");

    const retryDeltas = events
      .filter((e) => e.run_id === "run_tagged_retry" && e.kind === "text.delta")
      .map((e) => ({ id: e.data.native_item_id, delta: e.data.delta }));
    const retryItems = events
      .filter(
        (e) => e.run_id === "run_tagged_retry" && e.kind === "item.upsert" && e.data.kind === "text",
      )
      .map((e) => ({
        id: e.data.native_item_id,
        text: (e.data.payload as { text?: string }).text,
      }));

    expect(retryDeltas).toEqual([
      { id: "f1", delta: "Done." },
      { id: "f3", delta: "Updated." },
    ]);
    expect(retryItems).toEqual([
      { id: "f1", text: "Done." },
      { id: "f3", text: "Updated." },
    ]);
  });

  it("tracks steer receipts on Stop and carries unread steers into restarts without duplicating delivered or rejected steers", async () => {
    driver = new CodexDriver({
      binaryPath: process.execPath,
      launchArgsPrefix: [MOCK_CODEX_SCRIPT],
      workspaceRoot: tmpDir,
      processLedger: ledger,
      extraAllowedEnv: ["MOCK_CODEX_VERSION"],
      baseEnv: {
        ...process.env,
        MOCK_CODEX_VERSION: "0.170.0",
      },
    });

    const events: RunnerEventPayload[] = [];
    driver.setEventListener((ev) => events.push(ev));
    await driver.ensureSession();

    // 1. Steer acknowledged by userMessage BEFORE Stop is NOT unread and NOT carried forward
    const recStart = await driver.startTurn({
      runId: "run_steer_rec",
      threadId: "th_steer_rec",
      model: "gpt-5-codex",
      runtimeMode: "auto",
      interactionMode: "default",
      cwd: tmpDir,
      prompt: "[SCENARIO:STEER_RECEIPTS_RECORDED]",
    });
    await waitForEvent(events, (e) => e.run_id === "run_steer_rec" && e.kind === "run.started");
    await driver.steerTurn({
      runId: "run_steer_rec",
      threadId: "th_steer_rec",
      message: "Already delivered steer",
    });
    await driver.interruptTurn({ runId: "run_steer_rec", threadId: "th_steer_rec" });
    const recInterrupted = await waitForEvent(
      events,
      (e) => e.run_id === "run_steer_rec" && e.kind === "run.interrupted",
    );
    expect(recInterrupted.data.unread_steers).toBeUndefined();

    await driver.startTurn({
      runId: "run_steer_rec_next",
      threadId: "th_steer_rec",
      nativeThreadId: recStart.nativeThreadId,
      model: "gpt-5-codex",
      runtimeMode: "auto",
      interactionMode: "default",
      cwd: tmpDir,
      prompt: "[SCENARIO:ECHO_WITH_RECEIPT] Fresh follow-up",
    });
    await waitForEvent(events, (e) => e.run_id === "run_steer_rec_next" && e.kind === "run.completed");
    const recNextText = events
      .filter((e) => e.run_id === "run_steer_rec_next" && e.kind === "text.delta")
      .map((e) => String(e.data.delta))
      .join("");
    expect(recNextText).not.toContain("Already delivered steer");
    expect(recNextText).toContain("Fresh follow-up");

    // 2. Steer NOT recorded before Stop is reported as unread and carried into next turn once
    const unreadStart = await driver.startTurn({
      runId: "run_steer_unread",
      threadId: "th_steer_unread",
      model: "gpt-5-codex",
      runtimeMode: "auto",
      interactionMode: "default",
      cwd: tmpDir,
      prompt: "[SCENARIO:STEER_RECEIPTS_UNREAD]",
    });
    await waitForEvent(events, (e) => e.run_id === "run_steer_unread" && e.kind === "run.started");
    await driver.steerTurn({
      runId: "run_steer_unread",
      threadId: "th_steer_unread",
      message: "Dropped by Stop",
    });
    await driver.interruptTurn({ runId: "run_steer_unread", threadId: "th_steer_unread" });
    const unreadInterrupted = await waitForEvent(
      events,
      (e) => e.run_id === "run_steer_unread" && e.kind === "run.interrupted",
    );
    expect(unreadInterrupted.data.unread_steers).toEqual([
      expect.objectContaining({ message: "Dropped by Stop" }),
    ]);

    await driver.startTurn({
      runId: "run_steer_carry",
      threadId: "th_steer_unread",
      nativeThreadId: unreadStart.nativeThreadId,
      model: "gpt-5-codex",
      runtimeMode: "auto",
      interactionMode: "default",
      cwd: tmpDir,
      prompt: "[SCENARIO:ECHO_WITH_RECEIPT] Next turn",
    });
    await waitForEvent(events, (e) => e.run_id === "run_steer_carry" && e.kind === "run.completed");
    const carryText = events
      .filter((e) => e.run_id === "run_steer_carry" && e.kind === "text.delta")
      .map((e) => String(e.data.delta))
      .join("");
    expect(carryText).toBe("PROMPT:Dropped by Stop\n\n[SCENARIO:ECHO_WITH_RECEIPT] Next turn");

    // Confirmed by userMessage receipt -> Turn 3 does NOT carry it again
    await driver.startTurn({
      runId: "run_steer_after_confirm",
      threadId: "th_steer_unread",
      nativeThreadId: unreadStart.nativeThreadId,
      model: "gpt-5-codex",
      runtimeMode: "auto",
      interactionMode: "default",
      cwd: tmpDir,
      prompt: "[SCENARIO:ECHO_WITH_RECEIPT] Third turn",
    });
    await waitForEvent(
      events,
      (e) => e.run_id === "run_steer_after_confirm" && e.kind === "run.completed",
    );
    const thirdText = events
      .filter((e) => e.run_id === "run_steer_after_confirm" && e.kind === "text.delta")
      .map((e) => String(e.data.delta))
      .join("");
    expect(thirdText).toBe("PROMPT:[SCENARIO:ECHO_WITH_RECEIPT] Third turn");

    // 3. Rejected turn/steer RPC is NOT tracked as unread
    await driver.startTurn({
      runId: "run_steer_rej",
      threadId: "th_steer_rej",
      model: "gpt-5-codex",
      runtimeMode: "auto",
      interactionMode: "default",
      cwd: tmpDir,
      prompt: "[SCENARIO:STEER_RECEIPTS_REJECT]",
    });
    await waitForEvent(events, (e) => e.run_id === "run_steer_rej" && e.kind === "run.started");
    await expect(
      driver.steerTurn({
        runId: "run_steer_rej",
        threadId: "th_steer_rej",
        message: "Rejected steer",
      }),
    ).rejects.toMatchObject({
      name: "SteerNotDeliveredError",
      message: expect.stringMatching(/Steer rejected/),
    });
    await driver.interruptTurn({ runId: "run_steer_rej", threadId: "th_steer_rej" });
    const rejInterrupted = await waitForEvent(
      events,
      (e) => e.run_id === "run_steer_rej" && e.kind === "run.interrupted",
    );
    expect(rejInterrupted.data.unread_steers).toBeUndefined();

    // 4. Unread steer survives app-server crash and is carried into the restarted session
    await driver.startTurn({
      runId: "run_steer_crash",
      threadId: "th_steer_crash",
      model: "gpt-5-codex",
      runtimeMode: "auto",
      interactionMode: "default",
      cwd: tmpDir,
      prompt: "[SCENARIO:STEER_CRASH]",
    });
    await waitForEvent(events, (e) => e.run_id === "run_steer_crash" && e.kind === "run.started");
    await driver.steerTurn({
      runId: "run_steer_crash",
      threadId: "th_steer_crash",
      message: "Carry across crash",
    });
    const crashFailed = await waitForEvent(
      events,
      (e) => e.run_id === "run_steer_crash" && e.kind === "run.failed",
    );
    expect(crashFailed.data.unread_steers).toEqual([
      expect.objectContaining({ message: "Carry across crash" }),
    ]);

    await driver.startTurn({
      runId: "run_steer_recovered",
      threadId: "th_steer_crash",
      model: "gpt-5-codex",
      runtimeMode: "auto",
      interactionMode: "default",
      cwd: tmpDir,
      prompt: "[SCENARIO:ECHO_WITH_RECEIPT] After restart",
    });
    await waitForEvent(
      events,
      (e) => e.run_id === "run_steer_recovered" && e.kind === "run.completed",
    );
    const recoveredText = events
      .filter((e) => e.run_id === "run_steer_recovered" && e.kind === "text.delta")
      .map((e) => String(e.data.delta))
      .join("");
    expect(recoveredText).toBe("PROMPT:Carry across crash\n\n[SCENARIO:ECHO_WITH_RECEIPT] After restart");
  });

  it.each([
    { next: "after the rejection", undelivered: true, prompt: "PROMPT:[SCENARIO:ECHO_WITH_RECEIPT] Next" },
    { next: "before the rejection", undelivered: false, prompt: "PROMPT:Late steer\n\n[SCENARIO:ECHO_WITH_RECEIPT] Next" },
  ])("delivers a steer rejected after its turn ended once when the next turn starts $next", async ({ undelivered, prompt }) => {
    driver = new CodexDriver({
      binaryPath: process.execPath,
      launchArgsPrefix: [MOCK_CODEX_SCRIPT],
      workspaceRoot: tmpDir,
      processLedger: ledger,
      extraAllowedEnv: ["MOCK_CODEX_VERSION"],
      baseEnv: { ...process.env, MOCK_CODEX_VERSION: "0.170.0" },
    });
    const events: RunnerEventPayload[] = [];
    driver.setEventListener((ev) => events.push(ev));
    const run = { threadId: "th_late", model: "gpt-5-codex", runtimeMode: "auto", interactionMode: "default", cwd: tmpDir } as const;
    const started = await driver.startTurn({ ...run, runId: "run_late", prompt: "[SCENARIO:STEER_LATE_REJECT]" });
    await waitForEvent(events, (e) => e.run_id === "run_late" && e.kind === "run.started");
    const rejection = driver
      .steerTurn({ runId: "run_late", threadId: "th_late", message: "Late steer" })
      .then(() => undefined, (err: Error) => err);
    await waitForEvent(events, (e) => e.run_id === "run_late" && e.kind === "run.failed");
    if (undelivered) await rejection;
    await driver.startTurn({
      ...run,
      runId: "run_next",
      nativeThreadId: started.nativeThreadId,
      prompt: "[SCENARIO:ECHO_WITH_RECEIPT] Next",
    });
    await waitForEvent(events, (e) => e.run_id === "run_next" && e.kind === "run.completed");
    const text = events
      .filter((e) => e.run_id === "run_next" && e.kind === "text.delta")
      .map((e) => String(e.data.delta))
      .join("");
    expect(text).toBe(prompt);
    expect((await rejection)?.name === "SteerNotDeliveredError").toBe(undelivered);
  });

  it.each([
    {
      name: "account-unavailable",
      rateLimitMode: "unavailable",
      expectedCode: "provider_error",
      expectedClass: "provider_error",
      expectPrefix: true,
    },
    {
      name: "expired-snapshot",
      rateLimitMode: "unavailable",
      expectedCode: "provider_error",
      expectedClass: "provider_error",
      expectPrefix: true,
    },
    {
      name: "exhausted-account",
      rateLimitMode: "exhausted",
      expectedCode: "usage_limit",
      expectedClass: "usage_limit",
      expectedResetAt: "2033-05-19T07:20:00.000Z",
      expectPrefix: false,
    },
    {
      name: "quota-message",
      rateLimitMode: "unavailable",
      expectedCode: "usage_limit",
      expectedClass: "usage_limit",
      expectPrefix: false,
    },
    {
      name: "retry-exhaustion",
      rateLimitMode: "unavailable",
      expectedCode: "usage_limit",
      expectedClass: "usage_limit",
      expectPrefix: false,
    },
  ])("classifies stalled 429 retry correctly ($name)", async (tc) => {
    driver = new CodexDriver({
      binaryPath: process.execPath,
      launchArgsPrefix: [MOCK_CODEX_SCRIPT],
      workspaceRoot: tmpDir,
      processLedger: ledger,
      providerRetryTimeoutMs: 60,
      extraAllowedEnv: ["MOCK_CODEX_RATE_LIMIT_MODE"],
      baseEnv: {
        ...process.env,
        MOCK_CODEX_RATE_LIMIT_MODE: tc.rateLimitMode,
      },
    });

    const events: RunnerEventPayload[] = [];
    driver.setEventListener((ev) => events.push(ev));
    await driver.ensureSession();

    await driver.startTurn({
      runId: `run_429_${tc.name}`,
      threadId: `th_429_${tc.name}`,
      model: "gpt-5-codex",
      runtimeMode: "auto",
      interactionMode: "default",
      cwd: tmpDir,
      prompt: `[SCENARIO:STALLED_429:${tc.name}]`,
    });

    const failed = await waitForEvent(
      events,
      (e) => e.run_id === `run_429_${tc.name}` && e.kind === "run.failed",
    );
    expect(failed.data.error_code).toBe(tc.expectedCode);
    expect(failed.data.error_class).toBe(tc.expectedClass);
    if (tc.expectPrefix) {
      expect(String(failed.data.error_message)).toContain(
        "The provider rate-limited the request and the retry timed out.",
      );
    }
    if (tc.expectedResetAt) {
      expect(failed.data.reset_at).toBe(tc.expectedResetAt);
    }
  });

  it("prevents late token usage snapshots from double-counting and strips ANSI escapes from hook warnings", async () => {
    driver = new CodexDriver({
      binaryPath: process.execPath,
      launchArgsPrefix: [MOCK_CODEX_SCRIPT],
      workspaceRoot: tmpDir,
      processLedger: ledger,
    });

    const events: RunnerEventPayload[] = [];
    driver.setEventListener((ev) => events.push(ev));
    await driver.ensureSession();

    // 1. Late previous-turn usage notification must not double-count current turn usage
    await driver.startTurn({
      runId: "run_usage_dedup",
      threadId: "th_usage_dedup",
      model: "gpt-5-codex",
      runtimeMode: "auto",
      interactionMode: "default",
      cwd: tmpDir,
      prompt: "[SCENARIO:LATE_USAGE_DEDUP]",
    });
    const usageDone = await waitForEvent(
      events,
      (e) => e.run_id === "run_usage_dedup" && e.kind === "run.completed",
    );
    expect(usageDone.data.usage).toEqual({
      input_tokens: 70,
      cached_input_tokens: 35,
      output_tokens: 9,
      reasoning_tokens: 0,
      total_tokens: 79,
    });

    // 2. Hook warning ANSI escapes are stripped
    await driver.startTurn({
      runId: "run_hook_ansi",
      threadId: "th_hook_ansi",
      model: "gpt-5-codex",
      runtimeMode: "auto",
      interactionMode: "default",
      cwd: tmpDir,
      prompt: "[SCENARIO:HOOK_WARNING_ANSI]",
    });
    await waitForEvent(events, (e) => e.run_id === "run_hook_ansi" && e.kind === "run.completed");
    const hookItem = events.find(
      (e) => e.run_id === "run_hook_ansi" && e.kind === "item.upsert" && e.data.kind === "annotation",
    );
    expect(hookItem).toBeDefined();
    expect((hookItem?.data.payload as { message?: string }).message).toBe(
      "[catellect] main* +25 -1 ?3",
    );
    expect(String((hookItem?.data.payload as { message?: string }).message)).not.toContain("\u001b");
  });

  it("records and uses the model Codex resumed on after a model switch over an older thread/settings/updated", async () => {
    driver = new CodexDriver({
      binaryPath: process.execPath,
      launchArgsPrefix: [MOCK_CODEX_SCRIPT],
      workspaceRoot: tmpDir,
      processLedger: ledger,
    });

    const events: RunnerEventPayload[] = [];
    driver.setEventListener((ev) => events.push(ev));
    await driver.ensureSession();

    // Turn 1 runs on gpt-6-luna (and emits thread/settings/updated for gpt-6-luna)
    const started1 = await driver.startTurn({
      runId: "run_model_1",
      threadId: "th_model_switch",
      model: "gpt-6-luna",
      runtimeMode: "auto",
      interactionMode: "default",
      cwd: tmpDir,
      prompt: "[SCENARIO:MODEL_SETTINGS_UPDATE]",
    });
    const completed1 = await waitForEvent(
      events,
      (e) => e.run_id === "run_model_1" && e.kind === "run.completed",
    );
    expect(completed1.data.model).toBe("gpt-6-luna");

    // Turn 2 resumes the same thread with model switched to gpt-5.4 (no thread/settings/updated emitted)
    await driver.startTurn({
      runId: "run_model_2",
      threadId: "th_model_switch",
      nativeThreadId: started1.nativeThreadId,
      model: "gpt-5.4",
      runtimeMode: "auto",
      interactionMode: "default",
      cwd: tmpDir,
      prompt: "[SCENARIO:ECHO_TURN_MODEL]",
    });
    const startedEv2 = await waitForEvent(
      events,
      (e) => e.run_id === "run_model_2" && e.kind === "run.started",
    );
    const completed2 = await waitForEvent(
      events,
      (e) => e.run_id === "run_model_2" && e.kind === "run.completed",
    );
    const text2 = events
      .filter((e) => e.run_id === "run_model_2" && e.kind === "text.delta")
      .map((e) => String(e.data.delta))
      .join("");
    expect(startedEv2.data.model).toBe("gpt-5.4");
    expect(completed2.data.model).toBe("gpt-5.4");
    expect(text2).toBe("TURN_MODEL:gpt-5.4");

    // Turn 3 resumes without passing model explicitly: uses the resumed thread model from thread/resume
    await driver.startTurn({
      runId: "run_model_3",
      threadId: "th_model_switch",
      nativeThreadId: started1.nativeThreadId,
      runtimeMode: "auto",
      interactionMode: "default",
      cwd: tmpDir,
      prompt: "[SCENARIO:ECHO_TURN_MODEL]",
    });
    const completed3 = await waitForEvent(
      events,
      (e) => e.run_id === "run_model_3" && e.kind === "run.completed",
    );
    const text3 = events
      .filter((e) => e.run_id === "run_model_3" && e.kind === "text.delta")
      .map((e) => String(e.data.delta))
      .join("");
    expect(completed3.data.model).toBe("gpt-5.4");
    expect(text3).toBe("TURN_MODEL:gpt-5.4");
  });

  it("reports the session as lost when Codex names the rejected audio only in the error before a generic failed turn", async () => {
    driver = new CodexDriver({
      binaryPath: process.execPath,
      launchArgsPrefix: [MOCK_CODEX_SCRIPT],
      workspaceRoot: tmpDir,
      processLedger: ledger,
    });
    const events: RunnerEventPayload[] = [];
    driver.setEventListener((ev) => events.push(ev));
    await driver.startTurn({
      runId: "run_audio",
      threadId: "th_audio",
      model: "gpt-5-codex",
      runtimeMode: "auto",
      interactionMode: "default",
      cwd: tmpDir,
      prompt: "[SCENARIO:AUDIO_REJECTED]",
    });
    const failed = await waitForEvent(events, (e) => e.kind === "run.failed");
    expect(failed.data).toMatchObject({
      error_code: "session_lost",
      error_message: "The turn failed",
    });
  });

  it("stops idle codex app-server via releaseIdleSession, waits for thread/closed before resume, and resumes seamlessly without session_lost", async () => {
    const pidLogPath = path.join(tmpDir, "codex-pids.log");
    const stateFile = path.join(tmpDir, "codex-state.json");
    driver = new CodexDriver({
      binaryPath: process.execPath,
      launchArgsPrefix: [MOCK_CODEX_SCRIPT],
      workspaceRoot: tmpDir,
      processLedger: ledger,
      extraAllowedEnv: ["MOCK_CODEX_PID_LOG", "MOCK_CODEX_STATE_FILE", "MOCK_CODEX_DELAYED_CLOSE"],
      baseEnv: {
        ...process.env,
        MOCK_CODEX_PID_LOG: pidLogPath,
        MOCK_CODEX_STATE_FILE: stateFile,
        MOCK_CODEX_DELAYED_CLOSE: "1",
      },
    });

    const events: RunnerEventPayload[] = [];
    driver.setEventListener((ev) => events.push(ev));

    // Turn 1 starts codex app-server #1
    const started1 = await driver.startTurn({
      runId: "run_idle_c1",
      threadId: "th_idle_c",
      model: "gpt-5-codex",
      runtimeMode: "auto",
      interactionMode: "default",
      cwd: tmpDir,
      prompt: "First turn",
    });
    expect(started1.nativeThreadId).toBe("codex_th_1");
    await waitForEvent(events, (e) => e.run_id === "run_idle_c1" && e.kind === "run.completed");

    // 1. Thread-level idle unload returns { status: "unsubscribed" } and emits thread/closed 50ms later;
    //    immediate Turn 2 must wait for thread/closed and resume seamlessly without "thread is closing" error!
    await driver.unloadThread({
      threadId: "th_idle_c",
      nativeThreadId: started1.nativeThreadId,
      reason: "idle_timeout",
    });
    const started2 = await driver.startTurn({
      runId: "run_idle_c2",
      threadId: "th_idle_c",
      nativeThreadId: started1.nativeThreadId,
      model: "gpt-5-codex",
      runtimeMode: "auto",
      interactionMode: "default",
      cwd: tmpDir,
      prompt: "Immediate resume after unsubscribe",
    });
    expect(started2.nativeThreadId).toBe(started1.nativeThreadId);
    await waitForEvent(events, (e) => e.run_id === "run_idle_c2" && e.kind === "run.completed");

    // 2. Full idle daemon release stops codex app-server #1 cleanly
    const pidsBefore = (await fs.readFile(pidLogPath, "utf8")).trim().split(/\r?\n/).map(Number);
    expect(pidsBefore).toHaveLength(1);
    const pid1 = pidsBefore[0]!;
    expect(() => process.kill(pid1, 0)).not.toThrow();

    const released = await driver.releaseIdleSession();
    expect(released).toBe(true);
    expect(() => process.kill(pid1, 0)).toThrow();

    // 3. Turn 3 spawns a fresh codex app-server #2 and resumes the persisted nativeThreadId seamlessly (NO session_lost!)
    const started3 = await driver.startTurn({
      runId: "run_idle_c3",
      threadId: "th_idle_c",
      nativeThreadId: started1.nativeThreadId,
      model: "gpt-5-codex",
      runtimeMode: "auto",
      interactionMode: "default",
      cwd: tmpDir,
      prompt: "Resume after app-server stopped",
    });
    expect(started3.nativeThreadId).toBe(started1.nativeThreadId);
    const run3Started = await waitForEvent(
      events,
      (e) => e.run_id === "run_idle_c3" && e.kind === "run.started",
    );
    expect(run3Started.data.session_lost).toBeUndefined();
    await waitForEvent(events, (e) => e.run_id === "run_idle_c3" && e.kind === "run.completed");

    const pidsAfter = (await fs.readFile(pidLogPath, "utf8")).trim().split(/\r?\n/).map(Number);
    expect(pidsAfter).toHaveLength(2);
    expect(pidsAfter[1]).not.toBe(pid1);
  });

  it("defers idle codex app-server release while an agent-spawned dev server is listening, then releases after it stops", async () => {
    const pidLogPath = path.join(tmpDir, "codex-dev-pids.log");
    driver = new CodexDriver({
      binaryPath: process.execPath,
      launchArgsPrefix: [MOCK_CODEX_SCRIPT],
      workspaceRoot: tmpDir,
      processLedger: ledger,
      extraAllowedEnv: ["MOCK_CODEX_PID_LOG"],
      baseEnv: {
        ...process.env,
        MOCK_CODEX_PID_LOG: pidLogPath,
      },
    });

    const events: RunnerEventPayload[] = [];
    driver.setEventListener((ev) => events.push(ev));

    await driver.startTurn({
      runId: "run_dev_1",
      threadId: "th_dev",
      model: "gpt-5-codex",
      runtimeMode: "full-access",
      interactionMode: "default",
      cwd: tmpDir,
      prompt: "[SCENARIO:SPAWN_DEV_SERVER]",
    });
    await waitForEvent(events, (e) => e.run_id === "run_dev_1" && e.kind === "run.completed");

    const devText = events
      .filter((e) => e.run_id === "run_dev_1" && e.kind === "text.delta")
      .map((e) => String(e.data.delta))
      .join("");
    const devInfo = JSON.parse(devText.replace(/^DEV_SERVER:/, "")) as { pid: number; port: number };

    try {
      // Dev server is listening -> releaseIdleSession MUST defer and keep both processes alive!
      expect(await driver.hasPendingBackgroundWork()).toBe(true);
      expect(await driver.releaseIdleSession()).toBe(false);
      expect(() => process.kill(devInfo.pid, 0)).not.toThrow();

      // Stop dev server -> once gone, releaseIdleSession stops codex app-server cleanly
      process.kill(devInfo.pid, "SIGTERM");
      const deadline = Date.now() + 3_000;
      while (Date.now() < deadline && (await driver.hasPendingBackgroundWork())) {
        await new Promise((r) => setTimeout(r, 50));
      }
      expect(await driver.hasPendingBackgroundWork()).toBe(false);
      expect(await driver.releaseIdleSession()).toBe(true);

      const serverPid = Number((await fs.readFile(pidLogPath, "utf8")).trim().split(/\r?\n/)[0]);
      expect(() => process.kill(serverPid, 0)).toThrow();
    } finally {
      try {
        process.kill(devInfo.pid, "SIGKILL");
      } catch {
        // already exited
      }
    }
  });

  it("prepareForUpdate stops idle codex app-server so subsequent turns launch fresh", async () => {
    const prepLedger = await ProcessLedger.create({ stateDir: path.join(tmpDir, "state-prep") });
    const spawnedPids: number[] = [];
    const origSpawn = prepLedger.spawn.bind(prepLedger);
    prepLedger.spawn = async (...args) => {
      const handle = await origSpawn(...args);
      spawnedPids.push(handle.pgid);
      return handle;
    };

    driver = new CodexDriver({
      binaryPath: process.execPath,
      launchArgsPrefix: [MOCK_CODEX_SCRIPT],
      workspaceRoot: tmpDir,
      processLedger: prepLedger,
      baseEnv: { PATH: process.env.PATH, OPENAI_API_KEY: "sk-test-codex" },
    });

    await driver.ensureSession();
    expect(driver.hasActiveTurns()).toBe(false);
    expect(spawnedPids).toHaveLength(1);
    const firstPid = spawnedPids[0]!;
    expect(() => process.kill(firstPid, 0)).not.toThrow();

    await driver.prepareForUpdate();
    expect(() => process.kill(firstPid, 0)).toThrow();

    // Subsequent probe spawns a fresh app-server process cleanly.
    const snap = await driver.probe();
    expect(snap.status).toBe("ready");
    expect(spawnedPids).toHaveLength(2);
    expect(spawnedPids[1]).not.toBe(firstPid);
  });
});

describe("Codex token usage & ANSI helpers", () => {
  it("preserves prior turn usage when compaction resets cumulative counters mid-turn", () => {
    const state = makeCodexTurnTokenUsageState();
    state.activeTurnId = "turn_1";

    accumulateCodexTurnTokenUsage(state, "turn_1", {
      total: { inputTokens: 100, cachedInputTokens: 40, outputTokens: 20, reasoningOutputTokens: 5 },
      last: { inputTokens: 100, cachedInputTokens: 40, outputTokens: 20, reasoningOutputTokens: 5 },
    });
    // Compaction resets cumulative counters below baseline -> falls back to `last` delta
    accumulateCodexTurnTokenUsage(state, "turn_1", {
      total: { inputTokens: 30, cachedInputTokens: 10, outputTokens: 8, reasoningOutputTokens: 2 },
      last: { inputTokens: 30, cachedInputTokens: 10, outputTokens: 8, reasoningOutputTokens: 2 },
    });

    expect(completeCodexTurnTokenUsage(state, "turn_1")).toEqual({
      input_tokens: 130,
      cached_input_tokens: 50,
      output_tokens: 28,
      reasoning_tokens: 7,
      total_tokens: 158,
    });
  });

  it("strips CSI, OSC, and charset terminal escape sequences", () => {
    expect(
      stripTerminalEscapes(
        "\u001b[1m\u001b[38;2;166;227;161m[catellect]\u001b[0m \u001b(B\u001b]8;;https://example.com\u0007link\u001b]8;;\u0007",
      ),
    ).toBe("[catellect] link");
  });

  it("requests 85% table async compaction on Codex >= 0.163.0 with default compact limit, and falls back on prerelease or custom limit", async () => {
    const runWithEnv = async (extraEnv: Record<string, string>) => {
      const localTmp = await fs.mkdtemp(path.join(os.tmpdir(), "bm-codex-bg85-"));
      const localLedger = await ProcessLedger.create({ stateDir: path.join(localTmp, "state") });
      const d = new CodexDriver({
        binaryPath: process.execPath,
        launchArgsPrefix: [MOCK_CODEX_SCRIPT],
        codexHome: path.join(localTmp, "codex-home"),
        workspaceRoot: localTmp,
        processLedger: localLedger,
        backgroundCompactionEnabled: true,
        baseEnv: { ...process.env, ...extraEnv },
        extraAllowedEnv: ["MOCK_CODEX_VERSION", "MOCK_CODEX_COMPACT_LIMIT"],
      });
      try {
        const events: RunnerEventPayload[] = [];
        d.setEventListener((e) => events.push(e));
        await d.startTurn({
          runId: "run_cfg",
          threadId: "th_cfg",
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: localTmp,
          prompt: "[SCENARIO:ECHO_THREAD_CONFIG]",
        });
        await waitForEvent(events, (e) => e.run_id === "run_cfg" && e.kind === "run.completed");
        return JSON.parse(
          events
            .filter((e) => e.run_id === "run_cfg" && e.kind === "text.delta")
            .map((e) => String(e.data.delta))
            .join(""),
        ).config;
      } finally {
        await d.shutdown();
        await fs.rm(localTmp, { recursive: true, force: true });
      }
    };

    expect(await runWithEnv({ MOCK_CODEX_VERSION: "0.163.0" })).toEqual({
      "features.async_compaction": {
        enabled: true,
        model_async_compact_threshold_percent: 85,
      },
      suppress_unstable_features_warning: true,
    });
    expect(await runWithEnv({ MOCK_CODEX_VERSION: "0.163.0-alpha.1" })).toEqual({
      "features.async_compaction": true,
      suppress_unstable_features_warning: true,
    });
    expect(
      await runWithEnv({ MOCK_CODEX_VERSION: "0.164.0", MOCK_CODEX_COMPACT_LIMIT: "120000" }),
    ).toEqual({
      "features.async_compaction": true,
      suppress_unstable_features_warning: true,
    });
  });

  it("formats added, deleted, and moved Codex fileChange items with Git mode and rename headers", async () => {
    const localTmp = await fs.mkdtemp(path.join(os.tmpdir(), "bm-codex-fc-"));
    const localLedger = await ProcessLedger.create({ stateDir: path.join(localTmp, "state") });
    const d = new CodexDriver({
      binaryPath: process.execPath,
      launchArgsPrefix: [MOCK_CODEX_SCRIPT],
      codexHome: path.join(localTmp, "codex-home"),
      workspaceRoot: localTmp,
      processLedger: localLedger,
      baseEnv: { ...process.env },
    });
    try {
      const events: RunnerEventPayload[] = [];
      d.setEventListener((e) => events.push(e));
      await d.startTurn({
        runId: "run_fc",
        threadId: "th_fc",
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: localTmp,
        prompt: "[SCENARIO:FILE_CHANGES]",
      });
      await waitForEvent(events, (e) => e.run_id === "run_fc" && e.kind === "run.completed");

      const items = events.filter((e) => e.kind === "item.upsert");
      const addItem = items.find((e) => e.data.native_item_id === "fc_add")!;
      const delItem = items.find((e) => e.data.native_item_id === "fc_del")!;
      const moveItem = items.find((e) => e.data.native_item_id === "fc_move")!;

      expect(addItem.data.title).toBe("Create src/new.ts");
      expect((addItem.data.payload as Record<string, unknown>).operation).toBe("add");
      expect(String((addItem.data.payload as Record<string, unknown>).diff)).toContain(
        "new file mode 100644\n--- /dev/null\n+++ b/src/new.ts",
      );

      expect(delItem.data.title).toBe("Delete src/old.ts");
      expect((delItem.data.payload as Record<string, unknown>).operation).toBe("delete");
      expect(String((delItem.data.payload as Record<string, unknown>).diff)).toContain(
        "deleted file mode 100644\n--- a/src/old.ts\n+++ /dev/null",
      );

      expect(moveItem.data.title).toBe("Move src/before.ts -> src/after.ts");
      expect((moveItem.data.payload as Record<string, unknown>).old_path).toBe("src/before.ts");
      expect(String((moveItem.data.payload as Record<string, unknown>).diff)).toContain(
        "similarity index 100%\nrename from src/before.ts\nrename to src/after.ts",
      );
    } finally {
      await d.shutdown();
      await fs.rm(localTmp, { recursive: true, force: true });
    }
  });

  it("keeps pending turn bindable when turn/start omits turn.id and delivers all items and text", async () => {
    const localTmp = await fs.mkdtemp(path.join(os.tmpdir(), "bm-codex-missing-tid-"));
    const localLedger = await ProcessLedger.create({ stateDir: path.join(localTmp, "state") });
    const d = new CodexDriver({
      binaryPath: process.execPath,
      launchArgsPrefix: [MOCK_CODEX_SCRIPT],
      workspaceRoot: localTmp,
      processLedger: localLedger,
    });
    try {
      const events: RunnerEventPayload[] = [];
      d.setEventListener((e) => events.push(e));
      await d.startTurn({
        runId: "run_missing_tid",
        threadId: "th_missing_tid",
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: localTmp,
        prompt: "[SCENARIO:TURN_START_MISSING_TURN_ID]",
      });
      await waitForEvent(events, (e) => e.run_id === "run_missing_tid" && e.kind === "run.completed");

      const text = events
        .filter((e) => e.kind === "text.delta")
        .map((e) => String(e.data.delta))
        .join("");
      expect(text).toBe("Answer after missing turn.id");
      expect(
        events.some((e) => e.kind === "item.upsert" && e.data.native_item_id === "cmd_missing"),
      ).toBe(true);
      expect(
        events.some((e) => e.kind === "item.upsert" && e.data.native_item_id === "msg_missing"),
      ).toBe(true);
    } finally {
      await d.shutdown();
      await fs.rm(localTmp, { recursive: true, force: true });
    }
  });

  it("rebinds to authoritative turnId returned by turn/start and drops stray foreign notifications with warning", async () => {
    const localTmp = await fs.mkdtemp(path.join(os.tmpdir(), "bm-codex-rebind-"));
    const localLedger = await ProcessLedger.create({ stateDir: path.join(localTmp, "state") });
    const logs: Array<{ level: string; message: string; meta?: Record<string, unknown> }> = [];
    const d = new CodexDriver({
      binaryPath: process.execPath,
      launchArgsPrefix: [MOCK_CODEX_SCRIPT],
      workspaceRoot: localTmp,
      processLedger: localLedger,
      log: (level, message, meta) => logs.push({ level, message, ...(meta ? { meta } : {}) }),
    });
    try {
      const events: RunnerEventPayload[] = [];
      d.setEventListener((e) => events.push(e));
      const started = await d.startTurn({
        runId: "run_rebind",
        threadId: "th_rebind",
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: localTmp,
        prompt: "[SCENARIO:MISMATCHED_TURN_ID_REBIND]",
      });
      await waitForEvent(events, (e) => e.run_id === "run_rebind" && e.kind === "run.completed");

      const text = events
        .filter((e) => e.kind === "text.delta")
        .map((e) => String(e.data.delta))
        .join("");
      expect(text).toBe("Rebound answer");
      expect(text).not.toContain("STRAY_SHOULD_DROP");
      expect(
        events.some((e) => e.kind === "item.upsert" && e.data.native_item_id === "cmd_rebound"),
      ).toBe(true);
      expect(started.nativeTurnId).toBeTruthy();
      expect(
        logs.some(
          (l) =>
            l.level === "warn" &&
            l.message.includes("rebinding to authoritative turnId") &&
            l.meta?.previousTurnId === "foreign_turn_999" &&
            l.meta?.authoritativeTurnId === started.nativeTurnId,
        ),
      ).toBe(true);
      expect(
        logs.some(
          (l) =>
            l.level === "warn" &&
            l.meta?.method === "item/agentMessage/delta" &&
            l.meta?.receivedTurnId === "foreign_turn_999" &&
            l.meta?.activeTurnId === started.nativeTurnId,
        ),
      ).toBe(true);
    } finally {
      await d.shutdown();
      await fs.rm(localTmp, { recursive: true, force: true });
    }
  });

  it("prevents stale notifications from a settled turn from hijacking or completing the next turn", async () => {
    const localTmp = await fs.mkdtemp(path.join(os.tmpdir(), "bm-codex-settled-"));
    const localLedger = await ProcessLedger.create({ stateDir: path.join(localTmp, "state") });
    const logs: Array<{ level: string; message: string; meta?: Record<string, unknown> }> = [];
    const d = new CodexDriver({
      binaryPath: process.execPath,
      launchArgsPrefix: [MOCK_CODEX_SCRIPT],
      workspaceRoot: localTmp,
      processLedger: localLedger,
      log: (level, message, meta) => logs.push({ level, message, ...(meta ? { meta } : {}) }),
    });
    try {
      const events: RunnerEventPayload[] = [];
      d.setEventListener((e) => events.push(e));
      const first = await d.startTurn({
        runId: "run_first",
        threadId: "th_settled",
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: localTmp,
        prompt: "first turn",
      });
      await waitForEvent(events, (e) => e.run_id === "run_first" && e.kind === "run.completed");
      expect(first.nativeThreadId).toBeTruthy();
      expect(first.nativeTurnId).toBeTruthy();

      await d.startTurn({
        runId: "run_second",
        threadId: "th_settled",
        nativeThreadId: first.nativeThreadId,
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: localTmp,
        prompt: `[SCENARIO:SETTLED_TURN_STALE_EVENT:${first.nativeTurnId}]`,
      });
      await waitForEvent(events, (e) => e.run_id === "run_second" && e.kind === "run.completed");

      const secondText = events
        .filter((e) => e.run_id === "run_second" && e.kind === "text.delta")
        .map((e) => String(e.data.delta))
        .join("");
      expect(secondText).toBe("Fresh turn answer");
      expect(secondText).not.toContain("STALE_LEAK");
      expect(
        logs.some(
          (l) =>
            l.level === "warn" &&
            l.meta?.receivedTurnId === first.nativeTurnId &&
            l.meta?.runId === "run_second",
        ),
      ).toBe(true);
    } finally {
      await d.shutdown();
      await fs.rm(localTmp, { recursive: true, force: true });
    }
  });

  it("propagates final_text on run.completed from turn.items or completed agentMessage when text.delta was not streamed", async () => {
    const localTmp = await fs.mkdtemp(path.join(os.tmpdir(), "bm-codex-finaltext-"));
    const localLedger = await ProcessLedger.create({ stateDir: path.join(localTmp, "state") });
    const d = new CodexDriver({
      binaryPath: process.execPath,
      launchArgsPrefix: [MOCK_CODEX_SCRIPT],
      workspaceRoot: localTmp,
      processLedger: localLedger,
    });
    try {
      const events: RunnerEventPayload[] = [];
      d.setEventListener((e) => events.push(e));

      await d.startTurn({
        runId: "run_turn_items",
        threadId: "th_ft_1",
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: localTmp,
        prompt: "[SCENARIO:FINAL_TEXT_FROM_TURN_COMPLETED_ITEMS]",
      });
      const completedFromItems = await waitForEvent(
        events,
        (e) => e.run_id === "run_turn_items" && e.kind === "run.completed",
      );
      expect(completedFromItems.data.final_text).toBe("Recovered from turn.items");

      await d.startTurn({
        runId: "run_item_completed",
        threadId: "th_ft_2",
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: localTmp,
        prompt: "[SCENARIO:FINAL_TEXT_FROM_COMPLETED_AGENT_MESSAGE]",
      });
      const completedFromAgentMsg = await waitForEvent(
        events,
        (e) => e.run_id === "run_item_completed" && e.kind === "run.completed",
      );
      expect(completedFromAgentMsg.data.final_text).toBe("Only in item/completed");

      await d.startTurn({
        runId: "run_phaseless_dup",
        threadId: "th_ft_3",
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: localTmp,
        prompt: "[SCENARIO:PHASELESS_IDENTICAL_MESSAGES]",
      });
      const completedPhaseless = await waitForEvent(
        events,
        (e) => e.run_id === "run_phaseless_dup" && e.kind === "run.completed",
      );
      expect(completedPhaseless.data.final_text).toBe("A\n\nB\n\nA");
    } finally {
      await d.shutdown();
      await fs.rm(localTmp, { recursive: true, force: true });
    }
  });

  it("replays buffered real turn/completed when a stray turnId arrived before turn/start resolved", async () => {
    const localTmp = await fs.mkdtemp(path.join(os.tmpdir(), "bm-codex-early-complete-"));
    const localLedger = await ProcessLedger.create({ stateDir: path.join(localTmp, "state") });
    const d = new CodexDriver({
      binaryPath: process.execPath,
      launchArgsPrefix: [MOCK_CODEX_SCRIPT],
      workspaceRoot: localTmp,
      processLedger: localLedger,
    });
    try {
      const events: RunnerEventPayload[] = [];
      d.setEventListener((e) => events.push(e));
      await d.startTurn({
        runId: "run_early_complete",
        threadId: "th_early_complete",
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: localTmp,
        prompt: "[SCENARIO:MISMATCHED_TURN_ID_COMPLETED_BEFORE_RESPONSE]",
      });
      await waitForEvent(
        events,
        (e) => e.run_id === "run_early_complete" && e.kind === "run.completed",
      );
      const text = events
        .filter((e) => e.run_id === "run_early_complete" && e.kind === "text.delta")
        .map((e) => String(e.data.delta))
        .join("");
      expect(text).toBe("Completed before turn/start response");
    } finally {
      await d.shutdown();
      await fs.rm(localTmp, { recursive: true, force: true });
    }
  });

  it("redacts secrets in commandExecution items and marks non-zero completed commands as failed", async () => {
    const localTmp = await fs.mkdtemp(path.join(os.tmpdir(), "bm-codex-cmd-"));
    const localLedger = await ProcessLedger.create({ stateDir: path.join(localTmp, "state") });
    const d = new CodexDriver({
      binaryPath: process.execPath,
      launchArgsPrefix: [MOCK_CODEX_SCRIPT],
      codexHome: path.join(localTmp, "codex-home"),
      workspaceRoot: localTmp,
      processLedger: localLedger,
      baseEnv: { ...process.env },
    });
    try {
      const events: RunnerEventPayload[] = [];
      d.setEventListener((e) => events.push(e));
      const handleItem = (
        d as unknown as {
          handleCodexItemEvent: (
            ctx: { runId: string; threadId: string; nativeThreadId?: string },
            item: Record<string, unknown>,
            isCompleted: boolean,
          ) => void;
        }
      ).handleCodexItemEvent.bind(d);

      handleItem(
        { runId: "run_cmd", threadId: "th_cmd", nativeThreadId: "native_1" },
        {
          id: "cmd_1",
          type: "commandExecution",
          command: "curl -H 'Authorization: Bearer super_secret_tok_12345' https://example.com",
          status: "inProgress",
          exitCode: 22,
          aggregatedOutput: "API_KEY=sk-live-secret1234567890 failed",
          cwd: "/workspace",
        },
        true,
      );

      expect(events).toHaveLength(1);
      const evt = events[0];
      expect(evt?.kind).toBe("item.upsert");
      if (evt?.kind === "item.upsert") {
        expect(evt.data.kind).toBe("command");
        expect(evt.data.status).toBe("failed");
        expect(evt.data.title).not.toContain("super_secret_tok_12345");
        expect(evt.data.title).toContain("[REDACTED]");
        const payload = evt.data.payload as Record<string, unknown>;
        expect(payload.exit_code).toBe(22);
        expect(String(payload.command)).not.toContain("super_secret_tok_12345");
        expect(String(payload.output)).not.toContain("sk-live-secret1234567890");
        expect(String(payload.output)).toContain("[REDACTED]");
      }
    } finally {
      await d.shutdown();
      await fs.rm(localTmp, { recursive: true, force: true });
    }
  });
});
